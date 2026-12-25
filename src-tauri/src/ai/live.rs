//! Chats that keep one Claude or Codex process open between questions. The first question sends
//! the paper and the chat so far; each follow-up sends only the new question, so the model
//! reads everything before it from its prompt cache instead of processing it again.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

use super::cli::{self, Ask, Scratch};
use super::events::{AppServerStream, ChatEvent, ClaudeStream, ErrorKind, codex_error, error};
use super::prompt::{self, Message, Paper, Picture};

/// Prompt caches last minutes, so a chat left alone this long gives back its process.
const IDLE: Duration = Duration::from_secs(20 * 60);
/// Open chats at most; the one used longest ago closes first.
const MAX_OPEN: usize = 4;
/// Starting Codex's app server and its conversation.
const HANDSHAKE: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Cli {
    Claude,
    Codex,
}

impl Cli {
    fn name(self) -> &'static str {
        match self {
            Cli::Claude => "Claude",
            Cli::Codex => "Codex",
        }
    }
}

pub struct Question<'a> {
    pub cli: Cli,
    /// The chat panel's id for this conversation.
    pub chat: &'a str,
    pub system: &'a str,
    pub paper: &'a Paper,
    /// The whole chat, ending with the new question.
    pub messages: &'a [Message],
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    pub web: bool,
    /// How the model gets at the rest of a long document.
    pub reach: prompt::Reach,
    /// A long document's text, for the book tools.
    pub book: Option<&'a Path>,
    /// The list of the other papers the chat may use, for the library tools.
    pub library: Option<&'a Path>,
}

#[derive(Default)]
pub struct Chats {
    open: Mutex<HashMap<String, Live>>,
    sweeping: AtomicBool,
}

struct Live {
    /// The provider, model, instructions and paper the process was started with.
    fingerprint: u64,
    /// The chat as the process has it: each question and answer so far.
    history: Vec<(String, String, usize)>,
    used: Instant,
    conn: Conn,
}

impl Chats {
    /// Closes a chat's process, if it has one.
    pub fn end(&self, chat: &str) {
        self.open.lock().unwrap().remove(chat);
    }

    fn take(&self, chat: &str) -> Option<Live> {
        let mut open = self.open.lock().unwrap();
        open.retain(|_, l| l.used.elapsed() < IDLE);
        open.remove(chat)
    }

    fn put(self: &Arc<Self>, chat: &str, live: Live) {
        let mut open = self.open.lock().unwrap();
        open.insert(chat.to_string(), live);
        while open.len() > MAX_OPEN {
            let Some(oldest) = open.iter().min_by_key(|(_, l)| l.used).map(|(k, _)| k.clone()) else { break };
            open.remove(&oldest);
        }
        drop(open);
        if !self.sweeping.swap(true, Ordering::Relaxed) {
            tokio::spawn(sweep(Arc::downgrade(self)));
        }
    }
}

/// Closes idle chats' processes while the app runs.
async fn sweep(chats: Weak<Chats>) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        let Some(chats) = chats.upgrade() else { return };
        chats.open.lock().unwrap().retain(|_, l| l.used.elapsed() < IDLE);
    }
}

/// Answers in the chat's open process, starting one when the chat has none or has changed in
/// a way the process doesn't know about (an edited or stopped turn, another model or paper).
/// Returns false, having done nothing, when Codex can't be started safely this way; the caller
/// then asks the one-off way.
pub async fn ask(chats: &Arc<Chats>, q: Question<'_>, emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<bool, ChatEvent> {
    let Some((_, prior)) = q.messages.split_last() else { return Err(error("There's no question to answer.", ErrorKind::Other)) };
    let fingerprint = fingerprint(&q);
    let pics = prompt::pictures(q.messages);
    let last_index = q.messages.len() - 1;
    let mut retried = false;
    loop {
        // A follow-up sends its own pictures; a new process gets the whole chat's.
        let (mut live, text, sent, reused) = match chats.take(q.chat) {
            Some(l) if l.fingerprint == fingerprint && l.history == turns(prior) => {
                let mine: Vec<Picture> = pics.iter().filter(|p| p.message == last_index).cloned().collect();
                (l, prompt::with_picture_notes(q.messages, last_index, &pics), mine, true)
            }
            _ => match start(&q).await? {
                Some(conn) => {
                    let live = Live { fingerprint, history: vec![], used: Instant::now(), conn };
                    (live, prompt::transcript(q.paper, q.reach, q.messages), pics.clone(), false)
                }
                None => return Ok(false),
            },
        };

        let mut answer = String::new();
        let mut failed = false;
        let mut heard = false;
        let result = live
            .conn
            .turn(&text, &sent, &mut |e| {
                heard = true;
                match &e {
                    ChatEvent::Delta { text } => answer.push_str(text),
                    ChatEvent::Replace { text } => answer = text.clone(),
                    ChatEvent::Error { .. } => failed = true,
                    _ => {}
                }
                emit(e)
            })
            .await;
        if let Err(e) = result {
            drop(live);
            // A process that sat waiting may have quit in the meantime: start a new one once.
            if reused && !heard && !retried {
                retried = true;
                continue;
            }
            return Err(e);
        }
        if !failed {
            live.history = turns(q.messages);
            live.history.push(("assistant".into(), answer.trim().to_string(), 0));
            live.used = Instant::now();
            chats.put(q.chat, live);
        }
        return Ok(true);
    }
}

/// A chat as (role, text, pictures) the way both sides can compare it. Only how many pictures
/// a message had counts: the app stops sending old ones, which the process has already seen.
fn turns(messages: &[Message]) -> Vec<(String, String, usize)> {
    messages
        .iter()
        .map(|m| {
            let role = if m.role == "assistant" { "assistant" } else { "user" };
            (role.to_string(), m.content.trim().to_string(), m.images.len())
        })
        .collect()
}

fn fingerprint(q: &Question<'_>) -> u64 {
    let mut h = DefaultHasher::new();
    (q.cli, q.model, q.effort, q.web, q.system, q.reach, q.book, q.library).hash(&mut h);
    (&q.paper.title, &q.paper.text, q.paper.pages, q.paper.partial, &q.paper.book).hash(&mut h);
    h.finish()
}

async fn start(q: &Question<'_>) -> Result<Option<Conn>, ChatEvent> {
    let scratch = Scratch::new().map_err(|e| error(e, ErrorKind::Other))?;
    match q.cli {
        Cli::Claude => {
            let bin = cli::find_claude().await?;
            let ask = Ask { system: q.system, prompt: "", model: q.model, effort: q.effort, web: q.web, book: q.book, library: q.library, images: &[] };
            let cmd = cli::claude_command(&bin, &scratch, &ask, true)?;
            Ok(Some(Conn::spawn(cmd, Cli::Claude, scratch)?))
        }
        Cli::Codex => {
            let bin = cli::find_codex().await?;
            let Some(mut flags) = codex_flags(&bin).await else { return Ok(None) };
            flags.extend(cli::codex_tool_flags(q.book, q.library)?);
            let mut cmd = cli::command(&bin);
            cmd.args(&flags).arg("app-server").current_dir(&scratch.work);
            let mut conn = Conn::spawn(cmd, Cli::Codex, scratch)?;
            // An app server that doesn't answer as expected, such as an older or newer Codex:
            // ask the one-off way instead.
            match tokio::time::timeout(HANDSHAKE, conn.open_thread(q)).await {
                Ok(Ok(())) => Ok(Some(conn)),
                _ => Ok(None),
            }
        }
    }
}

/// A model the person's Codex plan offers.
pub struct CodexModel {
    pub id: String,
    pub label: String,
    pub description: String,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub is_default: bool,
    /// Whether it can see pictures, when Codex says.
    pub pictures: Option<bool>,
}

/// The models Codex offers, asked from its app server; empty when it can't be asked safely.
pub async fn codex_models() -> Vec<CodexModel> {
    let list = async {
        let bin = cli::find_codex().await.ok()?;
        let flags = codex_flags(&bin).await?;
        let scratch = Scratch::new().ok()?;
        let mut cmd = cli::command(&bin);
        cmd.args(&flags).arg("app-server").current_dir(&scratch.work);
        let mut conn = Conn::spawn(cmd, Cli::Codex, scratch).ok()?;
        let client = json!({ "name": "sidelight", "title": "Sidelight", "version": env!("CARGO_PKG_VERSION") });
        let id = conn.request("initialize", json!({ "clientInfo": client })).await.ok()?;
        conn.reply(id).await.ok()?;
        conn.send(json!({ "method": "initialized" })).await.ok()?;
        let id = conn.request("model/list", json!({ "includeHidden": false })).await.ok()?;
        conn.reply(id).await.ok()
    };
    let Ok(Some(list)) = tokio::time::timeout(HANDSHAKE, list).await else { return vec![] };
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    list["data"]
        .as_array()
        .map(|models| {
            models
                .iter()
                .filter(|m| m["hidden"] != true && m["id"].as_str().is_some_and(|id| !id.is_empty()))
                .map(|m| CodexModel {
                    id: text(&m["id"]),
                    label: m["displayName"].as_str().filter(|l| !l.is_empty()).map_or_else(|| text(&m["id"]), String::from),
                    description: text(&m["description"]),
                    efforts: m["supportedReasoningEfforts"]
                        .as_array()
                        .map(|e| e.iter().filter_map(|e| e["reasoningEffort"].as_str().map(String::from)).collect())
                        .unwrap_or_default(),
                    default_effort: m["defaultReasoningEffort"].as_str().map(String::from),
                    is_default: m["isDefault"] == true,
                    pictures: m["inputModalities"].as_array().or(m["input_modalities"].as_array()).map(|i| i.iter().any(|v| v == "image")),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Starts Codex with the same features off as a one-off question. `app-server` can't skip the
/// person's own config the way `exec --ignore-user-config` does, so each MCP server from it is
/// switched off by name. None unless Codex then lists no server as on.
async fn codex_flags(bin: &Path) -> Option<Vec<String>> {
    let mut flags: Vec<String> = cli::CODEX_OFF.iter().flat_map(|f| ["--disable".to_string(), f.to_string()]).collect();
    for name in mcp_servers_on(bin, &flags).await? {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return None;
        }
        flags.push("-c".into());
        flags.push(format!("mcp_servers.{name}.enabled=false"));
    }
    mcp_servers_on(bin, &flags).await?.is_empty().then_some(flags)
}

async fn mcp_servers_on(bin: &Path, flags: &[String]) -> Option<Vec<String>> {
    let fut = cli::command(bin).args(flags).args(["mcp", "list", "--json"]).stdin(Stdio::null()).stderr(Stdio::null()).output();
    let out = tokio::time::timeout(Duration::from_secs(15), fut).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    let servers: Vec<Value> = serde_json::from_slice(&out.stdout).ok()?;
    Some(servers.iter().filter(|s| s["enabled"] != false).map(|s| s["name"].as_str().unwrap_or_default().to_string()).collect())
}

/// A running CLI, with the folder it runs in. Dropping it ends the process.
struct Conn {
    cli: Cli,
    _child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    scratch: Scratch,
    /// Codex: the conversation, and the last request id used.
    thread: String,
    last_id: u64,
    /// Pictures written for Codex so far, to keep their file names apart.
    pictures: usize,
}

impl Conn {
    fn spawn(mut cmd: Command, cli: Cli, scratch: Scratch) -> Result<Conn, ChatEvent> {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| error(format!("Could not start the model's app: {e}"), ErrorKind::Other))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let lines = BufReader::new(child.stdout.take().expect("piped stdout")).lines();
        Ok(Conn { cli, _child: child, stdin, lines, scratch, thread: String::new(), last_id: 0, pictures: 0 })
    }

    fn gone(&self) -> ChatEvent {
        error(format!("{} stopped before finishing its answer.", self.cli.name()), ErrorKind::Other)
    }

    async fn send(&mut self, message: Value) -> Result<(), ChatEvent> {
        let line = format!("{message}\n");
        let sent = async {
            self.stdin.write_all(line.as_bytes()).await?;
            self.stdin.flush().await
        };
        sent.await.map_err(|_| self.gone())
    }

    async fn next_line(&mut self) -> Result<String, ChatEvent> {
        match self.lines.next_line().await {
            Ok(Some(line)) => Ok(line),
            _ => Err(self.gone()),
        }
    }

    async fn next_value(&mut self) -> Result<Value, ChatEvent> {
        loop {
            if let Ok(v) = serde_json::from_str::<Value>(&self.next_line().await?) {
                return Ok(v);
            }
        }
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<u64, ChatEvent> {
        self.last_id += 1;
        let id = self.last_id;
        self.send(json!({ "id": id, "method": method, "params": params })).await?;
        Ok(id)
    }

    /// Waits for the reply to a request, passing over notifications.
    async fn reply(&mut self, id: u64) -> Result<Value, ChatEvent> {
        loop {
            let v = self.next_value().await?;
            if v["id"] == id && v.get("method").is_none() {
                return match v.get("error") {
                    Some(e) => Err(codex_error(e["message"].as_str().unwrap_or("The request failed."))),
                    None => Ok(v["result"].clone()),
                };
            }
        }
    }

    /// Codex: introduces Sidelight and starts a conversation that isn't saved to the person's
    /// Codex history, read-only and without approvals, with the instructions as developer
    /// instructions.
    async fn open_thread(&mut self, q: &Question<'_>) -> Result<(), ChatEvent> {
        let client = json!({ "name": "sidelight", "title": "Sidelight", "version": env!("CARGO_PKG_VERSION") });
        let id = self.request("initialize", json!({ "clientInfo": client })).await?;
        self.reply(id).await?;
        self.send(json!({ "method": "initialized" })).await?;
        let mut params = json!({
            "ephemeral": true,
            "cwd": self.scratch.work,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "developerInstructions": q.system,
            "config": { "web_search": if q.web { "live" } else { "disabled" } },
        });
        if let Some(m) = q.model {
            params["model"] = json!(m);
        }
        if let Some(e) = q.effort {
            params["config"]["model_reasoning_effort"] = json!(e);
        }
        let id = self.request("thread/start", params).await?;
        let thread = self.reply(id).await?;
        self.thread = thread["thread"]["id"].as_str().filter(|t| !t.is_empty()).ok_or_else(|| self.gone())?.to_string();
        Ok(())
    }

    async fn turn(&mut self, text: &str, pics: &[Picture], emit: &mut (dyn FnMut(ChatEvent) + Send)) -> Result<(), ChatEvent> {
        match self.cli {
            Cli::Claude => {
                self.send(cli::user_message(prompt::claude_content(text, pics))).await?;
                let mut parser = ClaudeStream::default();
                while !parser.finished {
                    for e in parser.feed(&self.next_line().await?) {
                        emit(e);
                    }
                }
            }
            Cli::Codex => {
                let mut input = vec![json!({ "type": "text", "text": text })];
                for p in pics {
                    self.pictures += 1;
                    let path = self.scratch.picture(p, self.pictures)?;
                    input.push(json!({ "type": "text", "text": format!("Image {}:", p.number) }));
                    input.push(json!({ "type": "localImage", "path": path }));
                }
                let id = self.request("turn/start", json!({ "threadId": self.thread, "input": input })).await?;
                let mut parser = AppServerStream::default();
                while !parser.finished {
                    let v = self.next_value().await?;
                    if v.get("method").is_some() && v.get("id").is_some() {
                        // Codex asking for something, such as an approval: refuse.
                        let refusal = json!({ "id": v["id"], "error": { "code": -32601, "message": "Not allowed in Sidelight." } });
                        self.send(refusal).await?;
                    } else if v["id"] == id {
                        if let Some(e) = v.get("error") {
                            return Err(codex_error(e["message"].as_str().unwrap_or("The request failed.")));
                        }
                    } else {
                        for e in parser.feed(&v) {
                            emit(e);
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> Message {
        Message { role: role.into(), content: content.into(), ..Default::default() }
    }

    #[test]
    fn turns_compare_trimmed_text() {
        assert_eq!(turns(&[msg("user", " Q? "), msg("assistant", "A.\n")]), turns(&[msg("user", "Q?"), msg("assistant", "A.")]));
    }

    #[test]
    fn fingerprint_changes_with_model_web_and_paper() {
        let paper = Paper { title: "T".into(), text: "[Page 1]\nx".into(), pages: 1, partial: false, kind: None, book: None };
        let other = Paper { text: "[Page 1]\ny".into(), ..paper.clone() };
        let q = |cli, model, web, paper| Question { cli, chat: "c", system: "s", paper, messages: &[], model, effort: None, web, reach: prompt::Reach::Whole, book: None, library: None };
        let base = fingerprint(&q(Cli::Claude, None, false, &paper));
        assert_eq!(base, fingerprint(&q(Cli::Claude, None, false, &paper)));
        assert_ne!(base, fingerprint(&q(Cli::Codex, None, false, &paper)));
        assert_ne!(base, fingerprint(&q(Cli::Claude, Some("opus"), false, &paper)));
        assert_ne!(base, fingerprint(&q(Cli::Claude, None, true, &paper)));
        assert_ne!(base, fingerprint(&q(Cli::Claude, None, false, &other)));
    }

    /// Two questions in one chat through the real CLI: the follow-up goes to the same process
    /// and carries only the question, so answering it needs the paper from the first turn.
    /// Run with: cargo test -- --ignored keeps_the_chat
    fn keeps_the_chat(cli: Cli) {
        tauri::async_runtime::block_on(async {
            let chats = Arc::new(Chats::default());
            let paper = Paper { title: "Note".into(), text: "[Page 1]\nThe Zorblax constant equals 417.".into(), pages: 1, partial: false, kind: None, book: None };
            let system = "Answer from the paper in a few words. The paper is inside <paper> tags.";
            let ask_once = |messages: Vec<Message>| {
                let chats = chats.clone();
                let paper = paper.clone();
                async move {
                    let mut answer = String::new();
                    let q = Question { cli, chat: "t", system, paper: &paper, messages: &messages, model: None, effort: Some("low"), web: false, reach: prompt::Reach::Whole, book: None, library: None };
                    let used = ask(&chats, q, &mut |e| match e {
                        ChatEvent::Delta { text } => answer.push_str(&text),
                        ChatEvent::Replace { text } => answer = text,
                        ChatEvent::Error { message, .. } => panic!("{message}"),
                        _ => {}
                    })
                    .await
                    .unwrap();
                    assert!(used, "{cli:?} didn't start the open way");
                    let pid = chats.open.lock().unwrap()["t"].conn._child.id();
                    (answer, pid)
                }
            };
            let first = vec![msg("user", "What is the Zorblax constant?")];
            let (a1, pid1) = ask_once(first.clone()).await;
            assert!(a1.contains("417"), "{a1}");
            let mut second = first;
            second.push(msg("assistant", &a1));
            second.push(msg("user", "Double it. Reply with the number only."));
            let (a2, pid2) = ask_once(second).await;
            assert!(a2.contains("834"), "{a2}");
            assert_eq!(pid1, pid2, "the follow-up started a new process");
        });
    }

    /// A fact only on page 212 of a 300-page book, with pages 1–3 in the prompt: the model has
    /// to find it with the book tools. Build the app first, then run with:
    /// SIDELIGHT_BOOK_SERVER=target/debug/sidelight cargo test -- --ignored finds_in_the_book --nocapture
    fn finds_in_the_book(cli: Cli) {
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir().join(format!("sidelight-book-test-{}-{cli:?}", std::process::id()));
            let mut pages: Vec<String> = (1..=300).map(|i| format!("Page {i} of a long story about ships, harbours and the weather at sea.")).collect();
            pages[211] = "In the archive, Dr. Quill measured the Zorblax constant: it equals 417.".into();
            let path = crate::book::store(&dir, "test", &crate::book::BookText { title: "Sea Tales".into(), pages: pages.clone() }).unwrap();
            let text = (0..3).map(|i| format!("[Page {}]\n{}\n", i + 1, pages[i])).collect::<Vec<_>>().join("\n");
            let paper = Paper { title: "Sea Tales".into(), text, pages: 300, partial: true, kind: Some("book".into()), book: Some("test".into()) };
            let system = prompt::system(false, "book", prompt::Reach::Tools, prompt::Others::None);
            let messages = vec![msg("user", "What does the Zorblax constant equal, and on which page is it? Answer in one short sentence.")];
            let chats = Arc::new(Chats::default());
            let mut answer = String::new();
            let mut statuses = vec![];
            let q = Question { cli, chat: "b", system: &system, paper: &paper, messages: &messages, model: None, effort: Some("low"), web: false, reach: prompt::Reach::Tools, book: Some(&path), library: None };
            let used = ask(&chats, q, &mut |e| match e {
                ChatEvent::Delta { text } => answer.push_str(&text),
                ChatEvent::Replace { text } => answer = text,
                ChatEvent::Status { text } => statuses.push(text),
                ChatEvent::Error { message, .. } => panic!("{message}"),
                _ => {}
            })
            .await
            .unwrap();
            let _ = std::fs::remove_dir_all(&dir);
            println!("{cli:?} statuses: {statuses:?}\nanswer: {answer}");
            assert!(used);
            assert!(answer.contains("417") && answer.contains("212"), "{answer}");
            assert!(statuses.iter().any(|s| s.contains("book") || s.contains("page")), "{statuses:?}");
        });
    }

    /// What the open paper doesn't say is in another of the library's papers: the model has to
    /// find it with the library tools and cite its page. Then a paper added to the same chat is
    /// found too, without starting the process again. Build the app first, then run with:
    /// SIDELIGHT_BOOK_SERVER=target/debug/sidelight cargo test -- --ignored asks_the_library --nocapture
    fn asks_the_library(cli: Cli) {
        use crate::shelf;
        tauri::async_runtime::block_on(async {
            let dir = std::env::temp_dir().join(format!("sidelight-library-test-{}-{cli:?}", std::process::id()));
            let texts = dir.join("texts");
            let entry = |id: &str, title: &str| shelf::Paper { id: id.into(), title: title.into(), source: "file".into(), preprint: false };
            let papers = [entry("aaaa1111ffff", "Constants of the archive (Quill 1999)"), entry("bbbb2222ffff", "Tides and moons (Marsh 2004)")];
            let store = |id: &str, pages: Vec<String>| crate::book::store(&texts, id, &crate::book::BookText { title: String::new(), pages }).unwrap();
            let mut first: Vec<String> = (1..=30).map(|i| format!("Section {i}. Notes on the archive's instruments.")).collect();
            first[16] = "We measured the Zorblax constant under pressure: it equals 417.".into();
            store("aaaa1111ffff", first);
            store("bbbb2222ffff", vec!["Tides follow the Moon.".into(), "The Marsh tide index is 88 in winter.".into()]);
            let scope = dir.join("scope.json");
            let look_in = |papers: &[shelf::Paper]| shelf::write_scope(&scope, &shelf::Scope { texts: texts.clone(), papers: papers.to_vec() }).unwrap();

            let paper = Paper { title: "On harbours".into(), text: "[Page 1]\nHarbours are built where the sea is calm. The Zorblax constant is used without giving its value.".into(), pages: 1, partial: false, kind: None, book: None };
            let system = prompt::system(false, "paper", prompt::Reach::Whole, prompt::Others::Tools);
            let chats = Arc::new(Chats::default());
            let mut messages = vec![];
            for (question, value, link, now) in [
                ("What value does the Zorblax constant have? One short sentence.", "417", "#lib-aaaa1111-17", &papers[..1]),
                ("And what is the Marsh tide index in winter? One short sentence.", "88", "#lib-bbbb2222-2", &papers[..]),
            ] {
                look_in(now);
                messages.push(msg("user", question));
                let mut answer = String::new();
                let mut statuses = vec![];
                let q = Question { cli, chat: "l", system: &system, paper: &paper, messages: &messages, model: None, effort: Some("low"), web: false, reach: prompt::Reach::Whole, book: None, library: Some(&scope) };
                let used = ask(&chats, q, &mut |e| match e {
                    ChatEvent::Delta { text } => answer.push_str(&text),
                    ChatEvent::Replace { text } => answer = text,
                    ChatEvent::Status { text } => statuses.push(text),
                    ChatEvent::Error { message, .. } => panic!("{message}"),
                    _ => {}
                })
                .await
                .unwrap();
                println!("{cli:?} statuses: {statuses:?}\nanswer: {answer}\n");
                assert!(used);
                assert!(answer.contains(value) && answer.contains(link), "{answer}");
                messages.push(msg("assistant", &answer));
            }
            let _ = std::fs::remove_dir_all(&dir);
        });
    }

    /// The study guide, and the line for a cited paper that an answer would need.
    /// Run with: cargo test -- --ignored guides_and_suggests --nocapture
    fn guides_and_suggests(cli: Cli) {
        tauri::async_runtime::block_on(async {
            let text = "[Page 1]\nBounds for harbour waves\nWe study standing waves in a closed harbour. Using the resonance lemma of Quill [1] we show that the first mode has period T = 2L/c, where L is the length and c the wave speed.\n[Page 2]\nProof. By the resonance lemma [1], whose proof is long and which we don't repeat, the modes are discrete. Integrating over the harbour gives T = 2L/c.\n[Page 3]\nMeasurements in three harbours agree within 4%.\nReferences\n[1] A. Quill. A resonance lemma for closed basins. arXiv:1401.99999, 2014.";
            let paper = Paper { title: "Bounds for harbour waves".into(), text: text.into(), pages: 3, partial: false, kind: None, book: None };
            let whole = prompt::Reach::Whole;
            for (system, question, wants) in [
                (prompt::guide_system("paper", whole), "Write the study guide for this paper.", vec!["## ", "p. 2]", "p. 3]"]),
                (prompt::system(false, "paper", whole, prompt::Others::None), "How is the resonance lemma proved, step by step?", vec!["[read: Quill 2014 | A resonance lemma for closed basins]", "1401.99999"]),
            ] {
                let mut answer = String::new();
                let messages = [msg("user", question)];
                let prompt = prompt::transcript(&paper, whole, &messages);
                let q = crate::ai::cli::Ask { system: &system, prompt: &prompt, model: None, effort: Some("low"), web: false, book: None, library: None, images: &[] };
                let mut emit = |e| match e {
                    ChatEvent::Delta { text } => answer.push_str(&text),
                    ChatEvent::Replace { text } => answer = text,
                    ChatEvent::Error { message, .. } => panic!("{message}"),
                    _ => {}
                };
                if cli == Cli::Claude { crate::ai::cli::ask_claude(q, &mut emit).await } else { crate::ai::cli::ask_codex(q, &mut emit).await }.unwrap();
                println!("{cli:?}:\n{answer}\n");
                for w in wants {
                    assert!(answer.contains(w), "no {w}");
                }
            }
        });
    }

    fn png_url(bytes: &[u8]) -> String {
        use base64::Engine;
        format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
    }

    /// Pictures reach the model: one with the first question, another with a follow-up in the
    /// same process, and one asked the one-off way. Each holds a number only it has.
    /// Run with: cargo test -- --ignored sees_pictures --nocapture
    fn sees_pictures(cli: Cli) {
        tauri::async_runtime::block_on(async {
            let note = png_url(include_bytes!("testdata/note.png"));
            let gate = png_url(include_bytes!("testdata/gate.png"));
            let paper = Paper { title: "Note".into(), text: "[Page 1]\nA short note about a building.".into(), pages: 1, partial: false, kind: None, book: None };
            let system = prompt::system(false, "paper", prompt::Reach::Whole, prompt::Others::None);
            let chats = Arc::new(Chats::default());
            let ask_once = |messages: Vec<Message>| {
                let chats = chats.clone();
                let paper = paper.clone();
                let system = system.clone();
                async move {
                    let mut answer = String::new();
                    let q = Question { cli, chat: "p", system: &system, paper: &paper, messages: &messages, model: None, effort: Some("low"), web: false, reach: prompt::Reach::Whole, book: None, library: None };
                    let used = ask(&chats, q, &mut |e| match e {
                        ChatEvent::Delta { text } => answer.push_str(&text),
                        ChatEvent::Replace { text } => answer = text,
                        ChatEvent::Error { message, .. } => panic!("{message}"),
                        _ => {}
                    })
                    .await
                    .unwrap();
                    assert!(used, "{cli:?} didn't start the open way");
                    let pid = chats.open.lock().unwrap()["p"].conn._child.id();
                    (answer, pid)
                }
            };
            let first = vec![Message { images: vec![note], ..msg("user", "What is the locker code in the attached picture? Reply with the number only.") }];
            let (a1, pid1) = ask_once(first.clone()).await;
            println!("{cli:?} first: {a1}");
            assert!(a1.contains("8264"), "{a1}");
            let mut second = first;
            second.push(msg("assistant", &a1));
            second.push(Message { images: vec![gate.clone()], ..msg("user", "And the gate number in the new picture? Number only.") });
            let (a2, pid2) = ask_once(second).await;
            println!("{cli:?} follow-up: {a2}");
            assert!(a2.contains("5719"), "{a2}");
            assert_eq!(pid1, pid2, "the follow-up started a new process");

            let one = vec![Message { images: vec![gate], ..msg("user", "What is the gate number in the attached picture? Number only.") }];
            let text = prompt::transcript(&paper, prompt::Reach::Whole, &one);
            let images = prompt::pictures(&one);
            let a = Ask { system: &system, prompt: &text, model: None, effort: Some("low"), web: false, book: None, library: None, images: &images };
            let mut answer = String::new();
            let mut on = |e: ChatEvent| match e {
                ChatEvent::Delta { text } => answer.push_str(&text),
                ChatEvent::Replace { text } => answer = text,
                ChatEvent::Error { message, .. } => panic!("{message}"),
                _ => {}
            };
            match cli {
                Cli::Claude => cli::ask_claude(a, &mut on).await.unwrap(),
                Cli::Codex => cli::ask_codex(a, &mut on).await.unwrap(),
            }
            println!("{cli:?} one-off: {answer}");
            assert!(answer.contains("5719"), "{answer}");
        });
    }

    #[test]
    #[ignore]
    fn claude_sees_pictures() {
        sees_pictures(Cli::Claude);
    }

    #[test]
    #[ignore]
    fn codex_sees_pictures() {
        sees_pictures(Cli::Codex);
    }

    #[test]
    #[ignore]
    fn claude_finds_in_the_book() {
        finds_in_the_book(Cli::Claude);
    }

    #[test]
    #[ignore]
    fn codex_finds_in_the_book() {
        finds_in_the_book(Cli::Codex);
    }

    #[test]
    #[ignore]
    fn claude_asks_the_library() {
        asks_the_library(Cli::Claude);
    }

    #[test]
    #[ignore]
    fn codex_asks_the_library() {
        asks_the_library(Cli::Codex);
    }

    #[test]
    #[ignore]
    fn claude_guides_and_suggests() {
        guides_and_suggests(Cli::Claude);
    }

    #[test]
    #[ignore]
    fn codex_guides_and_suggests() {
        guides_and_suggests(Cli::Codex);
    }

    #[test]
    #[ignore]
    fn claude_keeps_the_chat() {
        keeps_the_chat(Cli::Claude);
    }

    #[test]
    #[ignore]
    fn codex_keeps_the_chat() {
        keeps_the_chat(Cli::Codex);
    }

    /// Run with: cargo test -- --ignored lists_codex_models --nocapture
    #[test]
    #[ignore]
    fn lists_codex_models() {
        let models = tauri::async_runtime::block_on(codex_models());
        for m in &models {
            println!("{} | {} | default {} | efforts {:?} (default {:?})", m.id, m.label, m.is_default, m.efforts, m.default_effort);
        }
        assert!(!models.is_empty());
    }
}
