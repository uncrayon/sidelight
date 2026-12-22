import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StickyNote } from "lucide-react";
import type { Box, Hit } from "../lib/geometry";
import { pageLinks, type PageLink } from "../lib/links";
import type { Highlight } from "../lib/paperData";
import { pageLabel, type LoadedPaper } from "../lib/document";
import type { PDFDocumentProxy } from "../lib/pdf";
import { EpubPage } from "./EpubPage";
import { PageCanvas } from "./PageCanvas";
import { ReadingRuler } from "./ReadingRuler";

export type Zoom = { mode: "fit-width" } | { mode: "scale"; scale: number };

/** Scroll to a page; with `y` (a fraction of the page), to that point on it. */
export interface Jump {
  index: number;
  y?: number | null;
  nonce: number;
}

export interface LinkHandlers {
  enter: (link: PageLink, page: number, el: HTMLElement) => void;
  leave: () => void;
  activate: (link: PageLink, page: number) => void;
}

interface Props {
  paper: LoadedPaper;
  zoom: Zoom;
  jump: Jump | null;
  onScale: (scale: number) => void;
  onPageChange: (index: number) => void;
  onZoomStep: (direction: 1 | -1) => void;
  /** The scrolling element, for the selection toolbar. */
  onViewerElement?: (el: HTMLDivElement | null) => void;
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
  const anchor = useRef({ index: 0, frac: -1 });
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
    anchor.current = { index, frac: (top - tops[index]) / (paper.sizes[index].height * scale) };
  };

  const onScroll = () => {
    if (!el || !width) return;
    const index = pageAt(el.scrollTop + el.clientHeight * 0.4);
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

  // A jump waits until the viewer has a size, since where pages sit depends on the zoom.
  const applied = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!el || !jump || !width || applied.current === jump.nonce) return;
    applied.current = jump.nonce;
    const height = paper.sizes[jump.index].height * scale;
    const target = jump.y == null ? tops[jump.index] - PAD / 2 : tops[jump.index] + jump.y * height - el.clientHeight / 3;
    el.scrollTop = Math.max(0, target);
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
  }, [el, paper]);

  const marksByPage = useMemo(() => {
    const m = new Map<number, { h: Highlight; box: Box; i: number }[]>();
    for (const h of highlights) {
      h.rects.forEach((r, i) => {
        const list = m.get(r.p) ?? [];
        list.push({ h, box: r, i });
        m.set(r.p, list);
      });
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
                marks={marksByPage.get(i)}
                hits={hitsByPage.get(i)}
                currentHit={currentHit}
                links={links}
              />
            ),
          };
          return paper.kind === "pdf" ? <PageCanvas key={i} doc={paper.doc} {...common} /> : <EpubPage key={i} book={paper.book} links={links} {...common} />;
        })}
      </div>
    </div>
  );
});

const PageOverlay = memo(function PageOverlay({
  doc,
  index,
  near,
  marks,
  hits,
  currentHit,
  links,
}: {
  /** A PDF's links are drawn over the page; an EPUB's are in its text. */
  doc: PDFDocumentProxy | null;
  index: number;
  near: boolean;
  marks?: { h: Highlight; box: Box; i: number }[];
  hits?: { boxes: Box[]; n: number }[];
  currentHit: number;
  links: LinkHandlers;
}) {
  const pins = marks?.filter((m) => m.h.note.trim() && m.i === m.h.rects.findIndex((r) => r.p === index));
  return (
    <>
      {marks?.length || hits?.length ? (
        <div className="page-marks" aria-hidden>
          {marks?.map((m) => <div key={`${m.h.id}-${m.i}`} className={`page-hl sr-hl-${m.h.color}`} style={place(m.box)} />)}
          {hits?.flatMap((hit) =>
            hit.boxes.map((b, j) => <div key={`${hit.n}-${j}`} className="page-hit" data-current={hit.n === currentHit || undefined} style={place(b)} />),
          )}
        </div>
      ) : null}
      {near && doc && <PageLinks doc={doc} index={index} handlers={links} />}
      {pins && pins.length > 0 && (
        <div className="page-pins">
          {pins.map((m) => (
            <button key={m.h.id} className="sr-pin page-pin" data-highlight={m.h.id} style={{ top: `${m.box.y * 100}%` }} title={m.h.note} aria-label="Note">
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
