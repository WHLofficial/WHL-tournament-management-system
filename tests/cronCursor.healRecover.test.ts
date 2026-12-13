// heal / recover 的游标语义（Task 3）：afterStageId / afterId 之后按 id 升序取 limit 条，
// 游标推进到本批最后一条「尝试过」的行——失败也算，一条坏行不能卡死整条 cron 链。
// Task 5 的 cron-task 靠 attempted / lastStageId / lastId 决定是否续跑下一 chunk。
//
// heal 用假 DB：补跑一个欠账会牵出榜/晋级/自动填位一长串查询，这里只钉「选了哪几个 stage」；
// fake 按游标参数过滤行，所以漏传参数会直接反映到 lastStageId 上。
// recover 用真库：SQL 本身（状态 + created_at + id > ?）就是要验证的部分。

import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestDb, sqlGet } from "./d1";
import { healPendingRebuilds } from "../worker/lib/rebuild-guard";
import { recoverScheduleJobs } from "../worker/lib/schedule-jobs";
import type { Bindings } from "../worker/env";

const MIN = 60 * 1000;

// ---------- heal ----------

type PendingRow = { stage_id: number; tournament_id: number; source: string };

/**
 * 假 DB：rebuild_pending 的扫描按参数过滤（模拟 WHERE stage_id > ? ORDER BY stage_id LIMIT ?），
 * 其余查询让补跑走「阶段已被删除」的退化路径（空阶段表 ⇒ 没有要算的语句），
 * 这样成功/失败只取决于 failFollowUp 开关，断言只看游标。
 */
function fakeHealDb(pending: number[], opts: { failFollowUp?: boolean } = {}) {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const rows: PendingRow[] = pending.map((id) => ({ stage_id: id, tournament_id: 7, source: "generate" }));
  const db = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...bound: unknown[]) {
          args = bound;
          return stmt;
        },
        async all<T>(): Promise<{ results: T[] }> {
          calls.push({ sql, args });
          if (sql.includes("FROM rebuild_pending")) {
            const [after, limit] = args as [number, number];
            return { results: rows.filter((r) => r.stage_id > after).slice(0, limit) as T[] };
          }
          return { results: [] as T[] };
        },
        async first<T>(): Promise<T | null> {
          calls.push({ sql, args });
          if (opts.failFollowUp) throw new Error("补跑失败");
          return null;
        },
        async run() {
          calls.push({ sql, args });
          return { meta: { changes: 1, last_row_id: 0 } };
        },
      };
      return stmt;
    },
    async batch(statements: unknown[]) {
      calls.push({ sql: "batch", args: [statements.length] });
      return [];
    },
  } as unknown as D1Database;
  return { db, calls };
}

const scanCall = (calls: Array<{ sql: string; args: unknown[] }>) =>
  calls.find((c) => c.sql.includes("FROM rebuild_pending"));
const followUpCall = (calls: Array<{ sql: string; args: unknown[] }>) =>
  calls.find((c) => c.sql.includes("FROM stage s"));

describe("healPendingRebuilds 游标", () => {
  it("afterStageId 之后取 limit 条：attempted=1，lastStageId=本批最后一条", async () => {
    const { db, calls } = fakeHealDb([3, 4, 5]);

    const r = await healPendingRebuilds({ DB: db }, { afterStageId: 3, limit: 1, logger: () => {} });

    expect(r).toEqual({ healed: 1, failed: 0, attempted: 1, lastStageId: 4 });
    // 游标与批量真正进了 SQL，不是扫全表后截断
    expect(scanCall(calls)?.args).toEqual([3, 1]);
    // 只补跑 4；3 被游标挡掉，5 被 limit 截掉
    expect(followUpCall(calls)?.args).toEqual([4]);
  });

  it("补跑抛错也推进游标：attempted=1、lastStageId=4、failed=1，下一轮从 4 继续", async () => {
    const { db, calls } = fakeHealDb([3, 4, 5], { failFollowUp: true });

    const first = await healPendingRebuilds({ DB: db }, { afterStageId: 3, limit: 1, logger: () => {} });
    expect(first).toEqual({ healed: 0, failed: 1, attempted: 1, lastStageId: 4 });
    expect(followUpCall(calls)?.args).toEqual([4]);

    // 坏行不阻塞：下一轮游标已是 4，选中的是 5 而不是又回到 4
    const next = await healPendingRebuilds({ DB: db }, { afterStageId: first.lastStageId ?? 0, limit: 1, logger: () => {} });
    expect(next).toEqual({ healed: 0, failed: 1, attempted: 1, lastStageId: 5 });
    expect(calls.filter((c) => c.sql.includes("FROM stage s")).at(-1)?.args).toEqual([5]);
  });

  it("空批：attempted=0、lastStageId=null，调用方据此结束链", async () => {
    const { db } = fakeHealDb([3, 4, 5]);

    const r = await healPendingRebuilds({ DB: db }, { afterStageId: 5, limit: 1, logger: () => {} });

    expect(r).toEqual({ healed: 0, failed: 0, attempted: 0, lastStageId: null });
  });
});

// ---------- recover ----------

function seedStaleJobs(ids: number[]): { sqlite: ReturnType<typeof createTestDb>["sqlite"]; db: D1Database } {
  const { sqlite, db } = createTestDb();
  const stmt = sqlite.prepare(
    `INSERT INTO schedule_job
       (id, tournament_id, stage_id, kind, mode, status, seed, budget_ms, created_by, created_at)
     VALUES (?, 7, ?, 'generate_double', 'asymmetric', ?, 42, 15000, 1, ?)`
  );
  ids.forEach((id, i) => {
    stmt.run(id, 70 + i, i === 0 ? "running" : "pending", new Date(Date.now() - 11 * MIN).toISOString());
  });
  return { sqlite, db };
}

const jobStatus = (sqlite: ReturnType<typeof createTestDb>["sqlite"], id: number) =>
  sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job WHERE id = ?", id)!.status;

/** UPDATE schedule_job 命中指定 id 时抛错，其余语句照常走真库。 */
function failUpdateFor(db: D1Database, jobId: number): D1Database {
  return {
    prepare(sql: string) {
      const inner = db.prepare(sql);
      let args: unknown[] = [];
      const stmt = {
        bind(...bound: unknown[]) {
          args = bound;
          inner.bind(...bound);
          return stmt;
        },
        first: () => inner.first(),
        all: () => inner.all(),
        run: () => {
          if (/^\s*UPDATE schedule_job/i.test(sql) && args.includes(jobId)) {
            return Promise.reject(new Error("update boom"));
          }
          return inner.run();
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("recoverScheduleJobs 游标", () => {
  it("afterId 之后取 limit 条：attempted=2，lastId 是本批最后一条，更早的行不动", async () => {
    const { sqlite, db } = seedStaleJobs([9, 10, 11]);

    const r = await recoverScheduleJobs({ DB: db } as unknown as Bindings, { afterId: 9, limit: 2 });

    expect(r).toEqual({ attempted: 2, lastId: 11 });
    expect(jobStatus(sqlite, 9)).toBe("running");
    expect(jobStatus(sqlite, 10)).toBe("failed");
    expect(jobStatus(sqlite, 11)).toBe("failed");
  });

  it("单条 update 抛错不阻塞第二条：attempted 与 lastId 仍推进到本批最后", async () => {
    const { sqlite, db } = seedStaleJobs([9, 10, 11]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    const r = await recoverScheduleJobs({ DB: failUpdateFor(db, 10) } as unknown as Bindings, { afterId: 9, limit: 2 });

    expect(r).toEqual({ attempted: 2, lastId: 11 });
    // 10 没判死（下一轮还在），但 11 照常处理——坏行不能卡住整条链
    expect(jobStatus(sqlite, 10)).toBe("pending");
    expect(jobStatus(sqlite, 11)).toBe("failed");
    expect(err).toHaveBeenCalledWith(expect.stringContaining("任务 10 超时标记失败"));
  });

  it("扫描本身失败仍 throw：交给 job 记为 failed", async () => {
    const badDb = {
      prepare() {
        throw new Error("db down");
      },
    } as unknown as D1Database;

    await expect(
      recoverScheduleJobs({ DB: badDb } as unknown as Bindings, { afterId: 0, limit: 3 })
    ).rejects.toThrow("db down");
  });

  it("空批：attempted=0、lastId=null", async () => {
    const { db } = seedStaleJobs([9, 10, 11]);

    const r = await recoverScheduleJobs({ DB: db } as unknown as Bindings, { afterId: 11, limit: 2 });

    expect(r).toEqual({ attempted: 0, lastId: null });
  });
});
