// 整点 cron 的 DO 侧执行顺序（P2-A）：scheduled 只入队 cron-hourly，
// 真正的重活在 worker/lib/cron-jobs.ts 里跑。这里用可控 promise 钉三件事：
//   1) 顺序：freeze 完成后 sync/sweep 才启动；sync/sweep/account/heal/recover 全部
//      settle 后最后才入队 read-model（否则会把旧名册/旧伤停写进读模型）；
//   2) 并发：freeze 还挂着时 account/heal/recover 已经开始，sync/sweep 必须等 freeze；
//   3) 失败隔离：任一任务 reject，runHourlyCron 仍 resolve 且读模型照常入队；
//      runRosterSync 返回 ok:false 时不回填履历（那轮库可能只写了一半）。
// 8 个依赖模块全部 mock，测试不碰网络、D1 或 DO；fake DB 只负责 sweep 前的 legacy 闸门。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { runRosterSync } from "../worker/lib/clubRoster";
import { runHistoryBackfill } from "../worker/lib/playerHistory";
import { runAccountMirror } from "../worker/lib/accountMirror";
import { healPendingRebuilds } from "../worker/lib/rebuild-guard";
import { recoverScheduleJobs } from "../worker/lib/schedule-jobs";
import { freezeClosedSeasonInjuries, sweepInjuryLifecycle } from "../worker/lib/injuryLifecycle";
import { buildAutoFillPlan } from "../worker/routes/admin/schedule";
import { enqueueReadModelRebuildSafe } from "../worker/lib/read-model";

vi.mock("../worker/lib/clubRoster", () => ({ runRosterSync: vi.fn() }));
vi.mock("../worker/lib/playerHistory", () => ({ runHistoryBackfill: vi.fn() }));
vi.mock("../worker/lib/accountMirror", () => ({ runAccountMirror: vi.fn() }));
vi.mock("../worker/lib/rebuild-guard", () => ({ healPendingRebuilds: vi.fn() }));
vi.mock("../worker/lib/schedule-jobs", () => ({ recoverScheduleJobs: vi.fn() }));
vi.mock("../worker/lib/injuryLifecycle", () => ({
  freezeClosedSeasonInjuries: vi.fn(),
  sweepInjuryLifecycle: vi.fn(),
}));
vi.mock("../worker/routes/admin/schedule", () => ({ buildAutoFillPlan: vi.fn() }));
vi.mock("../worker/lib/read-model", () => ({ enqueueReadModelRebuildSafe: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// 让所有已排队的微任务（promise 链）跑完：macrotask 一定排在全部 microtask 之后。
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// sweep 前的 §13.6 legacy 闸门会 prepare 一条 SELECT；返回 null = 闸门放行。
// 记录闸门调用，便于断言它确实跑在 sweep 之前。
function fakeDb(log?: string[]) {
  return {
    prepare(sql: string) {
      if (log && sql.includes("legacy_lifecycle")) log.push("gate");
      return { first: async () => null };
    },
  };
}

function envWith(db: unknown = fakeDb()): Bindings {
  return { DB: db } as unknown as Bindings;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  vi.mocked(freezeClosedSeasonInjuries).mockResolvedValue(0);
  vi.mocked(runRosterSync).mockResolvedValue({ ok: true, summary: null, touchedPlayerIds: [] });
  vi.mocked(runHistoryBackfill).mockResolvedValue({
    attempted: 0,
    succeeded: 0,
    failed: 0,
    skipped: false,
  });
  vi.mocked(runAccountMirror).mockResolvedValue(undefined);
  vi.mocked(healPendingRebuilds).mockResolvedValue({ healed: 0, failed: 0 });
  vi.mocked(recoverScheduleJobs).mockResolvedValue(undefined);
  vi.mocked(sweepInjuryLifecycle).mockResolvedValue({
    ok: true,
    scanned: 0,
    recalculated: 0,
    healed: 0,
    failed: [],
    deferred: 0,
    results: [],
  });
  vi.mocked(enqueueReadModelRebuildSafe).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runHourlyCron 顺序", () => {
  it("freeze 完成后 sync/sweep 才启动；五个任务全部 settle 后才最后入队 read-model", async () => {
    const log: string[] = [];
    const freeze = deferred<Awaited<ReturnType<typeof freezeClosedSeasonInjuries>>>();
    const sync = deferred<Awaited<ReturnType<typeof runRosterSync>>>();
    const sweep = deferred<Awaited<ReturnType<typeof sweepInjuryLifecycle>>>();
    const account = deferred<Awaited<ReturnType<typeof runAccountMirror>>>();
    const heal = deferred<Awaited<ReturnType<typeof healPendingRebuilds>>>();
    const recover = deferred<Awaited<ReturnType<typeof recoverScheduleJobs>>>();

    vi.mocked(freezeClosedSeasonInjuries).mockImplementation(() => {
      log.push("freeze");
      return freeze.promise;
    });
    vi.mocked(runRosterSync).mockImplementation(() => {
      log.push("sync");
      return sync.promise;
    });
    vi.mocked(runHistoryBackfill).mockImplementation(async () => {
      log.push("history");
      return { attempted: 0, succeeded: 0, failed: 0, skipped: false };
    });
    vi.mocked(sweepInjuryLifecycle).mockImplementation(() => {
      log.push("sweep");
      return sweep.promise;
    });
    vi.mocked(runAccountMirror).mockImplementation(() => {
      log.push("account");
      return account.promise;
    });
    vi.mocked(healPendingRebuilds).mockImplementation(() => {
      log.push("heal");
      return heal.promise;
    });
    vi.mocked(recoverScheduleJobs).mockImplementation(() => {
      log.push("recover");
      return recover.promise;
    });
    vi.mocked(enqueueReadModelRebuildSafe).mockImplementation(async () => {
      log.push("enqueue-read-model");
    });

    const env = envWith(fakeDb(log));
    const run = runHourlyCron(env);
    await flush();

    // 只有 freeze 一个前置，account/heal/recover 不等任何东西。
    expect(log).toEqual(["freeze", "account", "heal", "recover"]);

    freeze.resolve(0);
    await flush();

    // freeze 完成后 sync/sweep 才开始；两者都还挂着，只得等。
    expect(log).toContain("sync");
    expect(log).toContain("sweep");
    expect(log).not.toContain("history");
    expect(log).not.toContain("enqueue-read-model");
    expect(log.indexOf("gate")).toBeLessThan(log.indexOf("sweep"));

    sync.resolve({ ok: true, summary: null, touchedPlayerIds: [3, 4] });
    await flush();

    // 回填的 skip 是本轮 sync 动过的人。
    expect(runHistoryBackfill).toHaveBeenCalledWith(env, { skip: new Set([3, 4]) });
    expect(log).toContain("history");

    // sweep 还没结束，account/heal/recover 也还挂着 → 仍不能入队。
    expect(log).not.toContain("enqueue-read-model");

    account.resolve(undefined);
    heal.resolve({ healed: 0, failed: 0 });
    recover.resolve(undefined);
    await flush();
    expect(log).not.toContain("enqueue-read-model");

    sweep.resolve({
      ok: true,
      scanned: 0,
      recalculated: 0,
      healed: 0,
      failed: [],
      deferred: 0,
      results: [],
    });
    await run;

    expect(log[log.length - 1]).toBe("enqueue-read-model");
    expect(log.indexOf("freeze")).toBeLessThan(log.indexOf("sync"));
    expect(log.indexOf("freeze")).toBeLessThan(log.indexOf("sweep"));
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledWith(
      env,
      "rebuild=active&kinds=standings,toplists,stats"
    );
  });

  // 五个依赖逐个当「最后一个」：其余四个都 settle 后仍不能入队，只有它也 settle 才入队。
  // 只断言「全部 settle 后入队」钉不住等待集合——allSettled 少等一个成员时，
  // 上面那个大用例只要该成员恰好先完成就照样通过。这里每人单独当尾巴才会杀掉缩水。
  const members = ["sync", "sweep", "account", "heal", "recover"] as const;

  it.each(members)("%s 未 settle 时不得入队，最后一个 settle 后才入队一次", async (last) => {
    const freeze = deferred<Awaited<ReturnType<typeof freezeClosedSeasonInjuries>>>();
    const sync = deferred<Awaited<ReturnType<typeof runRosterSync>>>();
    const sweep = deferred<Awaited<ReturnType<typeof sweepInjuryLifecycle>>>();
    const account = deferred<Awaited<ReturnType<typeof runAccountMirror>>>();
    const heal = deferred<Awaited<ReturnType<typeof healPendingRebuilds>>>();
    const recover = deferred<Awaited<ReturnType<typeof recoverScheduleJobs>>>();

    vi.mocked(freezeClosedSeasonInjuries).mockImplementation(() => freeze.promise);
    vi.mocked(runRosterSync).mockImplementation(() => sync.promise);
    vi.mocked(sweepInjuryLifecycle).mockImplementation(() => sweep.promise);
    vi.mocked(runAccountMirror).mockImplementation(() => account.promise);
    vi.mocked(healPendingRebuilds).mockImplementation(() => heal.promise);
    vi.mocked(recoverScheduleJobs).mockImplementation(() => recover.promise);

    const env = envWith();
    const run = runHourlyCron(env);
    freeze.resolve(0);
    await flush();

    // 除 last 外的四个先 settle；sync 链里的回填不用管，走 beforeEach 的默认实现。
    const jobs = [
      {
        name: "sync" as const,
        resolve: () => sync.resolve({ ok: true, summary: null, touchedPlayerIds: [] }),
      },
      {
        name: "sweep" as const,
        resolve: () =>
          sweep.resolve({
            ok: true,
            scanned: 0,
            recalculated: 0,
            healed: 0,
            failed: [],
            deferred: 0,
            results: [],
          }),
      },
      { name: "account" as const, resolve: () => account.resolve(undefined) },
      { name: "heal" as const, resolve: () => heal.resolve({ healed: 0, failed: 0 }) },
      { name: "recover" as const, resolve: () => recover.resolve(undefined) },
    ];
    for (const job of jobs) if (job.name !== last) job.resolve();
    await flush();

    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();

    jobs.find((job) => job.name === last)!.resolve();
    await run;

    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledWith(
      env,
      "rebuild=active&kinds=standings,toplists,stats"
    );
  });
});

describe("runHourlyCron 并发", () => {
  it("freeze pending 时 account/heal/recover 已启动，sync/sweep 等 freeze", async () => {
    const freeze = deferred<Awaited<ReturnType<typeof freezeClosedSeasonInjuries>>>();
    vi.mocked(freezeClosedSeasonInjuries).mockImplementation(() => freeze.promise);

    const env = envWith();
    const run = runHourlyCron(env);
    await flush();

    expect(runAccountMirror).toHaveBeenCalledTimes(1);
    expect(healPendingRebuilds).toHaveBeenCalledTimes(1);
    expect(healPendingRebuilds).toHaveBeenCalledWith(env, { autoFill: buildAutoFillPlan });
    expect(recoverScheduleJobs).toHaveBeenCalledTimes(1);
    // freeze 没结束，sync/sweep 一个都不许动。
    expect(runRosterSync).not.toHaveBeenCalled();
    expect(sweepInjuryLifecycle).not.toHaveBeenCalled();

    freeze.resolve(0);
    await run;

    expect(runRosterSync).toHaveBeenCalledTimes(1);
    expect(sweepInjuryLifecycle).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
  });
});

describe("runHourlyCron 失败隔离", () => {
  const failingJobs = [
    ["runRosterSync", () => vi.mocked(runRosterSync).mockRejectedValue(new Error("sync boom"))],
    [
      "sweepInjuryLifecycle",
      () => vi.mocked(sweepInjuryLifecycle).mockRejectedValue(new Error("sweep boom")),
    ],
    ["runAccountMirror", () => vi.mocked(runAccountMirror).mockRejectedValue(new Error("account boom"))],
    [
      "healPendingRebuilds",
      () => vi.mocked(healPendingRebuilds).mockRejectedValue(new Error("heal boom")),
    ],
    [
      "recoverScheduleJobs",
      () => vi.mocked(recoverScheduleJobs).mockRejectedValue(new Error("recover boom")),
    ],
  ] as const;

  it.each(failingJobs)("%s reject 时仍 resolve 且照常入队 read-model", async (name, setFailure) => {
    setFailure();
    const env = envWith();

    await expect(runHourlyCron(env)).resolves.toBeUndefined();

    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledWith(
      env,
      "rebuild=active&kinds=standings,toplists,stats"
    );
    // 名册对账都没跑成，履历回填不能拿半写的库当观察值。
    if (name === "runRosterSync") expect(runHistoryBackfill).not.toHaveBeenCalled();
  });

  it("runRosterSync 返回 ok:false 时不回填履历，但仍入队 read-model", async () => {
    vi.mocked(runRosterSync).mockResolvedValue({
      ok: false,
      summary: null,
      touchedPlayerIds: [1],
    });

    await expect(runHourlyCron(envWith())).resolves.toBeUndefined();

    expect(runHistoryBackfill).not.toHaveBeenCalled();
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
  });

  it("legacy 回填闸门命中时不 sweep，但仍入队 read-model", async () => {
    const env = envWith({
      prepare: () => ({ first: async () => ({ x: 1 }) }),
    });

    await expect(runHourlyCron(env)).resolves.toBeUndefined();

    expect(sweepInjuryLifecycle).not.toHaveBeenCalled();
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
  });
});
