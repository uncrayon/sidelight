import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inTauri } from "../lib/platform";

export type ThemePref = "system" | "light" | "dark";

const KEY = "smart-reader.theme";

/** Follows the system's light or dark style unless the person picks one in the main menu. */
export function useTheme() {
  const [pref, setPref] = useState<ThemePref>(() => {
    const saved = localStorage.getItem(KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);

  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    if (!inTauri()) return () => mq.removeEventListener("change", onChange);

    // The webview does not always report the desktop's style, so ask the window too.
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    win.theme().then((t) => t && setSystemDark(t === "dark")).catch(() => {});
    win
      .onThemeChanged(({ payload }) => setSystemDark(payload === "dark"))
      .then((u) => (unlisten = u))
      .catch(() => {});
    return () => {
      mq.removeEventListener("change", onChange);
      unlisten?.();
    };
  }, []);

  const theme = pref === "system" ? (systemDark ? "dark" : "light") : pref;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(KEY, pref);
  }, [pref]);

  return { pref, setPref, theme };
}
