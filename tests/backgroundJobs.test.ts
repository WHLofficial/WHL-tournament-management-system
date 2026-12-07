// background_job 队列（迁移 0043 + worker/lib/background-jobs.ts）：Free-first 后台执行路径。
// 真库（node:sqlite）上钉四件事：
//   1) 入队去重：部分唯一索引只对 pending 生效，同 kind+payload 只排一行；running 期间再入队另排
//   2) claim 抢位语义：pending → running 一次成功，二次 claim 返回 false，attempts 只加一次
//   3) 消费语义：成功 → done；抛错 → failed 带错误文案；未知 kind → failed 且也算 claimed；
//      单条失败不中断同批其他任务；原型链上的同名 kind（constructor）不算 handler
//   4) 超时判死：只动超时的 running 行（pending、刚起的 running、已完成的 done 都不碰）
import { describe, expect, it, vi } from "vitest";
import { createTestDb, sqlAll } from "./d1";
import {
  claimBackgroundJob,
  enqueueBackgroundJob,
  processBackgroundJobs,
  reapStaleBackgroundJobs,
} from "../worker/lib/background-jobs";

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
