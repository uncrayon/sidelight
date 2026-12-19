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

/// A model an API serves, and whether its list says it can see pictures.
pub struct ApiModel {
    pub id: String,
    pub pictures: Option<bool>,
}

pub async fn models(base: &str, key: Option<&str>) -> Result<Vec<ApiModel>, String> {
    let resp = with_key(client().get(url(base, "models")), key).send().await.map_err(|e| format!("Could not reach the provider: {e}"))?;
    if !resp.status().is_success() {
        return Err(match http_error(resp).await {
            ChatEvent::Error { message, .. } => message,
            _ => "The provider returned an error.".into(),
        });
    }
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(listed_models(&body))
}

/// The models in a `/models` answer. OpenRouter says which take pictures; most APIs don't.
fn listed_models(body: &Value) -> Vec<ApiModel> {
    let mut models: Vec<ApiModel> = body["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let id = m["id"].as_str()?.trim_start_matches("models/").to_string();
                    let inputs = m["architecture"]["input_modalities"].as_array().or(m["input_modalities"].as_array());
                    let pictures = inputs.map(|i| i.iter().any(|v| v == "image"));
                    Some(ApiModel { id, pictures })
                })
                .collect()
        })
        .unwrap_or_default();
    models.sort_by(|a, b| a.id.cmp(&b.id));
    models.dedup_by(|a, b| a.id == b.id);
    models
}

/// Whether an API's complaint is about the pictures: most say "image", some only that a
/// message's content had to be text.
fn about_pictures(message: &str) -> bool {
    let m = message.to_lowercase();
    ["image", "vision", "multimodal", "modalit", "picture", "expected `text`", "must be a string", "unknown variant"].iter().any(|w| m.contains(w))
}

pub async fn ask(
    base: &str,
    key: Option<&str>,
    model: &str,
    messages: Vec<Value>,
    pictures: bool,
    emit: &mut (dyn FnMut(ChatEvent) + Send),
) -> Result<(), ChatEvent> {
    let body = json!({ "model": model, "messages": messages, "stream": true });
    let resp = with_key(client().post(url(base, "chat/completions")), key)
        .header("X-Title", "Sidelight")
        .json(&body)
        .send()
        .await
        .map_err(|e| error(format!("Could not reach the provider: {e}"), ErrorKind::Other))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let e = http_error(resp).await;
        // Most often a model that only reads text.
        return Err(match e {
            ChatEvent::Error { message, kind } if pictures && status.is_client_error() && kind == ErrorKind::Other => {
                if about_pictures(&message) {
                    error(
                        format!("{model} can't see pictures. Retry to send only the text, or choose a model that can see them, like Claude or Codex.\n\n{message}"),
                        ErrorKind::Pictures,
                    )
                } else {
                    error(format!("{message}\n\nThis model may not see pictures. Choose one that does, or ask with Claude or Codex."), ErrorKind::Other)
                }
            }
            e => e,
        });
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_which_models_see_pictures() {
        let body = json!({ "data": [
            { "id": "b/text", "architecture": { "input_modalities": ["text"] } },
            { "id": "a/vision", "architecture": { "input_modalities": ["text", "image"] } },
            { "id": "models/c" },
        ] });
        let got: Vec<_> = listed_models(&body).into_iter().map(|m| (m.id, m.pictures)).collect();
        assert_eq!(got, [("a/vision".into(), Some(true)), ("b/text".into(), Some(false)), ("c".to_string(), None)]);
    }

    #[test]
    fn tells_complaints_about_pictures() {
        assert!(about_pictures("Failed to deserialize the JSON body: unknown variant `image_url`, expected `text`"));
        assert!(about_pictures("No endpoints found that support image input"));
        assert!(!about_pictures("This model's maximum context length is 65536 tokens."));
    }
}
