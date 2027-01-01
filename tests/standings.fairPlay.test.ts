// 公平竞赛积分排序与快照（Task 2）：
//   - sortStandRows：同分链完全咬平时 fairPlay 低者靠前，位于 seed 之前；h2h 块内 h2h 咬平后才看 fairPlay
//   - buildRankSnapshotRows：逐轮累计牌事件，snapshot 只影响排序不新增列
//   - 无 cardEvents / fairPlay 缺省时保持原排序与快照结果（向后兼容）
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1 } from "./d1";
import {
  buildRankSnapshotRows,
  sortStandRows,
  type FinishedMatchRow,
  type SnapshotEntryRow,
  type SnapshotMatchRow,
  type StandRow,
} from "../worker/lib/standings";
import { fairPlayFromConfigJson, getFairPlayCoeffs } from "../worker/lib/fairPlay";
import type { FairPlayCardEvent } from "../shared/fairPlay";

function stand(partial: Partial<StandRow> & { entryId: number; seed: number }): StandRow {
  return {
    teamId: partial.entryId,
    teamName: "",
    teamLogoUrl: null,
    groupId: null,
    played: 0,
    won: 0,
    drawn: 0,
    lost: 0,
    goalsFor: 0,
    goalsAgainst: 0,
    penWon: 0,
    penLost: 0,
    pts: 0,
    pointsDeducted: 0,
    carriedPts: 0,
    fairPlay: 0,
    rank: 0,
    ...partial,
  };
}

const NO_MATCHES: FinishedMatchRow[] = [];

describe("公平竞赛：sortStandRows", () => {
  it("同 pts/gd/gf 时 fairPlay 低者排前（种子位更差的也能反超）", () => {
    const rows = [
      stand({ entryId: 600, seed: 1, pts: 3, goalsFor: 1, goalsAgainst: 0, fairPlay: 4 }),
      stand({ entryId: 601, seed: 2, pts: 3, goalsFor: 1, goalsAgainst: 0, fairPlay: 2 }),
    ];
    sortStandRows(rows, ["gd", "gf", "h2h"], NO_MATCHES);
    expect(rows.map((r) => [r.entryId, r.rank])).toEqual([
      [601, 1],
      [600, 2],
    ]);

    // fairPlay 也相同 → 仍按种子位兜底
    rows[0].fairPlay = 2;
    rows[1].fairPlay = 2;
    sortStandRows(rows, ["gd", "gf", "h2h"], NO_MATCHES);
    expect(rows.map((r) => r.entryId)).toEqual([600, 601]);
  });

  it("chain=[] 时 pts → fairPlay → seed", () => {
    const rows = [
      stand({ entryId: 600, seed: 1, pts: 1, fairPlay: 3 }),
      stand({ entryId: 601, seed: 2, pts: 1, fairPlay: 1 }),
      stand({ entryId: 602, seed: 3, pts: 1, fairPlay: 1 }),
      stand({ entryId: 603, seed: 4, pts: 2, fairPlay: 9 }),
    ];
    sortStandRows(rows, [], NO_MATCHES);
    expect(rows.map((r) => r.entryId)).toEqual([603, 601, 602, 600]);
  });

  it("h2h 块内 h2h 相同由 fairPlay 决胜；h2h 胜者优先于 fairPlay", () => {
    const draw: FinishedMatchRow = {
      home_entry_id: 600,
      away_entry_id: 601,
      score_home: 1,
      score_away: 1,
      pen_home: null,
      pen_away: null,
      walkover_side: null,
    };
    // 1-1 平局：两队 pts/gd/gf 全同，h2h 也完全相同 → fairPlay 低者 601 排前
    const tied = [
      stand({ entryId: 600, seed: 1, pts: 1, goalsFor: 1, goalsAgainst: 1, fairPlay: 5 }),
      stand({ entryId: 601, seed: 2, pts: 1, goalsFor: 1, goalsAgainst: 1, fairPlay: 1 }),
    ];
    sortStandRows(tied, ["gd", "gf", "h2h"], [draw]);
    expect(tied.map((r) => r.entryId)).toEqual([601, 600]);

    // 601 直接对话取胜（h2h 占优）→ 即使 601 fairPlay 更高也排前
    const win: FinishedMatchRow = {
      home_entry_id: 601,
      away_entry_id: 600,
      score_home: 2,
      score_away: 0,
      pen_home: null,
      pen_away: null,
      walkover_side: null,
    };
    const h2hWins = [
      stand({
        entryId: 600,
        seed: 1,
        pts: 3,
        goalsFor: 2,
        goalsAgainst: 2,
        fairPlay: 0,
      }),
      stand({
        entryId: 601,
        seed: 2,
        pts: 3,
        goalsFor: 2,
        goalsAgainst: 2,
        fairPlay: 9,
      }),
    ];
    sortStandRows(h2hWins, ["gd", "gf", "h2h"], [win]);
    expect(h2hWins.map((r) => r.entryId)).toEqual([601, 600]);
  });

  it("无 fairPlay / fairPlay=0 时与原排序一致", () => {
    const legacy = [
      { ...stand({ entryId: 601, seed: 2, pts: 3, goalsFor: 1, goalsAgainst: 0 }), fairPlay: undefined },
      { ...stand({ entryId: 600, seed: 1, pts: 3, goalsFor: 1, goalsAgainst: 0 }), fairPlay: undefined },
    ] as unknown as StandRow[];
    sortStandRows(legacy, ["gd", "gf"], NO_MATCHES);
    expect(legacy.map((r) => r.entryId)).toEqual([600, 601]);
  });
});

function entry(id: number, teamId: number, seed: number): SnapshotEntryRow {
  return { id, team_id: teamId, group_id: null, seed };
}

function played(round: number, home: number, away: number, sh: number, sa: number): SnapshotMatchRow {
  return {
    round,
    status: "finished",
    note: null,
    home_entry_id: home,
    away_entry_id: away,
    score_home: sh,
    score_away: sa,
    pen_home: null,
    pen_away: null,
    walkover_side: null,
  };
}

describe("公平竞赛：buildRankSnapshotRows", () => {
  const entries = [entry(600, 10, 1), entry(601, 11, 2)];
  const matches = [played(1, 600, 601, 0, 0), played(2, 600, 601, 0, 0)];
  const cardEvents: FairPlayCardEvent[] = [
    { matchId: 1, round: 1, entryId: 600, playerId: 1, type: "yellow" },
    { matchId: 2, round: 2, entryId: 601, playerId: 2, type: "red" },
  ];

  it("按截至该轮累计牌事件计算 fairPlay：round1 领先、round2 被反超", () => {
    const rows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
      cardEvents,
    });
    const ranks = (round: number) =>
      rows
        .filter((r) => r.stageRound === round)
        .map((r) => [r.entryId, r.rank]);
    // round1：600 黄牌 fp=1，601 无牌 fp=0 → 601 排前
    expect(ranks(1)).toEqual([
      [601, 1],
      [600, 2],
    ]);
    // round2：601 红牌 fp=2，600 仍 fp=1 → 600 反超排前
    expect(ranks(2)).toEqual([
      [600, 1],
      [601, 2],
    ]);
  });

  it("不传 cardEvents 时所有 fairPlay=0，与旧快照结果一致", () => {
    const rows = buildRankSnapshotRows({
      stageId: 80,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
    });
    const ranks = (round: number) =>
      rows
        .filter((r) => r.stageRound === round)
        .map((r) => [r.entryId, r.rank]);
    expect(ranks(1)).toEqual([
      [600, 1],
      [601, 2],
    ]);
    expect(ranks(2)).toEqual([
      [600, 1],
      [601, 2],
    ]);
  });

  it("fairPlayCoeffs 改变逐轮排序（默认黄1红2 vs 自定义黄5红1）", () => {
    const round1Cards: FairPlayCardEvent[] = [
      { matchId: 1, round: 1, entryId: 600, playerId: 1, type: "yellow" },
      { matchId: 1, round: 1, entryId: 601, playerId: 2, type: "red" },
    ];
    const round1Match = [played(1, 600, 601, 0, 0)];
    const rankOf = (coeffs?: { yellow: number; red: number }) => {
      const rows = buildRankSnapshotRows({
        stageId: 80,
        kind: "round_robin",
        entries,
        matches: round1Match,
        carry: null,
        deducts: new Map(),
        chain: ["gd", "gf"],
        cardEvents: round1Cards,
        fairPlayCoeffs: coeffs,
      });
      return rows.map((r) => r.entryId);
    };
    // 默认：600 黄=1 < 601 红=2 → 600 第一
    expect(rankOf()).toEqual([600, 601]);
    // 自定义 yellow=5, red=1：601 红=1 < 600 黄=5 → 601 第一
    expect(rankOf({ yellow: 5, red: 1 })).toEqual([601, 600]);
  });
});

describe("公平竞赛：worker/lib/fairPlay 配置读取", () => {
  it("fairPlayFromConfigJson 容错归一化 tournament.config_json.fairPlay", () => {
    expect(fairPlayFromConfigJson(null)).toEqual({ yellow: 1, red: 2 });
    expect(fairPlayFromConfigJson("{bad json")).toEqual({ yellow: 1, red: 2 });
    expect(fairPlayFromConfigJson("{}")).toEqual({ yellow: 1, red: 2 });
    expect(fairPlayFromConfigJson(JSON.stringify({ fairPlay: { yellow: 3, red: 4 } }))).toEqual({
      yellow: 3,
      red: 4,
    });
    // 非法/越界逐项回退默认
    expect(fairPlayFromConfigJson(JSON.stringify({ fairPlay: { yellow: 5 } }))).toEqual({
      yellow: 5,
      red: 2,
    });
    expect(fairPlayFromConfigJson(JSON.stringify({ fairPlay: { yellow: -1, red: 100 } }))).toEqual({
      yellow: 1,
      red: 2,
    });
  });

  it("getFairPlayCoeffs 读赛事配置；缺失回退默认", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(1, "超管", "", "x", "superadmin", 0, 0);
    const iso = "2026-02-01T00:00:00Z";
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, config_json) VALUES (?, 1, ?, 'round_robin', 'running', 1, ?, ?)"
      )
      .run(8, "联赛", iso, JSON.stringify({ fairPlay: { yellow: 2, red: 3 } }));
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, config_json) VALUES (?, 1, ?, 'round_robin', 'running', 1, ?, ?)"
      )
      .run(9, "杯赛", iso, "{}");
    const db = createTestD1(sqlite);
    expect(await getFairPlayCoeffs(db, 8)).toEqual({ yellow: 2, red: 3 });
    expect(await getFairPlayCoeffs(db, 9)).toEqual({ yellow: 1, red: 2 });
    expect(await getFairPlayCoeffs(db, 999)).toEqual({ yellow: 1, red: 2 });
  });
});
