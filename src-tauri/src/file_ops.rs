use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, Theme, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::text_codec::{
    decode_bytes, detect_eol, detect_language, encode_text, write_file_atomic, write_text_file,
};
use crate::types::{
    EditorTab, FileDetailsPayload, FileEncoding, FileStatInfo, LineEnding, LoadedFilePayload,
    SaveFileResult, SessionStatePayload,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SELF_WRITE_IGNORE_MS: u64 = 1200;
const WATCH_DEBOUNCE_MS: u64 = 250;

const KNOWN_GOOGLE_EDITOR_FONT_NAMES: &[&str] = &[
    "Anonymous Pro",
    "Azeret Mono",
    "B612 Mono",
    "Chivo Mono",
    "Cousine",
    "Cutive Mono",
    "DM Mono",
    "Fira Code",
    "Fira Mono",
    "Fragment Mono",
    "Google Sans",
    "Google Sans Code",
    "Google Sans Display",
    "Google Sans Mono",
    "Google Sans Text",
    "IBM Plex Mono",
    "Inconsolata",
    "JetBrains Mono",
    "Kode Mono",
    "M PLUS 1 Code",
    "Major Mono Display",
    "Martian Mono",
    "Nanum Gothic Coding",
    "Noto Sans Mono",
    "Nova Mono",
    "Overpass Mono",
    "Oxygen Mono",
    "PT Mono",
    "Recursive",
    "Red Hat Mono",
    "Roboto Mono",
    "Share Tech Mono",
    "Silkscreen",
    "Sono",
    "Source Code Pro",
    "Space Mono",
    "Spline Sans Mono",
    "Syne Mono",
    "Ubuntu Mono",
    "Victor Mono",
    "VT323",
    "Xanh Mono",
];

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedTabRecord {
    id: String,
    title: String,
    file_path: Option<String>,
    draft_file: Option<String>,
    language: String,
    eol: LineEnding,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encoding: Option<FileEncoding>,
    dirty: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedSessionRecord {
    active_tab_id: Option<String>,
    tabs: Vec<PersistedTabRecord>,
}

struct SessionTracker {
    owned_drafts: HashSet<String>,
    protected_drafts: HashSet<String>,
    last_draft_content: HashMap<String, String>,
}

impl SessionTracker {
    fn new() -> Self {
        Self {
            owned_drafts: HashSet::new(),
            protected_drafts: HashSet::new(),
            last_draft_content: HashMap::new(),
        }
    }
}

enum WatchControl {
    Update(Vec<String>),
    Shutdown,
}

pub struct AppFileState {
    pub pending_initial_paths: Mutex<Vec<PathBuf>>,
    pub renderer_ready: Mutex<bool>,
    pub self_write_until: Arc<Mutex<HashMap<String, Instant>>>,
    session_tracker: Mutex<SessionTracker>,
    cached_google_fonts: Mutex<Option<Vec<String>>>,
    watch_tx: Mutex<Option<Sender<WatchControl>>>,
}

impl AppFileState {
    pub fn new(initial_paths: Vec<PathBuf>) -> Self {
        Self {
            pending_initial_paths: Mutex::new(initial_paths),
            renderer_ready: Mutex::new(false),
            self_write_until: Arc::new(Mutex::new(HashMap::new())),
            session_tracker: Mutex::new(SessionTracker::new()),
            cached_google_fonts: Mutex::new(None),
            watch_tx: Mutex::new(None),
        }
    }

    pub fn shutdown_watcher(&self) {
        if let Ok(mut guard) = self.watch_tx.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(WatchControl::Shutdown);
            }
        }
    }
}

pub fn normalize_watch_key(path: &Path) -> String {
    let abs = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let cleaned = strip_windows_verbatim(&abs);
    if cfg!(windows) {
        cleaned.to_lowercase()
    } else {
        cleaned
    }
}

pub fn strip_windows_verbatim(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{}", rest);
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_owned();
        }
    }
    s.into_owned()
}

fn system_time_to_ms(t: std::io::Result<SystemTime>) -> Option<f64> {
    t.ok()
        .and_then(|st| st.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
}

fn file_title(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled")
        .to_owned()
}

pub fn load_file_from_disk(path: &Path) -> Result<LoadedFilePayload, String> {
    let display_path = strip_windows_verbatim(&fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()));
    let canonical = PathBuf::from(&display_path);
    let bytes =
        fs::read(&canonical).map_err(|e| format!("Failed to read {}: {}", canonical.display(), e))?;
    let decoded = decode_bytes(&bytes, &canonical)?;
    let meta = fs::metadata(&canonical).ok();

    Ok(LoadedFilePayload {
        file_path: display_path,
        title: file_title(&canonical),
        content: decoded.content,
        language: detect_language(&canonical).to_owned(),
        eol: decoded.eol,
        encoding: decoded.encoding,
        mtime_ms: meta.as_ref().and_then(|m| system_time_to_ms(m.modified())),
        size: meta.as_ref().map(|m| m.len()),
    })
}

pub fn resolve_app_data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(dir) = app.path().app_data_dir() {
        return dir;
    }
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.venkatsalem.mynotepad")
}

pub fn legacy_electron_data_dirs() -> Vec<PathBuf> {
    let mut dirs_list = Vec::new();
    if let Some(base) = dirs::data_dir() {
        dirs_list.push(base.join("mynotepad"));
        let title_case = base.join("MyNotepad");
        if title_case != dirs_list[0] {
            dirs_list.push(title_case);
        }
    }
    dirs_list
}

fn copy_dir_recursive_if_missing(src: &Path, dst: &Path) {
    let Ok(entries) = fs::read_dir(src) else {
        return;
    };
    let _ = fs::create_dir_all(dst);
    for entry in entries.flatten() {
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive_if_missing(&src_path, &dst_path);
        } else if !dst_path.exists() {
            let _ = fs::copy(&src_path, &dst_path);
        }
    }
}

fn maybe_migrate_electron_session(app_data_dir: &Path) {
    let session_path = app_data_dir.join("session.json");
    if session_path.exists() {
        return;
    }
    for legacy in legacy_electron_data_dirs() {
        let legacy_session = legacy.join("session.json");
        if legacy_session.exists() {
            let _ = fs::create_dir_all(app_data_dir);
            let _ = fs::copy(&legacy_session, &session_path);
            let legacy_drafts = legacy.join("drafts");
            if legacy_drafts.is_dir() {
                copy_dir_recursive_if_missing(&legacy_drafts, &app_data_dir.join("drafts"));
            }
            break;
        }
    }
}

fn load_legacy_session_txt() -> Option<SessionStatePayload> {
    let local_app = dirs::data_local_dir()?;
    let legacy_file = local_app.join("mynotepad").join("session.txt");
    if !legacy_file.exists() {
        return None;
    }
    let text = fs::read_to_string(&legacy_file).ok()?;
    let mut active_idx: usize = 0;
    let mut tabs: Vec<EditorTab> = Vec::new();
    let mut untitled_count: usize = 1;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("ACTIVE ") {
            if let Ok(parsed) = rest.trim().parse::<usize>() {
                active_idx = parsed;
            }
        } else if let Some(file_path) = line.strip_prefix("FILE ") {
            let p = Path::new(file_path.trim());
            if p.is_file() {
                if let Ok(loaded) = load_file_from_disk(p) {
                    tabs.push(EditorTab {
                        id: format!("tab-{}-{}", stamp, tabs.len()),
                        title: loaded.title,
                        file_path: Some(loaded.file_path),
                        content: loaded.content,
                        language: loaded.language,
                        eol: loaded.eol,
                        encoding: Some(loaded.encoding),
                        dirty: false,
                    });
                }
            }
        } else if let Some(draft_path) = line.strip_prefix("DRAFT ") {
            let p = Path::new(draft_path.trim());
            if p.is_file() {
                if let Ok(content) = fs::read_to_string(p) {
                    let dirty = !content.is_empty();
                    let eol = detect_eol(&content);
                    tabs.push(EditorTab {
                        id: format!("tab-{}-{}", stamp, tabs.len()),
                        title: format!("Untitled-{}", untitled_count),
                        file_path: None,
                        content,
                        language: "plaintext".to_owned(),
                        eol,
                        encoding: None,
                        dirty,
                    });
                    untitled_count += 1;
                }
            }
        }
    }

    if tabs.is_empty() {
        return None;
    }
    let clamped = active_idx.min(tabs.len() - 1);
    Some(SessionStatePayload {
        active_tab_id: Some(tabs[clamped].id.clone()),
        tabs,
    })
}

fn ensure_watcher_thread(app: &AppHandle, state: &AppFileState) -> Result<Sender<WatchControl>, String> {
    let mut guard = state
        .watch_tx
        .lock()
        .map_err(|_| "Watcher lock poisoned".to_owned())?;
    if let Some(tx) = guard.as_ref() {
        return Ok(tx.clone());
    }

    let (ctrl_tx, ctrl_rx) = mpsc::channel::<WatchControl>();
    let app_handle = app.clone();
    let self_write_until = Arc::clone(&state.self_write_until);

    thread::spawn(move || {
        let (fs_tx, fs_rx) = mpsc::channel::<notify::Result<Event>>();
        let mut watcher: Option<RecommendedWatcher> =
            notify::RecommendedWatcher::new(fs_tx, Config::default()).ok();

        let mut watched_dirs: HashSet<PathBuf> = HashSet::new();
        // normalized file key -> original filePath string requested by frontend
        let mut watched_files: HashMap<String, String> = HashMap::new();
        let mut pending_paths: HashSet<String> = HashSet::new();
        let mut last_event_at: Option<Instant> = None;

        loop {
            while let Ok(msg) = ctrl_rx.try_recv() {
                match msg {
                    WatchControl::Shutdown => return,
                    WatchControl::Update(paths) => {
                        watched_files.clear();
                        let mut desired_dirs: HashSet<PathBuf> = HashSet::new();

                        for p in paths {
                            let pb = PathBuf::from(&p);
                            let key = normalize_watch_key(&pb);
                            watched_files.insert(key, p);
                            if let Some(parent) = pb.parent() {
                                if !parent.as_os_str().is_empty() && parent.exists() {
                                    desired_dirs.insert(parent.to_path_buf());
                                }
                            }
                        }

                        if let Some(w) = watcher.as_mut() {
                            for old_dir in watched_dirs.difference(&desired_dirs) {
                                let _ = w.unwatch(old_dir);
                            }
                            for new_dir in desired_dirs.difference(&watched_dirs) {
                                let _ = w.watch(new_dir, RecursiveMode::NonRecursive);
                            }
                        }
                        watched_dirs = desired_dirs;
                    }
                }
            }

            let timeout = if pending_paths.is_empty() {
                Duration::from_millis(200)
            } else {
                Duration::from_millis(50)
            };

            match fs_rx.recv_timeout(timeout) {
                Ok(Ok(event)) => {
                    let now = Instant::now();
                    for ev_path in event.paths {
                        let key = normalize_watch_key(&ev_path);
                        if let Some(orig) = watched_files.get(&key) {
                            let ignore = self_write_until
                                .lock()
                                .ok()
                                .and_then(|map| map.get(&key).copied())
                                .map(|until| now < until)
                                .unwrap_or(false);
                            if !ignore {
                                pending_paths.insert(orig.clone());
                                last_event_at = Some(now);
                            }
                        }
                    }
                }
                Ok(Err(_)) => {}
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }

            if let Some(t) = last_event_at {
                if !pending_paths.is_empty()
                    && t.elapsed() >= Duration::from_millis(WATCH_DEBOUNCE_MS)
                {
                    let batch: Vec<String> = pending_paths.drain().collect();
                    last_event_at = None;
                    let _ = app_handle.emit("disk-files-changed", batch);
                }
            }
        }
    });

    *guard = Some(ctrl_tx.clone());
    Ok(ctrl_tx)
}

#[tauri::command]
pub fn get_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

#[tauri::command]
pub fn get_initial_files(state: State<'_, AppFileState>) -> Vec<LoadedFilePayload> {
    if let Ok(mut ready) = state.renderer_ready.lock() {
        *ready = true;
    }
    let paths: Vec<PathBuf> = state
        .pending_initial_paths
        .lock()
        .map(|mut g| g.drain(..).collect())
        .unwrap_or_default();

    let mut out = Vec::new();
    for p in paths {
        if let Ok(loaded) = load_file_from_disk(&p) {
            out.push(loaded);
        }
    }
    out
}

#[tauri::command]
pub fn read_file(file_path: String) -> Result<LoadedFilePayload, String> {
    load_file_from_disk(Path::new(&file_path))
}

#[tauri::command]
pub fn stat_files(file_paths: Vec<String>) -> Vec<FileStatInfo> {
    file_paths
        .into_iter()
        .map(|fp| {
            let p = Path::new(&fp);
            match fs::metadata(p) {
                Ok(meta) if meta.is_file() => FileStatInfo {
                    file_path: fp,
                    exists: true,
                    mtime_ms: system_time_to_ms(meta.modified()).unwrap_or(0.0),
                    size: meta.len(),
                },
                _ => FileStatInfo {
                    file_path: fp,
                    exists: false,
                    mtime_ms: 0.0,
                    size: 0,
                },
            }
        })
        .collect()
}

#[tauri::command]
pub fn set_watched_paths(
    app: AppHandle,
    state: State<'_, AppFileState>,
    file_paths: Vec<String>,
) -> Result<(), String> {
    let tx = ensure_watcher_thread(&app, &state)?;
    tx.send(WatchControl::Update(file_paths))
        .map_err(|_| "Failed to update file watcher".to_owned())
}

#[tauri::command]
pub fn write_file(
    state: State<'_, AppFileState>,
    file_path: String,
    content: String,
    eol: LineEnding,
    encoding: Option<FileEncoding>,
) -> Result<SaveFileResult, String> {
    let enc = encoding.unwrap_or(FileEncoding::Utf8);
    let pb = PathBuf::from(&file_path);
    let key = normalize_watch_key(&pb);
    if let Ok(mut guard) = state.self_write_until.lock() {
        guard.insert(
            key,
            Instant::now() + Duration::from_millis(SELF_WRITE_IGNORE_MS),
        );
    }

    let encoded = encode_text(&content, eol, enc);
    write_text_file(&pb, &encoded)?;

    let canonical = fs::canonicalize(&pb).unwrap_or(pb);
    let display_path = strip_windows_verbatim(&canonical);
    let meta = fs::metadata(&canonical).ok();

    Ok(SaveFileResult {
        title: file_title(&canonical),
        language: detect_language(&canonical).to_owned(),
        file_path: display_path,
        encoding: enc,
        mtime_ms: meta.as_ref().and_then(|m| system_time_to_ms(m.modified())),
        size: meta.as_ref().map(|m| m.len()),
    })
}

#[tauri::command]
pub fn load_session(app: AppHandle, state: State<'_, AppFileState>) -> SessionStatePayload {
    let app_data_dir = resolve_app_data_dir(&app);
    maybe_migrate_electron_session(&app_data_dir);

    let session_path = app_data_dir.join("session.json");
    let drafts_dir = app_data_dir.join("drafts");

    if !session_path.exists() {
        return load_legacy_session_txt().unwrap_or(SessionStatePayload {
            active_tab_id: None,
            tabs: Vec::new(),
        });
    }

    let raw = match fs::read_to_string(&session_path) {
        Ok(s) => s,
        Err(_) => {
            return SessionStatePayload {
                active_tab_id: None,
                tabs: Vec::new(),
            };
        }
    };

    let parsed: PersistedSessionRecord = match serde_json::from_str(&raw) {
        Ok(p) => p,
        Err(_) => {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let bad_path = app_data_dir.join(format!("session.json.bad-{}", stamp));
            let _ = fs::rename(&session_path, bad_path);
            return SessionStatePayload {
                active_tab_id: None,
                tabs: Vec::new(),
            };
        }
    };

    let mut tracker = state
        .session_tracker
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut tabs: Vec<EditorTab> = Vec::new();

    for entry in parsed.tabs {
        let draft_file = entry
            .draft_file
            .as_deref()
            .and_then(|d| Path::new(d).file_name())
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_owned());

        if let Some(ref df) = draft_file {
            tracker.owned_drafts.insert(df.clone());
        }

        let draft_path = draft_file.as_ref().map(|df| drafts_dir.join(df));
        if let (Some(df), Some(dp)) = (&draft_file, &draft_path) {
            if dp.is_file() {
                match fs::read_to_string(dp) {
                    Ok(content) => {
                        tracker.last_draft_content.insert(df.clone(), content.clone());
                        let language = if entry.language.is_empty() {
                            "plaintext".to_owned()
                        } else {
                            entry.language
                        };
                        tabs.push(EditorTab {
                            id: entry.id,
                            title: entry.title,
                            file_path: entry.file_path,
                            content,
                            language,
                            eol: entry.eol,
                            encoding: entry.encoding,
                            dirty: entry.dirty,
                        });
                    }
                    Err(_) => {
                        tracker.protected_drafts.insert(df.clone());
                    }
                }
                continue;
            }
        }

        if let Some(ref fp) = entry.file_path {
            let pb = Path::new(fp);
            if pb.is_file() {
                match load_file_from_disk(pb) {
                    Ok(loaded) => {
                        let language = if entry.language.is_empty() {
                            loaded.language
                        } else {
                            entry.language
                        };
                        tabs.push(EditorTab {
                            id: entry.id,
                            title: loaded.title,
                            file_path: Some(loaded.file_path),
                            content: loaded.content,
                            language,
                            eol: loaded.eol,
                            encoding: Some(loaded.encoding),
                            dirty: false,
                        });
                    }
                    Err(_) => {
                        if let Some(ref df) = draft_file {
                            tracker.protected_drafts.insert(df.clone());
                        }
                    }
                }
            }
        }
    }

    let active_tab_id = parsed
        .active_tab_id
        .or_else(|| tabs.first().map(|t| t.id.clone()));

    SessionStatePayload {
        active_tab_id,
        tabs,
    }
}

#[tauri::command]
pub fn save_session(
    app: AppHandle,
    state: State<'_, AppFileState>,
    payload: SessionStatePayload,
) {
    let app_data_dir = resolve_app_data_dir(&app);
    let session_path = app_data_dir.join("session.json");
    let drafts_dir = app_data_dir.join("drafts");

    if fs::create_dir_all(&drafts_dir).is_err() {
        return;
    }

    let mut tracker = state
        .session_tracker
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut keep_drafts: HashSet<String> = HashSet::new();
    let mut persisted_tabs: Vec<PersistedTabRecord> = Vec::with_capacity(payload.tabs.len());

    for tab in payload.tabs {
        let mut draft_file: Option<String> = None;
        if tab.file_path.is_none() || tab.dirty {
            let df = format!("{}.txt", tab.id);
            keep_drafts.insert(df.clone());
            tracker.owned_drafts.insert(df.clone());
            let changed = tracker
                .last_draft_content
                .get(&df)
                .map(|prev| prev != &tab.content)
                .unwrap_or(true);
            if changed {
                if write_file_atomic(&drafts_dir.join(&df), tab.content.as_bytes()).is_ok() {
                    tracker.last_draft_content.insert(df.clone(), tab.content);
                }
            }
            draft_file = Some(df);
        }

        persisted_tabs.push(PersistedTabRecord {
            id: tab.id,
            title: tab.title,
            file_path: tab.file_path,
            draft_file,
            language: tab.language,
            eol: tab.eol,
            encoding: tab.encoding,
            dirty: tab.dirty,
        });
    }

    let record = PersistedSessionRecord {
        active_tab_id: payload.active_tab_id,
        tabs: persisted_tabs,
    };

    if let Ok(json) = serde_json::to_string_pretty(&record) {
        let _ = write_file_atomic(&session_path, json.as_bytes());
    }

    let owned_list: Vec<String> = tracker.owned_drafts.iter().cloned().collect();
    for df in owned_list {
        if keep_drafts.contains(&df) || tracker.protected_drafts.contains(&df) {
            continue;
        }
        match fs::remove_file(drafts_dir.join(&df)) {
            Ok(_) => {
                tracker.owned_drafts.remove(&df);
                tracker.last_draft_content.remove(&df);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                tracker.owned_drafts.remove(&df);
                tracker.last_draft_content.remove(&df);
            }
            Err(_) => {}
        }
    }
}

#[tauri::command]
pub fn reveal_in_explorer(app: AppHandle, target_path: String) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(Path::new(&target_path))
        .map_err(|e| format!("Failed to reveal {}: {}", target_path, e))
}

#[tauri::command]
pub fn get_file_details(file_path: String) -> FileDetailsPayload {
    let pb = PathBuf::from(&file_path);
    let sym_meta = match fs::symlink_metadata(&pb) {
        Ok(m) => m,
        Err(_) => {
            return FileDetailsPayload {
                exists: false,
                real_path: None,
                is_symlink: None,
                size: None,
                created_ms: None,
                modified_ms: None,
                accessed_ms: None,
                read_only: None,
                note: None,
            };
        }
    };

    let is_symlink = sym_meta.file_type().is_symlink();
    let canonical = fs::canonicalize(&pb).ok().map(|p| strip_windows_verbatim(&p));
    let real_path = canonical.filter(|c| is_symlink || c != &file_path);

    let meta = fs::metadata(&pb).unwrap_or(sym_meta);
    let note = if cfg!(windows) && file_path.starts_with(r"\\") {
        Some("Network location".to_owned())
    } else {
        None
    };

    FileDetailsPayload {
        exists: true,
        real_path,
        is_symlink: Some(is_symlink),
        size: Some(meta.len()),
        created_ms: system_time_to_ms(meta.created()),
        modified_ms: system_time_to_ms(meta.modified()),
        accessed_ms: system_time_to_ms(meta.accessed()),
        read_only: Some(meta.permissions().readonly()),
        note,
    }
}

#[tauri::command]
pub fn set_theme_source(window: WebviewWindow, source: String) -> Result<(), String> {
    let theme = match source.as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    window
        .set_theme(theme)
        .map_err(|e| format!("Failed to set window theme: {}", e))
}

#[tauri::command]
pub fn set_title(window: WebviewWindow, title: String) -> Result<(), String> {
    window
        .set_title(&title)
        .map_err(|e| format!("Failed to set window title: {}", e))
}

#[tauri::command]
pub fn set_zoom(window: WebviewWindow, factor: f64) -> Result<(), String> {
    let clamped = factor.clamp(0.5, 2.5);
    window
        .set_zoom(clamped)
        .map_err(|e| format!("Failed to set zoom factor: {}", e))
}

fn normalize_font_family(raw_name: &str) -> String {
    let trimmed = match raw_name.rfind('(') {
        Some(idx) if raw_name.trim_end().ends_with(')') => raw_name[..idx].trim(),
        _ => raw_name.trim(),
    };
    let style_suffixes = [
        "regular",
        "bold",
        "italic",
        "oblique",
        "variable",
        "light",
        "extralight",
        "ultralight",
        "thin",
        "medium",
        "semibold",
        "demibold",
        "extrabold",
        "ultrabold",
        "black",
        "heavy",
        "book",
        "roman",
        "condensed",
        "expanded",
        "vf",
    ];
    let mut name = trimmed.to_owned();
    loop {
        let lower = name.to_lowercase();
        let mut stripped = false;
        for suffix in style_suffixes {
            for sep in [" ", "_", "-"] {
                let pat = format!("{}{}", sep, suffix);
                if lower.ends_with(&pat) {
                    let new_len = name.len() - pat.len();
                    name = name[..new_len].trim().to_owned();
                    stripped = true;
                    break;
                }
            }
            if stripped {
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    name
}

#[cfg(windows)]
fn is_font_file_present(value_data: &str) -> bool {
    let trimmed = value_data.trim().trim_matches('"');
    if trimmed.is_empty() {
        return false;
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        return p.exists();
    }
    let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".to_owned());
    PathBuf::from(windir).join("Fonts").join(trimmed).exists()
}

#[allow(dead_code)]
fn scan_font_dir(
    dir: &Path,
    depth: usize,
    known_lower: &HashSet<String>,
    known_compact: &HashMap<String, &str>,
    found: &mut HashMap<String, String>,
) {
    if depth > 2 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            scan_font_dir(&p, depth + 1, known_lower, known_compact, found);
        } else if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
            let ext_l = ext.to_lowercase();
            if matches!(ext_l.as_str(), "ttf" | "otf" | "ttc" | "woff2") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    let normalized = normalize_font_family(stem);
                    let lower = normalized.to_lowercase();
                    let compact: String = lower
                        .chars()
                        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
                        .collect();
                    if let Some(&canonical) = known_compact.get(&compact) {
                        found
                            .entry(canonical.to_lowercase())
                            .or_insert_with(|| canonical.to_owned());
                    } else if lower.starts_with("google ") || known_lower.contains(&lower) {
                        found.entry(lower).or_insert(normalized);
                    }
                }
            }
        }
    }
}

#[tauri::command]
pub fn get_installed_google_fonts(state: State<'_, AppFileState>) -> Vec<String> {
    if let Ok(cache) = state.cached_google_fonts.lock() {
        if let Some(ref list) = *cache {
            return list.clone();
        }
    }

    let known_lower: HashSet<String> = KNOWN_GOOGLE_EDITOR_FONT_NAMES
        .iter()
        .map(|s| s.to_lowercase())
        .collect();
    #[cfg(not(windows))]
    let known_compact: HashMap<String, &str> = KNOWN_GOOGLE_EDITOR_FONT_NAMES
        .iter()
        .map(|&s| {
            let c: String = s
                .to_lowercase()
                .chars()
                .filter(|ch| !ch.is_whitespace() && *ch != '_' && *ch != '-')
                .collect();
            (c, s)
        })
        .collect();

    let mut found: HashMap<String, String> = HashMap::new();

    #[cfg(windows)]
    {
        let reg_keys = [
            r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
            r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
        ];
        for key in reg_keys {
            let mut cmd = Command::new("reg.exe");
            cmd.args(["query", key]).creation_flags(CREATE_NO_WINDOW);
            if let Ok(output) = cmd.output() {
                if output.status.success() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    for line in stdout.lines() {
                        let trimmed = line.trim();
                        let Some((raw_name, rest)) = trimmed.split_once("REG_SZ")
                            .or_else(|| trimmed.split_once("REG_EXPAND_SZ"))
                        else {
                            continue;
                        };
                        let value_data = rest.trim();
                        if !is_font_file_present(value_data) {
                            continue;
                        }
                        for part in raw_name.split('&') {
                            let family = normalize_font_family(part);
                            if family.is_empty() {
                                continue;
                            }
                            let lower = family.to_lowercase();
                            if lower.starts_with("google ") || known_lower.contains(&lower) {
                                found.entry(lower).or_insert(family);
                            }
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut dirs_to_scan = vec![
            PathBuf::from("/Library/Fonts"),
            PathBuf::from("/System/Library/Fonts"),
        ];
        if let Some(home) = dirs::home_dir() {
            dirs_to_scan.insert(0, home.join("Library").join("Fonts"));
        }
        for d in dirs_to_scan {
            scan_font_dir(&d, 0, &known_lower, &known_compact, &mut found);
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut dirs_to_scan = vec![
            PathBuf::from("/usr/local/share/fonts"),
            PathBuf::from("/usr/share/fonts"),
        ];
        if let Some(home) = dirs::home_dir() {
            dirs_to_scan.insert(0, home.join(".fonts"));
            dirs_to_scan.insert(0, home.join(".local").join("share").join("fonts"));
        }
        for d in dirs_to_scan {
            scan_font_dir(&d, 0, &known_lower, &known_compact, &mut found);
        }
    }

    let mut result: Vec<String> = found.into_values().collect();
    result.sort_by_key(|a| a.to_lowercase());

    if let Ok(mut cache) = state.cached_google_fonts.lock() {
        *cache = Some(result.clone());
    }
    result
}

#[tauri::command]
pub fn get_text_scale_factor() -> f64 {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("reg.exe");
        cmd.args([
            "query",
            r"HKCU\Software\Microsoft\Accessibility",
            "/v",
            "TextScaleFactor",
        ])
        .creation_flags(CREATE_NO_WINDOW);
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                for token in stdout.split_whitespace() {
                    if let Some(hex) = token.strip_prefix("0x").or_else(|| token.strip_prefix("0X"))
                    {
                        if let Ok(percent) = u32::from_str_radix(hex, 16) {
                            if percent > 100 && percent <= 225 {
                                return (percent as f64) / 100.0;
                            }
                        }
                    }
                }
            }
        }
    }
    1.0
}
