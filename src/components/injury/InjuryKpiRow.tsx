import { COPY } from "./injuryCopy";

export interface InjuryKpiRowProps {
  activeCount: number;
  pendingCount: number;
  returningCount: number;
  returnWeek: number | null;
  autoCount: number;
  onPendingClick: () => void;
}

export function InjuryKpiRow({
  activeCount,
  pendingCount,
  returningCount,
  returnWeek,
  autoCount,
  onPendingClick,
}: InjuryKpiRowProps) {
  return (
    <div className="injury-kpis">
      <div className="injury-kpi">
        <div className="injury-kpi-label">{COPY.kpi.activeLabel}</div>
        <div className="injury-kpi-value">
          <strong>{activeCount}</strong>
          <span>{COPY.kpi.activeUnit}</span>
        </div>
      </div>
      <button
        type="button"
        className="injury-kpi injury-kpi-alert injury-kpi-action"
        aria-label={COPY.kpi.pendingAria(pendingCount)}
        onClick={onPendingClick}
      >
        <div className="injury-kpi-label">{COPY.kpi.pendingLabel}</div>
        <div className="injury-kpi-value">
          <strong>{pendingCount}</strong>
          <span>{COPY.kpi.pendingUnit}</span>
        </div>
      </button>
      <div className="injury-kpi">
        <div className="injury-kpi-label">{COPY.kpi.returningLabel}</div>
        <div className="injury-kpi-value">
          <strong>{returningCount}</strong>
          <span>{COPY.kpi.returningUnit(returnWeek)}</span>
        </div>
      </div>
      <div className="injury-kpi">
        <div className="injury-kpi-label">{COPY.kpi.autoLabel}</div>
        <div className="injury-kpi-value">
          <strong>{autoCount}</strong>
          <span>{COPY.kpi.autoUnit}</span>
        </div>
      </div>
    </div>
  );
}
