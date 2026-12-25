import { useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpenText, GraduationCap, Highlighter, LayoutGrid, List } from "lucide-react";
import { nounOf, pageLabel, type LoadedPaper, type OutlineEntry } from "../lib/document";
import { EpubPage } from "./EpubPage";
import { PageCanvas } from "./PageCanvas";

export type SidebarView = "pages" | "outline" | "notes" | "cards" | "guide";

interface Props {
  paper: LoadedPaper;
  outline: OutlineEntry[] | null;
  current: number;
  view: SidebarView;
  onView: (v: SidebarView) => void;
  onJump: (index: number) => void;
  notes: ReactNode;
  cards: ReactNode;
  guide: ReactNode;
}

const VIEWS: { id: SidebarView; label: string; key: string; Icon: typeof List }[] = [
  { id: "pages", label: "Pages", key: "Ctrl+1", Icon: LayoutGrid },
  { id: "outline", label: "Outline", key: "Ctrl+2", Icon: List },
  { id: "notes", label: "Notes", key: "Ctrl+3", Icon: Highlighter },
  { id: "cards", label: "Flashcards", key: "Ctrl+4", Icon: GraduationCap },
  { id: "guide", label: "Study guide", key: "Ctrl+5", Icon: BookOpenText },
];

export function Sidebar({ paper, outline, current, view, onView, onJump, notes, cards, guide }: Props) {
  return (
    <nav className="sr-sidebar" aria-label="Sidebar" data-view={view}>
      {view === "pages" && <Thumbnails paper={paper} current={current} onJump={onJump} />}
      {view === "outline" && <Outline outline={outline} current={current} onJump={onJump} empty={paper.kind === "epub" ? "This book has no table of contents." : `This ${nounOf(paper) === "book" ? "book" : "PDF"} has no bookmarks.`} />}
      {view === "notes" && notes}
      {view === "cards" && cards}
      {view === "guide" && guide}
      <div className="sr-toggles" role="group" aria-label="Sidebar view">
        {VIEWS.map(({ id, label, key, Icon }) => (
          <button
            key={id}
            className="sr-toggle"
            aria-label={label}
            title={`${label} (${key})`}
            aria-pressed={view === id}
            onClick={() => onView(id)}
          >
            <Icon />
          </button>
        ))}
      </div>
    </nav>
  );
}

function Thumbnails({ paper, current, onJump }: { paper: LoadedPaper; current: number; onJump: (i: number) => void }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const width = 134; // --thumbnail-width

  useEffect(() => {
    root?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [root, current]);

  return (
    <div className="sr-sidebar-scroll thumbs" ref={setRoot}>
      {paper.sizes.map((size, i) => {
        const scale = width / size.width;
        const label = pageLabel(paper, i);
        return (
          <button
            key={i}
            className="sr-thumb thumb"
            aria-current={i === current ? "page" : undefined}
            aria-label={`Page ${label}`}
            onClick={() => onJump(i)}
          >
            {paper.kind === "pdf" ? (
              <PageCanvas doc={paper.doc} index={i} scale={scale} width={width} height={size.height * scale} root={root} kind="thumb" className="thumb-canvas" label="" />
            ) : (
              <EpubPage book={paper.book} index={i} scale={scale} width={width} height={size.height * scale} root={root} kind="thumb" className="thumb-canvas" label="" />
            )}
            <span className="sr-thumb-num">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function Outline({ outline, current, onJump, empty }: { outline: OutlineEntry[] | null; current: number; onJump: (i: number) => void; empty: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // The section being read: the last entry that starts on or before the current page.
  let active = -1;
  outline?.forEach((e, i) => {
    if (e.pageIndex !== null && e.pageIndex <= current) active = i;
  });

  useEffect(() => {
    ref.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (outline === null) return <div className="sr-sidebar-scroll" />;
  if (outline.length === 0) {
    return (
      <div className="sr-sidebar-scroll">
        <div className="sidebar-empty">
          <strong>No outline</strong>
          {empty}
        </div>
      </div>
    );
  }
  return (
    <div className="sr-sidebar-scroll" ref={ref}>
      {outline.map((e, i) => (
        <button
          key={i}
          className="sr-outline-row"
          data-level={Math.min(e.level, 6)}
          aria-current={i === active ? "true" : undefined}
          disabled={e.pageIndex === null}
          onClick={() => e.pageIndex !== null && onJump(e.pageIndex)}
        >
          <span className="sr-outline-text">{e.title}</span>
          {e.pageIndex !== null && <span className="sr-outline-page">{e.pageIndex + 1}</span>}
        </button>
      ))}
    </div>
  );
}
