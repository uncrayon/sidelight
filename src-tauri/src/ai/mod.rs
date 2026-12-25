//! Asking a model about the open paper.

mod api;
mod cli;
mod events;
mod live;
mod prompt;
mod providers;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::State;
use tauri::ipc::Channel;

use crate::shelf;
use events::{ChatEvent, ErrorKind, error};
use prompt::{Message, Others, Paper, Reach};
use providers::{CustomProvider, Kind, Provider, Settings};

pub struct AiState {
    path: PathBuf,
    /// The documents' texts, for searching (see `book` and `shelf`).
    texts: PathBuf,
    /// The papers each open chat may look in, for its tool server.
    scopes: PathBuf,
    settings: Mutex<Settings>,
    running: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    /// Claude and Codex chats that keep their process open between questions.
    chats: Arc<live::Chats>,
    /// Whether models can see pictures, from the providers' lists this session.
    listed: Mutex<HashMap<String, bool>>,
}

impl AiState {
    pub fn new(config_dir: PathBuf, texts: PathBuf, cache_dir: PathBuf) -> AiState {
        let path = config_dir.join("ai.json");
        let settings = Settings::load(&path);
        let scopes = cache_dir.join("scopes");
        // Left by the last run, and by versions that kept books' texts here.
        for old in [scopes.clone(), cache_dir.join("books")] {
            let _ = std::fs::remove_dir_all(old);
        }
        AiState { path, texts, scopes, settings: Mutex::new(settings), running: Mutex::new(HashMap::new()), chats: Arc::default(), listed: Mutex::default() }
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
    effort: Option<String>,
    key_hint: Option<String>,
    /// Whether the chosen model can see pictures; null when that isn't known.
    pictures: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    providers: Vec<ProviderView>,
    default_provider: Option<String>,
    web: bool,
    library: bool,
}

/// Every provider with whether it's ready to answer. Checks the command-line tools, which
/// takes a moment.
#[tauri::command]
pub async fn ai_overview(state: State<'_, AiState>) -> Result<Overview, String> {
    let s = state.snapshot();
    let listed = state.listed.lock().unwrap().clone();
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
            let model = s.models.get(&p.id).cloned();
            let pictures = s.sees_pictures(&p, model.as_deref(), &listed);
            ProviderView { model, effort: s.efforts.get(&p.id).cloned(), key_hint, state, version, pictures, provider: p }
        })
        .collect();
    Ok(Overview { providers, default_provider: s.default_provider.clone(), web: s.web, library: s.library })
}

#[tauri::command]
pub fn ai_set_default(state: State<'_, AiState>, provider: Option<String>) -> Result<(), String> {
    state.update(|s| s.default_provider = provider)
}

#[tauri::command]
pub fn ai_set_model(state: State<'_, AiState>, provider: String, model: Option<String>) -> Result<(), String> {
    let listed = state.listed.lock().unwrap().clone();
    state.update(|s| match model.map(|m| m.trim().to_string()).filter(|m| !m.is_empty()) {
        Some(m) => {
            // What its list said about pictures is kept with the choice, for later sessions.
            let key = providers::picture_key(&provider, &m);
            if let Some(&sees) = listed.get(&key) {
                s.pictures.entry(key).or_insert(sees);
            }
            s.models.insert(provider, m);
        }
        None => {
            s.models.remove(&provider);
        }
    })
}

/// Sets how hard Claude or Codex thinks, or None for the model's default.
#[tauri::command]
pub fn ai_set_effort(state: State<'_, AiState>, provider: String, effort: Option<String>) -> Result<(), String> {
    let effort = effort.map(|e| e.trim().to_string()).filter(|e| !e.is_empty());
    if effort.as_ref().is_some_and(|e| e.len() > 16 || !e.chars().all(|c| c.is_ascii_lowercase())) {
        return Err("Unknown effort level.".into());
    }
    state.update(|s| match effort {
        Some(e) => {
            s.efforts.insert(provider, e);
        }
        None => {
            s.efforts.remove(&provider);
        }
    })
}

/// A model to choose in the chat, with the effort levels it takes.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    id: String,
    label: String,
    description: String,
    /// Effort levels, lowest first; empty when the model has no such setting here.
    efforts: Vec<String>,
    default_effort: Option<String>,
    /// The model used when none is chosen.
    is_default: bool,
    /// Whether it can see pictures; null when its provider doesn't say.
    pictures: Option<bool>,
}

/// Models for the chat's picker. Claude takes aliases for its latest models; Codex lists the
/// models the person's plan offers; an API lists what it serves.
#[tauri::command]
pub async fn ai_choices(state: State<'_, AiState>, provider: String) -> Result<Vec<ModelChoice>, String> {
    let p = state.snapshot().provider(&provider).ok_or("Unknown provider.")?;
    let levels = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let choice = |id: &str, label: &str, description: &str| ModelChoice {
        id: id.into(),
        label: label.into(),
        description: description.into(),
        efforts: levels(&["low", "medium", "high", "xhigh", "max"]),
        default_effort: None,
        is_default: false,
        pictures: Some(true),
    };
    let choices = match p.kind {
        Kind::Claude => Ok(vec![
            choice("fable", "Fable", "Most capable, for the hardest questions"),
            choice("opus", "Opus", "Deep reasoning at a lower cost"),
            choice("sonnet", "Sonnet", "Fast and capable"),
            choice("haiku", "Haiku", "Fastest, for quick lookups"),
        ]),
        Kind::Codex => Ok(live::codex_models()
            .await
            .into_iter()
            .map(|m| ModelChoice {
                id: m.id,
                label: m.label,
                description: m.description,
                efforts: m.efforts,
                default_effort: m.default_effort,
                is_default: m.is_default,
                pictures: m.pictures,
            })
            .collect()),
        Kind::Api => {
            let id = p.id.clone();
            let key = blocking(move || providers::get_key(&id)).await?;
            let models = api::models(p.base_url.as_deref().unwrap_or_default(), key.as_deref()).await?;
            let s = state.snapshot();
            let none = HashMap::new();
            Ok(models
                .into_iter()
                .map(|m| ModelChoice {
                    pictures: m.pictures.or_else(|| s.sees_pictures(&p, Some(&m.id), &none)),
                    label: m.id.clone(),
                    id: m.id,
                    description: String::new(),
                    efforts: vec![],
                    default_effort: None,
                    is_default: false,
                })
                .collect())
        }
    };
    if let Ok(list) = &choices {
        let mut listed = state.listed.lock().unwrap();
        for c in list {
            if let Some(sees) = c.pictures {
                listed.insert(providers::picture_key(&p.id, &c.id), sees);
            }
        }
    }
    choices
}

#[tauri::command]
pub fn ai_set_web(state: State<'_, AiState>, web: bool) -> Result<(), String> {
    state.update(|s| s.web = web)
}

#[tauri::command]
pub fn ai_set_library(state: State<'_, AiState>, library: bool) -> Result<(), String> {
    state.update(|s| s.library = library)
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
            Ok(api::models(p.base_url.as_deref().unwrap_or_default(), key.as_deref()).await?.into_iter().map(|m| m.id).collect())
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
    /// What the answer is for: a chat reply, flashcards as JSON, or a study guide.
    #[serde(default)]
    mode: Mode,
    /// The chat this question belongs to. With one, Claude and Codex keep the chat open
    /// between questions.
    #[serde(default)]
    chat: Option<String>,
    /// The rest of the library, when the chat may look there.
    #[serde(default)]
    library: Option<LibraryAsk>,
}

/// The papers a question may look in, besides the one it's about.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryAsk {
    papers: Vec<shelf::Paper>,
    /// A paper the question asks to read closely, by id.
    #[serde(default)]
    focus: Option<String>,
}

#[derive(Deserialize, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    #[default]
    Chat,
    Cards,
    /// A study guide, in Markdown.
    Guide,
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

/// The pages a prompt's text already has, from its [Page N] markers, as indexes.
fn pages_in(text: &str) -> std::collections::HashSet<usize> {
    text.match_indices("[Page ")
        .filter_map(|(i, _)| {
            let rest = &text[i + 6..];
            let end = rest.find(']')?;
            rest[..end].parse::<usize>().ok()?.checked_sub(1)
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
async fn answer(
    chats: Arc<live::Chats>,
    texts: PathBuf,
    scopes: PathBuf,
    p: Provider,
    model: Option<String>,
    effort: Option<String>,
    mut req: AskRequest,
    emit: &mut (dyn FnMut(ChatEvent) + Send),
) -> Result<(), ChatEvent> {
    let noun = req.paper.noun();
    prompt::check_images(&req.messages).map_err(|e| error(e, ErrorKind::Other))?;
    // A long document's text, if it was saved for searching.
    let book = req.paper.book.as_deref().and_then(|id| crate::book::path_of(&texts, id)).filter(|p| p.is_file());
    let mode = req.mode;
    let chat_mode = mode == Mode::Chat;
    let instructions = |web, reach, others| match mode {
        Mode::Chat => prompt::system(web, noun, reach, others),
        Mode::Cards => prompt::cards_system(noun),
        Mode::Guide => prompt::guide_system(noun, reach),
    };
    let library = req.library.take().filter(|l| chat_mode && !l.papers.is_empty());
    match p.kind {
        Kind::Claude | Kind::Codex => {
            let web = req.web && chat_mode;
            // Cards are written from the pages sent, without tools.
            let book = book.filter(|_| mode != Mode::Cards);
            let reach = Reach::of(&req.paper, book.is_some(), false);
            // The chat's tool server reads which papers it may use from a file, written again for
            // each question. It keeps its name, so the chat's process goes on.
            let scope = match library {
                Some(l) => {
                    let path = crate::book::path_of(&scopes, req.chat.as_deref().unwrap_or(&req.id)).ok_or_else(|| error("Bad chat id.", ErrorKind::Other))?;
                    let (scope, to) = (shelf::Scope { texts, papers: l.papers }, path.clone());
                    blocking(move || shelf::write_scope(&to, &scope)).await.and_then(|r| r).map_err(|e| error(e, ErrorKind::Other))?;
                    Some(path)
                }
                None => None,
            };
            let others = if scope.is_some() { Others::Tools } else { Others::None };
            let system = instructions(web, reach, others);
            if let (Mode::Chat, Some(chat)) = (req.mode, req.chat.as_deref()) {
                let cli = if p.kind == Kind::Claude { live::Cli::Claude } else { live::Cli::Codex };
                let q = live::Question {
                    cli,
                    chat,
                    system: &system,
                    paper: &req.paper,
                    messages: &req.messages,
                    model: model.as_deref(),
                    effort: effort.as_deref(),
                    web,
                    reach,
                    book: book.as_deref(),
                    library: scope.as_deref(),
                };
                if live::ask(&chats, q, emit).await? {
                    return Ok(());
                }
            }
            let prompt = prompt::transcript(&req.paper, reach, &req.messages);
            let images = prompt::pictures(&req.messages);
            let ask = cli::Ask { system: &system, prompt: &prompt, model: model.as_deref(), effort: effort.as_deref(), web, book: book.as_deref(), library: scope.as_deref(), images: &images };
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
            let book = book.filter(|_| chat_mode);
            let reach = Reach::of(&req.paper, false, book.is_some());
            let others = if library.is_some() { Others::Passages } else { Others::None };
            let system = instructions(false, reach, others);
            // The passages go with the question only, so the chat before it stays the same and
            // providers that cache prompts can reuse it.
            let asked = req.messages.last().map(|m| m.content.clone()).unwrap_or_default();
            if let (Some(path), Some(last)) = (book, req.messages.last_mut()) {
                emit(ChatEvent::Status { text: "Searching the book…".into() });
                let sent = pages_in(&req.paper.text);
                let question = last.content.clone();
                let path = path.clone();
                let found = blocking(move || crate::book::excerpts(&path, &sent, &question)).await.unwrap_or_default();
                last.content = prompt::with_excerpts(&last.content, &found);
            }
            if let (Some(l), Some(last)) = (library, req.messages.last_mut()) {
                emit(ChatEvent::Status { text: "Searching your library…".into() });
                let found = blocking(move || shelf::passages(&texts, &l.papers, &asked, l.focus.as_deref())).await.unwrap_or_default();
                last.content = prompt::with_library(&last.content, &found);
            }
            let messages = prompt::api_messages(&system, &req.paper, reach, &req.messages);
            let pictures = req.messages.iter().any(|m| m.images.iter().any(|i| !i.is_empty()));
            api::ask(p.base_url.as_deref().unwrap_or_default(), key.as_deref(), &model, messages, pictures, emit).await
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
    let effort = s.efforts.get(&provider.id).cloned();
    let id = request.id.clone();
    let chats = state.chats.clone();
    let (texts, scopes) = (state.texts.clone(), state.scopes.clone());
    // An API model asked with a picture shows whether it can see one.
    let tried = (provider.kind == Kind::Api && request.messages.iter().any(|m| m.images.iter().any(|i| !i.is_empty())))
        .then(|| model.as_deref().map(|m| providers::picture_key(&provider.id, m)))
        .flatten();
    let task = tokio::spawn(async move {
        let mut emitter = Emitter { channel: on_event, ended: false };
        let result = answer(chats, texts, scopes, provider, model, effort, request, &mut |e| emitter.send(e)).await;
        let sees = match &result {
            Ok(()) => Some(true),
            Err(ChatEvent::Error { kind: ErrorKind::Pictures, .. }) => Some(false),
            Err(_) => None,
        };
        match result {
            Err(e) => emitter.send(e),
            Ok(()) => emitter.send(ChatEvent::Done),
        }
        sees
    });
    state.running.lock().unwrap().insert(id.clone(), task.abort_handle());
    let sees = task.await.ok().flatten(); // an error here means it was stopped
    state.running.lock().unwrap().remove(&id);
    if let (Some(key), Some(sees)) = (tried, sees) {
        state.update(|s| s.pictures.insert(key, sees))?;
    }
    Ok(())
}

/// Stops a running answer. Dropping the task kills the model's process.
#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, id: String) {
    if let Some(handle) = state.running.lock().unwrap().remove(&id) {
        handle.abort();
    }
}

/// Closes a chat's open Claude or Codex process, when the chat is left for another.
#[tauri::command]
pub fn ai_end_chat(state: State<'_, AiState>, chat: String) {
    state.chats.end(&chat);
    if let Some(scope) = crate::book::path_of(&state.scopes, &chat) {
        let _ = std::fs::remove_file(scope);
    }
}
