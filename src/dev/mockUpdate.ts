// Development only: a pretend update for ?mockupdate in a browser, so the notice can be seen.
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";

export function mockUpdate(): Update {
  return {
    version: "0.2.0",
    async downloadAndInstall(onEvent?: (e: DownloadEvent) => void) {
      const total = 8_000_000;
      onEvent?.({ event: "Started", data: { contentLength: total } });
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 200));
        onEvent?.({ event: "Progress", data: { chunkLength: total / 10 } });
      }
      throw new Error("this is a pretend update");
    },
  } as unknown as Update;
}
