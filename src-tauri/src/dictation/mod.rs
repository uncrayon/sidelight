//! Dictation: speech to text on this computer, for the chat box.
//!
//! The microphone is read in the app; the speech model runs in a worker process of its own
//! (see [`engine`]), downloaded once on the reader's say-so (see [`model`]).

pub mod engine;
pub mod model;
pub mod record;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::ipc::Channel;

pub use engine::serve_if_asked;

/// The worker is stopped after this long unused, to give its memory back.
const IDLE: Duration = Duration::from_secs(3 * 60);

pub struct Dictation {
    dir: PathBuf,
    recording: Mutex<Option<record::Recording>>,
    engine: Arc<engine::Engine>,
    /// Set while the model downloads; setting the flag cancels it.
    download: Mutex<Option<Arc<AtomicBool>>>,
    downloaded: Arc<AtomicU64>,
    /// Bumped on each use, so an idle stop only happens if nothing came after it.
    uses: Arc<AtomicU64>,
}

impl Dictation {
    pub fn new(data: PathBuf) -> Self {
        Dictation {
            dir: data.join("speech"),
            recording: Mutex::new(None),
            engine: Arc::new(engine::Engine::default()),
            download: Mutex::new(None),
            downloaded: Arc::new(AtomicU64::new(0)),
            uses: Arc::new(AtomicU64::new(0)),
        }
    }

    fn model(&self) -> Result<PathBuf, String> {
        if let Some(problem) = engine::cpu_problem() {
            return Err(problem);
        }
        model::installed(&self.dir).ok_or_else(|| "The speech model isn't downloaded yet.".into())
    }

    fn stop_when_idle(&self) {
        let use_ = self.uses.fetch_add(1, Ordering::SeqCst) + 1;
        let (uses, engine) = (self.uses.clone(), self.engine.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(IDLE).await;
            if uses.load(Ordering::SeqCst) == use_ && !engine.busy() {
                engine.stop();
            }
        });
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    installed: bool,
    /// Bytes so far, while the model downloads.
    downloading: Option<u64>,
    /// Bytes of an interrupted download that can be carried on.
    partial: u64,
    size: u64,
    /// Why dictation can't work on this computer, if it can't.
    problem: Option<String>,
    listening: bool,
}

#[tauri::command]
pub fn dictation_status(state: tauri::State<'_, Dictation>) -> Status {
    let downloading = state.download.lock().unwrap().is_some();
    Status {
        installed: model::installed(&state.dir).is_some(),
        downloading: downloading.then(|| state.downloaded.load(Ordering::SeqCst)),
        partial: model::partial(&state.dir),
        size: model::SIZE,
        problem: engine::cpu_problem(),
        listening: state.recording.lock().unwrap().is_some(),
    }
}

/// Downloads the speech model, sending the bytes so far now and then. Resolves when it is
/// ready; fails with "cancelled" if [`dictation_cancel_install`] stopped it.
#[tauri::command]
pub async fn dictation_install(state: tauri::State<'_, Dictation>, on_progress: Channel<u64>) -> Result<(), String> {
    let cancel = {
        let mut download = state.download.lock().unwrap();
        if download.is_some() {
            return Err("The speech model is already downloading.".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *download = Some(cancel.clone());
        cancel
    };
    state.downloaded.store(model::partial(&state.dir), Ordering::SeqCst);
    let downloaded = state.downloaded.clone();
    let result = model::download(&state.dir, &cancel, |n| {
        downloaded.store(n, Ordering::SeqCst);
        let _ = on_progress.send(n);
    })
    .await;
    *state.download.lock().unwrap() = None;
    result.map(|_| ())
}

#[tauri::command]
pub fn dictation_cancel_install(state: tauri::State<'_, Dictation>) {
    if let Some(cancel) = state.download.lock().unwrap().as_ref() {
        cancel.store(true, Ordering::SeqCst);
    }
}

#[tauri::command]
pub fn dictation_remove(state: tauri::State<'_, Dictation>) -> Result<(), String> {
    dictation_cancel_install(state.clone());
    state.engine.stop();
    model::remove(&state.dir)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Heard {
    /// How loud it is, 0 to 1.
    Level { value: f32 },
    /// Listening stopped by itself: at the time limit (no error), or the microphone failed.
    Ended { error: Option<String> },
}

/// Starts listening. Loads the speech engine meanwhile, so it is ready when the reader stops.
#[tauri::command]
pub fn dictation_start(state: tauri::State<'_, Dictation>, on_heard: Channel<Heard>) -> Result<(), String> {
    let model = state.model()?;
    let mut recording = state.recording.lock().unwrap();
    if recording.is_some() {
        return Err("Sidelight is already listening.".into());
    }
    let ended = on_heard.clone();
    *recording = Some(record::start(
        move |value| {
            let _ = on_heard.send(Heard::Level { value });
        },
        move |error| {
            let _ = ended.send(Heard::Ended { error });
        },
    )?);
    state.uses.fetch_add(1, Ordering::SeqCst);
    let engine = state.engine.clone();
    std::thread::spawn(move || {
        // A failure here shows up again, with its reason, when the text is asked for.
        let _ = engine.warm(&model);
    });
    Ok(())
}

/// Stops listening and returns what was said, as text.
#[tauri::command]
pub async fn dictation_stop(state: tauri::State<'_, Dictation>) -> Result<String, String> {
    let recording = state.recording.lock().unwrap().take().ok_or("Sidelight wasn't listening.")?;
    let model = state.model()?;
    let pcm = tauri::async_runtime::spawn_blocking(move || recording.finish()).await.map_err(|e| e.to_string())?;
    if let Some(why) = record::nothing_heard(&pcm) {
        state.stop_when_idle();
        return Err(why.into());
    }
    let engine = state.engine.clone();
    let text = tauri::async_runtime::spawn_blocking(move || engine.transcribe(&model, &pcm))
        .await
        .map_err(|e| e.to_string())?;
    state.stop_when_idle();
    match text {
        Ok(t) if t.trim().is_empty() => Err("Nothing was understood. Try again, a little closer to the microphone.".into()),
        Ok(t) => Ok(t.trim().to_string()),
        Err(e) => Err(e),
    }
}

/// Stops listening, or turning speech into text, and keeps nothing.
#[tauri::command]
pub fn dictation_cancel(state: tauri::State<'_, Dictation>) {
    if let Some(recording) = state.recording.lock().unwrap().take() {
        std::thread::spawn(move || drop(recording.finish()));
    }
    if state.engine.busy() {
        state.engine.stop();
    }
    state.stop_when_idle();
}
