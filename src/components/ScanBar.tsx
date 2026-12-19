import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderCircle, ScanText, X } from "lucide-react";
import { nounOf, type LoadedPaper } from "../lib/document";
import { cancelOcrDownload, downloadOcr, MB, refreshOcr, useOcrModel, useRecognition, type Recognition } from "../lib/ocr";

/** How long "Text recognized" stays up after the last page is read. */
const DONE_FOR = 6000;

/**
 * The strip over a scanned PDF: an offer to recognize its text, the recognizer's download, then
 * how far reading the pages has got.
 */
export function ScanBar({ paper, recognition }: { paper: LoadedPaper; recognition: Recognition | null }) {
  const progress = useRecognition(recognition);
  const { status, error } = useOcrModel();
  const [dismissed, setDismissed] = useState(false);
  const [justDone, setJustDone] = useState(false);
  const wasReading = useRef(false);

  useEffect(() => {
    void refreshOcr();
  }, []);

  // "Text recognized" shows for a moment after the last page, then the strip goes.
  useEffect(() => {
    if (progress.state === "reading") wasReading.current = true;
    else if (wasReading.current && progress.state === "idle" && progress.done === progress.scanned) {
      wasReading.current = false;
      setJustDone(true);
      const t = setTimeout(() => setJustDone(false), DONE_FOR);
      return () => clearTimeout(t);
    }
  }, [progress.state, progress.done, progress.scanned]);

  if (!recognition || !status || progress.scanned === 0 || dismissed) return null;
  const noun = nounOf(paper);
  const whole = progress.scanned === paper.sizes.length;
  const scans = whole
    ? `This ${noun} is scanned.`
    : progress.scanned === 1
      ? `One page of this ${noun} is a scan.`
      : `${progress.scanned} pages of this ${noun} are scans.`;
  const close = (
    <button className="sr-btn sr-btn-flat sr-btn-icon" aria-label="Hide" title="Hide" onClick={() => setDismissed(true)}>
      <X />
    </button>
  );

  if (!status.installed) {
    if (status.downloading !== null) {
      return (
        <Strip
          title="Downloading the text recognizer…"
          subtitle={`${MB(status.downloading)} of ${MB(status.size)} MB`}
          fraction={status.downloading / status.size}
          actions={
            <button className="sr-btn" onClick={() => void cancelOcrDownload()}>
              Cancel
            </button>
          }
        />
      );
    }
    return (
      <Strip
        title={scans}
        subtitle={
          error ? (
            <span className="sr-scanbar-error">{error}</span>
          ) : (
            `Recognize its text to search, select and ask about it. The recognizer is a ${MB(status.size)} MB download, once, and runs on this computer.`
          )
        }
        actions={
          <>
            <button className="sr-btn sr-btn-suggested" onClick={() => void downloadOcr()}>
              {error || status.partial > 0 ? "Try again" : "Recognize text"}
            </button>
            {close}
          </>
        }
      />
    );
  }

  const pages = progress.scanned === 1 ? "page" : "pages";
  switch (progress.state) {
    case "reading":
      return (
        <Strip
          busy
          title="Recognizing text…"
          subtitle={`${progress.done} of ${progress.scanned} ${pages} done. Search and selection work on each page as it's done.`}
          fraction={progress.done / progress.scanned}
          actions={
            <button className="sr-btn" onClick={() => recognition.pause(true)}>
              Stop
            </button>
          }
        />
      );
    case "paused":
      return (
        <Strip
          title={`Text recognized on ${progress.done} of ${progress.scanned} ${pages}.`}
          subtitle="Stopped. Carry on to recognize the rest."
          fraction={progress.done / progress.scanned}
          actions={
            <>
              <button className="sr-btn" onClick={() => void recognition.start(true)}>
                Carry on
              </button>
              {close}
            </>
          }
        />
      );
    case "failed":
      return (
        <Strip
          title="Text recognition stopped."
          subtitle={<span className="sr-scanbar-error">{progress.error}</span>}
          actions={
            <>
              <button className="sr-btn" onClick={() => void recognition.start(true)}>
                Try again
              </button>
              {close}
            </>
          }
        />
      );
    default:
      if (!justDone) return null;
      return (
        <Strip
          title={progress.scanned === 1 ? "Text recognized." : `Text recognized on all ${progress.scanned} pages.`}
          subtitle="It was read by a model and may have errors, mostly in equations and tables."
          actions={close}
        />
      );
  }
}

function Strip(p: { title: ReactNode; subtitle: ReactNode; actions: ReactNode; fraction?: number; busy?: boolean }) {
  return (
    <div className="sr-scanbar" role="status">
      {p.busy ? <LoaderCircle className="sr-icon sr-scanbar-icon spin" /> : <ScanText className="sr-icon sr-scanbar-icon" />}
      <span className="sr-scanbar-text">
        <span className="sr-scanbar-title">{p.title}</span>
        <span className="sr-caption sr-dim">{p.subtitle}</span>
        {p.fraction !== undefined && (
          <span className="sr-progress" aria-hidden>
            <span style={{ width: `${Math.round(Math.min(1, p.fraction) * 100)}%` }} />
          </span>
        )}
      </span>
      <span className="sr-scanbar-actions">{p.actions}</span>
    </div>
  );
}
