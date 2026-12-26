use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::auth::parse_relay_url;
use crate::dpop::{DeviceKey, PrivateJwk};

pub const DEFAULT_ACCOUNT: &str = "default";
const KEYRING_SERVICE: &str = "exterior";
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid target: {0}")]
    InvalidTarget(String),
    #[error("device key error: {0}")]
    DeviceKey(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountTarget { pub relay_url: String, pub account: String }

impl AccountTarget {
    pub fn new(relay_url: &str, account: Option<&str>) -> Result<Self, StorageError> {
        let relay_url = parse_relay_url(relay_url).map_err(|e| StorageError::InvalidTarget(e.to_string()))?;
        let account = normalize_account_name(account)?;
        Ok(Self { relay_url, account })
    }

    pub fn is_default_account(&self) -> bool { self.account == DEFAULT_ACCOUNT }

    pub fn storage_key(&self) -> String {
        let base = match url::Url::parse(&self.relay_url) {
            Ok(url) => {
                let host = url.host_str().unwrap_or("relay");
                let hp = url.port().map_or_else(|| host.to_string(), |p| format!("{host}_{p}"));
                format!("{}_{}", url.scheme(), sanitize_segment(&hp))
            }
            Err(_) => sanitize_segment(&self.relay_url),
        };
        if self.is_default_account() { base } else { format!("{base}__{}", sanitize_segment(&self.account)) }
    }

    pub fn file_name(&self) -> String { format!("{}.json", self.storage_key()) }
}

pub fn normalize_account_name(account: Option<&str>) -> Result<String, StorageError> {
    let trimmed = account.map(str::trim).unwrap_or("");
    if trimmed.is_empty() { return Ok(DEFAULT_ACCOUNT.into()); }
    if trimmed.len() > 64 || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@')) {
        return Err(StorageError::InvalidTarget(format!("invalid account label: {}", account.unwrap_or_default())));
    }
    Ok(trimmed.into())
}

fn sanitize_segment(input: &str) -> String {
    input.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' }).collect()
}

fn default_account_string() -> String { DEFAULT_ACCOUNT.into() }
fn default_inline_storage() -> String { "inline".into() }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    pub relay_url: String,
    #[serde(default = "default_account_string")]
    pub account: String,
    pub client_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: u64,
}

impl SignIn {
    pub fn target(&self) -> AccountTarget {
        AccountTarget { relay_url: self.relay_url.clone(), account: self.account.clone() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnavailableAgent { pub name: String, pub agent_type: String, pub reason: String }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DaemonStatus { Connecting, Connected, Waiting, Stopped }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonState {
    pub relay_url: String,
    #[serde(default = "default_account_string")]
    pub account: String,
    pub pid: u32,
    pub status: DaemonStatus,
    pub since: u64,
    pub agents: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unavailable_agents: Vec<UnavailableAgent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSignInRecord {
    relay_url: String,
    #[serde(default = "default_account_string")]
    account: String,
    client_id: String,
    expires_at: u64,
    #[serde(default = "default_inline_storage")]
    storage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyringTokens { access_token: String, refresh_token: String }

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredDeviceKeyRecord {
    relay_url: String,
    #[serde(default = "default_account_string")]
    account: String,
    #[serde(default = "default_inline_storage")]
    storage: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<PrivateJwk>,
}

pub struct DaemonLock { _file: File }

#[derive(Debug, Clone)]
pub struct ExteriorPaths { home_dir: PathBuf, use_keyring: bool }

impl ExteriorPaths {
    pub fn default_home() -> Self { Self::from_home(dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))) }
    pub fn from_home(home_dir: PathBuf) -> Self { Self { home_dir, use_keyring: std::env::var_os("EXTERIOR_NO_KEYRING").is_none() } }
    pub fn with_file_store_only(home_dir: PathBuf) -> Self { Self { home_dir, use_keyring: false } }
    pub fn home_dir(&self) -> &Path { &self.home_dir }
    pub fn config_dir(&self) -> PathBuf { self.home_dir.join(".config").join("exterior") }
    pub fn config_file(&self) -> PathBuf { self.config_dir().join("config.json") }
    pub fn registry_cache_file(&self) -> PathBuf { self.config_dir().join("acp-registry.json") }
    pub fn default_working_dir(&self) -> PathBuf { self.home_dir.join(".local").join("share").join("exterior").join("workspace") }
    pub fn state_dir(&self) -> PathBuf { self.home_dir.join(".local").join("state").join("exterior") }
    pub fn locks_dir(&self) -> PathBuf { self.state_dir().join("locks") }

    fn sign_in_path(&self, t: &AccountTarget) -> PathBuf { self.config_dir().join("sign-ins").join(t.file_name()) }
    fn device_key_path(&self, t: &AccountTarget) -> PathBuf { self.config_dir().join("devices").join(t.file_name()) }
    fn daemon_state_path(&self, t: &AccountTarget) -> PathBuf { self.state_dir().join("daemons").join(t.file_name()) }
    fn lock_path(&self, kind: &str, t: &AccountTarget) -> PathBuf { self.locks_dir().join(format!("{kind}-{}.lock", t.storage_key())) }

    pub fn read_sign_ins(&self) -> Result<Vec<SignIn>, StorageError> {
        let dir = self.config_dir().join("sign-ins");
        if !dir.exists() { return Ok(Vec::new()); }
        let mut entries: Vec<PathBuf> = fs::read_dir(&dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
            .collect();
        entries.sort();
        Ok(entries.into_iter().filter_map(|p| self.read_sign_in_file(&p).ok().flatten()).collect())
    }

    pub fn read_sign_in(&self, target: &AccountTarget) -> Result<Option<SignIn>, StorageError> {
        let path = self.sign_in_path(target);
        if !path.exists() { return Ok(None); }
        Ok(self.read_sign_in_file(&path)?.filter(|s| s.relay_url == target.relay_url && s.account == target.account))
    }

    pub fn write_sign_in(&self, sign_in: &SignIn) -> Result<(), StorageError> {
        let target = AccountTarget::new(&sign_in.relay_url, Some(&sign_in.account))?;
        with_file_lock(&self.lock_path("sign-in", &target), || {
            let tokens = KeyringTokens { access_token: sign_in.access_token.clone(), refresh_token: sign_in.refresh_token.clone() };
            let in_kr = self.store_secret(&format!("sign-in:{}", target.storage_key()), &tokens);
            let record = StoredSignInRecord {
                relay_url: target.relay_url.clone(),
                account: target.account.clone(),
                client_id: sign_in.client_id.clone(),
                expires_at: sign_in.expires_at,
                storage: if in_kr { "keyring" } else { "inline" }.into(),
                access_token: (!in_kr).then(|| sign_in.access_token.clone()),
                refresh_token: (!in_kr).then(|| sign_in.refresh_token.clone()),
            };
            write_json_private(&self.sign_in_path(&target), &record)
        })
    }

    pub fn remove_sign_in(&self, target: &AccountTarget) -> Result<(), StorageError> {
        with_file_lock(&self.lock_path("sign-in", target), || {
            if self.use_keyring {
                if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &format!("sign-in:{}", target.storage_key())) {
                    let _ = entry.delete_credential();
                }
            }
            let path = self.sign_in_path(target);
            if path.exists() { fs::remove_file(path)?; }
            Ok(())
        })
    }

    pub fn read_device_key(&self, target: &AccountTarget) -> Result<Option<DeviceKey>, StorageError> {
        let path = self.device_key_path(target);
        if !path.exists() { return Ok(None); }
        let Ok(rec) = serde_json::from_str::<StoredDeviceKeyRecord>(&fs::read_to_string(&path)?) else { return Ok(None) };
        let Some(jwk) = load_secret(&rec.storage, &format!("device-key:{}", target.storage_key()), rec.key) else { return Ok(None) };
        DeviceKey::from_jwk(&jwk).map(Some).map_err(|e| StorageError::DeviceKey(e.to_string()))
    }

    pub fn device_key_for(&self, target: &AccountTarget) -> Result<DeviceKey, StorageError> {
        with_file_lock(&self.lock_path("device-key", target), || {
            if let Some(existing) = self.read_device_key(target)? { return Ok(existing); }
            let key = DeviceKey::generate();
            let jwk = key.to_jwk();
            let in_kr = self.store_secret(&format!("device-key:{}", target.storage_key()), &jwk);
            let rec = StoredDeviceKeyRecord {
                relay_url: target.relay_url.clone(),
                account: target.account.clone(),
                storage: if in_kr { "keyring" } else { "inline" }.into(),
                key: (!in_kr).then_some(jwk),
            };
            write_json_private(&self.device_key_path(target), &rec)?;
            Ok(key)
        })
    }

    pub fn try_acquire_daemon_lock(&self, target: &AccountTarget) -> Result<Option<DaemonLock>, StorageError> {
        let path = self.lock_path("daemon", target);
        ensure_private_parent(&path)?;
        let file = OpenOptions::new().create(true).read(true).write(true).truncate(false).open(&path)?;
        Ok(file.try_lock_exclusive().ok().map(|()| DaemonLock { _file: file }))
    }

    pub fn is_daemon_locked(&self, target: &AccountTarget) -> bool {
        let Ok(file) = OpenOptions::new().read(true).write(true).open(self.lock_path("daemon", target)) else { return false };
        if file.try_lock_exclusive().is_ok() { let _ = file.unlock(); false } else { true }
    }

    pub fn write_daemon_state(&self, state: &DaemonState) -> Result<(), StorageError> {
        let target = AccountTarget::new(&state.relay_url, Some(&state.account))?;
        write_json_private(&self.daemon_state_path(&target), state)
    }

    pub fn read_daemon_state(&self, target: &AccountTarget) -> Result<Option<DaemonState>, StorageError> {
        let path = self.daemon_state_path(target);
        if !path.exists() { return Ok(None); }
        let Ok(mut state) = serde_json::from_str::<DaemonState>(&fs::read_to_string(&path)?) else { return Ok(None) };
        if state.status != DaemonStatus::Stopped && !self.is_daemon_locked(target) {
            state.status = DaemonStatus::Stopped;
            state.message = Some("The daemon exited without saying why.".into());
        }
        Ok(Some(state))
    }

    fn read_sign_in_file(&self, path: &Path) -> Result<Option<SignIn>, StorageError> {
        let Ok(rec) = serde_json::from_str::<StoredSignInRecord>(&fs::read_to_string(path)?) else { return Ok(None) };
        let Ok(target) = AccountTarget::new(&rec.relay_url, Some(&rec.account)) else { return Ok(None) };
        let inline = rec.access_token.zip(rec.refresh_token).map(|(access_token, refresh_token)| KeyringTokens { access_token, refresh_token });
        let Some(t) = load_secret(&rec.storage, &format!("sign-in:{}", target.storage_key()), inline) else { return Ok(None) };
        Ok(Some(SignIn {
            relay_url: target.relay_url,
            account: target.account,
            client_id: rec.client_id,
            access_token: t.access_token,
            refresh_token: t.refresh_token,
            expires_at: rec.expires_at,
        }))
    }

    fn store_secret(&self, id: &str, value: &impl Serialize) -> bool {
        self.use_keyring && serde_json::to_string(value).ok().is_some_and(|s| keyring::Entry::new(KEYRING_SERVICE, id).and_then(|e| e.set_password(&s)).is_ok())
    }
}

fn load_secret<T: for<'de> Deserialize<'de>>(storage: &str, id: &str, inline: Option<T>) -> Option<T> {
    if storage == "keyring" {
        if let Some(val) = keyring::Entry::new(KEYRING_SERVICE, id).and_then(|e| e.get_password()).ok().and_then(|s| serde_json::from_str(&s).ok()) {
            return Some(val);
        }
    }
    inline
}

fn write_json_private(path: &Path, value: &impl Serialize) -> Result<(), StorageError> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    atomic_write_private(path, &bytes)
}

pub fn choose_target(
    requested_relay: Option<&str>,
    requested_account: Option<&str>,
    signed_in: &[SignIn],
    command: &str,
) -> Result<AccountTarget, String> {
    let fmt_choices = |items: &[&SignIn], always_acct: bool| -> String {
        items
            .iter()
            .map(|s| if !always_acct && s.account == DEFAULT_ACCOUNT { format!("  exterior {command} --relay {}", s.relay_url) } else { format!("  exterior {command} --relay {} --account {}", s.relay_url, s.account) })
            .collect::<Vec<_>>()
            .join("\n")
    };
    if let Some(relay) = requested_relay {
        let origin = parse_relay_url(relay).map_err(|e| e.to_string())?;
        if let Some(acct) = requested_account {
            return AccountTarget::new(&origin, Some(acct)).map_err(|e| e.to_string());
        }
        let matching: Vec<&SignIn> = signed_in.iter().filter(|s| s.relay_url == origin).collect();
        return match matching.as_slice() {
            [only] => Ok(only.target()),
            [] => AccountTarget::new(&origin, None).map_err(|e| e.to_string()),
            many => Err(format!("This device has {} accounts on {origin}. Pick one:\n{}", many.len(), fmt_choices(many, true))),
        };
    }
    let candidates: Vec<&SignIn> = signed_in.iter().filter(|s| requested_account.is_none_or(|a| s.account == a)).collect();
    match candidates.as_slice() {
        [] => Err("This device is not signed in. Run exterior login --relay <url>.".into()),
        [only] => Ok(only.target()),
        many => Err(format!("This device is signed in to {} targets. Pick one:\n{}", many.len(), fmt_choices(many, false))),
    }
}

pub fn with_file_lock<T>(lock_path: &Path, action: impl FnOnce() -> Result<T, StorageError>) -> Result<T, StorageError> {
    ensure_private_parent(lock_path)?;
    let lock = OpenOptions::new().create(true).read(true).write(true).truncate(false).open(lock_path)?;
    lock.lock_exclusive()?;
    let res = action();
    let _ = lock.unlock();
    res
}

pub fn atomic_write_private(path: &Path, bytes: &[u8]) -> Result<(), StorageError> {
    ensure_private_parent(path)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let temp = path.with_file_name(format!(".{name}.{}.{}.tmp", std::process::id(), TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)));
    let mut opts = OpenOptions::new();
    opts.create(true).write(true).truncate(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
    let mut file = opts.open(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    #[cfg(windows)]
    if path.exists() { let _ = fs::remove_file(path); }
    fs::rename(&temp, path)?;
    Ok(())
}

pub fn ensure_private_parent(path: &Path) -> Result<(), StorageError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700)); }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn stores_multiple_accounts_per_relay_and_enforces_daemon_lock() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::with_file_store_only(dir.path().to_path_buf());
        let work = AccountTarget::new("https://relay.example.com", Some("work")).unwrap();
        let personal = AccountTarget::new("https://relay.example.com", Some("personal")).unwrap();
        for (target, suffix) in [(&work, "work"), (&personal, "personal")] {
            paths.write_sign_in(&SignIn {
                relay_url: target.relay_url.clone(),
                account: target.account.clone(),
                client_id: "client".into(),
                access_token: format!("tok-{suffix}"),
                refresh_token: format!("ref-{suffix}"),
                expires_at: 9_999_999_999_999,
            }).unwrap();
        }
        assert_eq!(paths.read_sign_ins().unwrap().len(), 2);
        assert_eq!(paths.read_sign_in(&work).unwrap().unwrap().access_token, "tok-work");
        assert_eq!(paths.read_sign_in(&personal).unwrap().unwrap().access_token, "tok-personal");
        let kw = paths.device_key_for(&work).unwrap();
        let kp = paths.device_key_for(&personal).unwrap();
        assert_ne!(kw.device_id(), kp.device_id());
        assert_eq!(paths.device_key_for(&work).unwrap().device_id(), kw.device_id());
        let lock = paths.try_acquire_daemon_lock(&work).unwrap();
        assert!(lock.is_some() && paths.is_daemon_locked(&work) && paths.try_acquire_daemon_lock(&work).unwrap().is_none());
        drop(lock);
        assert!(!paths.is_daemon_locked(&work));
    }

    #[test]
    fn choose_target_handles_single_and_ambiguous_multi_account() {
        let sign_ins = ["work", "personal"].map(|account| SignIn {
            relay_url: "https://relay.example.com".into(), account: account.into(),
            client_id: "c".into(), access_token: "a".into(), refresh_token: "r".into(), expires_at: 1,
        }).to_vec();
        assert!(choose_target(Some("https://relay.example.com"), None, &sign_ins, "daemon").is_err());
        assert_eq!(choose_target(Some("https://relay.example.com"), Some("work"), &sign_ins, "daemon").unwrap().account, "work");
    }
}
