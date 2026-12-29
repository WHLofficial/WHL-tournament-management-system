// 排名走势数据纯函数（src/lib/rankTrend.ts）。
// 这层只负责把接口给的 rankTrend 点列整理成图表可直接消费的轮次/球队/系列：
// ① 过滤非法点、按 round 去重（保留首个）、按 round 升序；
// ② 合并全队轮次并生成「第 displayRound ?? round 轮」标签；
// ③ 提供默认队、名次范围、连续整数刻度与确定性调色板。
import { describe, expect, it } from "vitest";
import {
  buildRankTrendModel,
  defaultTrendTeam,
  rankTickValues,
  teamTrendColor,
  trendExtent,
  type TrendTeamInput,
} from "../src/lib/rankTrend";

describe("rankTrend 纯函数", () => {
  it("buildRankTrendModel：合并轮次、保留球队顺序、过滤非法点", () => {
    const rows: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "甲队",
        teamLogoUrl: null,
        rankTrend: [
          // 故意乱序 + 混入非法点：rank 0、round -1、pts NaN、displayRound 1.5
          { round: 3, displayRound: null, rank: 1, played: 3, pts: 7, goalDiff: 4 },
          { round: 2, displayRound: 17, rank: 0, played: 2, pts: 3, goalDiff: 1 },
          { round: -1, displayRound: 15, rank: 2, played: 1, pts: 0, goalDiff: -1 },
          { round: 1, displayRound: 16, rank: 2, played: 1, pts: Number.NaN, goalDiff: -1 },
          { round: 2, displayRound: 1.5, rank: 2, played: 2, pts: 3, goalDiff: 1 },
          { round: 1, displayRound: 16, rank: 2, played: 1, pts: 0, goalDiff: -1 },
        ],
      },
      {
        teamId: 2,
        teamName: "乙队",
        rankTrend: [
          { round: 1, displayRound: 16, rank: 1, played: 1, pts: 3, goalDiff: 2 },
        ],
      },
      {
        teamId: 3,
        teamName: "丙队",
        rankTrend: undefined,
      },
    ];

    const model = buildRankTrendModel(rows);

    expect(model.rounds).toEqual([
      { round: 1, label: "第 16 轮" },
      { round: 3, label: "第 3 轮" },
    ]);
    expect(model.roundCount).toBe(2);
    expect(model.teams.map((t) => t.teamId)).toEqual([1, 2, 3]);
    expect(model.teams.map((t) => t.teamName)).toEqual(["甲队", "乙队", "丙队"]);
    expect(model.teams[2].teamLogoUrl ?? null).toBeNull();

    expect(model.teams[0].points).toEqual([
      {
        round: 1,
        displayRound: 16,
        label: "第 16 轮",
        rank: 2,
        played: 1,
        pts: 0,
        goalDiff: -1,
      },
      {
        round: 3,
        displayRound: null,
        label: "第 3 轮",
        rank: 1,
        played: 3,
        pts: 7,
        goalDiff: 4,
      },
    ]);
    expect(model.teams[1].points).toEqual([
      {
        round: 1,
        displayRound: 16,
        label: "第 16 轮",
        rank: 1,
        played: 1,
        pts: 3,
        goalDiff: 2,
      },
    ]);
    expect(model.teams[2].points).toEqual([]);

    expect(defaultTrendTeam(model.teams)?.teamId).toBe(1);
    expect(trendExtent(model.teams)).toEqual({ minRank: 1, maxRank: 2 });
    expect(rankTickValues(2)).toEqual([1, 2]);
  });

  it("buildRankTrendModel：重复 round 保留首个，且每队按 round 升序", () => {
    const model = buildRankTrendModel([
      {
        teamId: 9,
        teamName: "重复队",
        rankTrend: [
          { round: 2, displayRound: 21, rank: 1, played: 2, pts: 6, goalDiff: 3 },
          { round: 1, displayRound: 20, rank: 3, played: 1, pts: 0, goalDiff: -1 },
          // 同 round 2 的第二条应被忽略（保留首个：rank 1 / displayRound 21）
          { round: 2, displayRound: 22, rank: 4, played: 9, pts: 99, goalDiff: -9 },
        ],
      },
    ]);

    expect(model.rounds).toEqual([
      { round: 1, label: "第 20 轮" },
      { round: 2, label: "第 21 轮" },
    ]);
    expect(model.teams[0].points.map((p) => p.round)).toEqual([1, 2]);
    expect(model.teams[0].points[1]).toMatchObject({
      round: 2,
      displayRound: 21,
      rank: 1,
      played: 2,
      pts: 6,
      goalDiff: 3,
    });
  });

  it("buildRankTrendModel：空数组与全无 trend 的安全空模型", () => {
    const empty = buildRankTrendModel([]);
    expect(empty).toEqual({ rounds: [], teams: [], roundCount: 0 });
    expect(defaultTrendTeam(empty.teams)).toBeNull();
    expect(trendExtent(empty.teams)).toEqual({ minRank: 1, maxRank: 1 });
    expect(rankTickValues(0)).toEqual([1]);
    expect(rankTickValues(-3)).toEqual([1]);
    expect(rankTickValues(1)).toEqual([1]);

    const noTrend = buildRankTrendModel([
      { teamId: 1, teamName: "无趋势甲", rankTrend: [] },
      { teamId: 2, teamName: "无趋势乙" },
    ]);
    expect(noTrend.rounds).toEqual([]);
    expect(noTrend.roundCount).toBe(0);
    expect(noTrend.teams.map((t) => t.teamId)).toEqual([1, 2]);
    expect(noTrend.teams.every((t) => t.points.length === 0)).toBe(true);
    expect(trendExtent(noTrend.teams)).toEqual({ minRank: 1, maxRank: 1 });
    expect(rankTickValues(noTrend.rounds.length)).toEqual([1]);
  });

  it("rankTickValues：大联赛按步长抽样，始终保留首尾且不重叠", () => {
    // 20 队：step = ceil((20-1)/13) = 2；19 与 20 只差半档会重叠，末档让步保留 17→20
    const ticks = rankTickValues(20);
    expect(ticks).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 20]);
    expect(ticks[0]).toBe(1);
    expect(ticks.at(-1)).toBe(20);
    expect(ticks.length).toBeLessThanOrEqual(14);
    expect(ticks.length).toBeLessThan(20);
    expect(new Set(ticks).size).toBe(ticks.length);
    expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
    for (const t of ticks) {
      expect(t).toBeGreaterThanOrEqual(1);
      expect(t).toBeLessThanOrEqual(20);
    }
  });

  it("rankTickValues：小联赛（≤14）保持逐名次连续刻度，非法输入安全回退", () => {
    expect(rankTickValues(2)).toEqual([1, 2]);
    expect(rankTickValues(7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rankTickValues(14)).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
    // 小数向下取整、非有限值回退 [1]
    expect(rankTickValues(7.9)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rankTickValues(Number.POSITIVE_INFINITY)).toEqual([1]);
    expect(rankTickValues(Number.NaN)).toEqual([1]);
  });

  it("rankTickValues：任意队数都去重升序、包含 1 与最大值、刻度数量有界", () => {
    for (const max of [15, 16, 18, 20, 24, 30, 32, 40, 64, 99]) {
      const ticks = rankTickValues(max);
      expect(ticks[0]).toBe(1);
      expect(ticks.at(-1)).toBe(max);
      expect(ticks.length).toBeLessThanOrEqual(14);
      expect(new Set(ticks).size).toBe(ticks.length);
      expect(ticks).toEqual([...ticks].sort((a, b) => a - b));
      for (const t of ticks) {
        expect(t).toBeGreaterThanOrEqual(1);
        expect(t).toBeLessThanOrEqual(max);
      }
      // 末档与最大值的间距不得小于抽样步长（否则视觉上会与倒数第二个刻度重叠）
      const step = Math.ceil((max - 1) / 13);
      expect(ticks.at(-1)! - ticks.at(-2)!).toBeGreaterThanOrEqual(step);
    }
    // 16 队：step=ceil(15/13)=2；15 与 16 只差半档，末档让步保留 13→16
    expect(rankTickValues(16)).toEqual([1, 3, 5, 7, 9, 11, 13, 16]);
  });

  it("teamTrendColor：确定性且前 8 个索引颜色互不相同", () => {
    const colors = Array.from({ length: 8 }, (_, i) => teamTrendColor(i));
    for (let i = 0; i < colors.length; i += 1) {
      expect(typeof colors[i]).toBe("string");
      expect(colors[i].length).toBeGreaterThan(0);
      expect(teamTrendColor(i)).toBe(colors[i]);
    }
    expect(new Set(colors).size).toBe(8);
    // 索引循环/越界仍返回非空颜色
    expect(teamTrendColor(99)).toBeTruthy();
    expect(teamTrendColor(-1)).toBeTruthy();
  });
});
