#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod menu;
mod tray;
mod window;

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc as std_mpsc, Arc};

use exterior_core::auth::{
    http_client, parse_relay_url, revoke_refresh_token, sign_in_device, AuthError, DeviceCodePrompt,
};
use exterior_core::config::{
    edit_gateway_config, expand_and_resolve_path, read_gateway_config, remove_agents_from_list,
    usable_working_directory, working_directory_info, AgentSummary, ConfigError,
    WorkingDirectoryInfo,
};
use exterior_core::protocol::is_valid_env_name;
use exterior_core::registry::{add_configured_agent, search_registry_types};
use exterior_core::storage::ExteriorPaths;
use exterior_core::supervisor::{LogSink, RelayView, Supervisor};
use exterior_core::DEFAULT_CLIENT_ID;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{watch, Mutex};

pub struct WindowIsTheApp(pub bool);

pub struct SuppressExit(AtomicBool);

impl SuppressExit {
    pub fn arm(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn take(&self) -> bool {
        self.0.swap(false, Ordering::SeqCst)
    }
}

static QUITTING: AtomicBool = AtomicBool::new(false);

struct ActiveSignIn {
    generation: u64,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
struct SignInSlot(Mutex<(u64, Option<ActiveSignIn>)>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewAgentInput {
    agent_type: Option<String>,
    command: Option<Vec<String>>,
    name: Option<String>,
    env: Vec<(String, String)>,
}

pub fn state_directory() -> PathBuf {
    ExteriorPaths::default_home().state_dir()
}

fn desktop_log_sink() -> LogSink {
    let (tx, rx) = std_mpsc::sync_channel::<String>(256);
    std::thread::spawn(move || {
        while let Ok(entry) = rx.recv() {
            let dir = state_directory();
            if std::fs::create_dir_all(&dir).is_err() {
                continue;
            }
            let path = dir.join("desktop.log");
            let fresh = std::fs::metadata(&path).is_ok_and(|m| m.len() > 5_000_000);
            if let Ok(mut file) = OpenOptions::new()
                .create(true)
                .append(!fresh)
                .write(true)
                .truncate(fresh)
                .open(path)
            {
                let _ = writeln!(file, "{entry}");
            }
        }
    });
    Arc::new(move |relay: &str, line: &str| {
        let _ = tx.try_send(format!("[{relay}] {line}"));
    })
}

pub fn quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        handle.state::<Arc<Supervisor>>().stop_all().await;
        handle.exit(0);
    });
}

#[tauri::command]
async fn relays(supervisor: State<'_, Arc<Supervisor>>) -> Result<Vec<RelayView>, String> {
    Ok(supervisor.views().await)
}

#[tauri::command]
fn device_name() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

#[tauri::command]
async fn agents(supervisor: State<'_, Arc<Supervisor>>) -> Result<Value, String> {
    let config = read_gateway_config(supervisor.paths()).map_err(|e| e.to_string())?;
    let items: Vec<AgentSummary> = config.agents.into_iter().map(AgentSummary::from).collect();
    Ok(json!({ "agents": items }))
}

#[tauri::command]
async fn working_directory(
    supervisor: State<'_, Arc<Supervisor>>,
) -> Result<WorkingDirectoryInfo, String> {
    let paths = supervisor.paths();
    let config = read_gateway_config(paths).map_err(|e| e.to_string())?;
    Ok(working_directory_info(paths, &config))
}

#[tauri::command]
async fn set_working_directory(
    supervisor: State<'_, Arc<Supervisor>>,
    directory: String,
) -> Result<(), String> {
    let paths = supervisor.paths();
    let resolved = expand_and_resolve_path(paths, &directory).map_err(|e| e.to_string())?;
    let usable = usable_working_directory(&resolved)?;
    edit_gateway_config(paths, |cfg| {
        cfg.working_directory = Some(usable);
        Ok::<(), ConfigError>(())
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn reset_working_directory(supervisor: State<'_, Arc<Supervisor>>) -> Result<(), String> {
    edit_gateway_config(supervisor.paths(), |cfg| {
        cfg.working_directory = None;
        Ok::<(), ConfigError>(())
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn agent_types(supervisor: State<'_, Arc<Supervisor>>) -> Result<Value, String> {
    Ok(json!({
        "types": search_registry_types(supervisor.paths(), None).await?
    }))
}

#[tauri::command]
async fn add_agent(
    supervisor: State<'_, Arc<Supervisor>>,
    agent: NewAgentInput,
) -> Result<(), String> {
    let mut env = BTreeMap::new();
    for (k, v) in agent.env {
        if !is_valid_env_name(&k) {
            return Err(format!("Environment variable \"{k}\" is not a valid name."));
        }
        env.insert(k, v);
    }
    add_configured_agent(
        supervisor.paths(),
        agent.agent_type,
        agent.command,
        agent.name,
        env,
    )
    .await?;
    Ok(())
}

#[tauri::command]
async fn remove_agent(supervisor: State<'_, Arc<Supervisor>>, name: String) -> Result<(), String> {
    edit_gateway_config(supervisor.paths(), |cfg| {
        cfg.agents = remove_agents_from_list(&cfg.agents, &[name])?;
        Ok::<(), ConfigError>(())
    })
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn sign_in(
    app: AppHandle,
    supervisor: State<'_, Arc<Supervisor>>,
    slot: State<'_, SignInSlot>,
    relay: String,
) -> Result<(), String> {
    let origin = parse_relay_url(&relay).map_err(|e| e.to_string())?;
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let generation = {
        let mut guard = slot.0.lock().await;
        guard.0 = guard.0.saturating_add(1);
        let gen = guard.0;
        if let Some(prev) = guard.1.replace(ActiveSignIn {
            generation: gen,
            cancel: cancel_tx,
        }) {
            let _ = prev.cancel.send(true);
        }
        gen
    };
    let paths = supervisor.paths().clone();
    let sup = supervisor.inner().clone();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let code_handle = handle.clone();
        let on_code = Arc::new(move |p: DeviceCodePrompt| {
            let _ = code_handle
                .opener()
                .open_url(&p.verification_uri, None::<&str>);
            let _ = code_handle.emit(
                "sign-in",
                json!({
                    "event": "code",
                    "relayUrl": p.relay_url,
                    "verificationUri": p.verification_uri,
                    "userCode": p.user_code,
                    "expiresAt": p.expires_at,
                }),
            );
        });
        let result = sign_in_device(&paths, &origin, DEFAULT_CLIENT_ID, cancel_rx, on_code).await;
        let is_current = {
            let slot_state = handle.state::<SignInSlot>();
            let mut guard = slot_state.0.lock().await;
            let matches = guard.1.as_ref().is_some_and(|a| a.generation == generation);
            if matches {
                guard.1 = None;
            }
            matches
        };
        if !is_current {
            return;
        }
        let payload = match result {
            Ok(_) => {
                let _ = sup.reconcile().await;
                json!({ "event": "signed-in", "relayUrl": origin })
            }
            Err(AuthError::Cancelled) => json!({ "event": "ended", "message": "" }),
            Err(err) => {
                json!({ "event": "failed", "relayUrl": origin, "message": err.to_string() })
            }
        };
        let _ = handle.emit("sign-in", payload);
    });
    Ok(())
}

#[tauri::command]
async fn cancel_sign_in(slot: State<'_, SignInSlot>) -> Result<(), String> {
    if let Some(active) = slot.0.lock().await.1.take() {
        let _ = active.cancel.send(true);
    }
    Ok(())
}

#[tauri::command]
async fn sign_out(supervisor: State<'_, Arc<Supervisor>>, relay: String) -> Result<(), String> {
    let origin = parse_relay_url(&relay).map_err(|e| e.to_string())?;
    supervisor.stop(&origin, true).await;
    let paths = supervisor.paths();
    if let (Ok(Some(s)), Ok(client)) = (paths.read_sign_in(&origin), http_client()) {
        let _ = revoke_refresh_token(client, &s.relay_url, &s.client_id, &s.refresh_token).await;
    }
    paths.remove_sign_in(&origin).map_err(|e| e.to_string())?;
    let _ = supervisor.inner().reconcile().await;
    Ok(())
}

#[tauri::command]
async fn start_daemon(supervisor: State<'_, Arc<Supervisor>>, relay: String) -> Result<(), String> {
    let origin = parse_relay_url(&relay).map_err(|e| e.to_string())?;
    supervisor.inner().start(origin).await;
    Ok(())
}

#[tauri::command]
fn drag_window(app: AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(w) = app.get_webview_window("main") {
        window::drag(&w);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Only web addresses open from here.".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

fn main() {
    exterior_core::ensure_crypto_provider();
    let log_sink = desktop_log_sink();
    let supervisor = Supervisor::new(
        ExteriorPaths::default_home(),
        device_name(),
        Arc::clone(&log_sink),
    );
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            window::open(app)
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec!["--autostart"]),
    ));
    #[allow(unused_mut)]
    let mut app = builder
        .manage(supervisor)
        .manage(SignInSlot::default())
        .manage(SuppressExit(AtomicBool::new(false)))
        .invoke_handler(tauri::generate_handler![
            relays,
            device_name,
            agents,
            agent_types,
            working_directory,
            set_working_directory,
            reset_working_directory,
            add_agent,
            remove_agent,
            sign_in,
            cancel_sign_in,
            sign_out,
            start_daemon,
            open_url,
            drag_window
        ])
        .on_menu_event(|app, e| {
            if e.id().as_ref() == "app-quit" {
                quit(app);
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let window_is_the_app = !window::tray_is_shown();
            app.manage(WindowIsTheApp(window_is_the_app));
            autostart::first_run(&handle);
            if !window_is_the_app {
                tray::build(&handle)?;
            }
            menu::install(&handle)?;

            let sup = app.state::<Arc<Supervisor>>().inner().clone();
            let mut rx = sup.subscribe();
            let ev_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                while let Ok(views) = rx.recv().await {
                    tray::show(&ev_handle, &views);
                    let _ = ev_handle.emit("relays-changed", &views);
                }
            });
            let rec_log = Arc::clone(&log_sink);
            tauri::async_runtime::spawn(async move {
                if let Err(msg) = sup.reconcile().await {
                    rec_log("desktop", &msg);
                }
            });
            if window_is_the_app || !std::env::args().any(|a| a == "--autostart") {
                window::open(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("build the Exterior app");

    #[cfg(target_os = "macos")]
    if std::env::args().any(|a| a == "--autostart") {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }

    app.run(|app, event| match event {
        RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { .. },
            ..
        } if label == "main" && !app.state::<WindowIsTheApp>().0 => {
            app.state::<SuppressExit>().arm();
        }
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            if app.state::<SuppressExit>().take() {
                window::returned_to_menu_bar(app);
            } else {
                quit(app);
            }
        }
        _ => {}
    });
}
