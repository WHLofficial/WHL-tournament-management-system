// 淘汰赛手动落位 → 阶段名册（stage_entry）同步回归。
// 名册读取层（管理端阶段卡片、公开端「参赛 N 队」）只认 stage_entry；
// 落位只写 match，本文件钉「落位后名册按对阵补齐」这一段。
// 结构规则本体在 worker/lib/manualBracket.ts，同步语句在 worker/lib/stageRosterSync.ts。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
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
});
