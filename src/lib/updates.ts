// New versions come from the GitHub release named in tauri.conf.json (plugins > updater).
// The updater checks each download against the public key there before installing it.
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { inTauri } from "./platform";

export type { Update };

/** Updates come only to a built app, never in development or a browser. */
export const canUpdate = () => inTauri() && !import.meta.env.DEV;

export const appVersion = () => (inTauri() ? getVersion() : Promise.resolve(import.meta.env.DEV ? "dev" : ""));

/** A newer release, or null when this is the latest. */
export async function findUpdate(): Promise<Update | null> {
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("mockupdate"))
    return import("../dev/mockUpdate").then((m) => m.mockUpdate());
  return canUpdate() ? check() : null;
}

/** Downloads and installs the update, then restarts. Progress is 0–1, or null while unknown. */
export async function installUpdate(update: Update, onProgress: (done: number | null) => void) {
  let total = 0;
  let received = 0;
  await update.downloadAndInstall((e) => {
    if (e.event === "Started") total = e.data.contentLength ?? 0;
    else if (e.event === "Progress") {
      received += e.data.chunkLength;
      onProgress(total ? received / total : null);
    }
  });
  await relaunch();
}
