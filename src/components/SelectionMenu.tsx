import { useEffect, useState } from "react";
import { Check, Copy, MessageSquare } from "lucide-react";
import type { Quote } from "./ChatPanel";

interface Shown extends Quote {
  x: number;
  y: number;
}

const tidy = (s: string) => s.replace(/-\n(?=\p{Ll})/gu, "").replace(/\s+/g, " ").trim();

/** A small toolbar over text selected in the paper. */
export function SelectionMenu({ viewer, onAsk }: { viewer: HTMLElement | null; onAsk: (q: Quote) => void }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!viewer) return;
    const read = () => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return setShown(null);
      const range = sel.getRangeAt(0);
      const start = (range.startContainer.parentElement ?? null)?.closest<HTMLElement>(".pdf-page");
      if (!start || !viewer.contains(start)) return setShown(null);
      const text = tidy(sel.toString());
      if (text.length < 2) return setShown(null);
      const rect = range.getBoundingClientRect();
      const box = viewer.getBoundingClientRect();
      setCopied(false);
      setShown({
        text,
        page: Number(start.dataset.page) - 1,
        x: Math.min(Math.max(rect.left + rect.width / 2, box.left + 80), box.right - 80),
        y: Math.max(rect.top, box.top + 44),
      });
    };
    const up = () => setTimeout(read, 0);
    const hide = () => setShown(null);
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
      else if (e.shiftKey) setTimeout(read, 0); // keyboard selection
    };
    viewer.addEventListener("pointerup", up);
    viewer.addEventListener("scroll", hide, { passive: true });
    window.addEventListener("keyup", key);
    const collapse = () => getSelection()?.isCollapsed && hide();
    document.addEventListener("selectionchange", collapse);
    return () => {
      viewer.removeEventListener("pointerup", up);
      viewer.removeEventListener("scroll", hide);
      window.removeEventListener("keyup", key);
      document.removeEventListener("selectionchange", collapse);
    };
  }, [viewer]);

  if (!shown) return null;
  return (
    <span
      className="sr-popover selection-menu"
      role="toolbar"
      aria-label="Selected text"
      style={{ left: shown.x, top: shown.y }}
      onPointerDown={(e) => e.preventDefault()} // keep the selection
    >
      <button
        className="sr-btn sr-btn-flat"
        onClick={() => {
          onAsk({ text: shown.text, page: shown.page });
          getSelection()?.removeAllRanges();
          setShown(null);
        }}
      >
        <MessageSquare />
        Ask
      </button>
      <span className="sr-popover-sep" />
      <button
        className="sr-btn sr-btn-flat"
        onClick={() => navigator.clipboard.writeText(shown.text).then(() => setCopied(true))}
      >
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy"}
      </button>
    </span>
  );
}
