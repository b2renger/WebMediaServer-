// Fragmented Screen, desktop app.
//
// The app is a shell around the Node server of this repository:
//   - it starts the server (the bundled Node runtime, "node", running server/server.js from the app's resources),
//     with its data in the user's application-data folder, and stops it cleanly on exit;
//   - the "main" window is a small control panel (ui/index.html): version, update check, server state, port, log;
//   - the "admin" window shows the server's own admin page, http://127.0.0.1:<port>/admin. It is an ordinary web
//     page and has no access to the app's commands (see capabilities/default.json).
//
// Phones and tablets reach the server over the network exactly as they do when it is started with "npm start".

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::VecDeque,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tauri_plugin_updater::UpdaterExt;

const DEFAULT_PORT: u16 = 8080;
const LOG_LINES: usize = 300;
const DEFAULT_REPOSITORY: &str = "b2renger/WebMediaServer-";

/// One launch of the server.
struct Running {
    child: CommandChild,
    exited: Arc<AtomicBool>,
}

#[derive(Default)]
struct Server {
    running: Mutex<Option<Running>>,
    /// Counts launches: events from an earlier launch must not change what the window shows.
    generation: AtomicU64,
    ready: AtomicBool,
    port: AtomicU16,
    status: Mutex<String>,
    log: Mutex<VecDeque<String>>,
}

#[derive(Clone, Serialize)]
struct ServerState {
    status: String,
    ready: bool,
    port: u16,
    admin_url: String,
}

#[derive(Clone, Serialize)]
struct Info {
    version: String,
    updates: bool,
    releases_url: String,
    server: ServerState,
    log: Vec<String>,
}

#[derive(Clone, Serialize)]
struct UpdateInfo {
    configured: bool,
    available: bool,
    current: String,
    version: Option<String>,
    notes: Option<String>,
}

#[derive(Clone, Serialize)]
struct Progress {
    received: u64,
    total: Option<u64>,
    installing: bool,
}

// ---------- small helpers ----------

fn releases_url() -> String {
    // On GitHub's build machines GITHUB_REPOSITORY names the repository the app was built from.
    let repository = option_env!("GITHUB_REPOSITORY").unwrap_or(DEFAULT_REPOSITORY);
    format!("https://github.com/{repository}/releases")
}

/// True when this build carries an update key: only then is the updater plugin loaded.
fn updates_configured(app: &AppHandle) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .map(|k| !k.trim().is_empty())
        .unwrap_or(false)
}

/// Windows paths may come back in the "\\?\C:\..." form, which Node does not accept everywhere.
fn plain(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy().to_string();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => path,
    }
}

fn settings_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("settings.json"))
}

fn saved_port(app: &AppHandle) -> u16 {
    // FS_PORT, when set, wins over the port chosen in the control window (used by the build's own test).
    if let Some(port) = std::env::var("FS_PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|p| *p >= 1024)
    {
        return port;
    }
    settings_file(app)
        .and_then(|file| fs::read_to_string(file).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|value| value.get("port").and_then(|p| p.as_u64()))
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port >= 1024)
        .unwrap_or(DEFAULT_PORT)
}

fn save_port(app: &AppHandle, port: u16) -> Result<(), String> {
    let file = settings_file(app).ok_or("no settings folder")?;
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(&file, serde_json::json!({ "port": port }).to_string()).map_err(|e| e.to_string())
}

fn server_state(app: &AppHandle) -> ServerState {
    let server = app.state::<Server>();
    let port = server.port.load(Ordering::SeqCst);
    let status = server.status.lock().unwrap().clone();
    ServerState {
        status,
        ready: server.ready.load(Ordering::SeqCst),
        port,
        admin_url: format!("http://127.0.0.1:{port}/admin"),
    }
}

fn set_status(app: &AppHandle, status: &str) {
    *app.state::<Server>().status.lock().unwrap() = status.to_string();
    let _ = app.emit("server", server_state(app));
}

fn log_line(app: &AppHandle, line: &str) {
    {
        let server = app.state::<Server>();
        let mut log = server.log.lock().unwrap();
        if log.len() >= LOG_LINES {
            log.pop_front();
        }
        log.push_back(line.to_string());
    }
    let _ = app.emit("log", line.to_string());
}

// ---------- the admin window ----------

fn show_admin(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("admin") {
        let _ = window.unminimize();
        let _ = window.show();
        return window.set_focus().map_err(|e| e.to_string());
    }
    let state = server_state(app);
    if !state.ready {
        return Err("The server is not running.".into());
    }
    let url: tauri::Url = state.admin_url.parse().map_err(|_| "bad address".to_string())?;
    WebviewWindowBuilder::new(app, "admin", WebviewUrl::External(url))
        .title("Fragmented Screen — admin")
        .inner_size(1280.0, 880.0)
        .min_inner_size(480.0, 480.0)
        .disable_drag_drop_handler() // leave drag and drop to the page
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn close_admin(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("admin") {
        let _ = window.destroy();
    }
}

// ---------- starting and stopping the server ----------

fn start_server(app: &AppHandle) {
    let server = app.state::<Server>();
    let generation = server.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let port = saved_port(app);
    server.port.store(port, Ordering::SeqCst);
    server.ready.store(false, Ordering::SeqCst);
    set_status(app, "starting");
    if let Err(problem) = spawn_server(app, generation, port) {
        log_line(app, &format!("Could not start the server: {problem}"));
        set_status(app, "error");
    }
}

fn spawn_server(app: &AppHandle, generation: u64, port: u16) -> Result<(), String> {
    let folder = plain(app.path().resource_dir().map_err(|e| e.to_string())?.join("server"));
    if !folder.join("server.js").exists() {
        return Err(format!("server files not found in {}", folder.display()));
    }
    let data = plain(app.path().app_data_dir().map_err(|e| e.to_string())?.join("data"));
    fs::create_dir_all(&data).map_err(|e| format!("cannot create {}: {e}", data.display()))?;

    #[allow(unused_mut)]
    let mut command = app
        .shell()
        .sidecar("node")
        .map_err(|e| e.to_string())?
        .args(["server.js"])
        .current_dir(folder.clone())
        .env("DATA_DIR", &data)
        .env("PORT", port.to_string())
        .env("FS_DESKTOP", "1");
    // An app opened from the Finder gets a short PATH. The app carries its own ffmpeg (server/bin); the Homebrew
    // folders stay as a fallback, should that copy be missing.
    #[cfg(target_os = "macos")]
    {
        let path = std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".into());
        command = command.env("PATH", format!("{path}:/opt/homebrew/bin:/usr/local/bin"));
    }

    let (mut events, child) = command.spawn().map_err(|e| e.to_string())?;
    let exited = Arc::new(AtomicBool::new(false));
    *app.state::<Server>().running.lock().unwrap() = Some(Running {
        child,
        exited: exited.clone(),
    });
    log_line(
        app,
        &format!("Server starting on port {port}. Data folder: {}", data.display()),
    );

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            let current = app.state::<Server>().generation.load(Ordering::SeqCst) == generation;
            match event {
                CommandEvent::Stdout(bytes) | CommandEvent::Stderr(bytes) => {
                    for line in String::from_utf8_lossy(&bytes).lines() {
                        let line = line.trim_end();
                        if line.starts_with("FS_READY") {
                            if current {
                                app.state::<Server>().ready.store(true, Ordering::SeqCst);
                                set_status(&app, "running");
                                let _ = show_admin(&app);
                            }
                        } else if !line.is_empty() {
                            log_line(&app, line);
                        }
                    }
                }
                CommandEvent::Error(problem) => log_line(&app, &format!("error: {problem}")),
                CommandEvent::Terminated(end) => {
                    exited.store(true, Ordering::SeqCst);
                    if current {
                        let server = app.state::<Server>();
                        server.ready.store(false, Ordering::SeqCst);
                        server.running.lock().unwrap().take();
                        let code = end
                            .code
                            .map(|c| format!("code {c}"))
                            .unwrap_or_else(|| "no exit code".into());
                        log_line(&app, &format!("The server stopped by itself ({code})."));
                        set_status(&app, "stopped");
                        close_admin(&app);
                    }
                    break;
                }
                _ => {}
            }
        }
    });
    Ok(())
}

/// Asks the server to stop, waits for it, and only then insists. The server saves its state and stops
/// ffmpeg and mediasoup on the way out; killing it outright would leave those running.
fn stop_server(app: &AppHandle) {
    let server = app.state::<Server>();
    server.generation.fetch_add(1, Ordering::SeqCst);
    let running = server.running.lock().unwrap().take();
    if let Some(Running { mut child, exited }) = running {
        let _ = child.write(b"quit\n");
        for _ in 0..40 {
            if exited.load(Ordering::SeqCst) {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
    }
    server.ready.store(false, Ordering::SeqCst);
    set_status(app, "stopped");
}

// ---------- commands called by the control window ----------

#[tauri::command]
fn info(app: AppHandle) -> Info {
    let log = app.state::<Server>().log.lock().unwrap().iter().cloned().collect();
    Info {
        version: app.package_info().version.to_string(),
        updates: updates_configured(&app),
        releases_url: releases_url(),
        server: server_state(&app),
        log,
    }
}

#[tauri::command]
async fn open_admin(app: AppHandle) -> Result<(), String> {
    show_admin(&app)
}

#[tauri::command]
async fn open_in_browser(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(server_state(&app).admin_url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_releases(app: AppHandle) -> Result<(), String> {
    app.opener()
        .open_url(releases_url(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn restart_server(app: AppHandle, port: Option<u16>) -> Result<(), String> {
    if let Some(port) = port {
        if port < 1024 {
            return Err("Choose a port between 1024 and 65535.".into());
        }
        save_port(&app, port)?;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        close_admin(&handle);
        stop_server(&handle);
        start_server(&handle);
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<UpdateInfo, String> {
    let current = app.package_info().version.to_string();
    if !updates_configured(&app) {
        return Ok(UpdateInfo {
            configured: false,
            available: false,
            current,
            version: None,
            notes: None,
        });
    }
    let found = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?;
    Ok(match found {
        Some(update) => UpdateInfo {
            configured: true,
            available: true,
            current,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
        },
        None => UpdateInfo {
            configured: true,
            available: false,
            current,
            version: None,
            notes: None,
        },
    })
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    if !updates_configured(&app) {
        return Err("This build has no update key.".into());
    }
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("This is already the latest version.")?;

    let (while_downloading, when_downloaded) = (app.clone(), app.clone());
    let mut received: u64 = 0;
    let outcome = update
        .download_and_install(
            move |chunk, total| {
                received += chunk as u64;
                let _ = while_downloading.emit(
                    "update-progress",
                    Progress {
                        received,
                        total,
                        installing: false,
                    },
                );
            },
            move || {
                // Downloaded and verified. The server stops now, so that the installer can replace its files;
                // on Windows the app itself exits during the install step.
                let _ = when_downloaded.emit(
                    "update-progress",
                    Progress {
                        received: 0,
                        total: None,
                        installing: true,
                    },
                );
                close_admin(&when_downloaded);
                stop_server(&when_downloaded);
            },
        )
        .await;
    match outcome {
        Ok(()) => app.restart(),
        Err(problem) => {
            start_server(&app);
            Err(problem.to_string())
        }
    }
}

// ---------- the app ----------

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Server::default())
        .invoke_handler(tauri::generate_handler![
            info,
            open_admin,
            open_in_browser,
            open_releases,
            restart_server,
            check_update,
            install_update
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            if updates_configured(&handle) {
                handle.plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            start_server(&handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the control window quits the app, and with it the server.
            if window.label() == "main" {
                if let WindowEvent::Destroyed = event {
                    window.app_handle().exit(0);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the application")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
                stop_server(app);
            }
        });
}
