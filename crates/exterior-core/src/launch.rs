use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

#[cfg(unix)]
use process_wrap::tokio::ProcessGroup;
use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
#[cfg(windows)]
use process_wrap::tokio::{CreationFlags, JobObject};
use thiserror::Error;
use tokio::process::Command;

const STOP_GRACE: Duration = Duration::from_secs(2);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(unix)]
const SIGTERM: i32 = 15;

#[derive(Debug, Error)]
pub enum LaunchError {
    #[error("{0}")]
    InvalidBatch(String),
    #[error("failed to start process: {0}")]
    Spawn(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExecutableKind {
    Image,
    Batch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Executable {
    pub kind: ExecutableKind,
    pub path: PathBuf,
}

pub fn resolve_on_path(command: &str, path: &str) -> Option<Executable> {
    if matches!(
        command.rsplit(['/', '\\']).next(),
        None | Some("" | "." | "..")
    ) {
        return None;
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let resolved = which::which_in(command, Some(path), cwd).ok()?;
    let ext = resolved
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let kind = if cfg!(windows) && matches!(ext.as_str(), "cmd" | "bat") {
        ExecutableKind::Batch
    } else {
        ExecutableKind::Image
    };
    Some(Executable {
        kind,
        path: resolved,
    })
}

pub fn batch_command_line(file: &str, args: &[String]) -> Result<String, LaunchError> {
    validate_batch_token(file, "command path")?;
    let mut parts = Vec::with_capacity(1 + args.len());
    parts.push(format!("\"{file}\""));
    for arg in args {
        validate_batch_token(arg, "argument")?;
        let quote = arg.is_empty()
            || arg
                .chars()
                .any(|c| c.is_whitespace() || matches!(c, ',' | ';' | '=' | '(' | ')'));
        parts.push(if quote {
            format!("\"{arg}\"")
        } else {
            arg.clone()
        });
    }
    Ok(parts.join(" "))
}

fn validate_batch_token(token: &str, label: &str) -> Result<(), LaunchError> {
    if token.chars().any(|c| {
        matches!(
            c,
            '"' | '%' | '!' | '^' | '&' | '|' | '<' | '>' | '\r' | '\n' | '\0'
        )
    }) {
        return Err(LaunchError::InvalidBatch(format!(
            "The {label} \"{token}\" cannot be passed to a batch command."
        )));
    }
    Ok(())
}

pub struct StartedProcess {
    pub child: Box<dyn ChildWrapper>,
}

impl StartedProcess {
    pub async fn stop(&mut self) {
        drop(self.child.stdin().take());
        if self.child.try_wait().ok().flatten().is_some() {
            return;
        }
        #[cfg(unix)]
        let _ = self.child.signal(SIGTERM);
        if tokio::time::timeout(STOP_GRACE, self.child.wait())
            .await
            .is_ok()
        {
            return;
        }
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(STOP_GRACE, self.child.wait()).await;
    }
}

pub fn start_process(
    executable: &Executable,
    args: &[String],
    env: &BTreeMap<String, String>,
    path_override: Option<&str>,
    working_directory: &Path,
) -> Result<StartedProcess, LaunchError> {
    let mut command = if executable.kind == ExecutableKind::Batch {
        let line = batch_command_line(&executable.path.to_string_lossy(), args)?;
        let mut c = Command::new(std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into()));
        #[cfg(windows)]
        c.raw_arg("/d")
            .raw_arg("/v:off")
            .raw_arg("/s")
            .raw_arg("/c")
            .raw_arg(format!("\"{line}\""));
        #[cfg(not(windows))]
        c.args(["/d", "/v:off", "/s", "/c", &format!("\"{line}\"")]);
        c
    } else {
        let mut c = Command::new(&executable.path);
        c.args(args);
        c
    };
    command
        .current_dir(working_directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .envs(env);
    if let Some(path_val) = path_override {
        command.env("PATH", path_val);
    }

    let mut wrapped = CommandWrap::from(command);
    #[cfg(windows)]
    {
        wrapped.wrap(CreationFlags(CREATE_NO_WINDOW));
        wrapped.wrap(JobObject);
    }
    #[cfg(unix)]
    wrapped.wrap(ProcessGroup::leader());
    wrapped.wrap(KillOnDrop);

    Ok(StartedProcess {
        child: wrapped.spawn()?,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn batch_command_line_rejects_unsafe_chars_in_both_file_and_args() {
        let ok = batch_command_line(
            r"C:\Program Files\nodejs\npx.cmd",
            &["-y".into(), "pkg with space".into(), "@scope/pkg".into()],
        )
        .unwrap();
        assert_eq!(
            ok,
            r#""C:\Program Files\nodejs\npx.cmd" -y "pkg with space" @scope/pkg"#
        );
        for (file, args) in [
            (r"C:\bad&path\npx.cmd", vec![]),
            (r"C:\bad%TEMP%\npx.cmd", vec![]),
            (r"C:\good\npx.cmd", vec!["foo&calc".into()]),
            (r"C:\good\npx.cmd", vec!["%PATH%".into()]),
            (r"C:\good\npx.cmd", vec!["a\"b".into()]),
        ] {
            assert!(batch_command_line(file, &args).is_err());
        }
    }

    #[test]
    fn resolves_executable_on_custom_path() {
        let dir = tempdir().unwrap();
        let path_val = dir.path().to_string_lossy().into_owned();

        #[cfg(windows)]
        {
            fs::write(dir.path().join("opencode"), "#!/bin/sh\n").unwrap();
            fs::write(dir.path().join("opencode.cmd"), "@echo off\r\n").unwrap();
            let found = resolve_on_path("opencode", &path_val).unwrap();
            assert_eq!(found.kind, ExecutableKind::Batch);
            assert_eq!(found.path, dir.path().join("opencode.cmd"));
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = dir.path().join("opencode");
            fs::write(&script, "#!/bin/sh\n").unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            let found = resolve_on_path("opencode", &path_val).unwrap();
            assert_eq!(found.kind, ExecutableKind::Image);
            assert_eq!(found.path, script);
        }
    }
}
