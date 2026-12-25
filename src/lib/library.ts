import { invoke } from "@tauri-apps/api/core";
import { DocStore } from "./docs";
import { inTauri } from "./platform";

/**
 * Where a paper came from. Downloaded papers keep the copy Sidelight saved (`path`); in a
 * plain browser (development only) there is no copy, and `url` is fetched again.
 */
export type PaperSource =
  | { kind: "file"; path: string }
  | { kind: "arxiv" | "doi" | "url"; ref: string; url: string; path?: string };

export interface PaperEntry {
  /** A fingerprint of the PDF's bytes, so notes follow a file that moves or is renamed. */
  id: string;
  title: string;
  fileName: string;
  pages: number;
  source: PaperSource;
  addedAt: number;
  openedAt: number;
  /** Page index the reader was on, and the furthest reached. */
  lastPage: number;
  furthestPage: number;
  /** The first page, small, as a JPEG data URL. */
  cover?: string;
  /** Its arXiv number and DOI, when they're known apart from `source`: found on its first page. */
  arxiv?: string;
  doi?: string;
  /** An author's copy, which may differ from the published paper. */
  preprint?: boolean;
}

interface LibraryDoc {
  version: 1;
  papers: PaperEntry[];
}

function fix(raw: unknown): LibraryDoc {
  const papers = (raw as LibraryDoc)?.papers;
  return { version: 1, papers: Array.isArray(papers) ? papers.filter((p) => p && typeof p.id === "string" && p.source) : [] };
}

export const library = new DocStore<LibraryDoc>("library", () => ({ version: 1, papers: [] }), fix);

export const findPaper = (id: string) => library.get().value.papers.find((p) => p.id === id);

/** The library's paper with this address in its citations: the start of its id. */
export const findByKey = (key: string) => library.get().value.papers.find((p) => key.length >= 4 && p.id.startsWith(key));

/** "1706.03762v7" and "1706.03762" are the same paper. */
const arxivBase = (id: string) => id.trim().toLowerCase().replace(/v\d+$/, "");
const ARXIV_DOI = /^10\.48550\/arxiv\./i;

/** What a paper is known by: arXiv's number without its version, and its DOI, in lower case. */
function numbersOf(p: { source?: PaperSource; arxiv?: string; doi?: string }) {
  const ref = p.source && "ref" in p.source ? p.source.ref : "";
  const doi = (p.source?.kind === "doi" ? ref : p.doi)?.toLowerCase();
  const arxiv = p.source?.kind === "arxiv" ? ref : (p.arxiv ?? (doi && ARXIV_DOI.test(doi) ? doi.replace(ARXIV_DOI, "") : undefined));
  return { arxiv: arxiv && arxivBase(arxiv), doi };
}

const titleWords = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The library's copy of a paper, however it got there: by its arXiv number whatever the version,
 * then its DOI, its address, and last its title. A short title such as "Deep learning" may be
 * another paper's, so it doesn't count.
 */
export function matchPaper(ref: { kind?: string; ref?: string; title?: string }): PaperEntry | undefined {
  const papers = library.get().value.papers;
  if (ref.ref && ref.kind) {
    const want = numbersOf({ source: { kind: ref.kind, ref: ref.ref, url: "" } as PaperSource });
    const found =
      papers.find((p) => want.arxiv && numbersOf(p).arxiv === want.arxiv) ??
      papers.find((p) => want.doi && numbersOf(p).doi === want.doi) ??
      papers.find((p) => ref.kind === "url" && p.source.kind === "url" && p.source.ref === ref.ref);
    if (found) return found;
  }
  const words = titleWords(ref.title ?? "");
  if (words.length < 5) return undefined;
  const title = words.join(" ");
  return papers.find((p) => titleWords(p.title).join(" ") === title);
}

/** What a pasted link or number names; null when it's none of the kinds Sidelight opens. */
export async function linkOf(input: string): Promise<{ kind: string; ref: string } | null> {
  if (!inTauri()) return null;
  const got = await invoke<[string, string] | null>("paper_link", { input }).catch(() => null);
  return got && { kind: got[0], ref: got[1] };
}

/**
 * The numbers printed on a paper's first page, for telling later that a citation means it:
 * arXiv's stamp in the margin, and the DOI when it's the only one there.
 */
export function numbersOn(firstPage: string): { arxiv?: string; doi?: string } {
  const stamp = firstPage.match(/arXiv:\s*((?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?)\s*\[[a-z-]+(?:\.[A-Za-z-]+)?\]/);
  const dois = new Set((firstPage.match(/\b10\.\d{4,9}\/[^\s"<>]+/g) ?? []).map((d) => d.replace(/[.,;:)\]]+$/, "").toLowerCase()));
  return { ...(stamp ? { arxiv: stamp[1] } : {}), ...(dois.size === 1 ? { doi: [...dois][0] } : {}) };
}

/** Adds a paper or updates what's known about it. */
export function savePaper(entry: Pick<PaperEntry, "id"> & Partial<PaperEntry>) {
  library.update((doc) => {
    const i = doc.papers.findIndex((p) => p.id === entry.id);
    if (i < 0) {
      const now = Date.now();
      const fresh: PaperEntry = {
        title: "",
        fileName: "",
        pages: 0,
        source: { kind: "file", path: "" },
        addedAt: now,
        openedAt: now,
        lastPage: 0,
        furthestPage: 0,
        ...entry,
      };
      return { ...doc, papers: [fresh, ...doc.papers] };
    }
    const papers = doc.papers.slice();
    papers[i] = { ...papers[i], ...entry };
    return { ...doc, papers };
  });
}

export function recordPage(id: string, page: number) {
  library.update((doc) => {
    const i = doc.papers.findIndex((p) => p.id === id);
    const p = doc.papers[i];
    if (!p || p.lastPage === page) return doc;
    const papers = doc.papers.slice();
    papers[i] = { ...p, lastPage: page, furthestPage: Math.max(p.furthestPage, page) };
    return { ...doc, papers };
  });
}

/** Takes a paper off the list and deletes the copy Sidelight downloaded. Its notes and cards go separately. */
export async function forgetPaper(entry: PaperEntry) {
  library.update((doc) => ({ ...doc, papers: doc.papers.filter((p) => p.id !== entry.id) }));
  if (inTauri() && entry.source.kind !== "file" && entry.source.path) {
    await invoke("paper_file_delete", { path: entry.source.path }).catch(() => {});
  }
  if (!inTauri()) return;
  // The text recognized on its scanned pages, and the one kept for searching.
  await invoke("ocr_forget", { paper: entry.id }).catch(() => {});
  await invoke("text_forget", { id: entry.id }).catch(() => {});
}

/** "arXiv 1706.03762", "DOI 10.1038/…", "example.com", or the file name. */
export function sourceLabel(entry: PaperEntry): string {
  const s = entry.source;
  if (s.kind === "arxiv") return `arXiv ${s.ref}`;
  if (s.kind === "doi") return `DOI ${s.ref}`;
  if (s.kind === "url") {
    try {
      return new URL(s.url).hostname.replace(/^www\./, "");
    } catch {
      return s.url;
    }
  }
  return entry.fileName;
}

/** What `fetch_paper` and `fetch_cited` return; only the second gives an abstract. */
export type Fetched =
  | {
      status: "ok";
      path: string;
      fileName: string;
      title: string | null;
      kind: "arxiv" | "doi" | "url";
      reference: string;
      url: string;
      preprint: boolean;
      doi: string | null;
    }
  | { status: "abstract"; title: string; byline: string; text: string; page: string | null }
  | { status: "notFound"; message: string; page: string | null };

export function fetchPaper(input: string): Promise<Exclude<Fetched, { status: "abstract" }>> {
  if (!inTauri()) return Promise.reject(new Error("Opening papers from a link works in the desktop app."));
  return invoke("fetch_paper", { input });
}

/** Text that looks like something fetch_paper can open: an arXiv number or link, a DOI, or a web address. */
export const looksLikeLink = (s: string) =>
  /^\s*(arxiv:|doi:|10\.\d{3,}\/|https?:\/\/|www\.|\d{4}\.\d{4,5}(v\d+)?\s*$|[a-z-]+(\.[A-Z]{2})?\/\d{7})/i.test(s);
