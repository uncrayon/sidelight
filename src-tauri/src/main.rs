// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started by Claude or Codex as the tool server that searches one book.
    if let Some(code) = sidelight_lib::book::serve_if_asked() {
        std::process::exit(code);
    }
    // The same for the rest of the library.
    if let Some(code) = sidelight_lib::shelf::serve_if_asked() {
        std::process::exit(code);
    }
    // Started by Sidelight itself to turn speech into text, apart from the app.
    if let Some(code) = sidelight_lib::dictation::serve_if_asked() {
        std::process::exit(code);
    }
    // Started by Sidelight itself to read the text on scanned pages, at a low priority.
    if let Some(code) = sidelight_lib::ocr::serve_if_asked() {
        std::process::exit(code);
    }
    sidelight_lib::run()
}
