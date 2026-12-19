//! Long documents. A book is too long to send whole with every question, so Sidelight keeps its
//! text on disk and lets the model search it: Claude and Codex through a tool server that can
//! read only that one book (this app, started with `--book-server`), and API models through
//! excerpts found for each question.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// A book's text as the reader extracted it: one string per page, first page first.
#[derive(Serialize, Deserialize)]
pub struct BookText {
    pub title: String,
    pub pages: Vec<String>,
}

/// Books kept at most; the ones used longest ago go first.
const KEEP: usize = 40;

/// Where a book's text is kept: `<dir>/<id>.json`. None for an id that isn't a plain name.
pub fn path_of(dir: &Path, id: &str) -> Option<PathBuf> {
    let plain = !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    plain.then(|| dir.join(format!("{id}.json")))
}

/// Saves a book's text, unless the same text is already there.
pub fn store(dir: &Path, id: &str, book: &BookText) -> Result<PathBuf, String> {
    let path = path_of(dir, id).ok_or("Not a book id.")?;
    if let Ok(old) = load(&path)
        && old.pages == book.pages
        && old.title == book.title
    {
        // Touch it, so it counts as used.
        let _ = std::fs::File::options().append(true).open(&path).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        return Ok(path);
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the books folder: {e}"))?;
    let json = serde_json::to_vec(book).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.part");
    std::fs::write(&tmp, json).and_then(|_| std::fs::rename(&tmp, &path)).map_err(|e| format!("Could not save the book's text: {e}"))?;
    prune(dir);
    Ok(path)
}

pub fn load(path: &Path) -> Result<BookText, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read the book's text: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("The book's text is damaged: {e}"))
}

fn prune(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut books: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if books.len() <= KEEP {
        return;
    }
    books.sort_by_key(|b| std::cmp::Reverse(b.0));
    for (_, path) in books.into_iter().skip(KEEP) {
        let _ = std::fs::remove_file(path);
    }
}

/// A book and its index, kept for the next question about it.
pub struct Loaded {
    pub book: BookText,
    pub index: Index,
}

static LAST: std::sync::Mutex<Option<(PathBuf, std::time::SystemTime, std::sync::Arc<Loaded>)>> = std::sync::Mutex::new(None);

/// Loads a book and indexes it, or reuses the last one if its file hasn't changed.
pub fn cached(path: &Path) -> Result<std::sync::Arc<Loaded>, String> {
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).map_err(|e| format!("Could not read the book's text: {e}"))?;
    if let Some((p, m, l)) = LAST.lock().unwrap().as_ref()
        && p == path
        && *m == modified
    {
        return Ok(l.clone());
    }
    let book = load(path)?;
    let index = Index::new(&book.pages);
    let loaded = std::sync::Arc::new(Loaded { book, index });
    *LAST.lock().unwrap() = Some((path.to_path_buf(), modified, loaded.clone()));
    Ok(loaded)
}

/// Passages for a question: the best pages not already sent, each cut to about 3,000 characters.
pub fn excerpts(path: &Path, sent: &std::collections::HashSet<usize>, question: &str) -> Vec<(usize, String)> {
    let Ok(l) = cached(path) else { return vec![] };
    l.index.search(question, 5, 3_000, &|i| sent.contains(&i)).into_iter().map(|f| (f.page, f.excerpt)).collect()
}

// --- Search --------------------------------------------------------------------------------

/// Lower case, without accents, ligatures split, so "cafe" finds "Café" and "fi" finds "ﬁ".
fn fold_char(c: char, out: &mut String) {
    for c in c.to_lowercase() {
        let s = match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => "a",
            'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => "c",
            'ď' | 'đ' => "d",
            'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => "e",
            'ĝ' | 'ğ' | 'ġ' | 'ģ' => "g",
            'ĥ' | 'ħ' => "h",
            'ì' | 'í' | 'î' | 'ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => "i",
            'ĵ' => "j",
            'ķ' => "k",
            'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => "l",
            'ñ' | 'ń' | 'ņ' | 'ň' => "n",
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ŏ' | 'ő' => "o",
            'ŕ' | 'ŗ' | 'ř' => "r",
            'ś' | 'ŝ' | 'ş' | 'š' | 'ș' => "s",
            'ţ' | 'ť' | 'ŧ' | 'ț' => "t",
            'ù' | 'ú' | 'û' | 'ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => "u",
            'ŵ' => "w",
            'ý' | 'ÿ' | 'ŷ' => "y",
            'ź' | 'ż' | 'ž' => "z",
            'ß' => "ss",
            'æ' => "ae",
            'œ' => "oe",
            'ﬀ' => "ff",
            'ﬁ' => "fi",
            'ﬂ' => "fl",
            'ﬃ' => "ffi",
            'ﬄ' => "ffl",
            'ﬅ' | 'ﬆ' => "st",
            '’' | '‘' | 'ʼ' => "'",
            c if c.is_whitespace() => " ",
            c => {
                out.push(c);
                continue;
            }
        };
        out.push_str(s);
    }
}

/// A page's text folded for searching, as chars, with the char of the original each came from.
/// Whitespace runs become one space, and a word hyphenated across lines is joined.
fn fold_page(text: &str) -> (Vec<char>, Vec<usize>) {
    let orig: Vec<char> = text.chars().collect();
    let mut out = Vec::with_capacity(orig.len());
    let mut from = Vec::with_capacity(orig.len());
    let mut buf = String::new();
    let mut i = 0;
    while i < orig.len() {
        let c = orig[i];
        // "infor-\nmation" is searched as "information".
        if (c == '-' || c == '‐') && orig.get(i + 1) == Some(&'\n') && orig.get(i + 2).is_some_and(|n| n.is_lowercase()) {
            i += 2;
            continue;
        }
        buf.clear();
        fold_char(c, &mut buf);
        for f in buf.chars() {
            if f == ' ' && (out.is_empty() || out.last() == Some(&' ')) {
                continue;
            }
            out.push(f);
            from.push(i);
        }
        i += 1;
    }
    (out, from)
}

fn tokens(folded: &[char]) -> impl Iterator<Item = (usize, String)> + '_ {
    let mut i = 0;
    std::iter::from_fn(move || {
        while i < folded.len() {
            while i < folded.len() && !folded[i].is_alphanumeric() {
                i += 1;
            }
            let start = i;
            while i < folded.len() && folded[i].is_alphanumeric() {
                i += 1;
            }
            if i > start {
                let word: String = folded[start..i.min(start + 40)].iter().collect();
                if word.chars().count() > 1 || word.chars().all(|c| c.is_ascii_digit()) {
                    return Some((start, word));
                }
            }
        }
        None
    })
}

struct Page {
    folded: Vec<char>,
    from: Vec<usize>,
    orig: Vec<char>,
    counts: HashMap<u32, u32>,
    len: u32,
}

/// Okapi BM25 over the book's pages.
pub struct Index {
    pages: Vec<Page>,
    terms: HashMap<String, u32>,
    /// How many pages each term is on.
    df: Vec<u32>,
    avg_len: f64,
}

#[derive(Debug, PartialEq)]
pub struct Found {
    /// Page index, from 0.
    pub page: usize,
    pub excerpt: String,
}

impl Index {
    pub fn new(pages: &[String]) -> Index {
        let mut terms: HashMap<String, u32> = HashMap::new();
        let mut df: Vec<u32> = Vec::new();
        let mut list = Vec::with_capacity(pages.len());
        for text in pages {
            let (folded, from) = fold_page(text);
            let mut counts: HashMap<u32, u32> = HashMap::new();
            let mut len = 0;
            for (_, w) in tokens(&folded) {
                let next = terms.len() as u32;
                let id = *terms.entry(w).or_insert(next);
                if id as usize == df.len() {
                    df.push(0);
                }
                let n = counts.entry(id).or_insert(0);
                if *n == 0 {
                    df[id as usize] += 1;
                }
                *n += 1;
                len += 1;
            }
            list.push(Page { folded, from, orig: text.chars().collect(), counts, len });
        }
        let total: u64 = list.iter().map(|p| p.len as u64).sum();
        let avg_len = if list.is_empty() { 1.0 } else { (total as f64 / list.len() as f64).max(1.0) };
        Index { pages: list, terms, df, avg_len }
    }

    pub fn len(&self) -> usize {
        self.pages.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pages.is_empty()
    }

    /// The best pages for `query`, best first. A page with the exact phrase ranks above one
    /// that only has its words.
    pub fn search(&self, query: &str, limit: usize, width: usize, skip: &dyn Fn(usize) -> bool) -> Vec<Found> {
        let (q, _) = fold_page(query);
        let words: Vec<String> = {
            let mut w: Vec<String> = tokens(&q).map(|(_, w)| w).collect();
            w.sort();
            w.dedup();
            w
        };
        let ids: Vec<(u32, f64)> = words
            .iter()
            .filter_map(|w| self.terms.get(w))
            .map(|&id| {
                let n = self.pages.len() as f64;
                let df = self.df[id as usize] as f64;
                (id, ((n - df + 0.5) / (df + 0.5) + 1.0).ln())
            })
            .collect();
        let phrase: Vec<char> = {
            let s: String = q.iter().collect();
            s.trim().chars().collect()
        };
        let (k1, b) = (1.2, 0.75);
        let mut scored: Vec<(f64, usize)> = self
            .pages
            .iter()
            .enumerate()
            .filter(|(i, _)| !skip(*i))
            .map(|(i, p)| {
                let mut score = 0.0;
                for &(id, idf) in &ids {
                    if let Some(&tf) = p.counts.get(&id) {
                        let tf = tf as f64;
                        score += idf * tf * (k1 + 1.0) / (tf + k1 * (1.0 - b + b * p.len as f64 / self.avg_len));
                    }
                }
                if phrase.len() > 2 && ids.len() > 1 && find(&p.folded, &phrase).is_some() {
                    score *= 2.0;
                }
                (score, i)
            })
            .filter(|(s, _)| *s > 0.0)
            .collect();
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        scored.truncate(limit);
        let rare: Vec<Vec<char>> = {
            let mut by_rarity: Vec<(u32, &String)> = words.iter().filter_map(|w| self.terms.get(w).map(|id| (self.df[*id as usize], w))).collect();
            by_rarity.sort();
            by_rarity.into_iter().map(|(_, w)| w.chars().collect()).collect()
        };
        scored.into_iter().map(|(_, i)| Found { page: i, excerpt: self.excerpt(i, &phrase, &rare, width) }).collect()
    }

    /// About `width` characters of a page around the phrase, or else its rarest word.
    fn excerpt(&self, i: usize, phrase: &[char], rare: &[Vec<char>], width: usize) -> String {
        let p = &self.pages[i];
        let at = find(&p.folded, phrase).or_else(|| rare.iter().find_map(|w| find_word(&p.folded, w))).unwrap_or(0);
        let centre = p.from.get(at).copied().unwrap_or(0);
        let start = centre.saturating_sub(width / 3);
        let end = (start + width).min(p.orig.len());
        let start = end.saturating_sub(width).min(start);
        let mut s: String = p.orig[start..end].iter().collect();
        s = s.split_whitespace().collect::<Vec<_>>().join(" ");
        format!("{}{s}{}", if start > 0 { "…" } else { "" }, if end < p.orig.len() { "…" } else { "" })
    }
}

fn find(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Where a whole word starts.
fn find_word(hay: &[char], word: &[char]) -> Option<usize> {
    let mut from = 0;
    while let Some(at) = find(&hay[from..], word).map(|a| a + from) {
        let before = at == 0 || !hay[at - 1].is_alphanumeric();
        let after = hay.get(at + word.len()).is_none_or(|c| !c.is_alphanumeric());
        if before && after {
            return Some(at);
        }
        from = at + 1;
    }
    None
}

// --- What the tools answer -----------------------------------------------------------------

pub const SEARCH: &str = "search_book";
pub const READ: &str = "read_pages";

/// Pages and characters `read_pages` returns at most at once.
const READ_PAGES: usize = 10;
const READ_CHARS: usize = 45_000;

pub fn search_text(index: &Index, query: &str) -> String {
    if query.trim().is_empty() {
        return "Give some words to search for.".into();
    }
    let found = index.search(query, 8, 320, &|_| false);
    if found.is_empty() {
        return "No page matches. Try other words: a synonym, a name, or fewer words.".into();
    }
    let mut out = format!("Best matches first; read a page in full with {READ}.\n");
    for f in found {
        out.push_str(&format!("\n[Page {}] {}\n", f.page + 1, f.excerpt));
    }
    out
}

pub fn read_text(book: &BookText, first: i64, last: i64) -> String {
    let n = book.pages.len() as i64;
    if n == 0 {
        return "The book has no pages.".into();
    }
    let (a, b) = if first <= last { (first, last) } else { (last, first) };
    if b < 1 || a > n {
        return format!("The book has pages 1 to {n}.");
    }
    let (a, b) = (a.max(1) as usize, b.min(n) as usize);
    let mut out = String::new();
    for p in a..=b {
        let text = book.pages[p - 1].trim();
        let block = format!("[Page {p}]\n{}\n\n", if text.is_empty() { "(This page has no text.)" } else { text });
        if p > a && (p - a >= READ_PAGES || out.len() + block.len() > READ_CHARS) {
            out.push_str(&format!("(Stopped before page {p} to keep this short; read on from there with another call.)"));
            return out;
        }
        out.push_str(&block);
    }
    out.trim_end().to_string()
}

// --- The tool server -----------------------------------------------------------------------

fn tools() -> Value {
    json!([
        {
            "name": SEARCH,
            "description": "Search the whole book for words or a phrase. Returns the best-matching pages, each with a short excerpt. If nothing useful comes back, search again with other words: synonyms, names, key terms.",
            "inputSchema": {
                "type": "object",
                "properties": { "query": { "type": "string", "description": "Words or a phrase to look for." } },
                "required": ["query"]
            },
            "annotations": { "title": "Search the book", "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": READ,
            "description": "Read the full text of the book's pages from `first` to `last`, numbered as in the [Page N] markers. Returns at most 10 pages at a time.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "first": { "type": "integer", "description": "First page to read." },
                    "last": { "type": "integer", "description": "Last page to read." }
                },
                "required": ["first", "last"]
            },
            "annotations": { "title": "Read pages", "readOnlyHint": true, "openWorldHint": false }
        }
    ])
}

const VERSIONS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

/// Answers one JSON-RPC message from the model's app, or None for a notification.
fn handle(msg: &Value, book: &BookText, index: &Index) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let method = msg["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => {
            let asked = msg["params"]["protocolVersion"].as_str().unwrap_or_default();
            let version = if VERSIONS.contains(&asked) { asked } else { "2025-06-18" };
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "sidelight-book", "version": env!("CARGO_PKG_VERSION") },
                "instructions": format!("Search and read \"{}\", the book the person is reading.", book.title),
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tools() }),
        "tools/call" => {
            let args = &msg["params"]["arguments"];
            let text = match msg["params"]["name"].as_str() {
                Some(SEARCH) => search_text(index, args["query"].as_str().unwrap_or_default()),
                Some(READ) => {
                    let num = |v: &Value| v.as_i64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).unwrap_or(0);
                    read_text(book, num(&args["first"]), num(&args["last"]))
                }
                _ => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32602, "message": "Unknown tool." } })),
            };
            json!({ "content": [{ "type": "text", "text": text }], "isError": false })
        }
        _ => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Not supported." } })),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

/// Runs the tool server for the book at `path`, over stdin and stdout, until stdin closes.
/// The model's app starts it; it reads that one file and nothing else.
pub fn serve(path: &Path) -> i32 {
    let book = match load(path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let index = Index::new(&book.pages);
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        if let Some(reply) = handle(&msg, &book, &index)
            && writeln!(stdout, "{reply}").and_then(|_| stdout.flush()).is_err()
        {
            break;
        }
    }
    0
}

/// `sidelight --book-server <path>`: runs the tool server instead of the app. Returns the
/// exit code when started that way.
pub fn serve_if_asked() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != "--book-server" {
        return None;
    }
    let path = PathBuf::from(args.next()?);
    Some(serve(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn book() -> BookText {
        BookText {
            title: "Test".into(),
            pages: vec![
                "Chapter One\nThe Café opened at dawn. Coffee was served.".into(),
                "Nothing about drinks here, only the weather and the sea.".into(),
                "The Zorblax constant equals 417, as measured by Dr. Quill. The constant is infor-\nmation dense.".into(),
                "Another mention of the constant, without its name.".into(),
                "".into(),
            ],
        }
    }

    #[test]
    fn finds_words_without_accents_or_case() {
        let index = Index::new(&book().pages);
        let found = index.search("cafe", 5, 320, &|_| false);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].page, 0);
        assert!(found[0].excerpt.contains("Café"), "{}", found[0].excerpt);
    }

    #[test]
    fn ranks_the_page_with_the_phrase_first() {
        let index = Index::new(&book().pages);
        let found = index.search("Zorblax constant", 5, 320, &|_| false);
        assert_eq!(found.iter().map(|f| f.page).collect::<Vec<_>>(), vec![2, 3]);
        assert!(found[0].excerpt.contains("417"));
    }

    #[test]
    fn joins_words_hyphenated_across_lines() {
        let index = Index::new(&book().pages);
        assert_eq!(index.search("information", 5, 320, &|_| false)[0].page, 2);
    }

    #[test]
    fn skips_pages_already_sent() {
        let index = Index::new(&book().pages);
        let found = index.search("constant", 5, 320, &|p| p == 2);
        assert_eq!(found.iter().map(|f| f.page).collect::<Vec<_>>(), vec![3]);
    }

    #[test]
    fn reads_page_ranges_within_the_book() {
        let b = book();
        let text = read_text(&b, 2, 3);
        assert!(text.starts_with("[Page 2]\nNothing about drinks"));
        assert!(text.contains("[Page 3]\nThe Zorblax"));
        assert!(read_text(&b, 5, 9).contains("(This page has no text.)"));
        assert_eq!(read_text(&b, 9, 12), "The book has pages 1 to 5.");
        let many = BookText { title: "Long".into(), pages: (0..30).map(|i| format!("page {i}")).collect() };
        let text = read_text(&many, 1, 30);
        assert!(text.contains("[Page 10]") && !text.contains("[Page 11]"));
        assert!(text.ends_with("read on from there with another call.)"));
    }

    #[test]
    fn answers_the_tool_protocol() {
        let b = book();
        let index = Index::new(&b.pages);
        let init = handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-11-25" } }), &b, &index).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-11-25");
        assert!(handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), &b, &index).is_none());
        let list = handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }), &b, &index).unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 2);
        let call = json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": SEARCH, "arguments": { "query": "Zorblax" } } });
        let text = handle(&call, &b, &index).unwrap()["result"]["content"][0]["text"].as_str().unwrap().to_string();
        assert!(text.contains("[Page 3]") && text.contains("417"), "{text}");
        let read = json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": READ, "arguments": { "first": "1", "last": 1 } } });
        assert!(handle(&read, &b, &index).unwrap()["result"]["content"][0]["text"].as_str().unwrap().starts_with("[Page 1]"));
        let other = handle(&json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/read", "params": { "uri": "file:///etc/hostname" } }), &b, &index).unwrap();
        assert_eq!(other["error"]["code"], -32601);
    }

    #[test]
    fn stores_only_plain_ids() {
        let dir = std::env::temp_dir().join(format!("sidelight-books-{}", std::process::id()));
        assert!(path_of(&dir, "../etc/passwd").is_none());
        assert!(path_of(&dir, "").is_none());
        let path = store(&dir, "abc123", &book()).unwrap();
        assert_eq!(load(&path).unwrap().pages.len(), 5);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
