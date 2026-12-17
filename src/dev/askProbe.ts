// Development only: asks the paper a question through the real backend and logs what comes
// back, then closes the window. Vite forwards console.warn from the webview to the terminal.
//   VITE_ASK=/dev-files/x.pdf VITE_ASK_PROVIDER=codex npm run tauri dev
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ai, type ChatEvent } from "../lib/ai";
import { loadPaper } from "../lib/pdf";
import { pageTexts, paperContext } from "../lib/paperText";

const log = (...a: unknown[]) => console.warn("[ask]", ...a);

export async function runAskProbe(url: string, providerId: string | undefined, question: string) {
  try {
    const t0 = performance.now();
    const overview = await ai.overview();
    log(
      "overview",
      `${Math.round(performance.now() - t0)} ms`,
      overview.providers.map((p) => `${p.id}=${p.state}${p.version ? `(${p.version})` : ""}`).join(" "),
    );
    const data = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const paper = await loadPaper(data, url.split("/").pop() || "paper.pdf");
    const texts = await pageTexts(paper.doc);
    const ids = providerId ? providerId.split(",") : overview.providers.filter((p) => p.state === "ready").map((p) => p.id);
    for (const id of ids) {
      const p = overview.providers.find((x) => x.id === id);
      if (!p) {
        log(id, "unknown provider");
        continue;
      }
      const context = paperContext(paper.title ?? paper.fileName, texts, p.maxPaperChars, 0);
      log(id, `paper ${context.text.length} chars, ${context.pages} pages, partial=${context.partial}`);
      const start = performance.now();
      let first = 0;
      let text = "";
      const counts: Record<string, number> = {};
      const events: ChatEvent[] = [];
      await ai.ask({ id: `probe-${id}`, provider: id, web: true, paper: context, messages: [{ role: "user", content: question }] }, (e) => {
        counts[e.type] = (counts[e.type] ?? 0) + 1;
        if (!first && (e.type === "delta" || e.type === "replace")) first = performance.now() - start;
        if (e.type === "delta") text += e.text;
        else if (e.type === "replace") text = e.text;
        else events.push(e);
      });
      log(id, `first text ${Math.round(first)} ms, total ${Math.round(performance.now() - start)} ms, events ${JSON.stringify(counts)}`);
      for (const e of events) log(id, JSON.stringify(e));
      log(id, "answer:\n" + text);
    }
    // Cancel: start a long answer and stop it after 3 s.
    const id = ids[0];
    if (id && import.meta.env.VITE_ASK_CANCEL) {
      const start = performance.now();
      const done = ai.ask(
        { id: "probe-cancel", provider: id, web: false, paper: paperContext("x", texts, 100000, 0), messages: [{ role: "user", content: "Explain every section in great detail." }] },
        (e) => e.type !== "delta" && e.type !== "replace" && log("cancel", JSON.stringify(e)),
      );
      setTimeout(() => ai.cancel("probe-cancel"), 3000);
      await done;
      log("cancel", `ask resolved after ${Math.round(performance.now() - start)} ms`);
    }
  } catch (e) {
    log("failed", e);
  }
  await new Promise((r) => setTimeout(r, 500));
  await getCurrentWindow().close();
}
