import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Square, X } from "lucide-react";
import type { Platform } from "../lib/platform";

const win = () => getCurrentWindow();

/** Window buttons drawn by the app: GNOME style on Linux, caption buttons on Windows.
 *  macOS draws its own traffic lights; a plain browser has none. */
export function WindowControls({ platform }: { platform: Platform }) {
  if (platform === "linux") {
    return (
      <span className="sr-wc">
        <button className="sr-wc-btn" aria-label="Minimize" onClick={() => win().minimize()}>
          <Minus />
        </button>
        <button className="sr-wc-btn" aria-label="Maximize" onClick={() => win().toggleMaximize()}>
          <Square />
        </button>
        <button className="sr-wc-btn" aria-label="Close" onClick={() => win().close()}>
          <X />
        </button>
      </span>
    );
  }
  if (platform === "windows") {
    return (
      <span className="sr-wc-win">
        <button aria-label="Minimize" onClick={() => win().minimize()}>
          <Minus />
        </button>
        <button aria-label="Maximize" onClick={() => win().toggleMaximize()}>
          <Square />
        </button>
        <button className="close" aria-label="Close" onClick={() => win().close()}>
          <X />
        </button>
      </span>
    );
  }
  return null;
}
