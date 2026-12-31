// Task 4：cron-task 的 freeze / season / account 执行器（worker/lib/cron-task-runner.ts）。
// 依赖全部 mock：freeze 的成功路径与 finally 的闸门/扫描入队靠 mock 的调用顺序钉住，
// fake DB 只回答 finally 在原始 env.DB 上的 legacy 闸门 SELECT。
// 超预算用例让 freeze mock 自己把预算烧穿，验证 budget.assert() 才是最终裁决。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { runCronTaskJob } from "../worker/lib/cron-task-runner";
import { buildCronTaskPayload } from "../worker/lib/cron-tasks";
import { freezeClosedSeasonInjuries } from "../worker/lib/injuryLifecycle";
import { enqueueReadModelRebuildSafe } from "../worker/lib/read-model";
import { enqueueInjuryRecalcScan } from "../worker/lib/injury-recalc";
import { syncClubSeasonFromApi } from "../worker/lib/seasonSync";
import { runAccountMirror } from "../worker/lib/accountMirror";

vi.mock("../worker/lib/injuryLifecycle", () => ({ freezeClosedSeasonInjuries: vi.fn() }));
vi.mock("../worker/lib/read-model", () => ({ enqueueReadModelRebuildSafe: vi.fn() }));
vi.mock("../worker/lib/injury-recalc", () => ({ enqueueInjuryRecalcScan: vi.fn() }));
vi.mock("../worker/lib/seasonSync", () => ({ syncClubSeasonFromApi: vi.fn() }));
vi.mock("../worker/lib/accountMirror", () => ({ runAccountMirror: vi.fn() }));

const ACTIVE_READ_MODEL = "rebuild=active&kinds=standings,toplists,stats";
const TOPLISTS = "rebuild=active&kinds=toplists";
// 伤停重算正常 sweep 不再顺带重建 active 读模型（只写 injury* 表）。
const SWEEP_DESCRIPTOR = {
  scope: "sweep",
  scopeKey: "hour",
  generation: 0,
  trigger: "cron",
  actorUserId: null,
  readModelQueries: [],
};

/**
 * fake DB：只服务 freeze finally 的 §13.6 legacy 闸门。
 * queries 记录 prepare 过的 SQL，用来断言闸门确实跑在原始 env.DB 上。
 */
function fakeDb(opts: { legacy?: boolean; gateThrows?: boolean } = {}) {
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
          if (sql.includes("legacy_lifecycle")) {
            if (opts.gateThrows) throw new Error("gate boom");
            return (opts.legacy ? ({ x: 1 } as T) : null);
          }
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

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  vi.mocked(freezeClosedSeasonInjuries).mockResolvedValue(0);
  vi.mocked(enqueueReadModelRebuildSafe).mockResolvedValue(undefined);
  vi.mocked(enqueueInjuryRecalcScan).mockResolvedValue(undefined);
  vi.mocked(syncClubSeasonFromApi).mockResolvedValue({
    updatedSeasons: 0,
    adoptedTournamentIds: [],
    issues: [],
  });
  vi.mocked(runAccountMirror).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("cron-task freeze", () => {
  it("冻结到伤停（frozen=3）入队 toplists 重建；finally 闸门放行后入队 sweep 扫描", async () => {
    vi.mocked(freezeClosedSeasonInjuries).mockResolvedValue(3);
    const db = fakeDb();
    const env = envWith(db);

    await runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" }));

    expect(freezeClosedSeasonInjuries).toHaveBeenCalledTimes(1);
    const frozenDb = vi.mocked(freezeClosedSeasonInjuries).mock.calls[0][0];
    // 冻结走预算代理，finally 的闸门走原始 DB。
    expect(frozenDb).not.toBe(env.DB);

    const rebuilds = vi.mocked(enqueueReadModelRebuildSafe).mock.calls;
    expect(rebuilds).toHaveLength(1);
    expect(rebuilds[0][1]).toBe(TOPLISTS);
    expect(rebuilds[0][0].DB).toBe(frozenDb);

    expect(enqueueInjuryRecalcScan).toHaveBeenCalledTimes(1);
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledWith(env, SWEEP_DESCRIPTOR);

    // 闸门在原始 DB 上执行了一次，且在 toplists 重建之后（finally 收尾）。
    expect(db.queries.filter((sql) => sql.includes("legacy_lifecycle"))).toHaveLength(1);
    const rebuildOrder = vi.mocked(enqueueReadModelRebuildSafe).mock.invocationCallOrder[0];
    const scanOrder = vi.mocked(enqueueInjuryRecalcScan).mock.invocationCallOrder[0];
    expect(rebuildOrder).toBeLessThan(scanOrder);
  });

  it("默认 frozen=0 不入队 toplists：finally 仍入队 sweep 扫描", async () => {
    const env = envWith(fakeDb());

    await runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" }));

    expect(freezeClosedSeasonInjuries).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledTimes(1);
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledWith(env, SWEEP_DESCRIPTOR);
  });

  it("legacy 回填闸门命中：不入队 sweep，入队 active 三件套兜底", async () => {
    const env = envWith(fakeDb({ legacy: true }));

    await runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" }));

    expect(enqueueInjuryRecalcScan).not.toHaveBeenCalled();
    // frozen=0 不重建 toplists，闸门兜底的 active 三件套是唯一一条重建。
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenLastCalledWith(env, ACTIVE_READ_MODEL);
  });

  it("刹车 INJURY_RECALC_ENABLED=false：不入队 sweep，入队 active 三件套兜底", async () => {
    const env = envWith(fakeDb(), { INJURY_RECALC_ENABLED: "false" });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" }));

    expect(enqueueInjuryRecalcScan).not.toHaveBeenCalled();
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenLastCalledWith(env, ACTIVE_READ_MODEL);
  });

  it("freeze 抛错时 finally 仍入队 sweep，错误原样上抛", async () => {
    vi.mocked(freezeClosedSeasonInjuries).mockRejectedValue(new Error("freeze boom"));
    const env = envWith();

    await expect(runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" }))).rejects.toThrow(
      "freeze boom",
    );

    // toplists 只在冻结到伤停后入队；finally 的 sweep 不依赖冻结结果。
    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledWith(env, SWEEP_DESCRIPTOR);
  });

  it("闸门查询失败只记日志：任务仍 resolve，不入队 sweep", async () => {
    const env = envWith(fakeDb({ gateThrows: true }));

    await expect(
      runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" })),
    ).resolves.toBeUndefined();

    expect(enqueueInjuryRecalcScan).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith("injury_sweep_legacy_gate_failed", expect.any(Error));
  });

  it("sweep 入队失败只记日志：finally 不把成功的 freeze 变成 failed", async () => {
    vi.mocked(enqueueInjuryRecalcScan).mockRejectedValue(new Error("scan boom"));

    await expect(
      runCronTaskJob(envWith(), buildCronTaskPayload({ task: "freeze" })),
    ).resolves.toBeUndefined();
  });

  it("超预算时 budget.assert() 抛 DbQueryBudgetExceeded，且 finally 已跑完", async () => {
    vi.mocked(freezeClosedSeasonInjuries).mockImplementation(async (db) => {
      // 21 条查询 > 预算 20：第 21 条被预算拦截，freeze 自己吞掉，交给 assert 裁决。
      for (let i = 0; i < 21; i += 1) {
        await db.prepare("SELECT 1 AS x").first().catch(() => null);
      }
      return 0;
    });
    const db = fakeDb();
    const env = envWith(db);

    await expect(
      runCronTaskJob(env, buildCronTaskPayload({ task: "freeze" })),
    ).rejects.toMatchObject({ name: "DbQueryBudgetExceeded", used: 21, limit: 20 });

    // 闸门用原始 DB：预算已爆仍然能查、能入队，assert 才是最终裁决。
    expect(db.queries.filter((sql) => sql.includes("legacy_lifecycle"))).toHaveLength(1);
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledWith(env, SWEEP_DESCRIPTOR);
  });
});

describe("cron-task season", () => {
  it("没有 CLUB_API_BASE 直接 resolve：不碰 DB、不发起 fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const db = fakeDb();
    const env = envWith(db);

    await expect(
      runCronTaskJob(env, buildCronTaskPayload({ task: "season" })),
    ).resolves.toBeUndefined();

    expect(syncClubSeasonFromApi).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.queries).toEqual([]);
  });

  it("有 base 时把预算代理与 base 一起交给 syncClubSeasonFromApi", async () => {
    const base = "https://club.example.com";
    const env = envWith(fakeDb(), { CLUB_API_BASE: base });

    await runCronTaskJob(env, buildCronTaskPayload({ task: "season" }));

    expect(syncClubSeasonFromApi).toHaveBeenCalledTimes(1);
    const passed = vi.mocked(syncClubSeasonFromApi).mock.calls[0][0];
    expect(passed.CLUB_API_BASE).toBe(base);
    expect(passed.DB).not.toBe(env.DB);
  });
});

describe("cron-task account", () => {
  it("调用 runAccountMirror 并传预算代理", async () => {
    const env = envWith();

    await runCronTaskJob(env, buildCronTaskPayload({ task: "account" }));

    expect(runAccountMirror).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAccountMirror).mock.calls[0][0].DB).not.toBe(env.DB);
  });
});
