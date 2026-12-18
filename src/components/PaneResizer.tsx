import { useRef } from "react";

/** The side panes whose width can be dragged: the sidebar on the left, the chat on the right. */
export type Pane = "sidebar" | "chat";

const LIMITS: Record<Pane, { min: number; max: number; initial: number }> = {
  sidebar: { min: 180, max: 560, initial: 240 },
  chat: { min: 300, max: 760, initial: 400 },
};

const key = (pane: Pane) => `sidelight.width.${pane}`;
const cssVar = (pane: Pane) => (pane === "sidebar" ? "--sidebar-width" : "--chat-width");
const clamp = (pane: Pane, w: number) => Math.round(Math.min(LIMITS[pane].max, Math.max(LIMITS[pane].min, w)));

function apply(pane: Pane, width: number) {
  document.documentElement.style.setProperty(cssVar(pane), `${width}px`);
}

function current(pane: Pane): number {
  const w = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar(pane)));
  return Number.isFinite(w) ? w : LIMITS[pane].initial;
}

/** Puts back the widths the reader chose last time. Call once at startup. */
export function restorePaneWidths() {
  for (const pane of Object.keys(LIMITS) as Pane[]) {
    const saved = Number(localStorage.getItem(key(pane)));
    if (saved) apply(pane, clamp(pane, saved));
  }
}

function save(pane: Pane, width: number) {
  if (width === LIMITS[pane].initial) localStorage.removeItem(key(pane));
  else localStorage.setItem(key(pane), String(width));
}

/**
 * A handle on a pane's inner edge. Drag it, or focus it and use the arrow keys; a double-click
 * puts the default width back. Every open paper shares the widths.
 */
export function PaneResizer({ pane }: { pane: Pane }) {
  const start = useRef<{ x: number; width: number } | null>(null);
  // Dragging right widens the sidebar and narrows the chat.
  const sign = pane === "sidebar" ? 1 : -1;
  const label = pane === "sidebar" ? "Resize the sidebar" : "Resize the chat";

  const set = (width: number) => {
    const w = clamp(pane, width);
    apply(pane, w);
    return w;
  };

  return (
    <div
      className="pane-resizer"
      data-pane={pane}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={LIMITS[pane].min}
      aria-valuemax={LIMITS[pane].max}
      title={`${label} (double-click to reset)`}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, width: current(pane) };
        document.body.classList.add("resizing");
      }}
      onPointerMove={(e) => {
        if (start.current) set(start.current.width + sign * (e.clientX - start.current.x));
      }}
      onPointerUp={(e) => {
        if (!start.current) return;
        start.current = null;
        e.currentTarget.releasePointerCapture(e.pointerId);
        document.body.classList.remove("resizing");
        save(pane, current(pane));
      }}
      onPointerCancel={() => {
        start.current = null;
        document.body.classList.remove("resizing");
      }}
      onDoubleClick={() => save(pane, set(LIMITS[pane].initial))}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        const delta = e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0;
        if (!delta) return;
        e.preventDefault();
        save(pane, set(current(pane) + sign * delta));
      }}
    />
  );
}
