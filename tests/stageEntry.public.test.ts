// 阶段名册公开端/管理端详情（P1 Task 5）：
// - 公开详情 stages[].entries 只含 active，未登录可访问，不返回 rosterState；
// - 管理详情 stages[].entries 含 withdrawn，并带 rosterState；
// - S9 形状：首阶段 90 由 0043 回填 8 条 initial；后续 91/92/93 已有 match，
//   0043 回填 2 各补 4 条 backfill（seed 0）→ rosterState='ok'。
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import app from "../worker/index";
import type { TournamentDetailDTO } from "../shared/types";
import { applyMigrations, createTestD1, createTestKV } from "./d1";

// 公开详情挂 pubCache(300)，测试环境补最小桩；match 恒回 undefined ⇒ 每次都是冷路径。
(globalThis as unknown as { caches: unknown }).caches = {
  default: { match: async () => undefined, put: async () => {} },
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} };
const AUTH = { Cookie: "whl_session=tok-admin" };
type Env = Record<string, unknown>;

// 赛事 7：阶段 70（首阶段）、71（后续阶段）。70 名册由 0043 回填 4 条 initial；
// 71 名册 4 条 manual（500-502 active、503 withdrawn）→ 管理端 4 条含 withdrawn，公开端 3 条。
// 赛事 9（S9 形状）：阶段 90 预赛由 0043 回填 8 条 initial；
// 91/92/93 已有场次 → 0043 回填 2 各补 4 条 backfill（seed 0），rosterState='ok'。
// 为了模拟"已存在的赛事升级到 0043"，先只跑到 0042，垫入存量数据后单独跑 0043。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, { upTo: "0042" });
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'superadmin', 0, 0)",
    )
    .run();
  const team = sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)");
  for (const [id, name] of [
    [10, "红队"],
    [11, "蓝队"],
    [12, "黄队"],
    [13, "绿队"],
  ] as const) {
    team.run(id, name, iso);
  }

  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '名册赛', 'round_robin', 'running', 1, ?)",
    )
    .run(iso);
  const stage = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, ?, 'round_robin', ?, ?, '{}')",
  );
  stage.run(70, 7, 1, "预赛");
  stage.run(71, 7, 2, "冲刺组");
  const entry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)",
  );
  for (let i = 0; i < 4; i++) entry.run(500 + i, 10 + i, i + 1);

  sq9lite(sqlite, iso);
  sq9liteEntries(sqlite);
  sq9liteMatches(sqlite);

  // 只重放 0043：存库是「升级到 0043」的形状，不能把建表/种子迁移再跑一遍。
  sqlite.exec(readFileSync(fileURLToPath(new URL("../migrations/0043_stage_entry.sql", import.meta.url)), "utf8"));
  // 0043 之前的存量名册：后续阶段手工加人（首阶段的 initial 由 0043 回填 1 生成）。
  const roster = sqlite.prepare(
    "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (7, 71, ?, 'manual', ?, ?)",
  );
  roster.run(500, 1, "active");
  roster.run(501, 2, "active");
  roster.run(502, 3, "active");
  roster.run(503, 4, "withdrawn");

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

// 赛事 9 = S9 形状：8 队 20-27 / 报名 900-907 / 阶段 90 预赛、91 冲刺组、92 挑战组、93 排位组。
function sq9lite(sqlite: DatabaseSync, iso: string) {
  const team = sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)");
  for (let i = 0; i < 8; i++) team.run(20 + i, `T${20 + i}`, iso);
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (9, 1, 'S9 | 顶级联赛', 'round_robin', 'running', 1, ?)",
    )
    .run(iso);
  const stage = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, 9, 'round_robin', ?, ?, ?)",
  );
  stage.run(90, 1, "预赛", "{}");
  stage.run(91, 2, "冲刺组", JSON.stringify({ source: { from: 1, to: 4 } }));
  stage.run(92, 3, "挑战组", JSON.stringify({ source: { from: 5, to: 8, fromStage: 90 } }));
  stage.run(93, 4, "排位组", "{}");
}

function sq9liteEntries(sqlite: DatabaseSync) {
  const entry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 9, ?, ?)",
  );
  for (let i = 0; i < 8; i++) entry.run(900 + i, 20 + i, i + 1);
}

// 后续阶段已有场次 ⇒ 0043 回填 2 从 match 反推 4 条 backfill（home/away 各 2 条）。
function sq9liteMatches(sqlite: DatabaseSync) {
  const match = sqlite.prepare(
    "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, ?, 1, ?, ?, ?, 'pending')",
  );
  for (const [matchId, stageId, home, away] of [
    [900, 90, 900, 901],
    [901, 90, 902, 903],
    [910, 91, 900, 901],
    [911, 91, 902, 903],
    [920, 92, 904, 905],
    [921, 92, 906, 907],
    [930, 93, 900, 901],
    [931, 93, 904, 905],
  ] as const) {
    match.run(matchId, stageId, matchId, home, away);
  }
}

const pub = (env: Env, path: string) => app.request(path, {}, env, execCtx as never);
const admin = (env: Env, path: string) => app.request(path, { headers: AUTH }, env);

const detailOf = async (res: Response) => (await res.json()) as TournamentDetailDTO;
const stageOf = (body: TournamentDetailDTO, id: number) => body.stages.find((s) => s.id === id)!;

describe("公开详情：阶段名册只含 active", () => {
  it("未登录可访问；阶段 70 返回 4 条 active，阶段 71 的 withdrawn 不露出，且不返回 rosterState", async () => {
    const { env } = freshEnv();
    const res = await pub(env, "/api/public/tournaments/7");
    expect(res.status).toBe(200);
    const body = await detailOf(res);

    const first = stageOf(body, 70);
    expect(first.entries).toHaveLength(4);
    expect(
      first.entries?.map((e) => [e.entryId, e.teamName, e.seed, e.entrySource, e.status]),
    ).toEqual([
      [500, "红队", 1, "initial", "active"],
      [501, "蓝队", 2, "initial", "active"],
      [502, "黄队", 3, "initial", "active"],
      [503, "绿队", 4, "initial", "active"],
    ]);
    expect(first.rosterState).toBeUndefined();

    const second = stageOf(body, 71);
    expect(second.entries?.map((e) => e.entryId)).toEqual([500, 501, 502]);
    expect(second.entries?.some((e) => e.status === "withdrawn")).toBe(false);
    expect(second.entries?.some((e) => e.teamName === "绿队")).toBe(false);
  });

  it("S9 夹具：阶段 90 公开返回 8 条 initial，91/92/93 从场次回填 4 条 backfill", async () => {
    const { env } = freshEnv();
    const res = await pub(env, "/api/public/tournaments/9");
    expect(res.status).toBe(200);
    const body = await detailOf(res);

    const first = stageOf(body, 90);
    expect(first.entries).toHaveLength(8);
    expect(first.entries?.every((e) => e.status === "active" && e.entrySource === "initial")).toBe(
      true,
    );
    for (const id of [91, 92, 93]) {
      const entries = stageOf(body, id).entries ?? [];
      expect(entries).toHaveLength(4);
      expect(entries.every((e) => e.entrySource === "backfill" && e.seed === 0)).toBe(true);
    }
  });
});

describe("管理详情：阶段名册含 withdrawn 与 rosterState", () => {
  it("阶段 70 返回 4 条 active 且 rosterState='ok'；阶段 71 返回 4 条含 withdrawn 且 rosterState='ok'", async () => {
    const { env } = freshEnv();
    const res = await admin(env, "/api/admin/tournaments/7");
    expect(res.status).toBe(200);
    const body = await detailOf(res);

    const first = stageOf(body, 70);
    expect(first.entries?.map((e) => e.entryId)).toEqual([500, 501, 502, 503]);
    expect(first.rosterState).toBe("ok");

    // 管理端不过滤：503 已是 withdrawn 也返回，面板才能显示「已移除」
    const second = stageOf(body, 71);
    expect(second.entries?.map((e) => [e.entryId, e.status])).toEqual([
      [500, "active"],
      [501, "active"],
      [502, "active"],
      [503, "withdrawn"],
    ]);
    expect(second.rosterState).toBe("ok");
  });

  it("S9 夹具：阶段 90 有 8 条 initial；91/92/93 各有 4 条 backfill，rosterState 均为 'ok'", async () => {
    const { env } = freshEnv();
    const res = await admin(env, "/api/admin/tournaments/9");
    expect(res.status).toBe(200);
    const body = await detailOf(res);

    const first = stageOf(body, 90);
    expect(first.entries).toHaveLength(8);
    expect(first.rosterState).toBe("ok");

    for (const id of [91, 92, 93]) {
      const stage = stageOf(body, id);
      expect(stage.entries).toHaveLength(4);
      expect(stage.entries?.every((e) => e.status === "active" && e.entrySource === "backfill")).toBe(
        true,
      );
      expect(stage.rosterState).toBe("ok");
    }
  });
});
