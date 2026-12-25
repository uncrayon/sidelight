//! Sidelight's own files, kept in the app's data folder:
//! - `library/*.json`: the list of papers, each paper's notes and chats, and the flashcards.
//!   The web side reads and writes them whole; this side only checks names and saves safely.
//! - `papers/*.pdf`: papers downloaded from arXiv, a DOI or a web address.
//! - `texts/*.json`: every paper's text, for searching the library (see `shelf`).

use std::io::{ErrorKind as IoKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use reqwest::{Client, Url};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::shelf::{Hit, Paper};

pub struct Library {
    dir: PathBuf,
}

impl Library {
    pub fn new(data_dir: PathBuf) -> Library {
        Library { dir: data_dir }
    }

    fn doc_path(&self, name: &str) -> Result<PathBuf, String> {
        let ok = !name.is_empty() && name.len() <= 80 && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !ok {
            return Err("Bad document name.".into());
        }
        Ok(self.dir.join("library").join(format!("{name}.json")))
    }

    fn papers_dir(&self) -> PathBuf {
        self.dir.join("papers")
    }

    fn texts_dir(&self) -> PathBuf {
        texts_dir(&self.dir)
    }
}

pub fn texts_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("texts")
}

/// One save at a time, so two quick saves of a document can't trip over each other.
static WRITING: Mutex<()> = Mutex::new(());

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())
}

/// Writes beside the file, then swaps it in: a crash mid-save leaves the old file whole.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn read_doc(path: &Path) -> Result<Option<Value>, String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == IoKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
    };
    match serde_json::from_slice(&bytes) {
        Ok(v) => Ok(Some(v)),
        Err(_) => {
            // Keep a damaged file aside rather than letting the next save replace it.
            let _ = std::fs::rename(path, path.with_extension(format!("damaged-{}.json", now_secs())));
            Ok(None)
        }
    }
}

/// A saved document, or nothing if it doesn't exist yet.
#[tauri::command]
pub async fn doc_read(lib: State<'_, Library>, name: String) -> Result<Option<Value>, String> {
    let path = lib.doc_path(&name)?;
    blocking(move || read_doc(&path)).await?
}

#[tauri::command]
pub async fn doc_write(lib: State<'_, Library>, name: String, value: Value) -> Result<(), String> {
    let path = lib.doc_path(&name)?;
    let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    blocking(move || {
        let _one_at_a_time = WRITING.lock().unwrap_or_else(|e| e.into_inner());
        write_atomic(&path, &bytes)
    })
    .await?
    .map_err(|e| format!("Could not save: {e}"))
}

#[tauri::command]
pub async fn doc_delete(lib: State<'_, Library>, name: String) -> Result<(), String> {
    let path = lib.doc_path(&name)?;
    blocking(move || match std::fs::remove_file(&path) {
        Err(e) if e.kind() != IoKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    })
    .await?
}

/// Saves a paper's text, one string per page, so the library's search and the models find it.
#[tauri::command]
pub async fn text_store(lib: State<'_, Library>, id: String, title: String, pages: Vec<String>) -> Result<(), String> {
    let dir = lib.texts_dir();
    blocking(move || crate::book::store(&dir, &id, &crate::book::BookText { title, pages }).map(|_| ())).await?
}

/// The papers whose text is saved, by id.
#[tauri::command]
pub async fn text_list(lib: State<'_, Library>) -> Result<Vec<String>, String> {
    let dir = lib.texts_dir();
    blocking(move || {
        let files = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path());
        files.filter(|p| p.extension().is_some_and(|x| x == "json")).filter_map(|p| Some(p.file_stem()?.to_str()?.to_string())).collect()
    })
    .await
}

#[tauri::command]
pub async fn text_forget(lib: State<'_, Library>, id: String) -> Result<(), String> {
    let path = crate::book::path_of(&lib.texts_dir(), &id).ok_or("Bad paper id.")?;
    blocking(move || match std::fs::remove_file(&path) {
        Err(e) if e.kind() != IoKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    })
    .await?
}

/// Searches these papers' texts: the best pages, each with a short excerpt.
#[tauri::command]
pub async fn library_search(lib: State<'_, Library>, query: String, papers: Vec<Paper>) -> Result<Vec<Hit>, String> {
    let dir = lib.texts_dir();
    blocking(move || crate::shelf::cached(&dir, &papers).search_typed(&query, 30, 3, 180)).await
}

/// Deletes a downloaded paper. Files outside the downloads folder are left alone.
#[tauri::command]
pub async fn paper_file_delete(lib: State<'_, Library>, path: String) -> Result<(), String> {
    let dir = lib.papers_dir();
    blocking(move || {
        let (Ok(dir), Ok(file)) = (dir.canonicalize(), Path::new(&path).canonicalize()) else {
            return Ok(());
        };
        if file.starts_with(&dir) && file.extension().is_some_and(|e| e == "pdf") {
            std::fs::remove_file(file).map_err(|e| e.to_string())
        } else {
            Ok(())
        }
    })
    .await?
}

/// Asks where to save an export, then writes it. Returns where it went, or nothing if the
/// person cancelled. The dialog runs here so the web side never picks a path to write.
#[tauri::command]
pub async fn export_file(app: AppHandle, file_name: String, contents: String, kind: String) -> Result<Option<String>, String> {
    let (label, ext) = if kind == "anki" { ("Text for Anki", "txt") } else { ("Markdown", "md") };
    let mut name: String = file_name.chars().filter(|c| !c.is_control() && !"/\\:*?\"<>|".contains(*c)).take(120).collect();
    if name.trim().is_empty() {
        name = "Sidelight".into();
    }
    if !name.to_ascii_lowercase().ends_with(&format!(".{ext}")) {
        name = format!("{}.{ext}", name.trim());
    }
    blocking(move || {
        let Some(path) = app.dialog().file().set_title("Export").set_file_name(name).add_filter(label, &[ext]).blocking_save_file() else {
            return Ok(None);
        };
        let path = path.into_path().map_err(|e| e.to_string())?;
        std::fs::write(&path, contents).map_err(|e| format!("Could not save the file: {e}"))?;
        Ok(Some(path.display().to_string()))
    })
    .await?
}

// ---------------------------------------------------------------------------------------------
// Opening a paper from a link

#[derive(Debug, PartialEq)]
enum Link {
    Arxiv(String),
    Doi(String),
    Web(Url),
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    (s.len() >= prefix.len() && s.is_char_boundary(prefix.len()) && s[..prefix.len()].eq_ignore_ascii_case(prefix)).then(|| &s[prefix.len()..])
}

/// Splits a trailing version: "2401.12345v2" is ("2401.12345", "v2").
fn split_version(s: &str) -> (&str, &str) {
    if let Some(i) = s.rfind('v') {
        let (base, v) = s.split_at(i);
        if v.len() > 1 && v[1..].bytes().all(|c| c.is_ascii_digit()) && base.bytes().last().is_some_and(|c| c.is_ascii_digit()) {
            return (base, v);
        }
    }
    (s, "")
}

/// An arXiv identifier, new style ("2401.12345v2") or old ("hep-th/9901001", "math.GT/0309136").
fn arxiv_id(s: &str) -> Option<String> {
    let (base, version) = split_version(s.trim());
    let digits = |t: &str, n: std::ops::RangeInclusive<usize>| n.contains(&t.len()) && t.bytes().all(|c| c.is_ascii_digit());
    let ok = if let Some((archive, number)) = base.split_once('/') {
        let name = archive.split('.').next().unwrap_or("");
        !name.is_empty()
            && archive.len() <= 20
            && name.bytes().all(|c| c.is_ascii_lowercase() || c == b'-')
            && archive.bytes().all(|c| c.is_ascii_alphabetic() || c == b'.' || c == b'-')
            && digits(number, 7..=7)
    } else if let Some((yymm, number)) = base.split_once('.') {
        digits(yymm, 4..=4) && digits(number, 4..=5)
    } else {
        false
    };
    ok.then(|| format!("{base}{version}"))
}

fn doi_link(s: &str) -> Option<Link> {
    let doi = s.trim().trim_end_matches(['.', ',', ';']);
    let ok = doi.starts_with("10.") && doi.contains('/') && doi.len() < 300 && !doi.chars().any(|c| c.is_whitespace() || c.is_control());
    if !ok {
        return None;
    }
    // arXiv's own DOIs: 10.48550/arXiv.2401.12345
    if let Some(id) = strip_prefix_ci(doi, "10.48550/arxiv.").and_then(arxiv_id) {
        return Some(Link::Arxiv(id));
    }
    Some(Link::Doi(doi.to_string()))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len()
            && let (Some(hi), Some(lo)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The first arXiv identifier among a path's parts; an old one ("hep-th/9901001") takes two.
fn arxiv_in_path(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    (0..parts.len()).find_map(|i| {
        let part = parts[i].trim_end_matches(".pdf");
        arxiv_id(part).or_else(|| arxiv_id(&format!("{part}/{}", parts.get(i + 1)?.trim_end_matches(".pdf"))))
    })
}

/// What the person pasted: an arXiv or alphaXiv link or number, a DOI, or a web address.
fn parse_link(input: &str) -> Option<Link> {
    let s = input.trim().trim_matches(|c| c == '<' || c == '>' || c == '"' || c == '\'').trim();
    if s.is_empty() {
        return None;
    }
    if let Some(rest) = strip_prefix_ci(s, "arxiv:") {
        return arxiv_id(rest).map(Link::Arxiv);
    }
    if let Some(rest) = strip_prefix_ci(s, "doi:") {
        return doi_link(rest);
    }
    if let Some(id) = arxiv_id(s) {
        return Some(Link::Arxiv(id));
    }
    if s.starts_with("10.") {
        return doi_link(s);
    }
    let lower = s.to_ascii_lowercase();
    let text = if lower.starts_with("http://") || lower.starts_with("https://") {
        s.to_string()
    } else if ["www.", "arxiv.org/", "alphaxiv.org/", "doi.org/", "dx.doi.org/", "openreview.net/"].iter().any(|p| lower.starts_with(p)) {
        format!("https://{s}")
    } else {
        return None;
    };
    let url = Url::parse(&text).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    let host = host.trim_start_matches("www.");
    if host == "arxiv.org" || host == "export.arxiv.org" {
        let path = url.path().trim_start_matches('/');
        if let Some((kind, rest)) = path.split_once('/')
            && matches!(kind, "abs" | "pdf" | "html" | "format")
                && let Some(id) = arxiv_id(rest.trim_end_matches('/').trim_end_matches(".pdf")) {
                    return Some(Link::Arxiv(id));
                }
    }
    // alphaXiv shows arXiv's papers under their arXiv numbers: /abs/…, /pdf/…, /overview/…, or
    // with a language first, /es/overview/….
    if host == "alphaxiv.org"
        && let Some(id) = arxiv_in_path(url.path()) {
            return Some(Link::Arxiv(id));
        }
    if (host == "doi.org" || host == "dx.doi.org")
        && let Some(link) = doi_link(&percent_decode(url.path().trim_start_matches('/'))) {
            return Some(link);
        }
    Some(Link::Web(url))
}

const MAX_PDF: usize = 200 * 1024 * 1024;
const MAX_HTML: usize = 4 * 1024 * 1024;

fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent(concat!("Sidelight/", env!("CARGO_PKG_VERSION"), " (paper reader; +https://github.com/uncrayon/sidelight)"))
        .connect_timeout(Duration::from_secs(15))
        // A site that goes quiet is given up on; a slow download that keeps coming isn't.
        .read_timeout(Duration::from_secs(25))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())
}

fn host_of(url: &Url) -> String {
    url.host_str().unwrap_or("the site").trim_start_matches("www.").to_string()
}

fn net_error(e: &reqwest::Error, url: &Url) -> String {
    let host = host_of(url);
    if e.is_timeout() {
        format!("{host} took too long to answer. Try again in a moment.")
    } else if e.is_connect() {
        format!("Couldn't connect to {host}. Check your internet connection.")
    } else {
        format!("Couldn't download from {host}: {e}")
    }
}

fn is_pdf(bytes: &[u8]) -> bool {
    bytes.windows(5).take(1024).any(|w| w == b"%PDF-")
}

enum Got {
    Pdf(Vec<u8>),
    Html { url: Url, text: String },
    /// Something else, or an error status: not a PDF, said in words.
    Other(String),
}

async fn get(client: &Client, url: Url) -> Result<Got, String> {
    let resp = client
        .get(url.clone())
        .header(ACCEPT, "application/pdf,text/html;q=0.9,*/*;q=0.5")
        .send()
        .await
        .map_err(|e| net_error(&e, &url))?;
    let status = resp.status();
    let at = resp.url().clone();
    if !status.is_success() {
        return Ok(Got::Other(format!("{} answered {status}.", host_of(&at))));
    }
    let ctype = resp.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    let html = ctype.contains("html");
    let mut body = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| net_error(&e, &at))?;
        body.extend_from_slice(&chunk);
        if html && body.len() > MAX_HTML {
            break; // the head, with its meta tags, is all that's needed
        }
        if body.len() > MAX_PDF {
            return Ok(Got::Other("The file is larger than 200 MB.".into()));
        }
    }
    if is_pdf(&body) {
        Ok(Got::Pdf(body))
    } else if html || body.trim_ascii_start().starts_with(b"<") {
        Ok(Got::Html { url: at, text: String::from_utf8_lossy(&body).into_owned() })
    } else {
        Ok(Got::Other(format!("{} didn't send a PDF.", host_of(&at))))
    }
}

fn html_unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest[..rest.len().min(12)].find(';') else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..end];
        let ch = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            e if e.starts_with("#x") || e.starts_with("#X") => u32::from_str_radix(&e[2..], 16).ok().and_then(char::from_u32),
            e if e.starts_with('#') => e[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The value of attribute `name` in one tag. `lower` is the tag in ASCII lower case, which
/// keeps byte offsets the same.
fn attr(tag: &str, lower: &str, name: &str) -> Option<String> {
    let mut from = 0;
    while let Some(i) = lower[from..].find(name) {
        let at = from + i;
        from = at + name.len();
        let boundary = at == 0 || lower.as_bytes()[at - 1].is_ascii_whitespace();
        let after = lower[from..].trim_start();
        if !boundary || !after.starts_with('=') {
            continue;
        }
        let value_at = lower.len() - after.len() + 1;
        let v = tag[value_at..].trim_start();
        let quote = v.chars().next()?;
        if quote == '"' || quote == '\'' {
            let close = v[1..].find(quote)?;
            return Some(v[1..1 + close].to_string());
        }
        let end = v.find(|c: char| c.is_whitespace() || c == '/').unwrap_or(v.len());
        return Some(v[..end].to_string());
    }
    None
}

/// The content of `<meta name="…">` (or property="…"), as scholarly pages publish
/// citation_pdf_url and citation_title for indexers.
fn meta_content(html: &str, name: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find("<meta") {
        let start = from + i;
        let end = lower[start..].find('>').map_or(lower.len(), |j| start + j);
        let (tag, tag_lower) = (&html[start..end], &lower[start..end]);
        let named = attr(tag, tag_lower, "name").or_else(|| attr(tag, tag_lower, "property"));
        if named.is_some_and(|n| n.eq_ignore_ascii_case(name))
            && let Some(c) = attr(tag, tag_lower, "content") {
                let c = html_unescape(c.trim());
                if !c.is_empty() {
                    return Some(c);
                }
            }
        from = end;
    }
    None
}

fn html_title(html: &str) -> Option<String> {
    meta_content(html, "citation_title").or_else(|| meta_content(html, "og:title")).or_else(|| {
        let lower = html.to_ascii_lowercase();
        let start = lower.find("<title")?;
        let open = lower[start..].find('>')? + start + 1;
        let close = lower[open..].find("</title")? + open;
        let t = html_unescape(&html[open..close]).split_whitespace().collect::<Vec<_>>().join(" ");
        (!t.is_empty()).then_some(t)
    })
}

/// A PDF at `url`, or at the PDF link its page publishes. Ok(Err(why)) means the site answered
/// without a PDF; Err means it couldn't be reached.
async fn try_pdf(client: &Client, url: Url) -> Result<Result<(Vec<u8>, Option<String>), String>, String> {
    let no_pdf = |url: &Url| format!("Sidelight couldn't find a PDF on {}.", host_of(url));
    match get(client, url).await? {
        Got::Pdf(bytes) => Ok(Ok((bytes, None))),
        Got::Other(why) => Ok(Err(why)),
        Got::Html { url, text } => {
            let title = html_title(&text);
            let Some(pdf) = meta_content(&text, "citation_pdf_url").and_then(|u| url.join(&u).ok()) else {
                return Ok(Err(no_pdf(&url)));
            };
            match get(client, pdf).await? {
                Got::Pdf(bytes) => Ok(Ok((bytes, title))),
                Got::Other(why) => Ok(Err(why)),
                Got::Html { url, .. } => Ok(Err(no_pdf(&url))),
            }
        }
    }
}

async fn arxiv_title(client: &Client, id: &str) -> Option<String> {
    let url = Url::parse_with_params("https://export.arxiv.org/api/query", &[("id_list", id)]).ok()?;
    let text = client.get(url).send().await.ok()?.error_for_status().ok()?.text().await.ok()?;
    let entry = &text[text.find("<entry>")?..];
    let start = entry.find("<title>")? + "<title>".len();
    let end = entry[start..].find("</title>")? + start;
    let title = html_unescape(&entry[start..end].split_whitespace().collect::<Vec<_>>().join(" "));
    (!title.is_empty() && title != "Error").then_some(title)
}

/// arXiv's number for the paper with this title and author, if it's there.
async fn arxiv_by_title(client: &Client, title: &str, label: &str) -> Option<String> {
    let query = format!("ti:\"{}\"", words_of(title).join(" "));
    let url = Url::parse_with_params("https://export.arxiv.org/api/query", &[("search_query", query.as_str()), ("max_results", "5")]).ok()?;
    let text = client.get(url).send().await.ok()?.error_for_status().ok()?.text().await.ok()?;
    arxiv_entry(&text, title, label)
}

/// The number of the entry with this title and author in arXiv's reply.
fn arxiv_entry(feed: &str, title: &str, label: &str) -> Option<String> {
    let inner = |entry: &str, tag: &str| {
        let start = entry.find(&format!("<{tag}>"))? + tag.len() + 2;
        let end = entry[start..].find(&format!("</{tag}>"))? + start;
        Some(html_unescape(&entry[start..end]))
    };
    feed.split("<entry>").skip(1).find_map(|entry| {
        let authors: Vec<String> = entry.split("<author>").skip(1).filter_map(|a| inner(a, "name")).collect();
        (alike(&inner(entry, "title")?, title, SAME) && has_author(label, &authors)).then_some(())?;
        let id = inner(entry, "id")?;
        arxiv_in_path(Url::parse(id.trim()).ok()?.path())
    })
}

/// What OpenAlex, an open index of papers, knows about one.
#[derive(Default, Debug)]
struct Work {
    title: Option<String>,
    doi: Option<String>,
    year: Option<i64>,
    authors: Vec<String>,
    /// Where a free copy may be, best first, and whether it's a preprint.
    copies: Vec<(Url, bool)>,
    summary: Option<String>,
}

const WORK_FIELDS: &str = "title,doi,publication_year,authorships,best_oa_location,locations,open_access,abstract_inverted_index";

fn read_work(work: &Value) -> Work {
    let text = |v: &Value| v.as_str().map(|s| s.split_whitespace().collect::<Vec<_>>().join(" ")).filter(|s| !s.is_empty());
    let mut copies: Vec<(Url, bool)> = Vec::new();
    let mut add = |v: &Value, location: &Value| {
        if let Some(u) = v.as_str().and_then(|s| Url::parse(s).ok())
            && !copies.iter().any(|(known, _)| *known == u) {
                copies.push((u, location["version"] == "submittedVersion"));
            }
    };
    let best = &work["best_oa_location"];
    add(&best["pdf_url"], best);
    for loc in work["locations"].as_array().into_iter().flatten() {
        add(&loc["pdf_url"], loc);
    }
    add(&work["open_access"]["oa_url"], best);
    add(&best["landing_page_url"], best);
    copies.truncate(6);
    // The abstract comes as each word with its places.
    let mut placed: Vec<(u64, &str)> = work["abstract_inverted_index"]
        .as_object()
        .into_iter()
        .flatten()
        .flat_map(|(word, at)| at.as_array().into_iter().flatten().filter_map(move |n| Some((n.as_u64()?, word.as_str()))))
        .collect();
    placed.sort_unstable();
    let summary = placed.iter().map(|(_, w)| *w).collect::<Vec<_>>().join(" ");
    Work {
        title: text(&work["title"]),
        doi: work["doi"].as_str().map(|d| d.trim_start_matches("https://doi.org/").to_string()),
        year: work["publication_year"].as_i64(),
        authors: work["authorships"].as_array().into_iter().flatten().filter_map(|a| text(&a["author"]["display_name"])).collect(),
        copies,
        summary: (summary.len() > 80).then_some(summary),
    }
}

async fn openalex(client: &Client, filter: String) -> Vec<Work> {
    let Ok(url) = Url::parse_with_params("https://api.openalex.org/works", &[("filter", filter.as_str()), ("select", WORK_FIELDS), ("per-page", "8")]) else {
        return vec![];
    };
    let json: Option<Value> = async { client.get(url).send().await.ok()?.error_for_status().ok()?.json().await.ok() }.await;
    json.iter().flat_map(|j| j["results"].as_array().into_iter().flatten()).map(read_work).collect()
}

/// A text's words, in lower case and without accents or punctuation.
fn words_of(s: &str) -> Vec<String> {
    let (folded, _) = crate::book::fold_page(s);
    crate::book::tokens(&folded).map(|(_, w)| w).collect()
}

/// Titles that share this much of their words are the same paper's; an indexer's title may
/// lack a word or have its math written another way.
const SAME: f64 = 0.85;
/// A number that leads to a title sharing less than this is another paper's.
const RELATED: f64 = 0.5;

fn alike(a: &str, b: &str, least: f64) -> bool {
    use std::collections::HashSet;
    let (a, b): (HashSet<String>, HashSet<String>) = (words_of(a).into_iter().collect(), words_of(b).into_iter().collect());
    let shared = a.intersection(&b).count();
    // A short title has no words to spare.
    let least = if a.len().min(b.len()) < 5 && least >= SAME { 1.0 } else { least };
    shared > 0 && shared as f64 >= least * a.union(&b).count() as f64
}

/// Whether one of the authors is in a citation's label, such as "Vaswani et al. 2017".
fn has_author(label: &str, authors: &[String]) -> bool {
    let known: Vec<String> = authors.iter().flat_map(|a| words_of(a)).collect();
    words_of(label).iter().any(|w| w.len() > 1 && !matches!(w.as_str(), "et" | "al" | "and" | "the") && w.parse::<u32>().is_err() && known.contains(w))
}

/// The work a citation means: its title, and its author where that can be told. Two papers may
/// share a short title, so one needs the author.
fn cited_work(works: Vec<Work>, title: &str, label: &str) -> Option<Work> {
    let year = words_of(label).iter().find_map(|w| w.get(..4)?.parse::<i64>().ok());
    let short = words_of(title).len() < 5;
    works
        .into_iter()
        .filter(|w| w.title.as_deref().is_some_and(|t| alike(t, title, SAME)))
        .filter(|w| has_author(label, &w.authors) || (!short && w.authors.is_empty()))
        .min_by_key(|w| match (year, w.year) {
            (Some(a), Some(b)) => (a - b).abs(),
            _ => 100,
        })
}

/// A name safe on every system, from any text.
fn safe_name(s: &str) -> String {
    let name: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' }).take(100).collect();
    name.trim_matches(['_', '.']).to_string()
}

/// FNV-1a: a short, stable tag for a web address.
fn fnv(s: &str) -> u32 {
    s.bytes().fold(0x811c9dc5u32, |h, b| (h ^ b as u32).wrapping_mul(0x01000193))
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Fetch {
    #[serde(rename_all = "camelCase")]
    Ok {
        path: String,
        file_name: String,
        title: Option<String>,
        /// arxiv, doi or url
        kind: &'static str,
        /// The arXiv identifier, the DOI, or the address.
        reference: String,
        /// The paper's page, for a browser.
        url: String,
        /// An author's copy, which may differ from the published paper.
        preprint: bool,
        doi: Option<String>,
    },
    /// Only a cited paper's abstract is free.
    Abstract { title: String, byline: String, text: String, page: Option<String> },
    /// No PDF could be downloaded; `page` is where the person can look themselves.
    NotFound { message: String, page: Option<String> },
}

async fn save(path: PathBuf, bytes: Vec<u8>) -> Result<String, String> {
    blocking(move || write_atomic(&path, &bytes).map(|_| path.to_string_lossy().into_owned()))
        .await?
        .map_err(|e| format!("Could not save the paper: {e}"))
}

async fn fetch_arxiv(client: &Client, dir: &Path, id: &str) -> Result<Fetch, String> {
    let page = format!("https://arxiv.org/abs/{id}");
    let file_name = format!("{}.pdf", id.replace('/', "_"));
    let path = dir.join(format!("arxiv-{file_name}"));
    let ok = |path: String, title: Option<String>| Fetch::Ok { path, file_name: file_name.clone(), title, kind: "arxiv", reference: id.to_string(), url: page.clone(), preprint: false, doi: None };
    if path.exists() {
        return Ok(ok(path.to_string_lossy().into_owned(), arxiv_title(client, id).await));
    }
    let pdf = Url::parse(&format!("https://arxiv.org/pdf/{id}")).map_err(|e| e.to_string())?;
    let (got, title) = tokio::join!(get(client, pdf), arxiv_title(client, id));
    match got? {
        Got::Pdf(bytes) => Ok(ok(save(path, bytes).await?, title)),
        Got::Html { .. } => Ok(Fetch::NotFound { message: format!("arXiv has no PDF for {id}."), page: Some(page) }),
        Got::Other(why) => Ok(Fetch::NotFound { message: format!("arXiv has no PDF for {id}. {why}"), page: Some(page) }),
    }
}

async fn fetch_doi(client: &Client, dir: &Path, doi: &str) -> Result<Fetch, String> {
    let work = openalex(client, format!("doi:{doi}")).await.into_iter().next().unwrap_or_default();
    fetch_work(client, dir, doi, work).await
}

/// Downloads the paper with this DOI from one of the free copies OpenAlex knows, or from its page.
async fn fetch_work(client: &Client, dir: &Path, doi: &str, work: Work) -> Result<Fetch, String> {
    let page = format!("https://doi.org/{doi}");
    let file_name = format!("{}.pdf", safe_name(doi));
    let path = dir.join(format!("doi-{file_name}"));
    // The copy's name says what it is, for when it's opened again from here.
    let author_copy = dir.join(format!("doi-preprint-{file_name}"));
    let ok = |path: String, title: Option<String>, preprint| Fetch::Ok {
        path,
        file_name: file_name.clone(),
        title,
        kind: "doi",
        reference: doi.to_string(),
        url: page.clone(),
        preprint,
        doi: Some(doi.to_string()),
    };
    for (path, preprint) in [(&path, false), (&author_copy, true)] {
        if path.exists() {
            return Ok(ok(path.to_string_lossy().into_owned(), work.title, preprint));
        }
    }
    let mut last_err = None;
    let mut answered = false;
    for (url, preprint) in work.copies.into_iter().chain(Url::parse(&page).ok().map(|u| (u, false))) {
        match try_pdf(client, url).await {
            Ok(Ok((bytes, page_title))) => {
                let to = if preprint { author_copy } else { path };
                return Ok(ok(save(to, bytes).await?, work.title.or(page_title), preprint));
            }
            Ok(Err(_)) => answered = true,
            Err(e) => last_err = Some(e),
        }
    }
    match last_err {
        Some(e) if !answered => Err(e),
        _ => Ok(Fetch::NotFound {
            message: "Couldn't find a free PDF of this paper. Its publisher's page may let you download it.".into(),
            page: Some(page),
        }),
    }
}

/// Looks for a free, legal copy of a cited paper: by the number its reference gives, then by its
/// title. When there's none, its abstract, if that is free.
async fn fetch_cited_from(client: &Client, dir: &Path, title: &str, label: &str, link: &str) -> Result<Fetch, String> {
    let mut work = None;
    match parse_link(link) {
        // A number that belongs to another paper is a slip of the model's: go by the title.
        Some(Link::Arxiv(id)) if arxiv_title(client, &id).await.is_none_or(|t| alike(&t, title, RELATED)) => {
            return fetch_arxiv(client, dir, &id).await;
        }
        Some(Link::Doi(doi)) => {
            let found = openalex(client, format!("doi:{doi}")).await.into_iter().next();
            work = match found {
                Some(w) => w.title.as_deref().is_none_or(|t| alike(t, title, RELATED)).then_some(w),
                None => Some(Work { doi: Some(doi), ..Work::default() }),
            };
        }
        _ => {}
    }
    if work.is_none() {
        let words = words_of(title).join(" ");
        if words.is_empty() {
            return Ok(Fetch::NotFound { message: "The reference has no title to look for.".into(), page: None });
        }
        work = cited_work(openalex(client, format!("title.search:{words}")).await, title, label);
    }
    let mut failed = Fetch::NotFound { message: "Couldn't find this paper. It may be listed under another title.".into(), page: None };
    let mut about = None;
    if let Some(mut w) = work {
        about = w.summary.take().map(|text| (w.title.clone().unwrap_or_else(|| title.to_string()), byline(&w), text));
        match w.doi.clone().and_then(|d| doi_link(&d)) {
            Some(Link::Arxiv(id)) => return fetch_arxiv(client, dir, &id).await,
            Some(Link::Doi(doi)) => match fetch_work(client, dir, &doi, w).await? {
                got @ Fetch::Ok { .. } => return Ok(got),
                other => failed = other,
            },
            _ => {
                for (url, preprint) in w.copies {
                    if let Ok(Fetch::Ok { path, file_name, title: named, kind, reference, url, doi, .. }) = fetch_web(client, dir, url).await {
                        return Ok(Fetch::Ok { path, file_name, title: w.title.or(named), kind, reference, url, preprint, doi });
                    }
                }
            }
        }
    }
    // arXiv may have it where the index doesn't say so.
    if let Some(id) = arxiv_by_title(client, title, label).await
        && let Fetch::Ok { path, file_name, title, kind, reference, url, .. } = fetch_arxiv(client, dir, &id).await?
    {
        let doi = match &failed {
            Fetch::NotFound { page: Some(p), .. } => p.strip_prefix("https://doi.org/").map(str::to_string),
            _ => None,
        };
        return Ok(Fetch::Ok { path, file_name, title, kind, reference, url, preprint: doi.is_some(), doi });
    }
    Ok(match (about, failed) {
        (Some((title, byline, text)), Fetch::NotFound { page, .. }) => Fetch::Abstract { title, byline, text, page },
        (_, failed) => failed,
    })
}

/// "Zbigniew Galias, Warwick Tucker (2021)"
fn byline(w: &Work) -> String {
    let mut names = w.authors.iter().take(4).cloned().collect::<Vec<_>>().join(", ");
    if w.authors.len() > 4 {
        names.push_str(" and others");
    }
    match w.year {
        Some(y) => format!("{names} ({y})").trim().to_string(),
        None => names,
    }
}

/// OpenReview's forum pages keep the PDF at /pdf?id=…
fn openreview_pdf(url: &Url) -> Option<Url> {
    let host = url.host_str()?.trim_start_matches("www.");
    if host != "openreview.net" || url.path() != "/forum" {
        return None;
    }
    let id = url.query_pairs().find(|(k, _)| k == "id")?.1.into_owned();
    Url::parse_with_params("https://openreview.net/pdf", &[("id", id)]).ok()
}

async fn fetch_web(client: &Client, dir: &Path, url: Url) -> Result<Fetch, String> {
    let url = openreview_pdf(&url).unwrap_or(url);
    let page = url.to_string();
    let last = url.path_segments().and_then(|mut s| s.next_back()).filter(|s| !s.is_empty()).map(percent_decode);
    let stem = last.as_deref().map(|s| s.trim_end_matches(".pdf").to_string()).unwrap_or_else(|| host_of(&url));
    let file_name = format!("{}.pdf", safe_name(&stem));
    let path = dir.join(format!("web-{:08x}-{file_name}", fnv(&page)));
    let ok = |path: String, title: Option<String>| Fetch::Ok { path, file_name: file_name.clone(), title, kind: "url", reference: page.clone(), url: page.clone(), preprint: false, doi: None };
    if path.exists() {
        return Ok(ok(path.to_string_lossy().into_owned(), None));
    }
    match try_pdf(client, url).await? {
        Ok((bytes, title)) => Ok(ok(save(path, bytes).await?, title)),
        Err(why) => Ok(Fetch::NotFound { message: why, page: Some(page) }),
    }
}

/// Downloads the paper behind an arXiv link or number, a DOI, or a web address, into the
/// app's papers folder. A paper downloaded before is opened from there.
#[tauri::command]
pub async fn fetch_paper(lib: State<'_, Library>, input: String) -> Result<Fetch, String> {
    let link = parse_link(&input).ok_or("Paste an arXiv or alphaXiv link, an arXiv number, a DOI, or the address of a PDF.")?;
    let dir = lib.papers_dir();
    let client = client()?;
    match link {
        Link::Arxiv(id) => fetch_arxiv(&client, &dir, &id).await,
        Link::Doi(doi) => fetch_doi(&client, &dir, &doi).await,
        Link::Web(url) => fetch_web(&client, &dir, url).await,
    }
}

/// Gets a paper the open one cites, when the reader asks for it.
#[tauri::command]
pub async fn fetch_cited(lib: State<'_, Library>, title: String, label: String, link: String) -> Result<Fetch, String> {
    fetch_cited_from(&client()?, &lib.papers_dir(), &title, &label, &link).await
}

/// What a link or number names, for telling whether the library has it already.
#[tauri::command]
pub fn paper_link(input: String) -> Option<(&'static str, String)> {
    match parse_link(&input)? {
        Link::Arxiv(id) => Some(("arxiv", id)),
        Link::Doi(doi) => Some(("doi", doi)),
        Link::Web(url) => Some(("url", url.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_titles_apart() {
        assert!(alike("The Songling system has exactly four limit cycles", "The Songling System has Exactly Four Limit Cycles.", SAME));
        assert!(alike("Poincaré's “last” theorem", "Poincare's last theorem", SAME));
        assert!(!alike("Attention Is All You Need", "Attention Is All You Need In Speech Separation", SAME));
        assert!(!alike("Deep learning", "Deep reinforcement learning", SAME));
        assert!(alike("Attention is all you need", "Attention Is All You Need (NeurIPS 2017)", RELATED));
        assert!(!alike("Attention is all you need", "Denoising diffusion probabilistic models", RELATED));
        assert!(!alike("", "", RELATED));
    }

    #[test]
    fn picks_the_cited_work_by_author() {
        let work = |title: &str, author: &str, year| Work { title: Some(title.into()), authors: vec![author.into()], year: Some(year), ..Work::default() };
        let works = || vec![work("Attention Is All You Need", "John Mark Bishop", 2025), work("Attention Is All You Need", "Ashish Vaswani", 2017), work("Attention Is All You Need In Speech", "Cem Subakan", 2021)];
        assert_eq!(cited_work(works(), "Attention is all you need", "Vaswani et al. 2017").unwrap().year, Some(2017));
        assert_eq!(cited_work(works(), "Attention is all you need", "Bishop 2025").unwrap().year, Some(2025));
        assert!(cited_work(works(), "Attention is all you need", "Hinton 2017").is_none());
        assert!(has_author("Poincaré & Sørensen 1901", &["Henri Poincare".into()]));
    }

    #[test]
    fn reads_an_openalex_work() {
        let w = read_work(&serde_json::json!({
            "title": "A  title", "doi": "https://doi.org/10.1/x", "publication_year": 2020,
            "authorships": [{ "author": { "display_name": "Ana Ruiz" } }],
            "best_oa_location": { "pdf_url": "https://arxiv.org/pdf/2001.00001", "version": "submittedVersion", "landing_page_url": "https://arxiv.org/abs/2001.00001" },
            "locations": [{ "pdf_url": "https://j.org/a.pdf", "version": "publishedVersion" }, { "pdf_url": null }],
            "abstract_inverted_index": { "again,": [3], "We": [0], "prove": [1, 4], "it": [2, 5], "carefully": [6], "enough": [7], "for": [8], "everyone": [9], "who": [10], "reads": [11], "the": [12], "whole": [13], "argument.": [14] }
        }));
        assert_eq!(w.title.as_deref(), Some("A title"));
        assert_eq!(w.doi.as_deref(), Some("10.1/x"));
        assert_eq!(w.copies.iter().map(|(u, p)| (u.as_str(), *p)).collect::<Vec<_>>(), [("https://arxiv.org/pdf/2001.00001", true), ("https://j.org/a.pdf", false), ("https://arxiv.org/abs/2001.00001", true)]);
        assert!(w.summary.as_deref().unwrap().starts_with("We prove it again, prove it carefully"));
        assert_eq!(byline(&w), "Ana Ruiz (2020)");
    }

    #[test]
    fn finds_the_arxiv_entry_with_the_title() {
        let feed = "<feed><title>q</title><entry><id>http://arxiv.org/abs/1111.11111v1</id><title>Something else entirely here</title></entry>\
            <entry><id>http://arxiv.org/abs/hep-th/9901001v2</id><title>Strings &amp;\n  branes in five short lectures</title>\
            <author><name>Ana Ruiz</name></author><author><name>Bo Li</name></author></entry></feed>";
        assert_eq!(arxiv_entry(feed, "Strings & branes in five short lectures", "Li & Ruiz 1999").as_deref(), Some("hep-th/9901001v2"));
        assert_eq!(arxiv_entry(feed, "Strings & branes in five short lectures", "LeCun 1999"), None);
        assert_eq!(arxiv_entry(feed, "Strings", "Ruiz 1999"), None);
    }

    /// Looks up real papers. Run with: cargo test --lib -- --ignored finds_cited_papers --nocapture
    #[test]
    #[ignore]
    fn finds_cited_papers() {
        let dir = std::env::temp_dir().join(format!("sidelight-cited-{}", now_secs()));
        let get = |title: &str, label: &str, link: &str| {
            let start = std::time::Instant::now();
            let got = tauri::async_runtime::block_on(async { fetch_cited_from(&client().unwrap(), &dir, title, label, link).await }).unwrap();
            println!("{label}, {:.1} s: {}", start.elapsed().as_secs_f32(), serde_json::to_string(&got).unwrap().chars().take(420).collect::<String>());
            got
        };
        // By its title alone, and with another paper's number.
        for link in ["#", "https://arxiv.org/abs/2006.11239"] {
            assert!(matches!(get("Attention Is All You Need", "Vaswani et al. 2017", link), Fetch::Ok { kind: "arxiv", reference, .. } if reference.starts_with("1706.03762")));
        }
        assert!(matches!(get("Deep learning", "LeCun et al. 2015", "https://doi.org/10.1038/nature14539"), Fetch::Ok { kind: "doi", .. } | Fetch::Abstract { .. } | Fetch::NotFound { page: Some(_), .. }));
        assert!(matches!(get("The Songling system has exactly four limit cycles", "Galias & Tucker 2022", "#"), Fetch::Ok { .. } | Fetch::Abstract { .. }));
        assert!(matches!(get("A paper that nobody ever wrote about zorblaxes", "Quill 1999", "#"), Fetch::NotFound { page: None, .. }));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn arxiv(s: &str) -> Option<Link> {
        Some(Link::Arxiv(s.into()))
    }

    #[test]
    fn reads_arxiv_links() {
        assert_eq!(parse_link("2401.12345"), arxiv("2401.12345"));
        assert_eq!(parse_link(" arXiv:2401.12345v3 "), arxiv("2401.12345v3"));
        assert_eq!(parse_link("https://arxiv.org/abs/1706.03762"), arxiv("1706.03762"));
        assert_eq!(parse_link("https://arxiv.org/pdf/1706.03762v7.pdf"), arxiv("1706.03762v7"));
        assert_eq!(parse_link("arxiv.org/html/2401.00001v1"), arxiv("2401.00001v1"));
        assert_eq!(parse_link("https://arxiv.org/abs/hep-th/9901001"), arxiv("hep-th/9901001"));
        assert_eq!(parse_link("math.GT/0309136"), arxiv("math.GT/0309136"));
        assert_eq!(parse_link("solv-int/9901001v2"), arxiv("solv-int/9901001v2"));
        assert_eq!(parse_link("https://doi.org/10.48550/arXiv.2401.12345"), arxiv("2401.12345"));
    }

    #[test]
    fn reads_alphaxiv_links_as_arxiv() {
        assert_eq!(parse_link("https://www.alphaxiv.org/abs/1706.03762"), arxiv("1706.03762"));
        assert_eq!(parse_link("https://alphaxiv.org/pdf/1706.03762v7"), arxiv("1706.03762v7"));
        assert_eq!(parse_link("alphaxiv.org/pdf/1706.03762v7.pdf"), arxiv("1706.03762v7"));
        assert_eq!(parse_link("https://www.alphaxiv.org/overview/2401.12345?tab=blog#top"), arxiv("2401.12345"));
        assert_eq!(parse_link("https://www.alphaxiv.org/es/overview/2401.12345v2"), arxiv("2401.12345v2"));
        assert_eq!(parse_link("https://www.alphaxiv.org/abs/hep-th/9901001"), arxiv("hep-th/9901001"));
        // Its other pages stay web pages, and look-alike sites aren't taken for it.
        assert!(matches!(parse_link("https://www.alphaxiv.org/explore"), Some(Link::Web(_))));
        assert!(matches!(parse_link("https://notalphaxiv.org/abs/1706.03762"), Some(Link::Web(_))));
    }

    #[test]
    fn reads_dois_and_addresses() {
        assert_eq!(parse_link("10.1038/nature14539"), Some(Link::Doi("10.1038/nature14539".into())));
        assert_eq!(parse_link("doi:10.1145/3442188.3445922."), Some(Link::Doi("10.1145/3442188.3445922".into())));
        assert_eq!(parse_link("https://doi.org/10.1016/j.amc.2021.126691"), Some(Link::Doi("10.1016/j.amc.2021.126691".into())));
        assert_eq!(parse_link("https://dx.doi.org/10.1000/a%3Cb%3E"), Some(Link::Doi("10.1000/a<b>".into())));
        assert!(matches!(parse_link("https://example.com/paper.pdf"), Some(Link::Web(_))));
        assert!(matches!(parse_link("www.example.com/a"), Some(Link::Web(_))));
        assert_eq!(parse_link("hello world"), None);
        assert_eq!(parse_link("1234.5"), None);
        assert_eq!(parse_link(""), None);
    }

    #[test]
    fn finds_citation_meta() {
        let html = r#"<html><head><META content="https://x.org/a.pdf?x=1&amp;y=2" NAME="citation_pdf_url" >
            <meta name='citation_title' content='A &quot;good&quot; paper'/><title>Ignored</title></head>"#;
        assert_eq!(meta_content(html, "citation_pdf_url").as_deref(), Some("https://x.org/a.pdf?x=1&y=2"));
        assert_eq!(html_title(html).as_deref(), Some("A \"good\" paper"));
        assert_eq!(html_title("<title>\n Plain  title </title>").as_deref(), Some("Plain title"));
        assert_eq!(meta_content(r#"<meta data-name="citation_pdf_url" content="x">"#, "citation_pdf_url"), None);
    }

    #[test]
    fn openreview_forum_to_pdf() {
        let u = Url::parse("https://openreview.net/forum?id=abc123").unwrap();
        assert_eq!(openreview_pdf(&u).unwrap().as_str(), "https://openreview.net/pdf?id=abc123");
    }

    #[test]
    fn unescapes() {
        assert_eq!(html_unescape("a &amp; b &#233; &#x41; &bogus; &"), "a & b é A &bogus; &");
    }

    /// Downloads a real paper. Run with: cargo test -- --ignored downloads_from_arxiv
    #[test]
    #[ignore]
    fn downloads_from_arxiv() {
        let dir = std::env::temp_dir().join(format!("sidelight-test-{}", now_secs()));
        let got = tauri::async_runtime::block_on(async { fetch_arxiv(&client().unwrap(), &dir, "1706.03762").await }).unwrap();
        let Fetch::Ok { path, title, .. } = got else { panic!("no PDF") };
        assert!(is_pdf(&std::fs::read(&path).unwrap()));
        assert_eq!(title.as_deref(), Some("Attention Is All You Need"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
