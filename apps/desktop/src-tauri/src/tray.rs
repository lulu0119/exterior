use exterior_core::storage::DaemonStatus;
use exterior_core::supervisor::{RelayPhase, RelayView};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

pub struct Tray {
    status: MenuItem<Wry>,
}

pub const QUIT_ITEM: &str = "Quit, Device Goes Offline";

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Starting…", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open Exterior", true, None::<&str>)?;
    let login = CheckMenuItem::with_id(
        app,
        "login",
        "Start at Login",
        true,
        crate::autostart::enabled(app),
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", QUIT_ITEM, true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &status,
            &PredefinedMenuItem::separator(app)?,
            &open,
            &login,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    app.manage(Tray { status });
    let mut icon = TrayIconBuilder::with_id("tray").tooltip("Exterior");
    #[cfg(target_os = "macos")]
    {
        icon = icon
            .icon(tauri::image::Image::from_bytes(include_bytes!(
                "../icons/tray-template.png"
            ))?)
            .icon_as_template(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        icon = icon.icon(
            app.default_window_icon()
                .cloned()
                .expect("the bundle has an icon"),
        );
    }
    icon.menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => crate::window::open(app),
            "login" => {
                let enable = !crate::autostart::enabled(app);
                crate::autostart::set(app, enable);
                let _ = login.set_checked(crate::autostart::enabled(app));
            }
            "quit" => crate::quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::window::open(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn show(app: &AppHandle, views: &[RelayView]) {
    let text = summary(views);
    if let Some(tray) = app.try_state::<Tray>() {
        let _ = tray.status.set_text(&text);
    }
    if let Some(icon) = app.tray_by_id("tray") {
        let _ = icon.set_tooltip(Some(format!("Exterior: {text}")));
    }
}

fn summary(views: &[RelayView]) -> String {
    if views.is_empty() {
        return "Not signed in to a relay".into();
    }
    if let Some(view) = views
        .iter()
        .find(|view| view.phase == RelayPhase::SignInRequired)
    {
        return format!("Sign in again to {}", host(&view.relay_url));
    }
    let connected = views.iter().filter(|view| is_connected(view)).count();
    if connected == views.len() {
        return match views {
            [only] => format!("Connected to {}", host(&only.relay_url)),
            _ => format!("Connected to {} relays", views.len()),
        };
    }
    if let Some(view) = views
        .iter()
        .find(|view| view.phase == RelayPhase::Elsewhere)
    {
        return format!("{} is served by another daemon", host(&view.relay_url));
    }
    if views.iter().all(|view| view.phase == RelayPhase::Stopped) {
        return "Stopped".into();
    }
    let waiting = views
        .iter()
        .find(|view| !is_connected(view) && view.phase != RelayPhase::Stopped)
        .unwrap_or(&views[0]);
    format!("Connecting to {}…", host(&waiting.relay_url))
}

fn is_connected(view: &RelayView) -> bool {
    view.phase == RelayPhase::Running
        && view
            .state
            .as_ref()
            .is_some_and(|state| state.status == DaemonStatus::Connected)
}

fn host(relay_url: &str) -> &str {
    relay_url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(relay_url)
}
