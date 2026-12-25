import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, ExternalLink, FileText, Globe, LoaderCircle, Search, X } from "lucide-react";
import { pickProvider, type Overview } from "../lib/ai";
import { ask, cardsStore, deleteCard } from "../lib/cards";
import { newId, useDoc } from "../lib/docs";
import { ankiText, fileStem, paperMarkdown, saveExport } from "../lib/exporting";
import { textAt, textUnder, type Hit } from "../lib/geometry";
import { findPaper, looksLikeLink, recordPage } from "../lib/library";
import { resolveDest, type PageLink, type Target } from "../lib/links";
import { paperDoc, resumeChat, startNewChat, type ChatScope, type Highlight, type HighlightColor, type Quote, type Rect, type SavedAnswer } from "../lib/paperData";
import { atTextSize, nounOf, pageLabel, searchDocument, type LoadedPaper, type OutlineEntry } from "../lib/document";
import { useTextSize } from "../lib/textSize";
import { hostOf, openExternal } from "./Answer";
import { CardEditor, type EditorRequest } from "./CardEditor";
import { CardsView } from "./CardsView";
import { ChatPanel } from "./ChatPanel";
import { GuideView, useGuide } from "./GuideView";
import { NotesView } from "./NotesView";
import { PaneResizer } from "./PaneResizer";
import { SelectionMenu } from "./SelectionMenu";
import { usePdfSelection } from "../lib/pdfSelection";
import { AreaSelect, type AreaAsk } from "./AreaSelect";
import { ScanBar } from "./ScanBar";
import { recognitionOf, setActiveRecognition, useRecognition } from "../lib/ocr";
import { storeText } from "../lib/shelf";
import { Sidebar, type SidebarView } from "./Sidebar";
import { Viewer, type Jump, type LinkHandlers, type Zoom } from "./Viewer";

export interface TabView {
  current: number;
  zoom: Zoom;
  scale: number;
  jump: Jump | null;
}

export interface Tab {
  id: string;
  paper: LoadedPaper;
  /** A book as it opened, at the reader's text size. */
  shown?: LoadedPaper;
  outline: OutlineEntry[] | null;
  view: TabView;
}

interface Props {
  tab: Tab;
  active: boolean;
  onView: (id: string, patch: Partial<TabView>) => void;
  onZoomStep: (direction: 1 | -1) => void;
  sidebarOpen: boolean;
  sidebarView: SidebarView;
  onSidebarView: (v: SidebarView) => void;
  chatOpen: boolean;
  onChatOpen: () => void;
  overview: Overview | null;
  onRecheck: () => void;
  onOverview: (change: (o: Overview) => Overview) => void;
  onOpenSettings: () => void;
  onReview: (paperId: string) => void;
  onOpenLink: (input: string) => void;
  onNotice: (text: string) => void;
  /** Drags draw a box to ask about, instead of selecting text. */
  areaMode: boolean;
  onAreaMode: (on: boolean) => void;
  /** Settings, a review or a question to answer is over the paper. */
  covered: boolean;
}

interface Preview {
  left: number;
  top: number;
  below: boolean;
  link: PageLink;
  loading: boolean;
  text?: string;
  target?: Target | null;
}

const EMPTY_HITS: Hit[] = [];

/** One open paper: its sidebar, the pages, the chat, and everything kept about it. */
export function Reader(p: Props) {
  const { tab, active, onView } = p;
  const store = useMemo(() => paperDoc(tab.id), [tab.id]);
  const { ready, value: doc } = useDoc(store);
  const { value: cardsDoc } = useDoc(cardsStore);
  const cards = useMemo(() => cardsDoc.cards.filter((c) => c.paperId === tab.id), [cardsDoc, tab.id]);

  const [quote, setQuote] = useState<Quote | null>(null);
  const [viewerEl, setViewerEl] = useState<HTMLDivElement | null>(null);
  const selection = usePdfSelection(viewerEl, tab.paper, active);
  const [editingNote, setEditingNote] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorRequest | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [back, setBack] = useState<{ top: number; scale: number; page: number; shown: LoadedPaper } | null>(null);

  // A book is shown at the reader's text size, in pages of its own. Everything kept about it, the
  // outline and the chat go by the numbered pages of `tab.paper`; `shown` carries places over.
  const size = useTextSize();
  const [shown, setShown] = useState<LoadedPaper>(tab.shown ?? tab.paper);
  const [resizing, setResizing] = useState(false);
  useEffect(() => {
    const { paper } = tab;
    // `tab` itself changes with every scroll, which mustn't start this over.
    if (paper.kind !== "epub" || shown.kind !== "epub" || !active || shown.book.size === size) return;
    let cancelled = false;
    const wait = setTimeout(async () => {
      const slow = setTimeout(() => !cancelled && setResizing(true), 300);
      const got = await atTextSize(paper, size, () => cancelled).catch(() => null);
      clearTimeout(slow);
      if (cancelled) return;
      setResizing(false);
      if (got) setShown(got);
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(wait);
      setResizing(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.paper, shown, size, active]);
  const book = shown.kind === "epub" ? shown.book : null;
  const numberOf = useCallback((index: number, y: number) => (book ? book.numberOf(index, y) : index), [book]);

  const currentRef = useRef(tab.view.current);
  currentRef.current = tab.view.current;

  const jumpTo = useCallback((index: number, y?: number | null) => onView(tab.id, { jump: { index, y, nonce: Math.random() } }), [onView, tab.id]);
  const onScale = useCallback((scale: number) => onView(tab.id, { scale }), [onView, tab.id]);
  const onPageChange = useCallback((current: number) => onView(tab.id, { current }), [onView, tab.id]);

  // Remember the page, to open the paper there next time.
  useEffect(() => {
    recordPage(tab.id, tab.view.current);
  }, [tab.id, tab.view.current]);

  // Scanned pages: the reading tab's are recognized, the page on screen and its neighbours first.
  const recognition = useMemo(() => recognitionOf(tab.paper), [tab.paper]);
  useEffect(() => {
    if (active) setActiveRecognition(recognition);
  }, [active, recognition]);
  useEffect(() => {
    recognition?.setFocus(tab.view.current);
  }, [recognition, tab.view.current]);
  // The library's search reads what's recognized, a few pages at a time.
  const recognized = useRecognition(recognition).done;
  useEffect(() => {
    if (!recognized) return;
    const t = setTimeout(() => void storeText(tab.paper), 5000);
    return () => clearTimeout(t);
  }, [tab.paper, recognized]);

  // --- Highlights and notes

  const addHighlight = useCallback(
    (color: HighlightColor, sel: { text: string; page: number; rects: Rect[] }, withNote: boolean) => {
      const rects = book ? book.toNumbered(sel.rects) : sel.rects;
      if (!rects.length) return;
      const now = Date.now();
      const h: Highlight = { id: newId(), page: rects[0].p, color, text: sel.text, rects, note: "", createdAt: now, updatedAt: now };
      store.update((d) => ({ ...d, highlights: [...d.highlights, h] }));
      if (withNote) {
        setEditingNote(h.id);
        p.onSidebarView("notes");
      }
    },
    [store, p, book],
  );
  const shownHighlights = useMemo(
    () => (book && book.size !== 1 ? doc.highlights.map((h) => ({ ...h, rects: book.toShown(h.rects) })) : doc.highlights),
    [doc.highlights, book],
  );

  const changeHighlight = useCallback(
    (id: string, patch: Partial<Highlight>) =>
      store.update((d) => ({ ...d, highlights: d.highlights.map((h) => (h.id === id ? { ...h, ...patch, updatedAt: Date.now() } : h)) })),
    [store],
  );
  const deleteHighlight = useCallback((id: string) => store.update((d) => ({ ...d, highlights: d.highlights.filter((h) => h.id !== id) })), [store]);

  const askAbout = useCallback(
    (q: Quote) => {
      setQuote(q);
      p.onChatOpen();
    },
    [p],
  );
  const [areaAsk, setAreaAsk] = useState<{ id: string; quote: Quote; kind: AreaAsk } | null>(null);
  const askNow = useCallback(
    (q: Quote, kind: AreaAsk) => {
      setAreaAsk({ id: newId(), quote: q, kind });
      p.onChatOpen();
    },
    [p],
  );
  const requestDone = useCallback(() => setAreaAsk(null), []);

  // --- Chat

  const savedIds = useMemo(() => new Set(doc.answers.map((a) => a.id)), [doc.answers]);
  const toggleSave = useCallback(
    (a: SavedAnswer) =>
      store.update((d) => (d.answers.some((x) => x.id === a.id) ? { ...d, answers: d.answers.filter((x) => x.id !== a.id) } : { ...d, answers: [...d.answers, a] })),
    [store],
  );
  const persistChat = useCallback((chat: typeof doc.chat) => store.update((d) => ({ ...d, chat })), [store]);
  const chooseScope = useCallback((scope: ChatScope) => store.update((d) => ({ ...d, scope })), [store]);
  const newChat = useCallback(() => store.update(startNewChat), [store]);
  const resume = useCallback((id: string) => store.update((d) => resumeChat(d, id)), [store]);

  // --- Flashcards

  const cardsFromAnswer = useCallback(
    (question: string, q: Quote | null, answer: string) =>
      setEditor({ kind: "write", title: "Cards from this answer", instruction: ask.fromAnswer(question, q, answer), focus: q?.page ?? currentRef.current }),
    [],
  );
  const cardsFromPassage = useCallback(
    (q: Quote, note: string) =>
      setEditor({ kind: "write", title: `Cards from page ${q.page + 1}`, instruction: ask.fromPassage(q.text, q.page, note), focus: q.page }),
    [],
  );

  const exportNotes = async () => {
    const entry = findPaper(tab.id);
    const title = entry?.title || tab.paper.title || tab.paper.fileName;
    const md = paperMarkdown(entry ?? { title, fileName: tab.paper.fileName, source: { kind: "file", path: "" } }, doc, cards);
    const where = await saveExport(`${fileStem(title)}.md`, md, "markdown").catch((e) => (p.onNotice(String(e)), null));
    if (where) p.onNotice("Notes exported.");
  };
  const exportCards = async () => {
    const title = findPaper(tab.id)?.title || tab.paper.title || tab.paper.fileName;
    const where = await saveExport(`${fileStem(title)} cards.txt`, ankiText(cards, () => title), "anki").catch((e) => (p.onNotice(String(e)), null));
    if (where) p.onNotice("Cards exported. In Anki, choose File › Import.");
  };

  // --- Search

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>(EMPTY_HITS);
  const [hitIndex, setHitIndex] = useState(-1);
  const [searchDone, setSearchDone] = useState(true);
  const searchInput = useRef<HTMLInputElement>(null);

  const showHit = useCallback(
    (list: Hit[], i: number) => {
      const h = list[i];
      if (!h) return;
      setHitIndex(i);
      onView(tab.id, { jump: { index: h.page, y: h.boxes[0]?.y ?? null, shown: true, nonce: Math.random() } });
    },
    [onView, tab.id],
  );
  const searched = useRef("");

  useEffect(() => {
    if (!searchOpen || !query.trim()) {
      setHits(EMPTY_HITS);
      setHitIndex(-1);
      setSearchDone(true);
      searched.current = "";
      return;
    }
    let cancelled = false;
    // The same search at another text size only moves the marks.
    let first = searched.current !== query;
    searched.current = query;
    setSearchDone(false);
    const t = setTimeout(() => {
      searchDocument(
        shown,
        query,
        (found, done) => {
          if (cancelled) return;
          setHits(found);
          setSearchDone(done);
          // Go to the first match from the page being read, as soon as it's found.
          if (first && found.length) {
            const i = found.findIndex((h) => (h.numbered ?? h.page) >= currentRef.current);
            if (i >= 0 || done) {
              first = false;
              showHit(found, Math.max(0, i));
            }
          }
          if (done && !found.length) setHitIndex(-1);
        },
        () => cancelled,
      ).catch(() => !cancelled && setSearchDone(true));
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [searchOpen, query, shown, showHit]);

  const step = (d: 1 | -1) => hits.length && showHit(hits, (hitIndex + d + hits.length) % hits.length);

  const closeSearch = () => {
    setSearchOpen(false);
    viewerEl?.focus({ preventScroll: true });
  };

  // --- Links in the paper: previews on hover, and a way back after following one

  const previewTimer = useRef<number>(0);
  const hideTimer = useRef<number>(0);
  const hoverToken = useRef(0);

  const links = useMemo<LinkHandlers>(() => {
    const keep = () => clearTimeout(hideTimer.current);
    return {
      enter(link, page, el) {
        keep();
        clearTimeout(previewTimer.current);
        const token = ++hoverToken.current;
        previewTimer.current = window.setTimeout(async () => {
          const r = el.getBoundingClientRect();
          const below = r.bottom + 220 < window.innerHeight;
          const base = { left: Math.min(Math.max(r.left, 12), window.innerWidth - 432), top: below ? r.bottom + 6 : r.top - 6, below, link };
          if (link.url) return setPreview({ ...base, loading: false });
          const paper = tab.paper;
          if (paper.kind === "epub") {
            const dest = String(link.dest ?? "");
            return setPreview({ ...base, loading: false, text: paper.book.textAt(dest), target: paper.book.target(dest) });
          }
          setPreview({ ...base, loading: true });
          const target = await resolveDest(paper.doc, link.dest);
          const label = target ? await textUnder(paper.doc, page, link.box).catch(() => "") : "";
          const text = target ? await textAt(paper.doc, target.page, target.x, target.y, label).catch(() => "") : "";
          if (token === hoverToken.current) setPreview({ ...base, loading: false, text, target });
        }, 260);
      },
      leave() {
        clearTimeout(previewTimer.current);
        hoverToken.current++;
        hideTimer.current = window.setTimeout(() => setPreview(null), 220);
      },
      async activate(link) {
        clearTimeout(previewTimer.current);
        setPreview(null);
        if (link.url) return openExternal(link.url);
        const paper = tab.paper;
        const target = paper.kind === "epub" ? paper.book.target(String(link.dest ?? "")) : await resolveDest(paper.doc, link.dest);
        if (!target || !viewerEl) return;
        setBack({ top: viewerEl.scrollTop, scale: tab.view.scale, page: currentRef.current, shown });
        jumpTo(target.page, target.y);
      },
    };
  }, [tab.paper, viewerEl, tab.view.scale, jumpTo, shown]);

  const goBack = useCallback(() => {
    if (!back || !viewerEl) return;
    if (back.shown === shown && Math.abs(back.scale - tab.view.scale) < 1e-6) viewerEl.scrollTop = back.top;
    else jumpTo(back.page);
    setBack(null);
  }, [back, viewerEl, tab.view.scale, jumpTo, shown]);

  useEffect(() => {
    if (!back) return;
    const t = setTimeout(() => setBack(null), 30_000);
    return () => clearTimeout(t);
  }, [back]);

  // --- Keys that belong to the paper in front

  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        // Already open: select what's there, to type over it. Opening focuses the field itself.
        if (searchInput.current) searchInput.current.select();
        else setSearchOpen(true);
      } else if (mod && e.key.toLowerCase() === "g") {
        e.preventDefault();
        step(e.shiftKey ? -1 : 1);
      } else if (e.altKey && e.key === "ArrowLeft" && back) {
        e.preventDefault();
        goBack();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // A paper in a hidden tab shows no previews or menus.
  useEffect(() => {
    if (!active) setPreview(null);
  }, [active]);

  const provider = pickProvider(p.overview, null);
  const guide = useGuide(store, tab.paper, provider);

  return (
    <div className="reader" data-active={active} aria-hidden={!active || undefined}>
      {p.sidebarOpen && (
        <Sidebar
          paper={tab.paper}
          outline={tab.outline}
          current={tab.view.current}
          view={p.sidebarView}
          onView={p.onSidebarView}
          onJump={jumpTo}
          notes={
            <NotesView
              doc={doc}
              editing={editingNote}
              onEditing={setEditingNote}
              onJump={jumpTo}
              onNoteChange={(id, note) => changeHighlight(id, { note })}
              onDeleteHighlight={deleteHighlight}
              onDeleteAnswer={(id) => store.update((d) => ({ ...d, answers: d.answers.filter((a) => a.id !== id) }))}
              onAsk={askAbout}
              onCardsFromHighlight={(h) => cardsFromPassage({ text: h.text, page: h.page }, h.note)}
              onCardsFromAnswer={(a) => cardsFromAnswer(a.question, a.quote, a.answer)}
              onExport={exportNotes}
            />
          }
          cards={
            <CardsView
              cards={cards}
              onReview={() => p.onReview(tab.id)}
              onNew={() => setEditor({ kind: "edit", card: null, page: tab.view.current })}
              onSuggest={() =>
                setEditor(
                  tab.paper.kind === "epub"
                    ? { kind: "write", title: "Cards from this chapter", instruction: ask.fromChapter(), focus: tab.view.current }
                    : { kind: "write", title: "Cards from the whole paper", instruction: ask.fromPaper(), focus: 0 },
                )
              }
              onEdit={(card) => setEditor({ kind: "edit", card, page: card.page })}
              onDelete={deleteCard}
              onExport={exportCards}
              onJump={jumpTo}
            />
          }
          guide={<GuideView paper={tab.paper} doc={doc} writing={guide} provider={provider} onJump={jumpTo} onOpenSettings={p.onOpenSettings} />}
        />
      )}
      {p.sidebarOpen && <PaneResizer pane="sidebar" />}

      <div className="reader-center">
        {searchOpen && (
          <div className="searchbar">
            <span className="sr-entry search-entry">
              <Search className="sr-icon" />
              <input
                ref={searchInput}
                autoFocus
                aria-label={`Find in the ${nounOf(tab.paper)}`}
                placeholder={`Find in the ${nounOf(tab.paper)}`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    step(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    closeSearch();
                  }
                }}
              />
              <span className="sr-caption sr-dim search-count" aria-live="polite">
                {!query.trim() ? "" : hits.length ? `${hitIndex + 1 || "–"} of ${hits.length}${searchDone ? "" : "+"}` : searchDone ? "No matches" : "Searching…"}
              </span>
            </span>
            <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!hits.length} onClick={() => step(-1)}>
              <ChevronUp />
            </button>
            <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Next match" title="Next (Enter)" disabled={!hits.length} onClick={() => step(1)}>
              <ChevronDown />
            </button>
            <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Close search" title="Close (Esc)" onClick={closeSearch}>
              <X />
            </button>
          </div>
        )}
        <ScanBar paper={tab.paper} recognition={recognition} />
        <Viewer
          paper={shown}
          zoom={tab.view.zoom}
          jump={tab.view.jump}
          onScale={onScale}
          onPageChange={onPageChange}
          onZoomStep={p.onZoomStep}
          onViewerElement={setViewerEl}
          selection={selection}
          highlights={shownHighlights}
          hits={searchOpen ? hits : EMPTY_HITS}
          currentHit={hitIndex}
          links={links}
          rulerKeys={active && !p.covered && !editor}
        />
        {resizing && (
          <div className="back-osd" role="status">
            <span className="sr-osd resizing">
              <LoaderCircle className="sr-icon spin" />
              Changing the text size…
            </span>
          </div>
        )}
        {back && !resizing && (
          <div className="back-osd">
            <button className="sr-osd back-button" onClick={goBack} title="Back (Alt+←)">
              <ArrowLeft className="sr-icon" />
              Back to page {pageLabel(tab.paper, back.page)}
            </button>
            <button className="sr-osd-btn back-close" aria-label="Dismiss" onClick={() => setBack(null)}>
              <X className="sr-icon" />
            </button>
          </div>
        )}
      </div>

      {active && (
        <SelectionMenu
          viewer={viewerEl}
          selection={selection}
          highlights={shownHighlights}
          numberOf={numberOf}
          onHighlight={addHighlight}
          onAsk={askAbout}
          onCards={cardsFromPassage}
          onRecolor={(id, color) => changeHighlight(id, { color })}
          onNote={(id) => {
            setEditingNote(id);
            p.onSidebarView("notes");
          }}
          onDelete={deleteHighlight}
        />
      )}
      {active && <AreaSelect viewer={viewerEl} selection={selection} paper={shown} mode={p.areaMode} onModeChange={p.onAreaMode} onAsk={askAbout} onAskNow={askNow} provider={provider} />}

      {p.chatOpen && <PaneResizer pane="chat" />}
      {p.chatOpen &&
        (ready ? (
          <ChatPanel
            key={doc.chatId}
            active={active}
            chatId={doc.chatId}
            paper={tab.paper}
            current={tab.view.current}
            overview={p.overview}
            quote={quote}
            onQuoteChange={setQuote}
            onOpenSettings={p.onOpenSettings}
            onRecheck={p.onRecheck}
            onOverview={p.onOverview}
            onJump={jumpTo}
            initial={doc.chat}
            pastChats={doc.pastChats}
            onPersist={persistChat}
            scope={doc.scope}
            onScope={chooseScope}
            onNewChat={newChat}
            onResume={resume}
            savedIds={savedIds}
            onToggleSave={toggleSave}
            onCards={cardsFromAnswer}
            request={areaAsk}
            onRequestDone={requestDone}
          />
        ) : (
          <aside className="sr-chat" aria-label="Chat" />
        ))}

      {preview && active && (
        <div
          className="sr-popover link-preview"
          style={{ left: preview.left, top: preview.top, transform: preview.below ? undefined : "translateY(-100%)" }}
          onPointerEnter={() => clearTimeout(hideTimer.current)}
          onPointerLeave={() => setPreview(null)}
        >
          {preview.link.url ? (
            <>
              <span className="link-preview-kind">
                <Globe className="sr-icon" />
                {hostOf(preview.link.url)}
              </span>
              <span className="link-preview-url">{preview.link.url}</span>
              <span className="link-preview-actions">
                {looksLikeLink(preview.link.url) && /arxiv\.org|alphaxiv\.org|doi\.org|\.pdf($|\?)/i.test(preview.link.url) && (
                  <button
                    className="sr-btn sr-btn-small"
                    onClick={() => {
                      setPreview(null);
                      p.onOpenLink(preview.link.url!);
                    }}
                  >
                    <FileText />
                    Open in Sidelight
                  </button>
                )}
                <button
                  className="sr-btn sr-btn-flat sr-btn-small"
                  onClick={() => {
                    setPreview(null);
                    openExternal(preview.link.url!);
                  }}
                >
                  <ExternalLink />
                  Open in browser
                </button>
              </span>
            </>
          ) : preview.loading ? (
            <LoaderCircle className="sr-icon spin" />
          ) : (
            <>
              <span className="link-preview-kind">
                <FileText className="sr-icon" />
                {preview.target ? `Page ${pageLabel(tab.paper, preview.target.page)}` : `In this ${nounOf(tab.paper)}`}
              </span>
              {preview.text ? <span className="link-preview-text">{preview.text}</span> : <span className="sr-dim">Click to go there.</span>}
            </>
          )}
        </div>
      )}

      {editor && (
        <CardEditor
          request={editor}
          paperId={tab.id}
          paper={tab.paper}
          provider={provider}
          onOpenSettings={() => {
            setEditor(null);
            p.onOpenSettings();
          }}
          onClose={() => setEditor(null)}
          onSaved={(n) => {
            p.onNotice(n === 1 ? "Card saved." : `${n} cards saved.`);
            p.onSidebarView("cards");
          }}
        />
      )}
    </div>
  );
}
