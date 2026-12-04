import { useEffect, useId } from "react";
import { COPY } from "./injuryCopy";

export interface InjuryRecalcDialogProps {
  added: string[];
  removed: string[];
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function InjuryRecalcDialog({
  added,
  removed,
  busy,
  error,
  onCancel,
  onConfirm,
}: InjuryRecalcDialogProps) {
  const titleId = useId();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  return (
    <div
      className="injury-modal-wrap"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div
        className="injury-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h3 id={titleId}>{COPY.recalc.title}</h3>
        <p className="injury-modal-note">{COPY.recalc.note}</p>
        <div className="injury-diff">
          {added.map((label) => (
            <div className="injury-diff-row injury-diff-add" key={`add-${label}`}>
              <span>{label}</span>
              <b>{COPY.recalc.added}</b>
            </div>
          ))}
          {removed.map((label) => (
            <div className="injury-diff-row injury-diff-remove" key={`remove-${label}`}>
              <span>{label}</span>
              <b>{COPY.recalc.removed}</b>
            </div>
          ))}
        </div>
        {error ? (
          <p className="injury-field-error" aria-live="polite">
            {error}
          </p>
        ) : null}
        <div className="injury-modal-actions">
          <button type="button" className="injury-btn injury-btn-ghost" onClick={onCancel} disabled={busy}>
            {COPY.drawer.cancel}
          </button>
          <button type="button" className="injury-btn injury-btn-primary" onClick={onConfirm} disabled={busy}>
            {COPY.recalc.confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
