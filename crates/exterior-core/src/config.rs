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
        let command = a.command.map(|cmd| {
            std::iter::once(cmd)
                .chain(a.args.unwrap_or_default())
                .collect()
        });
        Self {
            name: a.name,
            agent_type: a.agent_type,
            env_names,
            command,
        }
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
pub struct WorkingDirectoryInfo {
    pub working_directory: String,
    pub source: WorkingDirectorySource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkingDirectorySource {
    Chosen,
    Default,
}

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

pub fn parse_gateway_config(value: &Value) -> Result<GatewayConfig, ConfigError> {
    let Some(record) = value.as_object() else {
        return Err(ConfigError::Validation(
            "Configuration must be an object.".into(),
        ));
    };
    for key in record.keys() {
        if !matches!(key.as_str(), "agents" | "workingDirectory") {
            return Err(ConfigError::Validation(format!("Unknown field \"{key}\".")));
        }
    }

    let mut agents = Vec::new();
    let mut seen = HashSet::new();
    match record.get("agents") {
        None => {}
        Some(Value::Array(items)) => {
            for (index, item) in items.iter().enumerate() {
                let agent = parse_stored_agent(item, index)?;
                if !seen.insert(agent.name.clone()) {
                    return Err(ConfigError::Validation(format!(
                        "agents[{index}] names \"{}\" twice.",
                        agent.name
                    )));
                }
                agents.push(agent);
            }
        }
        Some(_) => {
            return Err(ConfigError::Validation("\"agents\" must be a list.".into()));
        }
    }

    let working_directory = match record.get("workingDirectory") {
        None | Some(Value::Null) => None,
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(ConfigError::Validation(
                    "\"workingDirectory\" must be a non-empty path.".into(),
                ));
            }
            if !Path::new(trimmed).is_absolute() {
                return Err(ConfigError::Validation(
                    "\"workingDirectory\" must be absolute.".into(),
                ));
            }
            Some(trimmed.to_string())
        }
        Some(_) => {
            return Err(ConfigError::Validation(
                "\"workingDirectory\" must be a non-empty path.".into(),
            ));
        }
    };

    Ok(GatewayConfig {
        agents,
        working_directory,
    })
}

fn parse_stored_agent(value: &Value, index: usize) -> Result<StoredAgent, ConfigError> {
    let at = format!("agents[{index}]");
    let raw: RawAgent = serde_json::from_value(value.clone())
        .map_err(|e| ConfigError::Validation(format!("{at}: {e}")))?;
    if raw.name.trim().is_empty() || !is_valid_agent_name(&raw.name) {
        return Err(ConfigError::Validation(format!("{at} needs a valid name.")));
    }
    if !is_valid_agent_type(&raw.agent_type) {
        return Err(ConfigError::Validation(format!(
            "{at} has unknown agent type \"{}\".",
            raw.agent_type
        )));
    }
    let env = raw.env.unwrap_or_default();
    if let Some(bad) = env.keys().find(|k| !is_valid_env_name(k)) {
        return Err(ConfigError::Validation(format!(
            "{at} has invalid env entry \"{bad}\"."
        )));
    }
    let (command, args) = match (raw.command, raw.args) {
        (None, None) => (None, None),
        (Some(cmd), args) if !cmd.is_empty() => (Some(cmd), Some(args.unwrap_or_default())),
        _ => return Err(ConfigError::Validation(format!("{at} needs a command."))),
    };
    Ok(StoredAgent {
        name: raw.name,
        agent_type: raw.agent_type,
        env,
        command,
        args,
    })
}

pub fn read_gateway_config(paths: &ExteriorPaths) -> Result<GatewayConfig, ConfigError> {
    let path = paths.config_file();
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(GatewayConfig::default()),
        Err(_) => {
            return Err(ConfigError::Validation(format!(
                "Cannot read {}.",
                path.display()
            )));
        }
    };
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| ConfigError::Validation(format!("Cannot read {} as JSON.", path.display())))?;
    parse_gateway_config(&value)
}

pub fn write_gateway_config(
    paths: &ExteriorPaths,
    config: &GatewayConfig,
) -> Result<(), ConfigError> {
    with_file_lock(&paths.locks_dir().join("config.lock"), || {
        write_config_unlocked(paths, config)
    })?;
    Ok(())
}

pub fn edit_gateway_config<T>(
    paths: &ExteriorPaths,
    mutate: impl FnOnce(&mut GatewayConfig) -> Result<T, ConfigError>,
) -> Result<T, ConfigError> {
    let mut output = None;
    let mut err_out = None;
    with_file_lock(&paths.locks_dir().join("config.lock"), || {
        let mut config = match read_gateway_config(paths) {
            Ok(c) => c,
            Err(err) => {
                err_out = Some(err);
                return Ok(());
            }
        };
        match mutate(&mut config) {
            Ok(val) => {
                write_config_unlocked(paths, &config)?;
                output = Some(val);
            }
            Err(err) => {
                err_out = Some(err);
            }
        }
        Ok(())
    })?;
    if let Some(err) = err_out {
        return Err(err);
    }
    Ok(output.expect("edit_gateway_config produced neither value nor error"))
}

fn write_config_unlocked(
    paths: &ExteriorPaths,
    config: &GatewayConfig,
) -> Result<(), StorageError> {
    let mut bytes = serde_json::to_vec_pretty(config)?;
    bytes.push(b'\n');
    atomic_write_private(&paths.config_file(), &bytes)
}

pub fn configured_working_directory(paths: &ExteriorPaths, config: &GatewayConfig) -> String {
    config
        .working_directory
        .clone()
        .unwrap_or_else(|| paths.default_working_dir().to_string_lossy().into_owned())
}

pub fn working_directory_info(
    paths: &ExteriorPaths,
    config: &GatewayConfig,
) -> WorkingDirectoryInfo {
    let source = if config.working_directory.is_some() {
        WorkingDirectorySource::Chosen
    } else {
        WorkingDirectorySource::Default
    };
    WorkingDirectoryInfo {
        working_directory: configured_working_directory(paths, config),
        source,
    }
}

pub fn usable_working_directory(directory: &str) -> Result<String, String> {
    fs::create_dir_all(directory)
        .map_err(|e| format!("Cannot use {directory} as the working directory: {e}"))?;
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
    let resolved = if expanded.is_absolute() {
        expanded
    } else {
        std::env::current_dir()?.join(expanded)
    };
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
    if !is_valid_agent_type(&agent_type)
        || (command.is_none() && !known_types.contains(&agent_type))
    {
        return Err(ConfigError::Validation(format!(
            "Unknown agent type \"{agent_type}\". Run exterior registry search."
        )));
    }
    if command.as_deref() == Some("") {
        return Err(ConfigError::Validation("The command is empty.".into()));
    }
    if let Some(key) = env.keys().find(|k| !is_valid_env_name(k)) {
        return Err(ConfigError::Validation(format!(
            "Environment variable \"{key}\" is not a valid name."
        )));
    }
    let name = name.as_deref().unwrap_or(&agent_type).trim().to_string();
    if name.is_empty() || !is_valid_agent_name(&name) {
        return Err(ConfigError::Validation(
            "Name cannot be empty or contain a line break.".into(),
        ));
    }
    if existing.iter().any(|a| a.name == name) {
        return Err(ConfigError::Validation(format!(
            "An agent named \"{name}\" already exists. Pass --name to add another of this type."
        )));
    }
    let mut updated = existing.to_vec();
    let args = command.is_some().then(|| args.unwrap_or_default());
    updated.push(StoredAgent {
        name: name.clone(),
        agent_type,
        env,
        command,
        args,
    });
    Ok((updated, name))
}

pub fn remove_agents_from_list(
    existing: &[StoredAgent],
    names: &[String],
) -> Result<Vec<StoredAgent>, ConfigError> {
    let missing: Vec<String> = names
        .iter()
        .filter(|n| !existing.iter().any(|a| &a.name == *n))
        .map(|n| format!("\"{n}\""))
        .collect();
    if !missing.is_empty() {
        return Err(ConfigError::Validation(format!(
            "No agent is named {}.",
            missing.join(", ")
        )));
    }
    let drop_set: HashSet<&str> = names.iter().map(String::as_str).collect();
    Ok(existing
        .iter()
        .filter(|a| !drop_set.contains(a.name.as_str()))
        .cloned()
        .collect())
}

pub struct ConfigWatcher {
    _watcher: RecommendedWatcher,
}

pub fn watch_gateway_config(
    paths: ExteriorPaths,
    initial: GatewayConfig,
    settle: Duration,
) -> Result<
    (
        ConfigWatcher,
        mpsc::UnboundedReceiver<Result<GatewayConfig, String>>,
    ),
    ConfigError,
> {
    let config_dir = paths.config_dir();
    fs::create_dir_all(&config_dir)?;
    let (raw_tx, mut raw_rx) = mpsc::unbounded_channel::<()>();
    let target = paths.config_file().file_name().map(|n| n.to_os_string());
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(ev) = res {
            if ev.paths.is_empty()
                || ev
                    .paths
                    .iter()
                    .any(|p| p.file_name().map(|n| n.to_os_string()) == target)
            {
                let _ = raw_tx.send(());
            }
        }
    })
    .map_err(|e| ConfigError::Validation(format!("Failed to watch config: {e}")))?;
    watcher
        .watch(&config_dir, RecursiveMode::NonRecursive)
        .map_err(|e| ConfigError::Validation(format!("Failed to watch config: {e}")))?;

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
            match read_gateway_config(&paths) {
                Ok(config) if config != current => {
                    current = config.clone();
                    if out_tx.send(Ok(config)).is_err() {
                        return;
                    }
                }
                Ok(_) => {}
                Err(err) => {
                    if out_tx.send(Err(err.to_string())).is_err() {
                        return;
                    }
                }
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
    fn parser_rejects_unknown_fields_and_invalid_entries() {
        let bad_field = serde_json::json!({ "agents": [], "extra": 123 });
        assert!(parse_gateway_config(&bad_field).is_err());

        let bad_agent = serde_json::json!({
            "agents": [{ "name": "broken", "agentType": "Not Valid Type" }]
        });
        assert!(parse_gateway_config(&bad_agent).is_err());

        let relative_dir = serde_json::json!({ "workingDirectory": "relative/path" });
        assert!(parse_gateway_config(&relative_dir).is_err());
    }

    #[test]
    fn writes_and_reads_config_atomically() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::from_home(dir.path().to_path_buf());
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
        let loaded = read_gateway_config(&paths).unwrap();
        assert_eq!(loaded, config);
    }
}
