// 整点 cron 的 DO 侧执行顺序（T6a）：scheduled 只入队 cron-hourly，
// 真正的重活在 worker/lib/cron-jobs.ts 里跑。这里用可控 promise 钉住：
//   1) freeze 完成后 sync/sweep 才启动；account/heal/recover 与 freeze 并发；
//   2) sweep 只入队 injury-recalc sweep 扫描，不再内联跑伤停生命周期，
//      read-model 由 scan 的 terminal state 负责；
//   3) legacy 回填闸门/刹车命中时回到 active 读模型兜底，不再入队扫描；
//   4) 任一任务 reject，runHourlyCron 仍 resolve；sync 半失败不回填履历。
// 依赖模块全部 mock，测试不碰网络、D1 或 DO；fake DB 只负责 sweep 前的 legacy 闸门。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { runRosterSync } from "../worker/lib/clubRoster";
import { runHistoryBackfill } from "../worker/lib/playerHistory";
import { runAccountMirror } from "../worker/lib/accountMirror";
import { healPendingRebuilds } from "../worker/lib/rebuild-guard";
import { recoverScheduleJobs } from "../worker/lib/schedule-jobs";
import { freezeClosedSeasonInjuries } from "../worker/lib/injuryLifecycle";
import { buildAutoFillPlan } from "../worker/routes/admin/schedule";
import { enqueueReadModelRebuildSafe } from "../worker/lib/read-model";
import { enqueueInjuryRecalcScan } from "../worker/lib/injury-recalc";

vi.mock("../worker/lib/clubRoster", () => ({ runRosterSync: vi.fn() }));
vi.mock("../worker/lib/playerHistory", () => ({ runHistoryBackfill: vi.fn() }));
vi.mock("../worker/lib/accountMirror", () => ({ runAccountMirror: vi.fn() }));
vi.mock("../worker/lib/rebuild-guard", () => ({ healPendingRebuilds: vi.fn() }));
vi.mock("../worker/lib/schedule-jobs", () => ({ recoverScheduleJobs: vi.fn() }));
vi.mock("../worker/lib/injuryLifecycle", () => ({ freezeClosedSeasonInjuries: vi.fn() }));
vi.mock("../worker/routes/admin/schedule", () => ({ buildAutoFillPlan: vi.fn() }));
vi.mock("../worker/lib/read-model", () => ({ enqueueReadModelRebuildSafe: vi.fn() }));
vi.mock("../worker/lib/injury-recalc", () => ({ enqueueInjuryRecalcScan: vi.fn() }));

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
// 记录闸门调用，便于断言它确实跑在入队扫描之前。
function fakeDb(log?: string[], legacy = false) {
  return {
    prepare(sql: string) {
      if (log && sql.includes("legacy_lifecycle")) log.push("gate");
      return { first: async () => (legacy ? { x: 1 } : null) };
    },
  };
}

function envWith(db: unknown = fakeDb(), extra: Record<string, unknown> = {}): Bindings {
  return { DB: db, ...extra } as unknown as Bindings;
}

const SCAN_DESCRIPTOR = {
  scope: "sweep",
  scopeKey: "hour",
  generation: 0,
  trigger: "cron",
  actorUserId: null,
  readModelQueries: ["rebuild=active&kinds=standings,toplists,stats"],
};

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
  vi.mocked(enqueueReadModelRebuildSafe).mockResolvedValue(undefined);
  vi.mocked(enqueueInjuryRecalcScan).mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runHourlyCron 顺序", () => {
  it("freeze 完成后才入队 sweep 扫描；不再直接入队 read-model", async () => {
    const log: string[] = [];
    const freeze = deferred<Awaited<ReturnType<typeof freezeClosedSeasonInjuries>>>();
    const sync = deferred<Awaited<ReturnType<typeof runRosterSync>>>();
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
    vi.mocked(enqueueInjuryRecalcScan).mockImplementation(async () => {
      log.push("enqueue-scan");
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

    const env = envWith(fakeDb(log));
    const run = runHourlyCron(env);
    await flush();

    // 只有 freeze 一个前置，account/heal/recover 不等任何东西。
    expect(log).toEqual(["freeze", "account", "heal", "recover"]);

    freeze.resolve(0);
    await flush();

    // freeze 完成后 sync 与扫描入队才开始，且闸门先于入队。
    expect(log).toContain("sync");
    expect(log).toContain("enqueue-scan");
    expect(log.indexOf("gate")).toBeLessThan(log.indexOf("enqueue-scan"));
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledTimes(1);
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledWith(env, SCAN_DESCRIPTOR);
    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();

    const settled = vi.fn();
    void run.then(settled);
    account.resolve(undefined);
    heal.resolve({ healed: 0, failed: 0 });
    recover.resolve(undefined);
    await flush();
    expect(settled).not.toHaveBeenCalled();

    sync.resolve({ ok: true, summary: null, touchedPlayerIds: [3, 4] });
    await flush();
    expect(runHistoryBackfill).toHaveBeenCalledWith(env, { skip: new Set([3, 4]) });

    await run;
    expect(settled).toHaveBeenCalledTimes(1);
  });

  const members = ["sync", "account", "heal", "recover"] as const;

  it.each(members)("%s 未 settle 时 runHourlyCron 不 resolve", async (last) => {
    const freeze = deferred<Awaited<ReturnType<typeof freezeClosedSeasonInjuries>>>();
    const sync = deferred<Awaited<ReturnType<typeof runRosterSync>>>();
    const account = deferred<Awaited<ReturnType<typeof runAccountMirror>>>();
    const heal = deferred<Awaited<ReturnType<typeof healPendingRebuilds>>>();
    const recover = deferred<Awaited<ReturnType<typeof recoverScheduleJobs>>>();

    vi.mocked(freezeClosedSeasonInjuries).mockImplementation(() => freeze.promise);
    vi.mocked(runRosterSync).mockImplementation(() => sync.promise);
    vi.mocked(runAccountMirror).mockImplementation(() => account.promise);
    vi.mocked(healPendingRebuilds).mockImplementation(() => heal.promise);
    vi.mocked(recoverScheduleJobs).mockImplementation(() => recover.promise);

    const env = envWith();
    const settled = vi.fn();
    void runHourlyCron(env).then(settled);
    freeze.resolve(0);
    await flush();

    // 除 last 外的三个先 settle；sync 链里的回填走 beforeEach 的默认实现。
    const jobs = [
      {
        name: "sync" as const,
        resolve: () => sync.resolve({ ok: true, summary: null, touchedPlayerIds: [] }),
      },
      { name: "account" as const, resolve: () => account.resolve(undefined) },
      { name: "heal" as const, resolve: () => heal.resolve({ healed: 0, failed: 0 }) },
      { name: "recover" as const, resolve: () => recover.resolve(undefined) },
    ];
    for (const job of jobs) if (job.name !== last) job.resolve();
    await flush();

    expect(settled).not.toHaveBeenCalled();

    jobs.find((job) => job.name === last)!.resolve();
    await flush();

    expect(settled).toHaveBeenCalledTimes(1);
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
  });
});

describe("runHourlyCron 并发", () => {
  it("freeze pending 时 account/heal/recover 已启动，sync 等 freeze", async () => {
    const freeze = deferred<Awaited<ReturnType<typeof freezeClosedSeasonInjuries>>>();
    vi.mocked(freezeClosedSeasonInjuries).mockImplementation(() => freeze.promise);

    const env = envWith();
    const run = runHourlyCron(env);
    await flush();

    expect(runAccountMirror).toHaveBeenCalledTimes(1);
    expect(healPendingRebuilds).toHaveBeenCalledTimes(1);
    expect(healPendingRebuilds).toHaveBeenCalledWith(env, { autoFill: buildAutoFillPlan });
    expect(recoverScheduleJobs).toHaveBeenCalledTimes(1);
    // freeze 没结束，sync 和扫描入队都不许动。
    expect(runRosterSync).not.toHaveBeenCalled();
    expect(enqueueInjuryRecalcScan).not.toHaveBeenCalled();

    freeze.resolve(0);
    await run;

    expect(runRosterSync).toHaveBeenCalledTimes(1);
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledTimes(1);
  });

  it("源码不再内联 sweep，且仍等待 sync/sweep/account/heal/recover/season 六个成员", () => {
    const src = readFileSync("worker/lib/cron-jobs.ts", "utf8");
    expect(src).not.toContain("sweepInjuryLifecycle");
    expect(src).toContain("enqueueInjuryRecalcScan");
    expect(src).toContain("Promise.allSettled([sync, sweep, account, heal, recover, season])");
  });
});

describe("runHourlyCron 失败隔离", () => {
  const failingJobs = [
    ["runRosterSync", () => vi.mocked(runRosterSync).mockRejectedValue(new Error("sync boom"))],
    [
      "enqueueInjuryRecalcScan",
      () => vi.mocked(enqueueInjuryRecalcScan).mockRejectedValue(new Error("scan boom")),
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

  it.each(failingJobs)("%s reject 时仍 resolve", async (name, setFailure) => {
    setFailure();
    const env = envWith();

    await expect(runHourlyCron(env)).resolves.toBeUndefined();

    // 扫描失败不回退成直接重建读模型；成功路径同理，读模型只由 scan terminal 负责。
    expect(enqueueReadModelRebuildSafe).not.toHaveBeenCalled();
    // 名册对账都没跑成，履历回填不能拿半写的库当观察值。
    if (name === "runRosterSync") expect(runHistoryBackfill).not.toHaveBeenCalled();
  });

  it("runRosterSync 返回 ok:false 时不回填履历", async () => {
    vi.mocked(runRosterSync).mockResolvedValue({
      ok: false,
      summary: null,
      touchedPlayerIds: [1],
    });

    await expect(runHourlyCron(envWith())).resolves.toBeUndefined();

    expect(runHistoryBackfill).not.toHaveBeenCalled();
    expect(enqueueInjuryRecalcScan).toHaveBeenCalledTimes(1);
  });

  it("legacy 回填闸门命中时不入队扫描，入队 active 读模型兜底", async () => {
    const env = envWith(fakeDb(undefined, true));

    await expect(runHourlyCron(env)).resolves.toBeUndefined();

    expect(enqueueInjuryRecalcScan).not.toHaveBeenCalled();
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledWith(
      env,
      "rebuild=active&kinds=standings,toplists,stats",
    );
  });

  it("刹车 INJURY_RECALC_ENABLED=false 时不入队扫描，入队 active 读模型兜底", async () => {
    const env = envWith(fakeDb(), { INJURY_RECALC_ENABLED: "false" });

    await expect(runHourlyCron(env)).resolves.toBeUndefined();

    expect(enqueueInjuryRecalcScan).not.toHaveBeenCalled();
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledTimes(1);
    expect(enqueueReadModelRebuildSafe).toHaveBeenCalledWith(
      env,
      "rebuild=active&kinds=standings,toplists,stats",
    );
  });
});
