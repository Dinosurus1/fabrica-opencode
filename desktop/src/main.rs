//! Ventana de escritorio de la fábrica: abre la consola local (la misma que la
//! PWA del celular) en una ventana nativa, con icono en la bandeja.
//!
//! La consola vive en su servidor (`factory-ui.service`): sesión, API de la
//! fábrica y proxy de OpenCode son del mismo origen, así que la app no
//! empaqueta la interfaz; solo un lanzador que espera a que el servidor
//! responda y entonces navega a él. La página remota no tiene acceso a la API
//! de Tauri (no hay capacidades remotas).
//!
//! - `FABRICA_CONSOLA_URL` cambia el destino (por defecto http://127.0.0.1:4173).
//! - `--oculta` arranca solo en la bandeja (para el inicio de sesión).
//! - Cerrar la ventana la esconde; «Salir» en la bandeja la cierra de verdad.
//! - Abrirla otra vez enfoca la que ya está abierta.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const DESTINO_POR_DEFECTO: &str = "http://127.0.0.1:4173";

/// Destino de la consola: solo http(s); cualquier otra cosa vuelve al local.
fn destino() -> String {
    match std::env::var("FABRICA_CONSOLA_URL") {
        Ok(url) if url.starts_with("http://") || url.starts_with("https://") => url.trim_end_matches('/').to_string(),
        _ => DESTINO_POR_DEFECTO.to_string(),
    }
}

fn mostrar(app: &AppHandle) {
    if let Some(ventana) = app.get_webview_window("main") {
        let _ = ventana.show();
        let _ = ventana.unminimize();
        let _ = ventana.set_focus();
    }
}

fn main() {
    let oculta = std::env::args().any(|arg| arg == "--oculta");
    let script = format!(
        "window.__FABRICA_DESTINO__ = {};",
        serde_json::to_string(&destino()).expect("URL serializable")
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| mostrar(app)))
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Fábrica")
                .inner_size(1280.0, 860.0)
                .min_inner_size(420.0, 560.0)
                .visible(!oculta)
                .initialization_script(&script)
                .build()?;

            let abrir = MenuItem::with_id(app, "abrir", "Abrir Fábrica", true, None::<&str>)?;
            let recargar = MenuItem::with_id(app, "recargar", "Recargar", true, None::<&str>)?;
            let salir = MenuItem::with_id(app, "salir", "Salir", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&abrir, &recargar, &salir])?;
            let mut bandeja = TrayIconBuilder::with_id("fabrica")
                .tooltip("Fábrica")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "abrir" => mostrar(app),
                    "recargar" => {
                        if let Some(ventana) = app.get_webview_window("main") {
                            let _ = ventana.eval("location.reload()");
                            mostrar(app);
                        }
                    }
                    "salir" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        mostrar(tray.app_handle());
                    }
                });
            if let Some(icono) = app.default_window_icon() {
                bandeja = bandeja.icon(icono.clone());
            }
            bandeja.build(app)?;
            Ok(())
        })
        .on_window_event(|ventana, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = ventana.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("no se pudo arrancar la app de la fábrica");
}
