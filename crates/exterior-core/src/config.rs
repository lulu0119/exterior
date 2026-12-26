use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::sync::mpsc;

use crate::protocol::{is_valid_agent_name, is_valid_agent_type, is_valid_env_name};
use crate::storage::{atomic_write_private, with_file_lock, ExteriorPaths, StorageError};

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("{0}")]
    Validation(String),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAgent {
    pub name: String,
    pub agent_type: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSummary {
    pub name: String,
    pub agent_type: String,
    pub env_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
}

impl From<StoredAgent> for AgentSummary {
    fn from(a: StoredAgent) -> Self {
        let env_names = a.env.into_keys().collect();
        let command = a.command.map(|cmd| std::iter::once(cmd).chain(a.args.unwrap_or_default()).collect());
        Self { name: a.name, agent_type: a.agent_type, env_names, command }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayConfig {
    pub agents: Vec<StoredAgent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigWarning {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<usize>,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LoadedConfig {
    pub config: GatewayConfig,
    pub warnings: Vec<ConfigWarning>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingDirectoryInfo { pub working_directory: String, pub source: WorkingDirectorySource }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkingDirectorySource { Chosen, Default }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawAgent {
    name: String,
    agent_type: String,
    #[serde(default)]
    env: Option<BTreeMap<String, String>>,
    command: Option<String>,
    args: Option<Vec<String>>,
}

fn warn(index: Option<usize>, message: impl Into<String>) -> ConfigWarning {
    ConfigWarning { index, message: message.into() }
}

pub fn parse_gateway_config_tolerant(value: &Value) -> LoadedConfig {
    let Some(record) = value.as_object() else {
        return LoadedConfig { warnings: vec![warn(None, "Configuration must be an object.")], ..Default::default() };
    };
    let mut warnings: Vec<ConfigWarning> = record
        .keys()
        .filter(|k| !matches!(k.as_str(), "agents" | "workingDirectory"))
        .map(|k| warn(None, format!("Unknown field \"{k}\".")))
        .collect();

    let (mut agents, mut seen) = (Vec::new(), HashSet::new());
    match record.get("agents") {
        None => {}
        Some(Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                match parse_stored_agent(item, index) {
                    Ok(a) if seen.insert(a.name.clone()) => agents.push(a),
                    Ok(a) => warnings.push(warn(Some(index), format!("agents[{index}] names \"{}\" twice.", a.name))),
                    Err(msg) => warnings.push(warn(Some(index), msg)),
                }
            }
        }
        Some(_) => warnings.push(warn(None, "\"agents\" must be a list.")),
    }

    let working_directory = match record.get("workingDirectory") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) if !raw.trim().is_empty() && Path::new(raw.trim()).is_absolute() => Some(raw.trim().into()),
        Some(Value::String(raw)) if !raw.trim().is_empty() => {
            warnings.push(warn(None, "\"workingDirectory\" must be absolute."));
            None
        }
        Some(_) => {
            warnings.push(warn(None, "\"workingDirectory\" must be a non-empty path."));
            None
        }
    };
    LoadedConfig { config: GatewayConfig { agents, working_directory }, warnings }
}

fn parse_stored_agent(value: &Value, index: usize) -> Result<StoredAgent, String> {
    let at = format!("agents[{index}]");
    let raw: RawAgent = serde_json::from_value(value.clone()).map_err(|e| format!("{at}: {e}"))?;
    if raw.name.trim().is_empty() || !is_valid_agent_name(&raw.name) {
        return Err(format!("{at} needs a valid name."));
    }
    if !is_valid_agent_type(&raw.agent_type) {
        return Err(format!("{at} has unknown agent type \"{}\".", raw.agent_type));
    }
    let env = raw.env.unwrap_or_default();
    if let Some(bad) = env.keys().find(|k| !is_valid_env_name(k)) {
        return Err(format!("{at} has invalid env entry \"{bad}\"."));
    }
    let (command, args) = match (raw.command, raw.args) {
        (None, None) => (None, None),
        (Some(cmd), args) if !cmd.is_empty() => (Some(cmd), Some(args.unwrap_or_default())),
        _ => return Err(format!("{at} needs a command.")),
    };
    Ok(StoredAgent { name: raw.name, agent_type: raw.agent_type, env, command, args })
}

pub fn read_gateway_config(paths: &ExteriorPaths) -> LoadedConfig {
    let path = paths.config_file();
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return LoadedConfig::default(),
        Err(_) => return LoadedConfig { warnings: vec![warn(None, format!("Cannot read {}.", path.display()))], ..Default::default() },
    };
    serde_json::from_str::<Value>(&text)
        .map(|v| parse_gateway_config_tolerant(&v))
        .unwrap_or_else(|_| LoadedConfig { warnings: vec![warn(None, format!("Cannot read {} as JSON.", path.display()))], ..Default::default() })
}

pub fn write_gateway_config(paths: &ExteriorPaths, config: &GatewayConfig) -> Result<(), ConfigError> {
    with_file_lock(&paths.locks_dir().join("config.lock"), || {
        let mut bytes = serde_json::to_vec_pretty(config)?;
        bytes.push(b'\n');
        atomic_write_private(&paths.config_file(), &bytes)
    })?;
    Ok(())
}

pub fn configured_working_directory(paths: &ExteriorPaths, config: &GatewayConfig) -> String {
    config.working_directory.clone().unwrap_or_else(|| paths.default_working_dir().to_string_lossy().into_owned())
}

pub fn working_directory_info(paths: &ExteriorPaths, config: &GatewayConfig) -> WorkingDirectoryInfo {
    let source = if config.working_directory.is_some() { WorkingDirectorySource::Chosen } else { WorkingDirectorySource::Default };
    WorkingDirectoryInfo { working_directory: configured_working_directory(paths, config), source }
}

pub fn usable_working_directory(directory: &str) -> Result<String, String> {
    fs::create_dir_all(directory).map_err(|e| format!("Cannot use {directory} as the working directory: {e}"))?;
    Ok(directory.to_string())
}

pub fn expand_and_resolve_path(paths: &ExteriorPaths, raw: &str) -> Result<String, ConfigError> {
    let expanded = if raw == "~" {
        paths.home_dir().to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        paths.home_dir().join(rest)
    } else {
        PathBuf::from(raw)
    };
    let resolved = if expanded.is_absolute() { expanded } else { std::env::current_dir()?.join(expanded) };
    Ok(resolved.to_string_lossy().into_owned())
}

pub fn add_agent_to_list(
    existing: &[StoredAgent],
    agent_type: String,
    name: Option<String>,
    env: BTreeMap<String, String>,
    command: Option<String>,
    args: Option<Vec<String>>,
    known_types: &[String],
) -> Result<(Vec<StoredAgent>, String), ConfigError> {
    if !is_valid_agent_type(&agent_type) || (command.is_none() && !known_types.contains(&agent_type)) {
        return Err(ConfigError::Validation(format!("Unknown agent type \"{agent_type}\". Run exterior registry search.")));
    }
    if command.as_deref() == Some("") {
        return Err(ConfigError::Validation("The command is empty.".into()));
    }
    if let Some(key) = env.keys().find(|k| !is_valid_env_name(k)) {
        return Err(ConfigError::Validation(format!("Environment variable \"{key}\" is not a valid name.")));
    }
    let name = name.as_deref().unwrap_or(&agent_type).trim().to_string();
    if name.is_empty() || !is_valid_agent_name(&name) {
        return Err(ConfigError::Validation("Name cannot be empty or contain a line break.".into()));
    }
    if existing.iter().any(|a| a.name == name) {
        return Err(ConfigError::Validation(format!(
            "An agent named \"{name}\" already exists. Pass --name to add another of this type."
        )));
    }
    let mut updated = existing.to_vec();
    let args = command.is_some().then(|| args.unwrap_or_default());
    updated.push(StoredAgent { name: name.clone(), agent_type, env, command, args });
    Ok((updated, name))
}

pub fn remove_agents_from_list(existing: &[StoredAgent], names: &[String]) -> Result<Vec<StoredAgent>, ConfigError> {
    let missing: Vec<String> = names
        .iter()
        .filter(|n| !existing.iter().any(|a| &a.name == *n))
        .map(|n| format!("\"{n}\""))
        .collect();
    if !missing.is_empty() {
        return Err(ConfigError::Validation(format!("No agent is named {}.", missing.join(", "))));
    }
    let drop_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    Ok(existing.iter().filter(|a| !drop_set.contains(a.name.as_str())).cloned().collect())
}

pub struct ConfigWatcher { _watcher: RecommendedWatcher }

pub fn watch_gateway_config(
    paths: ExteriorPaths,
    initial: GatewayConfig,
    settle: Duration,
) -> Result<(ConfigWatcher, mpsc::UnboundedReceiver<LoadedConfig>), ConfigError> {
    let config_dir = paths.config_dir();
    fs::create_dir_all(&config_dir)?;
    let (raw_tx, mut raw_rx) = mpsc::unbounded_channel::<()>();
    let target = paths.config_file().file_name().map(|n| n.to_os_string());
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(ev) = res {
            if ev.paths.is_empty() || ev.paths.iter().any(|p| p.file_name().map(|n| n.to_os_string()) == target) {
                let _ = raw_tx.send(());
            }
        }
    })
    .map_err(|e| ConfigError::Validation(format!("Failed to watch config: {e}")))?;
    watcher.watch(&config_dir, RecursiveMode::NonRecursive).map_err(|e| ConfigError::Validation(format!("Failed to watch config: {e}")))?;

    let (out_tx, out_rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut current = initial;
        while raw_rx.recv().await.is_some() {
            loop {
                tokio::select! {
                    maybe = raw_rx.recv() => if maybe.is_none() { return; },
                    _ = tokio::time::sleep(settle) => break,
                }
            }
            let loaded = read_gateway_config(&paths);
            if loaded.config != current || !loaded.warnings.is_empty() {
                current = loaded.config.clone();
                if out_tx.send(loaded).is_err() { return; }
            }
        }
    });
    Ok((ConfigWatcher { _watcher: watcher }, out_rx))
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn partial_tolerant_parser_preserves_valid_agents_and_collects_warnings() {
        let value = serde_json::json!({
            "agents": [
                { "name": "good", "agentType": "opencode", "env": { "FOO": "bar" } },
                { "name": "broken", "agentType": "Not Valid Type" },
                { "name": "good", "agentType": "claude-acp" },
                { "name": "custom-ok", "agentType": "custom", "command": "my-agent", "args": ["--stdio"] }
            ],
            "workingDirectory": "relative/path",
            "extra": 123
        });

        let loaded = parse_gateway_config_tolerant(&value);
        assert_eq!(loaded.config.agents.len(), 2);
        assert_eq!(loaded.config.agents[0].name, "good");
        assert_eq!(loaded.config.agents[1].name, "custom-ok");
        assert_eq!(loaded.config.working_directory, None);
        assert_eq!(loaded.warnings.len(), 4);
    }

    #[test]
    fn writes_and_reads_config_atomically() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::with_file_store_only(dir.path().to_path_buf());
        let working = dir.path().join("workspace").to_string_lossy().into_owned();
        let config = GatewayConfig {
            agents: vec![StoredAgent {
                name: "work".into(),
                agent_type: "opencode".into(),
                env: BTreeMap::from([("API_KEY".into(), "secret".into())]),
                command: None,
                args: None,
            }],
            working_directory: Some(working),
        };
        write_gateway_config(&paths, &config).unwrap();
        let loaded = read_gateway_config(&paths);
        assert!(loaded.warnings.is_empty());
        assert_eq!(loaded.config, config);
    }
}
