//! Sidelight's own files, kept in the app's data folder:
//! - `library/*.json`: the list of papers, each paper's notes and chats, and the flashcards.
//!   The web side reads and writes them whole; this side only checks names and saves safely.
//! - `papers/*.pdf`: papers downloaded from arXiv, a DOI or a web address.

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

/// What the person pasted: an arXiv link or number, a DOI, or a web address.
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
    } else if ["www.", "arxiv.org/", "doi.org/", "dx.doi.org/", "openreview.net/"].iter().any(|p| lower.starts_with(p)) {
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
        .user_agent(concat!("Sidelight/", env!("CARGO_PKG_VERSION"), " (paper reader; +https://github.com/uncrayon/smart-reader)"))
        .connect_timeout(Duration::from_secs(15))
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

/// Where OpenAlex knows a free copy of a paper may be, best first, and its title.
async fn openalex(client: &Client, doi: &str) -> (Vec<Url>, Option<String>) {
    let params = [("filter", format!("doi:{doi}")), ("select", "title,best_oa_location,locations,open_access".to_string())];
    let Ok(url) = Url::parse_with_params("https://api.openalex.org/works", &params) else {
        return (vec![], None);
    };
    let json: Option<Value> = async { client.get(url).send().await.ok()?.error_for_status().ok()?.json().await.ok() }.await;
    let Some(json) = json else {
        return (vec![], None);
    };
    let work = &json["results"][0];
    let title = work["title"].as_str().map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "));
    let mut urls: Vec<Url> = Vec::new();
    let mut add = |v: &Value| {
        if let Some(u) = v.as_str().and_then(|s| Url::parse(s).ok())
            && !urls.contains(&u) {
                urls.push(u);
            }
    };
    add(&work["best_oa_location"]["pdf_url"]);
    for loc in work["locations"].as_array().into_iter().flatten() {
        add(&loc["pdf_url"]);
    }
    add(&work["open_access"]["oa_url"]);
    add(&work["best_oa_location"]["landing_page_url"]);
    urls.truncate(6);
    (urls, title)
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
    },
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
    let ok = |path: String, title: Option<String>| Fetch::Ok { path, file_name: file_name.clone(), title, kind: "arxiv", reference: id.to_string(), url: page.clone() };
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
    let page = format!("https://doi.org/{doi}");
    let file_name = format!("{}.pdf", safe_name(doi));
    let path = dir.join(format!("doi-{file_name}"));
    let ok = |path: String, title: Option<String>| Fetch::Ok { path, file_name: file_name.clone(), title, kind: "doi", reference: doi.to_string(), url: page.clone() };
    let (candidates, title) = openalex(client, doi).await;
    if path.exists() {
        return Ok(ok(path.to_string_lossy().into_owned(), title));
    }
    let mut last_err = None;
    let mut answered = false;
    for url in candidates.into_iter().chain(Url::parse(&page).ok()) {
        match try_pdf(client, url).await {
            Ok(Ok((bytes, page_title))) => return Ok(ok(save(path, bytes).await?, title.or(page_title))),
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
    let ok = |path: String, title: Option<String>| Fetch::Ok { path, file_name: file_name.clone(), title, kind: "url", reference: page.clone(), url: page.clone() };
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
    let link = parse_link(&input).ok_or("Paste an arXiv link or number, a DOI, or the address of a PDF.")?;
    let dir = lib.papers_dir();
    let client = client()?;
    match link {
        Link::Arxiv(id) => fetch_arxiv(&client, &dir, &id).await,
        Link::Doi(doi) => fetch_doi(&client, &dir, &doi).await,
        Link::Web(url) => fetch_web(&client, &dir, url).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
