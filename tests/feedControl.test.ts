// feed 入队控制（Task 3）：feed_meta 为唯一控制状态；入队守卫、退避、cron 维护与增量重试。
import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import type { Bindings } from "../worker/env";
import { applyMigrations, createTestD1, sqlAll } from "./d1";
import {
  FEED_FULL_FORCE_PAYLOAD,
  FEED_FULL_PAYLOAD,
  enqueueFeedFullSeed,
  enqueueFeedIncrementalRetry,
  enqueueFeedRebuild,
  enqueueFeedRebuildForTeam,
  enqueueFeedTopRefresh,
  enqueueFeedWeeklyRefresh,
  feedScopeTournamentIdsForTeam,
  runFeedCronMaintenance,
} from "../worker/lib/feed-control";
import { getFeedMeta, setFeedMeta, type FeedMetaKey } from "../worker/lib/feed-store";
import { writeReadModel } from "../worker/lib/read-model";
import { shanghaiMonday } from "../worker/lib/feedNews";

type JobRow = { id: number; kind: string; payload: string; status: string };

const ISO = "2026-01-01T00:00:00.000Z";

function fresh(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
}

function envOf(db: D1Database, withCompute = true): Bindings {
  return {
    DB: db,
    COMPUTE: withCompute ? {} : undefined,
  } as unknown as Bindings;
}

function jobs(sqlite: DatabaseSync): JobRow[] {
  return sqlAll<JobRow>(sqlite, "SELECT id, kind, payload, status FROM background_job ORDER BY id");
}

function payloads(sqlite: DatabaseSync): string[] {
  return jobs(sqlite).map((j) => j.payload);
}

function insertJob(
  sqlite: DatabaseSync,
  payload: string,
  status: "pending" | "running" | "failed" | "done" = "pending",
  kind = "read-model",
): void {
  sqlite
    .prepare("INSERT INTO background_job (kind, payload, status) VALUES (?, ?, ?)")
    .run(kind, payload, status);
}

async function seedMeta(db: D1Database, patch: Record<FeedMetaKey, string>): Promise<void> {
  for (const [key, value] of Object.entries(patch) as Array<[FeedMetaKey, string]>) {
    await setFeedMeta(db, key, value);
  }
}

const nowIso = (): string => new Date().toISOString();
const secondsAgo = (n: number): string => new Date(Date.now() - n * 1000).toISOString();
const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();

describe("feed 入队常量", () => {
  it("全量载荷字符串精确匹配", () => {
    expect(FEED_FULL_PAYLOAD).toBe("rebuild=feed");
    expect(FEED_FULL_FORCE_PAYLOAD).toBe("rebuild=feed&force=1");
  });
});

describe("enqueueFeedRebuild", () => {
  it("有 COMPUTE 时写入 rebuild=feed&tid=7 的 pending read-model 任务", async () => {
    const { sqlite, db } = fresh();
    expect(await enqueueFeedRebuild(envOf(db), 7)).toBe("enqueued");
    expect(jobs(sqlite)).toMatchObject([
      { kind: "read-model", payload: "rebuild=feed&tid=7", status: "pending" },
    ]);
  });

  it("无 COMPUTE 时不写任务并返回 skipped", async () => {
    const { sqlite, db } = fresh();
    expect(await enqueueFeedRebuild(envOf(db, false), 7)).toBe("skipped");
    expect(jobs(sqlite)).toEqual([]);
  });

  it("入队抛错被捕获、记 console.error，返回 skipped 不抛", async () => {
    const brokenDb = {
      prepare() {
        throw new Error("boom");
      },
    } as unknown as D1Database;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(enqueueFeedRebuild(envOf(brokenDb), 7)).resolves.toBe("skipped");
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("enqueueFeedFullSeed", () => {
  it("未 seeded：写入 rebuild=feed，seed_attempts 0→1、seed_last_attempt_at 落时间", async () => {
    const { sqlite, db } = fresh();
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("enqueued");
    expect(payloads(sqlite)).toEqual(["rebuild=feed"]);
    const meta = await getFeedMeta(db);
    expect(meta.seed_attempts).toBe("1");
    expect(Number.isNaN(Date.parse(meta.seed_last_attempt_at))).toBe(false);
  });

  it("第一次后 30 分钟内再调：skipped 不增行不增 attempts", async () => {
    const { sqlite, db } = fresh();
    await enqueueFeedFullSeed(envOf(db));
    sqlite.prepare("UPDATE background_job SET status = 'done'").run();
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("skipped");
    expect(jobs(sqlite)).toHaveLength(1);
    expect((await getFeedMeta(db)).seed_attempts).toBe("1");
  });

  it("seed_last_attempt_at 在 31 分钟前：再次 enqueued，attempts 递增到 2", async () => {
    const { sqlite, db } = fresh();
    await enqueueFeedFullSeed(envOf(db));
    sqlite.prepare("UPDATE background_job SET status = 'done'").run();
    await setFeedMeta(db, "seed_last_attempt_at", minutesAgo(31));
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("enqueued");
    expect(jobs(sqlite)).toHaveLength(2);
    const meta = await getFeedMeta(db);
    expect(meta.seed_attempts).toBe("2");
    expect(Date.parse(meta.seed_last_attempt_at)).toBeGreaterThan(Date.now() - 60_000);
  });

  it("非法 seed_attempts / seed_last_attempt_at 按 0 处理：只入队一次并写回 attempts=1", async () => {
    const { sqlite, db } = fresh();
    await seedMeta(db, { seed_attempts: "abc", seed_last_attempt_at: "not-a-date" });
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("enqueued");
    expect(jobs(sqlite)).toHaveLength(1);
    const meta = await getFeedMeta(db);
    expect(meta.seed_attempts).toBe("1");
    expect(Number.isNaN(Date.parse(meta.seed_last_attempt_at))).toBe(false);
  });

  it("attempts>=3 后退避改为 6 小时（5h 前 skipped，6h 前 enqueued）", async () => {
    const { sqlite, db } = fresh();
    await seedMeta(db, { seed_attempts: "3", seed_last_attempt_at: minutesAgo(300) });
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("skipped");
    await setFeedMeta(db, "seed_last_attempt_at", minutesAgo(361));
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("enqueued");
    expect(jobs(sqlite)).toHaveLength(1);
    expect((await getFeedMeta(db)).seed_attempts).toBe("4");
  });

  it("force:true 在 seeded=1 且 feed/0 可用、attempts=3 时立即写 force 载荷，attempts 重置后写 1", async () => {
    const { sqlite, db } = fresh();
    await seedMeta(db, {
      seeded: "1",
      seed_attempts: "3",
      seed_last_attempt_at: nowIso(),
    });
    await writeReadModel(db, "feed", 0, JSON.stringify({ items: [] }));
    expect(await enqueueFeedFullSeed(envOf(db), { force: true })).toBe("enqueued");
    expect(payloads(sqlite)).toEqual(["rebuild=feed&force=1"]);
    const meta = await getFeedMeta(db);
    expect(meta.seed_attempts).toBe("1");
    expect(Number.isNaN(Date.parse(meta.seed_last_attempt_at))).toBe(false);
  });

  it("force 遇到活跃全量任务时先去重：skipped 且不重置 attempts", async () => {
    const { sqlite, db } = fresh();
    const last = minutesAgo(1);
    await seedMeta(db, {
      seeded: "1",
      seed_attempts: "3",
      seed_last_attempt_at: last,
    });
    await writeReadModel(db, "feed", 0, JSON.stringify({ items: [] }));
    insertJob(sqlite, "rebuild=feed", "pending");
    expect(await enqueueFeedFullSeed(envOf(db), { force: true })).toBe("skipped");
    expect(jobs(sqlite)).toHaveLength(1);
    const meta = await getFeedMeta(db);
    expect(meta.seed_attempts).toBe("3");
    expect(meta.seed_last_attempt_at).toBe(last);
  });

  it("seeded=1 且 feed/0 可用：skipped 不写任务", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await writeReadModel(db, "feed", 0, JSON.stringify({ items: [] }));
    expect(await enqueueFeedFullSeed(envOf(db))).toBe("skipped");
    expect(jobs(sqlite)).toEqual([]);
    expect((await getFeedMeta(db)).seed_attempts).toBeUndefined();
  });

  it("seeded=1 但 feed/0 缺失或坏 JSON/缺 items：不跳过，入队修复", async () => {
    for (const bad of [null, "{broken", "{}", '{"items":null}'] as const) {
      const { sqlite, db } = fresh();
      await setFeedMeta(db, "seeded", "1");
      if (bad !== null) await writeReadModel(db, "feed", 0, bad);
      expect(await enqueueFeedFullSeed(envOf(db))).toBe("enqueued");
      expect(payloads(sqlite)).toEqual(["rebuild=feed"]);
      expect((await getFeedMeta(db)).seed_attempts).toBe("1");
    }
  });

  it("活跃 pending/running 全量任务去重，failed/done 不阻塞", async () => {
    const cases: Array<
      ["pending" | "running" | "failed" | "done", string, "enqueued" | "skipped", number]
    > = [
      ["pending", "rebuild=feed", "skipped", 1],
      ["running", "rebuild=feed", "skipped", 1],
      ["pending", "rebuild=feed&force=1", "skipped", 1],
      ["running", "rebuild=feed&force=1", "skipped", 1],
      ["failed", "rebuild=feed", "enqueued", 2],
      ["done", "rebuild=feed", "enqueued", 2],
    ];
    for (const [status, payload, expected, count] of cases) {
      const { sqlite, db } = fresh();
      insertJob(sqlite, payload, status);
      expect(await enqueueFeedFullSeed(envOf(db))).toBe(expected);
      expect(jobs(sqlite)).toHaveLength(count);
      const meta = await getFeedMeta(db);
      if (expected === "skipped") {
        expect(meta.seed_attempts).toBeUndefined();
      } else {
        expect(meta.seed_attempts).toBe("1");
      }
    }
  });

  it("无 COMPUTE 时 skipped，不读不写", async () => {
    const { sqlite, db } = fresh();
    expect(await enqueueFeedFullSeed(envOf(db, false))).toBe("skipped");
    expect(jobs(sqlite)).toEqual([]);
  });
});

describe("enqueueFeedWeeklyRefresh", () => {
  it("未 seeded：skipped 不写任务", async () => {
    const { sqlite, db } = fresh();
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("skipped");
    expect(jobs(sqlite)).toEqual([]);
  });

  it("已有 pending/running weekly 任务：skipped", async () => {
    for (const status of ["pending", "running"] as const) {
      const { sqlite, db } = fresh();
      await setFeedMeta(db, "seeded", "1");
      insertJob(sqlite, "rebuild=feed&weekly=1", status);
      expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("skipped");
      expect(jobs(sqlite)).toHaveLength(1);
      expect((await getFeedMeta(db)).weekly_attempts).toBeUndefined();
    }
  });

  it("第一次：写 rebuild=feed&weekly=1，weekly_attempts 递增且记时间", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("enqueued");
    expect(payloads(sqlite)).toEqual(["rebuild=feed&weekly=1"]);
    const meta = await getFeedMeta(db);
    expect(meta.weekly_attempts).toBe("1");
    expect(Number.isNaN(Date.parse(meta.weekly_last_attempt_at))).toBe(false);
  });

  it("30 分钟内重复 skipped；attempts>=3 后 5h 前 skipped、6h 前 enqueued", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await enqueueFeedWeeklyRefresh(envOf(db));
    sqlite.prepare("UPDATE background_job SET status = 'done'").run();

    // attempts=1：30 分钟内跳过
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("skipped");
    expect((await getFeedMeta(db)).weekly_attempts).toBe("1");

    // attempts=1 且 31 分钟前：入队 → attempts=2（仍走 30 分钟窗口）
    await setFeedMeta(db, "weekly_last_attempt_at", minutesAgo(31));
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("enqueued");
    sqlite.prepare("UPDATE background_job SET status = 'done'").run();
    expect((await getFeedMeta(db)).weekly_attempts).toBe("2");

    // attempts=2 且 31 分钟前：入队 → attempts=3（此后改用 6 小时窗口）
    await setFeedMeta(db, "weekly_last_attempt_at", minutesAgo(31));
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("enqueued");
    sqlite.prepare("UPDATE background_job SET status = 'done'").run();
    expect((await getFeedMeta(db)).weekly_attempts).toBe("3");

    // attempts=3：5h 前不够 6h → skipped；6h1m 前 → enqueued → attempts=4
    await setFeedMeta(db, "weekly_last_attempt_at", minutesAgo(300));
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("skipped");
    await setFeedMeta(db, "weekly_last_attempt_at", minutesAgo(361));
    expect(await enqueueFeedWeeklyRefresh(envOf(db))).toBe("enqueued");
    expect(jobs(sqlite)).toHaveLength(4);
    expect((await getFeedMeta(db)).weekly_attempts).toBe("4");
  });

  it("force:true 忽略退避，仍写 weekly 载荷，attempts 重置后写 1", async () => {
    const { sqlite, db } = fresh();
    await seedMeta(db, {
      seeded: "1",
      weekly_attempts: "3",
      weekly_last_attempt_at: nowIso(),
    });
    expect(await enqueueFeedWeeklyRefresh(envOf(db), { force: true })).toBe("enqueued");
    expect(payloads(sqlite)).toEqual(["rebuild=feed&weekly=1"]);
    expect((await getFeedMeta(db)).weekly_attempts).toBe("1");
  });

  it("force:true 也受活跃任务去重（skipped 且 attempts 不变）", async () => {
    const { sqlite, db } = fresh();
    await seedMeta(db, {
      seeded: "1",
      weekly_attempts: "3",
      weekly_last_attempt_at: nowIso(),
    });
    insertJob(sqlite, "rebuild=feed&weekly=1", "pending");
    expect(await enqueueFeedWeeklyRefresh(envOf(db), { force: true })).toBe("skipped");
    expect(jobs(sqlite)).toHaveLength(1);
    expect((await getFeedMeta(db)).weekly_attempts).toBe("3");
  });
});

describe("enqueueFeedTopRefresh", () => {
  it("未 seeded：skipped", async () => {
    const { sqlite, db } = fresh();
    expect(await enqueueFeedTopRefresh(envOf(db))).toBe("skipped");
    expect(jobs(sqlite)).toEqual([]);
  });

  it("已有 pending/running top 任务：skipped", async () => {
    for (const status of ["pending", "running"] as const) {
      const { sqlite, db } = fresh();
      await seedMeta(db, { seeded: "1", top_last_attempt_at: minutesAgo(10) });
      insertJob(sqlite, "rebuild=feed&top=1", status);
      expect(await enqueueFeedTopRefresh(envOf(db))).toBe("skipped");
      expect(jobs(sqlite)).toHaveLength(1);
    }
  });

  it("60 秒内重复 skipped；超过 60 秒写入并更新 top_last_attempt_at", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    expect(await enqueueFeedTopRefresh(envOf(db))).toBe("enqueued");
    expect(payloads(sqlite)).toEqual(["rebuild=feed&top=1"]);
    const first = (await getFeedMeta(db)).top_last_attempt_at;
    expect(Number.isNaN(Date.parse(first))).toBe(false);

    sqlite.prepare("UPDATE background_job SET status = 'done'").run();
    await setFeedMeta(db, "top_last_attempt_at", secondsAgo(30));
    expect(await enqueueFeedTopRefresh(envOf(db))).toBe("skipped");
    expect(jobs(sqlite)).toHaveLength(1);

    const old = secondsAgo(61);
    await setFeedMeta(db, "top_last_attempt_at", old);
    expect(await enqueueFeedTopRefresh(envOf(db))).toBe("enqueued");
    expect(jobs(sqlite)).toHaveLength(2);
    const updated = (await getFeedMeta(db)).top_last_attempt_at;
    expect(Date.parse(updated)).toBeGreaterThan(Date.parse(old));
  });

  it("force:true 跳过 60 秒窗口", async () => {
    const { sqlite, db } = fresh();
    await seedMeta(db, { seeded: "1", top_last_attempt_at: nowIso() });
    expect(await enqueueFeedTopRefresh(envOf(db), { force: true })).toBe("enqueued");
    expect(payloads(sqlite)).toEqual(["rebuild=feed&top=1"]);
  });
});

describe("runFeedCronMaintenance", () => {
  it("未 seeded：触发 full seed（写 1 条 rebuild=feed）", async () => {
    const { sqlite, db } = fresh();
    await runFeedCronMaintenance(envOf(db));
    expect(payloads(sqlite)).toEqual(["rebuild=feed"]);
    expect((await getFeedMeta(db)).seed_attempts).toBe("1");
  });

  it("seeded 且无 feed/0：写 top=1，不写全量", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await runFeedCronMaintenance(envOf(db));
    expect(payloads(sqlite)).toContain("rebuild=feed&top=1");
    expect(payloads(sqlite)).not.toContain("rebuild=feed");
  });

  it("seeded 且 feed/0 存在但坏 JSON：写 top=1，不写全量", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await setFeedMeta(db, "weekly_week", shanghaiMonday(new Date()));
    await writeReadModel(db, "feed", 0, "{broken");
    await runFeedCronMaintenance(envOf(db));
    expect(payloads(sqlite)).toEqual(["rebuild=feed&top=1"]);
  });

  it("seeded、feed/0 缺失或坏 JSON 且 weekly_week 落后：本 tick 只写 top=1", async () => {
    for (const bad of [null, "{broken"] as const) {
      const { sqlite, db } = fresh();
      await setFeedMeta(db, "seeded", "1");
      await setFeedMeta(db, "weekly_week", "2020-01-06");
      if (bad !== null) await writeReadModel(db, "feed", 0, bad);
      await runFeedCronMaintenance(envOf(db));
      expect(payloads(sqlite)).toEqual(["rebuild=feed&top=1"]);
    }
  });

  it("seeded、feed/0 可用、weekly_week 落后：写 weekly=1", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await writeReadModel(db, "feed", 0, JSON.stringify({ items: [] }));
    await setFeedMeta(db, "weekly_week", "2020-01-06");
    await runFeedCronMaintenance(envOf(db));
    expect(payloads(sqlite)).toEqual(["rebuild=feed&weekly=1"]);
  });

  it("seeded、feed/0 可用、周报已最新：0 条 job", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await writeReadModel(db, "feed", 0, JSON.stringify({ items: [] }));
    await setFeedMeta(db, "weekly_week", shanghaiMonday(new Date()));
    await runFeedCronMaintenance(envOf(db));
    expect(jobs(sqlite)).toEqual([]);
  });

  it("seeded 且 feed/0 为空列表（合法空态）：不触发全量，也不写任何 job", async () => {
    const { sqlite, db } = fresh();
    await setFeedMeta(db, "seeded", "1");
    await writeReadModel(db, "feed", 0, JSON.stringify({ items: [] }));
    await setFeedMeta(db, "weekly_week", shanghaiMonday(new Date()));
    await runFeedCronMaintenance(envOf(db));
    expect(jobs(sqlite)).toEqual([]);
  });

  it("不直接调用 COMPUTE DO", async () => {
    const { db } = fresh();
    const env = {
      DB: db,
      COMPUTE: {
        idFromName() {
          throw new Error("cron maintenance 不应调用 DO");
        },
        get() {
          throw new Error("cron maintenance 不应调用 DO");
        },
      },
    } as unknown as Bindings;
    await expect(runFeedCronMaintenance(env)).resolves.toBeUndefined();
  });
});

describe("enqueueFeedIncrementalRetry", () => {
  it("rebuild=feed&tid=7 写入 rebuild=feed&tid=7&retry=1", async () => {
    const { sqlite, db } = fresh();
    await enqueueFeedIncrementalRetry(envOf(db), "rebuild=feed&tid=7");
    expect(jobs(sqlite)).toMatchObject([
      { kind: "read-model", payload: "rebuild=feed&tid=7&retry=1", status: "pending" },
    ]);
  });

  it("已有 pending/running retry 不重复；retry 载荷自身不再写", async () => {
    for (const status of ["pending", "running"] as const) {
      const { sqlite, db } = fresh();
      insertJob(sqlite, "rebuild=feed&tid=7&retry=1", status);
      await enqueueFeedIncrementalRetry(envOf(db), "rebuild=feed&tid=7");
      expect(jobs(sqlite)).toHaveLength(1);
    }
    const { sqlite, db } = fresh();
    await enqueueFeedIncrementalRetry(envOf(db), "rebuild=feed&tid=7&retry=1");
    expect(jobs(sqlite)).toEqual([]);
  });

  it("非单赛事增量载荷不写", async () => {
    for (const payload of [
      "rebuild=feed",
      "rebuild=feed&weekly=1",
      "rebuild=feed&top=1",
      "rebuild=feed&force=1",
      "rebuild=feed&tid=7&force=1",
      "rebuild=feed&tid=abc",
      "rebuild=standings&tid=7",
    ]) {
      const { sqlite, db } = fresh();
      await enqueueFeedIncrementalRetry(envOf(db), payload);
      expect(jobs(sqlite)).toEqual([]);
    }
  });

  it("入队异常被捕获记日志，不抛", async () => {
    const brokenDb = {
      prepare() {
        throw new Error("boom");
      },
    } as unknown as D1Database;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        enqueueFeedIncrementalRetry(envOf(brokenDb), "rebuild=feed&tid=7"),
      ).resolves.toBeUndefined();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("enqueueFeedRebuildForTeam / feedScopeTournamentIdsForTeam", () => {
  function addUser(sqlite: DatabaseSync, id = 1): void {
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, '', 'x', 'admin', 0, 0)",
      )
      .run(id, `用户${id}`);
  }

  function addTeam(sqlite: DatabaseSync, id: number, name: string): void {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, ISO);
  }

  function addTournament(sqlite: DatabaseSync, id: number, status = "running"): void {
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 1, ?)",
      )
      .run(id, `赛事${id}`, status, ISO);
  }

  function addStage(sqlite: DatabaseSync, id: number, tournamentId: number): void {
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, 'round_robin', 1, NULL)")
      .run(id, tournamentId);
  }

  function addEntry(sqlite: DatabaseSync, id: number, tournamentId: number, teamId: number, seed = 1): void {
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, NULL)")
      .run(id, tournamentId, teamId, seed);
  }

  function addMatch(
    sqlite: DatabaseSync,
    id: number,
    stageId: number,
    home: number,
    away: number,
    status: "pending" | "live" | "finished",
  ): void {
    sqlite
      .prepare(
        `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id,
           score_home, score_away, status, walkover_side, note, finished_at)
         VALUES (?, ?, 1, 1, ?, ?, 0, 0, ?, '', NULL, NULL)`,
      )
      .run(id, stageId, home, away, status);
  }

  function addEvent(
    sqlite: DatabaseSync,
    id: number,
    matchId: number,
    entryId: number,
    type: "red" | "goal" = "red",
  ): void {
    sqlite
      .prepare(
        "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by, created_at) VALUES (?, ?, ?, NULL, ?, 10, 1, ?)",
      )
      .run(id, matchId, entryId, type, ISO);
  }

  /** 构造多赛事夹具，返回团队 10 的赛事集合 [1, 2, 5]。 */
  function seedTeam10Tournaments(sqlite: DatabaseSync): void {
    addUser(sqlite, 1);
    addTeam(sqlite, 10, "甲队");
    addTeam(sqlite, 20, "乙队");
    addTeam(sqlite, 30, "丙队");
    // 赛事 1：running，有 finished 比赛 → 算
    addTournament(sqlite, 1, "running");
    addStage(sqlite, 101, 1);
    addEntry(sqlite, 1001, 1, 10);
    addEntry(sqlite, 1002, 1, 20);
    addMatch(sqlite, 10001, 101, 1001, 1002, "finished");
    // 赛事 2：archived，无 finished 但有 live 红牌事件 → 算
    addTournament(sqlite, 2, "archived");
    addStage(sqlite, 201, 2);
    addEntry(sqlite, 2001, 2, 10);
    addEntry(sqlite, 2002, 2, 20);
    addMatch(sqlite, 20001, 201, 2001, 2002, "live");
    addEvent(sqlite, 200001, 20001, 2001);
    // 赛事 3：draft，有 finished 比赛 → 不算
    addTournament(sqlite, 3, "draft");
    addStage(sqlite, 301, 3);
    addEntry(sqlite, 3001, 3, 10);
    addEntry(sqlite, 3002, 3, 20);
    addMatch(sqlite, 30001, 301, 3001, 3002, "finished");
    // 赛事 4：running，无 finished/event → 不算
    addTournament(sqlite, 4, "running");
    addStage(sqlite, 401, 4);
    addEntry(sqlite, 4001, 4, 10);
    addEntry(sqlite, 4002, 4, 20);
    addMatch(sqlite, 40001, 401, 4001, 4002, "pending");
    // 赛事 5：registering，有 finished 比赛 → 算
    addTournament(sqlite, 5, "registering");
    addStage(sqlite, 501, 5);
    addEntry(sqlite, 5001, 5, 10);
    addEntry(sqlite, 5002, 5, 20);
    addMatch(sqlite, 50001, 501, 5001, 5002, "finished");
    // 赛事 6：running，但团队 10 未参赛 → 不算
    addTournament(sqlite, 6, "running");
    addStage(sqlite, 601, 6);
    addEntry(sqlite, 6001, 6, 20);
    addEntry(sqlite, 6002, 6, 30);
    addMatch(sqlite, 60001, 601, 6001, 6002, "finished");
    // 赛事 7：archived，团队 10 参赛但无 finished/event → 不算
    addTournament(sqlite, 7, "archived");
    addStage(sqlite, 701, 7);
    addEntry(sqlite, 7001, 7, 10);
    addEntry(sqlite, 7002, 7, 20);
    addMatch(sqlite, 70001, 701, 7001, 7002, "pending");
  }

  it("筛选团队参与且有 finished 或 match_event 的非 draft 赛事（含 live 红牌/archived，无赛果空赛事不算）", async () => {
    const { sqlite, db } = fresh();
    seedTeam10Tournaments(sqlite);
    await expect(feedScopeTournamentIdsForTeam(envOf(db), 10)).resolves.toEqual([1, 2, 5]);
  });

  it("完全没有参赛记录的团队返回空数组", async () => {
    const { sqlite, db } = fresh();
    seedTeam10Tournaments(sqlite);
    await expect(feedScopeTournamentIdsForTeam(envOf(db), 999)).resolves.toEqual([]);
  });

  it("enqueueFeedRebuildForTeam 为每个命中赛事各写一条 rebuild=feed&tid=N", async () => {
    const { sqlite, db } = fresh();
    seedTeam10Tournaments(sqlite);
    await expect(enqueueFeedRebuildForTeam(envOf(db), 10)).resolves.toEqual([1, 2, 5]);
    expect(payloads(sqlite)).toEqual([
      "rebuild=feed&tid=1",
      "rebuild=feed&tid=2",
      "rebuild=feed&tid=5",
    ]);
    expect(jobs(sqlite).every((j) => j.kind === "read-model" && j.status === "pending")).toBe(true);
  });

  it("无 COMPUTE 时 enqueueFeedRebuildForTeam 返回空数组且不写任务", async () => {
    const { sqlite, db } = fresh();
    seedTeam10Tournaments(sqlite);
    await expect(enqueueFeedRebuildForTeam(envOf(db, false), 10)).resolves.toEqual([]);
    expect(jobs(sqlite)).toEqual([]);
  });
});
