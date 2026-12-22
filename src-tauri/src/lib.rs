mod file_ops;
mod text_codec;
mod types;
mod vault;

use std::path::PathBuf;

use tauri::{Emitter, Manager, RunEvent, WindowEvent};

use crate::file_ops::AppFileState;
use crate::vault::VaultManager;

fn collect_cli_file_args() -> Vec<PathBuf> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut out = Vec::new();
    for raw in std::env::args_os().skip(1) {
        let s = raw.to_string_lossy();
        if s.starts_with('-') {
            continue;
        }
        let pb = PathBuf::from(&raw);
        let resolved = if pb.is_absolute() { pb } else { cwd.join(pb) };
        if resolved.is_file() {
            out.push(resolved);
        }
    }
    out
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_paths = collect_cli_file_args();
    let app_file_state = AppFileState::new(initial_paths);
    let vault_manager = VaultManager::new();

    let app = tauri::Builder::default()
        // Must be registered first: forwards files opened by a second instance
        // into this one instead of spawning another WebView2 process.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            let Some(fs_state) = app.try_state::<AppFileState>() else {
                return;
            };
            let ready = fs_state.renderer_ready.lock().map(|g| *g).unwrap_or(false);
            let cwd = PathBuf::from(cwd);
            for raw in argv.into_iter().skip(1) {
                if raw.starts_with('-') {
                    continue;
                }
                let pb = PathBuf::from(&raw);
                let resolved = if pb.is_absolute() { pb } else { cwd.join(pb) };
                if !resolved.is_file() {
                    continue;
                }
                if ready {
                    if let Ok(loaded) = crate::file_ops::load_file_from_disk(&resolved) {
                        let _ = app.emit("open-file-from-shell", loaded);
                    }
                } else if let Ok(mut pending) = fs_state.pending_initial_paths.lock() {
                    pending.push(resolved);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_file_state)
        .manage(vault_manager)
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                file_ops::apply_saved_window_theme(app.handle(), &window);
                // Undecorated windows need resizing enabled explicitly on Windows;
                // Tauri normally does this itself only for single-webview windows.
                #[cfg(windows)]
                let _ = window.set_resizable(true);
                let _ = window.show();
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(true) => {
                let _ = window.emit("window-focused", ());
            }
            WindowEvent::Resized(_) => {
                if window.is_minimized().unwrap_or(false) {
                    let app = window.app_handle();
                    if let Some(vm) = app.try_state::<VaultManager>() {
                        vm.lock_with_reason(app, "minimized");
                    }
                }
            }
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => {
                let app = window.app_handle();
                if let Some(vm) = app.try_state::<VaultManager>() {
                    vm.lock_with_reason(app, "system");
                }
                if let Some(fs_state) = app.try_state::<AppFileState>() {
                    fs_state.shutdown_watcher();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            file_ops::get_platform,
            file_ops::get_initial_files,
            file_ops::read_file,
            file_ops::stat_files,
            file_ops::set_watched_paths,
            file_ops::write_file,
            file_ops::load_session,
            file_ops::save_session_meta,
            file_ops::save_draft,
            file_ops::read_draft,
            file_ops::reveal_in_explorer,
            file_ops::get_file_details,
            file_ops::set_theme_source,
            file_ops::set_title,
            file_ops::set_zoom,
            file_ops::get_installed_google_fonts,
            file_ops::get_text_scale_factor,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_list,
            vault::vault_add,
            vault::vault_update,
            vault::vault_remove,
            vault::vault_change_master,
            vault::vault_copy_secret,
            vault::vault_touch,
        ])
        .build(tauri::generate_context!())
        .expect("error while building MyNotepad Tauri application");

    app.run(|app_handle, event| {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let RunEvent::Opened { ref urls } = event {
            let Some(fs_state) = app_handle.try_state::<AppFileState>() else {
                return;
            };
            let ready = fs_state.renderer_ready.lock().map(|g| *g).unwrap_or(false);
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    if path.is_file() {
                        if ready {
                            if let Ok(loaded) = crate::file_ops::load_file_from_disk(&path) {
                                let _ = app_handle.emit("open-file-from-shell", loaded);
                            }
                        } else if let Ok(mut pending) = fs_state.pending_initial_paths.lock() {
                            pending.push(path);
                        }
                    }
                }
            }
        }
        if let RunEvent::Exit = event {
            if let Some(vm) = app_handle.try_state::<VaultManager>() {
                vm.lock_with_reason(app_handle, "system");
            }
            if let Some(fs_state) = app_handle.try_state::<AppFileState>() {
                fs_state.shutdown_watcher();
            }
        }
    });
}
