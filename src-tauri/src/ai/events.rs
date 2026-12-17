//! What a running question reports back to the chat panel, and the parsers that turn each
//! provider's output into those events.

use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorKind {
    /// The command-line tool needs its owner to sign in again.
    SignIn,
    /// The API key is missing or was rejected.
    Key,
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
    match name {
        "WebSearch" | "web_search" => "Searching the web…".into(),
        "WebFetch" | "web_fetch" => "Reading a web page…".into(),
        other => format!("Using {other}…"),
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
                        vec![]
                    }
                    Some("content_block_start") => {
                        let block = &e["content_block"];
                        match block["type"].as_str() {
                            Some("tool_use" | "server_tool_use") => {
                                vec![status(tool_status(block["name"].as_str().unwrap_or("a tool")))]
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
    fn claude_streams_text_and_breaks_between_turns() {
        let mut s = ClaudeStream::default();
        let lines = [
            r#"{"type":"system","subtype":"init"}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Let me check."}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"WebSearch"}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"It is [p. 2]."}}}"#,
            r#"{"type":"result","is_error":false,"result":"Let me check.It is [p. 2]."}"#,
        ];
        let events: Vec<ChatEvent> = lines.iter().flat_map(|l| s.feed(l)).collect();
        assert_eq!(
            events,
            vec![
                ChatEvent::Delta { text: "Let me check.".into() },
                ChatEvent::Status { text: "Searching the web…".into() },
                ChatEvent::Delta { text: "\n\nIt is [p. 2].".into() },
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
}
