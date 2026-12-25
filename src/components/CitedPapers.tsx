import { useContext, useEffect, useState } from "react";
import { BookDown, BookOpen, ExternalLink, FilePlus2, LibraryBig, LoaderCircle } from "lucide-react";
import { errorText } from "../lib/ai";
import { addOwnCopy, getCited, inLibrary, type Cited, type Got } from "../lib/cited";
import { useDoc } from "../lib/docs";
import { library, type PaperEntry } from "../lib/library";
import { OpenPaper } from "../lib/openPaper";
import { openExternal } from "./Answer";

export type Abstract = Extract<Got, { status: "abstract" }>;

interface Props {
  cited: Cited[];
  /** Under the last answer, a paper is read to finish it; under an older one it can only be opened. */
  active: boolean;
  /** Goes on with the answer, with the paper now in the library or with its abstract alone. */
  onRead: (c: Cited, got: PaperEntry | Abstract) => void;
}

/** The papers an answer would be better with. Nothing is downloaded before a click. */
export function CitedPapers({ cited, active, onRead }: Props) {
  return (
    <div className="cited-papers">
      {cited.map((c) => (
        <CitedPaper key={c.title} c={c} active={active} onRead={(got) => onRead(c, got)} />
      ))}
    </div>
  );
}

function CitedPaper({ c, active, onRead }: { c: Cited; active: boolean; onRead: (got: PaperEntry | Abstract) => void }) {
  const open = useContext(OpenPaper);
  const { value: lib } = useDoc(library);
  const [have, setHave] = useState<PaperEntry | undefined>();
  const [getting, setGetting] = useState(false);
  const [missing, setMissing] = useState<{ message: string; page: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    inLibrary(c).then((e) => live && setHave(e));
    return () => {
      live = false;
    };
  }, [c, lib]);

  if (!active) {
    return have ? (
      <button className="sr-btn sr-btn-small cited-open" onClick={() => open(have.id)} title={have.title}>
        <BookOpen />
        Open {c.label}
      </button>
    ) : null;
  }

  const read = async () => {
    setGetting(true);
    setMissing(null);
    try {
      const got = await getCited(c);
      if (got.status === "ready") onRead(got.entry);
      else if (got.status === "abstract") onRead(got);
      else setMissing(got);
    } catch (e) {
      setMissing({ message: errorText(e), page: null });
    } finally {
      setGetting(false);
    }
  };

  return (
    <div className="cited-paper">
      <span className="cited-title">{c.title}</span>
      {missing ? (
        <>
          <span className="sr-caption sr-dim">{missing.message}</span>
          <OtherWays c={c} page={missing.page} onRead={onRead} />
        </>
      ) : (
        <span className="cited-row">
          <button className="sr-btn sr-btn-small" disabled={getting} onClick={read}>
            {getting ? <LoaderCircle className="spin" /> : have ? <LibraryBig /> : <BookDown />}
            {getting ? (have ? "Opening…" : "Looking for a free copy…") : `Read ${c.label}`}
          </button>
          {!getting && <span className="sr-caption sr-dim">{have ? "In your library" : "Downloads a free copy, if there is one"}</span>}
        </span>
      )}
    </div>
  );
}

/** For a paper with no free copy: its publisher's page, or the reader's own PDF. */
export function OtherWays({ c, page, onRead }: { c: Cited; page: string | null; onRead: (got: PaperEntry) => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <span className="cited-row">
        {page && (
          <button className="sr-btn sr-btn-small" onClick={() => openExternal(page)}>
            <ExternalLink />
            Publisher's page
          </button>
        )}
        <button
          className="sr-btn sr-btn-small"
          title="Use a copy you have: it joins your library"
          onClick={() =>
            addOwnCopy(c).then(
              (entry) => entry && onRead(entry),
              (e) => setError(errorText(e)),
            )
          }
        >
          <FilePlus2 />
          Add your PDF…
        </button>
      </span>
      {error && <span className="sr-caption">{error}</span>}
    </>
  );
}
