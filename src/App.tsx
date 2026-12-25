import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { LoaderCircle } from "lucide-react";
import { HeaderBar } from "./components/HeaderBar";
import { Library, type LibraryError } from "./components/Library";
import { MainMenu } from "./components/MainMenu";
import { Reader, type Tab, type TabView } from "./components/Reader";
import { Review } from "./components/Review";
import { SettingsView } from "./components/Settings";
import { type SidebarView } from "./components/Sidebar";
import { TabBar } from "./components/TabBar";
import { UpdateNotice } from "./components/UpdateNotice";
import { MAX_SCALE, MIN_SCALE } from "./components/Viewer";
import { openExternal } from "./components/Answer";
import { useTheme } from "./hooks/useTheme";
import { ai, type Overview } from "./lib/ai";
import { cardsStore, deleteCardsOf } from "./lib/cards";
import { SAVE_ERROR, flushAll, useDoc } from "./lib/docs";
import { ankiText, saveExport } from "./lib/exporting";
import { OPENABLE, pickDocument, readDocumentPath, type PickedFile } from "./lib/files";
import { fingerprint } from "./lib/hash";
import { fetchPaper, findByKey, findPaper, forgetPaper, library, linkOf, matchPaper, savePaper, type PaperEntry, type PaperSource } from "./lib/library";
import { OpenPaper } from "./lib/openPaper";
import { forgetPaperDoc, paperDoc, placeHighlights } from "./lib/paperData";
import { atTextSize, closeDocument, coverOf, openDocument, outlineOf, pageLabel } from "./lib/document";
import { disposeRecognition } from "./lib/ocr";
import { prepareLibrary, storeText } from "./lib/shelf";
import { toggleRuler, useRuler } from "./lib/ruler";
import { stepTextSize, textSize } from "./lib/textSize";
import { detectPlatform, inTauri } from "./lib/platform";
import { findUpdate, type Update } from "./lib/updates";

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const VIEW_KEYS: Record<string, SidebarView> = { "1": "pages", "2": "outline", "3": "notes", "4": "cards", "5": "guide" };

function describeError(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "PasswordException") return "This PDF is protected with a password, which Sidelight can't open yet.";
  if (name === "InvalidPDFException") return "This file is damaged or isn't a PDF.";
  if (e instanceof DOMException && e.name === "InvalidStateError") return "This EPUB is damaged: part of it can't be unpacked.";
  if (typeof e === "string") return e;
  return (e as Error)?.message || "Something went wrong while opening the file.";
}

interface Notice {
  text: string;
  action?: { label: string; run: () => void };
}

interface Opening extends PickedFile {
  source: PaperSource;
  title?: string | null;
  /** Page to open at, instead of where the reader left off. */
  start?: number;
}

let devOpened = false; // StrictMode runs effects twice in development

export default function App() {
  const platform = useMemo(detectPlatform, []);
  const { pref, setPref } = useTheme();

  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarView, setSidebarView] = useState<SidebarView>("pages");
  const [chatOpen, setChatOpen] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  // Drags on the page draw a box to ask about; it ends after one box, or on leaving the paper.
  const [areaMode, setAreaMode] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [review, setReview] = useState<{ paperId: string | null } | null>(null);
  const [removing, setRemoving] = useState<PaperEntry | null>(null);
  const [update, setUpdate] = useState<Update | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [libError, setLibError] = useState<LibraryError | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dragging, setDragging] = useState(false);
  const { value: lib } = useDoc(library);
  const { value: cardsDoc } = useDoc(cardsStore);
  const ruler = useRuler();

  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => setAreaMode(false), [active]);

  const activeTab = tabs.find((t) => t.id === active) ?? null;

  const patchTab = useCallback((id: string, patch: Partial<Tab>) => setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t))), []);

  const patchView = useCallback((id: string, patch: Partial<TabView>) => {
    setTabs((ts) => {
      let changed = false;
      const next = ts.map((t) => {
        if (t.id !== id) return t;
        const same = (Object.keys(patch) as (keyof TabView)[]).every((k) => t.view[k] === patch[k]);
        if (same) return t;
        changed = true;
        return { ...t, view: { ...t.view, ...patch } };
      });
      return changed ? next : ts;
    });
  }, []);

  const say = useCallback((text: string, action?: Notice["action"]) => setNotice({ text, action }), []);

  /** Shows an error where it'll be seen: over the paper in front, or on the library page. */
  const fail = useCallback(
    (e: unknown, extra?: Partial<LibraryError>) => {
      const message = describeError(e);
      if (activeRef.current) {
        const page = extra?.page;
        say(message, page ? { label: "Open the page", run: () => openExternal(page) } : undefined);
      } else setLibError({ message, ...extra });
    },
    [say],
  );

  /** Opens a PDF in a new tab, or brings its tab forward. Resolves with the paper's id. */
  const openData = useCallback(
    async (file: Opening): Promise<string> => {
      const id = fingerprint(file.data);
      const open = tabsRef.current.find((t) => t.id === id);
      if (open) {
        setActive(id);
        if (file.start !== undefined) patchView(id, { jump: { index: file.start, nonce: Math.random() } });
        return id;
      }
      await library.loaded;
      const entry = findPaper(id);
      const loaded = await openDocument(file.data, file.name, id, (done) => setBusy((b) => (b ? `Laying out pages… ${Math.round(done * 100)}%` : b)));
      const paper = { ...loaded, title: file.title || entry?.title || loaded.title };
      // A book's pages may break elsewhere than last time: a page saved then is as far into it now.
      const pages = paper.sizes.length;
      const then = (paper.kind === "epub" && entry?.pages) || pages;
      const now = (page: number) => Math.min(Math.round((page * pages) / then), pages - 1);
      if (paper.kind === "epub") await placeHighlights(id, paper.book, then);
      const moved = entry && then !== pages ? { lastPage: now(entry.lastPage), furthestPage: now(entry.furthestPage) } : {};
      savePaper({ id, title: paper.title ?? file.name, fileName: file.name, pages, source: file.source, openedAt: Date.now(), ...moved });
      const start = now(file.start ?? entry?.lastPage ?? 0);
      const view: TabView = { current: start, zoom: { mode: "fit-width" }, scale: 1, jump: start ? { index: start, nonce: Math.random() } : null };
      const shown = paper.kind === "epub" ? ((await atTextSize(paper, textSize())) ?? undefined) : undefined;
      setTabs((ts) => [...ts, { id, paper, shown, outline: null, view }]);
      setActive(id);
      setLibError(null);
      outlineOf(paper)
        .then((outline) => patchTab(id, { outline }))
        .catch(() => patchTab(id, { outline: [] }));
      // For searching the library, once the first pages are drawn. A paper closed before that is read at the next start.
      setTimeout(() => storeText(paper).catch(() => {}), 2500);
      if (!entry?.cover) coverOf(paper).then((cover) => savePaper({ id, cover }), () => {});
      return id;
    },
    [patchTab, patchView],
  );

  const run = useCallback(
    async (label: string, work: () => Promise<unknown>, extra?: Partial<LibraryError>) => {
      setBusy(label);
      setLibError(null);
      try {
        await work();
      } catch (e) {
        fail(e, extra);
      } finally {
        setBusy(null);
      }
    },
    [fail],
  );

  const openPath = useCallback(
    (path: string) => run("Opening…", async () => openData({ ...(await readDocumentPath(path)), source: { kind: "file", path } })),
    [run, openData],
  );

  const pickAndOpen = useCallback(
    () =>
      run("Opening…", async () => {
        const file = await pickDocument();
        if (file) await openData({ ...file, source: { kind: "file", path: file.path ?? "" } });
      }),
    [run, openData],
  );

  /** Opens an arXiv number or link, a DOI, or a PDF's address: from the library when it's there. */
  const openLink = useCallback(
    (input: string) =>
      run("Downloading…", async () => {
        if (!inTauri()) {
          // A plain browser (development only) can fetch the files Vite serves.
          const r = await fetch(input);
          if (!r.ok) throw new Error(`Couldn't download ${input}.`);
          const url = new URL(input, location.href).href;
          await openData({ name: input.split("/").pop() || "paper.pdf", data: new Uint8Array(await r.arrayBuffer()), source: { kind: "url", ref: url, url } });
          return;
        }
        await library.loaded;
        const link = await linkOf(input);
        const known = link && matchPaper(link);
        // Another version than the library's is downloaded.
        const asked = link?.kind === "arxiv" && link.ref.match(/v\d+$/)?.[0];
        if (known && (!asked || (known.source.kind === "arxiv" && known.source.ref === link.ref))) {
          // A file of theirs that has moved doesn't stop the link from opening.
          const there = known.source.kind !== "file" || (await readDocumentPath(known.source.path).then(() => true, () => false));
          if (there) return openEntryRef.current(known);
        }
        const got = await fetchPaper(input);
        if (got.status === "notFound") {
          fail(got.message, { page: got.page });
          return;
        }
        const file = await readDocumentPath(got.path);
        const id = await openData({ ...file, title: got.title, source: { kind: got.kind, ref: got.reference, url: got.url, path: got.path } });
        if (got.preprint) savePaper({ id, preprint: true });
      }),
    [run, fail, openData],
  );

  const openEntryRef = useRef<(entry: PaperEntry, start?: number) => Promise<void>>(async () => {});
  const openEntry = useCallback(
    async (entry: PaperEntry, start?: number) => {
      if (tabsRef.current.some((t) => t.id === entry.id)) {
        setActive(entry.id);
        if (start !== undefined) patchView(entry.id, { jump: { index: start, nonce: Math.random() } });
        return;
      }
      const s = entry.source;
      await run(
        "Opening…",
        async () => {
          let file: PickedFile;
          if (s.kind === "file") {
            if (!s.path) throw new Error(`Open “${entry.fileName}” again from your computer.`);
            try {
              file = await readDocumentPath(s.path);
            } catch {
              throw new Error(`Couldn't find “${entry.fileName}”. It may have been moved or deleted.`);
            }
          } else if (s.path && inTauri()) {
            try {
              file = await readDocumentPath(s.path);
            } catch {
              // The downloaded copy is gone: download it again.
              const got = await fetchPaper(s.ref);
              if (got.status === "notFound") throw new Error(got.message);
              file = await readDocumentPath(got.path);
              savePaper({ id: entry.id, source: { ...s, path: got.path } });
            }
          } else {
            const r = await fetch(s.url);
            if (!r.ok) throw new Error(`Couldn't download ${s.url}.`);
            file = { name: entry.fileName, data: new Uint8Array(await r.arrayBuffer()) };
          }
          await openData({ ...file, source: s, title: entry.title, start });
        },
        s.kind === "file" ? { locate: entry } : undefined,
      );
    },
    [run, openData, patchView],
  );
  openEntryRef.current = openEntry;

  /** Opens a library paper an answer cites, at the page. */
  const openCited = useCallback(
    (key: string, page?: number) => {
      const entry = findByKey(key);
      if (entry) openEntry(entry, page === undefined ? undefined : Math.min(page, Math.max(0, entry.pages - 1)));
      else say("That paper is no longer in your library.");
    },
    [openEntry, say],
  );

  const locate = useCallback(
    (entry: PaperEntry) =>
      run("Opening…", async () => {
        const file = await pickDocument();
        if (!file) return;
        await openData({ ...file, source: { kind: "file", path: file.path ?? "" }, title: entry.title });
      }),
    [run, openData],
  );

  const closeTab = useCallback((id: string) => {
    const list = tabsRef.current;
    const i = list.findIndex((t) => t.id === id);
    if (i < 0) return;
    paperDoc(id).flush();
    disposeRecognition(list[i].paper);
    closeDocument(list[i].paper);
    setTabs((ts) => ts.filter((t) => t.id !== id));
    if (activeRef.current === id) setActive((list[i + 1] ?? list[i - 1])?.id ?? null);
  }, []);

  const removePaper = async (entry: PaperEntry) => {
    setRemoving(null);
    closeTab(entry.id);
    deleteCardsOf(entry.id);
    await forgetPaperDoc(entry.id).catch(() => {});
    await forgetPaper(entry);
  };

  const quit = useCallback(() => {
    if (inTauri()) getCurrentWindow().close();
  }, []);

  const zoomStep = useCallback(
    (direction: 1 | -1) => {
      const id = activeRef.current;
      const t = tabsRef.current.find((x) => x.id === id);
      if (!t) return;
      const s = t.view.zoom.mode === "scale" ? t.view.zoom.scale : t.view.scale;
      const next =
        direction > 0
          ? (ZOOM_STEPS.find((v) => v > s * 1.001) ?? MAX_SCALE)
          : ([...ZOOM_STEPS].reverse().find((v) => v < s * 0.999) ?? MIN_SCALE);
      patchView(t.id, { zoom: { mode: "scale", scale: next } });
    },
    [patchView],
  );

  const fitWidth = useCallback(() => activeRef.current && patchView(activeRef.current, { zoom: { mode: "fit-width" } }), [patchView]);

  const onPageEntry = (text: string) => {
    if (!activeTab) return;
    const { paper } = activeTab;
    const t = text.trim();
    let index = paper.labels ? paper.labels.findIndex((l) => l === t) : -1;
    if (index < 0) {
      const n = parseInt(t, 10);
      if (Number.isNaN(n)) return;
      index = Math.min(paper.sizes.length, Math.max(1, n)) - 1;
    }
    patchView(activeTab.id, { jump: { index, nonce: Math.random() } });
  };

  const showSidebarView = useCallback((v: SidebarView) => {
    setSidebarOpen(true);
    setSidebarView(v);
  }, []);
  const openChat = useCallback(() => setChatOpen(true), []);
  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const startReview = useCallback((paperId: string | null) => setReview({ paperId }), []);

  const titleOf = useCallback((id: string) => findPaper(id)?.title || "Paper", []);

  // Development only: ?open=/dev-files/x.pdf (browser) or VITE_BENCH=/dev-files/x.pdf (any
  // webview, then runs src/dev/bench.ts) opens a PDF served by Vite.
  useEffect(() => {
    if (!import.meta.env.DEV || devOpened) return;
    if (import.meta.env.VITE_LIBRARY_PROBE) {
      devOpened = true;
      import("./dev/libraryProbe").then(({ runLibraryProbe }) => runLibraryProbe());
      return;
    }
    const askProbe = import.meta.env.VITE_ASK as string | undefined;
    if (askProbe) {
      devOpened = true;
      import("./dev/askProbe").then(({ runAskProbe }) =>
        runAskProbe(askProbe, import.meta.env.VITE_ASK_PROVIDER, import.meta.env.VITE_ASK_Q || "In two sentences, what does this paper show? Cite pages."),
      );
      return;
    }
    if (import.meta.env.VITE_DICTATE) {
      devOpened = true;
      import("./dev/dictateProbe").then(({ runDictateProbe }) => runDictateProbe(Number(import.meta.env.VITE_DICTATE) || 6));
      return;
    }
    const bench = import.meta.env.VITE_BENCH as string | undefined;
    const ocrProbe = import.meta.env.VITE_OCR as string | undefined;
    const rulerProbe = import.meta.env.VITE_RULER as string | undefined;
    const url = bench || ocrProbe || rulerProbe || new URLSearchParams(location.search).get("open");
    if (!url) return;
    devOpened = true;
    const openedAt = performance.now();
    fetch(url)
      .then((r) => r.arrayBuffer())
      .then((b) => {
        const href = new URL(url, location.href).href;
        return openData({ name: url.split("/").pop() || "paper.pdf", data: new Uint8Array(b), source: { kind: "url", ref: href, url: href } });
      })
      .then(async (id) => {
        if (ocrProbe) return import("./dev/ocrProbe").then(({ runOcrProbe }) => runOcrProbe(openedAt));
        if (rulerProbe) return import("./dev/rulerProbe").then(({ runRulerProbe }) => runRulerProbe());
        if (!bench) return;
        const { runBench } = await import("./dev/bench");
        await runBench(openedAt, (scale) => patchView(id, { zoom: { mode: "scale", scale } }));
      })
      .catch((e) => fail(e));
  }, [openData, patchView, fail]);

  // Which models are ready. Checking Claude and Codex runs their apps, so it takes a moment.
  const refreshOverview = useCallback(async () => {
    try {
      setOverview(await ai.overview());
    } catch {
      setOverview({ providers: [], defaultProvider: null, web: true, library: true });
    }
  }, []);
  const changeOverview = useCallback((change: (o: Overview) => Overview) => setOverview((o) => o && change(o)), []);
  // Look for a new version once at launch. Offline or no release yet: say nothing.
  useEffect(() => {
    findUpdate().then(setUpdate, () => {});
  }, []);

  useEffect(() => {
    refreshOverview();
  }, [refreshOverview]);

  // Read the papers the library's search doesn't cover yet, once the app has settled.
  useEffect(() => {
    const t = setTimeout(() => void prepareLibrary(), 4000);
    return () => clearTimeout(t);
  }, []);

  // Save everything before the window closes.
  useEffect(() => {
    if (!inTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .onCloseRequested(async () => {
        await flushAll();
      })
      .then((u) => (disposed ? u() : (unlisten = u)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const onError = (e: Event) => say(`Couldn't save: ${(e as CustomEvent<string>).detail}`);
    window.addEventListener(SAVE_ERROR, onError);
    return () => window.removeEventListener(SAVE_ERROR, onError);
  }, [say]);

  // The window's own title, for the taskbar and window switcher.
  const title = activeTab ? (activeTab.paper.title ?? activeTab.paper.fileName) : "Sidelight";
  useEffect(() => {
    const full = activeTab ? `${title} — Sidelight` : "Sidelight";
    document.title = full;
    if (inTauri()) getCurrentWindow().setTitle(full).catch(() => {});
  }, [activeTab, title]);

  // Files dropped on the window. Tauri hands over paths; a plain browser hands over File objects.
  useEffect(() => {
    if (!inTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((e) => {
        const p = e.payload;
        if (p.type === "enter" || p.type === "over") setDragging(true);
        else if (p.type === "leave") setDragging(false);
        else if (p.type === "drop") {
          setDragging(false);
          const files = p.paths.filter((x) => OPENABLE.test(x));
          if (!files.length) fail("Only PDF and EPUB files can be opened.");
          (async () => {
            for (const path of files) await openPath(path);
          })();
        }
      })
      .then((u) => (disposed ? u() : (unlisten = u)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openPath, fail]);

  const webDrop = inTauri()
    ? {}
    : {
        onDragOver: (e: React.DragEvent) => {
          e.preventDefault();
          setDragging(true);
        },
        onDragLeave: (e: React.DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
        },
        onDrop: async (e: React.DragEvent) => {
          e.preventDefault();
          setDragging(false);
          const file = Array.from(e.dataTransfer.files).find((f) => OPENABLE.test(f.name));
          if (!file) return fail("Only PDF and EPUB files can be opened.");
          const data = new Uint8Array(await file.arrayBuffer());
          run("Opening…", () => openData({ name: file.name, data, source: { kind: "file", path: "" } }));
        },
      };

  // A notice fades after a few seconds.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), notice.action ? 9000 : 5000);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const handled = () => e.preventDefault();
      if (mod && key === "q") return handled(), quit();
      if (review || settingsOpen) return;
      if (mod && key === "o") return handled(), void pickAndOpen();
      if (e.key === "F10") return handled(), setMenuOpen((o) => !o);
      if (mod && e.key === "," && !e.shiftKey) return handled(), setSettingsOpen(true);
      if (mod && key === "t") return handled(), setActive(null);
      const list = tabsRef.current;
      if (list.length && mod && (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp")) {
        handled();
        const back = e.key === "PageUp" || (e.key === "Tab" && e.shiftKey);
        const i = list.findIndex((t) => t.id === activeRef.current);
        const next = i < 0 ? (back ? list.length - 1 : 0) : (i + (back ? -1 : 1) + list.length) % list.length;
        return setActive(list[next].id);
      }
      if (!activeRef.current) return;
      if (mod && key === "w") return handled(), closeTab(activeRef.current);
      if (e.key === "F9") return handled(), setSidebarOpen((o) => !o);
      if (mod && key === "j") return handled(), setChatOpen((o) => !o);
      if (mod && e.shiftKey && key === "a" && activeRef.current) return handled(), setAreaMode((o) => !o);
      if (mod && e.shiftKey && key === "l") return handled(), toggleRuler();
      // Ctrl+Shift+> and <, as in word processors; by place, as other layouts have other signs there.
      const isBook = list.find((t) => t.id === activeRef.current)?.paper.kind === "epub";
      if (isBook && mod && e.shiftKey && (e.key === ">" || e.code === "Period")) return handled(), stepTextSize(1);
      if (isBook && mod && e.shiftKey && (e.key === "<" || e.code === "Comma")) return handled(), stepTextSize(-1);
      if (mod && (e.key === "=" || e.key === "+")) return handled(), zoomStep(1);
      if (mod && e.key === "-") return handled(), zoomStep(-1);
      if (mod && e.key === "0") return handled(), fitWidth();
      if (mod && VIEW_KEYS[e.key]) {
        handled();
        showSidebarView(VIEW_KEYS[e.key]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [review, settingsOpen, pickAndOpen, quit, closeTab, zoomStep, fitWidth, showSidebarView]);

  const exportAllCards = async () => {
    const where = await saveExport("Sidelight cards.txt", ankiText(cardsDoc.cards, titleOf), "anki").catch((e) => (fail(e), null));
    if (where) say("Cards exported. In Anki, choose File › Import.");
  };

  const showTabs = tabs.length > 1 || (tabs.length > 0 && active === null);
  const openIds = useMemo(() => new Set(tabs.map((t) => t.id)), [tabs]);
  const removingCards = removing ? cardsDoc.cards.filter((c) => c.paperId === removing.id).length : 0;

  return (
    <div className="app" data-platform={platform} {...webDrop}>
      <HeaderBar
        platform={platform}
        title={title}
        subtitle={activeTab?.paper.title ? activeTab.paper.fileName : null}
        hasPaper={!!activeTab}
        isBook={activeTab?.paper.kind === "epub"}
        pageLabel={activeTab ? pageLabel(activeTab.paper, activeTab.view.current) : ""}
        pageCount={activeTab?.paper.sizes.length ?? 0}
        onPageEntry={onPageEntry}
        zoomText={`${Math.round((activeTab?.view.scale ?? 1) * 100)}%`}
        onZoomIn={() => zoomStep(1)}
        onZoomOut={() => zoomStep(-1)}
        onFitWidth={fitWidth}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((o) => !o)}
        chatOpen={chatOpen}
        onToggleChat={() => setChatOpen((o) => !o)}
        areaMode={areaMode}
        onToggleArea={() => setAreaMode((o) => !o)}
        ruler={ruler.on}
        onToggleRuler={toggleRuler}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((o) => !o)}
      />
      {showTabs && (
        <TabBar
          tabs={tabs.map((t) => ({ id: t.id, title: t.paper.title ?? t.paper.fileName }))}
          active={active}
          onSelect={setActive}
          onClose={closeTab}
          onLibrary={() => setActive(null)}
        />
      )}
      {menuOpen && (
        <MainMenu
          theme={pref}
          onTheme={setPref}
          onOpen={pickAndOpen}
          onLibrary={() => setActive(null)}
          onClose={quit}
          canCloseDocument={!!activeTab}
          onCloseDocument={() => activeRef.current && closeTab(activeRef.current)}
          onSettings={openSettings}
          onDismiss={() => setMenuOpen(false)}
        />
      )}
      <div className="app-body">
        <OpenPaper.Provider value={openCited}>
          {tabs.map((t) => (
            <Reader
              key={t.id}
              tab={t}
              active={t.id === active}
              onView={patchView}
              onZoomStep={zoomStep}
              sidebarOpen={sidebarOpen}
              sidebarView={sidebarView}
              onSidebarView={showSidebarView}
              chatOpen={chatOpen}
              onChatOpen={openChat}
              overview={overview}
              onRecheck={refreshOverview}
              onOverview={changeOverview}
              onOpenSettings={openSettings}
              onReview={startReview}
              onOpenLink={openLink}
              onNotice={say}
              areaMode={areaMode && t.id === active}
              onAreaMode={setAreaMode}
              covered={settingsOpen || menuOpen || !!review || !!removing}
            />
          ))}
        </OpenPaper.Provider>
        {active === null && (
          <Library
            papers={lib.papers}
            openIds={openIds}
            cards={cardsDoc.cards}
            busy={busy}
            error={libError}
            dragging={dragging}
            onPick={pickAndOpen}
            onOpenLink={openLink}
            onOpenEntry={openEntry}
            onRemove={setRemoving}
            onReview={() => startReview(null)}
            onExportCards={exportAllCards}
            onLocate={locate}
            onOpenPage={openExternal}
            onDismissError={() => setLibError(null)}
          />
        )}
        {dragging && active !== null && <div className="drop-overlay">Drop to open</div>}
        {(notice || (busy && active !== null)) && (
          <div className="toast sr-osd notice" role="status">
            {busy && active !== null && !notice ? (
              <>
                <LoaderCircle className="sr-icon spin" />
                {busy}
              </>
            ) : (
              <>
                <span>{notice!.text}</span>
                {notice!.action && (
                  <button
                    className="sr-btn sr-btn-small notice-action"
                    onClick={() => {
                      notice!.action!.run();
                      setNotice(null);
                    }}
                  >
                    {notice!.action.label}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {settingsOpen && (
        <div className="settings-layer">
          <SettingsView platform={platform} overview={overview} onChanged={refreshOverview} onBack={() => setSettingsOpen(false)} onUpdate={setUpdate} />
        </div>
      )}
      {review && (
        <Review
          platform={platform}
          paperId={review.paperId}
          titleOf={titleOf}
          onClose={() => setReview(null)}
          onOpenPage={(paperId, page) => {
            setReview(null);
            const entry = findPaper(paperId);
            if (entry) openEntry(entry, page);
          }}
        />
      )}
      {removing && (
        <div className="modal-backdrop">
          <div className="modal confirm" role="alertdialog" aria-modal="true" aria-labelledby="remove-title">
            <header className="modal-head">
              <h2 id="remove-title">Remove “{removing.title || removing.fileName}”?</h2>
            </header>
            <div className="modal-body">
              <p>
                Its highlights, notes and chats
                {removingCards ? ` and ${removingCards === 1 ? "1 flashcard" : `${removingCards} flashcards`}` : ""} are deleted.{" "}
                {removing.source.kind === "file" ? "The PDF file itself stays where it is." : removing.source.path ? "So is the copy Sidelight downloaded." : ""}
              </p>
            </div>
            <footer className="modal-foot">
              <button className="sr-btn" autoFocus onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button className="sr-btn sr-btn-destructive" onClick={() => removePaper(removing)}>
                Remove
              </button>
            </footer>
          </div>
        </div>
      )}
      {update && <UpdateNotice update={update} onDismiss={() => setUpdate(null)} />}
    </div>
  );
}
