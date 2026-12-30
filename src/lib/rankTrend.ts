// 排名走势数据纯函数（不入库、不含 React）：
// 把积分榜行的 rankTrend 点列整理成图表可直接消费的轮次、球队与系列点。
// 规范轮次键为 displayRound ?? round：跨阶段合成的点按总轮次 displayRound 连续，
// 缺失 displayRound 的阶段内点回退到阶段内 round；图表查找/去重/排序都用该键。
import type { StandingTrendPointDTO } from "../../shared/types";

export type TrendTeamInput = {
  teamId: number;
  teamName: string;
  teamLogoUrl?: string | null;
  rankTrend?: StandingTrendPointDTO[];
};

/** round 为规范轮次键（displayRound ?? round），label 为「第 N 轮」。 */
export type TrendRound = { round: number; label: string };

export type TrendSeriesPoint = {
  /** 规范轮次键 displayRound ?? round。 */
  round: number;
  displayRound: number | null;
  label: string;
  rank: number;
  played: number;
  pts: number;
  goalDiff: number;
};

export type TrendTeam = TrendTeamInput & { points: TrendSeriesPoint[] };

/**
 * 校验并规范化单个趋势点；任一点字段非法即整点丢弃（不静默改成默认值）。
 * 阶段内 round 与 displayRound（非 null 时）均需为正整数；非法 displayRound
 * 直接拒绝该点，不回退到阶段内 round（避免生成「第 0 轮」等非法轮次键）。
 */
function normalizePoint(raw: unknown): TrendSeriesPoint | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const round = p.round;
  const rank = p.rank;
  const played = p.played;
  const pts = p.pts;
  const goalDiff = p.goalDiff;
  const displayRound = p.displayRound;
  if (typeof round !== "number" || !Number.isInteger(round) || round <= 0) return null;
  if (typeof rank !== "number" || !Number.isInteger(rank) || rank <= 0) return null;
  if (typeof played !== "number" || !Number.isInteger(played) || played < 0) return null;
  if (typeof pts !== "number" || !Number.isFinite(pts)) return null;
  if (typeof goalDiff !== "number" || !Number.isFinite(goalDiff)) return null;
  if (
    displayRound !== null &&
    (typeof displayRound !== "number" ||
      !Number.isInteger(displayRound) ||
      displayRound <= 0)
  ) {
    return null;
  }
  return {
    round,
    displayRound,
    label: `第 ${displayRound ?? round} 轮`,
    rank,
    played,
    pts,
    goalDiff,
  };
}

export function buildRankTrendModel(rows: TrendTeamInput[]): {
  rounds: TrendRound[];
  teams: TrendTeam[];
  roundCount: number;
} {
  const teams: TrendTeam[] = [];
  const roundLabels = new Map<number, string>();

  for (const row of rows) {
    const byRound = new Map<number, TrendSeriesPoint>();
    for (const raw of row.rankTrend ?? []) {
      const point = normalizePoint(raw);
      if (!point) continue;
      // 规范轮次键：跨阶段合成用 displayRound 连续，缺失时回退阶段内 round。
      const key = point.displayRound ?? point.round;
      const normalized: TrendSeriesPoint = {
        ...point,
        round: key,
        displayRound: point.displayRound,
        label: `第 ${key} 轮`,
      };
      // 同一队重复规范轮次键保留首个（先到先得），并统一按键升序输出。
      if (!byRound.has(key)) byRound.set(key, normalized);
      if (!roundLabels.has(key)) roundLabels.set(key, normalized.label);
    }
    const points = [...byRound.values()].sort((a, b) => a.round - b.round);
    teams.push({
      teamId: row.teamId,
      teamName: row.teamName,
      teamLogoUrl: row.teamLogoUrl ?? null,
      points,
    });
  }

  const rounds = [...roundLabels.entries()]
    .map(([round, label]) => ({ round, label }))
    .sort((a, b) => a.round - b.round);

  return { rounds, teams, roundCount: rounds.length };
}

/** 默认选中积分榜第一行对应的球队。 */
export function defaultTrendTeam(teams: TrendTeam[]): TrendTeam | null {
  return teams[0] ?? null;
}

/** 所有球队点的名次范围，给 Y 轴反转域用；无点时回退 {1,1}。 */
export function trendExtent(teams: TrendTeam[]): { minRank: number; maxRank: number } {
  let minRank = Number.POSITIVE_INFINITY;
  let maxRank = Number.NEGATIVE_INFINITY;
  for (const team of teams) {
    for (const point of team.points) {
      if (point.rank < minRank) minRank = point.rank;
      if (point.rank > maxRank) maxRank = point.rank;
    }
  }
  if (!Number.isFinite(minRank) || !Number.isFinite(maxRank)) return { minRank: 1, maxRank: 1 };
  return { minRank, maxRank };
}

/** 整数名次刻度；大联赛按步长抽样（最多约 13 个中间区间），始终保留 1 与最大名次。非正数（或无效值）回退 [1]。 */
export function rankTickValues(maxRank: number): number[] {
  if (!Number.isFinite(maxRank) || maxRank < 1) return [1];
  const max = Math.floor(maxRank);
  if (max < 2) return [1];
  const step = Math.ceil((max - 1) / 13);
  const ticks: number[] = [1];
  // 末档至少与最大值隔一个步长：避免 20 队时 19 与 20 只有半档间距、标签互相压住。
  for (let tick = 1 + step; tick <= max - step; tick += step) ticks.push(tick);
  if (ticks[ticks.length - 1] !== max) ticks.push(max);
  return [...new Set(ticks)].sort((a, b) => a - b);
}

// 12 个确定性向量色（前 8 个互不相同）；选中队的高亮样式由组件层单独强调。
const TEAM_COLORS = [
  "#0e7a46",
  "#2563eb",
  "#b45309",
  "#7c3aed",
  "#be123c",
  "#0f766e",
  "#c2410c",
  "#4338ca",
  "#15803d",
  "#a21caf",
  "#0369a1",
  "#854d0e",
];

export function teamTrendColor(index: number): string {
  const i = Number.isFinite(index) ? Math.trunc(index) : 0;
  const mod = ((i % TEAM_COLORS.length) + TEAM_COLORS.length) % TEAM_COLORS.length;
  return TEAM_COLORS[mod];
}
