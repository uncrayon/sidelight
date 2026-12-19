// Development only: checks saving and opening links through the real backend, logs what
// happens, cleans up after itself and closes the window.
//   VITE_LIBRARY_PROBE=1 npm run tauri dev
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readDocumentPath } from "../lib/files";
import { fetchPaper } from "../lib/library";
import { openDocument, closeDocument } from "../lib/document";

const log = (...a: unknown[]) => console.warn("[library]", ...a);

export async function runLibraryProbe() {
  const downloaded: string[] = [];
  try {
    const value = { version: 1, note: "probe", math: "\\dot x", when: Date.now() };
    await invoke("doc_write", { name: "probe-test", value });
    const back = await invoke<typeof value | null>("doc_read", { name: "probe-test" });
    log("doc round trip", JSON.stringify(back) === JSON.stringify(value) ? "ok" : `MISMATCH ${JSON.stringify(back)}`);
    await invoke("doc_delete", { name: "probe-test" });
    log("doc after delete", JSON.stringify(await invoke("doc_read", { name: "probe-test" })));
    await invoke("doc_write", { name: "../escape", value: 1 }).then(
      () => log("bad name ACCEPTED"),
      (e) => log("bad name refused:", String(e)),
    );

    for (const input of ["https://arxiv.org/abs/1706.03762v7", "10.48550/arXiv.1706.03762", "10.1000/sidelight-does-not-exist-404"]) {
      const t0 = performance.now();
      const got = await fetchPaper(input);
      const ms = Math.round(performance.now() - t0);
      if (got.status === "notFound") {
        log(input, `→ not found in ${ms} ms:`, got.message, got.page ? `(page ${got.page})` : "");
        continue;
      }
      downloaded.push(got.path);
      const file = await readDocumentPath(got.path);
      const paper = await openDocument(file.data, file.name, "probe");
      log(input, `→ ${got.kind} ${got.reference} in ${ms} ms: "${got.title}", ${paper.sizes.length} pages, file ${file.name}`);
      closeDocument(paper);
    }
  } catch (e) {
    log("FAILED", String((e as Error)?.message ?? e));
  } finally {
    for (const path of new Set(downloaded)) {
      await invoke("paper_file_delete", { path }).then(
        () => log("removed", path.split(/[\\/]/).pop()),
        (e) => log("couldn't remove", path, String(e)),
      );
    }
    log("done");
    setTimeout(() => getCurrentWindow().destroy(), 300);
  }
}
