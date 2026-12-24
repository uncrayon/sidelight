import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StickyNote } from "lucide-react";
import type { Box, Hit } from "../lib/geometry";
import { pageLinks, type PageLink } from "../lib/links";
import type { Highlight } from "../lib/paperData";
import { pageLabel, type LoadedPaper } from "../lib/document";
import type { EpubBook } from "../lib/epub";
import type { PDFDocumentProxy } from "../lib/pdf";
import { highlightPath, type PdfSelectionController } from "../lib/pdfSelection";
import { EpubPage } from "./EpubPage";
import { PageCanvas } from "./PageCanvas";
import { ReadingRuler } from "./ReadingRuler";

export type Zoom = { mode: "fit-width" } | { mode: "scale"; scale: number };

/** Scroll to a page; with `y` (a fraction of the page), to that point on it. */
export interface Jump {
  index: number;
  y?: number | null;
  /** The page is one the viewer shows, rather than a numbered page of a book (see EpubBook). */
  shown?: boolean;
  nonce: number;
}

export interface LinkHandlers {
  enter: (link: PageLink, page: number, el: HTMLElement) => void;
  leave: () => void;
  activate: (link: PageLink, page: number) => void;
}

interface Props {
  /** A book here is the one laid out at the reader's text size. */
  paper: LoadedPaper;
  zoom: Zoom;
  jump: Jump | null;
  onScale: (scale: number) => void;
  /** The page being read; in a book, the numbered one. */
  onPageChange: (index: number) => void;
  onZoomStep: (direction: 1 | -1) => void;
  /** The scrolling element, for the selection toolbar. */
  onViewerElement?: (el: HTMLDivElement | null) => void;
  /** Selects a PDF's text. */
  selection: PdfSelectionController | null;
  highlights: Highlight[];
  hits: Hit[];
  currentHit: number;
  links: LinkHandlers;
  /** The arrow keys go to the reading ruler, when it's on. */
  rulerKeys: boolean;
}

const PAD = 24; // --space-xl around and between pages
export const MIN_SCALE = 0.25;
export const MAX_SCALE = 4;

/** A highlight's part on one page. */
interface Mark {
  h: Highlight;
  boxes: Box[];
}

const place = (b: Box) => ({ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` });

/** All pages in one scrolling column, like Ubuntu's Document Viewer. Pages render only near the view. */
export const Viewer = memo(function Viewer({
  paper,
  zoom,
  jump,
  onScale,
  onPageChange,
  onZoomStep,
  onViewerElement,
  selection,
  highlights,
  hits,
  currentHit,
  links,
  rulerKeys,
}: Props) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    onViewerElement?.(el);
  }, [el, onViewerElement]);

  useLayoutEffect(() => {
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => el.clientWidth && setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);

  const widest = useMemo(() => Math.max(...paper.sizes.map((s) => s.width)), [paper]);
  const scale =
    zoom.mode === "fit-width"
      ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, (width - 2 * PAD) / widest))
      : zoom.scale;

  useEffect(() => {
    if (width) onScale(scale);
  }, [scale, width, onScale]);

  const tops = useMemo(() => {
    let y = PAD;
    return paper.sizes.map((s) => {
      const top = y;
      y += s.height * scale + PAD;
      return top;
    });
  }, [paper, scale]);

  // Where the reader is, as a page and a fraction of it, so zooming keeps the same spot in view.
  const anchor = useRef({ index: 0, frac: -1, top: 0 });
  const lastPage = useRef(-1);

  const pageAt = (y: number) => {
    let lo = 0;
    let hi = tops.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tops[mid] <= y) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const remember = (top: number) => {
    const index = pageAt(top);
    anchor.current = { index, frac: (top - tops[index]) / (paper.sizes[index].height * scale), top };
  };

  const onScroll = () => {
    if (!el || !width) return;
    const y = el.scrollTop + el.clientHeight * 0.4;
    const at = pageAt(y);
    const index = paper.kind === "epub" ? paper.book.numberOf(at, (y - tops[at]) / (paper.sizes[at].height * scale)) : at;
    remember(el.scrollTop);
    if (index !== lastPage.current) {
      lastPage.current = index;
      onPageChange(index);
    }
  };

  useLayoutEffect(() => {
    if (!el || !width) return;
    const { index, frac } = anchor.current;
    el.scrollTop = tops[index] + frac * paper.sizes[index].height * scale;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale, el]);

  // A book laid out at another text size keeps the line at the top of the view where it is. While
  // the reader tries sizes without scrolling, that's always the same line.
  const laid = useRef(paper);
  const held = useRef<{ at: ReturnType<EpubBook["charAt"]>; off: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const was = laid.current;
    laid.current = paper;
    if (!el || !width || was === paper || was.kind !== "epub" || paper.kind !== "epub" || was.book === paper.book) return;
    // Where the view was: the new pages may be fewer, which already scrolled it.
    const { index, frac, top } = anchor.current;
    if (!held.current || Math.abs(held.current.top - top) > 1) {
      const at = was.book.charAt(index, frac);
      const spot = at && was.book.spotOf(at);
      // How far under the edge the line is: more than a page's margin is a gap that won't be there.
      held.current = { at, off: spot && spot.index === index ? Math.min(spot.y - frac, 0.08) : 0.03, top: 0 };
    }
    const { at, off } = held.current;
    const to = at ? paper.book.spotOf(at) : paper.book.show(was.book.numberOf(index, frac));
    el.scrollTop = tops[to.index] + (to.y - off) * paper.sizes[to.index].height * scale;
    held.current.top = el.scrollTop;
    remember(el.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paper, el, width]);

  // A jump waits until the viewer has a size, since where pages sit depends on the zoom.
  const applied = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!el || !jump || !width || applied.current === jump.nonce) return;
    applied.current = jump.nonce;
    const { index, y } = paper.kind === "epub" && !jump.shown ? paper.book.show(jump.index, jump.y) : { index: jump.index, y: jump.y ?? 0 };
    // A numbered page of a book can start partway down one that's shown.
    const top = tops[index] + y * paper.sizes[index].height * scale;
    el.scrollTop = Math.max(0, jump.y != null ? top - el.clientHeight / 3 : y < 0.1 ? tops[index] - PAD / 2 : top - PAD);
    remember(el.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, el, width]);

  useEffect(() => {
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      onZoomStep(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [el, onZoomStep]);

  useEffect(() => {
    el?.focus({ preventScroll: true });
  }, [el, paper.id]);

  const marksByPage = useMemo(() => {
    const m = new Map<number, Mark[]>();
    for (const h of highlights) {
      for (const p of new Set(h.rects.map((r) => r.p))) {
        const list = m.get(p) ?? [];
        list.push({ h, boxes: h.rects.filter((r) => r.p === p) });
        m.set(p, list);
      }
    }
    return m;
  }, [highlights]);

  const hitsByPage = useMemo(() => {
    const m = new Map<number, { boxes: Box[]; n: number }[]>();
    hits.forEach((hit, n) => {
      const list = m.get(hit.page) ?? [];
      list.push({ boxes: hit.boxes, n });
      m.set(hit.page, list);
    });
    return m;
  }, [hits]);

  return (
    <div className="viewer" ref={setEl} tabIndex={0} onScroll={onScroll} aria-label={paper.kind === "epub" ? "Book" : "Paper"}>
      {el && width > 0 && <ReadingRuler viewer={el} paper={paper} tops={tops} scale={scale} width={width} keys={rulerKeys} />}
      <div className="viewer-pages">
        {paper.sizes.map((s, i) => {
          const common = {
            index: i,
            scale,
            width: s.width * scale,
            height: s.height * scale,
            root: el,
            kind: "page" as const,
            className: "pdf-page",
            label: `Page ${pageLabel(paper, i)}`,
            overlay: (near: boolean) => (
              <PageOverlay
                doc={paper.kind === "pdf" ? paper.doc : null}
                index={i}
                near={near}
                width={s.width * scale}
                height={s.height * scale}
                marks={marksByPage.get(i)}
                hits={hitsByPage.get(i)}
                currentHit={currentHit}
                links={links}
              />
            ),
          };
          return paper.kind === "pdf" ? <PageCanvas key={i} doc={paper.doc} selection={selection} {...common} /> : <EpubPage key={i} book={paper.book} links={links} {...common} />;
        })}
      </div>
    </div>
  );
});

const PageOverlay = memo(function PageOverlay({
  doc,
  index,
  near,
  width,
  height,
  marks,
  hits,
  currentHit,
  links,
}: {
  /** A PDF's links are drawn over the page; an EPUB's are in its text. */
  doc: PDFDocumentProxy | null;
  index: number;
  near: boolean;
  width: number;
  height: number;
  marks?: Mark[];
  hits?: { boxes: Box[]; n: number }[];
  currentHit: number;
  links: LinkHandlers;
}) {
  const pins = marks?.filter((m) => m.h.note.trim());
  const paths = useMemo(() => (near && marks ? marks.map((m) => highlightPath(m.boxes, width, height)) : []), [near, marks, width, height]);
  return (
    <>
      {marks?.length || hits?.length ? (
        <div className="page-marks" aria-hidden>
          {near && marks && (
            <svg viewBox={`0 0 ${width} ${height}`}>
              {marks.map((m, i) => (
                <path key={m.h.id} className="page-hl" data-highlight={m.h.id} d={paths[i]} fillRule="evenodd" style={{ fill: `var(--highlight-${m.h.color})` }} />
              ))}
            </svg>
          )}
          {hits?.flatMap((hit) =>
            hit.boxes.map((b, j) => <div key={`${hit.n}-${j}`} className="page-hit" data-current={hit.n === currentHit || undefined} style={place(b)} />),
          )}
        </div>
      ) : null}
      {near && doc && <PageLinks doc={doc} index={index} handlers={links} />}
      {pins && pins.length > 0 && (
        <div className="page-pins">
          {pins.map((m) => (
            <button key={m.h.id} className="sr-pin page-pin" data-highlight={m.h.id} style={{ top: `${m.boxes[0].y * 100}%` }} title={m.h.note} aria-label="Note">
              <StickyNote className="sr-icon" />
            </button>
          ))}
        </div>
      )}
    </>
  );
});

function PageLinks({ doc, index, handlers }: { doc: PDFDocumentProxy; index: number; handlers: LinkHandlers }) {
  const [links, setLinks] = useState<PageLink[]>([]);
  useEffect(() => {
    let live = true;
    pageLinks(doc, index).then((l) => live && setLinks(l));
    return () => {
      live = false;
    };
  }, [doc, index]);
  if (!links.length) return null;
  return (
    <div className="page-links">
      {links.map((l, i) => (
        <a
          key={i}
          className="page-link"
          href={l.url ?? "#"}
          style={place(l.box)}
          aria-label={l.url ? `Link to ${l.url}` : "Link in the paper"}
          onClick={(e) => {
            e.preventDefault();
            handlers.activate(l, index);
          }}
          onPointerEnter={(e) => handlers.enter(l, index, e.currentTarget)}
          onPointerLeave={handlers.leave}
        />
      ))}
    </div>
  );
}
