use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::auth::http_client;
use crate::config::{add_agent_to_list, StoredAgent};
use crate::launch::{resolve_on_path, Executable};
use crate::protocol::{is_valid_agent_type, is_valid_env_name, AgentSlot};
use crate::shell_path;
use crate::storage::{atomic_write_private, ExteriorPaths};
use crate::ACP_REGISTRY_URL;

const CACHE_MAX_AGE: Duration = Duration::from_secs(3600);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PackageDistribution {
    pub package: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BinaryDistribution {
    pub cmd: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RegistryAgent {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub npx: Option<PackageDistribution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uvx: Option<PackageDistribution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary: Option<BTreeMap<String, BinaryDistribution>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentLaunch {
    pub executable: Executable,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryAgentStatus {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct LaunchableAgent {
    pub agent: StoredAgent,
    pub launch: AgentLaunch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnavailableAgent {
    pub name: String,
    pub agent_type: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default)]
pub struct ResolvedAgents {
    pub launchable: Vec<LaunchableAgent>,
    pub unavailable: Vec<UnavailableAgent>,
}

impl ResolvedAgents {
    pub fn offered_slots(&self) -> Vec<AgentSlot> {
        self.launchable
            .iter()
            .map(|e| AgentSlot {
                name: e.agent.name.clone(),
                agent_type: e.agent.agent_type.clone(),
            })
            .collect()
    }
    pub fn offered_names(&self) -> Vec<String> {
        self.launchable
            .iter()
            .map(|e| e.agent.name.clone())
            .collect()
    }
}

pub fn platform_target() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-aarch64"),
        ("macos", "x86_64") => Some("darwin-x86_64"),
        ("linux", "aarch64") => Some("linux-aarch64"),
        ("linux", "x86_64") => Some("linux-x86_64"),
        ("windows", "aarch64") => Some("windows-aarch64"),
        ("windows", "x86_64") => Some("windows-x86_64"),
        _ => None,
    }
}

pub fn registry_icon_url(raw: Option<&str>) -> Option<String> {
    let parsed = Url::parse(raw?.trim()).ok()?;
    (parsed.scheme() == "https" && parsed.host_str().is_some()).then(|| parsed.to_string())
}

#[derive(Deserialize)]
struct RawRegistry {
    agents: Vec<Value>,
}

#[derive(Deserialize)]
struct RawAgent {
    id: String,
    name: Option<String>,
    description: Option<String>,
    icon: Option<String>,
    distribution: Option<RawDistribution>,
}

#[derive(Deserialize)]
struct RawDistribution {
    npx: Option<Value>,
    uvx: Option<Value>,
    binary: Option<BTreeMap<String, Value>>,
}

#[derive(Deserialize)]
struct RawDist {
    package: Option<String>,
    cmd: Option<String>,
    args: Option<Vec<String>>,
    env: Option<BTreeMap<String, Value>>,
}

fn filter_env(raw: Option<BTreeMap<String, Value>>) -> BTreeMap<String, String> {
    raw.unwrap_or_default()
        .into_iter()
        .filter_map(|(k, v)| {
            is_valid_env_name(&k).then(|| v.as_str().map(|s| (k, s.to_string())))?
        })
        .collect()
}

pub fn parse_registry_agents(text: &str) -> Option<Vec<RegistryAgent>> {
    let raw: RawRegistry = serde_json::from_str(text).ok()?;
    let mut seen = HashSet::new();
    let parse_pkg = |v: Value| -> Option<PackageDistribution> {
        let d: RawDist = serde_json::from_value(v).ok()?;
        Some(PackageDistribution {
            package: d.package.filter(|s| !s.is_empty())?,
            args: d.args.unwrap_or_default(),
            env: filter_env(d.env),
        })
    };
    let parse_bin = |v: Value| -> Option<BinaryDistribution> {
        let d: RawDist = serde_json::from_value(v).ok()?;
        Some(BinaryDistribution {
            cmd: d.cmd.filter(|s| !s.is_empty())?,
            args: d.args.unwrap_or_default(),
            env: filter_env(d.env),
        })
    };
    Some(
        raw.agents
            .into_iter()
            .filter_map(|v| serde_json::from_value::<RawAgent>(v).ok())
            .filter(|a| !a.id.is_empty() && seen.insert(a.id.clone()))
            .map(|a| {
                let dist = a.distribution;
                let binary = dist.as_ref().and_then(|d| d.binary.as_ref()).map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| parse_bin(v.clone()).map(|b| (k.clone(), b)))
                        .collect()
                });
                RegistryAgent {
                    name: a
                        .name
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| a.id.clone()),
                    description: a.description.filter(|s| !s.is_empty()),
                    icon: registry_icon_url(a.icon.as_deref()),
                    npx: dist
                        .as_ref()
                        .and_then(|d| d.npx.clone())
                        .and_then(parse_pkg),
                    uvx: dist.and_then(|d| d.uvx).and_then(parse_pkg),
                    binary,
                    id: a.id,
                }
            })
            .collect(),
    )
}

pub async fn load_acp_registry(
    paths: &ExteriorPaths,
    force_refresh: bool,
) -> Result<Vec<RegistryAgent>, String> {
    let cache_path = paths.registry_cache_file();
    let cached = fs::read_to_string(&cache_path).ok().and_then(|t| {
        fs::metadata(&cache_path)
            .ok()?
            .modified()
            .ok()
            .map(|m| (t, m))
    });
    if !force_refresh {
        if let Some((ref text, mtime)) = cached {
            if SystemTime::now()
                .duration_since(mtime)
                .is_ok_and(|age| age < CACHE_MAX_AGE)
            {
                if let Some(agents) = parse_registry_agents(text) {
                    return Ok(agents);
                }
            }
        }
    }
    if let Ok(client) = http_client() {
        if let Ok(resp) = client
            .get(ACP_REGISTRY_URL)
            .timeout(Duration::from_secs(10))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(text) = resp.text().await {
                    if let Some(agents) = parse_registry_agents(&text) {
                        let _ = atomic_write_private(&cache_path, text.as_bytes());
                        return Ok(agents);
                    }
                }
            }
        }
    }
    cached
        .and_then(|(t, _)| parse_registry_agents(&t))
        .ok_or_else(|| "Cannot read the ACP registry.".into())
}

fn merge_env(
    base: &BTreeMap<String, String>,
    extra: Option<&BTreeMap<String, String>>,
) -> BTreeMap<String, String> {
    let mut env = base.clone();
    if let Some(extra) = extra {
        env.extend(extra.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    env
}

pub fn launch_for_entry(
    entry: &RegistryAgent,
    platform: Option<&str>,
    user_env: Option<&BTreeMap<String, String>>,
    resolve: impl Fn(&str) -> Option<Executable>,
) -> Result<AgentLaunch, String> {
    if let Some((tool, dist)) = entry
        .npx
        .as_ref()
        .map(|d| ("npx", d))
        .or_else(|| entry.uvx.as_ref().map(|d| ("uvx", d)))
    {
        let executable = resolve(tool).ok_or_else(|| format!("\"{tool}\" is not installed."))?;
        let mut args = if tool == "npx" {
            vec!["-y".into()]
        } else {
            Vec::new()
        };
        args.push(dist.package.clone());
        args.extend(dist.args.iter().cloned());
        return Ok(AgentLaunch {
            executable,
            args,
            env: merge_env(&dist.env, user_env),
        });
    }
    if let Some(binaries) = &entry.binary {
        let dist = platform.and_then(|p| binaries.get(p)).ok_or_else(|| {
            format!(
                "Agent type \"{}\" has no build for this platform.",
                entry.id
            )
        })?;
        let base = dist
            .cmd
            .rsplit(['/', '\\'])
            .next()
            .filter(|b| !b.is_empty() && *b != "." && *b != "..")
            .ok_or_else(|| "The registry command is not a file name.".to_string())?;
        let lower = base.to_ascii_lowercase();
        let cmd = [".exe", ".com", ".cmd", ".bat"]
            .iter()
            .find_map(|ext| {
                lower
                    .ends_with(ext)
                    .then(|| &base[..base.len() - ext.len()])
            })
            .unwrap_or(base);
        if cmd.is_empty() {
            return Err("The registry command is not a file name.".into());
        }
        let executable = resolve(cmd).ok_or_else(|| format!("\"{cmd}\" is not installed."))?;
        return Ok(AgentLaunch {
            executable,
            args: dist.args.clone(),
            env: merge_env(&dist.env, user_env),
        });
    }
    Err(format!("Agent type \"{}\" has no launch method.", entry.id))
}

pub fn resolve_stored_agent(
    agent: &StoredAgent,
    catalog: &[RegistryAgent],
    platform: Option<&str>,
    resolve: impl Fn(&str) -> Option<Executable>,
) -> Result<AgentLaunch, String> {
    if let Some(cmd) = &agent.command {
        let executable =
            resolve(cmd).ok_or_else(|| format!("\"{cmd}\" is not installed or not on PATH."))?;
        return Ok(AgentLaunch {
            executable,
            args: agent.args.clone().unwrap_or_default(),
            env: agent.env.clone(),
        });
    }
    let entry = catalog
        .iter()
        .find(|e| e.id == agent.agent_type)
        .ok_or_else(|| {
            format!(
                "Agent type \"{}\" was not found in the ACP registry.",
                agent.agent_type
            )
        })?;
    launch_for_entry(entry, platform, Some(&agent.env), resolve)
}

pub fn resolve_all_agents(
    agents: &[StoredAgent],
    catalog: &[RegistryAgent],
    platform: Option<&str>,
    path_value: &str,
) -> ResolvedAgents {
    let mut resolved = ResolvedAgents::default();
    for agent in agents {
        match resolve_stored_agent(agent, catalog, platform, |cmd| {
            resolve_on_path(cmd, path_value)
        }) {
            Ok(launch) => resolved.launchable.push(LaunchableAgent {
                agent: agent.clone(),
                launch,
            }),
            Err(reason) => resolved.unavailable.push(UnavailableAgent {
                name: agent.name.clone(),
                agent_type: agent.agent_type.clone(),
                reason,
            }),
        }
    }
    resolved
}

pub async fn add_configured_agent(
    paths: &ExteriorPaths,
    agent_type: Option<String>,
    command: Option<Vec<String>>,
    name: Option<String>,
    env: BTreeMap<String, String>,
) -> Result<(String, String), String> {
    let (resolved_type, resolved_cmd, resolved_args, known_types) = match (agent_type, command) {
        (Some(id), None) => {
            let catalog = load_acp_registry(paths, false).await?;
            let entry = catalog.iter().find(|e| e.id == id).ok_or_else(|| {
                format!("Unknown agent type \"{id}\". Run exterior registry search.")
            })?;
            if !is_valid_agent_type(&entry.id) {
                return Err(format!("Agent type \"{}\" cannot be used.", entry.id));
            }
            let path_value = shell_path::resolved_path().await;
            launch_for_entry(entry, platform_target(), None, |cmd| {
                resolve_on_path(cmd, &path_value)
            })?;
            (entry.id.clone(), None, None, vec![entry.id.clone()])
        }
        (None, Some(cmd)) if !cmd.is_empty() => {
            let mut iter = cmd.into_iter();
            if name.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return Err("A command needs a name.".into());
            }
            (
                "custom".into(),
                Some(iter.next().unwrap_or_default()),
                Some(iter.collect()),
                Vec::new(),
            )
        }
        _ => return Err("Choose an agent type or enter a command.".into()),
    };
    let added_type = resolved_type.clone();
    let added_name = crate::config::edit_gateway_config(paths, |config| {
        let (updated, added_name) = add_agent_to_list(
            &config.agents,
            resolved_type,
            name,
            env,
            resolved_cmd,
            resolved_args,
            &known_types,
        )?;
        config.agents = updated;
        Ok(added_name)
    })
    .map_err(|e| e.to_string())?;
    Ok((added_name, added_type))
}

pub async fn search_registry_types(
    paths: &ExteriorPaths,
    query: Option<&str>,
) -> Result<Vec<RegistryAgentStatus>, String> {
    let catalog = load_acp_registry(paths, false).await?;
    let path_value = shell_path::resolved_path().await;
    let platform = platform_target();
    let lower = query
        .map(|q| q.trim().to_ascii_lowercase())
        .filter(|q| !q.is_empty());
    Ok(catalog
        .iter()
        .filter(|e| {
            lower.as_ref().is_none_or(|q| {
                format!(
                    "{} {} {}",
                    e.id,
                    e.name,
                    e.description.as_deref().unwrap_or("")
                )
                .to_ascii_lowercase()
                .contains(q)
            })
        })
        .map(|e| {
            let res = launch_for_entry(e, platform, None, |cmd| resolve_on_path(cmd, &path_value));
            RegistryAgentStatus {
                id: e.id.clone(),
                name: e.name.clone(),
                description: e.description.clone(),
                icon: e.icon.clone(),
                ready: res.is_ok(),
                reason: res.err(),
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use crate::launch::ExecutableKind;

    use super::*;

    const SAMPLE_REGISTRY: &str = r#"{
      "version": "1.0.0",
      "agents": [
        { "id": "", "name": "Missing" },
        {
          "id": "claude-acp",
          "name": "Claude Agent",
          "icon": "https://cdn.agentclientprotocol.com/registry/v1/latest/claude-acp.svg",
          "distribution": {
            "npx": { "package": "@agentclientprotocol/claude-agent-acp@0.89.1" },
            "binary": { "darwin-aarch64": { "cmd": "./claude", "args": ["acp"] } }
          }
        },
        {
          "id": "opencode",
          "name": "OpenCode",
          "icon": "http://cdn.agentclientprotocol.com/opencode.svg",
          "distribution": {
            "binary": { "windows-x86_64": { "cmd": ".\\dist\\opencode.exe", "args": ["acp"] } }
          }
        }
      ]
    }"#;

    #[test]
    fn parses_registry_and_resolves_truthful_diagnostics() {
        let agents = parse_registry_agents(SAMPLE_REGISTRY).unwrap();
        assert_eq!(agents.len(), 2);
        assert_eq!(
            agents[0].icon.as_deref(),
            Some("https://cdn.agentclientprotocol.com/registry/v1/latest/claude-acp.svg")
        );
        assert_eq!(agents[1].icon, None);

        let resolver = |cmd: &str| {
            (cmd == "npx" || cmd == "opencode").then(|| Executable {
                kind: ExecutableKind::Image,
                path: PathBuf::from(format!("/bin/{cmd}")),
            })
        };
        let claude = launch_for_entry(&agents[0], Some("darwin-aarch64"), None, resolver).unwrap();
        assert_eq!(
            claude.args,
            vec!["-y", "@agentclientprotocol/claude-agent-acp@0.89.1"]
        );
        let opencode =
            launch_for_entry(&agents[1], Some("windows-x86_64"), None, resolver).unwrap();
        assert_eq!(opencode.executable.path, PathBuf::from("/bin/opencode"));
        assert_eq!(opencode.args, vec!["acp"]);
        assert!(resolve_stored_agent(
            &StoredAgent {
                name: "broken".into(),
                agent_type: "unknown-agent".into(),
                env: BTreeMap::new(),
                command: None,
                args: None
            },
            &agents,
            Some("windows-x86_64"),
            resolver
        )
        .is_err());
    }
}
