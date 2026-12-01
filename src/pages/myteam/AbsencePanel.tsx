// 缺阵表：伤停/停赛按球员合并成一行，窄屏隐藏原因列但保留 title/aria-label。
import { useMemo } from "react";
import type { CoachStatusResp } from "../../../shared/types";
import { absenceRows } from "./pure";

export function AbsencePanel({
  status,
  statusErr,
  nextMatchId,
  nextTournamentId,
}: {
  status: CoachStatusResp | undefined;
  statusErr: string | null;
  nextMatchId: number | null;
  nextTournamentId: number | null;
}) {
  const rows = useMemo(
    () => absenceRows(status?.injuries ?? [], status?.players ?? [], nextMatchId),
    [status, nextMatchId],
  );

  const hasNextAbsence = rows.some(
    (r) => r.absence === "本场缺阵" || r.absence === "本场停赛",
  );
  // 停赛本来就按赛事算；伤停要看缺阵场里有没有同一赛事、但不在下一场。
  const hasSameTournamentFuture =
    rows.some((r) => r.suspension && r.absence.startsWith("还剩")) ||
    (nextTournamentId != null &&
      (status?.injuries ?? []).some((inj) =>
        inj.misses.some(
          (m) =>
            m.tournamentId === nextTournamentId &&
            m.status !== "finished" &&
            m.matchId !== nextMatchId,
        ),
      ));
  const note = statusErr
    ? "—"
    : status === undefined
      ? "加载中"
      : rows.length === 0
        ? "0 人"
        : `${rows.length} 人 · ${
            hasNextAbsence
              ? "下一场不可用"
              : hasSameTournamentFuture
                ? "同赛事后续缺阵"
                : nextTournamentId != null
                  ? "跨赛事伤停"
                  : "伤停中"
          }`;

  return (
    <section className="card mt-card" id="absence-panel" aria-labelledby="absence-panel-title">
      <div className="mt-card-head">
        <h3 id="absence-panel-title" tabIndex={-1}>
          缺阵
        </h3>
        <span className="muted">{note}</span>
      </div>

      {statusErr ? (
        <p className="warn-msg">伤停信息暂不可用</p>
      ) : status === undefined ? (
        <p className="muted">加载中…</p>
      ) : rows.length === 0 ? (
        <div className="mt-empty">
          <strong>全员可用</strong>
          <p className="muted">下一场没有伤停或停赛。</p>
        </div>
      ) : (
        <table className="mt-absence">
          <thead>
            <tr>
              <th scope="col" className="col-player">
                球员
              </th>
              <th scope="col" className="col-type">
                类型
              </th>
              <th scope="col" className="col-reason">
                原因
              </th>
              <th scope="col" className="col-absence">
                缺阵情况
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.playerId}>
                <td className="col-player" title={`${row.playerName}：${row.reason}`}>
                  <span className="mt-absence-player">{row.playerName}</span>
                </td>
                <td className="col-type">
                  <span className="mt-absence-type">
                    {row.suspension && (
                      <span
                        className="mt-absence-icon"
                        role="img"
                        aria-label={`停赛：${row.reason}`}
                        title={`停赛：${row.reason}`}
                      >
                        🟥
                      </span>
                    )}
                    {row.injury && (
                      <span
                        className="mt-absence-icon"
                        role="img"
                        aria-label={`伤停：${row.reason}`}
                        title={`伤停：${row.reason}`}
                      >
                        🚑
                      </span>
                    )}
                    <span className="mt-absence-type-text">{row.typeLabel}</span>
                  </span>
                </td>
                <td className="col-reason" title={row.reason}>
                  <span className="mt-absence-reason">{row.reason}</span>
                </td>
                <td className="col-absence" title={row.absence}>
                  <span className="mt-absence-span">{row.absence}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
