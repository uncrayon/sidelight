import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pageLabel, type LoadedPaper } from "../lib/pdf";
import { PageCanvas } from "./PageCanvas";

export type Zoom = { mode: "fit-width" } | { mode: "scale"; scale: number };

interface Props {
  paper: LoadedPaper;
  zoom: Zoom;
  jump: { index: number; nonce: number } | null;
  onScale: (scale: number) => void;
  onPageChange: (index: number) => void;
  onZoomStep: (direction: 1 | -1) => void;
  /** The scrolling element, for the selection toolbar. */
  onViewerElement?: (el: HTMLDivElement | null) => void;
}

const PAD = 24; // --space-xl around and between pages
export const MIN_SCALE = 0.25;
export const MAX_SCALE = 4;

/** All pages in one scrolling column, like Ubuntu's Document Viewer. Pages render only near the view. */
export const Viewer = memo(function Viewer({ paper, zoom, jump, onScale, onPageChange, onZoomStep, onViewerElement }: Props) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    onViewerElement?.(el);
  }, [el, onViewerElement]);

  useLayoutEffect(() => {
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);

  const widest = useMemo(() => Math.max(...paper.sizes.map((s) => s.width)), [paper]);
  const scale =
    zoom.mode === "fit-width"
      ? Math.min(MAX_SCALE, Math.max(MIN_SCALE, (width - 2 * PAD) / widest))
      : zoom.scale;

  useEffect(() => onScale(scale), [scale, onScale]);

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

  const onScroll = () => {
    if (!el) return;
    const index = pageAt(el.scrollTop + el.clientHeight * 0.4);
    const top = pageAt(el.scrollTop);
    anchor.current = { index: top, frac: (el.scrollTop - tops[top]) / (paper.sizes[top].height * scale) };
    if (index !== lastPage.current) {
      lastPage.current = index;
      onPageChange(index);
    }
  };

  useLayoutEffect(() => {
    if (!el) return;
    const { index, frac } = anchor.current;
    el.scrollTop = tops[index] + frac * paper.sizes[index].height * scale;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale, el]);

  useLayoutEffect(() => {
    if (!el || !jump) return;
    el.scrollTop = tops[jump.index] - PAD / 2;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump, el]);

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

  return (
    <div className="viewer" ref={setEl} tabIndex={0} onScroll={onScroll} aria-label="Paper">
      <div className="viewer-pages">
        {paper.sizes.map((s, i) => (
          <PageCanvas
            key={i}
            doc={paper.doc}
            index={i}
            scale={scale}
            width={s.width * scale}
            height={s.height * scale}
            root={el}
            kind="page"
            className="pdf-page"
            label={`Page ${pageLabel(paper, i)}`}
          />
        ))}
      </div>
    </div>
  );
});
