import { useEffect, useRef, useState } from "react";
import { AArrowDown, AArrowUp, ALargeSmall } from "lucide-react";
import { TEXT_SIZES, setTextSize, stepTextSize, useTextSize } from "../lib/textSize";
import { isMac } from "../lib/platform";

const keys = (sign: string) => (isMac ? `⇧⌘${sign}` : `Ctrl+Shift+${sign}`);

/** The header's text size button, for books: a popover with smaller, larger, and back to the book's own. */
export function TextSize() {
  const size = useTextSize();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("keydown", key);
    };
  }, [open]);

  return (
    <span className="text-size" ref={ref}>
      <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Text size" title="Text size" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ALargeSmall />
      </button>
      {open && (
        <span className="sr-popover text-size-popover" role="dialog" aria-label="Text size">
          <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Smaller text" title={`Smaller text (${keys("<")})`} disabled={size === TEXT_SIZES[0]} onClick={() => stepTextSize(-1)}>
            <AArrowDown />
          </button>
          <button className="sr-btn sr-btn-flat zoom-level" title="Back to the book's own size" aria-live="polite" onClick={() => setTextSize(1)}>
            {Math.round(size * 100)}%
          </button>
          <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Larger text" title={`Larger text (${keys(">")})`} disabled={size === TEXT_SIZES[TEXT_SIZES.length - 1]} onClick={() => stepTextSize(1)}>
            <AArrowUp />
          </button>
        </span>
      )}
    </span>
  );
}
