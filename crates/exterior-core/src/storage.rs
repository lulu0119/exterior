use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::auth::parse_relay_url;
use crate::dpop::{DeviceKey, PrivateJwk};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid relay address: {0}")]
    InvalidRelay(String),
    #[error("device key error: {0}")]
    DeviceKey(String),
}

pub fn relay_storage_key(relay_url: &str) -> Result<String, StorageError> {
    let origin =
        parse_relay_url(relay_url).map_err(|e| StorageError::InvalidRelay(e.to_string()))?;
    let parsed = url::Url::parse(&origin).map_err(|e| StorageError::InvalidRelay(e.to_string()))?;
    let host = parsed.host_str().unwrap_or("relay");
    let host_port = parsed
        .port()
        .map_or_else(|| host.to_string(), |p| format!("{host}_{p}"));
    Ok(format!(
        "{}_{}",
        parsed.scheme(),
        sanitize_segment(&host_port)
    ))
}

pub fn relay_file_name(relay_url: &str) -> Result<String, StorageError> {
    Ok(format!("{}.json", relay_storage_key(relay_url)?))
}

fn sanitize_segment(input: &str) -> String {
    input
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    pub relay_url: String,
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnavailableAgent {
    pub name: String,
    pub agent_type: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DaemonStatus {
    Connecting,
    Connected,
    Waiting,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonState {
    pub relay_url: String,
    pub pid: u32,
    pub status: DaemonStatus,
    pub since: u64,
    pub agents: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredDeviceKey {
    relay_url: String,
    key: PrivateJwk,
}

pub struct DaemonLock {
    _file: File,
}

#[derive(Debug, Clone)]
pub struct ExteriorPaths {
    home_dir: PathBuf,
}

impl ExteriorPaths {
    pub fn default_home() -> Self {
        Self::from_home(dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
    }

    pub fn from_home(home_dir: PathBuf) -> Self {
        Self { home_dir }
    }

    pub fn home_dir(&self) -> &Path {
        &self.home_dir
    }

    pub fn config_dir(&self) -> PathBuf {
        self.home_dir.join(".config").join("exterior")
    }

    pub fn config_file(&self) -> PathBuf {
        self.config_dir().join("config.json")
    }

    pub fn registry_cache_file(&self) -> PathBuf {
        self.config_dir().join("acp-registry.json")
    }

    pub fn default_working_dir(&self) -> PathBuf {
        self.home_dir
            .join(".local")
            .join("share")
            .join("exterior")
            .join("workspace")
    }

    pub fn state_dir(&self) -> PathBuf {
        self.home_dir.join(".local").join("state").join("exterior")
    }

    pub fn locks_dir(&self) -> PathBuf {
        self.state_dir().join("locks")
    }

    fn sign_in_path(&self, relay_url: &str) -> Result<PathBuf, StorageError> {
        Ok(self
            .config_dir()
            .join("sign-ins")
            .join(relay_file_name(relay_url)?))
    }

    fn device_key_path(&self, relay_url: &str) -> Result<PathBuf, StorageError> {
        Ok(self
            .config_dir()
            .join("devices")
            .join(relay_file_name(relay_url)?))
    }

    fn daemon_state_path(&self, relay_url: &str) -> Result<PathBuf, StorageError> {
        Ok(self
            .state_dir()
            .join("daemons")
            .join(relay_file_name(relay_url)?))
    }

    fn lock_path(&self, kind: &str, relay_url: &str) -> Result<PathBuf, StorageError> {
        Ok(self
            .locks_dir()
            .join(format!("{kind}-{}.lock", relay_storage_key(relay_url)?)))
    }

    pub fn read_sign_ins(&self) -> Result<Vec<SignIn>, StorageError> {
        let dir = self.config_dir().join("sign-ins");
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut entries: Vec<PathBuf> = fs::read_dir(&dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
            .collect();
        entries.sort();
        Ok(entries
            .into_iter()
            .filter_map(|p| read_sign_in_file(&p).ok().flatten())
            .collect())
    }

    pub fn read_sign_in(&self, relay_url: &str) -> Result<Option<SignIn>, StorageError> {
        let origin =
            parse_relay_url(relay_url).map_err(|e| StorageError::InvalidRelay(e.to_string()))?;
        let path = self.sign_in_path(&origin)?;
        if !path.exists() {
            return Ok(None);
        }
        Ok(read_sign_in_file(&path)?.filter(|s| s.relay_url == origin))
    }

    pub fn write_sign_in(&self, sign_in: &SignIn) -> Result<(), StorageError> {
        let origin = parse_relay_url(&sign_in.relay_url)
            .map_err(|e| StorageError::InvalidRelay(e.to_string()))?;
        let normalized = SignIn {
            relay_url: origin.clone(),
            ..sign_in.clone()
        };
        let lock_path = self.lock_path("sign-in", &origin)?;
        let path = self.sign_in_path(&origin)?;
        with_file_lock(&lock_path, || write_json_private(&path, &normalized))
    }

    pub fn remove_sign_in(&self, relay_url: &str) -> Result<(), StorageError> {
        let origin =
            parse_relay_url(relay_url).map_err(|e| StorageError::InvalidRelay(e.to_string()))?;
        let lock_path = self.lock_path("sign-in", &origin)?;
        let path = self.sign_in_path(&origin)?;
        with_file_lock(&lock_path, || {
            if path.exists() {
                fs::remove_file(&path)?;
            }
            Ok(())
        })
    }

    pub fn read_device_key(&self, relay_url: &str) -> Result<Option<DeviceKey>, StorageError> {
        let path = self.device_key_path(relay_url)?;
        if !path.exists() {
            return Ok(None);
        }
        let Ok(record) = serde_json::from_str::<StoredDeviceKey>(&fs::read_to_string(&path)?)
        else {
            return Ok(None);
        };
        DeviceKey::from_jwk(&record.key)
            .map(Some)
            .map_err(|e| StorageError::DeviceKey(e.to_string()))
    }

    pub fn device_key_for(&self, relay_url: &str) -> Result<DeviceKey, StorageError> {
        let origin =
            parse_relay_url(relay_url).map_err(|e| StorageError::InvalidRelay(e.to_string()))?;
        let lock_path = self.lock_path("device-key", &origin)?;
        let path = self.device_key_path(&origin)?;
        with_file_lock(&lock_path, || {
            if let Some(existing) = self.read_device_key(&origin)? {
                return Ok(existing);
            }
            let key = DeviceKey::generate();
            let record = StoredDeviceKey {
                relay_url: origin.clone(),
                key: key.to_jwk(),
            };
            write_json_private(&path, &record)?;
            Ok(key)
        })
    }

    pub fn try_acquire_daemon_lock(
        &self,
        relay_url: &str,
    ) -> Result<Option<DaemonLock>, StorageError> {
        let path = self.lock_path("daemon", relay_url)?;
        ensure_private_parent(&path)?;
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&path)?;
        Ok(file
            .try_lock_exclusive()
            .ok()
            .map(|()| DaemonLock { _file: file }))
    }

    pub fn is_daemon_locked(&self, relay_url: &str) -> bool {
        let Ok(path) = self.lock_path("daemon", relay_url) else {
            return false;
        };
        let Ok(file) = OpenOptions::new().read(true).write(true).open(path) else {
            return false;
        };
        if file.try_lock_exclusive().is_ok() {
            let _ = file.unlock();
            false
        } else {
            true
        }
    }

    pub fn write_daemon_state(&self, state: &DaemonState) -> Result<(), StorageError> {
        let path = self.daemon_state_path(&state.relay_url)?;
        write_json_private(&path, state)
    }

    pub fn read_daemon_state(&self, relay_url: &str) -> Result<Option<DaemonState>, StorageError> {
        let path = self.daemon_state_path(relay_url)?;
        if !path.exists() {
            return Ok(None);
        }
        let Ok(mut state) = serde_json::from_str::<DaemonState>(&fs::read_to_string(&path)?) else {
            return Ok(None);
        };
        if state.status != DaemonStatus::Stopped && !self.is_daemon_locked(relay_url) {
            state.status = DaemonStatus::Stopped;
            state.message = Some("The daemon exited without saying why.".into());
        }
        Ok(Some(state))
    }
}

fn read_sign_in_file(path: &Path) -> Result<Option<SignIn>, StorageError> {
    let Ok(mut record) = serde_json::from_str::<SignIn>(&fs::read_to_string(path)?) else {
        return Ok(None);
    };
    let Ok(origin) = parse_relay_url(&record.relay_url) else {
        return Ok(None);
    };
    record.relay_url = origin;
    Ok(Some(record))
}

fn write_json_private(path: &Path, value: &impl Serialize) -> Result<(), StorageError> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    atomic_write_private(path, &bytes)
}

pub fn choose_relay(
    requested_relay: Option<&str>,
    signed_in: &[SignIn],
    command: &str,
) -> Result<String, String> {
    if let Some(relay) = requested_relay {
        return parse_relay_url(relay).map_err(|e| e.to_string());
    }
    match signed_in {
        [] => Err("This device is not signed in. Run exterior login --relay <url>.".into()),
        [only] => Ok(only.relay_url.clone()),
        many => {
            let choices = many
                .iter()
                .map(|s| format!("  exterior {command} --relay {}", s.relay_url))
                .collect::<Vec<_>>()
                .join("\n");
            Err(format!(
                "This device is signed in to {} relays. Pick one:\n{choices}",
                many.len()
            ))
        }
    }
}

pub fn with_file_lock<T>(
    lock_path: &Path,
    action: impl FnOnce() -> Result<T, StorageError>,
) -> Result<T, StorageError> {
    ensure_private_parent(lock_path)?;
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(lock_path)?;
    lock.lock_exclusive()?;
    let res = action();
    let _ = lock.unlock();
    res
}

pub fn atomic_write_private(path: &Path, bytes: &[u8]) -> Result<(), StorageError> {
    ensure_private_parent(path)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let temp = path.with_file_name(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let write_res = (|| -> std::io::Result<()> {
        let mut file = opts.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    if let Err(err) = replace_file(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    Ok(())
}

#[cfg(windows)]
fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let mut src: Vec<u16> = from.as_os_str().encode_wide().collect();
    src.push(0);
    let mut dst: Vec<u16> = to.as_os_str().encode_wide().collect();
    dst.push(0);
    let ok = unsafe {
        MoveFileExW(
            src.as_ptr(),
            dst.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)
}

pub fn ensure_private_parent(path: &Path) -> Result<(), StorageError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn stores_one_sign_in_per_relay_and_enforces_daemon_lock() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::from_home(dir.path().to_path_buf());
        let first = "https://one.example.com";
        let second = "https://two.example.com";
        for (relay, suffix) in [(first, "one"), (second, "two")] {
            paths
                .write_sign_in(&SignIn {
                    relay_url: relay.into(),
                    client_id: "client".into(),
                    access_token: format!("tok-{suffix}"),
                    refresh_token: format!("ref-{suffix}"),
                    expires_at: 9_999_999_999_999,
                })
                .unwrap();
        }
        assert_eq!(paths.read_sign_ins().unwrap().len(), 2);
        assert_eq!(
            paths.read_sign_in(first).unwrap().unwrap().access_token,
            "tok-one"
        );
        assert_eq!(
            paths.read_sign_in(second).unwrap().unwrap().access_token,
            "tok-two"
        );

        let k1 = paths.device_key_for(first).unwrap();
        let k2 = paths.device_key_for(second).unwrap();
        assert_ne!(k1.device_id(), k2.device_id());
        assert_eq!(
            paths.device_key_for(first).unwrap().device_id(),
            k1.device_id()
        );

        let lock = paths.try_acquire_daemon_lock(first).unwrap();
        assert!(lock.is_some());
        assert!(paths.try_acquire_daemon_lock(first).unwrap().is_none());
        drop(lock);
        assert!(paths.try_acquire_daemon_lock(first).unwrap().is_some());
    }

    #[test]
    fn choose_relay_handles_single_and_multiple_relays() {
        let sign_ins = ["https://a.example.com", "https://b.example.com"]
            .map(|relay| SignIn {
                relay_url: relay.into(),
                client_id: "c".into(),
                access_token: "a".into(),
                refresh_token: "r".into(),
                expires_at: 1,
            })
            .to_vec();
        assert!(choose_relay(None, &sign_ins, "daemon").is_err());
        assert_eq!(
            choose_relay(Some("a.example.com"), &sign_ins, "daemon").unwrap(),
            "https://a.example.com"
        );
        assert_eq!(
            choose_relay(None, &sign_ins[..1], "daemon").unwrap(),
            "https://a.example.com"
        );
    }
}
