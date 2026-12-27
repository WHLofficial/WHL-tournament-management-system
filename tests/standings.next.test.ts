// 积分榜末列「下轮」：worker/lib/standings.ts 的 attachNextOpponents / overlayNextOnStandingsBody。
// 钉七件事：
//   1) 下一场只认本阶段 pending 且非轮空；阶段内排序 kickoff_week(NULL 最后) → day → time → round → leg → id
//   2) 每个 entry 在本阶段只取首场；对手 team 信息来自对侧 entry 的 team，logo 走 mediaUrl
//   3) 对手 entry/team 未定 → nextOpponent === null；首次占位后不被后面的场次覆盖
//   4) live 不产生 nextOpponent 但让阶段 finished=false；轮空不产生下一场也不让阶段未完成；
//      live 在前、后面还有 pending 时下一场取后面的 pending
//   5) 淘汰赛/资格赛的 pending/live 不参与 finished 与下一场
//   6) 不同非淘汰赛阶段各自取本阶段下一场，不跨阶段串场；查询计划以 stage 为外循环
//   7) overlay 保留 rankZones/tiebreakers 等字段；非法 JSON / 顶层非对象 / standings 或其元素结构畸形返回 null
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, sqlAll } from "./d1";
import {
  NEXT_OPPONENTS_SQL,
  attachNextOpponents,
  overlayNextOnStandingsBody,
} from "../worker/lib/standings";
import { BYE_NOTE } from "../shared/matchNotes";
import type { StageStandingDTO, StandingRowDTO } from "../shared/types";

const ISO = "2026-01-01T00:00:00Z";

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);

  for (const [id, name, logo] of [
    [10, "甲队", "logo-a.png"],
    [11, "乙队", null],
    [12, "丙队", "logo-c.webp"],
    [13, "丁队", "logo-d.png"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, logo_key, created_at) VALUES (?, 1, ?, ?, ?)")
      .run(id, name, logo, ISO);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
    )
    .run(30, "测试赛事", "round_robin", ISO);
  for (const [id, kind, sort, name] of [
    [300, "group", 1, "小组赛"],
    [301, "round_robin", 2, "排名赛"],
    [302, "elim", 3, "淘汰赛"],
    [303, "qualifier", 4, "资格赛"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, 30, ?, ?, ?)")
      .run(id, kind, sort, name);
  }
  for (const [id, team, seed] of [
    [400, 10, 1],
    [401, 11, 2],
    [402, 12, 3],
    [403, 13, 4],
  ] as const) {
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 30, ?, ?)")
      .run(id, team, seed);
  }
  return { sqlite, db: createTestD1(sqlite) };
}

type MatchSeed = {
  id: number;
  stage?: number;
  round?: number;
  slot?: number;
  leg?: number | null;
  home?: number | null;
  away?: number | null;
  status?: "pending" | "live" | "finished";
  note?: string | null;
  week?: number | null;
  day?: number | null;
  time?: string | null;
};

function addMatch(sqlite: DatabaseSync, m: MatchSeed) {
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id,
                          status, note, kickoff_week, kickoff_day, kickoff_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      m.id,
      m.stage ?? 300,
      m.round ?? 1,
      m.slot ?? 1,
      m.leg ?? null,
      m.home ?? null,
      m.away ?? null,
      m.status ?? "pending",
      m.note ?? null,
      m.week ?? null,
      m.day ?? null,
      m.time ?? null
    );
}

const TEAMS: Record<number, [number, string]> = {
  400: [10, "甲队"],
  401: [11, "乙队"],
  402: [12, "丙队"],
  403: [13, "丁队"],
};

function mkRow(entryId: number): StandingRowDTO {
  const [teamId, teamName] = TEAMS[entryId];
  return {
    entryId,
    teamId,
    teamName,
    teamLogoUrl: null,
    seed: entryId - 399,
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
    rank: 1,
  };
}

function mkStandings(stageIds: number[] = [300, 301]): StageStandingDTO[] {
  return stageIds.map((stageId, i) => ({
    stageId,
    kind: stageId === 300 ? "group" : "round_robin",
    name: null,
    sortOrder: i + 1,
    carry: null,
    groups: [
      {
        groupId: null,
        name: "",
        rows: [400, 401, 402, 403].map(mkRow),
      },
    ],
  }));
}

const rowOf = (st: StageStandingDTO, entryId: number) =>
  st.groups.flatMap((g) => g.rows).find((r) => r.entryId === entryId)!;

const nextOf = (st: StageStandingDTO, entryId: number) => rowOf(st, entryId).nextOpponent;

describe("attachNextOpponents：下一场排序", () => {
  it("kickoff_week（NULL 最后）→ kickoff_day → kickoff_time 选首场，同 entry 多场只取第一场", async () => {
    const { db, sqlite } = freshEnv();
    // 400 候选：500(week NULL) / 501(week2 d5 20:00) / 504(week2 d5 18:00) → 504
    addMatch(sqlite, { id: 500, stage: 300, round: 1, slot: 1, home: 400, away: 401, week: null, day: 1, time: "00:00" });
    addMatch(sqlite, { id: 501, stage: 300, round: 1, slot: 2, home: 400, away: 402, week: 2, day: 5, time: "20:00" });
    // 401 候选：500(week NULL) / 502(week1 d3) → 502
    addMatch(sqlite, { id: 502, stage: 300, round: 1, slot: 3, home: 403, away: 401, week: 1, day: 3, time: "12:00" });
    // 402 候选：501(week2 d5) / 503(week2 d4) → 503
    addMatch(sqlite, { id: 503, stage: 300, round: 1, slot: 4, home: 402, away: 403, week: 2, day: 4, time: "08:00" });
    addMatch(sqlite, { id: 504, stage: 300, round: 1, slot: 5, home: 400, away: 403, week: 2, day: 5, time: "18:00" });

    const standings = mkStandings([300]);
    await attachNextOpponents(db, 30, standings);
    const st = standings[0];
    expect(nextOf(st, 400)).toEqual({ teamId: 13, teamName: "丁队", teamLogoUrl: "/api/media/logo-d.png" });
    expect(nextOf(st, 401)).toEqual({ teamId: 13, teamName: "丁队", teamLogoUrl: "/api/media/logo-d.png" });
    expect(nextOf(st, 402)).toEqual({ teamId: 13, teamName: "丁队", teamLogoUrl: "/api/media/logo-d.png" });
    expect(nextOf(st, 403)).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
    expect(st.finished).toBe(false);
  });

  it("kickoff 全空时阶段内按 round：各阶段只看本阶段比赛，不跨阶段串场", async () => {
    const { db, sqlite } = freshEnv();
    // 阶段 300：601 r5 400 vs 402 → 400→402、402→400；401/403 在本阶段无比赛
    addMatch(sqlite, { id: 601, stage: 300, round: 5, slot: 1, home: 400, away: 402 });
    // 阶段 301：600 r1 400 vs 401 先占位；603 r2 401 vs 403 不覆盖 401 的首场，403→401
    addMatch(sqlite, { id: 600, stage: 301, round: 1, slot: 1, home: 400, away: 401 });
    addMatch(sqlite, { id: 603, stage: 301, round: 2, slot: 1, home: 401, away: 403 });

    const standings = mkStandings([300, 301]);
    await attachNextOpponents(db, 30, standings);
    const s300 = standings[0];
    const s301 = standings[1];
    expect(nextOf(s300, 400)).toEqual({ teamId: 12, teamName: "丙队", teamLogoUrl: "/api/media/logo-c.webp" });
    expect(nextOf(s300, 402)).toEqual({ teamId: 10, teamName: "甲队", teamLogoUrl: "/api/media/logo-a.png" });
    // 修复前 401/403 会串到阶段 301 的对手
    expect(nextOf(s300, 401)).toBeNull();
    expect(nextOf(s300, 403)).toBeNull();
    expect(nextOf(s301, 400)).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
    expect(nextOf(s301, 401)).toEqual({ teamId: 10, teamName: "甲队", teamLogoUrl: "/api/media/logo-a.png" });
    expect(nextOf(s301, 403)).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
  });

  it("不同非淘汰赛阶段各自取本阶段下一场，不跨阶段串场", async () => {
    const { db, sqlite } = freshEnv();
    // 同一个 entry 400 在两个阶段各有 pending 比赛：各自取所在阶段的对手
    addMatch(sqlite, { id: 650, stage: 300, round: 1, slot: 1, home: 400, away: 401, week: 1, day: 1 });
    addMatch(sqlite, { id: 651, stage: 301, round: 1, slot: 1, home: 400, away: 402, week: 1, day: 1 });

    const standings = mkStandings([300, 301]);
    await attachNextOpponents(db, 30, standings);
    const s300 = standings[0];
    const s301 = standings[1];
    expect(nextOf(s300, 400)).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
    expect(nextOf(s300, 401)).toEqual({ teamId: 10, teamName: "甲队", teamLogoUrl: "/api/media/logo-a.png" });
    expect(nextOf(s300, 402)).toBeNull();
    expect(nextOf(s301, 400)).toEqual({ teamId: 12, teamName: "丙队", teamLogoUrl: "/api/media/logo-c.webp" });
    expect(nextOf(s301, 402)).toEqual({ teamId: 10, teamName: "甲队", teamLogoUrl: "/api/media/logo-a.png" });
    expect(nextOf(s301, 401)).toBeNull();
    expect(standings[0].finished).toBe(false);
    expect(standings[1].finished).toBe(false);
  });

  it("同阶段同轮按 leg，再按 id", async () => {
    const { db, sqlite } = freshEnv();
    // 400：leg2(610) vs leg1(611) → leg1 优先
    addMatch(sqlite, { id: 610, stage: 300, round: 2, slot: 1, leg: 2, home: 400, away: 401 });
    addMatch(sqlite, { id: 611, stage: 300, round: 2, slot: 1, leg: 1, home: 400, away: 402 });
    // 403：同阶段同轮同 leg 两场（slot 不同不参与排序）→ id 小的 612 优先
    addMatch(sqlite, { id: 613, stage: 300, round: 3, slot: 2, leg: 1, home: 403, away: 402 });
    addMatch(sqlite, { id: 612, stage: 300, round: 3, slot: 1, leg: 1, home: 403, away: 401 });

    const standings = mkStandings([300]);
    await attachNextOpponents(db, 30, standings);
    const st = standings[0];
    expect(nextOf(st, 400)).toEqual({ teamId: 12, teamName: "丙队", teamLogoUrl: "/api/media/logo-c.webp" });
    expect(nextOf(st, 403)).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
  });
});

describe("attachNextOpponents：查询计划", () => {
  it("以 stage 为外循环：先 idx_stage_tournament 再 idx_match_stage_tree，不扫全局 idx_match_status", () => {
    const { sqlite } = freshEnv();
    const plan = sqlAll<{ detail: string }>(sqlite, `EXPLAIN QUERY PLAN ${NEXT_OPPONENTS_SQL}`)
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("SEARCH s USING INDEX idx_stage_tournament");
    expect(plan).toContain("SEARCH m USING INDEX idx_match_stage_tree");
    expect(plan).not.toContain("idx_match_status");
  });
});

describe("attachNextOpponents：对手信息与未定队", () => {
  it("双方各自拿到对方 team 的 teamId/teamName/teamLogoUrl（logo 空则 null）", async () => {
    const { db, sqlite } = freshEnv();
    addMatch(sqlite, { id: 620, stage: 300, round: 1, slot: 1, home: 400, away: 401 });
    const standings = mkStandings([300]);
    await attachNextOpponents(db, 30, standings);
    // 400(甲队 有徽) 的对手 = 401(乙队 无徽)
    expect(nextOf(standings[0], 400)).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
    // 401(乙队) 的对手 = 400(甲队 有徽)
    expect(nextOf(standings[0], 401)).toEqual({ teamId: 10, teamName: "甲队", teamLogoUrl: "/api/media/logo-a.png" });
    // 没比赛的队显式 null
    expect(nextOf(standings[0], 402)).toBeNull();
    expect(rowOf(standings[0], 402).nextOpponent).toBeNull();
  });

  it("对手 entry 未定 → nextOpponent null；首次占位后后续场次不覆盖", async () => {
    const { db, sqlite } = freshEnv();
    // 402 首场（r2）客位未定 → null；后面 r3 有明确对手也不覆盖
    addMatch(sqlite, { id: 621, stage: 300, round: 2, slot: 1, home: 402, away: null });
    addMatch(sqlite, { id: 623, stage: 300, round: 3, slot: 1, home: 402, away: 400 });
    // 403 首场（r2）主位未定 → null
    addMatch(sqlite, { id: 622, stage: 300, round: 2, slot: 2, home: null, away: 403 });

    const standings = mkStandings([300]);
    await attachNextOpponents(db, 30, standings);
    expect(nextOf(standings[0], 402)).toBeNull();
    expect(nextOf(standings[0], 403)).toBeNull();
  });

  it("对手 entry 存在但 team 缺失（孤儿 entry）→ nextOpponent null", async () => {
    const { db, sqlite } = freshEnv();
    sqlite.exec("PRAGMA foreign_keys = OFF");
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (499, 30, 999, 9)")
      .run();
    sqlite.exec("PRAGMA foreign_keys = ON");
    addMatch(sqlite, { id: 624, stage: 300, round: 1, slot: 1, home: 400, away: 499 });

    const standings = mkStandings([300]);
    await attachNextOpponents(db, 30, standings);
    expect(nextOf(standings[0], 400)).toBeNull();
  });

  it("standings 为空时不查库直接返回", async () => {
    const db = {
      prepare() {
        throw new Error("空 standings 不应查库");
      },
    } as unknown as D1Database;
    await expect(attachNextOpponents(db, 30, [])).resolves.toBeUndefined();
  });
});

describe("attachNextOpponents：轮空、live 与 finished", () => {
  it("轮空即使 pending 也不产生下一场，也不让阶段未完成；无比赛阶段 finished=true", async () => {
    const { db, sqlite } = freshEnv();
    addMatch(sqlite, { id: 630, stage: 300, round: 1, slot: 1, home: 400, away: null, note: BYE_NOTE });
    const standings = mkStandings([300, 301]);
    await attachNextOpponents(db, 30, standings);
    expect(standings[0].finished).toBe(true);
    expect(standings[1].finished).toBe(true);
    for (const id of [400, 401, 402, 403]) {
      expect(nextOf(standings[0], id)).toBeNull();
      expect(nextOf(standings[1], id)).toBeNull();
    }
  });

  it("live 不产生 nextOpponent 但使阶段 finished=false", async () => {
    const { db, sqlite } = freshEnv();
    addMatch(sqlite, { id: 631, stage: 300, round: 1, slot: 1, home: 400, away: 401, status: "live" });
    const standings = mkStandings([300, 301]);
    await attachNextOpponents(db, 30, standings);
    expect(standings[0].finished).toBe(false);
    expect(standings[1].finished).toBe(true);
    expect(nextOf(standings[0], 400)).toBeNull();
    expect(nextOf(standings[0], 401)).toBeNull();
  });

  it("当前 live、之后还有 pending：live 不让位，下一场取后面的 pending", async () => {
    const { db, sqlite } = freshEnv();
    // 400/401 当前场 live；之后 400 还有一场 pending 对 402
    addMatch(sqlite, {
      id: 660,
      stage: 300,
      round: 1,
      slot: 1,
      home: 400,
      away: 401,
      status: "live",
      week: 1,
      day: 1,
    });
    addMatch(sqlite, {
      id: 661,
      stage: 300,
      round: 2,
      slot: 1,
      home: 400,
      away: 402,
      status: "pending",
      week: 2,
      day: 1,
    });
    const standings = mkStandings([300]);
    await attachNextOpponents(db, 30, standings);
    const st = standings[0];
    expect(st.finished).toBe(false);
    // 400 跳过前面的 live，下一场取后面的 pending 对手 402
    expect(nextOf(st, 400)).toEqual({ teamId: 12, teamName: "丙队", teamLogoUrl: "/api/media/logo-c.webp" });
    // 401 只有当前 live，没有后续 pending → null
    expect(nextOf(st, 401)).toBeNull();
    // 402 的下一场对手是 400
    expect(nextOf(st, 402)).toEqual({ teamId: 10, teamName: "甲队", teamLogoUrl: "/api/media/logo-a.png" });
  });

  it("pending 非轮空让阶段 finished=false；全 finished 阶段 finished=true", async () => {
    const { db, sqlite } = freshEnv();
    addMatch(sqlite, { id: 632, stage: 300, round: 1, slot: 1, home: 400, away: 401 });
    addMatch(sqlite, { id: 633, stage: 301, round: 1, slot: 1, home: 400, away: 401, status: "finished" });
    const standings = mkStandings([300, 301]);
    await attachNextOpponents(db, 30, standings);
    expect(standings[0].finished).toBe(false);
    expect(standings[1].finished).toBe(true);
  });

  it("淘汰赛/资格赛的 pending/live 不参与 finished 与下一场", async () => {
    const { db, sqlite } = freshEnv();
    addMatch(sqlite, { id: 634, stage: 300, round: 1, slot: 1, home: 400, away: 401, status: "finished" });
    addMatch(sqlite, { id: 635, stage: 302, round: 1, slot: 1, home: 400, away: 401, status: "pending" });
    addMatch(sqlite, { id: 636, stage: 303, round: 1, slot: 1, home: 400, away: 401, status: "live" });

    const standings = mkStandings([300, 301]);
    await attachNextOpponents(db, 30, standings);
    expect(standings[0].finished).toBe(true);
    expect(standings[1].finished).toBe(true);
    for (const id of [400, 401, 402, 403]) {
      expect(nextOf(standings[0], id)).toBeNull();
      expect(nextOf(standings[1], id)).toBeNull();
    }
  });
});

describe("overlayNextOnStandingsBody", () => {
  it("保留 rankZones/tiebreakers 等字段，附加 nextOpponent 与 finished", async () => {
    const { db, sqlite } = freshEnv();
    addMatch(sqlite, { id: 640, stage: 300, round: 1, slot: 1, home: 400, away: 401 });
    const body = JSON.stringify({
      standings: mkStandings([300]),
      rankZones: [{ from: 1, to: 2, label: "出线" }],
      tiebreakers: ["gd", "gf"],
      updatedAt: ISO,
    });

    const out = await overlayNextOnStandingsBody(db, 30, body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!) as {
      standings: StageStandingDTO[];
      rankZones: unknown;
      tiebreakers: unknown;
      updatedAt: string;
    };
    expect(parsed.rankZones).toEqual([{ from: 1, to: 2, label: "出线" }]);
    expect(parsed.tiebreakers).toEqual(["gd", "gf"]);
    expect(parsed.updatedAt).toBe(ISO);
    expect(parsed.standings[0].finished).toBe(false);
    expect(nextOf(parsed.standings[0], 400)).toEqual({
      teamId: 11,
      teamName: "乙队",
      teamLogoUrl: null,
    });
    expect(nextOf(parsed.standings[0], 401)).toEqual({
      teamId: 10,
      teamName: "甲队",
      teamLogoUrl: "/api/media/logo-a.png",
    });
    expect(nextOf(parsed.standings[0], 402)).toBeNull();
  });

  it("非法 JSON / 顶层非对象 / standings 非数组返回 null", async () => {
    const { db } = freshEnv();
    const cases = [
      "{not-json",
      "null",
      "[]",
      JSON.stringify("standings"),
      JSON.stringify({}),
      JSON.stringify({ standings: null }),
      JSON.stringify({ standings: {} }),
      JSON.stringify({ standings: "x" }),
    ];
    for (const body of cases) {
      await expect(overlayNextOnStandingsBody(db, 30, body)).resolves.toBeNull();
    }
  });

  it("standings 元素/分组/行结构畸形时返回 null，不抛错", async () => {
    const { db } = freshEnv();
    const cases = [
      { standings: [1] },
      { standings: [null] },
      { standings: [[]] },
      { standings: [{}] },
      { standings: [{ stageId: "300", groups: [] }] },
      { standings: [{ stageId: 300 }] },
      { standings: [{ stageId: 300, groups: {} }] },
      { standings: [{ stageId: 300, groups: [null] }] },
      { standings: [{ stageId: 300, groups: [{}] }] },
      { standings: [{ stageId: 300, groups: [{ groupId: null, name: "", rows: null }] }] },
      { standings: [{ stageId: 300, groups: [{ groupId: null, name: "", rows: [null] }] }] },
      { standings: [{ stageId: 300, groups: [{ groupId: null, name: "", rows: [[]] }] }] },
    ];
    for (const obj of cases) {
      await expect(overlayNextOnStandingsBody(db, 30, JSON.stringify(obj))).resolves.toBeNull();
    }
  });
});
