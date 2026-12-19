// Text recognition for scanned PDFs: each scanned page is drawn and sent to the app, which reads
// it with a model the reader downloads once (src-tauri/src/ocr). What it finds is saved, so each
// page is read once, and goes to ocrText.ts for search, selection and the chat.
import { Channel, invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { errorText } from "./ai";
import { inTauri } from "./platform";
import { scannedPages, type LoadedPaper, type PdfPaper } from "./document";
import { schedule } from "./renderQueue";
import { ocrLines, setOcrLines, type OcrLine } from "./ocrText";

export interface OcrStatus {
  installed: boolean;
  /** Bytes so far, while the models download. */
  downloading: number | null;
  /** Bytes of an interrupted download that can be carried on. */
  partial: number;
  size: number;
}

/** Development only: ?mockai in a plain browser answers from src/dev/mockAi.ts. */
const mocked = () => import.meta.env.DEV && !inTauri() && new URLSearchParams(location.search).has("mockai");
const mock = () => import("../dev/mockAi").then((m) => m.mockOcr);

export const ocr = {
  available: () => inTauri() || mocked(),
  status: (): Promise<OcrStatus> => (mocked() ? mock().then((m) => m.status()) : invoke("ocr_status")),
  install(onProgress: (bytes: number) => void): Promise<void> {
    if (mocked()) return mock().then((m) => m.install(onProgress));
    const channel = new Channel<number>();
    channel.onmessage = onProgress;
    return invoke("ocr_install", { onProgress: channel });
  },
  cancelInstall: (): Promise<void> => (mocked() ? mock().then((m) => m.cancelInstall()) : invoke("ocr_cancel_install")),
  remove: (): Promise<void> => (mocked() ? mock().then((m) => m.remove()) : invoke("ocr_remove")),
  page(paper: string, page: number, width: number, height: number, gray: Uint8Array): Promise<OcrLine[]> {
    if (mocked()) return mock().then((m) => m.page(page));
    const headers = { "x-paper": paper, "x-page": String(page), "x-width": String(width), "x-height": String(height) };
    return invoke("ocr_page", gray, { headers });
  },
  saved: (paper: string): Promise<{ page: number; lines: OcrLine[] }[]> => (mocked() ? mock().then((m) => m.saved()) : invoke("ocr_saved", { paper })),
  forget: (paper: string): Promise<void> => (mocked() ? Promise.resolve() : invoke("ocr_forget", { paper })),
  stop: (): Promise<void> => (mocked() ? Promise.resolve() : invoke("ocr_stop")),
};

export const MB = (bytes: number) => (bytes / 1e6).toFixed(1).replace(/\.0$/, "");

// ---- The models, shared by every reader tab and Settings ----------------------------------

interface Model {
  status: OcrStatus | null;
  error: string | null;
}
let model: Model = { status: null, error: null };
const modelListeners = new Set<() => void>();
const setModel = (change: Partial<Model>) => {
  model = { ...model, ...change };
  modelListeners.forEach((l) => l());
};
const subscribeModel = (l: () => void) => {
  modelListeners.add(l);
  return () => {
    modelListeners.delete(l);
  };
};

export const useOcrModel = () => useSyncExternalStore(subscribeModel, () => model);

export async function refreshOcr(): Promise<OcrStatus | null> {
  if (!ocr.available()) return null;
  const status = await ocr.status().catch(() => null);
  if (status) setModel({ status });
  if (status?.installed) kick();
  return status;
}

/** Downloads the models; once they are here, the open scans start being read. */
export async function downloadOcr() {
  const status = model.status ?? (await refreshOcr());
  if (!status || status.downloading !== null) return;
  setModel({ error: null, status: { ...status, downloading: status.partial } });
  try {
    await ocr.install((bytes) => setModel({ status: { ...(model.status ?? status), downloading: bytes } }));
    await refreshOcr();
    kick();
  } catch (e) {
    const cancelled = e === "cancelled";
    await refreshOcr();
    if (!cancelled) setModel({ error: errorText(e) });
  }
}

export async function cancelOcrDownload() {
  await ocr.cancelInstall().catch(() => {});
}

export async function removeOcr() {
  try {
    await ocr.remove();
  } catch (e) {
    setModel({ error: errorText(e) });
  }
  await refreshOcr();
}

// ---- Reading a document's scanned pages ---------------------------------------------------

/** Pages are drawn this many pixels on their longer side to be read: about 180 dpi for a letter page. */
const LONG_SIDE = 2000;

export interface Progress {
  /** Scanned pages in the document. */
  scanned: number;
  /** Of those, read. */
  done: number;
  /**
   * "reading" while pages are being read; "paused" when the reader stopped it; "idle" when
   * nothing is under way: all read, the models not here, or another tab reading.
   */
  state: "loading" | "idle" | "reading" | "paused" | "failed";
  error: string | null;
  /** The page being read now. */
  page: number | null;
}

/** One PDF's scanned pages and their reading. */
export class Recognition {
  progress: Progress = { scanned: 0, done: 0, state: "loading", error: null, page: null };
  private listeners = new Set<() => void>();
  private pending: number[] = [];
  private focus = 0;
  /** Whether it should be reading: cleared to stop after the page under way. */
  private want = false;
  /** The reader stopped it: it waits for them to carry on. */
  private stopped = false;
  private loop: Promise<void> | null = null;
  private disposed = false;
  readonly loaded: Promise<void>;

  constructor(readonly paper: PdfPaper) {
    this.loaded = this.load();
  }

  private async load() {
    const [textless, saved] = await Promise.all([scannedPages(this.paper), ocr.saved(this.paper.id).catch(() => [])]);
    // Only a scan is read: a PDF with text on most pages has blank pages or full-page figures,
    // not scanned ones.
    const scanned = textless.length * 2 >= this.paper.doc.numPages ? textless : [];
    const isScanned = new Set(scanned);
    for (const { page, lines } of saved) if (isScanned.has(page)) setOcrLines(this.paper.doc, page, lines);
    this.pending = scanned.filter((i) => !ocrLines(this.paper.doc, i));
    this.set({ scanned: scanned.length, done: scanned.length - this.pending.length, state: "idle" });
  }

  get = () => this.progress;

  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };

  private set(change: Partial<Progress>) {
    this.progress = { ...this.progress, ...change };
    this.listeners.forEach((l) => l());
  }

  /** The page the reader is on: it and the pages around it are read first. */
  setFocus(page: number) {
    this.focus = page;
  }

  /**
   * Starts reading, if there is anything to read and the models are here. `byReader`: they
   * asked, after stopping it or after a failure.
   */
  async start(byReader = false) {
    if (byReader) this.stopped = false;
    await this.loaded;
    if (this.stopped || this.disposed || !this.pending.length || !model.status?.installed) return;
    this.want = true;
    this.loop ??= this.run().finally(() => (this.loop = null));
  }

  private async run() {
    this.set({ state: "reading", error: null });
    try {
      while (this.want && this.pending.length && !this.disposed) {
        const page = this.next();
        this.set({ page });
        const lines = await this.read(page);
        if (this.disposed) return;
        this.pending = this.pending.filter((p) => p !== page);
        setOcrLines(this.paper.doc, page, lines);
        this.set({ done: this.progress.done + 1 });
      }
      if (!this.disposed) this.set({ state: this.stopped && this.pending.length ? "paused" : "idle", page: null });
    } catch (e) {
      this.want = false;
      if (!this.disposed) this.set({ state: "failed", error: errorText(e), page: null });
    }
  }

  /** Stops after the page under way. `byReader`: it stays stopped until they carry on. */
  pause(byReader = false) {
    this.want = false;
    if (byReader) {
      this.stopped = true;
      if (this.loop) this.set({ state: "paused" });
    }
  }

  dispose() {
    this.disposed = true;
    this.want = false;
    recognitions.delete(this.paper.doc);
    if (active === this) active = null;
  }

  /** The unread page nearest the reader, a later one before an earlier one as near. */
  private next(): number {
    const distance = (p: number) => Math.abs(p - this.focus) - (p >= this.focus ? 0.5 : 0);
    return this.pending.reduce((best, p) => (distance(p) < distance(best) ? p : best));
  }

  /** Draws the page in grey and has it read. Drawing waits behind the pages on screen. */
  private read(index: number): Promise<OcrLine[]> {
    return new Promise((resolve, reject) => {
      schedule(3, async () => {
        try {
          const { width, height, gray } = await grayPage(this.paper, index);
          resolve(await ocr.page(this.paper.id, index, width, height, gray));
        } catch (e) {
          reject(e);
        }
      });
    });
  }
}

async function grayPage(paper: PdfPaper, index: number) {
  const page = await paper.doc.getPage(index + 1);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(4, LONG_SIDE / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  try {
    await page.render({ canvas, viewport, background: "#ffffff" }).promise;
    const { data } = canvas.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, canvas.width, canvas.height);
    const gray = new Uint8Array(canvas.width * canvas.height);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    return { width: canvas.width, height: canvas.height, gray };
  } finally {
    canvas.width = canvas.height = 0;
  }
}

const recognitions = new Map<object, Recognition>();

/** Stops reading a document that's being closed. */
export function disposeRecognition(paper: LoadedPaper) {
  if (paper.kind === "pdf") recognitions.get(paper.doc)?.dispose();
}

/** A PDF's recognition, made on first use. None for an EPUB. */
export function recognitionOf(paper: LoadedPaper): Recognition | null {
  if (paper.kind !== "pdf" || !ocr.available()) return null;
  let r = recognitions.get(paper.doc);
  if (!r) recognitions.set(paper.doc, (r = new Recognition(paper)));
  return r;
}

/** The reading tab: only its scans are read, so one book at a time takes the cores. */
let active: Recognition | null = null;

export function setActiveRecognition(r: Recognition | null) {
  if (active && active !== r) active.pause();
  active = r;
  kick();
}

/** Starts the reading tab's recognition, if it has pages left and the models are here. */
function kick() {
  void active?.start();
}

const EMPTY: Progress = { scanned: 0, done: 0, state: "idle", error: null, page: null };
const noop = () => () => {};

export function useRecognition(r: Recognition | null): Progress {
  return useSyncExternalStore(r?.subscribe ?? noop, r?.get ?? (() => EMPTY));
}
