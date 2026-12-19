import { FileText, LoaderCircle } from "lucide-react";

interface Props {
  dragging: boolean;
  loading: boolean;
  error: string | null;
  onOpen: () => void;
}

export function EmptyState({ dragging, loading, error, onOpen }: Props) {
  return (
    <main className="empty" data-dragging={dragging}>
      <div className="empty-icon">{loading ? <LoaderCircle /> : <FileText />}</div>
      <h1>{loading ? "Opening…" : dragging ? "Drop to open" : "Open a paper"}</h1>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : (
        <p>Drop a PDF or EPUB here, or choose one from your computer.</p>
      )}
      <button className="sr-btn sr-btn-pill sr-btn-suggested" onClick={onOpen} disabled={loading}>
        Open a file…
      </button>
    </main>
  );
}
