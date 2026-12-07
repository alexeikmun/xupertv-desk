use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, LogicalSize, Manager, PhysicalSize, RunEvent, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
const SIDECAR_BIN: &str = "xuper-service.exe";
#[cfg(not(target_os = "windows"))]
const SIDECAR_BIN: &str = "xuper-service";

#[cfg(target_os = "windows")]
const FFMPEG_BIN_NAME: &str = "ffmpeg.exe";
#[cfg(not(target_os = "windows"))]
const FFMPEG_BIN_NAME: &str = "ffmpeg";

const VALID_VIDEO_PROFILES: [&str; 5] = ["auto", "nvidia", "amd_intel", "opengl", "low_end"];

struct AppState {
    user_data_dir: PathBuf,
    active_video_profile: String,
    sidecar: Mutex<Option<Child>>,
}

fn shutdown_sidecar(sidecar: &Mutex<Option<Child>>) {
    if let Ok(mut guard) = sidecar.lock() {
        if let Some(mut child) = guard.take() {
            // Close stdin pipe first so sidecar receives EOF and checkpoints SQLite cleanly
            drop(child.stdin.take());
            let deadline = Instant::now() + Duration::from_millis(600);
            while Instant::now() < deadline {
                match child.try_wait() {
                    Ok(Some(_)) => return,
                    Ok(None) => std::thread::sleep(Duration::from_millis(15)),
                    Err(_) => break,
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for AppState {
    fn drop(&mut self) {
        shutdown_sidecar(&self.sidecar);
    }
}

#[derive(Serialize, Deserialize, Clone)]
struct WindowConfig {
    width: u32,
    height: u32,
    maximized: bool,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            width: 1600,
            height: 900,
            maximized: true,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowInfo {
    width: u32,
    height: u32,
    maximized: bool,
    fullscreen: bool,
    work_area_width: u32,
    work_area_height: u32,
    max_width: u32,
    max_height: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VideoProfileResponse {
    ok: bool,
    active: String,
    saved: String,
    needs_restart: bool,
}

fn generate_hex_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS RNG failed");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn read_video_profile(user_data_dir: &PathBuf) -> String {
    let path = user_data_dir.join("gpu-profile.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(p) = v.get("profile").and_then(|x| x.as_str()) {
                let trimmed = p.trim();
                if VALID_VIDEO_PROFILES.contains(&trimmed) {
                    return trimmed.to_string();
                }
            }
        }
    }
    "auto".to_string()
}

fn write_video_profile(user_data_dir: &PathBuf, profile: &str) -> String {
    let safe = if VALID_VIDEO_PROFILES.contains(&profile) {
        profile
    } else {
        "auto"
    };
    let path = user_data_dir.join("gpu-profile.json");
    let _ = fs::create_dir_all(user_data_dir);
    let payload = serde_json::json!({ "profile": safe });
    let _ = fs::write(path, serde_json::to_string_pretty(&payload).unwrap_or_default());
    safe.to_string()
}

fn read_window_config(user_data_dir: &PathBuf) -> WindowConfig {
    let path = user_data_dir.join("window-settings.json");
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<WindowConfig>(&raw) {
            return WindowConfig {
                width: cfg.width.clamp(960, 7680),
                height: cfg.height.clamp(540, 4320),
                maximized: cfg.maximized,
            };
        }
    }
    WindowConfig::default()
}

fn save_window_config(user_data_dir: &PathBuf, cfg: &WindowConfig) {
    let _ = fs::create_dir_all(user_data_dir);
    let path = user_data_dir.join("window-settings.json");
    if let Ok(text) = serde_json::to_string_pretty(cfg) {
        let _ = fs::write(path, text);
    }
}

#[cfg(target_os = "windows")]
fn browser_args_for_profile(profile: &str) -> String {
    let base = "--disk-cache-size=134217728 --autoplay-policy=no-user-gesture-required --disable-renderer-backgrounding --disable-background-timer-throttling";
    match profile {
        "nvidia" | "amd_intel" => format!("{base} --use-angle=d3d11 --enable-gpu-compositing --enable-accelerated-video-decode --enable-features=D3D11VideoDecoder"),
        "opengl" => format!("{base} --use-angle=gl --enable-gpu-compositing --enable-accelerated-video-decode"),
        "low_end" => format!("{base} --disable-accelerated-video-decode --disable-gpu-vsync --use-angle=swiftshader"),
        _ => format!("{base} --use-angle=d3d11 --enable-gpu-compositing --enable-accelerated-video-decode --enable-features=D3D11VideoDecoder,MediaFoundationVideoDecoder"),
    }
}

fn resolve_resource_paths(app: &AppHandle) -> (PathBuf, PathBuf, PathBuf) {
    let res_dir = app
        .path()
        .resource_dir()
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_default());

    let sidecar_bundled = res_dir.join("binaries").join(SIDECAR_BIN);
    let ffmpeg_bundled = res_dir.join("binaries").join(FFMPEG_BIN_NAME);
    let svc_dir_bundled = res_dir.join("service");

    if sidecar_bundled.exists() {
        return (sidecar_bundled, ffmpeg_bundled, svc_dir_bundled);
    }

    // Dev fallback relative to repo root
    let cwd = std::env::current_dir().unwrap_or_default();
    let repo_root = if cwd.join("src-tauri").exists() {
        cwd
    } else {
        cwd.parent().map(|p| p.to_path_buf()).unwrap_or(cwd)
    };
    (
        repo_root.join("src-tauri").join("binaries").join(SIDECAR_BIN),
        repo_root.join("src-tauri").join("binaries").join(FFMPEG_BIN_NAME),
        repo_root.join("data").join("resources").join("app").join("service"),
    )
}

fn parse_ready_ports(line: &str) -> (u16, u16) {
    let mut svc_port = 8915u16;
    let mut relay_port = 8795u16;
    for part in line.split_whitespace() {
        if let Some(v) = part.strip_prefix("servicePort=") {
            if let Ok(p) = v.parse::<u16>() { svc_port = p; }
        } else if let Some(v) = part.strip_prefix("relayPort=") {
            if let Ok(p) = v.parse::<u16>() { relay_port = p; }
        }
    }
    (svc_port, relay_port)
}

fn spawn_sidecar(
    app: &AppHandle,
    user_data_dir: &PathBuf,
    api_token: &str,
    video_profile: &str,
) -> Result<(Child, u16, u16), String> {
    let (sidecar_exe, ffmpeg_exe, service_dir) = resolve_resource_paths(app);
    let mut cmd = Command::new(&sidecar_exe);
    cmd.env("XUPER_USERDATA_DIR", user_data_dir)
        .env("XUPER_DATA_DIR", user_data_dir)
        .env("XUPER_SERVICE_DIR", &service_dir)
        .env("XUPER_SERVICE_PORT", "8915")
        .env("XUPER_RELAY_PORT", "8795")
        .env("XUPER_API_TOKEN", api_token)
        .env("XUPER_VIDEO_PROFILE", video_profile)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    if ffmpeg_exe.exists() {
        cmd.env("XUPER_FFMPEG_PATH", &ffmpeg_exe);
        cmd.env("FFMPEG_BIN", &ffmpeg_exe);
    }

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch sidecar {:?}: {e}", sidecar_exe))?;

    let mut ports = (8915u16, 8795u16);
    if let Some(stdout) = child.stdout.take() {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if line.contains("XUPER_SIDECAR_READY") {
                    let _ = tx.send(parse_ready_ports(&line));
                    break;
                }
            }
        });
        match rx.recv_timeout(Duration::from_secs(8)) {
            Ok(p) => ports = p,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("El servicio local no respondió a tiempo al iniciar.".to_string());
            }
        }
    }

    Ok((child, ports.0, ports.1))
}

fn build_init_script(service_url: &str, relay_url: &str) -> String {
    let escaped_url = serde_json::to_string(service_url).unwrap_or_else(|_| "\"http://127.0.0.1:8915\"".to_string());
    let escaped_relay = serde_json::to_string(relay_url).unwrap_or_else(|_| "\"http://127.0.0.1:8795\"".to_string());
    let platform = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };
    format!(
        r#"(function () {{
  "use strict";
  if (window.xuperDesktopInfo) return;
  var serviceUrl = {escaped_url};
  var relayUrl = {escaped_relay};
  function invokeCmd(cmd, args) {{
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === "function") {{
      return window.__TAURI_INTERNALS__.invoke(cmd, args || {{}});
    }}
    return Promise.reject(new Error("Tauri IPC no disponible"));
  }}
  function callSidecar(method, payload) {{
    return fetch(serviceUrl + "/" + method, {{
      method: "POST",
      headers: {{ "Content-Type": "application/json" }},
      body: JSON.stringify(payload || {{}})
    }}).then(function (r) {{ return r.json(); }});
  }}
  window.xuperDesktopInfo = Object.freeze({{
    platform: "{platform}",
    serviceUrl: serviceUrl,
    relayUrl: relayUrl,
    appVersion: "3.1.96",
    baseXuperVersion: "3.1.96",
    discoverDlnaDevices: function () {{
      return callSidecar("dlnaDiscover", {{}}).then(function (r) {{ return (r && r.devices) || []; }});
    }},
    castToDlnaDevice: function (payload) {{
      return callSidecar("dlnaCast", payload || {{}});
    }},
    stopDlnaCasting: function () {{
      return callSidecar("dlnaStop", {{}});
    }},
    toggleFullscreen: function () {{ return invokeCmd("toggle_fullscreen"); }},
    getFullscreenState: function () {{ return invokeCmd("get_fullscreen_state"); }},
    getWindowInfo: function () {{ return invokeCmd("get_window_info"); }},
    setWindowSize: function (payload) {{ return invokeCmd("set_window_size", {{ payload: payload || {{}} }}); }},
    maximizeWindow: function () {{ return invokeCmd("maximize_window"); }},
    getVideoProfile: function () {{ return invokeCmd("get_video_profile"); }},
    setVideoProfile: function (payload) {{ return invokeCmd("set_video_profile", {{ payload: payload || {{}} }}); }},
    relaunchApp: function () {{ return invokeCmd("relaunch_app"); }}
  }});
  window.addEventListener("keydown", function (e) {{
    if (e.key === "F11" || (e.ctrlKey && e.key === "Enter")) {{
      e.preventDefault();
      window.xuperDesktopInfo.toggleFullscreen().catch(function () {{}});
    }}
  }}, true);
}})();"#
    )
}

#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let next = !window.is_fullscreen().unwrap_or(false);
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
fn get_fullscreen_state(window: tauri::WebviewWindow) -> bool {
    window.is_fullscreen().unwrap_or(false)
}

#[tauri::command]
fn get_window_info(window: tauri::WebviewWindow) -> WindowInfo {
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window
        .outer_size()
        .unwrap_or(PhysicalSize::new(1600, 900));
    let width = ((size.width as f64) / scale).round() as u32;
    let height = ((size.height as f64) / scale).round() as u32;
    let (work_w, work_h) = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let s = m.size();
            let sf = m.scale_factor();
            (
                ((s.width as f64) / sf).round() as u32,
                ((s.height as f64) / sf).round() as u32,
            )
        })
        .unwrap_or((1920, 1080));

    WindowInfo {
        width,
        height,
        maximized: window.is_maximized().unwrap_or(false),
        fullscreen: window.is_fullscreen().unwrap_or(false),
        work_area_width: work_w,
        work_area_height: work_h,
        max_width: work_w.saturating_sub(24).max(960),
        max_height: work_h.saturating_sub(32).max(540),
    }
}

#[derive(Deserialize)]
struct SetWindowSizePayload {
    width: Option<f64>,
    height: Option<f64>,
}

#[tauri::command]
fn set_window_size(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    payload: SetWindowSizePayload,
) -> serde_json::Value {
    let w = payload.width.unwrap_or(0.0).round() as u32;
    let h = payload.height.unwrap_or(0.0).round() as u32;
    if w < 960 || h < 540 {
        return serde_json::json!({ "ok": false });
    }
    let _ = window.set_fullscreen(false);
    let _ = window.unmaximize();
    let _ = window.set_size(LogicalSize::new(w as f64, h as f64));
    let _ = window.center();
    save_window_config(
        &state.user_data_dir,
        &WindowConfig {
            width: w,
            height: h,
            maximized: false,
        },
    );
    serde_json::json!({ "ok": true, "width": w, "height": h })
}

#[tauri::command]
fn maximize_window(window: tauri::WebviewWindow, state: State<'_, AppState>) -> serde_json::Value {
    let _ = window.set_fullscreen(false);
    let _ = window.maximize();
    let mut cfg = read_window_config(&state.user_data_dir);
    cfg.maximized = true;
    save_window_config(&state.user_data_dir, &cfg);
    serde_json::json!({ "ok": true })
}

#[tauri::command]
fn get_video_profile(state: State<'_, AppState>) -> VideoProfileResponse {
    let saved = read_video_profile(&state.user_data_dir);
    VideoProfileResponse {
        ok: true,
        active: state.active_video_profile.clone(),
        saved: saved.clone(),
        needs_restart: saved != state.active_video_profile,
    }
}

#[derive(Deserialize)]
struct SetVideoProfilePayload {
    profile: Option<String>,
}

#[tauri::command]
fn set_video_profile(
    state: State<'_, AppState>,
    payload: SetVideoProfilePayload,
) -> VideoProfileResponse {
    let saved = write_video_profile(
        &state.user_data_dir,
        payload.profile.as_deref().unwrap_or("auto"),
    );
    VideoProfileResponse {
        ok: true,
        active: state.active_video_profile.clone(),
        saved: saved.clone(),
        needs_restart: saved != state.active_video_profile,
    }
}

#[tauri::command]
fn relaunch_app(app: AppHandle) -> serde_json::Value {
    if let Ok(exe) = std::env::current_exe() {
        let _ = Command::new(exe).spawn();
    }
    app.exit(0);
    serde_json::json!({ "ok": true })
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            toggle_fullscreen,
            get_fullscreen_state,
            get_window_info,
            set_window_size,
            maximize_window,
            get_video_profile,
            set_video_profile,
            relaunch_app,
        ])
        .setup(|app| {
            let started = Instant::now();
            let user_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("xupertv-pc"));
            let _ = fs::create_dir_all(&user_data_dir);

            let active_profile = read_video_profile(&user_data_dir);
            let win_cfg = read_window_config(&user_data_dir);
            let api_token = generate_hex_token();

            let (child, svc_port, relay_port) = spawn_sidecar(app.handle(), &user_data_dir, &api_token, &active_profile)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            let service_url = format!("http://127.0.0.1:{svc_port}/{api_token}");
            let relay_url = format!("http://127.0.0.1:{relay_port}");

            let log_line = format!(
                "[SuperTV-Tauri] sidecar listo en {} ms (perfil={}, api={}, relay={})\n",
                started.elapsed().as_millis(),
                active_profile,
                svc_port,
                relay_port
            );
            let _ = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(user_data_dir.join("desktop.log"))
                .and_then(|mut f| std::io::Write::write_all(&mut f, log_line.as_bytes()));

            app.manage(AppState {
                user_data_dir: user_data_dir.clone(),
                active_video_profile: active_profile.clone(),
                sidecar: Mutex::new(Some(child)),
            });

            #[cfg(target_os = "windows")]
            let browser_args = browser_args_for_profile(&active_profile);
            let init_script = build_init_script(&service_url, &relay_url);
            let nav_handle = app.handle().clone();

            #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
            let mut win_builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Xuper TV")
                .inner_size(win_cfg.width as f64, win_cfg.height as f64)
                .min_inner_size(960.0, 540.0)
                .maximized(win_cfg.maximized)
                .visible(true)
                .initialization_script(&init_script)
                .on_navigation(move |url| {
                    let s = url.as_str();
                    if url.scheme() == "tauri"
                        || url.host_str() == Some("tauri.localhost")
                        || s == "about:blank"
                    {
                        return true;
                    }
                    if url.scheme() == "http" || url.scheme() == "https" {
                        let _ = nav_handle.opener().open_url(s, None::<&str>);
                    }
                    false
                });

            #[cfg(target_os = "windows")]
            {
                win_builder = win_builder.additional_browser_args(&browser_args);
            }

            let win = win_builder.build()?;

            let close_win = win.clone();
            let close_dir = user_data_dir.clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { .. } = event {
                    let is_max = close_win.is_maximized().unwrap_or(false);
                    let is_fs = close_win.is_fullscreen().unwrap_or(false);
                    let mut cfg = read_window_config(&close_dir);
                    cfg.maximized = is_max;
                    if !is_max && !is_fs {
                        if let (Ok(sz), Ok(scale)) = (close_win.inner_size(), close_win.scale_factor()) {
                            let w = ((sz.width as f64) / scale).round() as u32;
                            let h = ((sz.height as f64) / scale).round() as u32;
                            if w >= 960 && h >= 540 {
                                cfg.width = w;
                                cfg.height = h;
                            }
                        }
                    }
                    save_window_config(&close_dir, &cfg);
                }
            });

            let _ = win.set_focus();
            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                shutdown_sidecar(&state.sidecar);
            }
        }
    });
}
