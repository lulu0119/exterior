use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use thiserror::Error;
use tokio::process::{Child, Command};

const WINDOWS_EXTENSIONS: [&str; 4] = [".com", ".exe", ".bat", ".cmd"];
const STOP_GRACE: Duration = Duration::from_secs(2);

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

#[derive(Debug, Clone, Default)]
pub struct ResolveOptions<'a> {
    pub windows: Option<bool>,
    pub path_value: Option<&'a str>,
    pub path_ext: Option<&'a str>,
}

pub fn resolve_on_path(command: &str, path: &str) -> Option<Executable> {
    resolve_command(
        command,
        &ResolveOptions {
            path_value: Some(path),
            ..Default::default()
        },
    )
}

pub fn resolve_command(command: &str, options: &ResolveOptions<'_>) -> Option<Executable> {
    let windows = options.windows.unwrap_or(cfg!(windows));
    if matches!(
        command.rsplit(['/', '\\']).next(),
        None | Some("" | "." | "..")
    ) {
        return None;
    }
    let extensions = if windows {
        extensions_for(command, options.path_ext)
    } else {
        vec![String::new()]
    };
    if extensions.is_empty() {
        return None;
    }
    let stems: Vec<PathBuf> = if command.contains(['/', '\\']) {
        let p = PathBuf::from(command);
        vec![if p.is_absolute() {
            p
        } else {
            std::env::current_dir().ok()?.join(p)
        }]
    } else {
        let env_path = options
            .path_value
            .map_or_else(|| std::env::var("PATH").unwrap_or_default(), str::to_owned);
        env_path
            .split(if windows { ';' } else { ':' })
            .filter(|d| !d.is_empty())
            .map(|d| Path::new(d).join(command))
            .collect()
    };
    stems.iter().find_map(|stem| {
        extensions.iter().find_map(|ext| {
            let mut os = stem.as_os_str().to_os_string();
            os.push(ext);
            check_executable(&PathBuf::from(os), windows)
        })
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

fn extensions_for(command: &str, path_ext: Option<&str>) -> Vec<String> {
    if let Some(ext) = Path::new(command).extension().and_then(|e| e.to_str()) {
        let dotted = format!(".{}", ext.to_ascii_lowercase());
        return WINDOWS_EXTENSIONS
            .contains(&dotted.as_str())
            .then(String::new)
            .into_iter()
            .collect();
    }
    let raw = path_ext.map_or_else(
        || std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into()),
        str::to_owned,
    );
    raw.split(';')
        .map(str::to_ascii_lowercase)
        .filter(|ext| WINDOWS_EXTENSIONS.contains(&ext.as_str()))
        .collect()
}

fn check_executable(path: &Path, windows: bool) -> Option<Executable> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    if windows {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let kind = if matches!(ext.as_str(), "cmd" | "bat") {
            ExecutableKind::Batch
        } else {
            ExecutableKind::Image
        };
        return Some(Executable {
            kind,
            path: path.to_path_buf(),
        });
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(Executable {
        kind: ExecutableKind::Image,
        path: path.to_path_buf(),
    })
}

pub struct StartedProcess {
    pub child: Child,
    #[cfg(windows)]
    job: Option<WindowsJob>,
    #[cfg(unix)]
    pgid: Option<i32>,
}

impl StartedProcess {
    pub async fn stop(&mut self) {
        drop(self.child.stdin.take());
        if self.child.try_wait().ok().flatten().is_some() {
            return;
        }
        #[cfg(unix)]
        if let Some(pgid) = self.pgid {
            unsafe {
                let _ = libc::kill(-pgid, libc::SIGTERM);
            }
        }
        if tokio::time::timeout(STOP_GRACE, self.child.wait())
            .await
            .is_ok()
        {
            return;
        }
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            job.terminate();
        } else {
            let _ = self.child.start_kill();
        }
        #[cfg(unix)]
        if let Some(pgid) = self.pgid {
            unsafe {
                let _ = libc::kill(-pgid, libc::SIGKILL);
            }
        } else {
            let _ = self.child.start_kill();
        }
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
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    #[cfg(unix)]
    unsafe {
        command.pre_exec(|| {
            if libc::setpgid(0, 0) != 0 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    let child = command.spawn()?;
    #[cfg(windows)]
    let job = child
        .raw_handle()
        .and_then(|h| WindowsJob::assign(h as windows_sys::Win32::Foundation::HANDLE));
    #[cfg(unix)]
    let pgid = child.id().map(|id| id as i32);
    Ok(StartedProcess {
        child,
        #[cfg(windows)]
        job,
        #[cfg(unix)]
        pgid,
    })
}

#[cfg(windows)]
struct WindowsJob {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WindowsJob {}

#[cfg(windows)]
impl WindowsJob {
    fn assign(process_handle: windows_sys::Win32::Foundation::HANDLE) -> Option<Self> {
        use std::mem::{size_of, zeroed};
        use std::ptr::null;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(null(), null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                CloseHandle(job);
                return None;
            }
            if AssignProcessToJobObject(job, process_handle) == 0 {
                let _ = TerminateJobObject(job, 1);
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }

    fn terminate(self) {
        unsafe {
            let _ = windows_sys::Win32::System::JobObjects::TerminateJobObject(self.handle, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        unsafe {
            let _ = windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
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
    fn resolves_windows_pathext_and_ignores_extensionless_shims() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("opencode"), "#!/bin/sh\n").unwrap();
        fs::write(dir.path().join("opencode.cmd"), "@echo off\r\n").unwrap();
        let path_val = dir.path().to_string_lossy().into_owned();
        let found = resolve_command(
            "opencode",
            &ResolveOptions {
                windows: Some(true),
                path_value: Some(&path_val),
                path_ext: Some(".COM;.EXE;.BAT;.CMD"),
            },
        )
        .unwrap();
        assert_eq!(found.kind, ExecutableKind::Batch);
        assert_eq!(found.path, dir.path().join("opencode.cmd"));
    }
}
