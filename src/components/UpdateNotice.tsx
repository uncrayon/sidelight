import { useState } from "react";
import { X } from "lucide-react";
import { installUpdate, type Update } from "../lib/updates";

/** Bottom notice when a new version is ready: restart to install it, or dismiss until next launch. */
export function UpdateNotice({ update, onDismiss }: { update: Update; onDismiss: () => void }) {
  const [progress, setProgress] = useState<number | null | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const installing = progress !== undefined && !failed;

  const install = async () => {
    setFailed(null);
    setProgress(null);
    try {
      await installUpdate(update, setProgress);
    } catch (e) {
      setFailed(String((e as Error)?.message ?? e));
    }
  };

  return (
    <div className="toast update-notice sr-osd" role="status">
      {failed ? (
        <span>Couldn't update: {failed}</span>
      ) : installing ? (
        <span className="sr-num">
          Updating to {update.version}
          {progress != null ? `… ${Math.round(progress * 100)}%` : "…"}
        </span>
      ) : (
        <span>Sidelight {update.version} is available.</span>
      )}
      {!installing && (
        <>
          <button className="sr-btn sr-btn-suggested sr-btn-small" onClick={install}>
            {failed ? "Try again" : "Restart to update"}
          </button>
          <button className="sr-btn sr-btn-flat sr-btn-small update-dismiss" onClick={onDismiss} aria-label="Not now" title="Not now">
            <X />
          </button>
        </>
      )}
    </div>
  );
}
