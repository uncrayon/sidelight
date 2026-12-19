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

/** A paper downloaded before from the same arXiv number, DOI or address. */
export const findBySource = (kind: string, ref: string) =>
  library.get().value.papers.find((p) => p.source.kind === kind && "ref" in p.source && p.source.ref === ref);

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
  // The text recognized on its scanned pages.
  if (inTauri()) await invoke("ocr_forget", { paper: entry.id }).catch(() => {});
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

/** What `fetch_paper` returns. */
export type Fetched =
  | { status: "ok"; path: string; fileName: string; title: string | null; kind: "arxiv" | "doi" | "url"; reference: string; url: string }
  | { status: "notFound"; message: string; page: string | null };

export function fetchPaper(input: string): Promise<Fetched> {
  if (!inTauri()) return Promise.reject(new Error("Opening papers from a link works in the desktop app."));
  return invoke<Fetched>("fetch_paper", { input });
}

/** Text that looks like something fetch_paper can open: an arXiv number or link, a DOI, or a web address. */
export const looksLikeLink = (s: string) =>
  /^\s*(arxiv:|doi:|10\.\d{3,}\/|https?:\/\/|www\.|\d{4}\.\d{4,5}(v\d+)?\s*$|[a-z-]+(\.[A-Z]{2})?\/\d{7})/i.test(s);
