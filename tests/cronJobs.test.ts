// 整点 cron 协调器（Task 6）：scheduled 入队的 cron-hourly 只做 backlog 检查，
// 或一次 batch 入队 6 条 cron-task；业务执行全部在 cron-task 执行器里。
// 真库（node:sqlite）上钉四件事：
//   1) 空库：batch 一次写入 6 条固定链，payload 与协议完全一致，heal/recover 从 0 起跑；
//   2) backlog：pending/running 的 cron-task、或 injury-recalc scope=sweep 排队时不再叠加链；
//      其他 scope 的伤停扫描不算 backlog；
//   3) batch 中途失败：整体回滚，不留半条链；
//   4) 协调器自身查询 ≤4：1 条 backlog SELECT + 1 次 batch。
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { createTestDb, sqlAll } from "./d1";

type JobRow = { id: number; kind: string; payload: string; status: string };

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT id, kind, payload, status FROM background_job ORDER BY id");

// 期望值写死 payload 字面量：实现若改了键序/缺省游标，去重与执行器都认不出这条链。
const COORDINATOR_CHAIN = [
  '{"task":"freeze"}',
  '{"task":"season"}',
  '{"task":"roster"}',
  '{"task":"heal","afterStageId":0}',
  '{"task":"account"}',
  '{"task":"recover","afterId":0}',
];

function seedJob(
  sqlite: DatabaseSync,
  kind: string,
  payload: string,
  status: "pending" | "running" = "pending",
): void {
  sqlite
    .prepare("INSERT INTO background_job (kind, payload, status) VALUES (?, ?, ?)")
    .run(kind, payload, status);
}

function envWith(db: D1Database): Bindings {
  return { DB: db } as unknown as Bindings;
}

type Executed = "first" | "all" | "run" | "raw" | "batch";

const EXEC_METHODS = new Set<string>(["first", "all", "run", "raw"]);

// 统计真实执行次数（口径同 D1：first/all/run/raw 各 1，batch 整批 1），
// 用来看协调器自己有没有偷偷多查库——预算代理只负责抛错，不会告诉我们用了几条。
function countingDb(db: D1Database): { db: D1Database; executed: Executed[] } {
  const executed: Executed[] = [];

  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (prop === "bind" && typeof value === "function") {
          return (...args: unknown[]) =>
            wrapStatement((value as (...a: unknown[]) => D1PreparedStatement).apply(target, args));
        }
        if (typeof prop === "string" && EXEC_METHODS.has(prop) && typeof value === "function") {
          return (...args: unknown[]) => {
            executed.push(prop as Executed);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrapStatement(target.prepare(sql));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          executed.push("batch");
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { db: wrapped, executed };
}

// 第 failAt 条 INSERT 在执行时抛错：真实 D1 的 batch 是原子的，半批失败必须整体回滚。
function dbFailingAtInsert(db: D1Database, failAt: number): D1Database {
  let inserts = 0;
  const failing = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") {
          const bind = Reflect.get(target, "bind", target) as (
            ...args: unknown[]
          ) => D1PreparedStatement;
          return (...args: unknown[]) => failing(bind.apply(target, args));
        }
        if (prop === "__exec") {
          return async () => {
            throw new Error("batch boom");
          };
        }
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith("INSERT")) return stmt;
          inserts += 1;
          return inserts === failAt ? failing(stmt) : stmt;
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runHourlyCron 协调器", () => {
  it("空库：一次 batch 入队 6 条 cron-task，heal/recover 从 0 起跑", async () => {
    const { db, sqlite } = createTestDb();
    const { db: counted, executed } = countingDb(db);

    await runHourlyCron(envWith(counted));

    expect(jobs(sqlite).map(({ kind, payload, status }) => ({ kind, payload, status }))).toEqual(
      COORDINATOR_CHAIN.map((payload) => ({ kind: "cron-task", payload, status: "pending" })),
    );
    // 协调器只花 1 条 backlog SELECT + 1 次 batch，远低于 4 条预算。
    expect(executed).toEqual(["first", "batch"]);
    expect(executed.length).toBeLessThanOrEqual(4);
  });

  it.each([
    ["pending cron-task", "cron-task", '{"task":"roster"}', "pending"],
    ["running cron-task", "cron-task", '{"task":"roster"}', "running"],
    [
      "pending sweep 伤停扫描",
      "injury-recalc",
      '{"phase":"scan","scope":"sweep","scopeKey":"hour","generation":0,"trigger":"cron","actorUserId":null}',
      "pending",
    ],
    [
      "running sweep 伤停扫描",
      "injury-recalc",
      '{"phase":"scan","scope":"sweep","scopeKey":"hour","generation":0,"trigger":"cron","actorUserId":null}',
      "running",
    ],
  ] as const)("有 %s 时不叠加 6 条链", async (_label, kind, payload, status) => {
    const { db, sqlite } = createTestDb();
    seedJob(sqlite, kind, payload, status);
    const { db: counted, executed } = countingDb(db);

    await runHourlyCron(envWith(counted));

    expect(jobs(sqlite).map(({ kind: k, payload: p, status: s }) => ({ kind: k, payload: p, status: s }))).toEqual([
      { kind, payload, status },
    ]);
    expect(executed).toEqual(["first"]);
    expect(executed.length).toBeLessThanOrEqual(4);
  });

  it("非 sweep 的伤停扫描不算 backlog：仍入队 6 条链", async () => {
    const { db, sqlite } = createTestDb();
    seedJob(
      sqlite,
      "injury-recalc",
      '{"phase":"scan","scope":"stage","stageId":4,"generation":0,"trigger":"manual","actorUserId":null}',
    );

    await runHourlyCron(envWith(db));

    expect(jobs(sqlite).map((row) => row.kind)).toEqual([
      "injury-recalc",
      "cron-task",
      "cron-task",
      "cron-task",
      "cron-task",
      "cron-task",
      "cron-task",
    ]);
  });

  it("batch 中途失败：整体回滚，不留半条链", async () => {
    const { db, sqlite } = createTestDb();

    // 第 4 条 INSERT（account）执行时炸，前 3 条已在 batch 事务内写入。
    await expect(runHourlyCron(envWith(dbFailingAtInsert(db, 4)))).rejects.toThrow("batch boom");

    expect(jobs(sqlite)).toEqual([]);
  });
});
