import { Fragment, useEffect, useRef, useState } from "react";
import { ArrowRight, Download, FileText, GraduationCap, Link, LoaderCircle, MoreVertical, Search, X } from "lucide-react";
import { isDue, type Card } from "../lib/cards";
import { sourceLabel, type PaperEntry } from "../lib/library";
import { searchLibrary, usePreparing, type ShelfHit } from "../lib/shelf";

export interface LibraryError {
  message: string;
  /** A page to open in the browser instead, such as a publisher's. */
  page?: string | null;
  /** A paper whose file has moved: offer to find it. */
  locate?: PaperEntry;
}

interface Props {
  papers: PaperEntry[];
  openIds: Set<string>;
  cards: Card[];
  busy: string | null;
  error: LibraryError | null;
  dragging: boolean;
  onPick: () => void;
  onOpenLink: (input: string) => void;
  onOpenEntry: (entry: PaperEntry, page?: number) => void;
  onRemove: (entry: PaperEntry) => void;
  onReview: () => void;
  onExportCards: () => void;
  onLocate: (entry: PaperEntry) => void;
  onOpenPage: (url: string) => void;
  onDismissError: () => void;
}

function when(t: number): string {
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: days > 300 ? "numeric" : undefined });
}

/** The start page: open a paper from a file or a link, pick up a recent one, review cards. */
export function Library(p: Props) {
  const papers = [...p.papers].sort((a, b) => b.openedAt - a.openedAt);
  const due = p.cards.filter((c) => isDue(c)).length;
  const cardPapers = new Set(p.cards.map((c) => c.paperId)).size;
  const [query, setQuery] = useState("");

  const error = p.error && (
    <div className="library-error" role="alert">
      <span>{p.error.message}</span>
      {p.error.locate && (
        <button className="sr-btn sr-btn-small" onClick={() => p.onLocate(p.error!.locate!)}>
          Find it…
        </button>
      )}
      {p.error.page && (
        <button className="sr-btn sr-btn-small" onClick={() => p.onOpenPage(p.error!.page!)}>
          Open the page
        </button>
      )}
      <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Dismiss" onClick={p.onDismissError}>
        <X />
      </button>
    </div>
  );

  if (!papers.length) {
    return (
      <main className="empty" data-dragging={p.dragging}>
        <div className="empty-icon">{p.busy ? <LoaderCircle className="spin" /> : <FileText />}</div>
        <h1>{p.busy ?? (p.dragging ? "Drop to open" : "Open a paper or book")}</h1>
        <p>Drop a PDF or EPUB here, choose one from your computer, or paste an arXiv or alphaXiv link or a DOI.</p>
        <button className="sr-btn sr-btn-pill sr-btn-suggested" onClick={p.onPick} disabled={!!p.busy}>
          Open a file…
        </button>
        <LinkEntry busy={!!p.busy} onOpen={p.onOpenLink} />
        {error}
      </main>
    );
  }

  return (
    <main className="library" data-dragging={p.dragging}>
      <div className="library-inner">
        <div className="library-top">
          <h1>{p.dragging ? "Drop to open" : "Library"}</h1>
          <div className="library-open">
            <LinkEntry busy={!!p.busy} onOpen={p.onOpenLink} />
            <button className="sr-btn sr-btn-suggested" onClick={p.onPick} disabled={!!p.busy}>
              Open a file…
            </button>
          </div>
        </div>
        {p.busy && (
          <div className="library-busy sr-dim">
            <LoaderCircle className="sr-icon spin" />
            {p.busy}
          </div>
        )}
        {error}

        <LibrarySearch query={query} onQuery={setQuery} />
        {query.trim() && <SearchResults {...p} query={query.trim()} papers={papers} />}

        {!query.trim() && p.cards.length > 0 && (
          <ul className="sr-list library-review">
            <li className="sr-row">
              <span className="sr-row-icon">
                <GraduationCap className="sr-icon" />
              </span>
              <span className="sr-row-text">
                <span>{due ? `${due === 1 ? "1 card" : `${due} cards`} to review` : "No cards to review now"}</span>
                <span className="sr-row-subtitle">
                  {p.cards.length === 1 ? "1 flashcard" : `${p.cards.length} flashcards`} from {cardPapers === 1 ? "1 paper" : `${cardPapers} papers`}
                </span>
              </span>
              <button className="sr-btn sr-btn-flat" onClick={p.onExportCards} title="A text file Anki imports with File › Import">
                <Download />
                Export for Anki…
              </button>
              <button className={`sr-btn ${due ? "sr-btn-suggested" : ""}`} disabled={!due} onClick={p.onReview}>
                Review
              </button>
            </li>
          </ul>
        )}

        {!query.trim() && (
          <>
            <span className="sr-group-label library-label">Recent</span>
            <div className="library-grid">
              {papers.map((e) => (
                <PaperCard key={e.id} entry={e} open={p.openIds.has(e.id)} onOpen={() => p.onOpenEntry(e)} onRemove={() => p.onRemove(e)} />
              ))}
            </div>
          </>
        )}
      </div>
    </main>
  );
}

function LibrarySearch({ query, onQuery }: { query: string; onQuery: (q: string) => void }) {
  const preparing = usePreparing();
  return (
    <div className="library-search">
      <span className="sr-entry">
        <Search className="sr-icon" />
        <input
          type="search"
          aria-label="Search your papers"
          placeholder="Search your papers, titles and text"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && onQuery("")}
        />
        {query && (
          <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Clear the search" title="Clear (Esc)" onClick={() => onQuery("")}>
            <X />
          </button>
        )}
      </span>
      {preparing > 0 && (
        <span className="sr-caption sr-dim library-preparing" role="status">
          <LoaderCircle className="sr-icon spin" />
          Reading {preparing === 1 ? "1 paper" : `${preparing} papers`} for the search…
        </span>
      )}
    </div>
  );
}

const plain = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** An excerpt with the words searched for in bold. */
function Marked({ text, query }: { text: string; query: string }) {
  const words = plain(query).match(/[\p{L}\p{N}]+/gu) ?? [];
  // The search finds plurals, and what the last word may be the start of.
  const found = (part: string) =>
    words.some((w, i) => part === w || (i === words.length - 1 && w.length > 1 && part.startsWith(w)) || [part, w].map((x) => x.replace(/(ie)?s$/, (_, y) => (y ? "y" : ""))).every((x, _, a) => x.length > 2 && x === a[0]));
  return (
    <>
      {text.split(/([\p{L}\p{N}\p{M}]+)/u).map((part, i) => (
        <Fragment key={i}>{i % 2 && found(plain(part)) ? <mark>{part}</mark> : part}</Fragment>
      ))}
    </>
  );
}

/** Papers with the words in their title, then pages with them in their text. */
function SearchResults({ query, papers, openIds, onOpenEntry, onRemove }: Pick<Props, "openIds" | "onOpenEntry" | "onRemove"> & { query: string; papers: PaperEntry[] }) {
  const [found, setFound] = useState<{ query: string; hits: ShelfHit[] } | null>(null);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      searchLibrary(query).then(
        (hits) => live && setFound({ query, hits }),
        () => live && setFound({ query, hits: [] }),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);
  const words = plain(query).split(/\s+/);
  const titled = papers.filter((p) => words.every((w) => plain(`${p.title} ${p.fileName}`).includes(w)));
  const hits = (found?.hits ?? []).flatMap((h) => {
    const entry = papers.find((p) => p.id === h.paper);
    return entry ? [{ ...h, entry }] : [];
  });
  const done = found?.query === query;
  return (
    <>
      {titled.length > 0 && (
        <>
          <span className="sr-group-label library-label">In titles</span>
          <div className="library-grid">
            {titled.map((e) => (
              <PaperCard key={e.id} entry={e} open={openIds.has(e.id)} onOpen={() => onOpenEntry(e)} onRemove={() => onRemove(e)} />
            ))}
          </div>
        </>
      )}
      {hits.length > 0 && (
        <>
          <span className="sr-group-label library-label">In the text</span>
          <ul className="sr-list library-hits">
            {hits.map((h) => (
              <li key={`${h.paper}:${h.page}`}>
                <button className="sr-row library-hit" onClick={() => onOpenEntry(h.entry, h.page)}>
                  <span className="sr-row-text">
                    <span className="library-hit-title">{h.entry.title || h.entry.fileName}</span>
                    <span className="sr-row-subtitle">
                      <Marked text={h.excerpt} query={found!.query} />
                    </span>
                  </span>
                  <span className="sr-caption sr-dim">p. {h.page + 1}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {done && !titled.length && !hits.length && <p className="library-none sr-dim">No paper has “{query}” in its title or text.</p>}
    </>
  );
}

function LinkEntry({ busy, onOpen }: { busy: boolean; onOpen: (input: string) => void }) {
  const [text, setText] = useState("");
  const go = () => {
    if (text.trim() && !busy) {
      onOpen(text.trim());
      setText("");
    }
  };
  return (
    <span className="sr-entry link-entry">
      <Link className="sr-icon" />
      <input
        aria-label="arXiv or alphaXiv link, DOI or PDF address"
        placeholder="arXiv or alphaXiv link, DOI, PDF address"
        value={text}
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && go()}
      />
      <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small" aria-label="Open link" title="Open" disabled={busy || !text.trim()} onClick={go}>
        <ArrowRight />
      </button>
    </span>
  );
}

function PaperCard({ entry, open, onOpen, onRemove }: { entry: PaperEntry; open: boolean; onOpen: () => void; onRemove: () => void }) {
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setMenu(false);
    window.addEventListener("pointerdown", down);
    return () => window.removeEventListener("pointerdown", down);
  }, [menu]);
  const read = entry.pages ? Math.min(1, (entry.furthestPage + 1) / entry.pages) : 0;
  return (
    <div className="sr-paper paper-card" ref={ref}>
      <button className="paper-open" onClick={onOpen} title={entry.title || entry.fileName}>
        <span className="sr-paper-cover paper-cover">
          {entry.cover ? (
            <img src={entry.cover} alt="" />
          ) : (
            <>
              <i className="t" />
              <i className="a" />
              <i />
              <i />
              <i />
              <i />
            </>
          )}
          {open && <span className="sr-osd paper-badge">Open</span>}
        </span>
        <span className="sr-paper-title">{entry.title || entry.fileName}</span>
      </button>
      <span className="sr-paper-meta">
        {sourceLabel(entry)} · {when(entry.openedAt)}
      </span>
      <span className="sr-progress" title={`Read to page ${entry.furthestPage + 1} of ${entry.pages}`}>
        <span style={{ width: `${read * 100}%` }} />
      </span>
      <button className="sr-btn sr-btn-flat sr-btn-icon sr-btn-small paper-more" aria-label="More" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
        <MoreVertical />
      </button>
      {menu && (
        <div className="menu paper-menu" role="menu">
          <button
            className="menu-item"
            role="menuitem"
            onClick={() => {
              setMenu(false);
              onRemove();
            }}
          >
            Remove from library…
          </button>
        </div>
      )}
    </div>
  );
}
