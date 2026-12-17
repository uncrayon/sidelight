import { Plus, X } from "lucide-react";

interface Props {
  tabs: { id: string; title: string }[];
  active: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onLibrary: () => void;
}

/** Open papers, as tabs under the header bar. Shown once there's more than one place to be. */
export function TabBar({ tabs, active, onSelect, onClose, onLibrary }: Props) {
  return (
    <div className="tabbar" role="tablist" aria-label="Open papers">
      {tabs.map((t) => (
        <div
          key={t.id}
          role="tab"
          className="tab"
          aria-selected={t.id === active}
          tabIndex={t.id === active ? 0 : -1}
          title={t.title}
          onClick={() => onSelect(t.id)}
          onAuxClick={(e) => e.button === 1 && onClose(t.id)}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onSelect(t.id)}
        >
          <span className="tab-title">{t.title}</span>
          <button
            className="tab-close"
            aria-label={`Close ${t.title}`}
            title="Close (Ctrl+W)"
            onClick={(e) => {
              e.stopPropagation();
              onClose(t.id);
            }}
          >
            <X />
          </button>
        </div>
      ))}
      <button
        className="sr-btn sr-btn-flat sr-btn-icon tab-library"
        aria-label="Library"
        title="Library (Ctrl+T)"
        aria-pressed={active === null}
        onClick={onLibrary}
      >
        <Plus />
      </button>
    </div>
  );
}
