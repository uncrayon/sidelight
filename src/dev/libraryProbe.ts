// Development only: checks saving and opening links through the real backend, logs what
// happens, cleans up after itself and closes the window.
//   VITE_LIBRARY_PROBE=1 npm run tauri dev
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readDocumentPath } from "../lib/files";
import { getCited } from "../lib/cited";
import { fetchPaper, findPaper, forgetPaper, library, linkOf, matchPaper, type PaperEntry } from "../lib/library";
import { openDocument, closeDocument } from "../lib/document";
import { searchLibrary } from "../lib/shelf";

const log = (...a: unknown[]) => console.warn("[library]", ...a);

export async function runLibraryProbe() {
  const downloaded: string[] = [];
  const cleanup: PaperEntry[] = [];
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

    for (const input of ["https://arxiv.org/abs/1706.03762v7", "https://www.alphaxiv.org/overview/1706.03762", "10.48550/arXiv.1706.03762", "10.1000/sidelight-does-not-exist-404"]) {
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

    // A cited paper joins the library, its text is found by a search, and asking again doesn't download it.
    await library.loaded;
    const cited = { label: "Kingma 2014", title: "Adam: A Method for Stochastic Optimization", link: "" };
    for (const round of ["first", "again"]) {
      const t0 = performance.now();
      const got = await getCited(cited);
      const ms = Math.round(performance.now() - t0);
      log(`cited, ${round}: ${got.status} in ${ms} ms`, got.status === "ready" ? `"${got.entry.title}", ${got.entry.pages} pages, ${got.entry.source.path}` : JSON.stringify(got));
      if (got.status !== "ready") break;
      if (!cleanup.some((e) => e.id === got.entry.id)) cleanup.push(got.entry);
      if (got.entry.source.path) downloaded.push(got.entry.source.path);
    }
    // A link to a paper in the library, alphaXiv's too, opens that copy.
    const same = await linkOf("https://www.alphaxiv.org/abs/1412.6980");
    log("a link to it", JSON.stringify(same), "→", (same && matchPaper(same)?.title) ?? "not found");
    for (const q of ["bias correction", "moment estimat", "zorblax"]) {
      const t0 = performance.now();
      const hits = await searchLibrary(q);
      log(`search "${q}" in ${Math.round(performance.now() - t0)} ms:`, hits.map((h) => `${findPaper(h.paper)?.title} p. ${h.page + 1}: ${h.excerpt.slice(0, 90)}`).join(" || ") || "nothing");
    }
    log("texts", JSON.stringify(await invoke("text_list")));
  } catch (e) {
    log("FAILED", String((e as Error)?.message ?? e));
  } finally {
    for (const entry of cleanup) await forgetPaper(entry);
    log("texts after forgetting", JSON.stringify(await invoke("text_list")));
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
