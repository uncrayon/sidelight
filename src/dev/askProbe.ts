// Development only: asks the paper a question through the real backend and logs what comes
// back, then closes the window. Vite forwards console.warn from the webview to the terminal.
//   VITE_ASK=/dev-files/x.pdf VITE_ASK_PROVIDER=codex npm run tauri dev
// A PDF or EPUB; VITE_ASK_PAGE sets the page being read, from 1. VITE_ASK_AREA="x,y,w,h" (page
// fractions) asks about that area's picture; a scanned page goes as a picture anyway.
// VITE_ASK_Q2 asks a follow-up in the same chat. VITE_ASK_LIBRARY=/dev-files/y.pdf puts that paper
// in the library first, for the answers to look in, and VITE_ASK_GUIDE=1 has a study guide written.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ai, type ChatEvent } from "../lib/ai";
import { openDocument } from "../lib/document";
import { documentContext, paperContext } from "../lib/paperText";
import { chatTurns, looksScanned, nativeTextsOf, picturesOf, textsOf } from "../lib/document";
import type { Quote } from "../lib/paperData";
import { writeGuide } from "../lib/guide";
import { fingerprint } from "../lib/hash";
import { findPaper, forgetPaper, library, savePaper } from "../lib/library";
import { libraryFor, storeText } from "../lib/shelf";

const log = (...a: unknown[]) => console.warn("[ask]", ...a);

export async function runAskProbe(url: string, providerId: string | undefined, question: string) {
  const other = import.meta.env.VITE_ASK_LIBRARY as string | undefined;
  let added = "";
  try {
    if (other) {
      await library.loaded;
      const file = new Uint8Array(await (await fetch(other)).arrayBuffer());
      const name = other.split("/").pop()!;
      const id = fingerprint(file);
      if (!findPaper(id)) added = id;
      const doc = await openDocument(file, name, id);
      savePaper({ id, title: doc.title || name, fileName: name, pages: doc.sizes.length, source: { kind: "file", path: "" }, openedAt: Date.now() });
      log("library", id.slice(0, 8), `"${doc.title}"`, "text saved:", await storeText(doc));
    }
    const t0 = performance.now();
    const overview = await ai.overview();
    log(
      "overview",
      `${Math.round(performance.now() - t0)} ms`,
      overview.providers.map((p) => `${p.id}=${p.state}${p.version ? `(${p.version})` : ""}`).join(" "),
    );
    const data = new Uint8Array(await (await fetch(url)).arrayBuffer());
    const opened = performance.now();
    const paper = await openDocument(data, url.split("/").pop() || "paper.pdf", "probe");
    log("opened", paper.kind, `${paper.sizes.length} pages in ${Math.round(performance.now() - opened)} ms`);
    const focus = Math.max(0, Number(import.meta.env.VITE_ASK_PAGE ?? 1) - 1);
    const ids = providerId ? providerId.split(",") : overview.providers.filter((p) => p.state === "ready").map((p) => p.id);
    for (const id of ids) {
      const p = overview.providers.find((x) => x.id === id);
      if (!p) {
        log(id, "unknown provider");
        continue;
      }
      const { context } = await documentContext(paper, p, focus);
      log(id, `paper ${context.text.length} chars, ${context.pages} pages, partial=${context.partial}, kind=${context.kind}, book=${context.book}`);
      const box = (import.meta.env.VITE_ASK_AREA as string | undefined)?.split(",").map(Number);
      const quote: Quote | null = box ? { text: "", page: focus, area: { p: focus, x: box[0], y: box[1], w: box[2], h: box[3] } } : null;
      const msgs: { role: "user" | "assistant"; content: string; quote?: Quote | null; pages?: number[] }[] = [];
      const questions = [question, import.meta.env.VITE_ASK_Q2 as string | undefined].filter((x): x is string => !!x);
      for (const [n, asked] of questions.entries()) {
        const q = n === 0 ? quote : null;
        const pages = !q && looksScanned(await nativeTextsOf(paper), focus) ? [focus] : [];
        const images = await picturesOf(paper, { quote: q, pages });
        const turns = await chatTurns(paper, msgs, images.length);
        turns.push({ role: "user", content: asked, images });
        msgs.push({ role: "user", content: asked, quote: q, pages });
        log(id, `question ${n + 1}: ${images.length} picture(s) ${images.map((u) => `${Math.round(u.length / 1024)} KB`).join(", ")}`);
        const start = performance.now();
        let first = 0;
        let text = "";
        const counts: Record<string, number> = {};
        const events: ChatEvent[] = [];
        await ai.ask({ id: `probe-${id}-${n}`, provider: id, web: false, library: other ? libraryFor("all", "probe") : null, paper: context, messages: turns, chat: `probe-chat-${id}` }, (e) => {
          counts[e.type] = (counts[e.type] ?? 0) + 1;
          if (!first && (e.type === "delta" || e.type === "replace")) first = performance.now() - start;
          if (e.type === "delta") text += e.text;
          else if (e.type === "replace") text = e.text;
          else events.push(e);
        });
        log(id, `first text ${Math.round(first)} ms, total ${Math.round(performance.now() - start)} ms, events ${JSON.stringify(counts)}`);
        for (const e of events) log(id, JSON.stringify(e));
        log(id, "answer:\n" + text);
        msgs.push({ role: "assistant", content: text });
      }
      await ai.endChat(`probe-chat-${id}`).catch(() => {});
      if (import.meta.env.VITE_ASK_GUIDE) {
        const start = performance.now();
        const guide = await writeGuide({ id: `probe-guide-${id}`, provider: p, paper, onProgress: () => {} });
        log(id, `study guide by ${guide.model} in ${Math.round(performance.now() - start)} ms:\n${guide.text}`);
      }
    }
    // Cancel: start a long answer and stop it after 3 s.
    const id = ids[0];
    if (id && import.meta.env.VITE_ASK_CANCEL) {
      const start = performance.now();
      const done = ai.ask(
        { id: "probe-cancel", provider: id, web: false, paper: paperContext("x", await textsOf(paper), 100000, 0), messages: [{ role: "user", content: "Explain every section in great detail." }] },
        (e) => e.type !== "delta" && e.type !== "replace" && log("cancel", JSON.stringify(e)),
      );
      setTimeout(() => ai.cancel("probe-cancel"), 3000);
      await done;
      log("cancel", `ask resolved after ${Math.round(performance.now() - start)} ms`);
    }
  } catch (e) {
    log("failed", e);
  }
  const entry = added && findPaper(added);
  if (entry) await forgetPaper(entry);
  await new Promise((r) => setTimeout(r, 500));
  await getCurrentWindow().close();
}
