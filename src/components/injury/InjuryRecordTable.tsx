import type { InjuryStatusDTO } from "../../../shared/types";
import { TeamLogo } from "../TeamLogo";
import { COPY } from "./injuryCopy";
import {
  finishedCount,
  formatReturn,
  isAwaiting,
  isHealed,
  modeOf,
  outsideWindowManualCount,
  progressPercent,
  stateHint,
  stateHintTitle,
} from "./injuryModel";

export interface InjuryRecordTableProps {
  rows: InjuryStatusDTO[];
  activeId: number | null;
  onEdit: (injury: InjuryStatusDTO) => void;
  onView: (injury: InjuryStatusDTO) => void;
}

export function InjuryRecordTable({ rows, activeId, onEdit, onView }: InjuryRecordTableProps) {
  return (
    <div className="injury-table-wrap">
      <table className="injury-table">
        <thead>
          <tr>
            <th scope="col">{COPY.table.playerTeam}</th>
            <th scope="col">{COPY.table.injury}</th>
            <th scope="col">{COPY.table.out}</th>
            <th scope="col">{COPY.table.progress}</th>
            <th scope="col">{COPY.table.mode}</th>
            <th scope="col">
              <span className="injury-sr-only">{COPY.table.action}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((injury) => {
            const healed = isHealed(injury);
            const awaiting = isAwaiting(injury);
            const done = finishedCount(injury);
            const total = injury.misses.length;
            const mode = modeOf(injury);
            const hint = stateHint(injury);
            const liveBacklog = injury.windowBacklog?.liveMatchIds.length ?? 0;
            const finishedBacklog = injury.windowBacklog?.finishedMatchIds.length ?? 0;
            const backlogCount = liveBacklog + finishedBacklog;
            const outsideManual = outsideWindowManualCount(injury);
            return (
              <tr
                key={injury.id}
                className={[
                  healed ? "injury-row-healed" : "",
                  injury.id === activeId ? "injury-row-active" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <td data-label={COPY.table.playerTeam} className="injury-cell-player">
                  <span className="injury-player">
                    <TeamLogo
                      name={injury.displayTeamName}
                      url={injury.displayTeamLogoUrl}
                      size={30}
                    />
                    <span className="injury-player-main">
                      <strong title={injury.playerName}>{injury.playerName}</strong>
                      <span
                        className="injury-sub"
                        title={[injury.displayTeamName, injury.position].filter(Boolean).join(" · ")}
                      >
                        {[injury.displayTeamName, injury.position].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </span>
                </td>
                <td data-label={COPY.table.injury} className="injury-cell-injury">
                  <strong className="injury-name">{injury.injuryName ?? "—"}</strong>
                  <span className={`injury-badge injury-badge-${injury.severity}`}>
                    {COPY.severity[injury.severity]}
                  </span>
                  <span className="injury-sub" title={injury.fromLabel}>
                    {injury.fromLabel}
                  </span>
                </td>
                <td data-label={COPY.table.out} className="injury-cell-out">
                  <span className="injury-days">
                    {injury.outDays ?? "—"}
                    <small>天</small>
                  </span>
                  <span className="injury-return">{formatReturn(injury.returnDay ?? null)}</span>
                </td>
                <td
                  data-label={COPY.table.progress}
                  className="injury-cell-progress"
                  title={outsideManual > 0 ? COPY.progress.outsideWindow(outsideManual) : undefined}
                >
                  {total === 0 ? (
                    <span className="injury-progress-text">—</span>
                  ) : (
                    <>
                      <span
                        className="injury-progress"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={total}
                        aria-valuenow={done}
                        aria-label={`${done}/${total} 场`}
                      >
                        <span
                          className="injury-bar"
                          style={{ width: `${progressPercent(injury)}%` }}
                        />
                      </span>
                      <span className="injury-progress-text">
                        {done}/{total} 场
                      </span>
                    </>
                  )}
                </td>
                <td data-label={COPY.table.mode} className="injury-cell-mode">
                  {healed ? (
                    <span className="injury-badge injury-badge-healed">{COPY.healedBadge}</span>
                  ) : (
                    <>
                      <span
                        className={`injury-badge ${
                          mode === "auto" ? "injury-badge-auto" : "injury-badge-manual"
                        }`}
                      >
                        {mode === "auto" ? COPY.modeAuto : COPY.modeManual}
                      </span>
                      {hint ? (
                        <span
                          className={`injury-state-note ${awaiting ? "injury-state-awaiting" : ""}`}
                          title={stateHintTitle(injury)}
                        >
                          {hint}
                        </span>
                      ) : null}
                    </>
                  )}
                  {backlogCount > 0 ? (
                    <span
                      className={`injury-backlog-badge ${
                        liveBacklog > 0 ? "injury-backlog-live" : ""
                      }`}
                      title={COPY.backlog.title(liveBacklog, finishedBacklog)}
                    >
                      {COPY.backlog.badge(backlogCount)}
                    </span>
                  ) : null}
                </td>
                <td className="injury-cell-action">
                  <button
                    type="button"
                    className="injury-row-action"
                    onClick={() => (healed ? onView(injury) : onEdit(injury))}
                  >
                    {healed ? COPY.table.view : COPY.table.edit}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
