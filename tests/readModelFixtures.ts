// ComputeDO 重建测试的最小夹具：赛事 8（running，循环赛）、阶段 80、报名 600/601、
// 一场完赛（800，2:1）与一场 pending（801）。fixture 只造读模型构建真正会读到的行：
// 不造 standing/match_event/player——buildMatchReport 的比分来自 match 列，
// toplists/stats 对空进球/空事件也有合法空结构（见 tests/readModel.rebuild.test.ts）。
import { DatabaseSync } from "node:sqlite";
import { ComputeDO } from "../worker/durable/compute";
import { applyMigrations, createTestD1 } from "./d1";

/** DO 实例用到的 storage 面（in-memory Map 实现）+ 恒 no-op 的 waitUntil。 */
export type FakeDoCtx = {
  storage: {
    get<T = string>(key: string): Promise<T | null>;
    put(key: string, value: string): Promise<void>;
    delete(key: string): Promise<boolean>;
    list(options?: { prefix?: string }): Promise<Map<string, string>>;
  };
  waitUntil(promise: Promise<unknown>): void;
};

export type FixtureEnv = {
  DB: D1Database;
  queue: unknown[];
  bindings: Record<string, unknown>;
  [key: string]: unknown;
};

/** 迁移 + brief 指定的最小赛事数据。返回 node:sqlite 句柄（断言直接读表用）。 */
export function freshDb(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);

  const iso = "2026-02-01T00:00:00Z";
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);

  const team = sqlite.prepare(
    "INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)",
  );
  team.run(10, "甲队", iso);
  team.run(11, "乙队", iso);

  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)",
    )
    .run(8, "联赛", "round_robin", iso);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)")
    .run(80, 8, "round_robin", 1, "循环赛");

  const entry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)",
  );
  entry.run(600, 8, 10, 1, null);
  entry.run(601, 8, 11, 2, null);

  const match = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id,
       score_home, score_away, status, winner_entry_id, note, finished_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  );
  match.run(800, 80, 1, 1, 600, 601, 2, 1, "finished", 600, "2026-02-01T00:00:00Z");
  match.run(801, 80, 1, 2, 600, 601, 0, 0, "pending", null, null);

  return sqlite;
}

/** 内存版 DO ctx：storage.get/put/delete/list 落在同一个 Map，waitUntil 不挂任务。 */
export function createDoCtx(): { ctx: FakeDoCtx; store: Map<string, string> } {
  const store = new Map<string, string>();
  const ctx: FakeDoCtx = {
    storage: {
      async get<T = string>(key: string) {
        return (store.get(key) ?? null) as T | null;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
      async delete(key: string) {
        return store.delete(key);
      },
      async list(options?: { prefix?: string }) {
        const prefix = options?.prefix ?? "";
        return new Map([...store].filter(([key]) => key.startsWith(prefix)));
      },
    },
    waitUntil() {},
  };
  return { ctx, store };
}

/** 一套完整夹具：D1（包 node:sqlite）+ DO storage + DO ctx。 */
export function freshEnv(): {
  env: FixtureEnv;
  sqlite: DatabaseSync;
  store: Map<string, string>;
  ctx: FakeDoCtx;
} {
  const sqlite = freshDb();
  const { ctx, store } = createDoCtx();
  const env: FixtureEnv = {
    DB: createTestD1(sqlite),
    queue: [],
    bindings: {},
  };
  return { env, sqlite, store, ctx };
}

/** 以夹具的 DO ctx 构造 ComputeDO；测试直接打 fetch(Request)。 */
export function computeDo(env: FixtureEnv, ctx: FakeDoCtx = createDoCtx().ctx): ComputeDO {
  return new ComputeDO(ctx as never, env as never);
}
