// Development only: dictates for a few seconds through the real backend and logs what was heard,
// then closes the window. Vite forwards console.warn from the webview to the terminal.
//   VITE_DICTATE=6 npm run tauri dev
// Speak during those seconds, or point ALSA's default capture device at a recording.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { dictation } from "../lib/dictation";

const log = (...a: unknown[]) => console.warn("[dictate]", ...a);

export async function runDictateProbe(seconds: number) {
  try {
    log("status", JSON.stringify(await dictation.status()));
    let levels = 0;
    let loudest = 0;
    const started = performance.now();
    await dictation.start((h) => {
      if (h.kind === "level") {
        levels++;
        loudest = Math.max(loudest, h.value);
      } else log("ended", h.error);
    });
    log("listening", `${Math.round(performance.now() - started)} ms`);
    await new Promise((r) => setTimeout(r, seconds * 1000));
    const stopped = performance.now();
    const text = await dictation.stop();
    log("levels", levels, "loudest", loudest.toFixed(2));
    log("text", `${Math.round(performance.now() - stopped)} ms`, JSON.stringify(text));
  } catch (e) {
    log("error", String(e));
  }
  log("done");
  await getCurrentWindow().close();
}
