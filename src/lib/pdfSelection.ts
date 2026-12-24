import { useEffect, useState } from "react";
import { buildPageLayoutFromTextContent, createPdfSelection, renderHighlightSvg, type PdfSelectionController } from "textglide";
import type { LoadedPaper } from "./document";
import type { Box } from "./geometry";
import type { Rect } from "./paperData";
import { textContentOf } from "./pdf";

export type { PdfSelectionController };

/**
 * Text selection on a PDF's pages. Left to itself the browser selects pdf.js's invisible text
 * piece by piece: equations fill with boxes, and a drag stalls in blank space. textglide works
 * from where each letter is instead, so a drag follows the lines of its column, and it draws one
 * outline. PageCanvas gives it the pages. A book's pages are ordinary text and keep the browser's.
 */
export function usePdfSelection(viewer: HTMLElement | null, paper: LoadedPaper, active: boolean): PdfSelectionController | null {
  const [selection, setSelection] = useState<PdfSelectionController | null>(null);
  const doc = paper.kind === "pdf" ? paper.doc : null;

  useEffect(() => {
    if (!viewer || !doc) return;
    const s = createPdfSelection({
      scroller: viewer,
      pageCount: doc.numPages,
      // For a selection over pages that were scrolled past before they had their text.
      loadPageLayout: async (n) => {
        const page = await doc.getPage(n);
        return buildPageLayoutFromTextContent(n, await textContentOf(doc, n - 1), page.getViewport({ scale: 1 }));
      },
    });
    // Selecting elsewhere, or typing in a box, ends the selection on the paper, as anywhere else.
    const moved = () => {
      const at = getSelection()?.anchorNode;
      if (at?.isConnected && !viewer.contains(at) && s.getSelection()?.isDragging === false) s.clear();
    };
    document.addEventListener("selectionchange", moved);
    setSelection(s);
    return () => {
      document.removeEventListener("selectionchange", moved);
      setSelection(null);
      s.destroy();
    };
  }, [viewer, doc]);

  useEffect(() => {
    if (!active) selection?.clear();
  }, [active, selection]);

  return selection;
}

/** The selected text's boxes, in fractions of their pages. */
export function selectedRects(selection: PdfSelectionController): Rect[] {
  const pages = selection.getSelection()?.pages ?? [];
  return pages.flatMap((s) => s.rects.map((r) => ({ p: s.page - 1, x: r.x, y: r.y, w: r.width, h: r.height })));
}

/** One outline around a highlight's boxes on a page of this size, as an SVG path. */
export const highlightPath = (boxes: Box[], width: number, height: number) =>
  renderHighlightSvg(
    boxes.map((b) => ({ x: b.x, y: b.y, width: b.w, height: b.h })),
    { width, height },
  ).path;
