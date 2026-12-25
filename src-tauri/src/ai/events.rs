//! What a running question reports back to the chat panel, and the parsers that turn each
//! provider's output into those events.

use serde::Serialize;
use serde_json::Value;

use crate::shelf;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// The command-line tool needs its owner to sign in again.
    SignIn,
    /// The API key is missing or was rejected.
    Key,
    /// The model can't see the pictures sent with the question.
    Pictures,
    Other,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ChatEvent {
    /// What the model is doing, such as searching the web.
    Status { text: String },
    /// More answer text.
    Delta { text: String },
    /// The whole answer so far, for providers that don't stream word by word.
    Replace { text: String },
    Done,
    Error { message: String, kind: ErrorKind },
}

pub fn error(message: impl Into<String>, kind: ErrorKind) -> ChatEvent {
    ChatEvent::Error { message: message.into(), kind }
}

fn status(text: impl Into<String>) -> ChatEvent {
    ChatEvent::Status { text: text.into() }
}

fn tool_status(name: &str) -> String {
    // MCP tools come as mcp__<server>__<tool>.
    let short = name.rsplit("__").next().unwrap_or(name);
    match short {
        "WebSearch" | "web_search" => "Searching the web…".into(),
        "WebFetch" | "web_fetch" => "Reading a web page…".into(),
        crate::book::SEARCH => "Searching the book…".into(),
        crate::book::READ => "Reading pages…".into(),
        shelf::SEARCH => "Searching your library…".into(),
        shelf::READ => "Reading a paper from your library…".into(),
        shelf::LIST => "Looking through your library…".into(),
        other => format!("Using {other}…"),
    }
}

/// A book or library tool's call, with what it was asked: "Searching the book: Zorblax",
/// "Reading pages 12–14".
fn text_status(tool: &str, args: &Value) -> Option<String> {
    match tool {
        crate::book::SEARCH | shelf::SEARCH => {
            let place = if tool == shelf::SEARCH { "your library" } else { "the book" };
            Some(match args["query"].as_str().filter(|q| !q.trim().is_empty()) {
                Some(q) => format!("Searching {place}: {}", truncate(q, 80)),
                None => format!("Searching {place}…"),
            })
        }
        crate::book::READ => {
            let num = |v: &Value| v.as_i64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()));
            Some(match (num(&args["first"]), num(&args["last"])) {
                (Some(a), Some(b)) if a == b => format!("Reading page {a}"),
                (Some(a), Some(b)) => format!("Reading pages {a}–{b}"),
                _ => "Reading pages…".into(),
            })
        }
        _ => None,
    }
}

pub const CLAUDE_SIGN_IN: &str =
    "Claude isn't signed in on this computer. Run `claude auth login` in a terminal, then ask again.";
pub const CODEX_SIGN_IN: &str =
    "Codex isn't signed in on this computer. Run `codex login` in a terminal, then ask again.";

/// `claude -p --output-format stream-json --verbose --include-partial-messages`
#[derive(Default)]
pub struct ClaudeStream {
    wrote: bool,
    pending_break: bool,
    /// The answer so far, and where the current model turn's text starts in it.
    text: String,
    turn_from: usize,
    failed: bool,
    pub finished: bool,
}

impl ClaudeStream {
    pub fn feed(&mut self, line: &str) -> Vec<ChatEvent> {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
        match v["type"].as_str() {
            Some("stream_event") => {
                let e = &v["event"];
                match e["type"].as_str() {
                    // A new model turn, after a tool ran: keep its text apart from the last one.
                    Some("message_start") => {
                        self.pending_break = self.wrote;
                        self.turn_from = self.text.len();
                        vec![]
                    }
                    Some("content_block_start") => {
                        let block = &e["content_block"];
                        match block["type"].as_str() {
                            Some("tool_use" | "server_tool_use") => {
                                let tool = status(tool_status(block["name"].as_str().unwrap_or("a tool")));
                                // Text just before a tool call is a lead-in ("Let me search…"), not
                                // part of the answer: take it back out, as Codex's are.
                                if self.text.len() > self.turn_from {
                                    self.text.truncate(self.turn_from);
                                    self.wrote = !self.text.is_empty();
                                    return vec![ChatEvent::Replace { text: self.text.clone() }, tool];
                                }
                                vec![tool]
                            }
                            Some("thinking") => vec![status("Thinking…")],
                            _ => vec![],
                        }
                    }
                    Some("content_block_delta") if e["delta"]["type"] == "text_delta" => {
                        let text = e["delta"]["text"].as_str().unwrap_or_default();
                        if text.is_empty() {
                            return vec![];
                        }
                        let text = if std::mem::take(&mut self.pending_break) { format!("\n\n{text}") } else { text.to_string() };
                        self.wrote = true;
                        self.text.push_str(&text);
                        vec![ChatEvent::Delta { text }]
                    }
                    _ => vec![],
                }
            }
            Some("assistant") => match v["error"].as_str() {
                Some(kind) => {
                    self.failed = true;
                    let detail = v["message"]["content"][0]["text"].as_str().unwrap_or(kind);
                    if kind == "authentication_failed" {
                        vec![error(CLAUDE_SIGN_IN, ErrorKind::SignIn)]
                    } else {
                        vec![error(format!("Claude couldn't answer: {detail}"), ErrorKind::Other)]
                    }
                }
                None => vec![],
            },
            Some("result") => {
                self.finished = true;
                if self.failed {
                    return vec![];
                }
                let result = v["result"].as_str().unwrap_or_default();
                if v["is_error"] == true {
                    let lower = result.to_lowercase();
                    let kind = if lower.contains("authenticate") || lower.contains("log in") || lower.contains("login") {
                        ErrorKind::SignIn
                    } else {
                        ErrorKind::Other
                    };
                    let message = if kind == ErrorKind::SignIn { CLAUDE_SIGN_IN.to_string() } else { format!("Claude couldn't answer: {result}") };
                    vec![error(message, kind)]
                } else if !self.wrote && !result.is_empty() {
                    vec![ChatEvent::Replace { text: result.to_string() }, ChatEvent::Done]
                } else {
                    vec![ChatEvent::Done]
                }
            }
            _ => vec![],
        }
    }
}

/// `codex exec --json`
#[derive(Default)]
pub struct CodexStream {
    messages: Vec<(String, String)>,
    pub finished: bool,
}

impl CodexStream {
    pub fn feed(&mut self, line: &str) -> Vec<ChatEvent> {
        let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
        match v["type"].as_str() {
            Some("item.started" | "item.updated" | "item.completed") => {
                let item = &v["item"];
                match item["type"].as_str() {
                    Some("agent_message") => {
                        let text = item["text"].as_str().unwrap_or_default().to_string();
                        if item["phase"] == "commentary" {
                            return if text.is_empty() { vec![] } else { vec![status(truncate(&text, 120))] };
                        }
                        let id = item["id"].as_str().unwrap_or_default().to_string();
                        match self.messages.iter_mut().find(|(i, _)| *i == id) {
                            Some(m) => m.1 = text,
                            None => self.messages.push((id, text)),
                        }
                        let all: Vec<&str> = self.messages.iter().map(|(_, t)| t.as_str()).filter(|t| !t.is_empty()).collect();
                        vec![ChatEvent::Replace { text: all.join("\n\n") }]
                    }
                    Some("reasoning") => vec![status("Thinking…")],
                    Some("mcp_tool_call") if v["type"] == "item.started" => {
                        let tool = item["tool"].as_str().unwrap_or_default();
                        vec![status(text_status(tool, &item["arguments"]).unwrap_or_else(|| tool_status(tool)))]
                    }
                    Some("web_search") => {
                        let query = item["query"].as_str().or(item["action"]["query"].as_str()).unwrap_or_default();
                        if query.is_empty() {
                            vec![status("Searching the web…")]
                        } else {
                            vec![status(format!("Searching the web: {}", truncate(query, 80)))]
                        }
                    }
                    // Notices such as "code mode is disabled", which is intended here.
                    _ => vec![],
                }
            }
            Some("turn.completed") => {
                self.finished = true;
                vec![ChatEvent::Done]
            }
            Some("turn.failed") => {
                self.finished = true;
                vec![codex_error(v["error"]["message"].as_str().unwrap_or("The request failed."))]
            }
            Some("error") => {
                self.finished = true;
                vec![codex_error(v["message"].as_str().unwrap_or("The request failed."))]
            }
            _ => vec![],
        }
    }
}

/// One turn's notifications from `codex app-server` (protocol v2). Codex marks each agent
/// message as working notes ("commentary") or the answer; notes show as the status line.
#[derive(Default)]
pub struct AppServerStream {
    /// Agent message ids, and whether each is a working note.
    notes: Vec<(String, bool)>,
    /// The answer's messages in order, as (id, text).
    answer: Vec<(String, String)>,
    /// The note being written, for the status line.
    note: String,
    /// What has gone out as deltas, to resend everything if a delta was missed.
    sent: String,
    pub finished: bool,
}

impl AppServerStream {
    pub fn feed(&mut self, v: &Value) -> Vec<ChatEvent> {
        let p = &v["params"];
        match v["method"].as_str() {
            Some(m @ ("item/started" | "item/completed")) => {
                let done = m == "item/completed";
                let item = &p["item"];
                let id = item["id"].as_str().unwrap_or_default();
                match item["type"].as_str() {
                    Some("agentMessage") => {
                        let note = item["phase"] == "commentary";
                        if !self.notes.iter().any(|(i, _)| i == id) {
                            self.notes.push((id.to_string(), note));
                        }
                        let text = item["text"].as_str().unwrap_or_default();
                        match (done, note) {
                            (true, true) if !text.is_empty() => vec![status(truncate(text, 120))],
                            (true, false) => self.settle(id, text),
                            _ => {
                                self.note.clear();
                                vec![]
                            }
                        }
                    }
                    Some("reasoning") if !done => vec![status("Thinking…")],
                    Some("mcpToolCall") if !done => {
                        let tool = item["tool"].as_str().unwrap_or_default();
                        vec![status(text_status(tool, &item["arguments"]).unwrap_or_else(|| tool_status(tool)))]
                    }
                    Some("webSearch") => {
                        let query = item["query"].as_str().unwrap_or_default();
                        if query.is_empty() {
                            vec![status("Searching the web…")]
                        } else {
                            vec![status(format!("Searching the web: {}", truncate(query, 80)))]
                        }
                    }
                    _ => vec![],
                }
            }
            Some("item/agentMessage/delta") => {
                let id = p["itemId"].as_str().unwrap_or_default();
                let delta = p["delta"].as_str().unwrap_or_default();
                if delta.is_empty() {
                    return vec![];
                }
                if self.notes.iter().any(|(i, note)| i == id && *note) {
                    self.note.push_str(delta);
                    return vec![status(truncate(&self.note, 120))];
                }
                let earlier = self.answer.iter().any(|(i, t)| i != id && !t.is_empty());
                let i = self.slot(id);
                let text = if self.answer[i].1.is_empty() && earlier { format!("\n\n{delta}") } else { delta.to_string() };
                self.answer[i].1.push_str(delta);
                self.sent.push_str(&text);
                vec![ChatEvent::Delta { text }]
            }
            Some("turn/completed") => {
                self.finished = true;
                match p["turn"]["status"].as_str() {
                    Some("failed") => vec![codex_error(p["turn"]["error"]["message"].as_str().unwrap_or("The request failed."))],
                    Some("interrupted") => vec![error("Codex stopped before finishing its answer.", ErrorKind::Other)],
                    _ => vec![ChatEvent::Done],
                }
            }
            Some("error") if p["willRetry"] == true => vec![status("Retrying…")],
            Some("error") => {
                self.finished = true;
                vec![codex_error(p["error"]["message"].as_str().unwrap_or("The request failed."))]
            }
            _ => vec![],
        }
    }

    fn slot(&mut self, id: &str) -> usize {
        match self.answer.iter().position(|(i, _)| i == id) {
            Some(i) => i,
            None => {
                self.answer.push((id.to_string(), String::new()));
                self.answer.len() - 1
            }
        }
    }

    /// A finished answer message carries its whole text: resend everything if the deltas
    /// added up to something else.
    fn settle(&mut self, id: &str, text: &str) -> Vec<ChatEvent> {
        let i = self.slot(id);
        self.answer[i].1 = text.to_string();
        let all = self.answer.iter().map(|(_, t)| t.as_str()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n\n");
        if all == self.sent {
            return vec![];
        }
        self.sent = all.clone();
        vec![ChatEvent::Replace { text: all }]
    }
}

pub fn codex_error(message: &str) -> ChatEvent {
    let lower = message.to_lowercase();
    if lower.contains("not logged in") || lower.contains("login") || lower.contains("401") || lower.contains("unauthorized") {
        error(CODEX_SIGN_IN, ErrorKind::SignIn)
    } else {
        error(format!("Codex couldn't answer: {message}"), ErrorKind::Other)
    }
}

/// Server-sent events from an OpenAI-compatible `/chat/completions` stream.
#[derive(Default)]
pub struct SseStream {
    /// Bytes, not text: a chunk can end in the middle of a multi-byte character.
    buf: Vec<u8>,
    thinking: bool,
    pub finished: bool,
}

impl SseStream {
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<ChatEvent> {
        self.buf.extend_from_slice(chunk);
        let mut out = vec![];
        while let Some(end) = self.buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=end).collect();
            out.extend(self.line(String::from_utf8_lossy(&line).trim()));
        }
        out
    }

    fn line(&mut self, line: &str) -> Vec<ChatEvent> {
        let Some(data) = line.strip_prefix("data:") else { return vec![] };
        let data = data.trim();
        if data == "[DONE]" {
            self.finished = true;
            return vec![ChatEvent::Done];
        }
        let Ok(v) = serde_json::from_str::<Value>(data) else { return vec![] };
        if let Some(message) = v["error"]["message"].as_str() {
            self.finished = true;
            return vec![error(format!("The provider returned an error: {message}"), ErrorKind::Other)];
        }
        let delta = &v["choices"][0]["delta"];
        let mut out = vec![];
        let reasoning = delta["reasoning_content"].as_str().or(delta["reasoning"].as_str()).unwrap_or_default();
        if !reasoning.is_empty() && !self.thinking {
            self.thinking = true;
            out.push(status("Thinking…"));
        }
        if let Some(text) = delta["content"].as_str().filter(|t| !t.is_empty()) {
            out.push(ChatEvent::Delta { text: text.to_string() });
        }
        out
    }
}

fn truncate(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let cut: String = s.chars().take(max).collect();
    format!("{}…", cut.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_streams_text_and_drops_lead_ins_to_tools() {
        let mut s = ClaudeStream::default();
        let lines = [
            r#"{"type":"system","subtype":"init"}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Let me check."}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"WebSearch"}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp__book__search_book"}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"It is "}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"[p. 2]."}}}"#,
            r#"{"type":"result","is_error":false,"result":"It is [p. 2]."}"#,
        ];
        let events: Vec<ChatEvent> = lines.iter().flat_map(|l| s.feed(l)).collect();
        assert_eq!(
            events,
            vec![
                ChatEvent::Delta { text: "Let me check.".into() },
                ChatEvent::Replace { text: "".into() },
                ChatEvent::Status { text: "Searching the web…".into() },
                ChatEvent::Status { text: "Searching the book…".into() },
                ChatEvent::Delta { text: "It is ".into() },
                ChatEvent::Delta { text: "[p. 2].".into() },
                ChatEvent::Done,
            ]
        );
        assert!(s.finished);
    }

    #[test]
    fn claude_expired_sign_in_is_reported_once() {
        let mut s = ClaudeStream::default();
        let a = s.feed(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Failed to authenticate: OAuth session expired"}]},"error":"authentication_failed"}"#);
        let b = s.feed(r#"{"type":"result","is_error":true,"result":"Failed to authenticate: OAuth session expired"}"#);
        assert_eq!(a, vec![error(CLAUDE_SIGN_IN, ErrorKind::SignIn)]);
        assert!(b.is_empty());
    }

    #[test]
    fn codex_replaces_answer_and_shows_searches() {
        let mut s = CodexStream::default();
        let lines = [
            r#"{"type":"thread.started","thread_id":"x"}"#,
            r#"{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Code Mode is unavailable"}}"#,
            r#"{"type":"turn.started"}"#,
            r#"{"type":"item.started","item":{"id":"item_1","type":"web_search","query":"Songling system limit cycles"}}"#,
            r#"{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Four [p. 1].","phase":"final_answer"}}"#,
            r#"{"type":"turn.completed","usage":{}}"#,
        ];
        let events: Vec<ChatEvent> = lines.iter().flat_map(|l| s.feed(l)).collect();
        assert_eq!(
            events,
            vec![
                ChatEvent::Status { text: "Searching the web: Songling system limit cycles".into() },
                ChatEvent::Replace { text: "Four [p. 1].".into() },
                ChatEvent::Done,
            ]
        );
    }

    #[test]
    fn sse_keeps_characters_split_across_chunks() {
        let mut s = SseStream::default();
        let line = "data: {\"choices\":[{\"delta\":{\"content\":\"é\"}}]}\n".as_bytes();
        let cut = line.iter().position(|&b| b == 0xC3).unwrap() + 1;
        let mut events = s.feed(&line[..cut]);
        events.extend(s.feed(&line[cut..]));
        assert_eq!(events, vec![ChatEvent::Delta { text: "é".into() }]);
    }

    #[test]
    fn sse_handles_split_chunks_reasoning_and_done() {
        let mut s = SseStream::default();
        let mut events = s.feed("data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hm\"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"con".as_bytes());
        events.extend(s.feed("tent\":\"Hi\"}}]}\n\n: keep-alive\n\ndata: [DONE]\n\n".as_bytes()));
        assert_eq!(
            events,
            vec![ChatEvent::Status { text: "Thinking…".into() }, ChatEvent::Delta { text: "Hi".into() }, ChatEvent::Done]
        );
    }

    fn app(s: &mut AppServerStream, lines: &[&str]) -> Vec<ChatEvent> {
        lines.iter().flat_map(|l| s.feed(&serde_json::from_str::<Value>(l).unwrap())).collect()
    }

    #[test]
    fn app_server_shows_notes_as_status_and_streams_the_answer() {
        let mut s = AppServerStream::default();
        let events = app(
            &mut s,
            &[
                r#"{"method":"item/started","params":{"item":{"type":"userMessage","id":"u"}}}"#,
                r#"{"method":"item/started","params":{"item":{"type":"agentMessage","id":"n","phase":"commentary","text":""}}}"#,
                r#"{"method":"item/agentMessage/delta","params":{"itemId":"n","delta":"Checking the paper"}}"#,
                r#"{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"n","phase":"commentary","text":"Checking the paper"}}}"#,
                r#"{"method":"item/started","params":{"item":{"type":"webSearch","id":"w","query":""}}}"#,
                r#"{"method":"item/completed","params":{"item":{"type":"webSearch","id":"w","query":"pdf.js releases"}}}"#,
                r#"{"method":"item/started","params":{"item":{"type":"agentMessage","id":"a","phase":"final_answer","text":""}}}"#,
                r#"{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"It is "}}"#,
                r#"{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"5.0 [p. 2]."}}"#,
                r#"{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"a","phase":"final_answer","text":"It is 5.0 [p. 2]."}}}"#,
                r#"{"method":"thread/tokenUsage/updated","params":{}}"#,
                r#"{"method":"turn/completed","params":{"turn":{"status":"completed","error":null}}}"#,
            ],
        );
        assert_eq!(
            events,
            vec![
                ChatEvent::Status { text: "Checking the paper".into() },
                ChatEvent::Status { text: "Checking the paper".into() },
                ChatEvent::Status { text: "Searching the web…".into() },
                ChatEvent::Status { text: "Searching the web: pdf.js releases".into() },
                ChatEvent::Delta { text: "It is ".into() },
                ChatEvent::Delta { text: "5.0 [p. 2].".into() },
                ChatEvent::Done,
            ]
        );
        assert!(s.finished);
    }

    #[test]
    fn app_server_separates_answer_messages_and_repairs_missed_deltas() {
        let mut s = AppServerStream::default();
        let events = app(
            &mut s,
            &[
                r#"{"method":"item/agentMessage/delta","params":{"itemId":"a","delta":"First."}}"#,
                r#"{"method":"item/agentMessage/delta","params":{"itemId":"b","delta":"Sec"}}"#,
                r#"{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"b","text":"Second."}}}"#,
            ],
        );
        assert_eq!(
            events,
            vec![
                ChatEvent::Delta { text: "First.".into() },
                ChatEvent::Delta { text: "\n\nSec".into() },
                ChatEvent::Replace { text: "First.\n\nSecond.".into() },
            ]
        );
    }

    #[test]
    fn app_server_reports_failures_and_retries() {
        let mut s = AppServerStream::default();
        let events = app(
            &mut s,
            &[
                r#"{"method":"error","params":{"error":{"message":"overloaded"},"willRetry":true}}"#,
                r#"{"method":"turn/completed","params":{"turn":{"status":"failed","error":{"message":"401 Unauthorized"}}}}"#,
            ],
        );
        assert_eq!(events, vec![ChatEvent::Status { text: "Retrying…".into() }, error(CODEX_SIGN_IN, ErrorKind::SignIn)]);
        assert!(s.finished);
    }
}
