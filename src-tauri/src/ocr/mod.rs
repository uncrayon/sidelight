//! Text recognition for scanned pages, on this computer.
//!
//! The web side draws a scanned page and sends its picture; PaddleOCR's PP-OCRv5 models
//! (Apache 2.0), downloaded once on the reader's say-so, find its lines and read them in a
//! worker process (see [`worker`]). What was read is kept per paper, so each page is read once.

mod engine;
mod worker;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeBody, Request};

use crate::download::{Pack, Remote};

pub use worker::serve_if_asked;

/// The worker is stopped after this long unused, to give its memory back.
const IDLE: Duration = Duration::from_secs(2 * 60);

/// Saved pages read by another version of the recognizer are read again.
const VERSION: u32 = 1;

static PACK: Pack = Pack {
    what: "the text recognizer",
    files: &[
        Remote {
            file: "PP-OCRv5_mobile_det.onnx",
            url: "https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/e6f4fa85f00e168c862bc462aebca69eef9b3d3d/inference.onnx",
            size: 4_826_518,
            sha256: "a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d",
        },
        Remote {
            file: "latin_PP-OCRv5_mobile_rec.onnx",
            url: "https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx/resolve/89d3a50e2c27e2e7cceeab0e944c25c807d5db4f/inference.onnx",
            size: 8_042_023,
            sha256: "7888113072263cb471b93f66dd5e2ad70548dc526fa1ace760d0d973dd121498",
        },
    ],
};

/// The Latin recognizer's characters, from its inference.yml: English, the languages of
/// Western and Central Europe, and common symbols.
const LATIN_CHARS: &str = include_str!("latin_chars.txt");

fn load(dir: &Path, cores: usize) -> Result<engine::Engine, String> {
    let read = |f: &Remote| std::fs::read(dir.join(f.file)).map_err(|e| format!("The text recognizer couldn't be loaded: {e}"));
    let chars = LATIN_CHARS.lines().map(String::from).collect();
    engine::Engine::load(&read(&PACK.files[0])?, &read(&PACK.files[1])?, chars, cores)
        .map_err(|e| format!("The text recognizer couldn't be loaded: {e}"))
}

/// Cores to read with: enough to be quick, leaving two for the app and everything else.
fn cores() -> usize {
    let n = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    n.saturating_sub(2).clamp(1, 6)
}

pub struct Ocr {
    models: PathBuf,
    saved: PathBuf,
    worker: Arc<worker::Worker>,
    /// Set while the models download; setting the flag cancels it.
    download: Mutex<Option<Arc<AtomicBool>>>,
    downloaded: Arc<AtomicU64>,
    /// Bumped on each page, so an idle stop only happens if nothing came after it.
    uses: Arc<AtomicU64>,
    /// One save at a time.
    saving: Mutex<()>,
}

impl Ocr {
    pub fn new(data: PathBuf) -> Self {
        Ocr {
            models: data.join("ocr-models"),
            saved: data.join("ocr"),
            worker: Arc::new(worker::Worker::default()),
            download: Mutex::new(None),
            downloaded: Arc::new(AtomicU64::new(0)),
            uses: Arc::new(AtomicU64::new(0)),
            saving: Mutex::new(()),
        }
    }

    fn saved_path(&self, paper: &str) -> Result<PathBuf, String> {
        let ok = !paper.is_empty() && paper.len() <= 80 && paper.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok {
            return Err("Bad paper id.".into());
        }
        Ok(self.saved.join(format!("{paper}.jsonl")))
    }

    fn stop_when_idle(&self) {
        let use_ = self.uses.fetch_add(1, Ordering::SeqCst) + 1;
        let (uses, worker) = (self.uses.clone(), self.worker.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(IDLE).await;
            if uses.load(Ordering::SeqCst) == use_ && !worker.busy() {
                worker.stop();
            }
        });
    }
}

/// One line of a page as saved and as the web side gets it: its text, how sure the recognizer
/// was, its box, then its words' boxes one after another (x, y, w, h each). Boxes are in
/// fractions of the page. The words are the text split at its spaces.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SavedLine {
    t: String,
    c: f32,
    b: [f32; 4],
    w: Vec<f32>,
}

#[derive(Serialize, Deserialize)]
struct SavedPage {
    /// The page, counting from 0.
    p: u32,
    v: u32,
    lines: Vec<SavedLine>,
}

fn round(v: f32) -> f32 {
    (v * 10_000.0).round() / 10_000.0
}

fn saved_line(line: engine::Line) -> SavedLine {
    let frac = |f: engine::Frac| [round(f.x), round(f.y), round(f.w), round(f.h)];
    SavedLine {
        t: line.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "),
        c: (line.conf * 100.0).round() / 100.0,
        b: frac(line.frac),
        w: line.words.iter().flat_map(|w| frac(w.frac)).collect(),
    }
}

/// The pages saved for a paper, the last reading of each.
fn read_saved(path: &Path) -> Vec<SavedPage> {
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    let mut pages: std::collections::BTreeMap<u32, SavedPage> = Default::default();
    // A line cut short by a crash doesn't parse and is skipped.
    for page in text.lines().filter_map(|l| serde_json::from_str::<SavedPage>(l).ok()) {
        if page.v == VERSION {
            pages.insert(page.p, page);
        }
    }
    pages.into_values().collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    installed: bool,
    /// Bytes so far, while the models download.
    downloading: Option<u64>,
    /// Bytes of an interrupted download that can be carried on.
    partial: u64,
    size: u64,
}

#[tauri::command]
pub fn ocr_status(state: tauri::State<'_, Ocr>) -> Status {
    let downloading = state.download.lock().unwrap().is_some();
    let installed = PACK.installed(&state.models);
    Status {
        installed,
        downloading: downloading.then(|| state.downloaded.load(Ordering::SeqCst)),
        partial: if installed { 0 } else { PACK.partial(&state.models) },
        size: PACK.size(),
    }
}

/// Downloads the models, sending the bytes so far now and then. Resolves when they are ready;
/// fails with "cancelled" if [`ocr_cancel_install`] stopped it.
#[tauri::command]
pub async fn ocr_install(state: tauri::State<'_, Ocr>, on_progress: Channel<u64>) -> Result<(), String> {
    let cancel = {
        let mut download = state.download.lock().unwrap();
        if download.is_some() {
            return Err("The text recognizer is already downloading.".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *download = Some(cancel.clone());
        cancel
    };
    state.downloaded.store(PACK.partial(&state.models), Ordering::SeqCst);
    let downloaded = state.downloaded.clone();
    let result = PACK
        .download(&state.models, &cancel, |n| {
            downloaded.store(n, Ordering::SeqCst);
            let _ = on_progress.send(n);
        })
        .await;
    *state.download.lock().unwrap() = None;
    result
}

#[tauri::command]
pub fn ocr_cancel_install(state: tauri::State<'_, Ocr>) {
    if let Some(cancel) = state.download.lock().unwrap().as_ref() {
        cancel.store(true, Ordering::SeqCst);
    }
}

/// Removes the models. What was already read stays.
#[tauri::command]
pub fn ocr_remove(state: tauri::State<'_, Ocr>) -> Result<(), String> {
    ocr_cancel_install(state.clone());
    state.worker.stop();
    PACK.remove(&state.models)
}

/// Reads one page. The body is its picture, one byte of grey a pixel; the headers say which
/// paper and page it is and its size. The lines found are saved before they are returned.
#[tauri::command]
pub async fn ocr_page(state: tauri::State<'_, Ocr>, request: Request<'_>) -> Result<Vec<SavedLine>, String> {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let number = |name: &str| header(name).and_then(|v| v.parse::<u32>().ok()).ok_or_else(|| format!("Missing {name}."));
    let paper = header("x-paper").ok_or("Missing x-paper.")?;
    let (page, width, height) = (number("x-page")?, number("x-width")?, number("x-height")?);
    let InvokeBody::Raw(gray) = request.body() else {
        return Err("Expected the page's picture.".into());
    };
    let path = state.saved_path(&paper)?;
    if !PACK.installed(&state.models) {
        return Err("The text recognizer isn't downloaded yet.".into());
    }
    state.uses.fetch_add(1, Ordering::SeqCst);
    let (worker, models, gray) = (state.worker.clone(), state.models.clone(), gray.clone());
    let lines = tauri::async_runtime::spawn_blocking(move || worker.read(&models, cores(), width, height, &gray))
        .await
        .map_err(|e| e.to_string())?;
    state.stop_when_idle();
    let lines: Vec<SavedLine> = lines?.into_iter().map(saved_line).collect();
    let mut row = serde_json::to_vec(&SavedPage { p: page, v: VERSION, lines: lines.clone() }).map_err(|e| e.to_string())?;
    row.push(b'\n');
    {
        let _one_at_a_time = state.saving.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::create_dir_all(&state.saved)
            .and_then(|_| std::fs::OpenOptions::new().create(true).append(true).open(&path))
            .and_then(|mut f| f.write_all(&row))
            .map_err(|e| format!("The text read couldn't be saved: {e}"))?;
    }
    Ok(lines)
}

#[derive(Serialize)]
pub struct SavedPageOut {
    page: u32,
    lines: Vec<SavedLine>,
}

/// Every page of a paper read so far.
#[tauri::command]
pub async fn ocr_saved(state: tauri::State<'_, Ocr>, paper: String) -> Result<Vec<SavedPageOut>, String> {
    let path = state.saved_path(&paper)?;
    let pages = tauri::async_runtime::spawn_blocking(move || read_saved(&path)).await.map_err(|e| e.to_string())?;
    Ok(pages.into_iter().map(|p| SavedPageOut { page: p.p, lines: p.lines }).collect())
}

/// Forgets what was read in a paper, for one taken out of the library.
#[tauri::command]
pub fn ocr_forget(state: tauri::State<'_, Ocr>, paper: String) -> Result<(), String> {
    let path = state.saved_path(&paper)?;
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Stops reading: the page under way is dropped.
#[tauri::command]
pub fn ocr_stop(state: tauri::State<'_, Ocr>) {
    state.worker.stop();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_its_characters() {
        let chars: Vec<&str> = LATIN_CHARS.lines().collect();
        assert_eq!(chars.len(), 836);
        assert!(chars.iter().all(|c| c.chars().count() == 1 && !c.trim().is_empty()));
        assert!(chars.contains(&"ñ") && chars.contains(&"'"));
    }

    #[test]
    fn keeps_the_last_reading_of_each_page() {
        let dir = std::env::temp_dir().join(format!("sidelight-ocr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("p.jsonl");
        let line = |t: &str| SavedLine { t: t.into(), c: 0.9, b: [0.1, 0.1, 0.5, 0.02], w: vec![0.1, 0.1, 0.5, 0.02] };
        let page = |p, v, t: &str| serde_json::to_string(&SavedPage { p, v, lines: vec![line(t)] }).unwrap();
        let text = format!("{}\n{}\n{}\n{}\n{{\"p\":4,\"v\":1,\"li", page(2, 1, "old"), page(0, 1, "first"), page(2, 1, "new"), page(3, 99, "future"));
        std::fs::write(&path, text).unwrap();
        let pages = read_saved(&path);
        assert_eq!(pages.iter().map(|p| p.p).collect::<Vec<_>>(), vec![0, 2]);
        assert_eq!(pages[1].lines[0].t, "new");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rounds_saved_lines() {
        let f = |x| engine::Frac { x, y: 0.2, w: 0.3, h: 0.04 };
        let line = engine::Line {
            text: "Hola  mundo".into(),
            conf: 0.987_654,
            frac: f(0.123_456_7),
            words: vec![engine::Word { text: "Hola".into(), frac: f(0.1) }, engine::Word { text: "mundo".into(), frac: f(0.5) }],
        };
        let saved = saved_line(line);
        assert_eq!(saved.t, "Hola mundo");
        assert_eq!(saved.c, 0.99);
        assert_eq!(saved.b[0], 0.1235);
        assert_eq!(saved.w.len(), 8);
    }

    /// Reads the test pages in `$SIDELIGHT_OCR_PAGES` (grey PGM files, comma-separated) with
    /// the models in `$SIDELIGHT_OCR_MODELS`, printing the text and the time each took.
    #[test]
    #[ignore]
    fn reads_pages() {
        let dir = PathBuf::from(std::env::var("SIDELIGHT_OCR_MODELS").expect("set SIDELIGHT_OCR_MODELS"));
        let engine = load(&dir, cores()).unwrap();
        for path in std::env::var("SIDELIGHT_OCR_PAGES").expect("set SIDELIGHT_OCR_PAGES").split(',') {
            let bytes = std::fs::read(path).unwrap();
            let (width, height, data) = pgm(&bytes);
            let t = std::time::Instant::now();
            let lines = engine.read(&engine::Gray { width, height, data }).unwrap();
            println!("{path}: {} lines in {:?}", lines.len(), t.elapsed());
            for l in lines {
                println!("{:.2} {}", l.conf, l.text);
            }
        }
    }

    /// A binary PGM's size and pixels.
    fn pgm(b: &[u8]) -> (usize, usize, &[u8]) {
        let mut fields = Vec::new();
        let mut i = 0;
        while fields.len() < 4 {
            while b[i].is_ascii_whitespace() {
                i += 1;
            }
            let start = i;
            while !b[i].is_ascii_whitespace() {
                i += 1;
            }
            fields.push(std::str::from_utf8(&b[start..i]).unwrap().parse::<usize>().unwrap_or(0));
        }
        let (w, h) = (fields[1], fields[2]);
        (w, h, &b[i + 1..i + 1 + w * h])
    }
}
