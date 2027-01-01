// 排名快照：migration 0052 的表结构与 worker/lib/standings.ts 的纯快照计算 buildRankSnapshotRows。
// 钉三件事：
//   1) 快照表列与唯一约束（tournament_id, stage_id, group_key, stage_round, entry_id）
//   2) 只生成从最小轮次起连续完整的轮次前缀；轮空场不阻塞，含未 finished 真实场次的轮次及其后不生成
//   3) 快照字段沿用现有计分规则：点球/双弃权/带入/扣分/h2h 截至该轮/按 kind 分桶
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, sqlAll } from "./d1";
import {
  buildRankSnapshotRows,
  scoreStandingMatches,
  type SnapshotEntryRow,
  type SnapshotMatchRow,
} from "../worker/lib/standings";
import { BYE_NOTE } from "../shared/matchNotes";

function entry(
  id: number,
  teamId: number,
  seed: number,
  groupId: number | null = null
): SnapshotEntryRow {
  return { id, team_id: teamId, group_id: groupId, seed };
}

function match(
  round: number,
  home: number | null,
  away: number | null,
  opts: Partial<SnapshotMatchRow> = {}
): SnapshotMatchRow {
  return {
    round,
    status: "finished",
    note: null,
    home_entry_id: home,
    away_entry_id: away,
    score_home: null,
    score_away: null,
    pen_home: null,
    pen_away: null,
    walkover_side: null,
    ...opts,
  };
}

function played(
  round: number,
  home: number,
  away: number,
  sh: number,
  sa: number,
  opts: Partial<SnapshotMatchRow> = {}
): SnapshotMatchRow {
  return match(round, home, away, { score_home: sh, score_away: sa, ...opts });
}

describe("排名快照：migration 与轮次前缀", () => {
  it("migration 0052 建立快照表与唯一约束", () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const cols = sqlAll<{ name: string }>(sqlite, "PRAGMA table_info(standing_rank_snapshot)")
      .map((c) => c.name)
      .sort();
    expect(cols).toEqual(
      [
        "id",
        "tournament_id",
        "stage_id",
        "group_key",
        "stage_round",
        "entry_id",
        "team_id",
        "rank",
        "played",
        "won",
        "drawn",
        "lost",
        "goals_for",
        "goals_against",
        "pts",
        "points_deducted",
      ].sort()
    );

    const iso = "2026-02-01T00:00:00Z";
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(1, "超管", "", "x", "superadmin", 0, 0);
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(10, "甲队", iso);
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
      )
      .run(8, "联赛", "round_robin", iso);
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, ?, ?, ?)")
      .run(80, 8, "round_robin", 1);
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)")
      .run(600, 8, 10, 1);

    const insertSnapshot = () =>
      sqlite
        .prepare(
          `INSERT INTO standing_rank_snapshot
             (tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
              rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(8, 80, 0, 1, 600, 10, 1, 0, 0, 0, 0, 0, 0, 0, 0);
    insertSnapshot();
    expect(insertSnapshot).toThrow(/UNIQUE constraint failed/i);
  });

  it("只生成连续完整轮次前缀，忽略轮空 pending", () => {
    const entries = [
      entry(600, 10, 1),
      entry(601, 11, 2),
      entry(602, 12, 3),
      entry(603, 13, 4),
    ];
    const matches: SnapshotMatchRow[] = [
      played(1, 600, 601, 2, 0),
      played(1, 602, 603, 1, 0),
      played(2, 600, 602, 0, 1),
      played(2, 601, 603, 1, 0),
      match(3, 600, null, { note: BYE_NOTE, status: "pending" }),
    ];

    const rows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
    });

    expect(
      rows
        .filter((r) => r.stageRound === 1)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [600, 1],
      [602, 2],
      [603, 3],
      [601, 4],
    ]);
    expect(
      rows
        .filter((r) => r.stageRound === 2)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [602, 1],
      [600, 2],
      [601, 3],
      [603, 4],
    ]);
    expect(rows.every((r) => r.stageRound <= 2)).toBe(true);
    expect(rows.filter((r) => r.stageRound === 1)).toHaveLength(4);
    expect(rows.filter((r) => r.stageRound === 2)).toHaveLength(4);
    expect(rows.find((r) => r.stageRound === 1 && r.entryId === 600)).toEqual({
      stageId: 80,
      groupKey: 0,
      stageRound: 1,
      entryId: 600,
      teamId: 10,
      rank: 1,
      played: 1,
      won: 1,
      drawn: 0,
      lost: 0,
      goalsFor: 2,
      goalsAgainst: 0,
      pts: 3,
      pointsDeducted: 0,
    });
  });

  it("某轮含 pending 真实场次时该轮及后续不生成；轮内轮空不阻塞", () => {
    const entries = [
      entry(600, 10, 1),
      entry(601, 11, 2),
      entry(602, 12, 3),
      entry(603, 13, 4),
    ];
    const baseMatches: SnapshotMatchRow[] = [
      played(1, 600, 601, 2, 0),
      played(1, 602, 603, 1, 0),
      played(2, 600, 602, 0, 1),
      played(2, 601, 603, 1, 0),
      match(3, 600, null, { note: BYE_NOTE, status: "pending" }),
    ];
    const build = (matches: SnapshotMatchRow[]) =>
      buildRankSnapshotRows({
        stageId: 80,
        kind: "round_robin",
        entries,
        matches,
        carry: null,
        deducts: new Map(),
        chain: ["gd", "gf", "h2h"],
      });

    // 首轮就有未完成真实场次 → 一个完整轮次都没有
    expect(build([match(1, 600, 601, { status: "pending" })])).toEqual([]);

    const withLive = baseMatches.map((m) =>
      m.round === 2 && m.home_entry_id === 601 ? { ...m, status: "live" } : m
    );
    let rows = build(withLive);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.stageRound === 1)).toBe(true);

    const withRound3 = [
      ...baseMatches,
      played(3, 603, 602, 0, 0),
    ];
    rows = build(withRound3);
    expect(rows).toHaveLength(12);
    expect(rows.filter((r) => r.stageRound === 3)).toHaveLength(4);
    const ptsOf = (round: number, entryId: number) =>
      rows.find((r) => r.stageRound === round && r.entryId === entryId)!.pts;
    expect(ptsOf(3, 602)).toBe(ptsOf(2, 602) + 1);
    expect(ptsOf(3, 603)).toBe(ptsOf(2, 603) + 1);

    const withRound4 = [...withRound3, match(4, 600, 601, { status: "pending" })];
    rows = build(withRound4);
    expect(rows).toHaveLength(12);
    expect(rows.every((r) => r.stageRound <= 3)).toBe(true);
  });

  it("参赛集外场次不参与轮次完整性判断（不会阻塞快照，与 standing 计分口径一致）", () => {
    const entries = [entry(600, 10, 1), entry(601, 11, 2), entry(602, 12, 3)];
    const matches: SnapshotMatchRow[] = [
      played(1, 600, 601, 2, 0),
      played(1, 601, 602, 1, 0),
      // 双方都不在参赛集：即使 pending 也不阻塞第 1 轮
      match(1, 700, 701, { status: "pending" }),
      played(2, 600, 602, 0, 1),
      // 只有一方在参赛集：同样不计入真实场次完整性
      match(2, 600, 700, { status: "pending" }),
      match(3, 700, 701, { status: "pending" }),
    ];
    const rows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
    });
    expect(rows).toHaveLength(6);
    expect([...new Set(rows.map((r) => r.stageRound))].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(
      rows
        .filter((r) => r.stageRound === 1)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [600, 1],
      [601, 2],
      [602, 3],
    ]);
    expect(
      rows
        .filter((r) => r.stageRound === 2)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [600, 1],
      [602, 2],
      [601, 3],
    ]);
  });
});

describe("排名快照：计分、带入、扣分、同分链与分组", () => {
  it("双弃权/点球/带入/扣分按现有规则写进快照字段", () => {
    const entries = [entry(600, 10, 1), entry(601, 11, 2)];

    // 点球决胜：1-1（点球 4-3）→ 双方记平，点胜 2 分、点负 1 分
    const penMatches = [played(1, 600, 601, 1, 1, { pen_home: 4, pen_away: 3 })];
    const penRows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches: penMatches,
      carry: null,
      deducts: new Map(),
      chain: [],
    });
    expect(penRows.find((r) => r.entryId === 600)).toMatchObject({ drawn: 1, pts: 2, rank: 1 });
    expect(penRows.find((r) => r.entryId === 601)).toMatchObject({ drawn: 1, pts: 1, rank: 2 });
    const scored = scoreStandingMatches([600, 601], penMatches);
    expect(scored.get(600)).toMatchObject({ drawn: 1, pts: 2, penWon: 1, penLost: 0 });
    expect(scored.get(601)).toMatchObject({ drawn: 1, pts: 1, penWon: 0, penLost: 1 });

    // 双弃权：各记一负，0 分，不计进失球（即使录了 3-0）
    const bothRows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches: [played(1, 600, 601, 3, 0, { walkover_side: "both" })],
      carry: null,
      deducts: new Map(),
      chain: [],
    });
    expect(bothRows.find((r) => r.entryId === 600)).toMatchObject({
      played: 1,
      lost: 1,
      goalsFor: 0,
      goalsAgainst: 0,
      pts: 0,
    });
    expect(bothRows.find((r) => r.entryId === 601)).toMatchObject({
      played: 1,
      lost: 1,
      goalsFor: 0,
      goalsAgainst: 0,
      pts: 0,
    });

    // 带入（record 模式叠战绩）+ 扣分
    const carryRows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches: [played(1, 600, 601, 1, 0)],
      carry: {
        mode: "record",
        carriedByEntry: new Map([
          [600, { pts: 10, played: 2, won: 2, drawn: 0, lost: 0, gf: 4, ga: 1 }],
        ]),
      },
      deducts: new Map([[601, 2]]),
      chain: [],
    });
    expect(carryRows.find((r) => r.entryId === 600)).toEqual({
      stageId: 80,
      groupKey: 0,
      stageRound: 1,
      entryId: 600,
      teamId: 10,
      rank: 1,
      played: 3,
      won: 3,
      drawn: 0,
      lost: 0,
      goalsFor: 5,
      goalsAgainst: 1,
      pts: 13,
      pointsDeducted: 0,
    });
    expect(carryRows.find((r) => r.entryId === 601)).toEqual({
      stageId: 80,
      groupKey: 0,
      stageRound: 1,
      entryId: 601,
      teamId: 11,
      rank: 2,
      played: 1,
      won: 0,
      drawn: 0,
      lost: 1,
      goalsFor: 0,
      goalsAgainst: 1,
      pts: -2,
      pointsDeducted: 2,
    });
  });

  it("h2h 排名按截至该轮的交锋计算", () => {
    const entries = [entry(600, 10, 1), entry(601, 11, 2), entry(602, 12, 3)];
    const build = (matches: SnapshotMatchRow[], chain: ("gd" | "gf" | "h2h")[]) =>
      buildRankSnapshotRows({
        stageId: 80,
        kind: "round_robin",
        entries,
        matches,
        carry: null,
        deducts: new Map(),
        chain,
      });
    const round = (rows: ReturnType<typeof build>, r: number) =>
      rows.filter((row) => row.stageRound === r).map((row) => [row.entryId, row.rank]);

    const matches: SnapshotMatchRow[] = [
      played(1, 601, 600, 1, 0),
      match(1, 602, null, { note: BYE_NOTE, status: "pending" }),
      played(2, 600, 602, 1, 0),
      match(2, 601, null, { note: BYE_NOTE, status: "pending" }),
      played(3, 600, 601, 1, 0),
    ];

    const rows = build(matches, ["h2h"]);
    expect(round(rows, 1)).toEqual([
      [601, 1],
      [600, 2],
      [602, 3],
    ]);
    // 截至第 2 轮 601/600 同积 3 分：h2h 小循环 601 胜 600 → 601 排前。
    // 若漏掉 h2h（或传空 h2hRows）会按 seed 变 600 在前；
    // 若误用全阶段交锋（R3 600 1-0 601），h2h 变 1-1 咬平，也会掉回 seed 600 在前。
    expect(round(rows, 2)).toEqual([
      [601, 1],
      [600, 2],
      [602, 3],
    ]);
    expect(round(rows, 3)).toEqual([
      [600, 1],
      [601, 2],
      [602, 3],
    ]);

    // chain=[]（["none"] 已归一）时第 2 轮按 seed：600 rank1、601 rank2
    const noChain = build(matches, []);
    expect(round(noChain, 2)).toEqual([
      [600, 1],
      [601, 2],
      [602, 3],
    ]);
  });

  it("group 按 group_key 分桶，round_robin 强制 group_key=0", () => {
    const entries = [
      entry(600, 10, 1, 900),
      entry(601, 11, 2, 900),
      entry(602, 12, 3, 901),
    ];
    const matches = [played(1, 600, 602, 1, 0)];

    const groupRows = buildRankSnapshotRows({
      stageId: 81,
      kind: "group",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
    });
    const g900 = groupRows.filter((r) => r.groupKey === 900);
    const g901 = groupRows.filter((r) => r.groupKey === 901);
    expect(g900.map((r) => [r.entryId, r.rank])).toEqual([
      [600, 1],
      [601, 2],
    ]);
    expect(g901.map((r) => [r.entryId, r.rank])).toEqual([[602, 1]]);

    const rrRows = buildRankSnapshotRows({
      stageId: 81,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
    });
    expect(rrRows.every((r) => r.groupKey === 0)).toBe(true);
    expect(rrRows.map((r) => [r.entryId, r.rank])).toEqual([
      [600, 1],
      [601, 2],
      [602, 3],
    ]);
  });
});

describe("排名快照：公平竞赛积分", () => {
  it("逐轮累计牌事件：round1 靠公平竞赛领先、round2 被反超；快照不新增列", () => {
    const entries = [entry(600, 10, 1), entry(601, 11, 2)];
    const matches = [played(1, 600, 601, 0, 0), played(2, 600, 601, 0, 0)];
    const cardEvents = [
      { matchId: 1, round: 1, entryId: 600, playerId: 1, type: "yellow" },
      { matchId: 2, round: 2, entryId: 601, playerId: 2, type: "red" },
    ];
    const build = (events?: typeof cardEvents) =>
      buildRankSnapshotRows({
        stageId: 80,
        kind: "round_robin",
        entries,
        matches,
        carry: null,
        deducts: new Map(),
        chain: ["gd", "gf", "h2h"],
        cardEvents: events,
      });

    const rows = build(cardEvents);
    expect(
      rows
        .filter((r) => r.stageRound === 1)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [601, 1],
      [600, 2],
    ]);
    expect(
      rows
        .filter((r) => r.stageRound === 2)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [600, 1],
      [601, 2],
    ]);
    // 快照行字段与旧口径完全一致（fairPlay 只影响 rank，不落列）
    expect(rows.find((r) => r.stageRound === 1 && r.entryId === 600)).toEqual({
      stageId: 80,
      groupKey: 0,
      stageRound: 1,
      entryId: 600,
      teamId: 10,
      rank: 2,
      played: 1,
      won: 0,
      drawn: 1,
      lost: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      pts: 1,
      pointsDeducted: 0,
    });

    // 不传 cardEvents：fairPlay 全 0，保持原种子位排序
    const noCards = build(undefined);
    expect(
      noCards
        .filter((r) => r.stageRound === 1)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [600, 1],
      [601, 2],
    ]);
    expect(
      noCards
        .filter((r) => r.stageRound === 2)
        .map((r) => [r.entryId, r.rank])
    ).toEqual([
      [600, 1],
      [601, 2],
    ]);
  });
});
