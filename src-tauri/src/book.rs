//! Documents' texts, kept in the app's data folder (`texts/<id>.json`), and long documents. A
//! book is too long to send whole with every question, so the model searches its text: Claude
//! and Codex through a tool server that can read only that one book (this app, started with
//! `--book-server`), and API models through excerpts found for each question. `shelf` searches
//! the whole library's texts together.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// A document's text as the reader extracted it: one string per page, first page first.
#[derive(Serialize, Deserialize)]
pub struct BookText {
    pub title: String,
    pub pages: Vec<String>,
}

/// Where a document's text is kept: `<dir>/<id>.json`. None for an id that isn't a plain name.
pub fn path_of(dir: &Path, id: &str) -> Option<PathBuf> {
    let plain = !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    plain.then(|| dir.join(format!("{id}.json")))
}

/// Saves a document's text, unless the same text is already there.
pub fn store(dir: &Path, id: &str, book: &BookText) -> Result<PathBuf, String> {
    let path = path_of(dir, id).ok_or("Not a book id.")?;
    if let Ok(old) = load(&path)
        && old.pages == book.pages
        && old.title == book.title
    {
        return Ok(path);
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the texts folder: {e}"))?;
    let json = serde_json::to_vec(book).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.part");
    std::fs::write(&tmp, json).and_then(|_| std::fs::rename(&tmp, &path)).map_err(|e| format!("Could not save the document's text: {e}"))?;
    Ok(path)
}

pub fn load(path: &Path) -> Result<BookText, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read the document's text: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("The document's text is damaged: {e}"))
}

/// A book and its index, kept for the next question about it.
pub struct Loaded {
    pub book: BookText,
    pub index: Index,
}

static LAST: std::sync::Mutex<Option<(PathBuf, std::time::SystemTime, std::sync::Arc<Loaded>)>> = std::sync::Mutex::new(None);

/// Loads a book and indexes it, or reuses the last one if its file hasn't changed.
pub fn cached(path: &Path) -> Result<std::sync::Arc<Loaded>, String> {
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).map_err(|e| format!("Could not read the document's text: {e}"))?;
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
pub(crate) fn fold_page(text: &str) -> (Vec<char>, Vec<usize>) {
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

pub(crate) fn tokens(folded: &[char]) -> impl Iterator<Item = (usize, String)> + '_ {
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

/// A page's text ready to look for words and phrases in.
pub(crate) struct Folded {
    folded: Vec<char>,
    from: Vec<usize>,
    orig: Vec<char>,
}

impl Folded {
    pub fn new(text: &str) -> Folded {
        let (folded, from) = fold_page(text);
        Folded { folded, from, orig: text.chars().collect() }
    }

    pub fn has(&self, phrase: &[char]) -> bool {
        find(&self.folded, phrase).is_some()
    }

    /// About `width` characters of the page around the phrase, or else its rarest word: `rare`
    /// has the words searched for as the index knows them, rarest first.
    pub fn excerpt(&self, phrase: &[char], rare: &[String], width: usize) -> String {
        let word = || {
            let mut best: Option<(usize, usize)> = None;
            for (at, w) in tokens(&self.folded) {
                let w = singular(w);
                if let Some(rank) = rare.iter().position(|r| *r == w)
                    && best.is_none_or(|(b, _)| rank < b)
                {
                    best = Some((rank, at));
                }
            }
            best.map(|(_, at)| at)
        };
        let at = find(&self.folded, phrase).or_else(word).unwrap_or(0);
        let centre = self.from.get(at).copied().unwrap_or(0);
        let start = centre.saturating_sub(width / 3);
        let end = (start + width).min(self.orig.len());
        let start = end.saturating_sub(width).min(start);
        let mut s: String = self.orig[start..end].iter().collect();
        s = s.split_whitespace().collect::<Vec<_>>().join(" ");
        format!("{}{s}{}", if start > 0 { "…" } else { "" }, if end < self.orig.len() { "…" } else { "" })
    }
}

/// A word as the index has it, without a plural ending, so "limit cycle" finds "limit cycles".
/// It only has to turn both into the same thing, in the index and in a search.
pub(crate) fn singular(mut w: String) -> String {
    if w.len() < 4 || !w.ends_with('s') || ["ss", "us", "is"].iter().any(|e| w.ends_with(e)) {
        return w;
    }
    w.pop();
    if w.len() > 4 && w.ends_with("ie") {
        w.truncate(w.len() - 2);
        w.push('y');
    }
    w
}

/// A search as typed: its words as the index has them, once each, and the whole of it as a phrase.
pub(crate) fn query_parts(query: &str) -> (Vec<String>, Vec<char>) {
    let (q, _) = fold_page(query);
    let mut words: Vec<String> = tokens(&q).map(|(_, w)| singular(w)).collect();
    words.sort();
    words.dedup();
    let s: String = q.iter().collect();
    (words, s.trim().chars().collect())
}

/// How much a word tells pages apart: `df` of `n` pages have it.
pub(crate) fn idf(n: usize, df: usize) -> f64 {
    let (n, df) = (n as f64, df as f64);
    ((n - df + 0.5) / (df + 0.5) + 1.0).ln()
}

/// A word's part of a page's BM25 score.
pub(crate) fn bm25(idf: f64, tf: u32, len: u32, avg_len: f64) -> f64 {
    let (k1, b) = (1.2, 0.75);
    let tf = tf as f64;
    idf * tf * (k1 + 1.0) / (tf + k1 * (1.0 - b + b * len as f64 / avg_len))
}

struct Page {
    text: Folded,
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
            let text = Folded::new(text);
            let mut counts: HashMap<u32, u32> = HashMap::new();
            let mut len = 0;
            for (_, w) in tokens(&text.folded) {
                let next = terms.len() as u32;
                let id = *terms.entry(singular(w)).or_insert(next);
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
            list.push(Page { text, counts, len });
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
        let (words, phrase) = query_parts(query);
        let ids: Vec<(u32, f64)> =
            words.iter().filter_map(|w| self.terms.get(w)).map(|&id| (id, idf(self.pages.len(), self.df[id as usize] as usize))).collect();
        let mut scored: Vec<(f64, usize)> = self
            .pages
            .iter()
            .enumerate()
            .filter(|(i, _)| !skip(*i))
            .map(|(i, p)| {
                let mut score = 0.0;
                for &(id, idf) in &ids {
                    if let Some(&tf) = p.counts.get(&id) {
                        score += bm25(idf, tf, p.len, self.avg_len);
                    }
                }
                if phrase.len() > 2 && ids.len() > 1 && p.text.has(&phrase) {
                    score *= 2.0;
                }
                (score, i)
            })
            .filter(|(s, _)| *s > 0.0)
            .collect();
        scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        scored.truncate(limit);
        let rare: Vec<String> = {
            let mut by_rarity: Vec<(u32, &String)> = words.iter().filter_map(|w| self.terms.get(w).map(|id| (self.df[*id as usize], w))).collect();
            by_rarity.sort();
            by_rarity.into_iter().map(|(_, w)| w.clone()).collect()
        };
        scored.into_iter().map(|(_, i)| Found { page: i, excerpt: self.pages[i].text.excerpt(&phrase, &rare, width) }).collect()
    }
}

fn find(hay: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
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
    read_pages(book, first, last, "book")
}

/// The pages from `first` to `last` with their markers; `noun` is what the document is called.
pub(crate) fn read_pages(book: &BookText, first: i64, last: i64, noun: &str) -> String {
    let n = book.pages.len() as i64;
    if n == 0 {
        return format!("The {noun} has no pages.");
    }
    let (a, b) = if first <= last { (first, last) } else { (last, first) };
    if b < 1 || a > n {
        return format!("The {noun} has pages 1 to {n}.");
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

/// A number the model gave, as a number or in quotes.
pub(crate) fn number(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

/// A small tool server: what it's called, what it says of itself, its tools, and what each
/// answers (None for a tool it doesn't have).
pub(crate) struct Server<'a> {
    pub name: &'a str,
    pub instructions: String,
    pub tools: Value,
    pub call: &'a dyn Fn(&str, &Value) -> Option<String>,
}

impl Server<'_> {
    /// Answers one JSON-RPC message from the model's app, or None for a notification.
    pub fn handle(&self, msg: &Value) -> Option<Value> {
        let id = msg.get("id")?.clone();
        let method = msg["method"].as_str().unwrap_or_default();
        let result = match method {
            "initialize" => {
                let asked = msg["params"]["protocolVersion"].as_str().unwrap_or_default();
                let version = if VERSIONS.contains(&asked) { asked } else { "2025-06-18" };
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": self.name, "version": env!("CARGO_PKG_VERSION") },
                    "instructions": self.instructions,
                })
            }
            "ping" => json!({}),
            "tools/list" => json!({ "tools": self.tools }),
            "tools/call" => {
                let name = msg["params"]["name"].as_str().unwrap_or_default();
                match (self.call)(name, &msg["params"]["arguments"]) {
                    Some(text) => json!({ "content": [{ "type": "text", "text": text }], "isError": false }),
                    None => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32602, "message": "Unknown tool." } })),
                }
            }
            _ => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Not supported." } })),
        };
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
    }

    /// Answers over stdin and stdout until stdin closes.
    pub fn run(&self) {
        let stdin = std::io::stdin();
        let mut stdout = std::io::stdout().lock();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(reply) = self.handle(&msg)
                && writeln!(stdout, "{reply}").and_then(|_| stdout.flush()).is_err()
            {
                break;
            }
        }
    }
}

fn answer(tool: &str, args: &Value, book: &BookText, index: &Index) -> Option<String> {
    match tool {
        SEARCH => Some(search_text(index, args["query"].as_str().unwrap_or_default())),
        READ => Some(read_text(book, number(&args["first"]).unwrap_or(0), number(&args["last"]).unwrap_or(0))),
        _ => None,
    }
}

fn about(book: &BookText) -> String {
    format!("Search and read \"{}\", the book the person is reading.", book.title)
}

/// Runs the tool server for the book at `path`. The model's app starts it; it reads that one
/// file and nothing else.
pub fn serve(path: &Path) -> i32 {
    let book = match load(path) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };
    let index = Index::new(&book.pages);
    Server { name: "sidelight-book", instructions: about(&book), tools: tools(), call: &|tool, args| answer(tool, args, &book, &index) }.run();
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
    fn finds_plurals_and_singulars() {
        let index = Index::new(&["Four limit cycles.".into(), "One theory, one box.".into(), "Class analysis of a radius".into()]);
        let pages = |q: &str| index.search(q, 5, 320, &|_| false).iter().map(|f| f.page).collect::<Vec<_>>();
        assert_eq!(pages("cycle"), [0]);
        assert_eq!(pages("theories"), [1]);
        assert_eq!(pages("class"), [2]);
        assert_eq!(pages("analysis"), [2]);
        let long = [format!("{} The cycles meet here. {}", "word ".repeat(200), "word ".repeat(200))];
        assert!(Index::new(&long).search("cycle", 1, 60, &|_| false)[0].excerpt.contains("cycles"));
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
        let call = |tool: &str, args: &Value| answer(tool, args, &b, &index);
        let server = Server { name: "sidelight-book", instructions: about(&b), tools: tools(), call: &call };
        let handle = |msg: &Value| server.handle(msg);
        let init = handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-11-25" } })).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-11-25");
        assert!(handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
        let list = handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).unwrap();
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 2);
        let call = json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": SEARCH, "arguments": { "query": "Zorblax" } } });
        let text = handle(&call).unwrap()["result"]["content"][0]["text"].as_str().unwrap().to_string();
        assert!(text.contains("[Page 3]") && text.contains("417"), "{text}");
        let read = json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": { "name": READ, "arguments": { "first": "1", "last": 1 } } });
        assert!(handle(&read).unwrap()["result"]["content"][0]["text"].as_str().unwrap().starts_with("[Page 1]"));
        let other = handle(&json!({ "jsonrpc": "2.0", "id": 5, "method": "resources/read", "params": { "uri": "file:///etc/hostname" } })).unwrap();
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
