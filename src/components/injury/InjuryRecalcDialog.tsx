import { useEffect, useId } from "react";
import { COPY } from "./injuryCopy";

export interface RecalcBacklog {
  live: number;
  finished: number;
}

export interface InjuryRecalcDialogProps {
  added: string[];
  removed: string[];
  skippedCount: number;
  partial: boolean;
  backlog: RecalcBacklog | null;
  busy: boolean;
  error: string | null;
  /** 确认后的结果态：只展示服务端实际 diff，按钮只剩关闭。 */
  done: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function InjuryRecalcDialog({
  added,
  removed,
  skippedCount,
  partial,
  backlog,
  busy,
  error,
  done,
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
        <p className="injury-diff-summary">{COPY.recalc.diff(added.length, removed.length)}</p>
        <p className="injury-hint">{COPY.recalc.frozen}</p>
        <div className="injury-diff">
          {added.map((label, index) => (
            <div className="injury-diff-row injury-diff-add" key={`add-${index}-${label}`}>
              <span>{label}</span>
              <b>{COPY.recalc.added}</b>
            </div>
          ))}
          {removed.map((label, index) => (
            <div className="injury-diff-row injury-diff-remove" key={`remove-${index}-${label}`}>
              <span>{label}</span>
              <b>{COPY.recalc.removed}</b>
            </div>
          ))}
        </div>
        {backlog && (backlog.live > 0 || backlog.finished > 0) ? (
          <div className="injury-alert injury-alert-info">
            {backlog.live > 0 ? <p>{COPY.backlog.live(backlog.live)}</p> : null}
            {backlog.finished > 0 ? <p>{COPY.backlog.finished(backlog.finished)}</p> : null}
          </div>
        ) : null}
        {skippedCount > 0 ? (
          <div className="injury-alert">{COPY.recalc.skipped(skippedCount)}</div>
        ) : null}
        {partial ? (
          <div className="injury-alert injury-alert-info">{COPY.recalc.partial}</div>
        ) : null}
        {error ? (
          <p className="injury-field-error" aria-live="polite">
            {error}
          </p>
        ) : null}
        <div className="injury-modal-actions">
          {done ? (
            <button type="button" className="injury-btn injury-btn-primary" onClick={onCancel}>
              {COPY.drawer.close}
            </button>
          ) : (
            <>
              <button type="button" className="injury-btn injury-btn-ghost" onClick={onCancel} disabled={busy}>
                {COPY.drawer.cancel}
              </button>
              <button type="button" className="injury-btn injury-btn-primary" onClick={onConfirm} disabled={busy}>
                {COPY.recalc.confirm}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
