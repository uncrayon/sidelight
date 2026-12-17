//! Asking a model about the open paper.

mod api;
mod cli;
mod events;
mod prompt;
mod providers;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::State;
use tauri::ipc::Channel;

use events::{ChatEvent, ErrorKind, error};
use prompt::{Message, Paper};
use providers::{CustomProvider, Kind, Provider, Settings};

pub struct AiState {
    path: PathBuf,
    settings: Mutex<Settings>,
    running: Mutex<HashMap<String, tokio::task::AbortHandle>>,
}

impl AiState {
    pub fn new(config_dir: PathBuf) -> AiState {
        let path = config_dir.join("ai.json");
        let settings = Settings::load(&path);
        AiState { path, settings: Mutex::new(settings), running: Mutex::new(HashMap::new()) }
    }

    fn update<T>(&self, f: impl FnOnce(&mut Settings) -> T) -> Result<T, String> {
        let mut s = self.settings.lock().unwrap();
        let out = f(&mut s);
        s.save(&self.path)?;
        Ok(out)
    }

    fn snapshot(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    #[serde(flatten)]
    provider: Provider,
    /// ready, signedOut, missing (app not installed) or noKey.
    state: &'static str,
    version: Option<String>,
    model: Option<String>,
    key_hint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    providers: Vec<ProviderView>,
    default_provider: Option<String>,
    web: bool,
}

/// Every provider with whether it's ready to answer. Checks the command-line tools, which
/// takes a moment.
#[tauri::command]
pub async fn ai_overview(state: State<'_, AiState>) -> Result<Overview, String> {
    let s = state.snapshot();
    let (claude, codex) = tokio::join!(cli::claude_status(), cli::codex_status());
    let providers = s
        .providers()
        .into_iter()
        .map(|p| {
            let key_hint = s.key_hints.get(&p.id).cloned();
            let (state, version) = match p.kind {
                Kind::Claude | Kind::Codex => {
                    let st = if p.kind == Kind::Claude { &claude } else { &codex };
                    let state = if !st.installed {
                        "missing"
                    } else if !st.signed_in {
                        "signedOut"
                    } else {
                        "ready"
                    };
                    (state, st.version.clone())
                }
                Kind::Api if p.needs_key && key_hint.is_none() => ("noKey", None),
                Kind::Api => ("ready", None),
            };
            ProviderView { model: s.models.get(&p.id).cloned(), key_hint, state, version, provider: p }
        })
        .collect();
    Ok(Overview { providers, default_provider: s.default_provider.clone(), web: s.web })
}

#[tauri::command]
pub fn ai_set_default(state: State<'_, AiState>, provider: Option<String>) -> Result<(), String> {
    state.update(|s| s.default_provider = provider)
}

#[tauri::command]
pub fn ai_set_model(state: State<'_, AiState>, provider: String, model: Option<String>) -> Result<(), String> {
    state.update(|s| match model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty()) {
        Some(m) => {
            s.models.insert(provider, m);
        }
        None => {
            s.models.remove(&provider);
        }
    })
}

#[tauri::command]
pub fn ai_set_web(state: State<'_, AiState>, web: bool) -> Result<(), String> {
    state.update(|s| s.web = web)
}

/// Saves a key in the system keychain and returns the hint shown in its place.
#[tauri::command]
pub async fn ai_set_key(state: State<'_, AiState>, provider: String, key: String) -> Result<String, String> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("Paste a key first.".into());
    }
    if state.snapshot().provider(&provider).is_none() {
        return Err("Unknown provider.".into());
    }
    let hint = providers::key_hint(&key);
    let id = provider.clone();
    blocking(move || providers::set_key(&id, &key)).await??;
    state.update(|s| s.key_hints.insert(provider, hint.clone()))?;
    Ok(hint)
}

#[tauri::command]
pub async fn ai_remove_key(state: State<'_, AiState>, provider: String) -> Result<(), String> {
    let id = provider.clone();
    blocking(move || providers::remove_key(&id)).await??;
    state.update(|s| {
        s.key_hints.remove(&provider);
    })
}

/// Adds an OpenAI-compatible endpoint, such as a local model server.
#[tauri::command]
pub async fn ai_add_custom(state: State<'_, AiState>, name: String, base_url: String, key: Option<String>) -> Result<String, String> {
    let name = name.trim().to_string();
    let base_url = base_url.trim().trim_end_matches('/').to_string();
    if name.is_empty() {
        return Err("Give the provider a name.".into());
    }
    if !(base_url.starts_with("https://") || base_url.starts_with("http://")) {
        return Err("The address must start with https:// or http://.".into());
    }
    let key = key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    let id = providers::custom_id(&name, &state.snapshot().providers());
    if let Some(k) = key.clone() {
        let id = id.clone();
        blocking(move || providers::set_key(&id, &k)).await??;
    }
    state.update(|s| {
        if let Some(k) = &key {
            s.key_hints.insert(id.clone(), providers::key_hint(k));
        }
        s.custom.push(CustomProvider { id: id.clone(), name, base_url, needs_key: key.is_some() });
    })?;
    Ok(id)
}

#[tauri::command]
pub async fn ai_remove_custom(state: State<'_, AiState>, provider: String) -> Result<(), String> {
    let id = provider.clone();
    blocking(move || providers::remove_key(&id)).await??;
    state.update(|s| {
        s.custom.retain(|c| c.id != provider);
        s.key_hints.remove(&provider);
        s.models.remove(&provider);
        if s.default_provider.as_deref() == Some(provider.as_str()) {
            s.default_provider = None;
        }
    })
}

/// Models to choose from. Claude takes aliases; Codex takes any model name, so none are listed.
#[tauri::command]
pub async fn ai_models(state: State<'_, AiState>, provider: String) -> Result<Vec<String>, String> {
    let p = state.snapshot().provider(&provider).ok_or("Unknown provider.")?;
    match p.kind {
        Kind::Claude => Ok(["opus", "sonnet", "haiku", "fable"].map(String::from).to_vec()),
        Kind::Codex => Ok(vec![]),
        Kind::Api => {
            let id = p.id.clone();
            let key = blocking(move || providers::get_key(&id)).await?;
            api::models(p.base_url.as_deref().unwrap_or_default(), key.as_deref()).await
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskRequest {
    id: String,
    provider: String,
    web: bool,
    paper: Paper,
    messages: Vec<Message>,
    /// What the answer is for: a chat reply, or flashcards as JSON.
    #[serde(default)]
    mode: Mode,
}

#[derive(Deserialize, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    #[default]
    Chat,
    Cards,
}

/// Sends events to the chat panel, and makes sure it gets exactly one Done or Error.
struct Emitter {
    channel: Channel<ChatEvent>,
    ended: bool,
}

impl Emitter {
    fn send(&mut self, event: ChatEvent) {
        if self.ended {
            return;
        }
        self.ended = matches!(event, ChatEvent::Done | ChatEvent::Error { .. });
        let _ = self.channel.send(event);
    }
}

async fn answer(p: Provider, model: Option<String>, req: AskRequest, emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<(), ChatEvent> {
    match p.kind {
        Kind::Claude | Kind::Codex => {
            let web = req.web && req.mode == Mode::Chat;
            let system = if req.mode == Mode::Cards { prompt::cards_system() } else { prompt::system(web) };
            let prompt = prompt::transcript(&req.paper, &req.messages);
            let ask = cli::Ask { system: &system, prompt: &prompt, model: model.as_deref(), web };
            if p.kind == Kind::Claude { cli::ask_claude(ask, emit).await } else { cli::ask_codex(ask, emit).await }
        }
        Kind::Api => {
            let id = p.id.clone();
            let key = blocking(move || providers::get_key(&id)).await.map_err(|e| error(e, ErrorKind::Other))?;
            if p.needs_key && key.is_none() {
                return Err(error(format!("Add an API key for {} in Settings.", p.name), ErrorKind::Key));
            }
            let model = model.ok_or_else(|| error(format!("Choose a model for {} in Settings.", p.name), ErrorKind::Other))?;
            // These APIs have no web search here yet, so the model is told not to claim any.
            let system = if req.mode == Mode::Cards { prompt::cards_system() } else { prompt::system(false) };
            let messages = prompt::api_messages(&system, &req.paper, &req.messages);
            api::ask(p.base_url.as_deref().unwrap_or_default(), key.as_deref(), &model, messages, emit).await
        }
    }
}

/// Asks the chosen provider and streams its answer through `on_event`. Resolves when the
/// answer is complete, has failed, or was stopped with `ai_cancel`.
#[tauri::command]
pub async fn ai_ask(state: State<'_, AiState>, request: AskRequest, on_event: Channel<ChatEvent>) -> Result<(), String> {
    let s = state.snapshot();
    let provider = s.provider(&request.provider).ok_or("Unknown provider.")?;
    let model = s.models.get(&provider.id).cloned();
    let id = request.id.clone();
    let task = tokio::spawn(async move {
        let mut emitter = Emitter { channel: on_event, ended: false };
        let result = answer(provider, model, request, &mut |e| emitter.send(e)).await;
        match result {
            Err(e) => emitter.send(e),
            Ok(()) => emitter.send(ChatEvent::Done),
        }
    });
    state.running.lock().unwrap().insert(id.clone(), task.abort_handle());
    let _ = task.await; // an error here means it was stopped
    state.running.lock().unwrap().remove(&id);
    Ok(())
}

/// Stops a running answer. Dropping the task kills the model's process.
#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, id: String) {
    if let Some(handle) = state.running.lock().unwrap().remove(&id) {
        handle.abort();
    }
}
