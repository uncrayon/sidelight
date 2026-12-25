import { ai, modelName, type Provider } from "./ai";
import { nounOf, type LoadedPaper } from "./document";
import { documentContext, hasText } from "./paperText";
import type { Guide } from "./paperData";

/** Asks a model for a paper's study guide, telling how it goes. Rejects with a message to show if it fails. */
export async function writeGuide(o: { id: string; provider: Provider; paper: LoadedPaper; onProgress: (p: { text?: string; status?: string }) => void }): Promise<Guide> {
  const noun = nounOf(o.paper);
  const { context, texts } = await documentContext(o.paper, o.provider, 0);
  if (!hasText(texts)) throw new Error(`This ${noun === "book" ? "book" : "PDF"} has no text to read: it may be a scan. Recognize its text first.`);
  const got = { text: "", error: null as string | null, ended: false };
  await ai.ask(
    { id: o.id, provider: o.provider.id, web: false, paper: context, messages: [{ role: "user", content: `Write the study guide for this ${noun}.` }], mode: "guide" },
    (e) => {
      if (e.type === "delta") got.text += e.text;
      else if (e.type === "replace") got.text = e.text;
      else if (e.type === "error") got.error = e.message;
      else if (e.type === "done") got.ended = true;
      if (e.type === "status") o.onProgress({ status: e.text });
      else if (e.type === "delta" || e.type === "replace") o.onProgress({ text: got.text });
    },
  );
  if (got.error) throw new Error(got.error);
  if (!got.ended) throw new Error("Stopped.");
  if (!got.text.trim()) throw new Error("The reply was empty. Try again, or with another model.");
  return { text: got.text.trim(), model: modelName(o.provider), createdAt: Date.now() };
}
