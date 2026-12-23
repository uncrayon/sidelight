import { isTauri } from "@tauri-apps/api/core";

export type Platform = "linux" | "macos" | "windows" | "web";

/** Which window chrome to draw. Outside Tauri (a plain browser) there are no window controls. */
export function detectPlatform(): Platform {
  if (!isTauri()) return "web";
  const ua = navigator.userAgent;
  if (/Mac OS X|Macintosh/.test(ua)) return "macos";
  if (/Windows/.test(ua)) return "windows";
  return "linux";
}

export const inTauri = isTauri;

/** For showing shortcuts the way this system writes them. */
export const isMac = typeof navigator !== "undefined" && /Mac OS X|Macintosh/.test(navigator.userAgent);
