mod ai;
pub mod book;
pub mod dictation;
mod download;
mod library;
pub mod shelf;
pub mod ocr;

use std::path::PathBuf;

use tauri::Manager;

/// Reads a PDF or EPUB the person picked or dropped. Refuses anything else, so the web side
/// cannot use this command to read other files.
#[tauri::command]
async fn read_document(path: String) -> Result<tauri::ipc::Response, String> {
    let path = PathBuf::from(path);
    let ext = path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).unwrap_or_default();
    if ext != "pdf" && ext != "epub" {
        return Err("Only PDF and EPUB files can be opened.".into());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || std::fs::read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("Could not read the file: {e}"))?;
    let is_pdf = bytes.starts_with(b"%PDF-") || bytes.windows(5).take(1024).any(|w| w == b"%PDF-");
    // An EPUB is a ZIP whose first file is `mimetype`, saying so.
    let is_epub = bytes.starts_with(b"PK\x03\x04") && bytes.windows(20).take(200).any(|w| w == b"application/epub+zip");
    match ext.as_str() {
        "pdf" if !is_pdf => Err("This file is not a PDF.".into()),
        "epub" if !is_epub => Err("This file is not an EPUB.".into()),
        _ => Ok(tauri::ipc::Response::new(bytes)),
    }
}

/// Unpacks raw deflate data: an EPUB's files, for webviews too old for
/// `DecompressionStream("deflate-raw")` (Safari before 16.4).
#[tauri::command]
async fn inflate(request: tauri::ipc::Request<'_>) -> Result<tauri::ipc::Response, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("Expected the compressed bytes.".into());
    };
    inflate_raw(data).map(tauri::ipc::Response::new)
}

/// At most 512 MiB out, so a damaged or hostile file can't fill the memory.
fn inflate_raw(data: &[u8]) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut out = Vec::new();
    flate2::read::DeflateDecoder::new(data)
        .take(512 << 20)
        .read_to_end(&mut out)
        .map_err(|e| format!("Part of this EPUB is damaged: {e}"))?;
    Ok(out)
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
            let data = app.path().app_data_dir()?;
            app.manage(ai::AiState::new(config, library::texts_dir(&data), app.path().app_cache_dir()?));
            app.manage(library::Library::new(app.path().app_data_dir()?));
            app.manage(dictation::Dictation::new(app.path().app_data_dir()?));
            app.manage(ocr::Ocr::new(app.path().app_data_dir()?));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_document,
            inflate,
            ai::ai_overview,
            ai::ai_end_chat,
            ai::ai_set_default,
            ai::ai_set_model,
            ai::ai_set_effort,
            ai::ai_choices,
            ai::ai_set_web,
            ai::ai_set_library,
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
            library::fetch_cited,
            library::paper_link,
            library::text_store,
            library::text_list,
            library::text_forget,
            library::library_search,
            dictation::dictation_status,
            dictation::dictation_install,
            dictation::dictation_cancel_install,
            dictation::dictation_remove,
            dictation::dictation_start,
            dictation::dictation_stop,
            dictation::dictation_cancel,
            ocr::ocr_status,
            ocr::ocr_install,
            ocr::ocr_cancel_install,
            ocr::ocr_remove,
            ocr::ocr_page,
            ocr::ocr_saved,
            ocr::ocr_forget,
            ocr::ocr_stop,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Sidelight");
}

#[cfg(test)]
mod tests {
    #[test]
    fn inflates_raw_deflate() {
        use std::io::Write;
        let text = "An EPUB chapter. ".repeat(500);
        let mut enc = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(text.as_bytes()).unwrap();
        let packed = enc.finish().unwrap();
        assert!(packed.len() < text.len() / 10);
        assert_eq!(super::inflate_raw(&packed).unwrap(), text.as_bytes());
        assert!(super::inflate_raw(b"not deflate at all").is_err());
    }
}
