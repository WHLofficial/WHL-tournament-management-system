// 资格赛路由测试夹具（Task 4 起用，Task 5/8 复用）。
// 约定：赛事 1、报名 entry id = 100 + i、队 id = i；资格赛阶段固定 id 10、sort_order 1。
// 登录态与其它路由测试一致：cookie whl_session=tok-admin，KV 会话键 sess:tok-admin。
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV } from "./d1";

export const AUTH = {
  Cookie: "whl_session=tok-admin",
  "Content-Type": "application/json",
};

export type QualifierTestEnv = {
  sqlite: DatabaseSync;
  env: Record<string, unknown>;
};

export function envWithRoster(n: number): QualifierTestEnv {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, 'A', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (1, 1, 'Q', 'round_robin', 'registering', 1)"
    )
    .run();
  const team = sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (?, 1, ?)");
  const entry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 1, ?, ?)"
  );
  for (let i = 1; i <= n; i++) {
    team.run(i, `T${i}`);
    entry.run(100 + i, i, i);
  }
  const env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {},
    ASSETS: {},
  };
  return { sqlite, env };
}

/** 已建好第一阶段资格赛（id 10）的赛事：stage_entry 直接铺满全部报名队。 */
export function envWithQualifier(
  n: number,
  q: number,
  legs: 1 | 2 = 2
): QualifierTestEnv & { stageId: number } {
  const base = envWithRoster(n);
  const { sqlite } = base;
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (10, 1, 'qualifier', 1, ?)"
    )
    .run(JSON.stringify({ legs, qualifyCount: q }));
  const stageEntry = sqlite.prepare(
    "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (1, 10, ?, 'initial', ?, 'active')"
  );
  for (let i = 1; i <= n; i++) stageEntry.run(100 + i, i);
  return { ...base, stageId: 10 };
}

export const post = (env: Record<string, unknown>, path: string, body: unknown) =>
  app.request(
    path,
    { method: "POST", headers: AUTH, body: JSON.stringify(body) },
    env
  );

export const put = (env: Record<string, unknown>, path: string, body: unknown) =>
  app.request(
    path,
    { method: "PUT", headers: AUTH, body: JSON.stringify(body) },
    env
  );
