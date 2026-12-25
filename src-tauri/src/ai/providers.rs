//! Which providers exist, what the person chose, and their API keys.
//!
//! Choices live in `ai.json` in the app's config folder. Keys live only in the system
//! keychain; the web side can save or remove one but never read it back, and sees only its
//! last four characters.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

pub const KEYCHAIN_SERVICE: &str = "io.github.uncrayon.sidelight";

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Claude,
    Codex,
    Api,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub base_url: Option<String>,
    /// Where to create a key.
    pub key_url: Option<String>,
    pub needs_key: bool,
    pub custom: bool,
    /// About how much paper text to send, in characters (roughly four per token).
    pub max_paper_chars: usize,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub needs_key: bool,
}

fn yes() -> bool {
    true
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub default_provider: Option<String>,
    /// Chosen model per provider; absent means the provider's own default.
    #[serde(default)]
    pub models: HashMap<String, String>,
    /// Chosen effort per provider (Claude and Codex); absent means the model's default.
    #[serde(default)]
    pub efforts: HashMap<String, String>,
    #[serde(default)]
    pub custom: Vec<CustomProvider>,
    /// Last four characters of each saved key, to show which key is set.
    #[serde(default)]
    pub key_hints: HashMap<String, String>,
    /// Let models search the web when the paper isn't enough.
    #[serde(default = "yes")]
    pub web: bool,
    /// Let models look in the rest of the library when the paper isn't enough. Claude and
    /// Codex only: they search when they need to, while an API model would get passages, and
    /// be billed for them, with every question.
    #[serde(default = "yes")]
    pub library: bool,
    /// Whether a model can see pictures, by `picture_key`: from its provider's list when it was
    /// chosen, or learned from asking it with one.
    #[serde(default)]
    pub pictures: HashMap<String, bool>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { default_provider: None, models: HashMap::new(), efforts: HashMap::new(), custom: vec![], key_hints: HashMap::new(), web: true, library: true, pictures: HashMap::new() }
    }
}

impl Settings {
    pub fn load(path: &PathBuf) -> Settings {
        std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub fn save(&self, path: &PathBuf) -> Result<(), String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(path, json).map_err(|e| format!("Could not save settings: {e}"))
    }

    pub fn providers(&self) -> Vec<Provider> {
        let api = |id: &str, name: &str, base: &str, key_url: &str, max: usize| Provider {
            id: id.into(),
            name: name.into(),
            kind: Kind::Api,
            base_url: Some(base.into()),
            key_url: Some(key_url.into()),
            needs_key: true,
            custom: false,
            max_paper_chars: max,
        };
        let cli = |id: &str, name: &str, kind: Kind, max: usize| Provider {
            id: id.into(),
            name: name.into(),
            kind,
            base_url: None,
            key_url: None,
            needs_key: false,
            custom: false,
            max_paper_chars: max,
        };
        let mut list = vec![
            cli("claude", "Claude", Kind::Claude, 600_000),
            cli("codex", "Codex", Kind::Codex, 600_000),
            api("aistudio", "Google AI Studio", "https://generativelanguage.googleapis.com/v1beta/openai", "https://aistudio.google.com/apikey", 600_000),
            api("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "https://openrouter.ai/settings/keys", 200_000),
            api("deepseek", "DeepSeek", "https://api.deepseek.com", "https://platform.deepseek.com/api_keys", 200_000),
        ];
        list.extend(self.custom.iter().map(|c| Provider {
            id: c.id.clone(),
            name: c.name.clone(),
            kind: Kind::Api,
            base_url: Some(c.base_url.clone()),
            key_url: None,
            needs_key: c.needs_key,
            custom: true,
            max_paper_chars: 100_000,
        }));
        list
    }

    pub fn provider(&self, id: &str) -> Option<Provider> {
        self.providers().into_iter().find(|p| p.id == id)
    }

    /// Whether the provider's model can see pictures; None when that isn't known yet.
    pub fn sees_pictures(&self, p: &Provider, model: Option<&str>, listed: &HashMap<String, bool>) -> Option<bool> {
        let told = |m: &str| {
            let key = picture_key(&p.id, m);
            self.pictures.get(&key).or(listed.get(&key)).copied()
        };
        match p.kind {
            Kind::Claude => Some(true),
            // Every model Codex lists reads pictures, unless its list says otherwise.
            Kind::Codex => Some(model.and_then(told).unwrap_or(true)),
            Kind::Api => {
                let m = model?;
                told(m).or_else(|| known_pictures(&p.id, m))
            }
        }
    }
}

pub fn picture_key(provider: &str, model: &str) -> String {
    format!("{provider} {model}")
}

/// What's known of a built-in provider's models before any is asked.
fn known_pictures(provider: &str, model: &str) -> Option<bool> {
    match provider {
        "aistudio" if model.starts_with("gemini") => Some(true),
        // DeepSeek's Flash model reads pictures; its Pro model doesn't (December 2026).
        "deepseek" if model.contains("flash") => Some(true),
        "deepseek" if model.contains("pro") => Some(false),
        _ => None,
    }
}

pub fn get_key(provider: &str) -> Option<String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, provider).ok()?.get_password().ok()
}

pub fn set_key(provider: &str, key: &str) -> Result<(), String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, provider)
        .and_then(|e| e.set_password(key))
        .map_err(|e| format!("Could not save the key in the system keychain: {e}"))
}

pub fn remove_key(provider: &str) -> Result<(), String> {
    match keyring::Entry::new(KEYCHAIN_SERVICE, provider).and_then(|e| e.delete_credential()) {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("Could not remove the key from the system keychain: {e}")),
    }
}

pub fn key_hint(key: &str) -> String {
    let tail: String = key.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    format!("…{tail}")
}

/// A provider id for a new custom endpoint, from its name.
pub fn custom_id(name: &str, taken: &[Provider]) -> String {
    let slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let base = format!("custom-{}", if slug.is_empty() { "provider".into() } else { slug });
    let mut id = base.clone();
    let mut n = 2;
    while taken.iter().any(|p| p.id == id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hint_shows_last_four() {
        assert_eq!(key_hint("sk-abcdef1234"), "…1234");
        assert_eq!(key_hint("ab"), "…ab");
    }

    #[test]
    fn custom_ids_are_unique_slugs() {
        let s = Settings::default();
        let mut list = s.providers();
        let a = custom_id("My Local Ollama!", &list);
        assert_eq!(a, "custom-my-local-ollama");
        list.push(Provider { id: a.clone(), ..list[0].clone() });
        assert_eq!(custom_id("my local ollama", &list), "custom-my-local-ollama-2");
    }
}
