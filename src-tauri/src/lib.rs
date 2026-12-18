mod ai;
mod library;

use std::path::PathBuf;

use tauri::Manager;

/// Reads a PDF the person picked or dropped. Refuses anything that is not a PDF file,
/// so the web side cannot use this command to read other files.
#[tauri::command]
async fn read_pdf(path: String) -> Result<tauri::ipc::Response, String> {
    let path = PathBuf::from(path);
    let is_pdf_name = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !is_pdf_name {
        return Err("Only PDF files can be opened.".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || std::fs::read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Could not read the file: {e}"))?;
    if !bytes.starts_with(b"%PDF-") && !bytes.windows(5).take(1024).any(|w| w == b"%PDF-") {
        return Err("This file is not a PDF.".into());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config = app.path().app_config_dir()?;
            app.manage(ai::AiState::new(config));
            app.manage(library::Library::new(app.path().app_data_dir()?));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_pdf,
            ai::ai_overview,
            ai::ai_end_chat,
            ai::ai_set_default,
            ai::ai_set_model,
            ai::ai_set_effort,
            ai::ai_choices,
            ai::ai_set_web,
            ai::ai_set_key,
            ai::ai_remove_key,
            ai::ai_add_custom,
            ai::ai_remove_custom,
            ai::ai_models,
            ai::ai_ask,
            ai::ai_cancel,
            library::doc_read,
            library::doc_write,
            library::doc_delete,
            library::paper_file_delete,
            library::export_file,
            library::fetch_paper,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sidelight");
}
