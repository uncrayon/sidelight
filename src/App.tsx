import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { ChatPanel, type Quote } from "./components/ChatPanel";
import { EmptyState } from "./components/EmptyState";
import { HeaderBar } from "./components/HeaderBar";
import { MainMenu } from "./components/MainMenu";
import { SelectionMenu } from "./components/SelectionMenu";
import { SettingsView } from "./components/Settings";
import { Sidebar, type SidebarView } from "./components/Sidebar";
import { MAX_SCALE, MIN_SCALE, Viewer, type Zoom } from "./components/Viewer";
import { useTheme } from "./hooks/useTheme";
import { ai, type Overview } from "./lib/ai";
import { pickPdf, readPdfPath, type PickedFile } from "./lib/files";
import { loadOutline, loadPaper, pageLabel, type LoadedPaper, type OutlineEntry, type PDFDocumentProxy } from "./lib/pdf";
import { detectPlatform, inTauri } from "./lib/platform";

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
const VIEW_KEYS: Record<string, SidebarView> = { "1": "pages", "2": "outline", "3": "notes", "4": "guide" };

function describeError(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "PasswordException") return "This PDF is protected with a password, which Smart Reader can't open yet.";
  if (name === "InvalidPDFException") return "This file is damaged or isn't a PDF.";
  if (typeof e === "string") return e;
  return (e as Error)?.message || "Something went wrong while opening the file.";
}

let devOpened = false; // StrictMode runs effects twice in development

export default function App() {
  const platform = useMemo(detectPlatform, []);
  const { pref, setPref } = useTheme();

  const [paper, setPaper] = useState<LoadedPaper | null>(null);
  const [loadId, setLoadId] = useState(0);
  const [outline, setOutline] = useState<OutlineEntry[] | null>(null);
  const [current, setCurrent] = useState(0);
  const [zoom, setZoom] = useState<Zoom>({ mode: "fit-width" });
  const [scale, setScale] = useState(1);
  const [jump, setJump] = useState<{ index: number; nonce: number } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarView, setSidebarView] = useState<SidebarView>("pages");
  const [chatOpen, setChatOpen] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [viewerEl, setViewerEl] = useState<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const docRef = useRef<PDFDocumentProxy | null>(null);
  const scaleRef = useRef(1);

  const openFile = useCallback(async (file: PickedFile) => {
    setLoading(true);
    setError(null);
    try {
      const next = await loadPaper(file.data, file.name);
      docRef.current?.loadingTask.destroy();
      docRef.current = next.doc;
      setPaper(next);
      setLoadId((n) => n + 1);
      setCurrent(0);
      setZoom({ mode: "fit-width" });
      setJump(null);
      setQuote(null);
      setOutline(null);
      loadOutline(next.doc)
        .then(setOutline)
        .catch(() => setOutline([]));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const openPath = useCallback(
    async (path: string) => {
      try {
        await openFile(await readPdfPath(path));
      } catch (e) {
        setError(describeError(e));
      }
    },
    [openFile],
  );

  const pickAndOpen = useCallback(async () => {
    try {
      const file = await pickPdf();
      if (file) await openFile(file);
    } catch (e) {
      setError(describeError(e));
    }
  }, [openFile]);

  const closePaper = useCallback(() => {
    docRef.current?.loadingTask.destroy();
    docRef.current = null;
    setPaper(null);
    setOutline(null);
    setError(null);
  }, []);

  const quit = useCallback(() => {
    if (inTauri()) getCurrentWindow().close();
  }, []);

  const jumpTo = useCallback((index: number) => setJump({ index, nonce: Math.random() }), []);

  const onScale = useCallback((s: number) => {
    scaleRef.current = s;
    setScale(s);
  }, []);

  const zoomStep = useCallback((direction: 1 | -1) => {
    setZoom((z) => {
      const s = z.mode === "scale" ? z.scale : scaleRef.current;
      const next =
        direction > 0
          ? (ZOOM_STEPS.find((v) => v > s * 1.001) ?? MAX_SCALE)
          : ([...ZOOM_STEPS].reverse().find((v) => v < s * 0.999) ?? MIN_SCALE);
      return { mode: "scale", scale: next };
    });
  }, []);

  const fitWidth = useCallback(() => setZoom({ mode: "fit-width" }), []);

  const onPageEntry = (text: string) => {
    if (!paper) return;
    const t = text.trim();
    let index = paper.labels ? paper.labels.findIndex((l) => l === t) : -1;
    if (index < 0) {
      const n = parseInt(t, 10);
      if (Number.isNaN(n)) return;
      index = Math.min(paper.sizes.length, Math.max(1, n)) - 1;
    }
    jumpTo(index);
  };

  // Development only: ?open=/dev-files/x.pdf (browser) or VITE_BENCH=/dev-files/x.pdf (any
  // webview, then runs src/dev/bench.ts) opens a PDF served by Vite.
  useEffect(() => {
    if (!import.meta.env.DEV || devOpened) return;
    const ask = import.meta.env.VITE_ASK as string | undefined;
    if (ask) {
      devOpened = true;
      import("./dev/askProbe").then(({ runAskProbe }) =>
        runAskProbe(ask, import.meta.env.VITE_ASK_PROVIDER, import.meta.env.VITE_ASK_Q || "In two sentences, what does this paper show? Cite pages."),
      );
      return;
    }
    const bench = import.meta.env.VITE_BENCH as string | undefined;
    const url = bench || new URLSearchParams(location.search).get("open");
    if (!url) return;
    devOpened = true;
    const openedAt = performance.now();
    fetch(url)
      .then((r) => r.arrayBuffer())
      .then((b) => openFile({ name: url.split("/").pop() || "paper.pdf", data: new Uint8Array(b) }))
      .then(async () => {
        if (!bench) return;
        const { runBench } = await import("./dev/bench");
        await runBench(openedAt, (scale) => setZoom({ mode: "scale", scale }));
      })
      .catch((e) => setError(describeError(e)));
  }, [openFile]);

  // Which models are ready. Checking Claude and Codex runs their apps, so it takes a moment.
  const refreshOverview = useCallback(async () => {
    try {
      setOverview(await ai.overview());
    } catch {
      setOverview({ providers: [], defaultProvider: null, web: true });
    }
  }, []);
  useEffect(() => {
    refreshOverview();
  }, [refreshOverview]);

  const askAbout = useCallback((q: Quote) => {
    setQuote(q);
    setChatOpen(true);
  }, []);

  // The window's own title, for the taskbar and window switcher.
  const title = paper ? (paper.title ?? paper.fileName) : "Smart Reader";
  useEffect(() => {
    const full = paper ? `${title} — Smart Reader` : "Smart Reader";
    document.title = full;
    if (inTauri()) getCurrentWindow().setTitle(full).catch(() => {});
  }, [paper, title]);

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
          const pdf = p.paths.find((x) => /\.pdf$/i.test(x));
          if (pdf) openPath(pdf);
          else setError("Only PDF files can be opened.");
        }
      })
      .then((u) => (disposed ? u() : (unlisten = u)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openPath]);

  const webDrop = inTauri()
    ? {}
    : {
        onDragOver: (e: React.DragEvent) => {
          e.preventDefault();
          setDragging(true);
        },
        onDragLeave: () => setDragging(false),
        onDrop: async (e: React.DragEvent) => {
          e.preventDefault();
          setDragging(false);
          const file = Array.from(e.dataTransfer.files).find((f) => /\.pdf$/i.test(f.name));
          if (file) await openFile({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
          else setError("Only PDF files can be opened.");
        },
      };

  // An error shown over an open paper fades after a few seconds.
  useEffect(() => {
    if (!paper || !error) return;
    const t = setTimeout(() => setError(null), 5000);
    return () => clearTimeout(t);
  }, [paper, error]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const handled = () => e.preventDefault();
      if (mod && key === "o") return handled(), void pickAndOpen();
      if (mod && key === "q") return handled(), quit();
      if (e.key === "F10") return handled(), setMenuOpen((o) => !o);
      if (mod && e.key === ",") return handled(), setSettingsOpen(true);
      if (!paper) return;
      if (mod && key === "w") return handled(), closePaper();
      if (e.key === "F9") return handled(), setSidebarOpen((o) => !o);
      if (mod && key === "j") return handled(), setChatOpen((o) => !o);
      if (mod && (e.key === "=" || e.key === "+")) return handled(), zoomStep(1);
      if (mod && e.key === "-") return handled(), zoomStep(-1);
      if (mod && e.key === "0") return handled(), fitWidth();
      if (mod && VIEW_KEYS[e.key]) {
        handled();
        setSidebarOpen(true);
        setSidebarView(VIEW_KEYS[e.key]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paper, pickAndOpen, quit, closePaper, zoomStep, fitWidth]);

  return (
    <div className="app" data-platform={platform} {...webDrop}>
      <HeaderBar
        platform={platform}
        title={title}
        subtitle={paper?.title ? paper.fileName : null}
        hasPaper={!!paper}
        pageLabel={paper ? pageLabel(paper, current) : ""}
        pageCount={paper?.sizes.length ?? 0}
        onPageEntry={onPageEntry}
        zoomText={`${Math.round(scale * 100)}%`}
        onZoomIn={() => zoomStep(1)}
        onZoomOut={() => zoomStep(-1)}
        onFitWidth={fitWidth}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((o) => !o)}
        chatOpen={chatOpen}
        onToggleChat={() => setChatOpen((o) => !o)}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((o) => !o)}
      />
      {menuOpen && (
        <MainMenu
          theme={pref}
          onTheme={setPref}
          onOpen={pickAndOpen}
          onClose={quit}
          canCloseDocument={!!paper}
          onCloseDocument={closePaper}
          onSettings={() => setSettingsOpen(true)}
          onDismiss={() => setMenuOpen(false)}
        />
      )}
      <div className="app-body">
        {paper ? (
          <>
            {sidebarOpen && (
              <Sidebar
                paper={paper}
                outline={outline}
                current={current}
                view={sidebarView}
                onView={setSidebarView}
                onJump={jumpTo}
              />
            )}
            <Viewer
              key={loadId}
              paper={paper}
              zoom={zoom}
              jump={jump}
              onScale={onScale}
              onPageChange={setCurrent}
              onZoomStep={zoomStep}
              onViewerElement={setViewerEl}
            />
            <SelectionMenu viewer={viewerEl} onAsk={askAbout} />
            {chatOpen && (
              <ChatPanel
                key={`chat-${loadId}`}
                paper={paper}
                current={current}
                overview={overview}
                quote={quote}
                onQuoteChange={setQuote}
                onOpenSettings={() => setSettingsOpen(true)}
                onRecheck={refreshOverview}
                onJump={jumpTo}
              />
            )}
            {error && (
              <div className="toast sr-osd" role="alert">
                {error}
              </div>
            )}
          </>
        ) : (
          <EmptyState dragging={dragging} loading={loading} error={error} onOpen={pickAndOpen} />
        )}
      </div>
      {settingsOpen && (
        <div className="settings-layer">
          <SettingsView
            platform={platform}
            overview={overview}
            onChanged={refreshOverview}
            onBack={() => setSettingsOpen(false)}
          />
        </div>
      )}
    </div>
  );
}
