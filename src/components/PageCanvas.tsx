import { useEffect, useRef, useState } from "react";
import type { RenderTask } from "pdfjs-dist/types/src/display/api";
import { pdfjs, type PDFDocumentProxy } from "../lib/pdf";

interface Props {
  doc: PDFDocumentProxy;
  index: number;
  scale: number;
  width: number;
  height: number;
  /** The scrolling element: pages render when they come within a screen of it. */
  root: HTMLElement | null;
  withText: boolean;
  /** Keep the render when it scrolls away (thumbnails are small); pages free their memory. */
  keep?: boolean;
  className: string;
  label: string;
}

/** One PDF page drawn on a canvas, with pdf.js's invisible text layer on top for selection. */
export function PageCanvas({ doc, index, scale, width, height, root, withText, keep, className, label }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root, rootMargin: "100% 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    if (!near) {
      if (!keep) host.replaceChildren();
      return;
    }
    let cancelled = false;
    let task: RenderTask | null = null;
    let text: pdfjs.TextLayer | null = null;

    (async () => {
      const page = await doc.getPage(index + 1);
      if (cancelled) return;
      const viewport = page.getViewport({ scale });
      const dpr = window.devicePixelRatio || 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      task = page.render({ canvas, viewport, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
      await task.promise;
      if (cancelled) return;
      if (!withText) {
        host.replaceChildren(canvas);
        return;
      }
      const layer = document.createElement("div");
      layer.className = "textLayer";
      host.style.setProperty("--scale-factor", String(scale));
      text = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport });
      await text.render();
      if (cancelled) return;
      host.replaceChildren(canvas, layer);
    })().catch((err: unknown) => {
      if ((err as { name?: string })?.name !== "RenderingCancelledException") console.error(err);
    });

    return () => {
      cancelled = true;
      task?.cancel();
      text?.cancel();
    };
  }, [near, scale, doc, index, withText, keep]);

  return <div ref={ref} className={className} style={{ width, height }} data-page={index + 1} aria-label={label} />;
}
