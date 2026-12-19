import { useEffect, useRef, useState } from "react";
import { ArrowRight, Download, FileText, GraduationCap, Link, LoaderCircle, MoreVertical, X } from "lucide-react";
import { isDue, type Card } from "../lib/cards";
import { sourceLabel, type PaperEntry } from "../lib/library";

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
  onOpenEntry: (entry: PaperEntry) => void;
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
        <p>Drop a PDF or EPUB here, choose one from your computer, or paste an arXiv link or DOI.</p>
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

        {p.cards.length > 0 && (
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

        <span className="sr-group-label library-label">Recent</span>
        <div className="library-grid">
          {papers.map((e) => (
            <PaperCard key={e.id} entry={e} open={p.openIds.has(e.id)} onOpen={() => p.onOpenEntry(e)} onRemove={() => p.onRemove(e)} />
          ))}
        </div>
      </div>
    </main>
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
        aria-label="arXiv link, DOI or PDF address"
        placeholder="arXiv link, DOI or PDF address"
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
