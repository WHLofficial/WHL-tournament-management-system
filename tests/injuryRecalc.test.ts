// 伤停重算 scan/chunk（injury shard design §4–§7）：真库（node:sqlite）上钉
//   1) scope 解析：stage/matches 按队+赛季，tournament 从条目+窗口取，players 一条查询，
//      显式 injuryIds 与解析结果并集；matches 200 条一批
//   2) scan：空 ids 不建 scope、只入队读模型；非空建 scope + 首个 chunk 同一 batch；
//      pending/running 合并 ids，done/failed 重置游标与计数
//   3) chunk：cursor 按 chunk_size 推进；tournament 异常立即 failed、游标不动、不读模型、
//      不清 finish 标志；其他 scope 异常跳过该条继续；业务 skip 计 skipped 不计 failed；
//      done 的读模型 INSERT / read_model_enqueued=1 / finish 标志清零在同一 batch
//   4) recover：stale scope 重排或失败、done 未入队补读模型、finish deferred 的
//      重建次数上限与 generation 隔离
//   5) 预算：一个 chunk 处理 2 条真实登记 <= 28 条查询
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../worker/env";
import { createTestDb, insertPlayer, sqlAll, sqlGet } from "./d1";
import { budgetedD1, DbQueryBudgetExceeded } from "../worker/lib/db-budget";
import {
  enqueueInjuryRecalcScan,
  recoverFinishInjuryDeferred,
  recoverInjuryScopes,
  resolveInjuryScope,
  runInjuryRecalcJob,
  type InjuryRecalcDescriptor,
} from "../worker/lib/injury-recalc";
import { entityKeysForMatchIds, injuryIdsForEntities } from "../worker/lib/injuryTriggers";

const ISO = "2026-01-01T00:00:00.000Z";
const STALE = new Date(Date.now() - 10 * 60_000).toISOString();

function descriptor(overrides: Partial<InjuryRecalcDescriptor> = {}): InjuryRecalcDescriptor {
  return {
    scope: "sweep",
    scopeKey: "hour:test",
    generation: 0,
    trigger: "cron",
    actorUserId: null,
    readModelQueries: [],
    ...overrides,
  };
}

function testEnv(db: D1Database): Bindings {
  return { DB: db } as unknown as Bindings;
}

/** 赛季 9：窗口 400 = 联赛第 1 轮（第 1 周）；场次 800 已完赛(w1d1)、801 pending(w1d3)、802 pending(w1d5)。 */
function fixture() {
  const { sqlite, db } = createTestDb();
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)")
    .run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(ISO);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(ISO);
  // 12 号队不在赛事条目里：injury 3 只能靠 current_team_id 命中，隔离该分支。
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (12, 1, '黄队', ?)").run(ISO);
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "张三" });
  insertPlayer(sqlite, { id: 101, teamId: 11, name: "李四" });
  insertPlayer(sqlite, { id: 102, teamId: 11, name: "王五" });
  insertPlayer(sqlite, { id: 103, teamId: 10, name: "赵六" });
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (8, 'S8', 30)").run();
  sqlite
    .prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 7, 'league', 1, NULL, 1, 1, 7)",
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (70, 1, 0, 400, 1)")
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, kickoff_week, kickoff_day, finished_at) VALUES (800, 70, 1, 1, 500, 501, 3, 1, 'finished', 1, 1, ?)",
    )
    .run(ISO);
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (801, 70, 1, 2, 501, 500, 'pending', 1, 3)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (802, 70, 1, 3, 500, 501, 'pending', 1, 5)",
    )
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)")
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 501, 101, 'injury_minor', 31, 1)")
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (902, 800, 501, 102, 'injury_minor', 32, 1)")
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (903, 800, 500, 103, 'injury_minor', 33, 1)")
    .run();
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (904, 800, 500, 103, 'injury_minor', 34, 1)")
    .run();
  const insertInjury = sqlite.prepare(
    `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day,
       calendar_season_id, auto_expand, current_team_id)
     VALUES (?, ?, ?, ?, '踝关节扭伤', 2, 3, ?, ?, ?)`,
  );
  insertInjury.run(1, 10, 100, 900, 9, 1, null);
  insertInjury.run(2, 11, 101, 901, 9, 1, null);
  insertInjury.run(3, 12, 102, 902, 9, 1, 10);
  insertInjury.run(4, 10, 103, 903, 8, 1, null);
  insertInjury.run(5, 10, 103, 904, 9, 0, null);
  return { sqlite, db };
}

type ScopeRow = {
  id: number;
  scope: string;
  scope_key: string;
  generation: number;
  ids_json: string;
  cursor: number;
  chunk_size: number;
  status: string;
  attempts: number;
  failed_count: number;
  skipped_count: number;
  last_skipped_code: string | null;
  last_query_count: number | null;
  last_elapsed_ms: number | null;
  trigger: string;
  actor_user_id: number | null;
  read_model_queries_json: string;
  read_model_enqueued: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

type JobRow = { id: number; kind: string; payload: string; status: string };

function jobs(sqlite: DatabaseSync): JobRow[] {
  return sqlAll<JobRow>(sqlite, "SELECT id, kind, payload, status FROM background_job ORDER BY id");
}

function scopeRows(sqlite: DatabaseSync): ScopeRow[] {
  return sqlAll<ScopeRow>(sqlite, "SELECT * FROM injury_recalc_scope ORDER BY id");
}

function readModelJobs(sqlite: DatabaseSync): JobRow[] {
  return jobs(sqlite).filter((job) => job.kind === "read-model");
}

function insertScope(
  sqlite: DatabaseSync,
  overrides: Partial<ScopeRow> & { ids?: number[]; queries?: string[] } = {},
): number {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO injury_recalc_scope (
         scope, scope_key, generation, ids_json, cursor, chunk_size, status, attempts,
         failed_count, skipped_count, last_skipped_code, last_query_count, last_elapsed_ms,
         "trigger", actor_user_id, read_model_queries_json, read_model_enqueued, last_error,
         created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      overrides.scope ?? "sweep",
      overrides.scope_key ?? "hour:test",
      overrides.generation ?? 0,
      JSON.stringify(overrides.ids ?? []),
      overrides.cursor ?? 0,
      overrides.chunk_size ?? 2,
      overrides.status ?? "pending",
      overrides.attempts ?? 0,
      overrides.failed_count ?? 0,
      overrides.skipped_count ?? 0,
      overrides.last_skipped_code ?? null,
      overrides.last_query_count ?? null,
      overrides.last_elapsed_ms ?? null,
      overrides.trigger ?? "cron",
      overrides.actor_user_id ?? null,
      JSON.stringify(overrides.queries ?? []),
      overrides.read_model_enqueued ?? 0,
      overrides.last_error ?? null,
      overrides.created_at ?? now,
      overrides.updated_at ?? now,
    );
  const row = sqlGet<{ id: number }>(sqlite, "SELECT last_insert_rowid() AS id");
  if (!row) throw new Error("scope 未插入");
  return row.id;
}

function insertFinishJob(
  sqlite: DatabaseSync,
  overrides: {
    stageId?: number;
    tournamentId?: number;
    generation?: number;
    status?: string;
    injuriesDeferred?: number;
    readModelPending?: number;
    recoverAttempts?: number;
    injuryIdsJson?: string | null;
  } = {},
): void {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO finish_job (
         stage_id, tournament_id, generation, status, phase, injury_ids_json,
         injuries_deferred, read_model_pending, injury_recover_attempts, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'done', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      overrides.stageId ?? 70,
      overrides.tournamentId ?? 7,
      overrides.generation ?? 2,
      overrides.status ?? "done",
      overrides.injuryIdsJson === undefined ? "[1,2]" : overrides.injuryIdsJson,
      overrides.injuriesDeferred ?? 1,
      overrides.readModelPending ?? 1,
      overrides.recoverAttempts ?? 0,
      now,
      now,
    );
}

function getScope(sqlite: DatabaseSync, id: number): ScopeRow {
  const row = sqlGet<ScopeRow>(sqlite, "SELECT * FROM injury_recalc_scope WHERE id = ?", id);
  if (!row) throw new Error("scope 不存在");
  return row;
}

async function scan(env: Bindings, sqlite: DatabaseSync, d: InjuryRecalcDescriptor): Promise<void> {
  await enqueueInjuryRecalcScan(env, d);
  const payload = jobs(sqlite)
    .filter((job) => job.kind === "injury-recalc" && job.payload.startsWith('{"phase":"scan"'))
    .at(-1)?.payload;
  if (!payload) throw new Error("scan job 不存在");
  await runInjuryRecalcJob(env, payload);
}

async function chunk(env: Bindings, scopeId: number): Promise<void> {
  await runInjuryRecalcJob(env, JSON.stringify({ phase: "chunk", scopeId }));
}

/** 只让第 n 次 batch 抛错，用来验证 scan/chunk 的原子性。 */
function failBatch(base: D1Database, n: number): D1Database {
  let count = 0;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "batch") {
        return (...args: unknown[]) => {
          count += 1;
          if (count === n) return Promise.reject(new Error("boom"));
          return (target.batch as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
}

type Prep = ReturnType<D1Database["prepare"]>;

/** 指定伤病的核心读取抛错：模拟“某一条重算失败”，且不影响 chunk 自身读写 scope。 */
function failRecalcFor(base: D1Database, injuryId: number): D1Database {
  const wrap = (sql: string, statement: Prep, bound: unknown[]): Prep =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrap(sql, target.bind(...values), values);
        }
        const value: unknown = Reflect.get(target, prop, target);
        const coreRead =
          (prop === "first" || prop === "all") &&
          /\bFROM injury\b/i.test(sql) &&
          !sql.includes("injury_recalc_scope") &&
          bound[0] === injuryId;
        if (coreRead) return () => Promise.reject(new Error("boom"));
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Prep;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => wrap(sql, target.prepare(sql), []);
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
}

/**
 * 真实预算句柄：读路径走 budgetedD1，计数越界时由它自己抛 DbQueryBudgetExceeded；
 * batch 走原始句柄（生产里 checkpoint 的兜底就是裸 env.DB，正是要验证的路径）。
 * rawBatches 记录落到原始句柄的 batch 次数。
 */
function exhaustedReadDb(base: D1Database, limit: number): { db: D1Database; rawBatches: () => number } {
  const budget = budgetedD1(base, limit);
  let rawBatches = 0;
  const db = new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => budget.db.prepare(sql);
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          rawBatches += 1;
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
  return { db, rawBatches: () => rawBatches };
}

/** 记录每次 batch 的语句数：验证 recover 把三段写合并成一个 batch。 */
function batchSizesDb(base: D1Database): { db: D1Database; sizes: () => number[] } {
  const sizes: number[] = [];
  const db = new Proxy(base, {
    get(target, prop) {
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          sizes.push(statements.length);
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
  return { db, sizes: () => sizes };
}

/** 读到 scope 行后立刻把它改成 status（模拟另一个 worker 抢先结束该 scope）。 */
function flipScopeAfterSelect(base: D1Database, sqlite: DatabaseSync, status: string): D1Database {
  const wrap = (sql: string, statement: Prep): Prep =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(sql, target.bind(...values));
        const value: unknown = Reflect.get(target, prop, target);
        if (prop === "first" && /FROM injury_recalc_scope\s+WHERE scope = \?/.test(sql)) {
          return async (...args: unknown[]) => {
            const row = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
            sqlite.prepare("UPDATE injury_recalc_scope SET status = ?").run(status);
            return row;
          };
        }
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as Prep;
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(sql, target.prepare(sql));
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
}

/** 按 D1 计费口径统计查询数：first/all/run/raw 各 1，batch 整批 1。 */
function countingDb(base: D1Database): { db: D1Database; count: () => number } {
  let count = 0;
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (prop === "__exec") {
          return (Reflect.get(target, prop, target) as (...a: unknown[]) => unknown).bind(target);
        }
        const value: unknown = Reflect.get(target, prop, target);
        if (["first", "all", "run", "raw"].includes(String(prop))) {
          return (...args: unknown[]) => {
            count += 1;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  const db = new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          count += 1;
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
  return { db, count: () => count };
}

/** 记录单条语句最大 bind 参数个数：D1 单条语句上限 100 个参数。 */
function bindCountingDb(base: D1Database): { db: D1Database; maxBind: () => number } {
  let max = 0;
  const db = new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
            new Proxy(statement, {
              get(stmt, key) {
                if (key === "bind") {
                  return (...values: unknown[]) => {
                    max = Math.max(max, values.length);
                    return wrap(stmt.bind(...values));
                  };
                }
                const value: unknown = Reflect.get(stmt, key, stmt);
                return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(stmt) : value;
              },
            });
          return wrap(target.prepare(sql));
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as D1Database;
  return { db, maxBind: () => max };
}

describe("resolveInjuryScope", () => {
  it("stage 按 team/current_team 找登记，跨赛季与 auto_expand=0 排除", async () => {
    const { db } = fixture();
    expect(await resolveInjuryScope(db, descriptor({ scope: "stage", stageId: 70 }))).toEqual({
      ids: [1, 2, 3],
      scopeKey: "70",
    });
    // injury 3 的 team_id 是赛事外的 12：只有 current_team_id=10 能命中它。
    expect(await injuryIdsForEntities(db, [{ teamId: 11, seasonId: 9 }])).toEqual([2]);
    expect(await injuryIdsForEntities(db, [{ teamId: 10, seasonId: 9 }])).toEqual([1, 3]);
  });

  it("tournament 从条目取队、从窗口取赛季；archive 用 archive:<tid>", async () => {
    const { db } = fixture();
    expect(
      await resolveInjuryScope(db, descriptor({ scope: "tournament", stageId: 70, generation: 2, tournamentId: 7 })),
    ).toEqual({ ids: [1, 2, 3], scopeKey: "70:2" });
    expect(
      await resolveInjuryScope(db, descriptor({ scope: "tournament", generation: 0, tournamentId: 7, trigger: "archive" })),
    ).toEqual({ ids: [1, 2, 3], scopeKey: "archive:7" });
  });

  it("players 用一条 json_each 查询；matches 按比赛解析队伍，key 带 m: 前缀", async () => {
    const { db } = fixture();
    const players = await resolveInjuryScope(db, descriptor({ scope: "players", playerIds: [101, 100] }));
    expect(players.ids).toEqual([1, 2]);
    expect(players.scopeKey).toMatch(/^[0-9a-f]{16}$/);
    const reordered = await resolveInjuryScope(db, descriptor({ scope: "players", playerIds: [100, 101] }));
    expect(reordered.scopeKey).toBe(players.scopeKey);

    const matches = await resolveInjuryScope(db, descriptor({ scope: "matches", matchIds: [801] }));
    expect(matches.ids).toEqual([1, 2, 3]);
    expect(matches.scopeKey).toMatch(/^m:[0-9a-f]{16}$/);
  });

  it("显式 injuryIds 与解析结果并集，不替换", async () => {
    const { db } = fixture();
    const result = await resolveInjuryScope(
      db,
      descriptor({ scope: "players", playerIds: [100], injuryIds: [3, 1] }),
    );
    expect(result.ids).toEqual([1, 3]);
  });

  it("matches 每 200 条 id 一条查询：201 条发两次，单条 bind 不超过 D1 的 100 参数", async () => {
    const { db } = fixture();
    const counted = countingDb(db);
    const probe = bindCountingDb(db);
    const ids = Array.from({ length: 201 }, (_, i) => 10_000 + i);
    expect(await entityKeysForMatchIds(counted.db, ids)).toEqual([]);
    expect(counted.count()).toBe(2);
    expect(await entityKeysForMatchIds(probe.db, ids)).toEqual([]);
    expect(probe.maxBind()).toBe(1);
  });

  it("sweep 只取 auto_expand=1，不受赛季限制", async () => {
    const { db } = fixture();
    expect(await resolveInjuryScope(db, descriptor({ scope: "sweep" }))).toEqual({
      ids: [1, 2, 3, 4],
      scopeKey: "hour:test",
    });
  });

  it("injuryIdsForEntities 一次 json_each 查完多组键", async () => {
    const { db } = fixture();
    const counted = countingDb(db);
    expect(await injuryIdsForEntities(counted.db, [])).toEqual([]);
    expect(counted.count()).toBe(0);
    expect(
      await injuryIdsForEntities(counted.db, [
        { teamId: 10, seasonId: 9 },
        { teamId: 11, seasonId: 9 },
      ]),
    ).toEqual([1, 2, 3]);
    expect(counted.count()).toBe(1);
    expect(await injuryIdsForEntities(db, [{ teamId: 10, seasonId: 8 }])).toEqual([4]);
  });
});

describe("scan", () => {
  it("enqueue 只写一行 canonical JSON，重复入队合并", async () => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    const d = descriptor({
      scope: "sweep",
      scopeKey: "hour:2026-12-11T09",
      readModelQueries: ["rebuild=active&kinds=standings,toplists,stats"],
    });
    await enqueueInjuryRecalcScan(env, d);
    await enqueueInjuryRecalcScan(env, d);

    const rows = jobs(sqlite);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "injury-recalc", status: "pending" });
    expect(rows[0].payload).toBe(
      '{"phase":"scan","scope":"sweep","scopeKey":"hour:2026-12-11T09","generation":0,' +
        '"trigger":"cron","actorUserId":null,"readModelQueries":["rebuild=active&kinds=standings,toplists,stats"]}',
    );
  });

  it("scope 与首个 chunk 同一 batch：batch 失败则两者都不留", async () => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    const d = descriptor({ scope: "stage", stageId: 70, generation: 0 });
    await enqueueInjuryRecalcScan(env, d);
    const payload = jobs(sqlite)[0].payload;

    await expect(runInjuryRecalcJob(testEnv(failBatch(db, 1)), payload)).rejects.toThrow("boom");
    expect(scopeRows(sqlite)).toHaveLength(0);
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(0);

    await runInjuryRecalcJob(env, payload);
    const rows = scopeRows(sqlite);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      scope: "stage",
      scope_key: "70",
      generation: 0,
      ids_json: "[1,2,3]",
      cursor: 0,
      chunk_size: 2,
      status: "pending",
    });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toEqual([
      expect.objectContaining({ payload: `{"phase":"chunk","scopeId":${rows[0].id}}` }),
    ]);
  });

  it("pending/running 复用并合并 ids，只保留一个 pending chunk", async () => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    const first = descriptor({ scope: "players", playerIds: [990], injuryIds: [1] });
    await scan(env, sqlite, first);
    await scan(env, sqlite, descriptor({ scope: "players", playerIds: [990], injuryIds: [2] }));

    expect(scopeRows(sqlite)).toHaveLength(1);
    expect(getScope(sqlite, scopeRows(sqlite)[0].id).ids_json).toBe("[1,2]");
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);

    sqlite.prepare("UPDATE injury_recalc_scope SET status = 'running'").run();
    await scan(env, sqlite, descriptor({ scope: "players", playerIds: [990], injuryIds: [3] }));
    const scope = scopeRows(sqlite)[0];
    expect(scope.status).toBe("running");
    expect(scope.ids_json).toBe("[1,2,3]");
  });

  it("pending 但 cursor>0：不重排 ids（cursor 是下标），只确保 chunk 在排队", async () => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    await scan(env, sqlite, descriptor({ scope: "players", playerIds: [990], injuryIds: [2, 3] }));
    const id = scopeRows(sqlite)[0].id;
    sqlite.prepare("UPDATE injury_recalc_scope SET cursor = 1 WHERE id = ?").run(id);

    await scan(env, sqlite, descriptor({ scope: "players", playerIds: [990], injuryIds: [1] }));

    expect(getScope(sqlite, id)).toMatchObject({ ids_json: "[2,3]", cursor: 1, status: "pending" });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);
  });

  it("cursor>0 合并时 scope 已被别的 worker 结束：不覆盖它的查询与 trigger", async () => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    await scan(env, sqlite, descriptor({ scope: "players", playerIds: [990], injuryIds: [2, 3] }));
    const id = scopeRows(sqlite)[0].id;
    sqlite.prepare("UPDATE injury_recalc_scope SET cursor = 1 WHERE id = ?").run(id);
    // 读到 pending 行后立刻改成 done：合并 UPDATE 必须带 status 守卫，不能把终态改回去。
    const racing = testEnv(flipScopeAfterSelect(db, sqlite, "done"));

    await scan(racing, sqlite, descriptor({ scope: "players", playerIds: [990], injuryIds: [1], readModelQueries: ["rebuild=active"] }));

    expect(getScope(sqlite, id)).toMatchObject({
      status: "done",
      cursor: 1,
      ids_json: "[2,3]",
      read_model_queries_json: "[]",
      trigger: "cron",
    });
  });

  it("非 sweep 的 scan payload 可以省略 scopeKey（由解析结果生成）", async () => {
    const { sqlite, db } = fixture();
    const payload = JSON.stringify({
      phase: "scan",
      scope: "stage",
      stageId: 70,
      generation: 0,
      trigger: "cron",
      actorUserId: null,
      readModelQueries: [],
    });

    await runInjuryRecalcJob(testEnv(db), payload);

    expect(scopeRows(sqlite)[0]).toMatchObject({ scope: "stage", scope_key: "70", ids_json: "[1,2,3]" });
  });

  it.each(["done", "failed"])("%s 的 scope 重扫重置游标与计数", async (status) => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    const d = descriptor({ scope: "players", playerIds: [990], injuryIds: [1] });
    await scan(env, sqlite, d);
    const id = scopeRows(sqlite)[0].id;
    sqlite
      .prepare(
        `UPDATE injury_recalc_scope
            SET status = ?, cursor = 1, chunk_size = 1, attempts = 2, failed_count = 2, skipped_count = 1,
                last_skipped_code = 'injury_not_found', read_model_enqueued = 1,
                last_error = 'old', read_model_queries_json = '["rebuild=active"]'
          WHERE id = ?`,
      )
      .run(status, id);
    await scan(env, sqlite, d);

    const scope = getScope(sqlite, id);
    expect(scope).toMatchObject({
      status: "pending",
      cursor: 0,
      chunk_size: 2,
      attempts: 0,
      failed_count: 0,
      skipped_count: 0,
      last_skipped_code: null,
      read_model_enqueued: 0,
      last_error: null,
      ids_json: "[1]",
    });
  });

  it.each([
    ["sweep", descriptor({ scope: "sweep" })],
    ["players", descriptor({ scope: "players", playerIds: [999] })],
    ["stage", descriptor({ scope: "stage", stageId: 999 })],
    ["matches", descriptor({ scope: "matches", matchIds: [999] })],
  ])("空 ids（%s）：不建 scope，只入队映射的读模型", async (_name, d) => {
    const { sqlite, db } = createTestDb();
    const env = testEnv(db);
    await scan(env, sqlite, { ...d, readModelQueries: ["rebuild=x"] });

    expect(scopeRows(sqlite)).toHaveLength(0);
    expect(readModelJobs(sqlite).map((job) => job.payload)).toEqual(["rebuild=x"]);
  });

  it("空 ids（tournament）清 finish 标志并排读模型：不受其他 scope 影响", async () => {
    const { sqlite, db } = createTestDb();
    // 只需赛事/阶段/finish_job，不需要任何伤病行 → 解析结果为空。
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', '', 'x', 'admin')")
      .run();
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
    insertFinishJob(sqlite);
    const env = testEnv(db);
    const d = descriptor({
      scope: "tournament",
      stageId: 70,
      generation: 2,
      tournamentId: 7,
      trigger: "finish",
      readModelQueries: ["rebuild=toplists&tid=7"],
    });

    await scan(env, sqlite, d);
    expect(scopeRows(sqlite)).toHaveLength(0);
    expect(readModelJobs(sqlite).map((job) => job.payload)).toEqual(["rebuild=toplists&tid=7"]);
    expect(sqlGet(sqlite, "SELECT injuries_deferred, read_model_pending FROM finish_job WHERE stage_id = 70")).toEqual({
      injuries_deferred: 0,
      read_model_pending: 0,
    });

    // 其他 scope 在跑时，空 ids 仍然清标志、排读模型（不再让别的 scope 的进度背锅）。
    sqlite.prepare("UPDATE finish_job SET injuries_deferred = 1, read_model_pending = 1").run();
    insertScope(sqlite, { scope: "tournament", scope_key: "70:2", generation: 2, status: "pending" });
    insertScope(sqlite, { scope: "sweep", scope_key: "other", status: "running", ids: [1] });
    await scan(env, sqlite, d);
    expect(sqlGet(sqlite, "SELECT injuries_deferred, read_model_pending FROM finish_job WHERE stage_id = 70")).toEqual({
      injuries_deferred: 0,
      read_model_pending: 0,
    });
    expect(readModelJobs(sqlite).map((job) => job.payload)).toEqual(["rebuild=toplists&tid=7"]);
  });
});

describe("chunk", () => {
  it("cursor 按 chunk_size 推进：中间段 pending 并排下一段，末段 done", async () => {
    const { sqlite, db } = fixture();
    const env = testEnv(db);
    const id = insertScope(sqlite, { ids: [1, 2, 999], queries: ["rebuild=active"], updated_at: STALE });

    await chunk(env, id);
    let scope = getScope(sqlite, id);
    expect(scope).toMatchObject({ cursor: 2, status: "pending", attempts: 0, skipped_count: 0, read_model_enqueued: 0 });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);

    await chunk(env, id);
    scope = getScope(sqlite, id);
    expect(scope).toMatchObject({
      cursor: 3,
      status: "done",
      attempts: 0,
      skipped_count: 1,
      last_skipped_code: "injury_not_found",
      read_model_enqueued: 1,
      failed_count: 0,
    });
    expect(readModelJobs(sqlite).map((j) => j.payload)).toEqual(["rebuild=active"]);
  });

  it("tournament 异常 fail-fast：游标不动、scope failed、不读模型、不清 finish 标志", async () => {
    const { sqlite, db } = fixture();
    insertFinishJob(sqlite);
    const id = insertScope(sqlite, {
      scope: "tournament",
      scope_key: "70:2",
      generation: 2,
      trigger: "finish",
      ids: [1, 2],
      queries: ["rebuild=toplists&tid=7"],
    });
    const env = testEnv(failRecalcFor(db, 2)); // 第 2 条重算抛错

    await expect(chunk(env, id)).rejects.toThrow("boom");

    const scope = getScope(sqlite, id);
    expect(scope).toMatchObject({
      status: "failed",
      cursor: 0,
      failed_count: 1,
      read_model_enqueued: 0,
      last_error: "boom",
    });
    expect(readModelJobs(sqlite)).toHaveLength(0);
    expect(sqlGet(sqlite, "SELECT injuries_deferred, read_model_pending FROM finish_job WHERE stage_id = 70")).toEqual({
      injuries_deferred: 1,
      read_model_pending: 1,
    });
  });

  it("tournament done 清 finish 标志：不因其他 scope 在跑而保留", async () => {
    const { sqlite, db } = fixture();
    insertFinishJob(sqlite);
    insertScope(sqlite, { scope: "sweep", scope_key: "other", status: "pending", ids: [1] });
    const id = insertScope(sqlite, {
      scope: "tournament",
      scope_key: "70:2",
      generation: 2,
      trigger: "finish",
      ids: [999],
      queries: ["rebuild=toplists&tid=7"],
    });

    await chunk(testEnv(db), id);

    expect(getScope(sqlite, id)).toMatchObject({ status: "done", read_model_enqueued: 1 });
    expect(sqlGet(sqlite, "SELECT injuries_deferred, read_model_pending FROM finish_job WHERE stage_id = 70")).toEqual({
      injuries_deferred: 0,
      read_model_pending: 0,
    });
  });

  it("早先 chunk 的失败保留到终态：failed_count 累计、last_error 不清空", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, {
      scope: "sweep",
      ids: [1, 2],
      cursor: 1,
      chunk_size: 1,
      failed_count: 1,
      last_error: "old_boom",
      queries: ["rebuild=active"],
    });

    await chunk(testEnv(db), id);

    expect(getScope(sqlite, id)).toMatchObject({
      cursor: 2,
      status: "failed",
      failed_count: 1,
      last_error: "old_boom",
      read_model_enqueued: 1,
    });
    expect(readModelJobs(sqlite).map((j) => j.payload)).toEqual(["rebuild=active"]);
  });

  it("tournament 预算超限：真实预算耗尽后仍用原始 DB 落 failed、游标不动", async () => {
    const { sqlite, db } = fixture();
    insertFinishJob(sqlite);
    const id = insertScope(sqlite, {
      scope: "tournament",
      scope_key: "70:2",
      generation: 2,
      trigger: "finish",
      ids: [1],
      chunk_size: 1,
      queries: ["rebuild=toplists&tid=7"],
    });
    // 前 2 条是 chunk 自己的读/写，第 3 条核心读取真正耗尽预算。
    const budgeted = exhaustedReadDb(db, 2);

    await expect(chunk(testEnv(budgeted.db), id)).rejects.toBeInstanceOf(DbQueryBudgetExceeded);

    expect(budgeted.rawBatches()).toBe(1);
    expect(getScope(sqlite, id)).toMatchObject({
      status: "failed",
      cursor: 0,
      failed_count: 1,
      last_error: "query_budget_exceeded",
      read_model_enqueued: 0,
    });
    expect(readModelJobs(sqlite)).toHaveLength(0);
    expect(sqlGet(sqlite, "SELECT injuries_deferred, read_model_pending FROM finish_job WHERE stage_id = 70")).toEqual({
      injuries_deferred: 1,
      read_model_pending: 1,
    });
  });

  it("预算超限且 chunk_size>1：降为 1 原地重排，保留本段已记的失败", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, { ids: [1, 2], queries: ["rebuild=active"] });
    // 第 1 条核心读取业务失败（failed_count+1），第 2 条核心读取触发真实预算耗尽。
    const budgeted = exhaustedReadDb(failRecalcFor(db, 1), 3);

    await chunk(testEnv(budgeted.db), id);

    expect(budgeted.rawBatches()).toBe(1);
    expect(getScope(sqlite, id)).toMatchObject({
      chunk_size: 1,
      cursor: 1,
      status: "pending",
      attempts: 0,
      failed_count: 1,
      last_error: "boom",
      read_model_enqueued: 0,
    });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);
  });

  it("降级重排不清上段 failed_count/last_error：本段还没失败时原样保留", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, {
      ids: [1, 2],
      failed_count: 1,
      last_error: "old_boom",
      queries: ["rebuild=active"],
    });
    // 第 1 条自身的第一条查询还没跑完预算就耗尽：降级时不能把上段失败丢掉。
    const budgeted = exhaustedReadDb(db, 3);

    await chunk(testEnv(budgeted.db), id);

    expect(budgeted.rawBatches()).toBe(1);
    expect(getScope(sqlite, id)).toMatchObject({
      chunk_size: 1,
      cursor: 0,
      status: "pending",
      failed_count: 1,
      last_error: "old_boom",
      read_model_enqueued: 0,
    });
  });

  it("tournament chunk_size=2 第二条耗尽：降为 1 重排，不丢 failed_count/last_error", async () => {
    const { sqlite, db } = fixture();
    insertFinishJob(sqlite);
    const id = insertScope(sqlite, {
      scope: "tournament",
      scope_key: "70:2",
      generation: 2,
      trigger: "finish",
      // 5 是 not_auto、6 不存在：都只花 1 条查询就 skip，第二条耗尽预算。
      ids: [5, 6],
      failed_count: 1,
      last_error: "old_boom",
      queries: ["rebuild=toplists&tid=7"],
    });
    const budgeted = exhaustedReadDb(db, 3);

    await chunk(testEnv(budgeted.db), id);

    expect(budgeted.rawBatches()).toBe(1);
    expect(getScope(sqlite, id)).toMatchObject({
      chunk_size: 1,
      cursor: 1,
      status: "pending",
      attempts: 0,
      failed_count: 1,
      skipped_count: 1,
      last_skipped_code: "not_auto",
      last_error: "old_boom",
      read_model_enqueued: 0,
    });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);
  });

  it("未知 trigger 在 chunk 里窄化失败并记入 last_error", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, { ids: [1], trigger: "bogus" });

    await expect(chunk(testEnv(db), id)).rejects.toThrow(/unknown_injury_trigger/);

    const scope = getScope(sqlite, id);
    expect(scope.status).toBe("failed");
    expect(scope.last_error).toMatch(/unknown_injury_trigger/);
  });

  it("sweep 异常推进到下一条；终态 failed 仍入队读模型", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, { ids: [1, 2], queries: ["rebuild=active"] });
    const env = testEnv(failRecalcFor(db, 2));

    await chunk(env, id);

    const scope = getScope(sqlite, id);
    expect(scope).toMatchObject({
      cursor: 2,
      status: "failed",
      attempts: 1,
      failed_count: 1,
      read_model_enqueued: 1,
      last_error: "boom",
    });
    expect(readModelJobs(sqlite).map((j) => j.payload)).toEqual(["rebuild=active"]);
  });

  it("预算超限（非 tournament，chunk_size=1）：真实预算耗尽后用原始 DB 记失败并推进", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, { ids: [1], chunk_size: 1, queries: ["rebuild=active"] });
    const budgeted = exhaustedReadDb(db, 2);

    await chunk(testEnv(budgeted.db), id);

    expect(budgeted.rawBatches()).toBe(1);
    const scope = getScope(sqlite, id);
    expect(scope).toMatchObject({
      cursor: 1,
      status: "failed",
      attempts: 1,
      failed_count: 1,
      read_model_enqueued: 1,
    });
    expect(scope.last_error).toBe("query_budget_exceeded");
    expect(readModelJobs(sqlite).map((j) => j.payload)).toEqual(["rebuild=active"]);
  });

  it("终态无失败时 attempts 清零：上段失败过也不保留", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, {
      ids: [1, 2],
      cursor: 1,
      chunk_size: 1,
      attempts: 2,
      failed_count: 1,
      last_error: "old_boom",
      queries: ["rebuild=active"],
    });

    await chunk(testEnv(db), id);

    expect(getScope(sqlite, id)).toMatchObject({
      cursor: 2,
      status: "failed",
      attempts: 0,
      failed_count: 1,
      last_error: "old_boom",
      read_model_enqueued: 1,
    });
  });

  it("本段失败时 attempts+1：上段失败过则累计", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, {
      ids: [1, 2],
      cursor: 1,
      chunk_size: 1,
      attempts: 2,
      failed_count: 1,
      last_error: "old_boom",
      queries: ["rebuild=active"],
    });

    await chunk(testEnv(failRecalcFor(db, 2)), id);

    expect(getScope(sqlite, id)).toMatchObject({
      cursor: 2,
      status: "failed",
      attempts: 3,
      failed_count: 2,
      last_error: "boom",
      read_model_enqueued: 1,
    });
  });

  it("done 的读模型与 finish 标志同一 batch；batch 失败则 scope 停在 running、不读模型", async () => {
    const { sqlite, db } = fixture();
    insertFinishJob(sqlite);
    const id = insertScope(sqlite, {
      scope: "tournament",
      scope_key: "70:2",
      generation: 2,
      trigger: "finish",
      ids: [999],
      queries: ["rebuild=toplists&tid=7"],
    });

    await expect(chunk(testEnv(failBatch(db, 1)), id)).rejects.toThrow("boom");
    expect(getScope(sqlite, id)).toMatchObject({ status: "running", read_model_enqueued: 0 });
    expect(readModelJobs(sqlite)).toHaveLength(0);
    expect(sqlGet(sqlite, "SELECT injuries_deferred FROM finish_job WHERE stage_id = 70")).toEqual({ injuries_deferred: 1 });

    await chunk(testEnv(db), id);
    expect(getScope(sqlite, id)).toMatchObject({
      status: "done",
      skipped_count: 1,
      read_model_enqueued: 1,
    });
    expect(readModelJobs(sqlite).map((j) => j.payload)).toEqual(["rebuild=toplists&tid=7"]);
    expect(sqlGet(sqlite, "SELECT injuries_deferred, read_model_pending FROM finish_job WHERE stage_id = 70")).toEqual({
      injuries_deferred: 0,
      read_model_pending: 0,
    });
  });

  it("2 条真实登记一个 chunk 不超过 28 条查询", async () => {
    const { sqlite, db } = fixture();
    const counted = countingDb(db);
    const id = insertScope(sqlite, { ids: [1, 2], queries: [] });

    await chunk(testEnv(counted.db), id);

    const scope = getScope(sqlite, id);
    expect(scope.status).toBe("done");
    expect(counted.count()).toBeLessThanOrEqual(28);
    expect(scope.last_query_count).toBeLessThanOrEqual(28);
  });

  it("非法 payload 直接拒绝", async () => {
    const { db } = fixture();
    const env = testEnv(db);
    for (const payload of [
      "",
      "not-json",
      '{"phase":"chunk","scopeId":0}',
      '{"phase":"nope"}',
      '{"phase":"scan","scope":"bogus"}',
      '{"phase":"scan","scope":"sweep","generation":0,"trigger":"cron","actorUserId":null,"readModelQueries":[]}',
    ]) {
      await expect(runInjuryRecalcJob(env, payload)).rejects.toThrow(/invalid_injury_recalc_payload/);
    }
    await expect(
      resolveInjuryScope(db, descriptor({ scope: "stage", stageId: undefined })),
    ).rejects.toThrow(/invalid_injury_recalc_payload/);
  });
});

describe("recoverInjuryScopes", () => {
  it("stale running：attempts+1 重排；第 3 次保持 failed", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, { scope: "stage", scope_key: "70", ids: [1, 2], status: "running", updated_at: STALE });

    await recoverInjuryScopes(db);
    expect(getScope(sqlite, id)).toMatchObject({ status: "pending", attempts: 1 });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);

    for (const expected of [2, 3]) {
      sqlite.prepare("UPDATE background_job SET status = 'failed' WHERE kind = 'injury-recalc'").run();
      sqlite.prepare("UPDATE injury_recalc_scope SET status = 'running', updated_at = ? WHERE id = ?").run(STALE, id);
      await recoverInjuryScopes(db);
      const scope = getScope(sqlite, id);
      expect(scope.attempts).toBe(expected);
      expect(scope.status).toBe(expected >= 3 ? "failed" : "pending");
      if (expected >= 3) expect(scope.last_error).toBe("stale_scope_retry_exhausted");
    }
    expect(
      jobs(sqlite).filter((j) => j.status === "pending" && j.payload.startsWith('{"phase":"chunk"')),
    ).toHaveLength(0);
  });

  it("pending 但没有 chunk：补排 chunk，不计 attempts", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, { scope: "stage", scope_key: "70", ids: [1, 2] });
    await recoverInjuryScopes(db);

    expect(getScope(sqlite, id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(1);
  });

  it("done 但未入队读模型：补入队并标记", async () => {
    const { sqlite, db } = fixture();
    const id = insertScope(sqlite, {
      scope: "sweep",
      ids: [1, 2],
      status: "done",
      cursor: 2,
      queries: ["rebuild=active"],
      read_model_enqueued: 0,
    });
    await recoverInjuryScopes(db);

    expect(getScope(sqlite, id)).toMatchObject({ status: "done", read_model_enqueued: 1 });
    expect(readModelJobs(sqlite).map((j) => j.payload)).toEqual(["rebuild=active"]);
  });

  it("固定查询数：三段恢复合并成一个 batch（3 读 + 1 写）", async () => {
    const { sqlite, db } = fixture();
    for (let i = 0; i < 2; i += 1) {
      insertScope(sqlite, {
        scope: "stage",
        scope_key: `stale:${i}`,
        ids: [1, 2],
        status: "running",
        attempts: 0,
        updated_at: STALE,
      });
    }
    for (let i = 0; i < 3; i += 1) {
      insertScope(sqlite, { scope: "stage", scope_key: `lost:${i}`, ids: [1, 2], status: "pending" });
    }
    for (let i = 0; i < 2; i += 1) {
      insertScope(sqlite, {
        scope: "sweep",
        scope_key: `done:${i}`,
        ids: [1, 2],
        status: "done",
        cursor: 2,
        queries: [`rebuild=active&k=${i}`],
      });
    }
    const counted = countingDb(db);
    const sizes = batchSizesDb(counted.db);

    await recoverInjuryScopes(sizes.db);

    expect(counted.count()).toBe(4);
    expect(sizes.sizes()).toEqual([11]);
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(5);
    expect(readModelJobs(sqlite)).toHaveLength(2);
  });

  it("recover 单 batch 不超 D1 bind 上限：满 10+10+2 条也只用一个 batch", async () => {
    const { sqlite, db } = fixture();
    for (let i = 0; i < 10; i += 1) {
      insertScope(sqlite, {
        scope: "stage",
        scope_key: `stale:${i}`,
        ids: [1, 2],
        status: "running",
        updated_at: STALE,
      });
    }
    for (let i = 0; i < 10; i += 1) {
      insertScope(sqlite, { scope: "stage", scope_key: `lost:${i}`, ids: [1, 2], status: "pending" });
    }
    for (let i = 0; i < 2; i += 1) {
      insertScope(sqlite, {
        scope: "sweep",
        scope_key: `done:${i}`,
        status: "done",
        cursor: 2,
        queries: [`rebuild=a${i}`, `rebuild=b${i}`, `rebuild=c${i}`],
      });
    }
    const probe = bindCountingDb(db);
    const sizes = batchSizesDb(probe.db);

    await recoverInjuryScopes(sizes.db);

    expect(sizes.sizes()).toEqual([38]);
    expect(probe.maxBind()).toBeLessThanOrEqual(100);
    expect(jobs(sqlite).filter((j) => j.payload.startsWith('{"phase":"chunk"'))).toHaveLength(20);
    expect(readModelJobs(sqlite)).toHaveLength(6);
  });

  it("finish deferred：无 scope/无排队 scan 才重建，排队期间不重复计数", async () => {
    const { sqlite, db } = createTestDb();
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', '', 'x', 'admin')")
      .run();
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
    insertFinishJob(sqlite);

    await recoverFinishInjuryDeferred(db);
    let finish = sqlGet<{ injury_recover_attempts: number }>(
      sqlite,
      "SELECT injury_recover_attempts FROM finish_job WHERE stage_id = 70",
    );
    expect(finish?.injury_recover_attempts).toBe(1);
    let scans = jobs(sqlite).filter((j) => j.kind === "injury-recalc" && j.status === "pending");
    expect(scans).toHaveLength(1);
    expect(JSON.parse(scans[0].payload)).toMatchObject({
      phase: "scan",
      scope: "tournament",
      scopeKey: "70:2",
      generation: 2,
      trigger: "finish",
      stageId: 70,
      tournamentId: 7,
      injuryIds: [1, 2],
      readModelQueries: ["rebuild=toplists&tid=7"],
    });

    // 排队期间：不重复重建，也不加计数。
    await recoverFinishInjuryDeferred(db);
    expect(
      jobs(sqlite).filter((j) => j.kind === "injury-recalc" && j.status === "pending"),
    ).toHaveLength(1);
    expect(
      sqlGet<{ injury_recover_attempts: number }>(
        sqlite,
        "SELECT injury_recover_attempts FROM finish_job WHERE stage_id = 70",
      )?.injury_recover_attempts,
    ).toBe(1);

    // 上一轮失败后可以再来一次；到 3 次封顶。
    sqlite.prepare("UPDATE background_job SET status = 'failed' WHERE kind = 'injury-recalc'").run();
    await recoverFinishInjuryDeferred(db);
    expect(
      sqlGet<{ injury_recover_attempts: number }>(
        sqlite,
        "SELECT injury_recover_attempts FROM finish_job WHERE stage_id = 70",
      )?.injury_recover_attempts,
    ).toBe(2);
    sqlite.prepare("UPDATE background_job SET status = 'failed' WHERE kind = 'injury-recalc'").run();
    await recoverFinishInjuryDeferred(db);
    expect(
      sqlGet<{ injury_recover_attempts: number }>(
        sqlite,
        "SELECT injury_recover_attempts FROM finish_job WHERE stage_id = 70",
      )?.injury_recover_attempts,
    ).toBe(3);
    const before = jobs(sqlite).length;
    sqlite.prepare("UPDATE background_job SET status = 'failed' WHERE kind = 'injury-recalc'").run();
    await recoverFinishInjuryDeferred(db);
    expect(jobs(sqlite)).toHaveLength(before);
  });

  it("语义相同的 scan payload（键序不同）也算已排队：json 提取而不是 LIKE 前缀", async () => {
    const { sqlite, db } = createTestDb();
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', '', 'x', 'admin')")
      .run();
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
    insertFinishJob(sqlite);
    sqlite
      .prepare("INSERT INTO background_job (kind, payload, status) VALUES ('injury-recalc', ?, 'pending')")
      .run(
        '{"phase":"scan","scope":"tournament","generation":2,"stageId":70,"tournamentId":7,' +
          '"trigger":"finish","actorUserId":null,"injuryIds":[1,2],"readModelQueries":["rebuild=toplists&tid=7"]}',
      );

    await recoverFinishInjuryDeferred(db);

    expect(jobs(sqlite).filter((job) => job.kind === "injury-recalc")).toHaveLength(1);
    expect(
      sqlGet<{ injury_recover_attempts: number }>(
        sqlite,
        "SELECT injury_recover_attempts FROM finish_job WHERE stage_id = 70",
      )?.injury_recover_attempts,
    ).toBe(0);
  });

  it("固定查询数：多个 finish 重建只用一个 batch", async () => {
    const { sqlite, db } = createTestDb();
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', '', 'x', 'admin')")
      .run();
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
      .run();
    for (const stageId of [70, 71, 72]) {
      sqlite
        .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, 7, 'round_robin', 1)")
        .run(stageId);
      insertFinishJob(sqlite, { stageId });
    }
    const counted = countingDb(db);

    await recoverFinishInjuryDeferred(counted.db);

    expect(counted.count()).toBe(2);
    expect(jobs(sqlite).filter((job) => job.kind === "injury-recalc" && job.status === "pending")).toHaveLength(3);
  });

  it("已有 scope（含 failed）或 read_model_pending=0 时不重建", async () => {
    const { sqlite, db } = createTestDb();
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', '', 'x', 'admin')")
      .run();
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
    insertFinishJob(sqlite);
    insertScope(sqlite, { scope: "tournament", scope_key: "70:2", generation: 2, status: "failed" });

    await recoverFinishInjuryDeferred(db);
    expect(jobs(sqlite)).toHaveLength(0);

    sqlite.prepare("DELETE FROM injury_recalc_scope").run();
    sqlite.prepare("UPDATE finish_job SET read_model_pending = 0").run();
    await recoverFinishInjuryDeferred(db);
    expect(jobs(sqlite)).toHaveLength(0);
  });

  it("新 generation 不被旧 generation 的 scope 挡住", async () => {
    const { sqlite, db } = createTestDb();
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', '', 'x', 'admin')")
      .run();
    sqlite
      .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
    insertFinishJob(sqlite, { generation: 3, recoverAttempts: 0 });
    insertScope(sqlite, { scope: "tournament", scope_key: "70:2", generation: 2, status: "done", cursor: 1, ids: [1] });

    await recoverFinishInjuryDeferred(db);
    const scans = jobs(sqlite).filter((j) => j.kind === "injury-recalc");
    expect(scans).toHaveLength(1);
    expect(JSON.parse(scans[0].payload)).toMatchObject({ scopeKey: "70:3", generation: 3 });
    expect(
      sqlGet<{ injury_recover_attempts: number }>(
        sqlite,
        "SELECT injury_recover_attempts FROM finish_job WHERE stage_id = 70",
      )?.injury_recover_attempts,
    ).toBe(1);
  });
});
