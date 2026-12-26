use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::config::{configured_working_directory, read_gateway_config, usable_working_directory};
use crate::launch::{resolve_on_path, start_process, StartedProcess};
use crate::registry::{load_acp_registry, platform_target, resolve_stored_agent, AgentLaunch};
use crate::shell_path;
use crate::storage::ExteriorPaths;

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCheckResult {
    pub name: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct RpcResponse { id: Option<Value>, error: Option<RpcError>, result: Option<InitResult> }
#[derive(Deserialize)]
struct RpcError { message: Option<String> }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InitResult { protocol_version: Option<Value>, agent_info: Option<AgentInfo> }
#[derive(Deserialize)]
struct AgentInfo { name: Option<String>, version: Option<String> }

pub async fn check_agent(paths: &ExteriorPaths, name: &str) -> AgentCheckResult {
    let started = Instant::now();
    let resolve = async {
        let loaded = read_gateway_config(paths);
        let agent = loaded.config.agents.iter().find(|a| a.name == name)
            .ok_or_else(|| format!("No agent is named \"{name}\"."))?;
        let working_dir = usable_working_directory(&configured_working_directory(paths, &loaded.config))?;
        let path_value = shell_path::resolved_path().await;
        let catalog = if agent.command.is_some() { Vec::new() } else { load_acp_registry(paths, false).await? };
        let launch = resolve_stored_agent(agent, &catalog, platform_target(), |cmd| resolve_on_path(cmd, &path_value))?;
        Ok::<_, String>((launch, path_value, working_dir))
    };
    match resolve.await {
        Ok((launch, path_value, working_dir)) => {
            probe_acp_launch(name, &launch, Some(&path_value), Path::new(&working_dir), PROBE_TIMEOUT).await
        }
        Err(error) => failed_result(name, None, started, error),
    }
}

pub async fn probe_acp_launch(
    name: &str,
    launch: &AgentLaunch,
    path_override: Option<&str>,
    working_directory: &Path,
    timeout: Duration,
) -> AgentCheckResult {
    let started = Instant::now();
    let executable = launch.executable.path.to_string_lossy().into_owned();
    let mut process = match start_process(&launch.executable, &launch.args, &launch.env, path_override, working_directory) {
        Ok(p) => p,
        Err(err) => return failed_result(name, Some(executable), started, format!("Failed to launch agent: {err}")),
    };
    let outcome = run_initialize_handshake(&mut process, timeout).await;
    process.stop().await;
    match outcome {
        Ok(res) => AgentCheckResult {
            name: name.into(),
            ok: true,
            protocol_version: res.protocol_version,
            agent_name: res.agent_info.as_ref().and_then(|i| i.name.clone()),
            agent_version: res.agent_info.and_then(|i| i.version),
            executable: Some(executable),
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: None,
        },
        Err(error) => failed_result(name, Some(executable), started, error),
    }
}

async fn run_initialize_handshake(process: &mut StartedProcess, timeout: Duration) -> Result<InitResult, String> {
    let stdout = process.child.stdout.take().ok_or_else(|| "Agent process has no stdout pipe.".to_string())?;
    let mut stdin = process.child.stdin.take().ok_or_else(|| "Agent process has no stdin pipe.".to_string())?;
    let request = serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": 1, "clientCapabilities": {}, "clientInfo": { "name": "exterior", "version": env!("CARGO_PKG_VERSION") } }
    });
    stdin.write_all(format!("{request}\n").as_bytes()).await.map_err(|e| format!("Failed writing ACP initialize request: {e}"))?;
    stdin.flush().await.map_err(|e| format!("Failed flushing ACP initialize request: {e}"))?;

    let (mut reader, mut line) = (BufReader::new(stdout), String::new());
    let read_result = tokio::time::timeout(timeout, async {
        loop {
            line.clear();
            if reader.read_line(&mut line).await.map_err(|e| format!("Failed reading agent stdout: {e}"))? == 0 {
                return Err("Agent exited before responding to ACP initialize.".into());
            }
            let Ok(resp) = serde_json::from_str::<RpcResponse>(line.trim()) else { continue };
            if resp.id != Some(Value::from(1)) { continue; }
            if let Some(err) = resp.error { return Err(err.message.unwrap_or_else(|| "ACP initialize returned an error.".into())); }
            return resp.result.ok_or_else(|| "ACP initialize response missing result.".into());
        }
    })
    .await;
    drop(stdin);
    read_result.unwrap_or_else(|_| Err(format!("Timed out waiting {}s for ACP initialize response.", timeout.as_secs())))
}

fn failed_result(name: &str, executable: Option<String>, started: Instant, error: String) -> AgentCheckResult {
    AgentCheckResult {
        name: name.into(), ok: false, protocol_version: None, agent_name: None, agent_version: None,
        executable, elapsed_ms: started.elapsed().as_millis() as u64, error: Some(error),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;

    use tempfile::tempdir;

    use crate::launch::{Executable, ExecutableKind};

    use super::*;

    #[tokio::test]
    async fn probes_real_acp_initialize_handshake() {
        let dir = tempdir().unwrap();

        #[cfg(windows)]
        let executable = {
            let script = dir.path().join("mock-agent.cmd");
            fs::write(&script, "@echo off\r\nset /p line=\r\necho {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock-acp\",\"version\":\"0.2.0\"}}}\r\n").unwrap();
            Executable { kind: ExecutableKind::Batch, path: script }
        };

        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            let script = dir.path().join("mock-agent.sh");
            fs::write(&script, "#!/bin/sh\nread line\nprintf '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1,\"agentInfo\":{\"name\":\"mock-acp\",\"version\":\"0.2.0\"}}}\\n'\n").unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            Executable { kind: ExecutableKind::Image, path: script }
        };

        let result = probe_acp_launch("mock", &AgentLaunch { executable, args: Vec::new(), env: BTreeMap::new() }, None, dir.path(), Duration::from_secs(5)).await;
        assert!(result.ok, "unexpected failure: {:?}", result.error);
        assert_eq!(result.agent_name.as_deref(), Some("mock-acp"));
        assert_eq!(result.agent_version.as_deref(), Some("0.2.0"));
        assert_eq!(result.protocol_version, Some(Value::from(1)));
    }
}
