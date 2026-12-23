import { useEffect, useState } from "react";
import { Menu, MessageSquare, PanelLeft, Ruler, SquareDashedMousePointer, ZoomIn, ZoomOut } from "lucide-react";
import type { Platform } from "../lib/platform";
import { RULER_KEYS } from "./ReadingRuler";
import { TextSize } from "./TextSize";
import { WindowControls } from "./WindowControls";

interface Props {
  platform: Platform;
  title: string;
  subtitle: string | null;
  hasPaper: boolean;
  /** An EPUB is open: its text can be set larger or smaller. */
  isBook: boolean;
  pageLabel: string;
  pageCount: number;
  onPageEntry: (text: string) => void;
  zoomText: string;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitWidth: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  chatOpen: boolean;
  onToggleChat: () => void;
  areaMode: boolean;
  onToggleArea: () => void;
  ruler: boolean;
  onToggleRuler: () => void;
  menuOpen: boolean;
  onToggleMenu: () => void;
}

/** The one bar across the top of the window. Empty areas drag the window; double-click maximizes. */
export function HeaderBar(p: Props) {
  const [entry, setEntry] = useState(p.pageLabel);
  useEffect(() => setEntry(p.pageLabel), [p.pageLabel]);

  return (
    <header className="sr-headerbar" data-tauri-drag-region>
      <div className="sr-headerbar-start" data-tauri-drag-region>
        <button
          className="sr-btn sr-btn-flat sr-btn-icon"
          aria-label="Sidebar"
          title="Sidebar (F9)"
          aria-pressed={p.hasPaper && p.sidebarOpen}
          disabled={!p.hasPaper}
          onClick={p.onToggleSidebar}
        >
          <PanelLeft />
        </button>
      </div>

      <div className="sr-headerbar-title" data-tauri-drag-region>
        <span className="sr-title" data-tauri-drag-region>
          {p.title}
        </span>
        {p.subtitle && (
          <span className="sr-subtitle" data-tauri-drag-region>
            {p.subtitle}
          </span>
        )}
      </div>

      <div className="sr-headerbar-end" data-tauri-drag-region>
        {p.hasPaper && (
          <>
            <span className="sr-page-entry page-entry">
              <input
                aria-label="Page"
                value={entry}
                onChange={(e) => setEntry(e.target.value)}
                onFocus={(e) => e.target.select()}
                onBlur={() => setEntry(p.pageLabel)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    p.onPageEntry(entry);
                    (e.target as HTMLInputElement).blur();
                  } else if (e.key === "Escape") {
                    setEntry(p.pageLabel);
                    (e.target as HTMLInputElement).blur();
                  }
                }}
              />
              of {p.pageCount}
            </span>
            <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Zoom out" title="Zoom out (Ctrl+−)" onClick={p.onZoomOut}>
              <ZoomOut />
            </button>
            <button className="sr-btn sr-btn-flat zoom-level" title="Fit width (Ctrl+0)" onClick={p.onFitWidth}>
              {p.zoomText}
            </button>
            <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Zoom in" title="Zoom in (Ctrl++)" onClick={p.onZoomIn}>
              <ZoomIn />
            </button>
            {p.isBook && <TextSize />}
            <button
              className="sr-btn sr-btn-flat sr-btn-icon"
              aria-label="Ask about an area"
              title="Ask about an area: draw a box over an equation, table, figure or handwriting (Ctrl+Shift+A, or Alt-drag)"
              aria-pressed={p.areaMode}
              onClick={p.onToggleArea}
            >
              <SquareDashedMousePointer />
            </button>
            <button
              className="sr-btn sr-btn-flat sr-btn-icon"
              aria-label="Reading ruler"
              title={`Reading ruler: follows the mouse, or ↑ and ↓ line by line (${RULER_KEYS})`}
              aria-pressed={p.ruler}
              onClick={p.onToggleRuler}
            >
              <Ruler />
            </button>
            <button
              className="sr-btn sr-btn-flat sr-btn-icon"
              aria-label="Chat"
              title="Chat (Ctrl+J)"
              aria-pressed={p.chatOpen}
              onClick={p.onToggleChat}
            >
              <MessageSquare />
            </button>
          </>
        )}
        <button
          className="sr-btn sr-btn-flat sr-btn-icon"
          aria-label="Main menu"
          aria-haspopup="menu"
          aria-expanded={p.menuOpen}
          title="Main menu (F10)"
          onClick={p.onToggleMenu}
        >
          <Menu />
        </button>
        <WindowControls platform={p.platform} />
      </div>
    </header>
  );
}
