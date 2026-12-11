// D1 查询预算（finish design §8.1）：一个 phase 最多 28 条查询。
// 真 D1 的计费口径：prepare(...).first/all/run/raw 各 1 条，batch 整批 1 条，exec 1 条。
// 预算在查询执行前扣减：第 29 条必须直接抛错，不能先落库再报预算超限。
import { describe, expect, it } from "vitest";
import { budgetedD1, DbQueryBudgetExceeded } from "../worker/lib/db-budget";

type Executed = { method: string; sql: string; args: unknown[] };

type FakeStmt = {
  bind: (...values: unknown[]) => FakeStmt;
  first: () => Promise<unknown>;
  all: () => Promise<unknown>;
  run: () => Promise<unknown>;
  raw: () => Promise<unknown>;
};

function fakeD1() {
  const executed: Executed[] = [];
  const created: FakeStmt[] = [];
  const batches: unknown[][] = [];

  const make = (sql: string, args: unknown[]): FakeStmt => {
    const stmt: FakeStmt = {
      bind: (...values) => make(sql, values),
      first: async () => {
        executed.push({ method: "first", sql, args });
        return { sql };
      },
      all: async () => {
        executed.push({ method: "all", sql, args });
        return { results: [] };
      },
      run: async () => {
        executed.push({ method: "run", sql, args });
        return { meta: { changes: 1 } };
      },
      raw: async () => {
        executed.push({ method: "raw", sql, args });
        return [];
      },
    };
    created.push(stmt);
    return stmt;
  };

  const db = {
    prepare: (sql: string) => make(sql, []),
    batch: async (statements: unknown[]) => {
      batches.push(statements);
      executed.push({ method: "batch", sql: "", args: [statements.length] });
      return statements.map(() => ({ success: true, meta: { changes: 1 }, results: [] }));
    },
    exec: async (sql: string) => {
      executed.push({ method: "exec", sql, args: [] });
      return { count: 1, duration: 0 };
    },
  };

  return { db: db as unknown as D1Database, executed, created, batches };
}

describe("budgetedD1", () => {
  it("28 条放行，第 29 条抛错且不执行", async () => {
    const { db, executed } = fakeD1();
    const budget = budgetedD1(db, 28);

    for (let i = 0; i < 28; i++) {
      const row = await budget.db.prepare(`SELECT ${i}`).first<{ sql: string }>();
      expect(row?.sql).toBe(`SELECT ${i}`);
    }

    expect(budget.used()).toBe(28);
    expect(executed).toHaveLength(28);
    expect(() => budget.assert()).not.toThrow();

    const error = await budget.db
      .prepare("SELECT 29")
      .first()
      .then(
        () => null,
        (cause: unknown) => cause,
      );

    expect(error).toBeInstanceOf(DbQueryBudgetExceeded);
    expect((error as DbQueryBudgetExceeded).used).toBe(29);
    expect((error as DbQueryBudgetExceeded).limit).toBe(28);
    expect(budget.used()).toBe(29);
    // 第 29 条在执行前就被拦下，没有落到数据库
    expect(executed).toHaveLength(28);
  });

  it("bind 链不计数，执行时按最终参数计 1 条", async () => {
    const { db, executed } = fakeD1();
    const budget = budgetedD1(db, 28);

    const row = await budget.db.prepare("SELECT ?").bind(7).bind(8).first<{ sql: string }>();

    expect(row?.sql).toBe("SELECT ?");
    expect(executed).toEqual([{ method: "first", sql: "SELECT ?", args: [8] }]);
    expect(budget.used()).toBe(1);
  });

  it("first/all/run/raw/exec 各计 1 条", async () => {
    const { db } = fakeD1();
    const budget = budgetedD1(db, 28);

    await budget.db.prepare("a").first();
    await budget.db.prepare("b").all();
    await budget.db.prepare("c").run();
    await budget.db.prepare("d").raw();
    await budget.db.exec("e");

    expect(budget.used()).toBe(5);
  });

  it("batch 整批只计 1 条，并把原始语句交给底层", async () => {
    const { db, created, batches, executed } = fakeD1();
    const budget = budgetedD1(db, 28);

    const first = budget.db.prepare("UPDATE a");
    const second = budget.db.prepare("UPDATE b");
    await budget.db.batch([first, second]);

    expect(budget.used()).toBe(1);
    expect(executed.map((entry) => entry.method)).toEqual(["batch"]);
    // D1 batch 只接受原始语句对象，预算代理需要先解包
    expect(batches[0][0]).toBe(created[0]);
    expect(batches[0][1]).toBe(created[1]);
  });

  it("assert() 在超限后抛错，未超限不抛", async () => {
    const { db } = fakeD1();
    const budget = budgetedD1(db, 1);

    await budget.db.prepare("a").first();
    expect(() => budget.assert()).not.toThrow();

    await expect(budget.db.prepare("b").first()).rejects.toBeInstanceOf(DbQueryBudgetExceeded);
    expect(() => budget.assert()).toThrow(DbQueryBudgetExceeded);
  });
});
