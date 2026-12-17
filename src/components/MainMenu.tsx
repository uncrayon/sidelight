import { useEffect, useRef } from "react";
import type { ThemePref } from "../hooks/useTheme";

interface Props {
  theme: ThemePref;
  onTheme: (t: ThemePref) => void;
  onOpen: () => void;
  onLibrary: () => void;
  onSettings: () => void;
  onClose: () => void;
  canCloseDocument: boolean;
  onCloseDocument: () => void;
  onDismiss: () => void;
}

export function MainMenu(p: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef(p.onDismiss);
  dismiss.current = p.onDismiss;

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (ref.current?.contains(target) || target.closest('[aria-haspopup="menu"]')) return;
      dismiss.current();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && dismiss.current();
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const act = (fn: () => void) => () => {
    p.onDismiss();
    fn();
  };

  return (
    <div className="menu" role="menu" ref={ref}>
      <div className="theme-switch" role="group" aria-label="Style">
        {(["system", "light", "dark"] as const).map((t) => (
          <button
            key={t}
            className={t}
            aria-pressed={p.theme === t}
            aria-label={t === "system" ? "Follow system style" : t === "light" ? "Light style" : "Dark style"}
            title={t === "system" ? "Follow system" : t === "light" ? "Light" : "Dark"}
            onClick={() => p.onTheme(t)}
          >
            {t === "system" ? "" : "Aa"}
          </button>
        ))}
      </div>
      <div className="menu-sep" />
      <button className="menu-item" role="menuitem" onClick={act(p.onOpen)}>
        Open…<kbd>Ctrl+O</kbd>
      </button>
      <button className="menu-item" role="menuitem" onClick={act(p.onLibrary)}>
        Library<kbd>Ctrl+T</kbd>
      </button>
      {p.canCloseDocument && (
        <button className="menu-item" role="menuitem" onClick={act(p.onCloseDocument)}>
          Close paper<kbd>Ctrl+W</kbd>
        </button>
      )}
      <div className="menu-sep" />
      <button className="menu-item" role="menuitem" onClick={act(p.onSettings)}>
        Settings…<kbd>Ctrl+,</kbd>
      </button>
      <button className="menu-item" role="menuitem" onClick={act(p.onClose)}>
        Quit<kbd>Ctrl+Q</kbd>
      </button>
    </div>
  );
}
