// MyTeam B/C 工作台纯函数测试：分组/缺阵/赛程筛选排序/评分档/H2H 视角。
import { describe, expect, it } from "vitest";
import type {
  CoachMeSeasonMatchDTO,
  CoachStatusPlayerDTO,
  H2HDTO,
  InjuryWatchDTO,
  MyTeamPlayerDTO,
} from "../shared/types";
import {
  absenceCounts,
  absenceRows,
  compactScoreText,
  isGoalkeeper,
  matchPenText,
  matchScoreText,
  matchWalkoverText,
  matchupCountOf,
  meetingsOf,
  ratingTier,
  rosterRows,
  rosterStatCols,
  scheduleFilter,
  sortMatches,
  stageRoundLabel,
  stageText,
} from "../src/pages/myteam/pure";
import { ordinal } from "../shared/roster";

function match(partial: Partial<CoachMeSeasonMatchDTO> & { id: number }): CoachMeSeasonMatchDTO {
  return {
    tournamentId: 1,
    tournamentName: "S9 联赛",
    stageId: 1,
    stageName: "小组赛",
    stageKind: "group",
    round: 1,
    leg: null,
    kickoffWeek: 1,
    kickoffDay: 6,
    kickoffTime: "17:30",
    status: "pending",
    side: "home",
    isBye: false,
    opponent: { teamId: 10, name: "红队", logoUrl: null },
    scoreFor: null,
    scoreAgainst: null,
    penFor: null,
    penAgainst: null,
    result: null,
    walkoverSide: null,
    lineupSubmitted: false,
    proxyGranted: false,
    ...partial,
  };
}

function injury(partial: Partial<InjuryWatchDTO> & { playerId: number }): InjuryWatchDTO {
  return {
    playerName: `球员${partial.playerId}`,
    teamId: 1,
    teamName: "本队",
    severity: "minor",
    injuryName: "膝伤",
    note: null,
    recoverPercent: 50,
    misses: [],
    injuredInLabel: "联赛 · 第 1 轮",
    ...partial,
  };
}

function statusPlayer(
  partial: Partial<CoachStatusPlayerDTO> & { playerId: number },
): CoachStatusPlayerDTO {
  return {
    playerName: `球员${partial.playerId}`,
    remaining: 1,
    yellows: 0,
    ...partial,
  };
}

function player(
  partial: Partial<MyTeamPlayerDTO> & { id: number; name: string },
): MyTeamPlayerDTO {
  return { number: null, positionGroup: null, ...partial };
}

describe("isGoalkeeper", () => {
  it("赛季 position 非空时以它为准", () => {
    expect(isGoalkeeper("GK", "FWD")).toBe(true);
    expect(isGoalkeeper("ST", "GK")).toBe(false);
  });

  it("position 缺失时回退名单 positionGroup，再回退场上", () => {
    expect(isGoalkeeper(null, "GK")).toBe(true);
    expect(isGoalkeeper("", "GK")).toBe(true);
    expect(isGoalkeeper(undefined, "DEF")).toBe(false);
    expect(isGoalkeeper(null, null)).toBe(false);
  });
});

describe("stageText", () => {
  it("自定义阶段名补回赛制类型，未命名时回退 stageLabel", () => {
    expect(stageText("A 组", "小组赛", "group")).toBe("A 组（小组赛）");
    expect(stageText("联赛阶段", "联赛阶段", "round_robin")).toBe("联赛阶段");
    expect(stageText("联赛", "联赛阶段", "round_robin")).toBe("联赛阶段");
    expect(stageText(null, "淘汰赛", "elim")).toBe("淘汰赛");
    expect(stageText("", "小组赛", "group")).toBe("小组赛");
  });
});

describe("stageRoundLabel", () => {
  it("循环赛/小组赛拼轮次，淘汰赛只保留阶段与回合", () => {
    expect(stageRoundLabel("联赛阶段", "联赛阶段", "round_robin", 5, null)).toBe(
      "联赛阶段 · 第 5 轮",
    );
    expect(stageRoundLabel("A 组", "小组赛", "group", 3, null)).toBe("A 组（小组赛） · 第 3 轮");
    expect(stageRoundLabel("预赛阶段", "淘汰赛", "elim", 2, 2)).toBe("预赛阶段 · 次回合");
    expect(stageRoundLabel(null, "淘汰赛", "elim", 2, 1)).toBe("淘汰赛 · 首回合");
    expect(stageRoundLabel("附加赛", "淘汰赛", "elim", 2, null)).toBe("附加赛");
  });
});

describe("ordinal", () => {
  it("1st/2nd/3rd 与 11–13 的 th 特例", () => {
    expect(ordinal(1)).toBe("1st");
    expect(ordinal(2)).toBe("2nd");
    expect(ordinal(3)).toBe("3rd");
    expect(ordinal(4)).toBe("4th");
    expect(ordinal(11)).toBe("11th");
    expect(ordinal(12)).toBe("12th");
    expect(ordinal(13)).toBe("13th");
    expect(ordinal(21)).toBe("21st");
    expect(ordinal(22)).toBe("22nd");
    expect(ordinal(23)).toBe("23rd");
  });
});

describe("ratingTier", () => {
  it("按 9/8/7/6/5 切六档", () => {
    expect(ratingTier(9.5)).toBe(1);
    expect(ratingTier(9)).toBe(1);
    expect(ratingTier(8.99)).toBe(2);
    expect(ratingTier(7)).toBe(3);
    expect(ratingTier(6)).toBe(4);
    expect(ratingTier(5)).toBe(5);
    expect(ratingTier(4.99)).toBe(6);
  });
});

describe("rosterRows", () => {
  it("按 门将→后卫→中场→前锋→未分组 分组，组内号码数值升序、无号最后", () => {
    const rows = rosterRows([
      player({ id: 1, name: "前锋甲", number: "9", positionGroup: "FWD" }),
      player({ id: 2, name: "门将甲", number: "1", positionGroup: "GK" }),
      player({ id: 3, name: "后卫无号", number: null, positionGroup: "DEF" }),
      player({ id: 4, name: "后卫十号", number: "10", positionGroup: "DEF" }),
      player({ id: 5, name: "后卫四号", number: "4", positionGroup: "DEF" }),
      player({ id: 6, name: "未分组", number: "7", positionGroup: null }),
    ]);
    expect(rows.map((r) => r.label)).toEqual(["门将", "后卫", "前锋", "未分组"]);
    expect(rows[1].players.map((p) => p.name)).toEqual(["后卫四号", "后卫十号", "后卫无号"]);
    expect(rows[3].group).toBeNull();
  });

  it("空名单返回空数组", () => {
    expect(rosterRows([])).toEqual([]);
    expect(rosterRows(null)).toEqual([]);
  });
});

describe("rosterStatCols", () => {
  const stats = {
    appearances: 3,
    goals: 4,
    assists: 5,
    yellow: 1,
    red: 0,
    ratingCount: 2,
    avgRating: 7.25,
    cleanSheets: 2,
    saves: 11,
  };

  it("门将取零封/扑救，场上取进球/助攻", () => {
    expect(rosterStatCols(true, stats)).toEqual(["2", "11"]);
    expect(rosterStatCols(false, stats)).toEqual(["4", "5"]);
  });

  it("无数据返回两个破折号", () => {
    expect(rosterStatCols(true, null)).toEqual(["—", "—"]);
  });
});

describe("absenceRows", () => {
  const nextMatchId = 99;

  it("伤停三种缺阵口径：本场缺阵 / 预计 N 场 / 恢复中", () => {
    const rows = absenceRows(
      [
        injury({
          playerId: 1,
          injuryName: "脚踝",
          misses: [
            { matchId: 99, tournamentId: 1, tournamentName: "联赛", round: 2, stageKind: "group", status: "pending" },
          ],
        }),
        injury({
          playerId: 2,
          injuryName: null,
          misses: [
            { matchId: 98, tournamentId: 1, tournamentName: "联赛", round: 1, stageKind: "group", status: "finished" },
            { matchId: 97, tournamentId: 1, tournamentName: "联赛", round: 3, stageKind: "group", status: "pending" },
            { matchId: 96, tournamentId: 1, tournamentName: "联赛", round: 4, stageKind: "group", status: "pending" },
          ],
        }),
        injury({ playerId: 3, recoverPercent: 75 }),
      ],
      [],
      nextMatchId,
    );
    const byId = new Map(rows.map((r) => [r.playerId, r]));
    expect(byId.get(1)?.absence).toBe("本场缺阵");
    expect(byId.get(1)?.reason).toBe("脚踝");
    expect(byId.get(2)?.absence).toBe("预计 2 场");
    expect(byId.get(2)?.reason).toBe("伤停");
    expect(byId.get(3)?.absence).toBe("恢复中（75%）");
  });

  it("停赛口径与黄牌原因", () => {
    const rows = absenceRows(
      [],
      [
        statusPlayer({ playerId: 1, remaining: 1, yellows: 2 }),
        statusPlayer({ playerId: 2, remaining: 3, yellows: 0 }),
        statusPlayer({ playerId: 3, remaining: 0, yellows: 4 }),
      ],
      null,
    );
    expect(rows.map((r) => r.playerId)).toEqual([1, 2]);
    expect(rows[0].reason).toBe("累计黄牌");
    expect(rows[0].absence).toBe("本场停赛");
    expect(rows[1].reason).toBe("停赛");
    expect(rows[1].absence).toBe("还剩 3 场");
  });

  it("同人合并停赛+伤停，原因用「；」、缺阵情况取更长，停赛优先排序", () => {
    const rows = absenceRows(
      [injury({ playerId: 1, injuryName: "膝伤", recoverPercent: 40 })],
      [statusPlayer({ playerId: 1, remaining: 2, yellows: 3 })],
      99,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].typeLabel).toBe("停赛+伤停");
    expect(rows[0].reason).toBe("累计黄牌；膝伤");
    // 「恢复中（40%）」比「还剩 2 场」更长
    expect(rows[0].absence).toBe("恢复中（40%）");
    expect(rows[0].suspensionRemaining).toBe(2);
    expect(rows[0].injuryRecoverPercent).toBe(40);
  });

  it("同人停赛+伤停且缺阵文案等长时保留停赛口径", () => {
    const rows = absenceRows(
      [
        injury({
          playerId: 1,
          misses: [
            { matchId: 99, tournamentId: 1, tournamentName: "联赛", round: 2, stageKind: "group", status: "pending" },
          ],
        }),
      ],
      [statusPlayer({ playerId: 1, remaining: 1 })],
      99,
    );
    expect(rows[0].absence).toBe("本场停赛");
  });

  it("伤停/停赛都按 playerId 去重，并按 停赛 > 伤停 > 姓名 排序", () => {
    const rows = absenceRows(
      [
        injury({ playerId: 5, playerName: "张三" }),
        injury({ playerId: 5, playerName: "张三" }),
        injury({ playerId: 2, playerName: "李四" }),
      ],
      [
        statusPlayer({ playerId: 9, playerName: "王五", remaining: 2 }),
        statusPlayer({ playerId: 9, playerName: "王五", remaining: 2 }),
        statusPlayer({ playerId: 9, playerName: "王五", remaining: 0 }),
      ],
      99,
    );
    expect(rows.map((r) => r.playerId)).toEqual([9, 2, 5]);
  });
});

describe("absenceCounts", () => {
  it("chips 计数按 playerId 去重，只算 remaining>0 的停赛", () => {
    const counts = absenceCounts(
      [injury({ playerId: 1 }), injury({ playerId: 1 }), injury({ playerId: 2 })],
      [
        statusPlayer({ playerId: 1, remaining: 1 }),
        statusPlayer({ playerId: 3, remaining: 2 }),
        statusPlayer({ playerId: 3, remaining: 2 }),
        statusPlayer({ playerId: 4, remaining: 0 }),
      ],
    );
    expect(counts).toEqual({ injury: 2, suspension: 2 });
  });
});

describe("scheduleFilter", () => {
  const list = [
    match({ id: 1, side: "home", status: "finished" }),
    match({ id: 2, side: "away", status: "pending" }),
    match({ id: 3, side: "home", status: "pending", isBye: true }),
    match({ id: 4, side: "away", status: "live" }),
  ];

  it("主/客按 side，未踢 = pending 且非轮空", () => {
    expect(scheduleFilter(list, "home").map((m) => m.id)).toEqual([1, 3]);
    expect(scheduleFilter(list, "away").map((m) => m.id)).toEqual([2, 4]);
    expect(scheduleFilter(list, "upcoming").map((m) => m.id)).toEqual([2]);
  });

  it("全部返回副本，不改入参", () => {
    const all = scheduleFilter(list, "all");
    expect(all.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(all).not.toBe(list);
  });
});

describe("sortMatches", () => {
  it("kickoffWeek 升序、null 最后，同周再按 round/leg/id", () => {
    const sorted = sortMatches([
      match({ id: 5, kickoffWeek: null, round: 1 }),
      match({ id: 4, kickoffWeek: 3, round: 2, leg: 2 }),
      match({ id: 3, kickoffWeek: 3, round: 2, leg: 1 }),
      match({ id: 2, kickoffWeek: 3, round: 1 }),
      match({ id: 1, kickoffWeek: 1, round: 1 }),
    ]);
    expect(sorted.map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("matchupCountOf", () => {
  it("只算已完赛的同对手且排除当前场，返回次数 + 1", () => {
    const list = [
      match({ id: 1, status: "finished", opponent: { teamId: 7, name: "红队", logoUrl: null } }),
      match({ id: 2, status: "finished", opponent: { teamId: 7, name: "红队", logoUrl: null } }),
      match({ id: 3, status: "pending", opponent: { teamId: 7, name: "红队", logoUrl: null } }),
      match({ id: 4, status: "finished", opponent: { teamId: 8, name: "蓝队", logoUrl: null } }),
      match({ id: 5, status: "finished", opponent: { teamId: 7, name: "红队", logoUrl: null } }),
    ];
    expect(matchupCountOf(list, 7, 5)).toBe(3);
    expect(matchupCountOf(list, 9, 5)).toBe(1);
    expect(matchupCountOf(null, 7, 5)).toBe(1);
  });
});

describe("比分/点球/弃权文案", () => {
  it("比分为空显示破折号", () => {
    expect(matchScoreText(match({ id: 1, scoreFor: 2, scoreAgainst: 1 }))).toBe("2 – 1");
    expect(compactScoreText(match({ id: 1, scoreFor: 2, scoreAgainst: 1 }))).toBe("2–1");
    expect(matchScoreText(match({ id: 1 }))).toBe("—");
    expect(compactScoreText(match({ id: 1 }))).toBe("—");
  });

  it("点球仅在双方都有值时出现", () => {
    expect(matchPenText(match({ id: 1, penFor: 4, penAgainst: 3 }))).toBe("(点球 4–3)");
    expect(matchPenText(match({ id: 1, penFor: 4 }))).toBeNull();
  });

  it("弃权与双弃权", () => {
    expect(matchWalkoverText(match({ id: 1, walkoverSide: "home" }))).toBe("弃权");
    expect(matchWalkoverText(match({ id: 1, walkoverSide: "both" }))).toBe("双弃权");
    expect(matchWalkoverText(match({ id: 1 }))).toBeNull();
  });
});

describe("meetingsOf", () => {
  function h2h(partial: Partial<H2HDTO>): H2HDTO {
    return {
      home: { teamId: 2, teamName: "红队", logoUrl: null },
      away: { teamId: 1, teamName: "本队", logoUrl: null },
      overall: { played: 1, winsHome: 1, draws: 0, winsAway: 0, avgGoals: 2 },
      meetings: [],
      storylines: [],
      homeForm: [],
      awayForm: [],
      ranks: null,
      ...partial,
    } as H2HDTO;
  }

  const meeting = {
    matchId: 11,
    tournamentId: 1,
    tournamentName: "联赛",
    stageName: null,
    round: 3,
    leg: 1,
    dateLabel: "第 3 周",
    homeTeamId: 2,
    awayTeamId: 1,
    homeTeamName: "红队",
    awayTeamName: "本队",
    homeLogoUrl: null,
    awayLogoUrl: null,
    scoreHome: 1,
    scoreAway: 2,
    penHome: null,
    penAway: null,
    walkoverSide: null,
    winnerTeamId: null,
    isThisTournament: true,
  };

  it("本队为客队时换边比分/点球，winner null 记 D", () => {
    const rows = meetingsOf(
      h2h({
        meetings: [
          { ...meeting, penHome: 3, penAway: 4, winnerTeamId: null },
          { ...meeting, matchId: 12, winnerTeamId: 1, dateLabel: "" },
          { ...meeting, matchId: 13, winnerTeamId: 2 },
          { ...meeting, matchId: 14, winnerTeamId: 2 },
        ],
      }),
      1,
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      matchId: 11,
      result: "D",
      side: "away",
      scoreLabel: "2–1",
      penLabel: "(点球 4–3)",
      metaLabel: "联赛 · 第 3 轮",
      dateLabel: "第 3 周",
    });
    expect(rows[1].result).toBe("W");
    expect(rows[1].dateLabel).toBeNull();
    expect(rows[2].result).toBe("L");
  });

  it("历史场次按该场主客判断，不沿用当前场视角", () => {
    const rows = meetingsOf(
      h2h({
        meetings: [
          {
            ...meeting,
            homeTeamId: 1,
            awayTeamId: 2,
            homeTeamName: "本队",
            awayTeamName: "红队",
            scoreHome: 2,
            scoreAway: 1,
            winnerTeamId: 1,
          },
        ],
      }),
      1,
    );
    expect(rows[0]).toMatchObject({
      result: "W",
      side: "home",
      scoreLabel: "2–1",
      meName: "本队",
      oppName: "红队",
    });
  });

  it("无比分显示破折号，空 H2H 返回空数组", () => {
    const rows = meetingsOf(h2h({ meetings: [{ ...meeting, scoreHome: null, scoreAway: null }] }), 1);
    expect(rows[0].scoreLabel).toBe("—");
    expect(meetingsOf(null, 1)).toEqual([]);
    expect(meetingsOf(h2h({}), 1)).toEqual([]);
  });
});
