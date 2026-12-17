//! OpenAI-compatible chat APIs: Google AI Studio, OpenRouter, DeepSeek, or any endpoint the
//! person adds, a local model included.

use futures_util::StreamExt;
use serde_json::{Value, json};

use super::events::{ChatEvent, ErrorKind, SseStream, error};

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("SmartReader/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(20))
        .build()
        .expect("HTTP client")
}

fn url(base: &str, path: &str) -> String {
    format!("{}/{}", base.trim_end_matches('/'), path)
}

fn with_key(req: reqwest::RequestBuilder, key: Option<&str>) -> reqwest::RequestBuilder {
    match key {
        Some(k) => req.bearer_auth(k),
        None => req,
    }
}

/// Turns an error response into something a person can act on, without echoing headers.
async fn http_error(resp: reqwest::Response) -> ChatEvent {
    let status = resp.status();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let detail = body["error"]["message"]
        .as_str()
        .or(body["error"].as_str())
        .or(body["message"].as_str())
        .unwrap_or_else(|| status.canonical_reason().unwrap_or("error"))
        .chars()
        .take(300)
        .collect::<String>();
    match status.as_u16() {
        401 | 403 => error(format!("The provider rejected the API key: {detail}"), ErrorKind::Key),
        429 => error(format!("The provider's rate limit or quota was reached: {detail}"), ErrorKind::Other),
        _ => error(format!("The provider returned an error ({status}): {detail}"), ErrorKind::Other),
    }
}

pub async fn models(base: &str, key: Option<&str>) -> Result<Vec<String>, String> {
    let resp = with_key(client().get(url(base, "models")), key).send().await.map_err(|e| format!("Could not reach the provider: {e}"))?;
    if !resp.status().is_success() {
        return Err(match http_error(resp).await {
            ChatEvent::Error { message, .. } => message,
            _ => "The provider returned an error.".into(),
        });
    }
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut ids: Vec<String> = body["data"]
        .as_array()
        .map(|a| a.iter().filter_map(|m| m["id"].as_str()).map(|id| id.trim_start_matches("models/").to_string()).collect())
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

pub async fn ask(
    base: &str,
    key: Option<&str>,
    model: &str,
    messages: Vec<Value>,
    emit: &mut (dyn FnMut(ChatEvent) + Send),
) -> Result<(), ChatEvent> {
    let body = json!({ "model": model, "messages": messages, "stream": true });
    let resp = with_key(client().post(url(base, "chat/completions")), key)
        .header("X-Title", "Smart Reader")
        .json(&body)
        .send()
        .await
        .map_err(|e| error(format!("Could not reach the provider: {e}"), ErrorKind::Other))?;
    if !resp.status().is_success() {
        return Err(http_error(resp).await);
    }
    let mut parser = SseStream::default();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| error(format!("The connection dropped: {e}"), ErrorKind::Other))?;
        for event in parser.feed(&chunk) {
            emit(event);
        }
        if parser.finished {
            break;
        }
    }
    if !parser.finished {
        emit(ChatEvent::Done);
    }
    Ok(())
}
