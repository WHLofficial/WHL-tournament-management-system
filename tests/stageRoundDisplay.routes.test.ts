import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1 } from "./d1";
import type { StageRoundsDTO } from "../shared/types";

// 公开端轮次接口的 displayRound 回归：
// 排期页按赛历显示「第 15 轮」（决赛阶段接在预赛之后），赛程/比赛列表历史上却从
// 阶段内 1 开始，两个页面同一天对不上。这里断言映射生效、且淘汰赛 leg1/leg2
// 两行映射不会把该轮场次数翻倍。
(globalThis as unknown as { caches: unknown }).caches = {
  default: { match: async () => undefined, put: async () => {} },
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} };

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(10, "红队", "2026-01-01T00:00:00Z");
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(11, "蓝队", "2026-01-01T00:00:00Z");
  sqlite
    .prepare("INSERT INTO season (id, name, weeks) VALUES (?, ?, ?)")
    .run(1, "S1", 30);
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', 'running', 1, ?)"
    )
    .run(7, "联赛杯", "2026-01-01T00:00:00Z");
  // stage 70 预赛（阶段内 r1 = 赛历 1）；stage 71 决赛阶段（r1 = 赛历 15）；
  // stage 72 附加赛（淘汰赛，一个轮次有 leg1/leg2 两行映射）。
  for (const [id, kind, sort, name] of [
    [70, "round_robin", 1, "预赛"],
    [71, "round_robin", 2, "决赛阶段"],
    [72, "elim", 3, "附加赛"],
  ] as const) {
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, 7, ?, ?, ?)").run(id, kind, sort, name);
  }
  for (const [id, team, seed] of [
    [500, 10, 1],
    [501, 11, 2],
  ] as const) {
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)").run(id, team, seed);
  }
  const window = (id: number, stream: string, round: number, week: number, leg: number | null) =>
    sqlite
      .prepare(
        "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, 1, 7, ?, ?, ?, ?, 6, 7)"
      )
      .run(id, stream, round, leg, week);
  window(1, "league", 1, 1, null);
  window(2, "league", 15, 23, null);
  window(3, "elim", 1, 28, 1);
  window(4, "elim", 1, 28, 2);

  const map = (stage: number, round: number, leg: number, windowId: number, display: number | null) =>
    sqlite
      .prepare(
        "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, ?, ?, ?)"
      )
      .run(stage, round, leg, windowId, display);
  map(70, 1, 0, 1, 1);
  map(71, 1, 0, 2, 15);
  map(72, 1, 1, 3, 15);
  map(72, 1, 2, 4, 15);

  const pending = (id: number, stage: number, round: number, slot: number, leg: number) =>
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status) VALUES (?, ?, ?, ?, ?, 500, 501, 'pending')"
      )
      .run(id, stage, round, slot, leg);
  pending(900, 70, 1, 1, 0);
  pending(901, 71, 1, 1, 0);
  pending(902, 72, 1, 1, 1);
  pending(903, 72, 1, 1, 2);

  return { env: { DB: createTestD1(sqlite), KV: undefined } };
}

describe("公开端轮次 displayRound", () => {
  it("用 stage_round_window 的 display_round 对齐排期页，且淘汰赛双 leg 不翻倍", async () => {
    const { env } = freshEnv();
    const res = await app.request("/api/public/tournaments/7/matches/rounds", {}, env, execCtx as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stages: StageRoundsDTO[] };

    const byId = new Map(body.stages.map((s) => [s.stageId, s]));
    const pre = byId.get(70)!;
    const playoff = byId.get(71)!;
    const elim = byId.get(72)!;
    expect(pre.rounds[0]).toMatchObject({ round: 1, displayRound: 1, count: 1 });
    expect(playoff.rounds[0]).toMatchObject({ round: 1, displayRound: 15, count: 1 });
    expect(elim.rounds[0]).toMatchObject({ round: 1, displayRound: 15, count: 2 });
  });

  it("没有映射的阶段 displayRound 为 null，前端回落阶段内轮次", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '无赛历', 'round_robin', 'running', 1, ?)"
      )
      .run("2026-01-01T00:00:00Z");
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (70, 7, 'round_robin', 1, '联赛')").run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (900, 70, 2, 1, NULL, NULL, 'pending')"
      )
      .run();
    const env = { DB: createTestD1(sqlite) };
    const res = await app.request("/api/public/tournaments/7/matches/rounds", {}, env, execCtx as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stages: StageRoundsDTO[] };
    expect(body.stages[0].rounds[0]).toMatchObject({ round: 2, displayRound: null, count: 1 });
  });
});
