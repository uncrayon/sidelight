import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { RenderTask, TextContent } from "pdfjs-dist/types/src/display/api";
import { pdfjs, textContentOf, type PDFDocumentProxy } from "../lib/pdf";
import { onOcr } from "../lib/ocrText";
import type { PdfSelectionController } from "../lib/pdfSelection";
import { forgetDrawn, keepDrawn, schedule, type Ticket } from "../lib/renderQueue";

interface Props {
  doc: PDFDocumentProxy;
  index: number;
  scale: number;
  width: number;
  height: number;
  /** The scrolling element: pages render when they come within a screen and a half of it. */
  root: HTMLElement | null;
  /** Pages get selectable text and draw before thumbnails. */
  kind: "page" | "thumb";
  className: string;
  label: string;
  /** Drawn over the page: highlights, search matches, links. Told whether the page is near the view. */
  overlay?: (near: boolean) => ReactNode;
  /** Selects the text of pages; thumbnails have none. */
  selection?: PdfSelectionController | null;
}

/** A page's text layer and what it was made from. */
interface PageText {
  container: HTMLDivElement;
  divs: HTMLElement[];
  content: TextContent;
}

/**
 * A page's text layer is built once scrolling has paused this long. Building one blocks the
 * main thread for up to ~100 ms, which shows as a stutter mid-scroll but not at rest.
 */
const TEXT_DELAY = 200;

const isCancel = (err: unknown) => {
  const name = (err as { name?: string })?.name;
  return name === "RenderingCancelledException" || name === "AbortException";
};

function release(canvas: HTMLCanvasElement) {
  canvas.remove();
  try {
    // Frees the bitmap now rather than at garbage collection. A canvas handed to the
    // renderer worker can't be resized, and is freed when collected.
    canvas.width = canvas.height = 0;
  } catch {
    /* transferred to the renderer worker */
  }
}

/** One PDF page drawn on a canvas, with pdf.js's invisible text layer on top for selection (see pdfSelection.ts). */
export const PageCanvas = memo(function PageCanvas({ doc, index, scale, width, height, root, kind, className, label, overlay, selection }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [visible, setVisible] = useState(false);
  const [drawnScale, setDrawnScale] = useState<number | null>(null);
  const nearRef = useRef(false);
  const visibleRef = useRef(false);
  const ticket = useRef<Ticket | null>(null);
  const textLayer = useRef<HTMLDivElement | null>(null);
  const [text, setText] = useState<PageText | null>(null);
  nearRef.current = near;
  visibleRef.current = visible;

  useEffect(() => {
    const el = ref.current;
    if (!el || !root) return;
    const nearby = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root, rootMargin: "150% 0px" });
    const onScreen = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { root });
    nearby.observe(el);
    onScreen.observe(el);
    return () => {
      nearby.disconnect();
      onScreen.disconnect();
      forgetDrawn(el);
    };
  }, [root]);

  // The text layer sizes itself from this variable, so it follows the page while zooming.
  useLayoutEffect(() => {
    ref.current?.style.setProperty("--scale-factor", String(scale));
  }, [scale]);

  // Draw the page when it's near the view and not yet drawn at this zoom. A drawing at the
  // old zoom stays up, stretched, until the new one is ready.
  useEffect(() => {
    const host = ref.current;
    if (!host || !near || drawnScale === scale) return;
    let cancelled = false;
    let task: RenderTask | null = null;

    ticket.current = schedule(kind === "thumb" ? 2 : visibleRef.current ? 0 : 1, async () => {
      if (cancelled) return;
      const page = await doc.getPage(index + 1);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      const dpr = window.devicePixelRatio || 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      const old = host.querySelector("canvas");
      if (!old) host.prepend(canvas); // nothing to show yet: let it fill in as it draws
      task = page.render({ canvas, viewport, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
      try {
        await task.promise;
      } catch (err) {
        release(canvas);
        if (!isCancel(err)) console.error(err);
        return;
      }
      if (old) {
        old.replaceWith(canvas);
        release(old);
      }
      host.dataset.state = "drawn";
      setDrawnScale(scale);
      if (kind === "page") {
        keepDrawn(host, canvas.width * canvas.height, () => nearRef.current, () => {
          const c = host.querySelector("canvas");
          if (c) release(c);
          textLayer.current?.remove();
          textLayer.current = null;
          setText(null);
          delete host.dataset.state;
          setDrawnScale(null);
        });
      }
    });

    return () => {
      cancelled = true;
      ticket.current?.cancel();
      ticket.current = null;
      task?.cancel();
    };
  }, [near, scale, doc, index, kind, drawnScale]);

  // A page that scrolls into view jumps the queue.
  useEffect(() => {
    if (kind === "page") ticket.current?.setPriority(visible ? 0 : 1);
  }, [visible, kind]);

  // A scanned page's text arrives when it's recognized: its text layer is made again.
  const [textVersion, setTextVersion] = useState(0);
  useEffect(() => {
    if (kind !== "page") return;
    return onOcr((d, page) => {
      if (d !== doc || page !== index) return;
      textLayer.current?.remove();
      textLayer.current = null;
      setText(null);
      setTextVersion((v) => v + 1);
    });
  }, [doc, index, kind]);

  const hasDrawing = drawnScale !== null;
  useEffect(() => {
    const host = ref.current;
    if (kind !== "page" || !host || !root || !visible || !hasDrawing || textLayer.current) return;
    let cancelled = false;
    let layer: pdfjs.TextLayer | null = null;
    let timer = 0;
    const build = async () => {
      root.removeEventListener("scroll", wait);
      try {
        const page = await doc.getPage(index + 1);
        if (cancelled) return;
        const container = document.createElement("div");
        container.className = "textLayer";
        const content = await textContentOf(doc, index);
        if (cancelled) return;
        layer = new pdfjs.TextLayer({
          textContentSource: content,
          container,
          viewport: page.getViewport({ scale: Number(host.style.getPropertyValue("--scale-factor")) || 1 }),
        });
        await layer.render();
        if (cancelled) return;
        host.append(container);
        textLayer.current = container;
        setText({ container, divs: layer.textDivs, content });
        // A scan: drags over it draw a box to ask about (AreaSelect).
        host.toggleAttribute("data-textless", !container.textContent?.trim());
      } catch (err) {
        if (!isCancel(err)) console.error(err);
      }
    };
    function wait() {
      clearTimeout(timer);
      timer = window.setTimeout(build, TEXT_DELAY);
    }
    root.addEventListener("scroll", wait, { passive: true });
    wait();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      root.removeEventListener("scroll", wait);
      layer?.cancel();
    };
  }, [visible, hasDrawing, root, doc, index, kind, textVersion]);

  // Selection measures the letters on the page, and again on a new drawing of it.
  useEffect(() => {
    const host = ref.current;
    if (!selection || !host || !text || !hasDrawing) return;
    const { container, divs, content } = text;
    const items = content.items as { str?: string }[]; // marked content has no text
    return selection.registerPage({ page: index + 1, pageElement: host, textLayer: container, canvas: host.querySelector("canvas"), items, styles: content.styles, textDivs: divs });
  }, [selection, text, hasDrawing, drawnScale, index]);

  return (
    <div ref={ref} className={className} style={{ width, height }} data-page={index + 1} aria-label={label}>
      {overlay?.(near)}
    </div>
  );
});
