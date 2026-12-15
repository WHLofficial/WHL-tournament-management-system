// 淘汰赛手动落位 → 阶段名册（stage_entry）同步回归。
// 名册读取层（管理端阶段卡片、公开端「参赛 N 队」）只认 stage_entry；
// 落位只写 match，本文件钉「落位后名册按对阵收敛」这一段：
// 补齐缺失行、删过期同步行、复活被撤回的行、非淘汰赛零写入，以及 bulk PUT 路径。
// 结构规则本体在 worker/lib/manualBracket.ts，同步语句在 worker/lib/stageRosterSync.ts。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { stageRosterSyncStmts } from "../worker/lib/stageRosterSync";
import { applyMigrations, createTestD1, createTestKV, sqlAll } from "./d1";

const ISO = "2026-01-01T00:00:00Z";
const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
type Env = Record<string, unknown>;

// 赛事 60 + 8 支报名（entry 600..607 / team 40..47）
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);
  for (let i = 0; i < 8; i++) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(40 + i, `T${40 + i}`, ISO);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (60, 1, '淘汰赛', 'single_elim', 'running', 1, ?)"
    )
    .run(ISO);
  mkEntries(sqlite, [600, 601, 602, 603, 604, 605, 606, 607]);
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

function mkStage(sqlite: DatabaseSync, id: number, kind: string, sortOrder: number, config: Record<string, unknown>) {
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, 60, ?, ?, ?)")
    .run(id, kind, sortOrder, JSON.stringify(config));
}

function mkEntries(sqlite: DatabaseSync, ids: number[]) {
  const stmt = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 60, ?, ?, NULL)");
  ids.forEach((id, i) => stmt.run(id, 40 + i, i + 1));
}

const slotsPath = (stageId: number) => `/api/admin/tournaments/60/stages/${stageId}/slots`;
const post = (env: Env, path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: AUTH, body: JSON.stringify(body) }, env);
const put = (env: Env, path: string, body: unknown) =>
  app.request(path, { method: "PUT", headers: AUTH, body: JSON.stringify(body) }, env);

const addSlot = (env: Env, stageId: number) => post(env, slotsPath(stageId), {});
const place = (env: Env, stageId: number, slot: number, home: number | null, away: number | null) =>
  put(env, `${slotsPath(stageId)}/${slot}`, { homeEntryId: home, awayEntryId: away });

describe("淘汰赛落位同步名册", () => {
  it("落位后按对阵补出名册行：entry_source=manual、seed=0", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    await addSlot(env, 70);
    await addSlot(env, 70);
    expect(await place(env, 70, 1, 601, 602)).toHaveProperty("status", 200);
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 602, entry_source: "manual", seed: 0, status: "active" },
    ]);
  });

  it("换人后旧队名册行消失、新队补上，总数不变", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    await addSlot(env, 70);
    await addSlot(env, 70);
    await place(env, 70, 1, 601, 602);
    await place(env, 70, 2, 603, 604);
    expect(await place(env, 70, 1, 601, 605)).toHaveProperty("status", 200);
    const ids = sqlAll<{ entry_id: number }>(
      sqlite,
      "SELECT entry_id FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    ).map((r) => r.entry_id);
    expect(ids).toEqual([601, 603, 604, 605]);
  });

  it("清空场次后两支队的名册行都收回", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    await addSlot(env, 70);
    await place(env, 70, 1, 601, 602);
    expect(await place(env, 70, 1, null, null)).toHaveProperty("status", 200);
    expect(sqlAll(sqlite, "SELECT 1 FROM stage_entry WHERE stage_id = 70")).toEqual([]);
  });

  it("非淘汰赛阶段不写也不删名册（kind 守卫）", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 71, "round_robin", 2, { loops: 1 });
    const mkMatch = sqlite.prepare(
      "INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (71, 1, ?, ?, ?, 'pending')"
    );
    mkMatch.run(1, 601, 602);
    // 605/606 只在对阵里、没有名册行：INSERT 的 kind 守卫（缺守卫会补出 manual 行）。
    mkMatch.run(2, 605, 606);
    // 601：既有 range 行；602：在对阵里且已撤回（revive 的 kind 守卫）；
    // 603：manual+active 但不在任何对阵里（DELETE 的 kind 守卫）。
    const mkRow = sqlite.prepare(
      "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (60, 71, ?, ?, ?, ?)"
    );
    mkRow.run(601, "range", 1, "active");
    mkRow.run(602, "initial", 2, "withdrawn");
    mkRow.run(603, "manual", 0, "active");
    await (env.DB as D1Database).batch(stageRosterSyncStmts(env.DB as D1Database, 71));
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 71 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "range", seed: 1, status: "active" },
      { entry_id: 602, entry_source: "initial", seed: 2, status: "withdrawn" },
      { entry_id: 603, entry_source: "manual", seed: 0, status: "active" },
    ]);
  });

  it("已有的 initial 名册行保留来源与种子", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    sqlite
      .prepare(
        "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (60, 70, 601, 'initial', 5, 'active')"
      )
      .run();
    await addSlot(env, 70);
    expect(await place(env, 70, 1, 601, 602)).toHaveProperty("status", 200);
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "initial", seed: 5, status: "active" },
      { entry_id: 602, entry_source: "manual", seed: 0, status: "active" },
    ]);
  });

  it("重复落位幂等", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    await addSlot(env, 70);
    await place(env, 70, 1, 601, 602);
    expect(await place(env, 70, 1, 601, 602)).toHaveProperty("status", 200);
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 602, entry_source: "manual", seed: 0, status: "active" },
    ]);
  });

  it("已撤回的队在落位后复活为 active，来源与种子保留", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    // 走真实路径：名册 API 撤回非 manual 行时保留 entry_source/seed，之后落位再复活它。
    sqlite
      .prepare(
        "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (60, 70, 602, 'initial', 5, 'withdrawn')"
      )
      .run();
    await addSlot(env, 70);
    expect(await place(env, 70, 1, 601, 602)).toHaveProperty("status", 200);
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 602, entry_source: "initial", seed: 5, status: "active" },
    ]);
  });

  it("seed≥1 的手工行也跟随对阵收回，非 manual 来源不动", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    // 603：POST /entries 手工加的 manual 行（seed≥1），不在任何对阵里 → 结构变更同步时收回。
    // 604：range 行，不在任何对阵里 → 非 manual 来源永不删（R4）。
    const mkRow = sqlite.prepare(
      "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (60, 70, ?, ?, ?, 'active')"
    );
    mkRow.run(603, "manual", 3);
    mkRow.run(604, "range", 1);
    await addSlot(env, 70);
    expect(await place(env, 70, 1, 601, 602)).toHaveProperty("status", 200);
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 602, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 604, entry_source: "range", seed: 1, status: "active" },
    ]);
  });

  it("整批保存首轮（bulk PUT）也同步名册", async () => {
    const { env, sqlite } = freshEnv();
    mkStage(sqlite, 70, "elim", 1, { legs: 2, third_place: false });
    const res = await put(env, slotsPath(70), {
      slots: [
        { homeEntryId: 601, awayEntryId: 602 },
        { homeEntryId: 603, awayEntryId: 604 },
      ],
    });
    expect(res).toHaveProperty("status", 200);
    const rows = sqlAll<{ entry_id: number; entry_source: string; seed: number; status: string }>(
      sqlite,
      "SELECT entry_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 ORDER BY entry_id"
    );
    expect(rows).toEqual([
      { entry_id: 601, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 602, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 603, entry_source: "manual", seed: 0, status: "active" },
      { entry_id: 604, entry_source: "manual", seed: 0, status: "active" },
    ]);
  });
});
