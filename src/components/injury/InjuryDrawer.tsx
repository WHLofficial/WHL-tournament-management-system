import { useEffect, useId, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { InjuryBodyPart, InjuryCatalogItem } from "../../../shared/injuries";
import type {
  InjuryConfigResp,
  InjuryMissCandidateDTO,
  InjuryStatusDTO,
} from "../../../shared/types";
import { missTeamIdOf } from "../../../shared/injuryTeam";
import { useTimeFmt } from "../../lib/datetime";
import { BODY_PART_LABELS, COPY } from "./injuryCopy";
import { isHealed, matchRowTitle, missTitle, modeOf, type DrawerSession } from "./injuryModel";
import { useInjuryRegistration } from "./useInjuryRegistration";

export interface InjuryDrawerProps {
  session: DrawerSession;
  config: InjuryConfigResp | null;
  onSaved: (created: boolean) => void;
  onRevoked: () => void;
  /** heal / unheal / backfill 成功后页面统一 toast + 刷新。 */
  onLifecycle: (message: string) => void;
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
  onLifecycle,
  onClose,
  onRecalcRequest,
}: InjuryDrawerProps) {
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const { time } = useTimeFmt();

  const reg = useInjuryRegistration({
    session,
    config,
    onSaved,
    onRevoked,
    onLifecycle,
    onClose,
  });
  const injury = session.injury;
  const readOnly = session.readOnly;
  // 缺阵行主客/对手按与候选来源一致的队判定：自动登记跟展示队，手动登记跟受伤队；
  // 新建登记没有 injury，回退事件队。
  const ownTeamId = injury ? missTeamIdOf(injury) : session.event.teamId;
  const healed = injury != null && isHealed(injury);
  const legacyHealed = healed && injury?.healedAt == null;
  const healedAtLabel = injury?.healedAt ? time(injury.healedAt) : null;
  const backlogLive = injury?.windowBacklog?.liveMatchIds.length ?? 0;
  const backlogFinished = injury?.windowBacklog?.finishedMatchIds.length ?? 0;
  const busy = reg.saving || reg.healing || reg.unhealing || reg.backfilling;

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

  // 与 mockup 的 updateSummary 同口径：未开打只数 pending；已完赛单独成段。
  // 真实数据还有 live（mockup 的示例数据没有），单独列「进行中」而不是并入已完赛。
  const selectedByStatus = useMemo(() => {
    const counts = { pending: 0, live: 0, finished: 0 };
    for (const candidate of reg.candidates) {
      if (reg.selected.has(candidate.matchId)) counts[candidate.status] += 1;
    }
    return counts;
  }, [reg.candidates, reg.selected]);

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
            {session.event.displayTeamId != null &&
            session.event.displayTeamName &&
            session.event.displayTeamId !== session.event.teamId ? (
              <div className="injury-current-team">
                {COPY.drawer.currentTeam(session.event.displayTeamName)}
              </div>
            ) : null}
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
          {healed && injury ? (
            <div className="injury-healed-summary" role="status">
              <span className="injury-badge injury-badge-healed">{COPY.healedBadge}</span>
              <span>
                {healedAtLabel == null
                  ? COPY.heal.legacy
                  : `${injury.healedSource === "manual" ? COPY.heal.manual : COPY.heal.auto} · ${healedAtLabel}`}
              </span>
            </div>
          ) : null}

          {injury?.healConflict && injury.healConflict.pendingMatchIds.length > 0 ? (
            <div className="injury-alert">
              {COPY.heal.conflict(injury.healConflict.pendingMatchIds.length)}
            </div>
          ) : null}
          {injury?.healConflict && injury.healConflict.voidMatchIds.length > 0 ? (
            <div className="injury-alert">
              {COPY.heal.voidResidual(injury.healConflict.voidMatchIds.length)}
            </div>
          ) : null}
          {injury?.windowBacklog &&
          (backlogLive > 0 || backlogFinished > 0) ? (
            <div className={`injury-alert${backlogLive > 0 ? "" : " injury-alert-info"}`}>
              {COPY.backlog.window(backlogLive, backlogFinished)}
            </div>
          ) : null}
          {injury?.stateReason === "awaiting_paused" || injury?.autoHealPaused ? (
            <div className="injury-alert injury-alert-info">{COPY.heal.paused}</div>
          ) : null}
          {injury?.stateReason === "missing_duration" ? (
            <div className="injury-alert">
              {COPY.stateMissingDuration}：{COPY.drawer.daysFirst}
            </div>
          ) : null}
          {injury?.stateReason === "manual_no_return" ? (
            <div className="injury-alert injury-alert-info">{COPY.hints.manualNoReturn}</div>
          ) : null}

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
            <div className="injury-draw-row">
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
            </div>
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
                已选 {reg.selected.size} 场 · {selectedByStatus.pending} 未开打
                {selectedByStatus.live > 0 ? ` · ${selectedByStatus.live} 进行中` : ""}
                {selectedByStatus.finished > 0 ? ` · ${selectedByStatus.finished} 已完赛` : ""}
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
                const homeAway = row.homeTeamId === ownTeamId ? COPY.home : COPY.away;
                return (
                  <label className="injury-match-row" key={row.matchId}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={readOnly}
                      onChange={() => reg.toggleMatch(row.matchId)}
                    />
                    <span className="injury-match-main">
                      <strong>{matchRowTitle(row, ownTeamId)}</strong>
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

          {/* 已有缺阵但不在当前候选里的场（转会后的旧队场次等）：编辑态也能取消勾选，
              只读态原样展示，不参与自动勾选。 */}
          {!reg.candidatesLoading && reg.extraMisses.length > 0 ? (
            <section className="injury-match-group">
              <div className="injury-match-group-head">
                <strong>{COPY.drawer.absentMatches}</strong>
                <span>{COPY.drawer.extraMisses(reg.extraMisses.length)}</span>
              </div>
              {reg.extraMisses.map((miss) => (
                <label className="injury-match-row" key={miss.matchId}>
                  <input
                    type="checkbox"
                    checked={reg.selected.has(miss.matchId)}
                    disabled={readOnly}
                    onChange={() => reg.toggleMatch(miss.matchId)}
                  />
                  <span className="injury-match-main">
                    <strong>{missTitle(miss)}</strong>
                    <span className="injury-sub">{COPY.matchStatus[miss.status]}</span>
                  </span>
                </label>
              ))}
            </section>
          ) : null}

          {injury ? (
            <div className="injury-lifecycle-actions">
              {!readOnly && !healed ? (
                <button
                  type="button"
                  className="injury-btn injury-btn-ghost"
                  onClick={reg.heal}
                  disabled={busy}
                >
                  {COPY.heal.trigger}
                </button>
              ) : null}
              {!readOnly && healed && !legacyHealed ? (
                <button
                  type="button"
                  className="injury-btn injury-btn-ghost"
                  onClick={reg.unheal}
                  disabled={busy}
                >
                  {COPY.heal.undo}
                </button>
              ) : null}
              {legacyHealed ? (
                <button type="button" className="injury-btn injury-btn-ghost" disabled>
                  {COPY.heal.legacy}
                </button>
              ) : null}
              {!readOnly && !healed && backlogFinished > 0 && modeOf(injury) === "auto" ? (
                <button
                  type="button"
                  className="injury-btn injury-btn-ghost"
                  onClick={reg.backfill}
                  disabled={busy}
                >
                  {reg.backfilling ? COPY.drawer.saving : COPY.backfill.trigger}
                </button>
              ) : null}
            </div>
          ) : null}

          {injury && !readOnly && !healed && modeOf(injury) === "auto" ? (
            <button
              type="button"
              className="injury-btn injury-btn-ghost injury-recalc-trigger"
              onClick={() => onRecalcRequest(injury)}
              disabled={busy}
            >
              {backlogLive > 0 ? COPY.recalc.urgent : COPY.recalc.trigger}
            </button>
          ) : null}

          {healed && !readOnly ? (
            <p className="injury-hint">{COPY.heal.reopenWarn}</p>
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
          {!readOnly ? (
            <span className="injury-foot-note">{footerSummary}</span>
          ) : healed && !legacyHealed ? (
            <button
              type="button"
              className="injury-btn injury-btn-ghost injury-btn-danger"
              onClick={reg.unheal}
              disabled={busy}
            >
              {COPY.heal.undo}
            </button>
          ) : (
            <span />
          )}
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
                    disabled={busy}
                  >
                    {COPY.drawer.revoke}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="injury-btn injury-btn-ghost"
                  onClick={reg.requestClose}
                  disabled={busy}
                >
                  {COPY.drawer.cancel}
                </button>
                <button
                  type="button"
                  className="injury-btn injury-btn-primary"
                  onClick={reg.save}
                  disabled={busy || reg.poolError != null || reg.outDaysNum == null}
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
