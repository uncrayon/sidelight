import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { inTauri } from "./platform";

/**
 * Sidelight's saved documents: the library, each paper's notes and chats, and the cards.
 * The desktop app keeps them as JSON files in its data folder; a plain browser (development
 * only) keeps them in localStorage.
 */

const PREFIX = "sidelight.doc.";

async function readDoc(name: string): Promise<unknown> {
  if (inTauri()) return invoke("doc_read", { name });
  const s = localStorage.getItem(PREFIX + name);
  return s ? JSON.parse(s) : null;
}

async function writeDoc(name: string, value: unknown): Promise<void> {
  if (inTauri()) await invoke("doc_write", { name, value });
  else localStorage.setItem(PREFIX + name, JSON.stringify(value));
}

export async function deleteDoc(name: string): Promise<void> {
  if (inTauri()) await invoke("doc_delete", { name });
  else localStorage.removeItem(PREFIX + name);
}

/** Saving failed: the app shows this as a notice. */
export const SAVE_ERROR = "sidelight-save-error";

function report(e: unknown) {
  const message = typeof e === "string" ? e : ((e as Error)?.message ?? "Something went wrong.");
  console.error(e);
  window.dispatchEvent(new CustomEvent(SAVE_ERROR, { detail: message }));
}

export interface DocState<T> {
  ready: boolean;
  value: T;
}

const open = new Set<DocStore<unknown>>();

/** One saved document, held in memory and saved a moment after each change. */
export class DocStore<T> {
  private state: DocState<T>;
  private listeners = new Set<() => void>();
  private pending: ((v: T) => T)[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  /** Reading failed: never save over the file, which may still be fine on disk. */
  private failed = false;
  private writing: Promise<void> = Promise.resolve();
  readonly loaded: Promise<void>;

  constructor(
    readonly name: string,
    empty: () => T,
    fix: (raw: unknown) => T = (raw) => raw as T,
  ) {
    this.state = { ready: false, value: empty() };
    open.add(this as DocStore<unknown>);
    this.loaded = readDoc(name)
      .then(
        (raw) => (raw == null ? empty() : fix(raw)),
        (e) => {
          this.failed = true;
          report(e);
          return empty();
        },
      )
      .then((value) => {
        for (const f of this.pending) value = f(value);
        const changed = this.pending.length > 0;
        this.pending = [];
        this.set({ ready: true, value });
        if (changed) this.schedule();
      });
  }

  get = (): DocState<T> => this.state;

  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };

  /** Changes the document. Before it has loaded, changes wait and apply on top of it. */
  update(f: (v: T) => T) {
    if (!this.state.ready) {
      this.pending.push(f);
      return;
    }
    const value = f(this.state.value);
    if (value === this.state.value) return;
    this.set({ ready: true, value });
    this.schedule();
  }

  private set(s: DocState<T>) {
    this.state = s;
    this.listeners.forEach((l) => l());
  }

  private schedule() {
    this.dirty = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 400);
  }

  /** Saves now if anything changed. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty || this.failed) return this.writing;
    this.dirty = false;
    const value = this.state.value;
    this.writing = this.writing
      .then(() => writeDoc(this.name, value))
      .catch((e) => {
        this.dirty = true;
        report(e);
      });
    return this.writing;
  }

  /** Stops saving this document, for one being deleted. */
  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.failed = true;
    open.delete(this as DocStore<unknown>);
  }
}

/** Saves every document with changes, for when the window closes. */
export function flushAll(): Promise<unknown> {
  return Promise.all([...open].map((s) => s.flush()));
}

export function useDoc<T>(store: DocStore<T>): DocState<T> {
  return useSyncExternalStore(store.subscribe, store.get);
}

let counter = 0;
/** A short id, unique within this app. */
export const newId = () => `${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
