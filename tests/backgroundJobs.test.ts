// background_job 队列（迁移 0043 + worker/lib/background-jobs.ts）：Free-first 后台执行路径。
// 真库（node:sqlite）上钉四件事：
//   1) 入队去重：部分唯一索引只对 pending 生效，同 kind+payload 只排一行；running 期间再入队另排
//   2) claim 抢位语义：pending → running 一次成功，二次 claim 返回 false，attempts 只加一次
//   3) 消费语义：成功 → done；抛错 → failed 带错误文案；未知 kind → failed 且也算 claimed；
//      单条失败不中断同批其他任务；原型链上的同名 kind（constructor）不算 handler
//   4) 超时判死：只动超时的 running 行（pending、刚起的 running、已完成的 done 都不碰）
//   5) 过滤参数：onlyKinds 是白名单（[] 表示一条都不跑，不能 fail open）；
//      excludeKinds 是黑名单（[] 等价于不过滤）
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createTestDb, sqlAll } from "./d1";
import {
  claimBackgroundJob,
  enqueueBackgroundJob,
  processBackgroundJobs,
  reapStaleBackgroundJobs,
  runJobRunnerRound,
} from "../worker/lib/background-jobs";
import { reapStaleFinishJobs } from "../worker/lib/finish-jobs";
import { recoverFinishInjuryDeferred, recoverInjuryScopes } from "../worker/lib/injury-recalc";

type JobRow = {
  id: number;
  kind: string;
  payload: string;
  status: string;
  attempts: number;
  last_error: string | null;
  started_at: string | null;
  finished_at: string | null;
};

function jobs(sqlite: ReturnType<typeof createTestDb>["sqlite"]): JobRow[] {
  return sqlAll<JobRow>(sqlite, "SELECT * FROM background_job ORDER BY id");
}

describe("background_job 入队与 claim", () => {
  it("同 kind+payload 只排一行 pending，不同 payload 各排一行", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "rebuild=standings&tid=8");
    await enqueueBackgroundJob(db, "read-model", "rebuild=standings&tid=8");
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");

    const rows = jobs(sqlite);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.payload)).toEqual(["rebuild=standings&tid=8", "rebuild=stats"]);
    expect(rows.every((r) => r.status === "pending" && r.attempts === 0)).toBe(true);
  });

  it("claimBackgroundJob 只成功一次，attempts 递增且 started_at 落库", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const id = jobs(sqlite)[0].id;

    expect(await claimBackgroundJob(db, id)).toBe(true);
    expect(await claimBackgroundJob(db, id)).toBe(false);

    const row = jobs(sqlite)[0];
    expect(row.status).toBe("running");
    expect(row.attempts).toBe(1);
    expect(row.started_at).toBeTruthy();
  });

  it("去重只对 pending 生效：running 期间同 payload 再入队另排一行", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "rebuild=standings&tid=8");
    const id = jobs(sqlite)[0].id;
    expect(await claimBackgroundJob(db, id)).toBe(true);

    await enqueueBackgroundJob(db, "read-model", "rebuild=standings&tid=8");

    const rows = jobs(sqlite);
    expect(rows.map((r) => r.status)).toEqual(["running", "pending"]);
    expect(rows.map((r) => r.payload)).toEqual([
      "rebuild=standings&tid=8",
      "rebuild=standings&tid=8",
    ]);
  });
});

describe("processBackgroundJobs 消费", () => {
  it("handler 成功 → done，计数 claimed/done", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "rebuild=standings&tid=8");
    const seen: string[] = [];

    const counts = await processBackgroundJobs(db, {
      "read-model": async (payload) => {
        seen.push(payload);
      },
    });

    expect(counts).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(seen).toEqual(["rebuild=standings&tid=8"]);
    const row = jobs(sqlite)[0];
    expect(row.status).toBe("done");
    expect(row.finished_at).toBeTruthy();
    expect(row.last_error).toBeNull();
  });

  it("handler 抛错 → failed，last_error 记下错误文案", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const counts = await processBackgroundJobs(db, {
        "read-model": async () => {
          throw new Error("rebuild exploded");
        },
      });

      expect(counts).toEqual({ claimed: 1, done: 0, failed: 1 });
      const row = jobs(sqlite)[0];
      expect(row.status).toBe("failed");
      expect(row.last_error).toContain("rebuild exploded");
      expect(row.finished_at).toBeTruthy();
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("未知 kind → failed 且仍计入 claimed", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const counts = await processBackgroundJobs(db, {});

      expect(counts).toEqual({ claimed: 1, done: 0, failed: 1 });
      const row = jobs(sqlite)[0];
      expect(row.status).toBe("failed");
      expect(row.last_error).toBe("unknown job kind: read-model");
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("原型链同名 kind（constructor）不算 handler，按未知 kind 置 failed", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "constructor" as never, "rebuild=stats");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const counts = await processBackgroundJobs(db, {});

      expect(counts).toEqual({ claimed: 1, done: 0, failed: 1 });
      const row = jobs(sqlite)[0];
      expect(row.status).toBe("failed");
      expect(row.last_error).toBe("unknown job kind: constructor");
    } finally {
      logged.mockRestore();
    }
  });

  it("单条失败不中断批次：未知 kind 之后的好任务照常执行", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "feed" as never, "rebuild=feed");
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: string[] = [];

    try {
      const counts = await processBackgroundJobs(
        db,
        {
          "read-model": async (payload) => {
            seen.push(payload);
          },
        },
        { limit: 2 }
      );

      expect(counts).toEqual({ claimed: 2, done: 1, failed: 1 });
      expect(seen).toEqual(["rebuild=stats"]);
      const byKind = new Map(jobs(sqlite).map((r) => [r.kind, r]));
      expect(byKind.get("feed")).toMatchObject({
        status: "failed",
        last_error: "unknown job kind: feed",
      });
      expect(byKind.get("read-model")?.status).toBe("done");
      expect(byKind.get("read-model")?.finished_at).toBeTruthy();
    } finally {
      logged.mockRestore();
    }
  });
});

// 过滤参数语义：onlyKinds 是白名单，excludeKinds 是黑名单。SQLite 的 kind IN () 匹配不到
// 任何行，所以空白名单只能早退返回零计数——若把 [] 当「不过滤」，限制任务会 fail open
// 把全部 pending 反向消费掉。空黑名单语义相反（没有要排除的 kind），仍是不用过滤。
describe("processBackgroundJobs 过滤参数", () => {
  const handlers = (seen: string[]) => ({
    "cron-hourly": async () => {
      seen.push("cron-hourly");
    },
    "read-model": async (payload: string) => {
      seen.push(`read-model:${payload}`);
    },
    schedule: async (payload: string) => {
      seen.push(`schedule:${payload}`);
    },
  });

  const statuses = (sqlite: ReturnType<typeof createTestDb>["sqlite"]) =>
    Object.fromEntries(
      sqlAll<{ kind: string; status: string }>(
        sqlite,
        "SELECT kind, status FROM background_job ORDER BY id"
      ).map((r) => [r.kind, r.status])
    );

  async function seed(db: ReturnType<typeof createTestDb>["db"]) {
    await enqueueBackgroundJob(db, "cron-hourly", "hourly");
    await enqueueBackgroundJob(db, "schedule", "9");
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
  }

  it("onlyKinds: [] 返回零计数且一行都不动（空白名单不 fail open）", async () => {
    const { db, sqlite } = createTestDb();
    await seed(db);
    const seen: string[] = [];

    const counts = await processBackgroundJobs(db, handlers(seen), { limit: 10, onlyKinds: [] });

    expect(counts).toEqual({ claimed: 0, done: 0, failed: 0 });
    expect(seen).toEqual([]);
    expect(statuses(sqlite)).toEqual({
      "cron-hourly": "pending",
      schedule: "pending",
      "read-model": "pending",
    });
  });

  it("excludeKinds: [] 等价于不过滤：所有 pending 都被消费", async () => {
    const { db, sqlite } = createTestDb();
    await seed(db);
    const seen: string[] = [];

    const counts = await processBackgroundJobs(db, handlers(seen), { limit: 10, excludeKinds: [] });

    expect(counts).toEqual({ claimed: 3, done: 3, failed: 0 });
    expect(seen.sort()).toEqual(["cron-hourly", "read-model:rebuild=stats", "schedule:9"]);
    expect(statuses(sqlite)).toEqual({
      "cron-hourly": "done",
      schedule: "done",
      "read-model": "done",
    });
  });

  it("onlyKinds: [cron-hourly] 只消费 cron，其余保持 pending", async () => {
    const { db, sqlite } = createTestDb();
    await seed(db);
    const seen: string[] = [];

    const counts = await processBackgroundJobs(db, handlers(seen), {
      limit: 10,
      onlyKinds: ["cron-hourly"],
    });

    expect(counts).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(seen).toEqual(["cron-hourly"]);
    expect(statuses(sqlite)).toEqual({
      "cron-hourly": "done",
      schedule: "pending",
      "read-model": "pending",
    });
  });

  it("excludeKinds: [cron-hourly] 消费其余全部，cron 保持 pending", async () => {
    const { db, sqlite } = createTestDb();
    await seed(db);
    const seen: string[] = [];

    const counts = await processBackgroundJobs(db, handlers(seen), {
      limit: 10,
      excludeKinds: ["cron-hourly"],
    });

    expect(counts).toEqual({ claimed: 2, done: 2, failed: 0 });
    expect(seen.sort()).toEqual(["read-model:rebuild=stats", "schedule:9"]);
    expect(statuses(sqlite)).toEqual({
      "cron-hourly": "pending",
      schedule: "done",
      "read-model": "done",
    });
  });
});

// 一次 alarm 的 CPU 预算（DO 默认 30s）必须优先给重任务，且每轮最多一条：
// cron-hourly 自带 20s sweep，schedule 的 16/20 队非对称搜索最坏可到 19.2/26.3s，
// finish phase 墙钟 25s（PHASE_TIME_BUDGET_MS）。两条重任务同轮叠加必超 30s CPU，
// alarm 被杀后 finally 的续挂也跑不到。调度顺序：
//   1) cron-hourly 待办 → 只跑 1 条 cron 就结束（cron handler 自己会排 read-model）
//   2) 否则按入队顺序（created_at/id FIFO）最多领 1 条 heavy，再跑 1 条 read-model
//   3) 没有 heavy 才领 1 条 cron-task（整点链）；它跑了就不补 read-model
//   4) 连 cron-task 都没有，才把本轮的 10 条额度全部给 read-model
// 记录每轮实际跑了哪些任务/载荷；kind 前缀 + payload。
const runnerHandlers = (seen: string[]) => ({
  "cron-hourly": async (payload: string) => {
    seen.push(`cron-hourly:${payload}`);
  },
  "read-model": async (payload: string) => {
    seen.push(`read-model:${payload}`);
  },
  "cron-task": async (payload: string) => {
    seen.push(`cron-task:${payload}`);
  },
  finish: async (payload: string) => {
    seen.push(`finish:${payload}`);
  },
  "injury-recalc": async (payload: string) => {
    seen.push(`injury-recalc:${payload}`);
  },
  schedule: async (payload: string) => {
    seen.push(`schedule:${payload}`);
  },
});

describe("runJobRunnerRound 重任务优先级", () => {
  const statusByPayload = (sqlite: ReturnType<typeof createTestDb>["sqlite"]) =>
    Object.fromEntries(
      sqlAll<{ payload: string; status: string }>(
        sqlite,
        "SELECT payload, status FROM background_job ORDER BY id"
      ).map((r) => [r.payload, r.status])
    );

  it("cron-hourly 待办：整轮只跑 1 条 cron，finish 与 read-model 留到下一轮", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "cron-hourly", "hourly");
    await enqueueBackgroundJob(db, "finish", "70:1:standings");
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const first = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toEqual(["cron-hourly:hourly"]);
    expect(first).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      hourly: "done",
      "70:1:standings": "pending",
      "rebuild=stats": "pending",
    });

    const second = await runJobRunnerRound(db, runnerHandlers(seen));

    // cron 已消费完：本轮按 FIFO 领 finish，再补一条 read-model
    expect(seen).toEqual([
      "cron-hourly:hourly",
      "finish:70:1:standings",
      "read-model:rebuild=stats",
    ]);
    expect(second).toEqual({ claimed: 2, done: 2, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      hourly: "done",
      "70:1:standings": "done",
      "rebuild=stats": "done",
    });
  });

  it("cron-hourly 仍独占：cron-task 与 read-model 都留到下一轮", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "cron-hourly", "hourly");
    await enqueueBackgroundJob(db, "cron-task", '{"task":"freeze"}');
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const counts = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toEqual(["cron-hourly:hourly"]);
    expect(counts).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      hourly: "done",
      '{"task":"freeze"}': "pending",
      "rebuild=stats": "pending",
    });
  });

  it("三类重任务同轮待办：只领最早入队的一条，随后跑 1 条 read-model", async () => {
    const { db, sqlite } = createTestDb();
    const at = (minute: number) => `2026-12-11T10:${String(minute).padStart(2, "0")}:00.000Z`;
    sqlite
      .prepare("INSERT INTO background_job (kind, payload, created_at) VALUES ('finish', ?, ?)")
      .run("70:1:standings", at(1));
    sqlite
      .prepare("INSERT INTO background_job (kind, payload, created_at) VALUES ('injury-recalc', ?, ?)")
      .run('{"phase":"chunk","scopeId":7}', at(2));
    sqlite
      .prepare("INSERT INTO background_job (kind, payload, created_at) VALUES ('schedule', ?, ?)")
      .run("9", at(3));
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const first = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toEqual(["finish:70:1:standings", "read-model:rebuild=stats"]);
    expect(first).toEqual({ claimed: 2, done: 2, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      "70:1:standings": "done",
      '{"phase":"chunk","scopeId":7}': "pending",
      "9": "pending",
      "rebuild=stats": "done",
    });

    await runJobRunnerRound(db, runnerHandlers(seen));
    await runJobRunnerRound(db, runnerHandlers(seen));

    // 每轮最多一条 heavy：第二、三轮依次消费 injury-recalc 与 schedule
    expect(seen).toEqual([
      "finish:70:1:standings",
      "read-model:rebuild=stats",
      'injury-recalc:{"phase":"chunk","scopeId":7}',
      "schedule:9",
    ]);
    expect(statusByPayload(sqlite)).toEqual({
      "70:1:standings": "done",
      '{"phase":"chunk","scopeId":7}': "done",
      "9": "done",
      "rebuild=stats": "done",
    });
  });

  it("两条 schedule 待办：每轮只跑一条 + 一条 read-model，下一轮补第二条", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "schedule", "9");
    await enqueueBackgroundJob(db, "schedule", "10");
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const first = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toEqual(["schedule:9", "read-model:rebuild=stats"]);
    expect(first).toEqual({ claimed: 2, done: 2, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      "9": "done",
      "10": "pending",
      "rebuild=stats": "done",
    });

    const second = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toEqual(["schedule:9", "read-model:rebuild=stats", "schedule:10"]);
    expect(second).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      "9": "done",
      "10": "done",
      "rebuild=stats": "done",
    });
  });

  it("injury-recalc + read-model：heavy 与一条 read-model 同轮消费", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "injury-recalc", '{"phase":"chunk","scopeId":7}');
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const counts = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toEqual([
      'injury-recalc:{"phase":"chunk","scopeId":7}',
      "read-model:rebuild=stats",
    ]);
    expect(counts).toEqual({ claimed: 2, done: 2, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      '{"phase":"chunk","scopeId":7}': "done",
      "rebuild=stats": "done",
    });
  });

  it("heavy + cron-task + read-model：只跑 heavy 与 1 条 read-model，cron-task 留 pending", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "finish", "70:1:standings");
    await enqueueBackgroundJob(db, "cron-task", '{"task":"freeze"}');
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const counts = await runJobRunnerRound(db, runnerHandlers(seen));

    // 用户可见的重任务不能被整点链挡在后面；cron-task 顺延到下一轮。
    expect(seen).toEqual(["finish:70:1:standings", "read-model:rebuild=stats"]);
    expect(counts).toEqual({ claimed: 2, done: 2, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      "70:1:standings": "done",
      '{"task":"freeze"}': "pending",
      "rebuild=stats": "done",
    });
  });

  it("没有 heavy：本轮 10 条额度全部给 read-model，剩余留到下一轮", async () => {
    const { db, sqlite } = createTestDb();
    for (let i = 0; i < 12; i += 1) {
      await enqueueBackgroundJob(db, "read-model", `rebuild=r${i}`);
    }
    const seen: string[] = [];

    const counts = await runJobRunnerRound(db, runnerHandlers(seen));

    expect(seen).toHaveLength(10);
    expect(seen[0]).toBe("read-model:rebuild=r0");
    expect(seen[9]).toBe("read-model:rebuild=r9");
    expect(counts).toEqual({ claimed: 10, done: 10, failed: 0 });
    expect(
      sqlAll<{ payload: string }>(
        sqlite,
        "SELECT payload FROM background_job WHERE status = 'pending' ORDER BY id"
      )
    ).toEqual([{ payload: "rebuild=r10" }, { payload: "rebuild=r11" }]);

    const rest = await runJobRunnerRound(db, runnerHandlers(seen));
    expect(rest).toEqual({ claimed: 2, done: 2, failed: 0 });
  });

  it("没有 heavy 但有 cron-task：本轮只跑 1 条 cron-task，read-model 留 pending", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "cron-task", '{"task":"freeze"}');
    await enqueueBackgroundJob(db, "cron-task", '{"task":"season"}');
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const seen: string[] = [];

    const first = await runJobRunnerRound(db, runnerHandlers(seen));

    // 整点链一轮只推进一条，且不与 read-model 同轮叠加。
    expect(seen).toEqual(['cron-task:{"task":"freeze"}']);
    expect(first).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(statusByPayload(sqlite)).toEqual({
      '{"task":"freeze"}': "done",
      '{"task":"season"}': "pending",
      "rebuild=stats": "pending",
    });

    const second = await runJobRunnerRound(db, runnerHandlers(seen));

    // 链没跑完，read-model 继续等：下一轮仍先给 cron-task。
    expect(seen).toEqual(['cron-task:{"task":"freeze"}', 'cron-task:{"task":"season"}']);
    expect(second).toEqual({ claimed: 1, done: 1, failed: 0 });

    const third = await runJobRunnerRound(db, runnerHandlers(seen));

    // 链清空后才轮到 read-model。
    expect(seen).toEqual([
      'cron-task:{"task":"freeze"}',
      'cron-task:{"task":"season"}',
      "read-model:rebuild=stats",
    ]);
    expect(third).toEqual({ claimed: 1, done: 1, failed: 0 });
  });
});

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

describe("alarm 固定查询数", () => {
  it("reaper + 一轮 heavy/read-model + 两项恢复 ≤20；叠加 28 条 phase 预算 ≤48", async () => {
    const { db } = createTestDb();
    await enqueueBackgroundJob(db, "finish", "70:1:standings");
    await enqueueBackgroundJob(db, "read-model", "rebuild=stats");
    const counted = countingDb(db);
    const seen: string[] = [];
    const cutoff = "2026-12-11T12:00:00.000Z";

    await reapStaleBackgroundJobs(counted.db, cutoff);
    const counts = await runJobRunnerRound(counted.db, runnerHandlers(seen));
    await reapStaleFinishJobs(counted.db, cutoff);
    await recoverInjuryScopes(counted.db);
    await recoverFinishInjuryDeferred(counted.db);

    expect(counts).toEqual({ claimed: 2, done: 2, failed: 0 });
    // 固定开销：后台 reaper 1 + cron 探测 1 + heavy 3 + read-model 3 + finish reaper 1
    // + 恢复 3~4 + finish deferred 1~2 = 14~15 条；预算 20 留出余量。
    expect(counted.count()).toBeLessThanOrEqual(20);
    expect(counted.count() + 28).toBeLessThanOrEqual(48);
  });
});

// 请求路径只做一次 INSERT / 一次批量写并 202；重任务只由 JobRunnerDO 的 alarm 消费。
// 任何一处 waitUntil(run*) 都会把重计算塞回请求生命周期（Free 的 CPU 预算很小）。
describe("请求路径不 waitUntil 重任务", () => {
  it("worker 源码里没有 waitUntil(runFinishJob/runInjuryRecalcJob/runScheduleJob)", () => {
    const root = fileURLToPath(new URL("../worker/", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts")) files.push(full);
      }
    };
    walk(root);

    const forbidden = [
      "waitUntil(runFinishJob",
      "waitUntil(runInjuryRecalcJob",
      "waitUntil(runScheduleJob",
    ];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      for (const pattern of forbidden) expect(src, file).not.toContain(pattern);
    }
  });
});

describe("reapStaleBackgroundJobs 超时判死", () => {
  it("只把超时的 running 行置 failed，pending、刚起的 running、旧 done 都不动", async () => {
    const { db, sqlite } = createTestDb();
    await enqueueBackgroundJob(db, "read-model", "stale");
    await enqueueBackgroundJob(db, "read-model", "fresh");
    await enqueueBackgroundJob(db, "read-model", "queued");
    await enqueueBackgroundJob(db, "read-model", "finished");
    sqlite
      .prepare("UPDATE background_job SET status = 'running', started_at = ? WHERE payload = ?")
      .run("2020-01-01T00:00:00.000Z", "stale");
    sqlite
      .prepare("UPDATE background_job SET status = 'running', started_at = ? WHERE payload = ?")
      .run("2026-12-07T21:00:00.000Z", "fresh");
    sqlite
      .prepare("UPDATE background_job SET status = 'done', started_at = ? WHERE payload = ?")
      .run("2020-01-01T00:00:00.000Z", "finished");

    const cutoff = "2026-12-07T20:55:00.000Z";
    expect(await reapStaleBackgroundJobs(db, cutoff)).toBe(1);

    const byPayload = new Map(jobs(sqlite).map((r) => [r.payload, r]));
    expect(byPayload.get("stale")).toMatchObject({ status: "failed", last_error: "stale" });
    expect(byPayload.get("stale")?.finished_at).toBeTruthy();
    expect(byPayload.get("fresh")?.status).toBe("running");
    expect(byPayload.get("fresh")?.last_error).toBeNull();
    expect(byPayload.get("queued")).toMatchObject({
      status: "pending",
      started_at: null,
      last_error: null,
    });
    expect(byPayload.get("finished")?.status).toBe("done");
    expect(byPayload.get("finished")?.last_error).toBeNull();
  });
});
