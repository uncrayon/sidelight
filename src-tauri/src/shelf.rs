//! The library searched as one: every saved document's text (`texts/<id>.json`, see `book`) in a
//! single BM25 index, page by page. The start page searches it, API models get passages from it,
//! and Claude and Codex search and read it through a tool server (this app, started with
//! `--library-server`) that can read only the papers a chat may use.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::book::{self, BookText, Folded, Server};

/// A paper or book of the library, as the app describes it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct Paper {
    /// The document's fingerprint, which names its text.
    pub id: String,
    pub title: String,
    /// Where it came from, in words: "arXiv 1706.03762", or its file's name.
    #[serde(default)]
    pub source: String,
    /// An author's copy, which may differ from the published paper.
    #[serde(default)]
    pub preprint: bool,
}

impl Paper {
    /// What tools and citations call it: the start of its id.
    pub fn key(&self) -> &str {
        self.id.get(..KEY).unwrap_or(&self.id)
    }

    /// `1a2b3c4d "Attention Is All You Need"`, on one line.
    fn label(&self) -> String {
        let title = self.title.split_whitespace().collect::<Vec<_>>().join(" ").replace('"', "'");
        let title: String = title.chars().take(200).collect();
        format!("{} \"{title}\"{}", self.key(), if self.preprint { " (preprint)" } else { "" })
    }
}

const KEY: usize = 8;

/// The papers a chat may look in, as its tool server reads them. The app writes it again before
/// each question, so a paper added in the middle of a chat needs no new server.
#[derive(Serialize, Deserialize)]
pub struct Scope {
    /// The folder with the texts.
    pub texts: PathBuf,
    pub papers: Vec<Paper>,
}

pub fn write_scope(path: &Path, scope: &Scope) -> Result<(), String> {
    let save = || {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("part");
        std::fs::write(&tmp, serde_json::to_vec(scope)?)?;
        std::fs::rename(&tmp, path)
    };
    save().map_err(|e: std::io::Error| format!("Could not prepare the library for searching: {e}"))
}

pub fn read_scope(path: &Path) -> Result<Scope, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read the library: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("The library's list is damaged: {e}"))
}

/// The papers with a saved text, and when each was saved: what an index is good for.
fn saved(texts: &Path, papers: &[Paper]) -> Vec<(Paper, PathBuf, SystemTime)> {
    papers
        .iter()
        .filter_map(|p| {
            let path = book::path_of(texts, &p.id)?;
            let modified = std::fs::metadata(&path).and_then(|m| m.modified()).ok()?;
            Some((p.clone(), path, modified))
        })
        .collect()
}

/// Every page of a set of papers, indexed. The texts themselves stay on disk: an index is a
/// fraction of their size.
pub struct Shelf {
    papers: Vec<(Paper, PathBuf, SystemTime)>,
    /// Pages in each paper.
    counts: Vec<u32>,
    /// Whether a paper has no text at all: a scan that hasn't been recognized.
    empty: Vec<bool>,
    /// Which paper and page each indexed page is.
    pages: Vec<(u32, u32)>,
    lens: Vec<u32>,
    avg_len: f64,
    terms: HashMap<String, u32>,
    /// For each term, the pages it's on and how often.
    posts: Vec<Vec<(u32, u16)>>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Hit {
    /// The paper's id.
    pub paper: String,
    /// Page index, from 0.
    pub page: usize,
    pub excerpt: String,
}

/// Pages looked at closely for the exact phrase, and how many of one paper's a search shows.
const CLOSE: usize = 40;
const PER_PAPER: usize = 3;
/// Words a half-typed one may stand for.
const COMPLETIONS: usize = 12;

impl Shelf {
    pub fn new(texts: &Path, papers: &[Paper]) -> Shelf {
        let papers = saved(texts, papers);
        let mut s = Shelf { counts: vec![], empty: vec![], pages: vec![], lens: vec![], avg_len: 1.0, terms: HashMap::new(), posts: vec![], papers };
        for i in 0..s.papers.len() {
            let text = book::load(&s.papers[i].1).unwrap_or(BookText { title: String::new(), pages: vec![] });
            s.counts.push(text.pages.len() as u32);
            s.empty.push(text.pages.iter().all(|p| p.trim().is_empty()));
            for (n, page) in text.pages.iter().enumerate() {
                // The title counts with the first page: a scan's or a book's may not have it.
                let title = if n == 0 { format!("{}\n", s.papers[i].0.title) } else { String::new() };
                let (folded, _) = book::fold_page(&format!("{title}{page}"));
                let mut counts: HashMap<u32, u16> = HashMap::new();
                let mut len = 0;
                for (_, w) in book::tokens(&folded) {
                    let next = s.terms.len() as u32;
                    let id = *s.terms.entry(book::singular(w)).or_insert(next);
                    if id as usize == s.posts.len() {
                        s.posts.push(vec![]);
                    }
                    let tf = counts.entry(id).or_insert(0);
                    *tf = tf.saturating_add(1);
                    len += 1;
                }
                let at = s.pages.len() as u32;
                for (id, tf) in counts {
                    s.posts[id as usize].push((at, tf));
                }
                s.pages.push((i as u32, n as u32));
                s.lens.push(len);
            }
        }
        for p in &mut s.posts {
            p.shrink_to_fit();
        }
        let total: u64 = s.lens.iter().map(|&n| n as u64).sum();
        s.avg_len = (total as f64 / s.lens.len().max(1) as f64).max(1.0);
        s
    }

    /// The best pages for `query`, best first, at most `per_paper` from one paper; `width` is
    /// about how many characters of each to show.
    pub fn search(&self, query: &str, limit: usize, per_paper: usize, width: usize, only: Option<&str>) -> Vec<Hit> {
        self.find_pages(query, limit, per_paper, width, only, false)
    }

    /// The same for a search still being typed: its last word may be the start of one.
    pub fn search_typed(&self, query: &str, limit: usize, per_paper: usize, width: usize) -> Vec<Hit> {
        self.find_pages(query, limit, per_paper, width, None, true)
    }

    fn find_pages(&self, query: &str, limit: usize, per_paper: usize, width: usize, only: Option<&str>, typed: bool) -> Vec<Hit> {
        let (mut words, phrase) = book::query_parts(query);
        // The most common words that start the way the last one does.
        if typed
            && let Some((_, start)) = book::tokens(&phrase).last()
            && start.len() > 1
            && query.ends_with(char::is_alphanumeric)
        {
            let mut longer: Vec<(&String, usize)> = self.terms.iter().filter(|(t, _)| t.starts_with(&start)).map(|(t, &id)| (t, self.posts[id as usize].len())).collect();
            longer.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
            words.extend(longer.into_iter().take(COMPLETIONS).map(|(t, _)| t.clone()));
            words.sort();
            words.dedup();
        }
        let mut known: Vec<(&String, &Vec<(u32, u16)>)> = words.iter().filter_map(|w| Some((w, &self.posts[*self.terms.get(w)? as usize]))).collect();
        known.sort_by_key(|(_, p)| p.len());
        let mut scores: HashMap<u32, f64> = HashMap::new();
        for (_, posts) in &known {
            let idf = book::idf(self.pages.len(), posts.len());
            for &(at, tf) in posts.iter() {
                *scores.entry(at).or_insert(0.0) += book::bm25(idf, tf as u32, self.lens[at as usize], self.avg_len);
            }
        }
        let mut scored: Vec<(f64, u32)> = scores
            .into_iter()
            .filter(|(at, _)| only.is_none_or(|id| self.papers[self.pages[*at as usize].0 as usize].0.id == id))
            .map(|(at, s)| (s, at))
            .collect();
        let order = |a: &(f64, u32), b: &(f64, u32)| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1));
        scored.sort_by(order);
        scored.truncate(CLOSE.max(limit));

        // A page with the exact phrase ranks above one that only has its words.
        let mut texts: HashMap<u32, BookText> = HashMap::new();
        let mut close: Vec<(f64, u32, Folded)> = vec![];
        for (score, at) in scored {
            let (i, n) = self.pages[at as usize];
            let text = texts
                .entry(i)
                .or_insert_with(|| book::load(&self.papers[i as usize].1).unwrap_or(BookText { title: String::new(), pages: vec![] }));
            let folded = Folded::new(text.pages.get(n as usize).map_or("", |s| s.as_str()));
            let boost = if phrase.len() > 2 && known.len() > 1 && folded.has(&phrase) { 2.0 } else { 1.0 };
            close.push((score * boost, at, folded));
        }
        close.sort_by(|a, b| order(&(a.0, a.1), &(b.0, b.1)));

        let rare: Vec<String> = known.iter().map(|(w, _)| (*w).clone()).collect();
        let mut taken: HashMap<u32, usize> = HashMap::new();
        close
            .into_iter()
            .filter(|(_, at, _)| {
                let n = taken.entry(self.pages[*at as usize].0).or_insert(0);
                *n += 1;
                *n <= per_paper
            })
            .take(limit)
            .map(|(_, at, folded)| {
                let (i, n) = self.pages[at as usize];
                Hit { paper: self.papers[i as usize].0.id.clone(), page: n as usize, excerpt: folded.excerpt(&phrase, &rare, width) }
            })
            .collect()
    }

    fn find(&self, key: &str) -> Option<usize> {
        let key = key.trim().trim_start_matches("#lib-").trim_matches(['"', '\'', '`']);
        (key.len() >= 4).then(|| self.papers.iter().position(|(p, ..)| p.id.starts_with(key)))?
    }
}

static LAST: Mutex<Option<Arc<Shelf>>> = Mutex::new(None);

/// Indexes these papers, or reuses the last index if they and their texts haven't changed.
pub fn cached(texts: &Path, papers: &[Paper]) -> Arc<Shelf> {
    let now = saved(texts, papers);
    if let Some(s) = LAST.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        && s.papers == now
    {
        return s.clone();
    }
    let shelf = Arc::new(Shelf::new(texts, papers));
    *LAST.lock().unwrap_or_else(|e| e.into_inner()) = Some(shelf.clone());
    shelf
}

// --- Passages for models without tools -------------------------------------------------------

/// A paper to read closely goes whole up to this many characters, about 15,000 tokens.
const FOCUS_CHARS: usize = 60_000;

/// Library passages for a question, as text to put before it; empty when nothing matches. With
/// `focus`, they come from that paper alone: all of it when it's short, else its first page and
/// the best matches.
pub fn passages(texts: &Path, papers: &[Paper], question: &str, focus: Option<&str>) -> String {
    let block = |p: &Paper, page: usize, text: &str| format!("{} [Page {}]\n{}\n\n", p.label(), page + 1, text.replace("</library", "</ library").trim());
    if let Some(id) = focus {
        let Some(paper) = papers.iter().find(|p| p.id == id) else { return String::new() };
        let Some(text) = book::path_of(texts, id).and_then(|p| book::load(&p).ok()) else { return String::new() };
        if text.pages.iter().map(|p| p.len()).sum::<usize>() <= FOCUS_CHARS {
            return text.pages.iter().enumerate().map(|(i, t)| block(paper, i, t)).collect();
        }
        let shelf = Shelf::new(texts, std::slice::from_ref(paper));
        let mut hits = shelf.search(question, 10, 10, 3_000, None);
        hits.retain(|h| h.page != 0);
        hits.sort_by_key(|h| h.page);
        let first: String = text.pages.first().map(|t| t.chars().take(4_000).collect()).unwrap_or_default();
        return block(paper, 0, &first) + &hits.iter().map(|h| block(paper, h.page, &h.excerpt)).collect::<String>();
    }
    cached(texts, papers)
        .search(question, 6, 2, 2_000, None)
        .iter()
        .filter_map(|h| Some(block(papers.iter().find(|p| p.id == h.paper)?, h.page, &h.excerpt)))
        .collect()
}

// --- The tool server ---------------------------------------------------------------------------

pub const SEARCH: &str = "search_library";
pub const READ: &str = "read_paper";
pub const LIST: &str = "list_library";

/// Papers `list_library` names at most.
const LISTED: usize = 200;

fn tools() -> Value {
    json!([
        {
            "name": SEARCH,
            "description": "Search the person's library, the other papers and books they keep in Sidelight, for words or a phrase. Returns the best-matching pages, each with its paper's key, title and a short excerpt. It matches words, not meanings: if nothing useful comes back, search again with synonyms, names or key terms, in the language the papers are written in.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Words or a phrase to look for." },
                    "paper": { "type": "string", "description": "Optional: a paper's key, to search only that paper." }
                },
                "required": ["query"]
            },
            "annotations": { "title": "Search the library", "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": READ,
            "description": "Read the full text of pages `first` to `last` of one paper in the library. Returns at most 10 pages at a time.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "paper": { "type": "string", "description": "The paper's key, from the search results or the list." },
                    "first": { "type": "integer", "description": "First page to read." },
                    "last": { "type": "integer", "description": "Last page to read." }
                },
                "required": ["paper", "first", "last"]
            },
            "annotations": { "title": "Read a paper", "readOnlyHint": true, "openWorldHint": false }
        },
        {
            "name": LIST,
            "description": "List the papers and books in the library: key, title, pages and where each came from.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "title": "List the library", "readOnlyHint": true, "openWorldHint": false }
        }
    ])
}

fn search_text(shelf: &Shelf, query: &str, only: Option<&str>) -> String {
    if query.trim().is_empty() {
        return "Give some words to search for.".into();
    }
    let only = match only.filter(|k| !k.trim().is_empty()) {
        None => None,
        Some(key) => match shelf.find(key) {
            Some(i) => Some(shelf.papers[i].0.id.as_str()),
            None => return no_paper(key),
        },
    };
    let hits = shelf.search(query, 10, if only.is_some() { 10 } else { PER_PAPER }, 320, only);
    if hits.is_empty() {
        return format!("No page matches. Try other words: a synonym, a name, or fewer words. {LIST} shows what the library has.");
    }
    let mut out = format!("Best matches first; read a page in full with {READ}.\n");
    for h in hits {
        let Some((paper, ..)) = shelf.papers.iter().find(|(p, ..)| p.id == h.paper) else { continue };
        out.push_str(&format!("\n{} [Page {}] {}\n", paper.label(), h.page + 1, h.excerpt));
    }
    out
}

fn no_paper(key: &str) -> String {
    let key: String = key.chars().take(40).collect();
    format!("No paper in the library has the key {key}. {LIST} shows the keys.")
}

fn read_text(shelf: &Shelf, key: &str, first: i64, last: i64) -> String {
    let Some(i) = shelf.find(key) else { return no_paper(key) };
    let (paper, path, _) = &shelf.papers[i];
    match book::load(path) {
        Ok(text) => format!("{}, {} pages\n\n{}", paper.label(), text.pages.len(), book::read_pages(&text, first, last, "paper")),
        Err(e) => e,
    }
}

fn list_text(shelf: &Shelf, papers: &[Paper]) -> String {
    if papers.is_empty() {
        return "The library has no other papers.".into();
    }
    let mut out = String::new();
    for p in papers.iter().take(LISTED) {
        let about = match shelf.papers.iter().position(|(q, ..)| q.id == p.id) {
            Some(i) if shelf.empty[i] => format!("{} scanned pages with no text recognized yet", shelf.counts[i]),
            Some(i) => format!("{} pages", shelf.counts[i]),
            None => "its text can't be searched".into(),
        };
        out.push_str(&format!("{}, {about}{}\n", p.label(), if p.source.is_empty() { String::new() } else { format!(", {}", p.source) }));
    }
    if papers.len() > LISTED {
        out.push_str(&format!("(And {} more: search to find them.)", papers.len() - LISTED));
    }
    out.trim_end().to_string()
}

/// Runs the tool server for the papers listed in the file at `path`, reading the list again for
/// each call. The model's app starts it; it reads those papers' texts and nothing else.
fn serve(path: &Path) -> i32 {
    let call = |tool: &str, args: &Value| {
        let scope = match read_scope(path) {
            Ok(s) => s,
            Err(e) => return Some(e),
        };
        let shelf = cached(&scope.texts, &scope.papers);
        let text = |name: &str| args[name].as_str().unwrap_or_default();
        match tool {
            SEARCH => Some(search_text(&shelf, text("query"), args["paper"].as_str())),
            READ => Some(read_text(&shelf, text("paper"), book::number(&args["first"]).unwrap_or(0), book::number(&args["last"]).unwrap_or(0))),
            LIST => Some(list_text(&shelf, &scope.papers)),
            _ => None,
        }
    };
    let instructions = "Search and read the person's library: the other papers and books they keep in Sidelight.".into();
    Server { name: "sidelight-library", instructions, tools: tools(), call: &call }.run();
    0
}

/// `sidelight --library-server <path>`: runs the tool server instead of the app. Returns the
/// exit code when started that way.
pub fn serve_if_asked() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != "--library-server" {
        return None;
    }
    Some(serve(&PathBuf::from(args.next()?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn paper(id: &str, title: &str) -> Paper {
        Paper { id: id.into(), title: title.into(), source: "arXiv 1".into(), preprint: false }
    }

    fn library(name: &str) -> (Dir, Vec<Paper>) {
        let dir = std::env::temp_dir().join(format!("sidelight-shelf-{name}-{}", std::process::id()));
        let papers = vec![paper("aaaa1111ffff", "Limit cycles of quadratic systems"), paper("bbbb2222ffff", "A note on \"tides\"\nand moons"), paper("cccc3333ffff", "Never read")];
        let text = |pages: &[&str]| BookText { title: String::new(), pages: pages.iter().map(|s| s.to_string()).collect() };
        book::store(&dir, &papers[0].id, &text(&["We study planar systems.", "The Songling system has four limit cycles.", "Limit theorems and other cycles."])).unwrap();
        book::store(&dir, &papers[1].id, &text(&["Tides follow the Moon.", "Cycles of the tide repeat; the cycles have no limit.", "tide tide tide", "tide", "tide"])).unwrap();
        (Dir(dir), papers)
    }

    #[test]
    fn searches_every_paper_and_ranks_the_phrase_first() {
        let (dir, papers) = library("rank");
        let shelf = Shelf::new(&dir.0, &papers);
        let hits = shelf.search("limit cycles", 10, 3, 320, None);
        assert_eq!((hits[0].paper.as_str(), hits[0].page), ("aaaa1111ffff", 1));
        assert!(hits[0].excerpt.contains("four limit cycles"));
        assert!(hits.iter().any(|h| h.paper == "bbbb2222ffff"));
        // The title is searchable even when the page's text doesn't have it.
        assert_eq!(shelf.search("quadratic", 10, 3, 320, None), vec![Hit { paper: "aaaa1111ffff".into(), page: 0, excerpt: "We study planar systems.".into() }]);
        assert!(shelf.search("zorblax", 10, 3, 320, None).is_empty());
    }

    #[test]
    fn finds_words_as_they_are_typed() {
        let (dir, papers) = library("typed");
        let shelf = Shelf::new(&dir.0, &papers);
        assert_eq!(shelf.search_typed("songl", 10, 3, 320)[0].page, 1);
        assert!(shelf.search("songl", 10, 3, 320, None).is_empty());
        assert_eq!(shelf.search_typed("limit cycl", 10, 3, 320)[0].page, 1);
        // A finished word stands for itself.
        assert!(shelf.search_typed("songl ", 10, 3, 320).is_empty());
    }

    #[test]
    fn one_paper_cannot_fill_the_results() {
        let (dir, papers) = library("share");
        let shelf = Shelf::new(&dir.0, &papers);
        assert_eq!(shelf.search("tide", 10, 2, 320, None).len(), 2);
        // "Tides" counts too.
        assert_eq!(shelf.search("tide", 10, 10, 320, Some("bbbb2222ffff")).len(), 5);
        assert!(shelf.search("tide", 10, 10, 320, Some("aaaa1111ffff")).is_empty());
    }

    #[test]
    fn tools_answer_by_key() {
        let (dir, papers) = library("tools");
        let shelf = Shelf::new(&dir.0, &papers);
        let found = search_text(&shelf, "Songling", None);
        assert!(found.contains("aaaa1111 \"Limit cycles of quadratic systems\" [Page 2]"), "{found}");
        assert!(read_text(&shelf, "bbbb2222", 1, 1).starts_with("bbbb2222 \"A note on 'tides' and moons\", 5 pages\n\n[Page 1]\nTides"));
        assert!(read_text(&shelf, "zzzz9999", 1, 1).contains("No paper in the library"));
        assert!(search_text(&shelf, "tide", Some("zzzz9999")).contains("No paper in the library"));
        assert!(read_text(&shelf, "", 1, 1).contains("No paper"));
        let list = list_text(&shelf, &papers);
        assert!(list.contains("aaaa1111 \"Limit cycles of quadratic systems\", 3 pages, arXiv 1"), "{list}");
        assert!(list.contains("cccc3333 \"Never read\", its text can't be searched"), "{list}");
    }

    #[test]
    fn a_new_text_is_found_without_a_new_server() {
        let (dir, papers) = library("fresh");
        let scope = dir.0.join("scope").join("chat.json");
        write_scope(&scope, &Scope { texts: dir.0.clone(), papers: papers.clone() }).unwrap();
        let s = read_scope(&scope).unwrap();
        assert!(cached(&s.texts, &s.papers).search("zorblax", 5, 5, 320, None).is_empty());
        book::store(&dir.0, "cccc3333ffff", &BookText { title: String::new(), pages: vec!["Zorblax equals 417.".into()] }).unwrap();
        let s = read_scope(&scope).unwrap();
        assert_eq!(cached(&s.texts, &s.papers).search("zorblax", 5, 5, 320, None).len(), 1);
    }

    #[test]
    fn passages_come_from_the_library_or_from_one_paper() {
        let (dir, papers) = library("passages");
        let all = passages(&dir.0, &papers, "How many limit cycles?", None);
        assert!(all.contains("aaaa1111") && all.contains("[Page 2]\nThe Songling system"), "{all}");
        let one = passages(&dir.0, &papers, "How many limit cycles?", Some("bbbb2222ffff"));
        assert!(!one.contains("aaaa1111") && one.contains("[Page 5]"), "{one}");
        assert_eq!(passages(&dir.0, &papers, "zorblax", None), "");
        assert_eq!(passages(&dir.0, &papers, "x", Some("cccc3333ffff")), "");
    }

    /// How long a large library takes. Run with:
    /// cargo test --release --lib -- --ignored indexes_a_large_library --nocapture
    #[test]
    #[ignore]
    fn indexes_a_large_library() {
        let dir = Dir(std::env::temp_dir().join(format!("sidelight-shelf-large-{}", std::process::id())));
        // 300 papers of 20 pages and 5 books of 600: words drawn from a vocabulary with a long tail.
        let mut seed = 7u64;
        let mut next = move || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as f64 / (1u64 << 31) as f64
        };
        let mut papers = vec![];
        let mut chars = 0;
        for i in 0..305 {
            let id = format!("{i:08x}{}", "0".repeat(32));
            let n = if i < 300 { 20 } else { 600 };
            let pages: Vec<String> = (0..n).map(|_| (0..550).map(|_| format!("w{}", (60_000f64.powf(next())) as u32)).collect::<Vec<_>>().join(" ")).collect();
            chars += pages.iter().map(|p| p.len()).sum::<usize>();
            book::store(&dir.0, &id, &BookText { title: String::new(), pages }).unwrap();
            papers.push(paper(&id, "Large"));
        }
        let t = std::time::Instant::now();
        let shelf = Shelf::new(&dir.0, &papers);
        let built = t.elapsed();
        let posts: usize = shelf.posts.iter().map(|p| p.capacity() * 8).sum();
        let t = std::time::Instant::now();
        let hits = shelf.search("w12 w3000 w41000 w7", 10, 3, 320, None).len();
        println!("{} pages, {:.1} MB of text: indexed in {built:?}, index about {:.1} MB, search {:?} ({hits} hits)", shelf.pages.len(), chars as f64 / 1e6, posts as f64 / 1e6, t.elapsed());
    }
}
