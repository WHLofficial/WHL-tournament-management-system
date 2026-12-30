// Task 5：cron-task 的 roster / history / heal / recover 执行器（worker/lib/cron-task-runner.ts）。
// 四个任务都不自己搬数据：调用既有的 runner，再用游标续跑同一任务的下一分片。
// 依赖全部 mock，钉三件事：
// 1) 交给 runner 的 DB 必须是预算代理而不是 env.DB（超预算由 budget.assert() 裁决）；
// 2) 只有整批跑满且游标非空才续跑：partial 批停在原地等下一小时，绝不跳过没执行的人；
// 3) 后继 payload 由 buildCronTaskPayload 生成——键序固定，同 (kind,payload) 的 pending
//    去重才不会被两种写法排成两行。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { runCronTaskJob } from "../worker/lib/cron-task-runner";
import { buildCronTaskPayload, parseCronTask } from "../worker/lib/cron-tasks";
import { enqueueBackgroundJob } from "../worker/lib/background-jobs";
import { enqueueReadModelRebuildSafe } from "../worker/lib/read-model";
import { runRosterSync } from "../worker/lib/clubRoster";
import type { SyncResult } from "../worker/lib/clubRoster";
import { runHistoryBackfill } from "../worker/lib/playerHistory";
import { healPendingRebuilds } from "../worker/lib/rebuild-guard";
import { recoverScheduleJobs } from "../worker/lib/schedule-jobs";
import { buildAutoFillPlan } from "../worker/routes/admin/schedule";

vi.mock("../worker/lib/background-jobs", () => ({ enqueueBackgroundJob: vi.fn() }));
vi.mock("../worker/lib/read-model", () => ({ enqueueReadModelRebuildSafe: vi.fn() }));
vi.mock("../worker/lib/clubRoster", () => ({ runRosterSync: vi.fn() }));
vi.mock("../worker/lib/playerHistory", () => ({ runHistoryBackfill: vi.fn() }));
vi.mock("../worker/lib/rebuild-guard", () => ({ healPendingRebuilds: vi.fn() }));
vi.mock("../worker/lib/schedule-jobs", () => ({ recoverScheduleJobs: vi.fn() }));
vi.mock("../worker/routes/admin/schedule", () => ({ buildAutoFillPlan: vi.fn() }));

const TOPLISTS = "rebuild=active&kinds=toplists";
const BASE = "https://club.example.com";

/** fake DB：四个分支的读写都在 mock 的 runner 里，这里只记录有没有被直接碰过。 */
function fakeDb() {
  const queries: string[] = [];
  const db = {
    queries,
    prepare(sql: string) {
      queries.push(sql);
      const stmt = {
        bind() {
          return stmt;
        },
        async first<T>(): Promise<T | null> {
          return null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          return { results: [] };
        },
        async run(): Promise<{ meta: { changes: number; last_row_id: number } }> {
          return { meta: { changes: 0, last_row_id: 0 } };
        },
        async raw(): Promise<unknown[]> {
          return [];
        },
      };
      return stmt;
    },
  };
  return db;
}

function envWith(db: ReturnType<typeof fakeDb> = fakeDb(), extra: Record<string, unknown> = {}): Bindings {
  return { DB: db, ...extra } as unknown as Bindings;
}

/** 名册同步 summary：默认全 0（快照与库完全一致），用例按需覆盖单个计数字段。 */
function rosterSummary(overrides: Partial<SyncResult> = {}): SyncResult {
  return {
    dryRun: false,
    teams: 1,
    desired: 1,
    inserted: 0,
    teamMoved: 0,
    renamed: 0,
    renumbered: 0,
    stale: 0,
    closed: 0,
    opened: 0,
    departed: 0,
    skippedTeams: [],
    deleted: 0,
    kept: [],
    renamedSample: [],
    unknownTeams: [],
    touchedPlayerIds: [],
    renamedTeams: [],
    ...overrides,
  };
}

// 任一字段 > 0 都会改变榜单可见内容（现役归属/姓名/离队或回归）：必须触发 toplists 重建。
const TOPLIST_TRIGGERS: { field: string; patch: Partial<SyncResult> }[] = [
  { field: "inserted", patch: { inserted: 1 } },
  { field: "teamMoved", patch: { teamMoved: 1 } },
  { field: "renamed", patch: { renamed: 1 } },
  { field: "closed", patch: { closed: 1 } },
  { field: "opened", patch: { opened: 1 } },
  { field: "departed", patch: { departed: 1 } },
];

/** 入队的 cron-task 后继：kind 必须固定为 cron-task，payload 是下一分片的游标。 */
function successorPayloads(): string[] {
  const calls = vi.mocked(enqueueBackgroundJob).mock.calls;
  for (const call of calls) expect(call[1]).toBe("cron-task");
  return calls.map((call) => call[2]);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  vi.mocked(enqueueBackgroundJob).mockResolvedValue(undefined);
  vi.mocked(enqueueReadModelRebuildSafe).mockResolvedValue(undefined);
  vi.mocked(runRosterSync).mockResolvedValue({ ok: true, summary: null, touchedPlayerIds: [] });
  vi.mocked(runHistoryBackfill).mockResolvedValue({
    selected: 8,
    attempted: 8,
    succeeded: 8,
    failed: 0,
    skipped: false,
    lastId: 40,
  });
  vi.mocked(healPendingRebuilds).mockResolvedValue({
    healed: 1,
    failed: 0,
    attempted: 1,
    lastStageId: 9,
  });
  vi.mocked(recoverScheduleJobs).mockResolvedValue({ attempted: 3, lastId: 9 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cron-task roster", () => {
  it("没有 CLUB_API_BASE 直接 resolve：不调 runRosterSync、不碰 DB、不入队", async () => {
    const db = fakeDb();
    const env = envWith(db);

    await expect(
      runCronTaskJob(env, buildCronTaskPayload({ task: "roster" })),
    ).resolves.toBeUndefined();

    expect(runRosterSync).not.toHaveBeenCalled();
    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    expect(successorPayloads()).toEqual([]);
    expect(db.queries).toEqual([]);
  });

  it("同步失败（ok=false）抛错：不入队 rebuild，也不开 history 链", async () => {
    vi.mocked(runRosterSync).mockResolvedValue({ ok: false, summary: null, touchedPlayerIds: [] });
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await expect(
      runCronTaskJob(env, buildCronTaskPayload({ task: "roster" })),
    ).rejects.toThrow("roster sync failed");

    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    expect(successorPayloads()).toEqual([]);
  });

  it("同步成功且有新增（inserted=1）：入队 toplists 重建与 history 首片（afterId=0, chunk=0）", async () => {
    vi.mocked(runRosterSync).mockResolvedValue({
      ok: true,
      summary: rosterSummary({ inserted: 1 }),
      touchedPlayerIds: [1],
    });
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "roster" }));

    expect(runRosterSync).toHaveBeenCalledTimes(1);
    const syncEnv = vi.mocked(runRosterSync).mock.calls[0][0];
    expect(syncEnv.CLUB_API_BASE).toBe(BASE);
    expect(syncEnv.DB).not.toBe(env.DB);

    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    const [rebuildEnv, query] = vi.mocked(enqueueReadModelRebuildSafe).mock.calls[0];
    expect(query).toBe(TOPLISTS);
    expect(rebuildEnv.DB).not.toBe(env.DB);

    expect(successorPayloads()).toEqual(['{"task":"history","afterId":0,"chunk":0}']);
  });

  it.each(TOPLIST_TRIGGERS)(
    "summary $field > 0：入队 toplists 重建",
    async ({ patch }) => {
      vi.mocked(runRosterSync).mockResolvedValue({
        ok: true,
        summary: rosterSummary(patch),
        touchedPlayerIds: [],
      });
      const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

      await runCronTaskJob(env, buildCronTaskPayload({ task: "roster" }));

      expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
      expect(vi.mocked(enqueueReadModelRebuildSafe).mock.calls[0][1]).toBe(TOPLISTS);
    },
  );

  it("同步成功但 summary 全 0：不入队 toplists，history 首片照常入队", async () => {
    vi.mocked(runRosterSync).mockResolvedValue({
      ok: true,
      summary: rosterSummary(),
      touchedPlayerIds: [],
    });
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "roster" }));

    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    expect(successorPayloads()).toEqual(['{"task":"history","afterId":0,"chunk":0}']);
  });

  it("同步成功但 summary 为 null：不入队 toplists，history 首片照常入队", async () => {
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "roster" }));

    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    expect(successorPayloads()).toEqual(['{"task":"history","afterId":0,"chunk":0}']);
  });
});

describe("cron-task history", () => {
  it("整批 8 人都执行过：游标推进到 lastId 并续跑下一片", async () => {
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "history", afterId: 12, chunk: 0 }));

    expect(runHistoryBackfill).toHaveBeenCalledTimes(1);
    const [passedEnv, opts] = vi.mocked(runHistoryBackfill).mock.calls[0];
    expect(opts).toEqual({ afterId: 12, limit: 8, deadlineMs: 20_000 });
    expect(passedEnv.CLUB_API_BASE).toBe(BASE);
    expect(passedEnv.DB).not.toBe(env.DB);

    const payloads = successorPayloads();
    expect(payloads).toHaveLength(1);
    // 键序固定：pending 去重认的是整条字符串
    expect(payloads[0]).toBe('{"task":"history","afterId":40,"chunk":1}');
    expect(parseCronTask(payloads[0])).toEqual({ task: "history", afterId: 40, chunk: 1 });
  });

  it("最后一片（chunk=4）跑满也不入队：链到此结束", async () => {
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "history", afterId: 12, chunk: 4 }));

    expect(runHistoryBackfill).toHaveBeenCalledTimes(1);
    expect(successorPayloads()).toEqual([]);
  });

  it("本批不满 8 人（attempted=7）不入队：这个小时到此为止", async () => {
    vi.mocked(runHistoryBackfill).mockResolvedValue({
      selected: 7,
      attempted: 7,
      succeeded: 7,
      failed: 0,
      skipped: false,
      lastId: 40,
    });
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "history", afterId: 12, chunk: 0 }));

    expect(successorPayloads()).toEqual([]);
  });

  it("deadline 截断整批（lastId=null）不入队：从同一游标重来，不跳过未执行的人", async () => {
    vi.mocked(runHistoryBackfill).mockResolvedValue({
      selected: 8,
      attempted: 4,
      succeeded: 4,
      failed: 0,
      skipped: false,
      lastId: null,
    });
    const env = envWith(fakeDb(), { CLUB_API_BASE: BASE });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "history", afterId: 12, chunk: 0 }));

    expect(successorPayloads()).toEqual([]);
  });
});

describe("cron-task heal", () => {
  it("处理 1 条：游标推进到 lastStageId 续跑，autoFill 交给 buildAutoFillPlan", async () => {
    const env = envWith();

    await runCronTaskJob(env, buildCronTaskPayload({ task: "heal", afterStageId: 4 }));

    expect(healPendingRebuilds).toHaveBeenCalledTimes(1);
    const [passedEnv, opts] = vi.mocked(healPendingRebuilds).mock.calls[0];
    expect(opts).toEqual({ afterStageId: 4, limit: 1, autoFill: buildAutoFillPlan });
    expect(passedEnv.DB).not.toBe(env.DB);

    const payloads = successorPayloads();
    expect(payloads).toEqual(['{"task":"heal","afterStageId":9}']);
    expect(parseCronTask(payloads[0])).toEqual({ task: "heal", afterStageId: 9 });
  });

  it("单行失败也算尝试过：坏行不卡死整条链", async () => {
    vi.mocked(healPendingRebuilds).mockResolvedValue({
      healed: 0,
      failed: 1,
      attempted: 1,
      lastStageId: 9,
    });
    const env = envWith();

    await runCronTaskJob(env, buildCronTaskPayload({ task: "heal", afterStageId: 4 }));

    expect(successorPayloads()).toEqual(['{"task":"heal","afterStageId":9}']);
  });

  it("空批（attempted=0，lastStageId=null）不入队", async () => {
    vi.mocked(healPendingRebuilds).mockResolvedValue({
      healed: 0,
      failed: 0,
      attempted: 0,
      lastStageId: null,
    });
    const env = envWith();

    await runCronTaskJob(env, buildCronTaskPayload({ task: "heal", afterStageId: 4 }));

    expect(successorPayloads()).toEqual([]);
  });
});

describe("cron-task recover", () => {
  it("处理 3 条：游标推进到 lastId 续跑", async () => {
    const env = envWith();

    await runCronTaskJob(env, buildCronTaskPayload({ task: "recover", afterId: 5 }));

    expect(recoverScheduleJobs).toHaveBeenCalledTimes(1);
    const [passedEnv, opts] = vi.mocked(recoverScheduleJobs).mock.calls[0];
    expect(opts).toEqual({ afterId: 5, limit: 3 });
    expect(passedEnv.DB).not.toBe(env.DB);

    const payloads = successorPayloads();
    expect(payloads).toEqual(['{"task":"recover","afterId":9}']);
    expect(parseCronTask(payloads[0])).toEqual({ task: "recover", afterId: 9 });
  });

  it("不满 3 条（attempted=2）不入队", async () => {
    vi.mocked(recoverScheduleJobs).mockResolvedValue({ attempted: 2, lastId: 9 });
    const env = envWith();

    await runCronTaskJob(env, buildCronTaskPayload({ task: "recover", afterId: 5 }));

    expect(successorPayloads()).toEqual([]);
  });
});
