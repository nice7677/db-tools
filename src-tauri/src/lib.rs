pub mod commands;
pub mod conn;
pub mod datasource;
pub mod error;
pub mod exec;
pub mod export;
pub mod meta;
pub mod secrets;
pub mod sql_guard;
pub mod state;
pub mod value;

use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;

/// Every command of the contract (`src/api/db.ts`). Shared by the app and by the tests that
/// call the commands through Tauri's IPC layer.
pub fn handler<R: tauri::Runtime>() -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        commands::ds_list,
        commands::ds_save,
        commands::ds_delete,
        commands::ds_test,
        commands::db_connect,
        commands::db_disconnect,
        commands::db_schemas,
        commands::db_tables,
        commands::db_table_details,
        commands::db_schema_columns,
        commands::db_ddl,
        commands::db_execute,
        commands::db_cancel,
        commands::db_close_session,
        commands::db_export_csv,
        commands::save_text_file,
    ]
}

/// The standard macOS menu bar minus File ▸ Close Window, so ⌘W reaches the web view.
#[cfg(target_os = "macos")]
fn mac_menu<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, PredefinedMenuItem as Item, Submenu};
    let app_menu = Submenu::with_items(
        app,
        "db-tools",
        true,
        &[
            &Item::about(app, None, None)?,
            &Item::separator(app)?,
            &Item::services(app, None)?,
            &Item::separator(app)?,
            &Item::hide(app, None)?,
            &Item::hide_others(app, None)?,
            &Item::show_all(app, None)?,
            &Item::separator(app)?,
            &Item::quit(app, None)?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &Item::undo(app, None)?,
            &Item::redo(app, None)?,
            &Item::separator(app)?,
            &Item::cut(app, None)?,
            &Item::copy(app, None)?,
            &Item::paste(app, None)?,
            &Item::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[&Item::minimize(app, None)?, &Item::maximize(app, None)?, &Item::fullscreen(app, None)?],
    )?;
    Menu::with_items(app, &[&app_menu, &edit, &window])
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // macOS: the default menu binds ⌘W to "Close Window"; in this app ⌘W closes the editor tab.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(mac_menu);
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // data sources live in the app config directory; passwords in the OS keychain
            let file = app.path().app_config_dir()?.join("datasources.json");
            app.manage(state::AppState::new(file, Arc::new(secrets::KeychainStore)));
            Ok(())
        })
        .invoke_handler(handler())
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            // Stop statements that are still running on the servers and say goodbye — briefly;
            // quitting must not hang on an unreachable server.
            let state = handle.state::<state::AppState>();
            tauri::async_runtime::block_on(async {
                let _ = tokio::time::timeout(Duration::from_secs(2), state.shutdown()).await;
            });
        }
    });
}
