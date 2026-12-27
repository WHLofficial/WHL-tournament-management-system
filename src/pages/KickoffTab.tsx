// 单段下钻已并入赛季排期页（/admin/seasons/:seasonId/schedule?segment=…）。
// 保留本组件作为旧入口 /admin/t/:id?tab=kickoff&segment=… 的重定向薄壳，避免旧书签/旧链接失效。
import { Navigate } from "react-router";
import type { TournamentDetailDTO } from "../../shared/types";

export default function KickoffTab({
  detail,
  drill,
}: {
  detail: TournamentDetailDTO;
  /** 旧调用方仍会传；重定向只需段 id。 */
  reload?: () => void;
  drill?: { segmentId: number; tournamentId: number; tournamentName: string } | null;
}) {
  const seasonId = detail.tournament.seasonId;
  if (seasonId == null) {
    return (
      <section className="card">
        <h3>排期 · 单段下钻</h3>
        <p className="muted">
          该赛事还没有关联赛季，无法打开赛季排期页。请先在赛事设置或赛历中把它挂到赛季下。
        </p>
        {drill?.segmentId != null && (
          <p className="muted">原下钻排期段 #{drill.segmentId}（{drill.tournamentName}）暂无法定位。</p>
        )}
      </section>
    );
  }
  const base = `/admin/seasons/${seasonId}/schedule`;
  const to = drill?.segmentId != null ? `${base}?segment=${drill.segmentId}` : base;
  return <Navigate to={to} replace />;
}
