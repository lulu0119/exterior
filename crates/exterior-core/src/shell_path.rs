use std::path::Path;
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::OnceCell;

const MARKER: &str = "__EXTERIOR_PATH__";
const SHELL_TIMEOUT: Duration = Duration::from_secs(10);
static CACHED_PATH: OnceCell<String> = OnceCell::const_new();

pub async fn resolved_path() -> String {
    CACHED_PATH
        .get_or_init(|| async {
            let current = std::env::var("PATH").unwrap_or_default();
            if cfg!(windows) {
                return current;
            }
            let shell = std::env::var("SHELL").ok();
            probe_login_shell_path(shell.as_deref(), &current, cfg!(target_os = "macos"))
                .await
                .unwrap_or(current)
        })
        .await
        .clone()
}

pub async fn probe_login_shell_path(shell_env: Option<&str>, current_path: &str, is_macos: bool) -> Option<String> {
    let shell = shell_env.filter(|v| !v.trim().is_empty()).unwrap_or(if is_macos { "/bin/zsh" } else { "/bin/sh" });
    let mut cmd = Command::new(shell);
    cmd.args(shell_probe_args(shell)).kill_on_drop(true);
    let output = tokio::time::timeout(SHELL_TIMEOUT, cmd.output()).await.ok()?.ok()?;
    let stdout = output.status.success().then(|| String::from_utf8(output.stdout).ok()).flatten()?;
    let merged = merge_path(extract_marked_path(&stdout)?, current_path, ':');
    (merged != current_path).then_some(merged)
}

pub fn shell_probe_args(shell: &str) -> Vec<String> {
    match Path::new(shell).file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "fish" => vec!["-ilc".into(), format!("printf '%s' '{MARKER}'(string join ':' $PATH)'{MARKER}'")],
        "nu" | "nushell" => vec!["-l".into(), "-c".into(), format!("print -n $'{MARKER}(($env.PATH | str join (char esep))){MARKER}'")],
        _ => vec!["-ilc".into(), format!("printf '%s' \"{MARKER}${{PATH}}{MARKER}\"")],
    }
}

pub fn extract_marked_path(output: &str) -> Option<&str> {
    output.split(MARKER).nth(1).filter(|v| !v.is_empty())
}

pub fn merge_path(first: &str, second: &str, separator: char) -> String {
    let mut entries = Vec::new();
    for part in first.split(separator).chain(second.split(separator)) {
        if !part.is_empty() && !entries.contains(&part) {
            entries.push(part);
        }
    }
    entries.join(&separator.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constructs_probe_args_for_posix_fish_and_nu() {
        let zsh = shell_probe_args("/bin/zsh");
        assert_eq!(zsh[0], "-ilc");
        assert!(zsh[1].contains("${PATH}"));
        let fish = shell_probe_args("/opt/homebrew/bin/fish");
        assert_eq!(fish[0], "-ilc");
        assert!(fish[1].contains("string join ':' $PATH"));
        let nu = shell_probe_args("/usr/local/bin/nu");
        assert_eq!(&nu[..2], &["-l", "-c"]);
        assert!(nu[2].contains("$env.PATH"));
    }

    #[test]
    fn extracts_and_merges_paths_without_duplicates() {
        let raw = "welcome\n__EXTERIOR_PATH__/opt/homebrew/bin:/usr/local/bin__EXTERIOR_PATH__\nbye";
        let extracted = extract_marked_path(raw).unwrap();
        assert_eq!(extracted, "/opt/homebrew/bin:/usr/local/bin");
        assert_eq!(merge_path(extracted, "/usr/local/bin:/usr/bin", ':'), "/opt/homebrew/bin:/usr/local/bin:/usr/bin");
    }
}
