use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{Sink, SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch, Mutex, OwnedSemaphorePermit, RwLock, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

use crate::auth::{login_again_message, now_ms, parse_relay_url, usable_sign_in, AuthError};
use crate::config::{
    configured_working_directory, read_gateway_config, usable_working_directory,
    watch_gateway_config, GatewayConfig,
};
use crate::dpop::DeviceKey;
use crate::ensure_crypto_provider;
use crate::launch::{start_process, StartedProcess};
use crate::protocol::{
    agent_socket_path, consume_agent_bytes, current_platform, flush_agent_bytes,
    parse_relay_message_value, relay_websocket_url, websocket_text_to_agent_line, DeviceToRelay,
    HelloMessage, KnownDevicePlatform, OpenFailedMessage, ParsedRelayMessage, ProtocolError,
    RelayToDevice, CLOSE_BINARY_DATA, CLOSE_DEVICE_REPLACED, CLOSE_DEVICE_REVOKED,
    CLOSE_FRAME_TOO_LARGE, CLOSE_POLICY_VIOLATION, DEVICE_SOCKET_PATH, FRAME_BYTES, HEARTBEAT_SECS,
    MAX_UNSENT_BYTES,
};
use crate::registry::{
    load_acp_registry, platform_target, resolve_all_agents, RegistryAgent, ResolvedAgents,
    UnavailableAgent,
};
use crate::shell_path;
use crate::storage::{DaemonState, DaemonStatus, ExteriorPaths};

const MAX_RETRY_SECS: u64 = 30;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaemonOutcome {
    Stopped,
    AlreadyRunning,
    LoginRequired(String),
    Failed(String),
}

pub struct DaemonOptions {
    pub paths: ExteriorPaths,
    pub relay_url: String,
    pub hostname: String,
    pub heartbeat: Duration,
    pub cancel: watch::Receiver<bool>,
    pub on_state: Arc<dyn Fn(DaemonState) + Send + Sync>,
    pub on_log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl DaemonOptions {
    pub fn new(
        paths: ExteriorPaths,
        relay_url: String,
        hostname: String,
        cancel: watch::Receiver<bool>,
        on_state: Arc<dyn Fn(DaemonState) + Send + Sync>,
        on_log: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Self {
        Self {
            paths,
            relay_url,
            hostname,
            heartbeat: Duration::from_secs(HEARTBEAT_SECS),
            cancel,
            on_state,
            on_log,
        }
    }
}

struct SharedHostState {
    working_directory: String,
    resolved: ResolvedAgents,
    catalog: Vec<RegistryAgent>,
    path_value: String,
    device_tx: Option<mpsc::UnboundedSender<DeviceToRelay>>,
}

type SessionHandle = (watch::Sender<bool>, JoinHandle<()>);

struct DaemonHost {
    relay_url: String,
    device_key: DeviceKey,
    hostname: String,
    platform: KnownDevicePlatform,
    heartbeat: Duration,
    state: RwLock<SharedHostState>,
    sessions: Mutex<HashMap<String, SessionHandle>>,
    on_log: Arc<dyn Fn(&str) + Send + Sync>,
}

impl DaemonHost {
    fn build_hello(&self, s: &SharedHostState) -> Result<HelloMessage, ProtocolError> {
        HelloMessage::new(
            self.hostname.clone(),
            s.working_directory.clone(),
            s.resolved.offered_slots(),
            self.platform,
        )
    }

    async fn send_open_failed(&self, connection_id: String, message: &str) {
        if let Some(tx) = self.state.read().await.device_tx.clone() {
            let _ = tx.send(DeviceToRelay::OpenFailed(OpenFailedMessage::new(
                connection_id,
                message,
            )));
        }
    }

    async fn apply_config(
        &self,
        paths: &ExteriorPaths,
        config: &GatewayConfig,
    ) -> (Vec<String>, Vec<UnavailableAgent>) {
        let next_dir = usable_working_directory(&configured_working_directory(paths, config))
            .map_err(|m| (self.on_log)(&m))
            .ok();
        let path_value = shell_path::resolved_path().await;
        let needs_catalog = {
            let g = self.state.read().await;
            config
                .agents
                .iter()
                .any(|a| a.command.is_none() && !g.catalog.iter().any(|c| c.id == a.agent_type))
        };
        let fresh_catalog = if needs_catalog {
            load_acp_registry(paths, true)
                .await
                .map_err(|m| (self.on_log)(&m))
                .ok()
        } else {
            None
        };
        let (hello, tx, offered, unavailable) = {
            let mut g = self.state.write().await;
            g.path_value = path_value;
            if let Some(dir) = next_dir {
                g.working_directory = dir;
            }
            if let Some(cat) = fresh_catalog {
                g.catalog = cat;
            }
            g.resolved =
                resolve_all_agents(&config.agents, &g.catalog, platform_target(), &g.path_value);
            (
                self.build_hello(&g),
                g.device_tx.clone(),
                g.resolved.offered_names(),
                g.resolved.unavailable.clone(),
            )
        };
        if let (Ok(hello), Some(tx)) = (hello, tx) {
            let _ = tx.send(DeviceToRelay::Hello(hello));
        }
        (offered, unavailable)
    }

    async fn handle_open(self: &Arc<Self>, connection_id: String, agent_name: String) {
        if self.sessions.lock().await.contains_key(&connection_id) {
            return;
        }
        let lookup = {
            let g = self.state.read().await;
            g.resolved
                .launchable
                .iter()
                .find(|e| e.agent.name == agent_name)
                .map(|e| {
                    (
                        e.launch.clone(),
                        PathBuf::from(&g.working_directory),
                        g.path_value.clone(),
                    )
                })
                .ok_or_else(|| {
                    g.resolved
                        .unavailable
                        .iter()
                        .find(|e| e.name == agent_name)
                        .map(|e| e.reason.clone())
                        .unwrap_or_else(|| "That agent is not configured.".into())
                })
        };
        let (launch, dir, path_val) = match lookup {
            Ok(v) => v,
            Err(reason) => return self.send_open_failed(connection_id, &reason).await,
        };
        let process = match start_process(
            &launch.executable,
            &launch.args,
            &launch.env,
            Some(&path_val),
            &dir,
        ) {
            Ok(p) => p,
            Err(err) => return self.send_open_failed(connection_id, &err.to_string()).await,
        };
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let (host, cid) = (Arc::clone(self), connection_id.clone());
        let handle = tokio::spawn(async move {
            host.carry_agent_connection(cid.clone(), process, cancel_rx)
                .await;
            host.sessions.lock().await.remove(&cid);
        });
        self.sessions
            .lock()
            .await
            .insert(connection_id, (cancel_tx, handle));
    }

    async fn carry_agent_connection(
        self: &Arc<Self>,
        connection_id: String,
        mut process: StartedProcess,
        mut cancel: watch::Receiver<bool>,
    ) {
        let connect = async {
            let req = signed_ws_request(
                &self.relay_url,
                &agent_socket_path(&connection_id),
                &self.device_key,
                None,
            )?;
            tokio::time::timeout(
                HANDSHAKE_TIMEOUT,
                tokio_tungstenite::connect_async_with_config(req, Some(ws_config()), false),
            )
            .await
            .map_err(|_| "Timed out connecting agent socket.".to_string())?
            .map(|(s, _)| s)
            .map_err(|e| e.to_string())
        };
        let ws_stream = match connect.await {
            Ok(s) => s,
            Err(msg) => {
                self.send_open_failed(connection_id, &msg).await;
                process.stop().await;
                return;
            }
        };
        let (Some(mut stdout), Some(mut stdin)) =
            (process.child.stdout().take(), process.child.stdin().take())
        else {
            process.stop().await;
            return;
        };

        let (mut ws_write, mut ws_read) = ws_stream.split();
        let (frame_tx, mut frame_rx) = mpsc::channel::<(String, OwnedSemaphorePermit)>(64);
        let (overflow_tx, mut overflow_rx) = mpsc::channel::<()>(1);
        let budget = Arc::new(Semaphore::new(MAX_UNSENT_BYTES));
        let stdout_budget = Arc::clone(&budget);

        let stdout_task = tokio::spawn(async move {
            let mut pending = Vec::new();
            let mut buf = vec![0u8; 16_384];
            while let Ok(n) = stdout.read(&mut buf).await {
                let res = if n == 0 {
                    flush_agent_bytes(&mut pending).map(|o| o.into_iter().collect())
                } else {
                    consume_agent_bytes(&mut pending, &buf[..n])
                };
                match res {
                    Ok(frames) => {
                        for frame in frames {
                            let charge = frame.len().clamp(1, MAX_UNSENT_BYTES);
                            let Ok(permit) = Arc::clone(&stdout_budget)
                                .acquire_many_owned(charge as u32)
                                .await
                            else {
                                return;
                            };
                            if frame_tx.send((frame, permit)).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(_) => {
                        let _ = overflow_tx.send(()).await;
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
        });

        let mut heartbeat = tokio::time::interval(self.heartbeat);
        heartbeat.tick().await;
        let mut awaiting_pong = false;
        let close_reason = loop {
            tokio::select! {
                _ = cancel.changed() => {
                    if *cancel.borrow() {
                        break Some((CloseCode::Away, "device_stopping"));
                    }
                }
                _ = overflow_rx.recv() => {
                    break Some((CloseCode::from(CLOSE_FRAME_TOO_LARGE), "frame_too_large"));
                }
                maybe = frame_rx.recv() => match maybe {
                    Some((frame, permit)) => {
                        let sent = ws_write.send(Message::Text(frame.into())).await;
                        drop(permit);
                        if sent.is_err() {
                            break None;
                        }
                    }
                    None => break Some((CloseCode::Normal, "agent_exited")),
                },
                maybe = ws_read.next() => match maybe {
                    Some(Ok(Message::Text(text))) => {
                        if let Some(line) = websocket_text_to_agent_line(text.as_str()) {
                            if stdin.write_all(line.as_bytes()).await.is_err() {
                                break Some((CloseCode::Normal, "agent_exited"));
                            }
                            let _ = stdin.flush().await;
                        }
                    }
                    Some(Ok(Message::Binary(_))) => {
                        break Some((CloseCode::from(CLOSE_BINARY_DATA), "binary"));
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws_write.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Pong(_))) => awaiting_pong = false,
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(WsError::Capacity(_))) => {
                        break Some((CloseCode::from(CLOSE_FRAME_TOO_LARGE), "frame_too_large"));
                    }
                    _ => break None,
                },
                _ = heartbeat.tick() => {
                    if awaiting_pong || ws_write.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break None;
                    }
                    awaiting_pong = true;
                }
            }
        };
        if let Some((code, reason)) = close_reason {
            close_ws(&mut ws_write, code, reason).await;
        }
        drop(stdin);
        stdout_task.abort();
        process.stop().await;
    }

    async fn stop_all_sessions(&self) {
        let sessions: Vec<_> = self.sessions.lock().await.drain().map(|(_, s)| s).collect();
        for (tx, _) in &sessions {
            let _ = tx.send(true);
        }
        for (_, h) in sessions {
            let _ = tokio::time::timeout(Duration::from_secs(4), h).await;
        }
    }
}

fn ws_config() -> WebSocketConfig {
    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(FRAME_BYTES);
    cfg.max_frame_size = Some(FRAME_BYTES);
    cfg
}

fn signed_ws_request(
    relay_url: &str,
    path: &str,
    key: &DeviceKey,
    access_token: Option<&str>,
) -> Result<tokio_tungstenite::tungstenite::http::Request<()>, String> {
    let ws_url = relay_websocket_url(relay_url, path).map_err(|e| e.to_string())?;
    let proof = key
        .dpop_proof("GET", &ws_url, access_token, None)
        .map_err(|e| e.to_string())?;
    let mut req = ws_url.into_client_request().map_err(|e| e.to_string())?;
    if let Some(tok) = access_token {
        let value = HeaderValue::from_str(&format!("DPoP {tok}"))
            .map_err(|e| format!("invalid Authorization header: {e}"))?;
        req.headers_mut().insert("Authorization", value);
    }
    let proof_value =
        HeaderValue::from_str(&proof).map_err(|e| format!("invalid DPoP header: {e}"))?;
    req.headers_mut().insert("DPoP", proof_value);
    Ok(req)
}

async fn close_ws<S: Sink<Message> + Unpin>(ws: &mut S, code: CloseCode, reason: &'static str) {
    let _ = ws
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
    let _ = ws.close().await;
}

fn log_unavailable_agents(
    on_log: &Arc<dyn Fn(&str) + Send + Sync>,
    unavailable: &[UnavailableAgent],
) {
    for u in unavailable {
        (on_log)(&format!(
            "Agent \"{}\" cannot be offered: {}",
            u.name, u.reason
        ));
    }
}

struct StateReporter {
    paths: ExteriorPaths,
    state: Mutex<DaemonState>,
    on_state: Arc<dyn Fn(DaemonState) + Send + Sync>,
}

impl StateReporter {
    fn new(
        paths: ExteriorPaths,
        relay_url: &str,
        agents: Vec<String>,
        on_state: Arc<dyn Fn(DaemonState) + Send + Sync>,
    ) -> Self {
        let initial = DaemonState {
            relay_url: relay_url.to_string(),
            pid: std::process::id(),
            status: DaemonStatus::Connecting,
            since: now_ms(),
            agents,
            message: None,
        };
        let _ = paths.write_daemon_state(&initial);
        on_state(initial.clone());
        Self {
            paths,
            state: Mutex::new(initial),
            on_state,
        }
    }

    async fn update(&self, mutate: impl FnOnce(&mut DaemonState)) {
        let snapshot = {
            let mut g = self.state.lock().await;
            mutate(&mut g);
            g.clone()
        };
        let _ = self.paths.write_daemon_state(&snapshot);
        (self.on_state)(snapshot);
    }

    async fn set_status(&self, status: DaemonStatus, message: Option<String>) {
        self.update(|s| {
            if s.status != status {
                s.since = now_ms();
                s.status = status;
            }
            s.message = message;
        })
        .await;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SocketEnd {
    Disconnected,
    Failed,
    Unauthorized,
    Forbidden,
    UnsupportedVersion,
    Replaced,
    Revoked,
}

pub async fn run_daemon(mut options: DaemonOptions) -> DaemonOutcome {
    ensure_crypto_provider();
    let relay_url = match parse_relay_url(&options.relay_url) {
        Ok(url) => url,
        Err(err) => return DaemonOutcome::Failed(err.to_string()),
    };
    let Some(platform) = current_platform() else {
        return DaemonOutcome::Failed("This operating system is not one Exterior reports.".into());
    };
    let _lock = match options.paths.try_acquire_daemon_lock(&relay_url) {
        Ok(Some(lock)) => lock,
        Ok(None) => return DaemonOutcome::AlreadyRunning,
        Err(err) => return DaemonOutcome::Failed(err.to_string()),
    };
    let Some(device_key) = (match options.paths.read_device_key(&relay_url) {
        Ok(key) => key,
        Err(err) => return DaemonOutcome::Failed(err.to_string()),
    }) else {
        return DaemonOutcome::LoginRequired(format!(
            "This device has no key for {relay_url}. {}",
            login_again_message(&relay_url)
        ));
    };

    let config = match read_gateway_config(&options.paths) {
        Ok(config) => config,
        Err(err) => return DaemonOutcome::Failed(err.to_string()),
    };
    let working_dir = configured_working_directory(&options.paths, &config);
    if let Err(m) = usable_working_directory(&working_dir) {
        (options.on_log)(&m);
    }
    let path_value = shell_path::resolved_path().await;
    let catalog = load_acp_registry(&options.paths, false)
        .await
        .unwrap_or_else(|m| {
            (options.on_log)(&m);
            Vec::new()
        });
    let resolved = resolve_all_agents(&config.agents, &catalog, platform_target(), &path_value);
    log_unavailable_agents(&options.on_log, &resolved.unavailable);

    let reporter = Arc::new(StateReporter::new(
        options.paths.clone(),
        &relay_url,
        resolved.offered_names(),
        Arc::clone(&options.on_state),
    ));
    let host = Arc::new(DaemonHost {
        relay_url: relay_url.clone(),
        device_key,
        hostname: options.hostname.clone(),
        platform,
        heartbeat: options.heartbeat,
        state: RwLock::new(SharedHostState {
            working_directory: working_dir,
            resolved,
            catalog,
            path_value,
            device_tx: None,
        }),
        sessions: Mutex::new(HashMap::new()),
        on_log: Arc::clone(&options.on_log),
    });

    if let Err(err) = {
        let g = host.state.read().await;
        host.build_hello(&g)
    } {
        let msg = err.to_string();
        reporter
            .set_status(DaemonStatus::Stopped, Some(msg.clone()))
            .await;
        return DaemonOutcome::Failed(msg);
    }

    let watch_task = watch_gateway_config(options.paths.clone(), config, Duration::from_millis(250))
        .map_err(|e| (options.on_log)(&format!("Config watcher unavailable: {e}")))
        .ok()
        .map(|(watcher, mut rx)| {
            let (host, paths, reporter, on_log, mut cancel) = (
                Arc::clone(&host),
                options.paths.clone(),
                Arc::clone(&reporter),
                Arc::clone(&options.on_log),
                options.cancel.clone(),
            );
            tokio::spawn(async move {
                let _watcher = watcher;
                loop {
                    tokio::select! {
                        _ = cancel.changed() => if *cancel.borrow() { break; },
                        maybe = rx.recv() => {
                            let Some(next) = maybe else { break };
                            match next {
                                Ok(next_config) => {
                                    let (offered, unavailable) = host.apply_config(&paths, &next_config).await;
                                    let summary = if offered.is_empty() { "no agents".into() } else { offered.join(", ") };
                                    (on_log)(&format!("Configuration changed: offering {summary}."));
                                    log_unavailable_agents(&on_log, &unavailable);
                                    reporter.update(|s| s.agents = offered).await;
                                }
                                Err(err) => {
                                    (on_log)(&format!("Keeping current configuration because the update is invalid: {err}"));
                                }
                            }
                        }
                    }
                }
            })
        });

    let outcome = connect_loop(
        &options.paths,
        &relay_url,
        &host,
        &reporter,
        &mut options.cancel,
        &options.on_log,
    )
    .await;
    if let Some(h) = watch_task {
        h.abort();
    }
    host.stop_all_sessions().await;
    let stop_msg = match &outcome {
        DaemonOutcome::Stopped => "The daemon was stopped.".into(),
        DaemonOutcome::AlreadyRunning => "Another daemon is already running.".into(),
        DaemonOutcome::LoginRequired(m) | DaemonOutcome::Failed(m) => m.clone(),
    };
    reporter
        .set_status(DaemonStatus::Stopped, Some(stop_msg))
        .await;
    outcome
}

async fn connect_loop(
    paths: &ExteriorPaths,
    relay_url: &str,
    host: &Arc<DaemonHost>,
    reporter: &Arc<StateReporter>,
    cancel: &mut watch::Receiver<bool>,
    on_log: &Arc<dyn Fn(&str) + Send + Sync>,
) -> DaemonOutcome {
    let mut auth_phase: u8 = 0;
    let mut retry_secs: u64 = 1;
    while !*cancel.borrow() {
        let sign_in = match usable_sign_in(paths, relay_url, auth_phase == 1).await {
            Ok(s) => s,
            Err(AuthError::LoginRequired(msg)) => return DaemonOutcome::LoginRequired(msg),
            Err(err) => {
                if *cancel.borrow() {
                    return DaemonOutcome::Stopped;
                }
                (on_log)(&format!("Could not obtain an access token: {err}"));
                if wait_retry(retry_secs, reporter, cancel, on_log).await {
                    return DaemonOutcome::Stopped;
                }
                retry_secs = (retry_secs * 2).min(MAX_RETRY_SECS);
                continue;
            }
        };
        if auth_phase == 1 {
            (on_log)("Access token refreshed.");
            auth_phase = 2;
        }
        (on_log)("Connecting to relay.");
        reporter.set_status(DaemonStatus::Connecting, None).await;
        let end = connect_device_once(
            relay_url,
            &sign_in.access_token,
            host,
            reporter,
            cancel,
            on_log,
        )
        .await;
        if *cancel.borrow() {
            return DaemonOutcome::Stopped;
        }
        match end {
            SocketEnd::Revoked => {
                return DaemonOutcome::LoginRequired(format!(
                    "This device was removed from the account on the relay. {}",
                    login_again_message(relay_url)
                ));
            }
            SocketEnd::Forbidden => {
                return DaemonOutcome::LoginRequired(format!(
                    "Relay rejected this device (HTTP 403). {}",
                    login_again_message(relay_url)
                ));
            }
            SocketEnd::Unauthorized if auth_phase == 2 => {
                return DaemonOutcome::LoginRequired(format!(
                    "Relay rejected the refreshed access token. {}",
                    login_again_message(relay_url)
                ));
            }
            SocketEnd::Unauthorized => {
                (on_log)("Relay rejected the access token (HTTP 401). Refreshing credentials.");
                auth_phase = 1;
                continue;
            }
            SocketEnd::Disconnected => {
                retry_secs = 1;
                auth_phase = 0;
            }
            SocketEnd::Replaced => {
                (on_log)(
                    "A newer connection with this device's sign-in took its place on the relay.",
                );
                retry_secs = MAX_RETRY_SECS;
                auth_phase = 0;
            }
            SocketEnd::UnsupportedVersion => {
                (on_log)("The relay does not speak this version of the Exterior Agent Protocol. Update exterior.");
                retry_secs = MAX_RETRY_SECS;
            }
            SocketEnd::Failed => {}
        }
        if wait_retry(retry_secs, reporter, cancel, on_log).await {
            return DaemonOutcome::Stopped;
        }
        retry_secs = (retry_secs * 2).min(MAX_RETRY_SECS);
    }
    DaemonOutcome::Stopped
}

async fn wait_retry(
    secs: u64,
    reporter: &Arc<StateReporter>,
    cancel: &mut watch::Receiver<bool>,
    on_log: &Arc<dyn Fn(&str) + Send + Sync>,
) -> bool {
    (on_log)(&format!("Retrying in {secs}s."));
    reporter.set_status(DaemonStatus::Waiting, None).await;
    *cancel.borrow()
        || tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(secs)) => *cancel.borrow(),
            res = cancel.changed() => res.is_err() || *cancel.borrow(),
        }
}

async fn connect_device_once(
    relay_url: &str,
    access_token: &str,
    host: &Arc<DaemonHost>,
    reporter: &Arc<StateReporter>,
    cancel: &mut watch::Receiver<bool>,
    on_log: &Arc<dyn Fn(&str) + Send + Sync>,
) -> SocketEnd {
    let req = match signed_ws_request(
        relay_url,
        DEVICE_SOCKET_PATH,
        &host.device_key,
        Some(access_token),
    ) {
        Ok(req) => req,
        Err(err) => {
            (on_log)(&format!("Could not prepare device socket request: {err}"));
            return SocketEnd::Failed;
        }
    };
    let connect_result = tokio::select! {
        res = tokio::time::timeout(
            HANDSHAKE_TIMEOUT,
            tokio_tungstenite::connect_async_with_config(req, Some(ws_config()), false),
        ) => res,
        _ = cancel.changed() => return SocketEnd::Failed,
    };
    let ws_stream = match connect_result {
        Ok(Ok((s, _))) => s,
        Ok(Err(WsError::Http(r))) => {
            return match r.status() {
                StatusCode::UNAUTHORIZED => SocketEnd::Unauthorized,
                StatusCode::FORBIDDEN => SocketEnd::Forbidden,
                StatusCode::NOT_FOUND => SocketEnd::UnsupportedVersion,
                _ => SocketEnd::Failed,
            };
        }
        Ok(Err(err)) => {
            (on_log)(&format!("Device socket error: {err}"));
            return SocketEnd::Failed;
        }
        Err(_) => {
            (on_log)("Timed out connecting to relay.");
            return SocketEnd::Failed;
        }
    };

    let (mut ws_write, mut ws_read) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<DeviceToRelay>();
    reporter.set_status(DaemonStatus::Connected, None).await;
    let hello = {
        let mut g = host.state.write().await;
        g.device_tx = Some(out_tx.clone());
        host.build_hello(&g)
    };
    if let Ok(hello) = hello {
        let _ = out_tx.send(DeviceToRelay::Hello(hello));
    }

    let mut heartbeat = tokio::time::interval(host.heartbeat);
    heartbeat.tick().await;
    let mut awaiting_pong = false;
    let mut end_reason = SocketEnd::Disconnected;
    loop {
        tokio::select! {
            _ = cancel.changed() => {
                if *cancel.borrow() {
                    let _ = ws_write.close().await;
                    break;
                }
            }
            Some(outbound) = out_rx.recv() => {
                if let Ok(text) = serde_json::to_string(&outbound) {
                    if ws_write.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
            }
            maybe = ws_read.next() => match maybe {
                Some(Ok(Message::Text(text))) => {
                    match serde_json::from_str(text.as_str()).map(parse_relay_message_value) {
                        Ok(ParsedRelayMessage::Valid(RelayToDevice::Open(o))) => {
                            host.handle_open(o.connection_id, o.agent_name).await;
                        }
                        Ok(ParsedRelayMessage::UnknownType) => {}
                        _ => {
                            close_ws(&mut ws_write, CloseCode::from(CLOSE_POLICY_VIOLATION), "invalid_message").await;
                            break;
                        }
                    }
                }
                Some(Ok(Message::Binary(_))) => {
                    close_ws(&mut ws_write, CloseCode::from(CLOSE_BINARY_DATA), "binary").await;
                    break;
                }
                Some(Ok(Message::Ping(p))) => {
                    let _ = ws_write.send(Message::Pong(p)).await;
                }
                Some(Ok(Message::Pong(_))) => awaiting_pong = false,
                Some(Ok(Message::Close(frame))) => {
                    if let Some(code) = frame.map(|f| u16::from(f.code)) {
                        if code == CLOSE_DEVICE_REPLACED {
                            end_reason = SocketEnd::Replaced;
                        } else if code == CLOSE_DEVICE_REVOKED {
                            end_reason = SocketEnd::Revoked;
                        }
                    }
                    break;
                }
                Some(Ok(Message::Frame(_))) => {}
                Some(Err(WsError::Capacity(_))) => {
                    close_ws(&mut ws_write, CloseCode::from(CLOSE_FRAME_TOO_LARGE), "frame_too_large").await;
                    break;
                }
                _ => break,
            },
            _ = heartbeat.tick() => {
                if awaiting_pong {
                    (on_log)("Relay heartbeat timed out.");
                    let _ = ws_write.close().await;
                    break;
                }
                awaiting_pong = true;
                if ws_write.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
        }
    }
    host.state.write().await.device_tx = None;
    end_reason
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;

    use tempfile::tempdir;
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    use crate::config::{write_gateway_config, StoredAgent};
    use crate::storage::SignIn;

    use super::*;

    #[tokio::test]
    async fn daemon_connects_sends_hello_and_bridges_agent_socket() {
        let dir = tempdir().unwrap();
        let paths = ExteriorPaths::from_home(dir.path().to_path_buf());

        #[cfg(windows)]
        let script_path = {
            let path = dir.path().join("echo-agent.cmd");
            fs::write(
                &path,
                "@echo off\r\nset /p line=\r\necho {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\r\n",
            )
            .unwrap();
            path
        };

        #[cfg(unix)]
        let script_path = {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.path().join("echo-agent.sh");
            fs::write(
                &path,
                "#!/bin/sh\nread line\nprintf '{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}\\n'\n",
            )
            .unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        };

        write_gateway_config(
            &paths,
            &GatewayConfig {
                agents: vec![StoredAgent {
                    name: "echo".into(),
                    agent_type: "custom".into(),
                    env: BTreeMap::new(),
                    command: Some(script_path.to_string_lossy().into_owned()),
                    args: Some(Vec::new()),
                }],
                working_directory: Some(dir.path().to_string_lossy().into_owned()),
            },
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_url = format!("http://{}", listener.local_addr().unwrap());
        let _key = paths.device_key_for(&relay_url).unwrap();
        paths
            .write_sign_in(&SignIn {
                relay_url: relay_url.clone(),
                client_id: "client".into(),
                access_token: "test-access-token".into(),
                refresh_token: "test-refresh-token".into(),
                expires_at: now_ms() + 600_000,
            })
            .unwrap();

        let (done_tx, mut done_rx) = mpsc::channel::<String>(1);
        let server_task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut device_ws =
                tokio_tungstenite::accept_hdr_async(stream, |req: &Request, resp: Response| {
                    assert_eq!(req.uri().path(), DEVICE_SOCKET_PATH);
                    assert!(
                        req.headers().contains_key("authorization")
                            && req.headers().contains_key("dpop")
                    );
                    Ok(resp)
                })
                .await
                .unwrap();

            let hello_val: serde_json::Value =
                serde_json::from_str(device_ws.next().await.unwrap().unwrap().to_text().unwrap())
                    .unwrap();
            assert_eq!(hello_val["type"], "hello");
            assert_eq!(hello_val["agents"][0]["name"], "echo");

            let conn_id = "tN3rXk0qZ1m9Wc2yPb7aHg";
            device_ws
                .send(Message::Text(
                    serde_json::json!({
                        "type": "open",
                        "connectionId": conn_id,
                        "agentName": "echo"
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();

            let (agent_stream, _) = listener.accept().await.unwrap();
            let mut agent_ws = tokio_tungstenite::accept_hdr_async(
                agent_stream,
                |req: &Request, resp: Response| {
                    assert_eq!(req.uri().path(), agent_socket_path(conn_id));
                    assert!(req.headers().contains_key("dpop"));
                    Ok(resp)
                },
            )
            .await
            .unwrap();

            agent_ws
                .send(Message::Text(
                    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}".into(),
                ))
                .await
                .unwrap();
            let _ = done_tx
                .send(
                    agent_ws
                        .next()
                        .await
                        .unwrap()
                        .unwrap()
                        .to_text()
                        .unwrap()
                        .into(),
                )
                .await;
        });

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let daemon_handle = tokio::spawn(run_daemon(DaemonOptions::new(
            paths,
            relay_url,
            "test-host".into(),
            cancel_rx,
            Arc::new(|_| {}),
            Arc::new(|_| {}),
        )));

        let reply = tokio::time::timeout(Duration::from_secs(10), done_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&reply).unwrap()["result"]["ok"],
            true
        );
        let _ = cancel_tx.send(true);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), daemon_handle)
                .await
                .unwrap()
                .unwrap(),
            DaemonOutcome::Stopped
        );
        let _ = server_task.await;
    }
}
