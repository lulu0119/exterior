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
use std::sync::Arc;

use exterior_core::auth::{http_client, revoke_refresh_token, sign_in_device, AuthError, DeviceCodePrompt};
use exterior_core::check::{check_agent as core_check_agent, AgentCheckResult};
use exterior_core::config::{
    expand_and_resolve_path, read_gateway_config, remove_agents_from_list,
    usable_working_directory, working_directory_info, write_gateway_config, AgentSummary,
    GatewayConfig, WorkingDirectoryInfo,
};
use exterior_core::protocol::is_valid_env_name;
use exterior_core::registry::{add_configured_agent, search_registry_types};
use exterior_core::storage::{AccountTarget, ExteriorPaths};
use exterior_core::supervisor::{RelayView, Supervisor};
use exterior_core::DEFAULT_CLIENT_ID;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::{watch, Mutex};

pub struct WindowIsTheApp(pub bool);
pub struct SuppressExit(AtomicBool);
impl SuppressExit {
    pub fn arm(&self) { self.0.store(true, Ordering::SeqCst); }
    pub fn take(&self) -> bool { self.0.swap(false, Ordering::SeqCst) }
}

static QUITTING: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
struct SignInSlot(Mutex<Option<watch::Sender<bool>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewAgentInput {
    agent_type: Option<String>,
    command: Option<Vec<String>>,
    name: Option<String>,
    env: Vec<(String, String)>,
}

pub fn state_directory() -> PathBuf { ExteriorPaths::default_home().state_dir() }

fn append_desktop_log(relay: &str, line: &str) {
    let dir = state_directory();
    if std::fs::create_dir_all(&dir).is_err() { return; }
    let path = dir.join("desktop.log");
    let fresh = std::fs::metadata(&path).is_ok_and(|m| m.len() > 5_000_000);
    if let Ok(mut f) = OpenOptions::new().create(true).append(!fresh).write(true).truncate(fresh).open(path) {
        let _ = writeln!(f, "[{relay}] {line}");
    }
}

pub fn quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) { return; }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        handle.state::<Arc<Supervisor>>().stop_all().await;
        handle.exit(0);
    });
}

fn edit_config(app: &AppHandle, paths: &ExteriorPaths, f: impl FnOnce(&mut GatewayConfig) -> Result<(), String>) -> Result<(), String> {
    let mut loaded = read_gateway_config(paths);
    f(&mut loaded.config)?;
    write_gateway_config(paths, &loaded.config).map_err(|e| e.to_string())?;
    let _ = app.emit("config-changed", ());
    Ok(())
}

#[tauri::command]
async fn relays(supervisor: State<'_, Arc<Supervisor>>) -> Result<Vec<RelayView>, String> {
    Ok(supervisor.views().await)
}

#[tauri::command]
fn device_name() -> String { gethostname::gethostname().to_string_lossy().into_owned() }

#[tauri::command]
async fn agents(supervisor: State<'_, Arc<Supervisor>>) -> Result<Value, String> {
    let loaded = read_gateway_config(supervisor.paths());
    let items: Vec<AgentSummary> = loaded.config.agents.into_iter().map(AgentSummary::from).collect();
    Ok(json!({ "agents": items, "warnings": loaded.warnings }))
}

#[tauri::command]
async fn working_directory(supervisor: State<'_, Arc<Supervisor>>) -> Result<WorkingDirectoryInfo, String> {
    let paths = supervisor.paths();
    Ok(working_directory_info(paths, &read_gateway_config(paths).config))
}

#[tauri::command]
async fn set_working_directory(app: AppHandle, supervisor: State<'_, Arc<Supervisor>>, directory: String) -> Result<(), String> {
    let paths = supervisor.paths();
    let resolved = expand_and_resolve_path(paths, &directory).map_err(|e| e.to_string())?;
    let usable = usable_working_directory(&resolved)?;
    edit_config(&app, paths, |cfg| { cfg.working_directory = Some(usable); Ok(()) })
}

#[tauri::command]
async fn reset_working_directory(app: AppHandle, supervisor: State<'_, Arc<Supervisor>>) -> Result<(), String> {
    edit_config(&app, supervisor.paths(), |cfg| { cfg.working_directory = None; Ok(()) })
}

#[tauri::command]
async fn agent_types(supervisor: State<'_, Arc<Supervisor>>) -> Result<Value, String> {
    Ok(json!({ "types": search_registry_types(supervisor.paths(), None).await? }))
}

#[tauri::command]
async fn add_agent(app: AppHandle, supervisor: State<'_, Arc<Supervisor>>, agent: NewAgentInput) -> Result<(), String> {
    let paths = supervisor.paths();
    let mut env = BTreeMap::new();
    for (k, v) in agent.env {
        if !is_valid_env_name(&k) { return Err(format!("Environment variable \"{k}\" is not a valid name.")); }
        env.insert(k, v);
    }
    let mut loaded = read_gateway_config(paths);
    let (updated, _) = add_configured_agent(paths, &loaded.config.agents, agent.agent_type, agent.command, agent.name, env).await?;
    loaded.config.agents = updated;
    write_gateway_config(paths, &loaded.config).map_err(|e| e.to_string())?;
    let _ = app.emit("config-changed", ());
    Ok(())
}

#[tauri::command]
async fn remove_agent(app: AppHandle, supervisor: State<'_, Arc<Supervisor>>, name: String) -> Result<(), String> {
    edit_config(&app, supervisor.paths(), |cfg| {
        cfg.agents = remove_agents_from_list(&cfg.agents, &[name]).map_err(|e| e.to_string())?;
        Ok(())
    })
}

#[tauri::command]
async fn check_agent(supervisor: State<'_, Arc<Supervisor>>, name: String) -> Result<AgentCheckResult, String> {
    Ok(core_check_agent(supervisor.paths(), &name).await)
}

#[tauri::command]
async fn sign_in(app: AppHandle, supervisor: State<'_, Arc<Supervisor>>, slot: State<'_, SignInSlot>, relay: String, account: Option<String>) -> Result<(), String> {
    let target = AccountTarget::new(&relay, account.as_deref()).map_err(|e| e.to_string())?;
    let (cancel_tx, cancel_rx) = watch::channel(false);
    if let Some(prev) = slot.0.lock().await.replace(cancel_tx) { let _ = prev.send(true); }
    let (paths, sup, handle) = (supervisor.paths().clone(), supervisor.inner().clone(), app.clone());
    tauri::async_runtime::spawn(async move {
        let code_handle = handle.clone();
        let on_code = Arc::new(move |p: DeviceCodePrompt| {
            let _ = code_handle.opener().open_url(&p.verification_uri, None::<&str>);
            let _ = code_handle.emit("sign-in", json!({
                "event": "code", "relayUrl": p.relay_url, "account": p.account,
                "verificationUri": p.verification_uri, "userCode": p.user_code, "expiresAt": p.expires_at,
            }));
        });
        let payload = match sign_in_device(&paths, &target, DEFAULT_CLIENT_ID, cancel_rx, on_code).await {
            Ok(_) => {
                if let Err(msg) = sup.reconcile().await { let _ = handle.emit("app-error", msg); }
                json!({ "event": "signed-in", "relayUrl": target.relay_url, "account": target.account })
            }
            Err(AuthError::Cancelled) => json!({ "event": "ended", "message": "" }),
            Err(err) => json!({ "event": "failed", "relayUrl": target.relay_url, "account": target.account, "message": err.to_string() }),
        };
        let _ = handle.emit("sign-in", payload);
    });
    Ok(())
}

#[tauri::command]
async fn cancel_sign_in(slot: State<'_, SignInSlot>) -> Result<(), String> {
    if let Some(tx) = slot.0.lock().await.take() { let _ = tx.send(true); }
    Ok(())
}

#[tauri::command]
async fn sign_out(app: AppHandle, supervisor: State<'_, Arc<Supervisor>>, relay: String, account: Option<String>) -> Result<(), String> {
    let target = AccountTarget::new(&relay, account.as_deref()).map_err(|e| e.to_string())?;
    supervisor.stop(&target, true).await;
    let paths = supervisor.paths();
    if let (Ok(Some(s)), Ok(client)) = (paths.read_sign_in(&target), http_client()) {
        let _ = revoke_refresh_token(&client, &s.relay_url, &s.client_id, &s.refresh_token).await;
    }
    paths.remove_sign_in(&target).map_err(|e| e.to_string())?;
    if let Err(msg) = supervisor.inner().reconcile().await { let _ = app.emit("app-error", msg); }
    Ok(())
}

#[tauri::command]
async fn start_daemon(supervisor: State<'_, Arc<Supervisor>>, relay: String, account: Option<String>) -> Result<(), String> {
    supervisor.inner().start(AccountTarget::new(&relay, account.as_deref()).map_err(|e| e.to_string())?).await;
    Ok(())
}

#[tauri::command]
fn drag_window(app: AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(w) = app.get_webview_window("main") { window::drag(&w); }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("Only web addresses open from here.".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

fn main() {
    exterior_core::ensure_crypto_provider();
    let supervisor = Supervisor::new(ExteriorPaths::default_home(), device_name(), Arc::new(append_desktop_log));
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| window::open(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());
    #[cfg(not(windows))]
    let builder = builder.plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--autostart"])));
    #[allow(unused_mut)]
    let mut app = builder
        .manage(supervisor)
        .manage(SignInSlot::default())
        .manage(SuppressExit(AtomicBool::new(false)))
        .invoke_handler(tauri::generate_handler![
            relays, device_name, agents, agent_types, working_directory, set_working_directory,
            reset_working_directory, add_agent, remove_agent, check_agent, sign_in, cancel_sign_in,
            sign_out, start_daemon, open_url, drag_window
        ])
        .on_menu_event(|app, e| if e.id().as_ref() == "app-quit" { quit(app); })
        .setup(|app| {
            let handle = app.handle().clone();
            let window_is_the_app = !window::tray_is_shown();
            app.manage(WindowIsTheApp(window_is_the_app));
            autostart::first_run(&handle);
            if !window_is_the_app { tray::build(&handle)?; }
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
            let rec_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(msg) = sup.reconcile().await { let _ = rec_handle.emit("app-error", msg); }
            });
            if window_is_the_app || !std::env::args().any(|a| a == "--autostart") { window::open(app.handle()); }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("build the Exterior app");

    #[cfg(target_os = "macos")]
    if std::env::args().any(|a| a == "--autostart") { app.set_activation_policy(tauri::ActivationPolicy::Accessory); }

    app.run(|app, event| match event {
        RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { .. }, .. }
            if label == "main" && !app.state::<WindowIsTheApp>().0 => app.state::<SuppressExit>().arm(),
        RunEvent::ExitRequested { code: None, api, .. } => {
            api.prevent_exit();
            if app.state::<SuppressExit>().take() { window::returned_to_menu_bar(app); } else { quit(app); }
        }
        _ => {}
    });
}
