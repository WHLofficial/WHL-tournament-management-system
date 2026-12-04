import { useEffect, useId, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { InjuryBodyPart, InjuryCatalogItem } from "../../../shared/injuries";
import type {
  InjuryConfigResp,
  InjuryMissCandidateDTO,
  InjuryStatusDTO,
} from "../../../shared/types";
import { BODY_PART_LABELS, COPY } from "./injuryCopy";
import { matchRowTitle, missTitle, modeOf, type DrawerSession } from "./injuryModel";
import { useInjuryRegistration } from "./useInjuryRegistration";

export interface InjuryDrawerProps {
  session: DrawerSession;
  config: InjuryConfigResp | null;
  onSaved: (created: boolean) => void;
  onRevoked: () => void;
  onClose: () => void;
  onRecalcRequest: (injury: InjuryStatusDTO) => void;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function InjuryDrawer({
  session,
  config,
  onSaved,
  onRevoked,
  onClose,
  onRecalcRequest,
}: InjuryDrawerProps) {
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);

  const reg = useInjuryRegistration({ session, config, onSaved, onRevoked, onClose });
  const injury = session.injury;
  const readOnly = session.readOnly;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    titleRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow;
      previous?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (reg.saveError) errorRef.current?.focus();
  }, [reg.saveError]);

  const poolGroups = useMemo(() => {
    const map = new Map<InjuryBodyPart, InjuryCatalogItem[]>();
    for (const item of reg.pool) {
      const list = map.get(item.bodyPart);
      if (list) list.push(item);
      else map.set(item.bodyPart, [item]);
    }
    return [...map.entries()];
  }, [reg.pool]);

  const matchGroups = useMemo(() => {
    const map = new Map<number, { id: number; name: string; rows: InjuryMissCandidateDTO[] }>();
    for (const row of reg.candidates) {
      const group = map.get(row.tournamentId);
      if (group) group.rows.push(row);
      else map.set(row.tournamentId, { id: row.tournamentId, name: row.tournamentName, rows: [row] });
    }
    return [...map.values()];
  }, [reg.candidates]);

  const legacyName =
    reg.injuryName && !reg.pool.some((item) => item.name === reg.injuryName)
      ? reg.injuryName
      : null;

  function onKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      reg.requestClose();
      return;
    }
    if (event.key !== "Tab") return;
    const nodes = drawerRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE);
    if (!nodes || nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const footerSummary =
    reg.outDaysNum != null
      ? COPY.drawer.footer(reg.mode, reg.outDaysNum, reg.selected.size)
      : COPY.drawer.footerNoDays(reg.mode, reg.selected.size);

  const selectedUpcoming = useMemo(
    () =>
      reg.candidates.filter(
        (candidate) => reg.selected.has(candidate.matchId) && candidate.status !== "finished",
      ).length,
    [reg.candidates, reg.selected],
  );

  const showNoCandidates =
    !readOnly && !reg.candidatesLoading && !reg.candidatesError && reg.candidates.length === 0;
  const showNoMatchesInWindow =
    reg.mode === "auto" &&
    reg.autoEligible &&
    reg.calendar != null &&
    reg.outDaysNum != null &&
    reg.selected.size === 0;

  return (
    <div className="injury-drawer-wrap">
      <div
        className="injury-overlay"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) reg.requestClose();
        }}
      />
      <aside
        className="injury-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={drawerRef}
        onKeyDown={onKeyDown}
      >
        <header className="injury-drawer-head">
          <div className="injury-drawer-heading">
            <h2 id={titleId} className="injury-drawer-title" tabIndex={-1} ref={titleRef}>
              {session.event.playerName} <span>· {session.event.teamName}</span>
            </h2>
            <div className="injury-event-line">
              <span>{session.event.eventLine}</span>
              {session.event.minute != null ? <span> · 第 {session.event.minute} 分钟</span> : null}
              <span className={`injury-badge injury-badge-${session.event.severity}`}>
                {COPY.severity[session.event.severity]}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="injury-icon-btn"
            aria-label={COPY.drawer.close}
            title={COPY.drawer.close}
            onClick={reg.requestClose}
          >
            ✕
          </button>
        </header>

        <div className="injury-drawer-body">
          <div className="injury-roll-card" aria-live="polite">
            <div className="injury-roll-days">
              {reg.outDaysNum != null ? (
                <>
                  {reg.outDaysNum}
                  <small>天</small>
                </>
              ) : (
                "—"
              )}
            </div>
            <div className="injury-roll-main">
              <div className="injury-roll-name">{reg.injuryName || "—"}</div>
              <div className="injury-roll-meta">{reg.returnLabel}</div>
            </div>
            {!readOnly ? (
              <button
                type="button"
                className="injury-icon-btn"
                aria-label={COPY.drawer.reRoll}
                title={COPY.drawer.reRoll}
                onClick={reg.roll}
                disabled={reg.rolling}
              >
                ↻
              </button>
            ) : null}
          </div>

          {!readOnly ? (
            <>
              <button
                type="button"
                className="injury-btn injury-draw-main"
                onClick={reg.roll}
                disabled={reg.rolling}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M4 7h16M4 17h16M8 4v6M16 14v6" />
                </svg>
                <span>{reg.rolling ? COPY.drawer.rolling : COPY.drawer.roll}</span>
              </button>
              <button type="button" className="injury-manual-link" onClick={() => reg.switchMode("manual")}>
                {COPY.drawer.manualEntry}
              </button>
            </>
          ) : null}

          {reg.rollError ? (
            <p className="injury-field-error" aria-live="polite">
              {reg.rollError}
            </p>
          ) : null}
          {reg.fallback ? <p className="injury-hint">{COPY.hints.fallback}</p> : null}

          <div className="injury-form-grid">
            <div className="injury-form-field">
              <label htmlFor="injury-days">{COPY.drawer.outDays}</label>
              <div className="injury-input-wrap">
                <input
                  id="injury-days"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={reg.maxOutDays ?? undefined}
                  value={reg.outDays}
                  disabled={readOnly}
                  onChange={(event) => reg.setOutDays(event.target.value)}
                />
                <span className="injury-unit">/ {reg.maxOutDays ?? "—"}</span>
              </div>
            </div>
            <div className="injury-form-field">
              <label htmlFor="injury-name">{COPY.drawer.injuryName}</label>
              <div className="injury-select-wrap">
                <select
                  id="injury-name"
                  value={reg.injuryName}
                  disabled={readOnly || reg.outDaysNum == null}
                  onChange={(event) => reg.chooseInjuryName(event.target.value)}
                >
                  <option value="">—</option>
                  {legacyName ? <option value={legacyName}>{legacyName}</option> : null}
                  {poolGroups.map(([part, items]) => (
                    <optgroup key={part} label={BODY_PART_LABELS[part]}>
                      {items.map((item) => (
                        <option key={item.name} value={item.name}>
                          {`${item.name} · ${item.minDays}–${item.maxDays} 天`}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
              {reg.outDaysNum != null ? (
                <span className="injury-hint">
                  {COPY.drawer.candidateMeta(reg.outDaysNum, reg.pool.length)}
                </span>
              ) : !readOnly ? (
                <span className="injury-hint">{COPY.drawer.daysFirst}</span>
              ) : null}
              {reg.poolError ? (
                <span className="injury-field-error" aria-live="polite">
                  {reg.poolError}
                </span>
              ) : null}
              {reg.nameError ? (
                <span className="injury-field-error" aria-live="polite">
                  {reg.nameError}
                </span>
              ) : null}
            </div>
            {readOnly ? (
              <div className="injury-form-field injury-form-field-full">
                <span className="injury-field-label">{COPY.drawer.note}</span>
                <p className="injury-readonly-value">{reg.note || "—"}</p>
              </div>
            ) : (
              <div className="injury-form-field injury-form-field-full">
                <label htmlFor="injury-note">{COPY.drawer.note}</label>
                <input
                  id="injury-note"
                  type="text"
                  maxLength={200}
                  value={reg.note}
                  disabled={readOnly}
                  onChange={(event) => reg.setNote(event.target.value)}
                />
              </div>
            )}
          </div>

          <div className="injury-mode-row">
            <div className="injury-mode-copy">
              <strong>{COPY.drawer.absentMatches}</strong>
              <span className="injury-mode-summary">
                已选 {reg.selected.size} 场 · {selectedUpcoming} 未开打
              </span>
            </div>
            <div className="injury-seg" role="group" aria-label={COPY.drawer.absentMatches}>
              <button
                type="button"
                className={reg.mode === "auto" ? "active" : ""}
                aria-pressed={reg.mode === "auto"}
                onClick={() => reg.switchMode("auto")}
                disabled={readOnly || reg.autoEligible === false}
              >
                {COPY.modeAuto}
              </button>
              <button
                type="button"
                className={reg.mode === "manual" ? "active" : ""}
                aria-pressed={reg.mode === "manual"}
                onClick={() => reg.switchMode("manual")}
                disabled={readOnly}
              >
                {COPY.modeManual}
              </button>
            </div>
          </div>

          {reg.mode === "auto" && reg.autoEligible ? (
            reg.outDaysNum != null ? (
              <div className="injury-alert injury-alert-info">
                {COPY.drawer.autoHint(reg.outDaysNum)}
              </div>
            ) : null
          ) : null}
          {reg.mode === "manual" ? (
            <div className="injury-alert">{COPY.drawer.manualHint}</div>
          ) : null}
          {!reg.autoEligible && reg.autoReason ? (
            <div className="injury-alert">
              {reg.autoReason === "season_mapping_missing"
                ? COPY.hints.seasonMappingMissing
                : COPY.hints.kickoffMissing}
            </div>
          ) : null}
          {showNoMatchesInWindow ? (
            <div className="injury-alert injury-alert-info">{COPY.hints.noMatchesInWindow}</div>
          ) : null}
          {reg.candidatesError ? (
            <p className="injury-field-error" aria-live="polite">
              {reg.candidatesError}
            </p>
          ) : null}
          {showNoCandidates ? <p className="injury-hint">{COPY.hints.noCandidates}</p> : null}

          {reg.candidatesLoading ? (
            <div className="injury-match-skeleton" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
          ) : null}

          {matchGroups.map((group) => (
            <section className="injury-match-group" key={group.id}>
              <div className="injury-match-group-head">
                <strong>{group.name}</strong>
                <span>{COPY.drawer.groupCount(group.rows.length)}</span>
              </div>
              {group.rows.map((row) => {
                const checked = reg.selected.has(row.matchId);
                const homeAway = row.homeTeamId === session.event.teamId ? COPY.home : COPY.away;
                return (
                  <label className="injury-match-row" key={row.matchId}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={readOnly}
                      onChange={() => reg.toggleMatch(row.matchId)}
                    />
                    <span className="injury-match-main">
                      <strong>{matchRowTitle(row, session.event.teamId)}</strong>
                      <span className="injury-sub">
                        {`${homeAway} · ${COPY.matchStatus[row.status]}`}
                      </span>
                    </span>
                    {checked ? (
                      <span
                        className={`injury-match-source ${
                          reg.mode === "manual" ? "manual" : ""
                        }`}
                      >
                        {reg.mode === "auto" ? COPY.modeAuto : COPY.modeManual}
                      </span>
                    ) : null}
                  </label>
                );
              })}
            </section>
          ))}

          {readOnly && reg.candidates.length === 0 && injury && injury.misses.length > 0 ? (
            <section className="injury-match-group">
              {injury.misses.map((miss) => (
                <div className="injury-match-row" key={miss.matchId}>
                  <input type="checkbox" checked readOnly disabled />
                  <span className="injury-match-main">
                    <strong>{missTitle(miss)}</strong>
                  </span>
                </div>
              ))}
            </section>
          ) : null}

          {injury && !readOnly && modeOf(injury) === "auto" ? (
            <button
              type="button"
              className="injury-btn injury-btn-ghost injury-recalc-trigger"
              onClick={() => onRecalcRequest(injury)}
            >
              {COPY.recalc.trigger}
            </button>
          ) : null}

          {reg.saveError ? (
            <p
              className="injury-field-error injury-save-error"
              role="alert"
              aria-live="polite"
              tabIndex={-1}
              ref={errorRef}
            >
              {reg.saveError}
            </p>
          ) : null}
        </div>

        <footer className="injury-drawer-foot">
          {!readOnly ? <span className="injury-foot-note">{footerSummary}</span> : <span />}
          <div className="injury-foot-actions">
            {readOnly ? (
              <button type="button" className="injury-btn injury-btn-primary" onClick={reg.requestClose}>
                {COPY.drawer.close}
              </button>
            ) : (
              <>
                {injury ? (
                  <button
                    type="button"
                    className="injury-btn injury-btn-ghost injury-btn-danger"
                    onClick={reg.revoke}
                    disabled={reg.saving}
                  >
                    {COPY.drawer.revoke}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="injury-btn injury-btn-ghost"
                  onClick={reg.requestClose}
                  disabled={reg.saving}
                >
                  {COPY.drawer.cancel}
                </button>
                <button
                  type="button"
                  className="injury-btn injury-btn-primary"
                  onClick={reg.save}
                  disabled={reg.saving || reg.poolError != null || reg.outDaysNum == null}
                >
                  {reg.saving ? COPY.drawer.saving : COPY.drawer.save}
                </button>
              </>
            )}
          </div>
        </footer>
      </aside>
    </div>
  );
}
