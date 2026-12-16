import { useEffect, useRef, useState } from "react";
import { GraduationCap, Highlighter, LayoutGrid, List } from "lucide-react";
import { pageLabel, type LoadedPaper, type OutlineEntry } from "../lib/pdf";
import { PageCanvas } from "./PageCanvas";

export type SidebarView = "pages" | "outline" | "notes" | "guide";

interface Props {
  paper: LoadedPaper;
  outline: OutlineEntry[] | null;
  current: number;
  view: SidebarView;
  onView: (v: SidebarView) => void;
  onJump: (index: number) => void;
}

const VIEWS: { id: SidebarView; label: string; key: string; Icon: typeof List }[] = [
  { id: "pages", label: "Pages", key: "Ctrl+1", Icon: LayoutGrid },
  { id: "outline", label: "Outline", key: "Ctrl+2", Icon: List },
  { id: "notes", label: "Notes", key: "Ctrl+3", Icon: Highlighter },
  { id: "guide", label: "Study guide", key: "Ctrl+4", Icon: GraduationCap },
];

export function Sidebar({ paper, outline, current, view, onView, onJump }: Props) {
  return (
    <nav className="sr-sidebar" aria-label="Sidebar">
      {view === "pages" && <Thumbnails paper={paper} current={current} onJump={onJump} />}
      {view === "outline" && <Outline outline={outline} current={current} onJump={onJump} />}
      {view === "notes" && (
        <div className="sr-sidebar-scroll">
          <div className="sidebar-empty">
            <strong>No notes yet</strong>
            Highlights and notes come in the next build.
          </div>
        </div>
      )}
      {view === "guide" && (
        <div className="sr-sidebar-scroll">
          <div className="sidebar-empty">
            <strong>Study guide</strong>
            Made from the paper once a model is connected.
          </div>
        </div>
      )}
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
            <PageCanvas
              doc={paper.doc}
              index={i}
              scale={scale}
              width={width}
              height={size.height * scale}
              root={root}
              withText={false}
              keep
              className="thumb-canvas"
              label=""
            />
            <span className="sr-thumb-num">{label}</span>
          </button>
        );
      })}
    </div>
  );
}

function Outline({ outline, current, onJump }: { outline: OutlineEntry[] | null; current: number; onJump: (i: number) => void }) {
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
          This PDF has no bookmarks.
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
