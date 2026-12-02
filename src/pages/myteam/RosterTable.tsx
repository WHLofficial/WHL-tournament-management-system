// 名单表：固定 8 列、按位置分组、默认折叠前 5 人；门将 4/5 列换成零封/扑救。
import { useMemo, useState, type ReactNode } from "react";
import type {
  CoachPlayerStatsPlayerDTO,
  CoachPlayerStatsResp,
  CoachStatusResp,
  MyTeamPlayerDTO,
} from "../../../shared/types";
import {
  isGoalkeeper,
  ratingTier,
  rosterRows,
  rosterStatCols,
  type RosterGroup,
} from "./pure";

const COLLAPSED_COUNT = 5;

function visibleGroups(groups: RosterGroup[], expanded: boolean): RosterGroup[] {
  if (expanded) return groups;
  let left = COLLAPSED_COUNT;
  const out: RosterGroup[] = [];
  for (const group of groups) {
    if (left <= 0) break;
    const players = group.players.slice(0, left);
    left -= players.length;
    if (players.length > 0) out.push({ ...group, players });
  }
  return out;
}

export function RosterTable({
  players,
  status,
  statusErr,
  playerStats,
  playerStatsErr,
}: {
  players: MyTeamPlayerDTO[];
  status: CoachStatusResp | undefined;
  statusErr: string | null;
  playerStats: CoachPlayerStatsResp | undefined;
  playerStatsErr: string | null;
}) {
  const [expanded, setExpanded] = useState(false);

  const groups = useMemo(() => rosterRows(players), [players]);
  const shown = useMemo(() => visibleGroups(groups, expanded), [groups, expanded]);

  const statById = useMemo(() => {
    const map = new Map<number, CoachPlayerStatsPlayerDTO>();
    for (const p of playerStats?.players ?? []) map.set(p.playerId, p);
    return map;
  }, [playerStats]);

  const suspendedById = useMemo(() => {
    const map = new Map<number, number>();
    if (!status || statusErr) return map;
    for (const p of status.players) if (p.remaining > 0) map.set(p.playerId, p.remaining);
    return map;
  }, [status, statusErr]);

  const injuredById = useMemo(() => {
    const map = new Map<number, string>();
    if (!status || statusErr) return map;
    for (const inj of status.injuries) map.set(inj.playerId, inj.injuryName ?? "伤停");
    return map;
  }, [status, statusErr]);

  function statusCell(player: MyTeamPlayerDTO) {
    if (statusErr) return { icon: "—", label: "伤停信息暂不可用", title: "伤停信息暂不可用" };
    if (status === undefined) return { icon: "—", label: "加载中", title: "伤停信息加载中" };
    const remaining = suspendedById.get(player.id);
    if (remaining != null) {
      return { icon: "🟥", label: "停赛", title: `停赛（还剩 ${remaining} 场）` };
    }
    const injury = injuredById.get(player.id);
    if (injury != null) return { icon: "🚑", label: "伤停", title: `伤停（${injury}）` };
    return { icon: "✅", label: "健康", title: "健康" };
  }

  function ratingCell(stat: CoachPlayerStatsPlayerDTO | undefined) {
    const s = stat?.stats;
    if (!s || s.ratingCount === 0 || s.avgRating == null) return "—";
    return (
      <span className={`rating-badge mt-score-tab t${ratingTier(s.avgRating)}`} title={`平均评分 ${s.avgRating.toFixed(2)}`}>
        {s.avgRating.toFixed(2)}
      </span>
    );
  }

  return (
    <section className="card mt-card mt-roster-card" aria-labelledby="mt-roster-title">
      <div className="mt-card-head">
        <h3 id="mt-roster-title">球员名单</h3>
        <div className="mt-roster-tools">
          <span className="muted">{players.length} 人</span>
          {players.length > COLLAPSED_COUNT && (
            <button
              type="button"
              className="btn btn-ghost mt-roster-toggle"
              aria-expanded={expanded}
              aria-controls="mt-roster-body"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起" : `查看全部（${players.length}）`}
            </button>
          )}
        </div>
      </div>

      {players.length === 0 ? (
        <div className="mt-empty">
          <strong>还没有球员</strong>
          <p className="muted">教练组添加球员后，名单与赛季数据会显示在这里。</p>
        </div>
      ) : (
        <>
          <table className="mt-roster">
            <caption className="mt-sr">球员名单与本赛季数据</caption>
            <colgroup>
              <col className="col-player" />
              <col className="col-status" />
              <col className="col-apps" />
              <col className="col-stat" />
              <col className="col-stat" />
              <col className="col-yellow" />
              <col className="col-red" />
              <col className="col-rating" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="col-player">
                  球员
                </th>
                <th scope="col" className="col-status">
                  状态
                </th>
                <th scope="col" className="col-apps num">
                  出场
                </th>
                <th
                  scope="col"
                  className="col-stat num"
                  title="门将列为零封，场上球员列为进球"
                >
                  进球 / 零封
                  <span className="mt-sr">（门将显示零封，场上球员显示进球）</span>
                </th>
                <th
                  scope="col"
                  className="col-stat num"
                  title="门将列为扑救，场上球员列为助攻"
                >
                  助攻 / 扑救
                  <span className="mt-sr">（门将显示扑救，场上球员显示助攻）</span>
                </th>
                <th scope="col" className="col-yellow num">
                  黄
                </th>
                <th scope="col" className="col-red num">
                  红
                </th>
                <th scope="col" className="col-rating num">
                  评分
                </th>
              </tr>
            </thead>
            <tbody id="mt-roster-body">
              {shown.map((group) => (
                <RosterGroupRows
                  key={group.group ?? "none"}
                  group={group}
                  statById={statById}
                  statusCell={statusCell}
                  ratingCell={ratingCell}
                />
              ))}
            </tbody>
          </table>

          <div className="mt-roster-foot">
            <p>默认展示前 5 名球员，展开后可查看全队。</p>
            <p>门将第 4/5 列为零封/扑救，场上球员为进球/助攻。</p>
            <p>数据来源：本赛季已完赛比赛的球员统计。</p>
            {playerStats?.degraded && <p className="warn-msg">部分球员数据暂不可用，稍后刷新</p>}
            {playerStatsErr && <p className="warn-msg">球员数据暂不可用，数据列显示为 —。</p>}
          </div>
        </>
      )}
    </section>
  );
}

function RosterGroupRows({
  group,
  statById,
  statusCell,
  ratingCell,
}: {
  group: RosterGroup;
  statById: Map<number, CoachPlayerStatsPlayerDTO>;
  statusCell: (player: MyTeamPlayerDTO) => { icon: string; label: string; title: string };
  ratingCell: (stat: CoachPlayerStatsPlayerDTO | undefined) => ReactNode;
}) {
  return (
    <>
      <tr className="mt-pos-head pos-head">
        <th colSpan={8} scope="colgroup">
          {group.label}
        </th>
      </tr>
      {group.players.map((player) => {
        const statsRow = statById.get(player.id);
        const stats = statsRow?.stats ?? null;
        const gk = isGoalkeeper(statsRow?.position ?? null, player.positionGroup);
        const [col4, col5] = rosterStatCols(gk, stats);
        const statusInfo = statusCell(player);
        return (
          <tr key={player.id}>
            <td className="col-player">
              <span className="mt-player-cell">
                <span className="mt-shirt shirt" aria-hidden="true">
                  {player.number ?? "—"}
                </span>
                <span className="mt-player-name" title={player.name}>
                  {player.name}
                </span>
              </span>
            </td>
            <td className="col-status">
              <span
                className="mt-status-icon"
                role="img"
                aria-label={statusInfo.label}
                title={statusInfo.title}
              >
                {statusInfo.icon}
              </span>
            </td>
            <td className="col-apps num">{stats ? stats.appearances : "—"}</td>
            <td className="col-stat num" title={gk ? "零封" : "进球"}>
              {col4}
            </td>
            <td className="col-stat num" title={gk ? "扑救" : "助攻"}>
              {col5}
            </td>
            <td className="col-yellow num">{stats ? stats.yellow : "—"}</td>
            <td className="col-red num">{stats ? stats.red : "—"}</td>
            <td className="col-rating num">{ratingCell(statsRow)}</td>
          </tr>
        );
      })}
    </>
  );
}
