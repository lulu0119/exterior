use std::path::Path;
use std::time::{Duration, Instant};

use tokio::process::Command;
use tokio::sync::RwLock;

const MARKER: &str = "__EXTERIOR_PATH__";
const SHELL_TIMEOUT: Duration = Duration::from_secs(10);
const CACHE_TTL: Duration = Duration::from_secs(60);

static CACHED_PATH: RwLock<Option<(String, Instant)>> = RwLock::const_new(None);

pub async fn resolved_path() -> String {
    let now = Instant::now();
    if let Some((cached, expires_at)) = CACHED_PATH.read().await.as_ref() {
        if *expires_at > now {
            return cached.clone();
        }
    }
    let current = std::env::var("PATH").unwrap_or_default();
    let fresh = if cfg!(windows) {
        current
    } else {
        let shell = std::env::var("SHELL").ok();
        probe_login_shell_path(shell.as_deref(), &current, cfg!(target_os = "macos"))
            .await
            .unwrap_or(current)
    };
    *CACHED_PATH.write().await = Some((fresh.clone(), Instant::now() + CACHE_TTL));
    fresh
}

pub async fn probe_login_shell_path(
    shell_env: Option<&str>,
    current_path: &str,
    is_macos: bool,
) -> Option<String> {
    let shell = shell_env
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(if is_macos { "/bin/zsh" } else { "/bin/sh" });
    let mut cmd = Command::new(shell);
    cmd.args(shell_probe_args(shell)).kill_on_drop(true);
    let output = tokio::time::timeout(SHELL_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    let stdout = output
        .status
        .success()
        .then(|| String::from_utf8(output.stdout).ok())
        .flatten()?;
    let merged = merge_path(extract_marked_path(&stdout)?, current_path, ':');
    (merged != current_path).then_some(merged)
}

pub fn shell_probe_args(shell: &str) -> Vec<String> {
    match Path::new(shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "fish" => vec![
            "-ilc".into(),
            format!("printf '%s' '{MARKER}'(string join ':' $PATH)'{MARKER}'"),
        ],
        "nu" | "nushell" => vec![
            "-l".into(),
            "-c".into(),
            format!("print -n $'{MARKER}(($env.PATH | str join (char esep))){MARKER}'"),
        ],
        _ => vec![
            "-ilc".into(),
            format!("printf '%s' '{MARKER}'\"$PATH\"'{MARKER}'"),
        ],
    }
}

pub fn extract_marked_path(stdout: &str) -> Option<&str> {
    let (_, after) = stdout.split_once(MARKER)?;
    let (value, _) = after.split_once(MARKER)?;
    (!value.is_empty()).then_some(value)
}

pub fn merge_path(discovered: &str, current: &str, separator: char) -> String {
    let mut seen = Vec::new();
    for entry in discovered.split(separator).chain(current.split(separator)) {
        if !entry.is_empty() && !seen.contains(&entry) {
            seen.push(entry);
        }
    }
    seen.join(&separator.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_and_merges_paths_without_duplicates() {
        let extracted = extract_marked_path(
            "banner\n__EXTERIOR_PATH__/opt/homebrew/bin:/usr/bin__EXTERIOR_PATH__\n",
        )
        .unwrap();
        assert_eq!(extracted, "/opt/homebrew/bin:/usr/bin");
        assert_eq!(
            merge_path(extracted, "/usr/bin:/usr/local/bin", ':'),
            "/opt/homebrew/bin:/usr/bin:/usr/local/bin"
        );
    }

    #[test]
    fn constructs_probe_args_for_posix_fish_and_nu() {
        assert_eq!(shell_probe_args("/bin/zsh")[0], "-ilc");
        assert!(shell_probe_args("/opt/homebrew/bin/fish")[1].contains("string join"));
        assert!(shell_probe_args("/usr/local/bin/nu")[2].contains("char esep"));
    }
}
