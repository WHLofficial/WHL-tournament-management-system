// JobRunnerDO 的三个依赖点：DO 本身很薄，逻辑落在
// runReadModelJob（worker/lib/read-model-job.ts，把载荷转成 ComputeDO 重建）、
// runHourlyCron（worker/lib/cron-jobs.ts，整点重任务）与
// ensureJobRunner（worker/lib/background-jobs.ts，单例 alarm 自举）。
// handler map 抽在 worker/lib/job-handlers.ts：大部分用例只测纯函数；
// 文件末尾的 alarm 布线用例才真正构造 JobRunnerDO（cloudflare:workers 由 vitest alias 的
// tests/stubs/cloudflare-workers.ts 顶替）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import {
  ensureJobRunner,
  processBackgroundJobs,
  runJobRunnerRound,
} from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { reapStaleFinishJobs } from "../worker/lib/finish-jobs";
import {
  recoverFinishInjuryDeferred,
  recoverInjuryScopes,
  runInjuryRecalcJob,
} from "../worker/lib/injury-recalc";
import { runReadModelJob } from "../worker/lib/read-model-job";
import { JobRunnerDO } from "../worker/durable/job-runner";
import { applyMigrations, createTestD1, sqlAll, sqlGet } from "./d1";

// 整点任务整段替换掉：handler map 只负责「选对人」，runHourlyCron 自己的顺序在
// tests/cronJobs.test.ts 里单独钉。read-model 保留真实实现（包一层 spy），
// 既有的 runReadModelJob 用例继续断言真实行为。
vi.mock("../worker/lib/cron-jobs", () => ({ runHourlyCron: vi.fn(async () => {}) }));
vi.mock("../worker/lib/injury-recalc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/injury-recalc")>();
  return {
    ...actual,
    runInjuryRecalcJob: vi.fn(async () => {}),
    // 恢复扫描保持真实实现（空库也要计入固定查询数），只包一层 spy 供布线与隔离用例断言。
    recoverInjuryScopes: vi.fn(actual.recoverInjuryScopes),
    recoverFinishInjuryDeferred: vi.fn(actual.recoverFinishInjuryDeferred),
  };
});
vi.mock("../worker/lib/finish-jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/finish-jobs")>();
  return { ...actual, reapStaleFinishJobs: vi.fn(actual.reapStaleFinishJobs) };
});
vi.mock("../worker/lib/background-jobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/background-jobs")>();
  // 调度实现保持真实：纯函数细节在 tests/backgroundJobs.test.ts，这里只 spy DO 的入口。
  return { ...actual, runJobRunnerRound: vi.fn(actual.runJobRunnerRound) };
});
vi.mock("../worker/lib/read-model-job", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/read-model-job")>();
  return { ...actual, runReadModelJob: vi.fn(actual.runReadModelJob) };
});

// 记录 DO 调用的桩：idFromName/get/fetch 三步都落进 seen，顺序即调用顺序。
function recordingCompute(response: Response, seen: string[]) {
  return {
    idFromName(name: string) {
      seen.push(`id:${name}`);
      return name;
    },
    get(id: string) {
      seen.push(`get:${id}`);
      return {
        fetch(input: string) {
          seen.push(`url:${input}`);
          return Promise.resolve(response);
        },
      };
    },
  };
}

// handler map 的 kind → 任务走向：cron-hourly 必须落到整点重任务，
// read-model 必须把载荷原样交给 runReadModelJob。漏一个 kind 就是线上任务静默 failed。
describe("createJobHandlers", () => {
  beforeEach(() => {
    vi.mocked(runHourlyCron).mockClear();
    vi.mocked(runReadModelJob).mockClear();
    vi.mocked(runInjuryRecalcJob).mockClear();
  });

  it("注册 read-model、cron-hourly、cron-task、schedule、injury-recalc 与 finish 六种 kind", () => {
    expect(Object.keys(createJobHandlers({} as Bindings)).sort()).toEqual([
      "cron-hourly",
      "cron-task",
      "finish",
      "injury-recalc",
      "read-model",
      "schedule",
    ]);
  });

  it('"cron-hourly" 调用 runHourlyCron（重活只能在 DO 里跑）', async () => {
    const env = {} as Bindings;

    await createJobHandlers(env)["cron-hourly"]("hourly");

    expect(runHourlyCron).toHaveBeenCalledTimes(1);
    expect(runHourlyCron).toHaveBeenCalledWith(env);
  });

  it('"read-model" 把载荷原样交给 runReadModelJob', async () => {
    const calls: string[] = [];
    const env = {
      COMPUTE: {
        idFromName: (name: string) => {
          calls.push(`id:${name}`);
          return name;
        },
        get: (id: string) => ({
          fetch: (input: string) => {
            calls.push(`url:${input}`);
            return Promise.resolve(Response.json({}, { status: 200 }));
          },
        }),
      },
    } as unknown as Bindings;

    await createJobHandlers(env)["read-model"]("rebuild=stats");

    expect(runReadModelJob).toHaveBeenCalledTimes(1);
    expect(runReadModelJob).toHaveBeenCalledWith(env, "rebuild=stats");
    expect(calls).toEqual([
      "id:standings:global",
      "url:https://compute.internal/rebuild?rebuild=stats",
    ]);
  });

  it('"injury-recalc" 把载荷原样交给 runInjuryRecalcJob', async () => {
    const env = {} as Bindings;

    await createJobHandlers(env)["injury-recalc"]('{"phase":"chunk","scopeId":7}');

    expect(runInjuryRecalcJob).toHaveBeenCalledTimes(1);
    expect(runInjuryRecalcJob).toHaveBeenCalledWith(env, '{"phase":"chunk","scopeId":7}');
  });

  it('"schedule" 把载荷转成 jobId：跑完真实赛程任务并置 done', async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const iso = "2026-01-01T00:00:00Z";
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (46, 1, '赛46', 'round_robin', 'running', 1, ?)"
      )
      .run(iso);
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (460, 46, 'round_robin', 1, ?)"
      )
      .run(JSON.stringify({ loops: 2 }));
    for (let i = 0; i < 4; i++) {
      sqlite
        .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
        .run(40 + i, `T${40 + i}`, iso);
      sqlite
        .prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 46, ?, ?, NULL)")
        .run(460 + i, 40 + i, i + 1);
    }
    sqlite
      .prepare(
        "INSERT INTO schedule_job (id, tournament_id, stage_id, kind, mode, status, seed, budget_ms, created_at) VALUES (9, 46, 460, 'generate_double', 'asymmetric', 'pending', 42, 15000, ?)"
      )
      .run(iso);
    sqlite.prepare("INSERT INTO background_job (kind, payload) VALUES ('schedule', '9')").run();
    const env = { DB: createTestD1(sqlite) } as unknown as Bindings;

    const counts = await processBackgroundJobs(env.DB, createJobHandlers(env));

    expect(counts).toEqual({ claimed: 1, done: 1, failed: 0 });
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job WHERE id = 9")?.status).toBe(
      "done"
    );
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match WHERE stage_id = 460")?.n).toBe(
      12
    );
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM background_job WHERE id = 1")?.status).toBe(
      "done"
    );
  });

  it('"schedule" 非法载荷：背景任务 failed，已有 schedule_job 行不被触碰', async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    sqlite.prepare("INSERT INTO background_job (kind, payload) VALUES ('schedule', 'abc')").run();
    sqlite
      .prepare(
        `INSERT INTO schedule_job (id, tournament_id, stage_id, mode, seed, budget_ms, created_at)
         VALUES (1, 7, 70, 'asymmetric', 1, 15000, '2026-12-09T00:00:00.000Z')`
      )
      .run();
    const env = { DB: createTestD1(sqlite) } as unknown as Bindings;

    const counts = await processBackgroundJobs(env.DB, createJobHandlers(env));

    expect(counts).toEqual({ claimed: 1, done: 0, failed: 1 });
    const row = sqlGet<{ status: string; last_error: string }>(
      sqlite,
      "SELECT status, last_error FROM background_job WHERE id = 1"
    );
    expect(row?.status).toBe("failed");
    expect(row?.last_error).toBe("invalid schedule job id: abc");
    // 载荷解析失败时 id 可能是任意字符串，绝不能顺手把别的任务行改坏
    const job = sqlGet<{ status: string; error: string | null }>(
      sqlite,
      "SELECT status, error FROM schedule_job WHERE id = 1"
    );
    expect(job).toEqual({ status: "pending", error: null });
  });
});

describe("runReadModelJob", () => {
  it("成功：按 standings:<tid> 选 DO 并视为完成", async () => {
    const seen: string[] = [];
    const env = {
      COMPUTE: recordingCompute(new Response("{}", { status: 200 }), seen),
    } as unknown as Bindings;

    await expect(runReadModelJob(env, "rebuild=standings&tid=8")).resolves.toBeUndefined();

    expect(seen).toEqual([
      "id:standings:8",
      "get:standings:8",
      "url:https://compute.internal/rebuild?rebuild=standings&tid=8",
    ]);
  });

  it("失败：非 2xx 响应带状态码与截断后的 body 抛错", async () => {
    const seen: string[] = [];
    const env = {
      COMPUTE: recordingCompute(new Response("stage 80 not found", { status: 500 }), seen),
    } as unknown as Bindings;

    // Response body 只能读一次，错误文案要在同一次 rejection 上断言完。
    const error = await runReadModelJob(env, "rebuild=standings&tid=8").then(
      () => null,
      (e: unknown) => (e instanceof Error ? e : new Error(String(e)))
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/read-model rebuild failed: 500/);
    expect(error?.message).toContain("stage 80 not found");
  });

  it("缺 COMPUTE 绑定 → 抛错（runner 是生产专属路径，不能静默跳过）", async () => {
    await expect(runReadModelJob({} as unknown as Bindings, "rebuild=stats")).rejects.toThrow(
      "COMPUTE binding missing"
    );
  });
});

describe("ensureJobRunner", () => {
  it("没有 JOB_RUNNER 绑定时直接返回", async () => {
    await expect(ensureJobRunner({} as unknown as Bindings)).resolves.toBeUndefined();
  });

  it("有绑定：对单例 read-model-runner 调 /ensure", async () => {
    const seen: string[] = [];
    const env = {
      JOB_RUNNER: {
        idFromName(name: string) {
          seen.push(`id:${name}`);
          return "runner-id";
        },
        get(id: string) {
          seen.push(`get:${id}`);
          return {
            fetch(input: string) {
              seen.push(`url:${input}`);
              return Promise.resolve(Response.json({ ok: true }));
            },
          };
        },
      },
    } as unknown as Bindings;

    await expect(ensureJobRunner(env)).resolves.toBeUndefined();

    expect(seen).toEqual([
      "id:read-model-runner",
      "get:runner-id",
      "url:https://job-runner.internal/ensure",
    ]);
  });

  it("/ensure 返回非 2xx（503）→ 抛错，不能把自举失败当成功", async () => {
    const env = {
      JOB_RUNNER: {
        idFromName: () => "runner-id",
        get: () => ({
          fetch: () => Promise.resolve(new Response("unavailable", { status: 503 })),
        }),
      },
    } as unknown as Bindings;

    await expect(ensureJobRunner(env)).rejects.toThrow(/503/);
  });
});

// cron 布线回归：5 分钟档自举 JobRunnerDO、入队全局 feed 重建后立刻 return，
// 不能顺带跑整点重任务（runHourlyCron 只由 cron-hourly 任务消费）。
describe("scheduled 5 分钟档", () => {
  it("自举 /ensure 并入队 rebuild=feed，不触发整点重任务", async () => {
    const fetched: string[] = [];
    const pending: Promise<unknown>[] = [];
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const env = {
      JOB_RUNNER: {
        idFromName: () => "runner-id",
        get: () => ({
          fetch: (input: string) => {
            fetched.push(input);
            return Promise.resolve(Response.json({ ok: true }));
          },
        }),
      },
      DB: createTestD1(sqlite),
      COMPUTE: {},
    } as unknown as Bindings;
    const ctx = {
      waitUntil: (p: Promise<unknown>) => {
        pending.push(p);
      },
      passThroughOnException: () => {},
    };

    (app as unknown as {
      scheduled(e: { cron: string }, env: Bindings, ctx: ExecutionContext): void;
    }).scheduled({ cron: "*/5 * * * *" }, env, ctx as unknown as ExecutionContext);
    await Promise.all(pending);

    expect(fetched).toEqual(["https://job-runner.internal/ensure"]);
    expect(
      sqlAll<{ kind: string; payload: string }>(sqlite, "SELECT kind, payload FROM background_job"),
    ).toEqual([{ kind: "read-model", payload: "rebuild=feed" }]);
    expect(runHourlyCron).not.toHaveBeenCalled();
  });
});

// 唯一钉住 JobRunnerDO.alarm() 真的走两阶段调度（runJobRunnerRound）的用例：
// 若 alarm 退回 processBackgroundJobs，第一轮就会把 schedule 一起消费，下面的
// pending 断言立刻变红。runJobRunnerRound 的纯函数用例在 tests/backgroundJobs.test.ts，
// 覆不到这层布线。
describe("JobRunnerDO.alarm 布线", () => {
  it("第一轮 cron 待办时 schedule 留到下一轮；第二轮真正消费（背景行 done、任务行 failed）", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const iso = "2026-01-01T00:00:00.000Z";
    sqlite.prepare("INSERT INTO background_job (kind, payload) VALUES ('cron-hourly', 'hourly')").run();
    sqlite.prepare("INSERT INTO background_job (kind, payload) VALUES ('schedule', '9003')").run();
    // 最小任务行：阶段不存在，runner 预检会立刻把它置 failed——这里只关心「schedule 被领走」，
    // 不关心生成成功。cron-hourly 的 runHourlyCron 已被 mock 成 no-op，第一轮很快。
    sqlite
      .prepare(
        `INSERT INTO schedule_job (id, tournament_id, stage_id, kind, mode, status, seed, budget_ms, created_at)
         VALUES (9003, 46, 460, 'generate_double', 'asymmetric', 'pending', 42, 15000, ?)`
      )
      .run(iso);

    const alarms: number[] = [];
    const ctx = {
      storage: {
        getAlarm: async () => null,
        setAlarm: async (t: number) => {
          alarms.push(t);
        },
      },
    };
    const runner = new JobRunnerDO(ctx as never, { DB: createTestD1(sqlite) } as unknown as Bindings);
    const bgStatus = (payload: string) =>
      sqlGet<{ status: string }>(
        sqlite,
        "SELECT status FROM background_job WHERE payload = ?",
        payload
      )?.status;
    const jobStatus = () =>
      sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job WHERE id = 9003")?.status;

    await runner.alarm();

    expect(alarms).toHaveLength(1);
    expect(bgStatus("hourly")).toBe("done"); // 证明本轮真的跑了，cron 才会挡住 schedule
    expect(bgStatus("9003")).toBe("pending"); // cron 待办：本轮不碰 schedule
    expect(jobStatus()).toBe("pending");

    await runner.alarm(); // cron 已被第一轮消费完：本轮补跑 schedule

    expect(alarms).toHaveLength(2);
    expect(bgStatus("9003")).toBe("done");
    expect(jobStatus()).toBe("failed"); // 阶段不存在 → 预检快速失败；重点是在 runner 里真的跑了
  });
});

// T7 恢复期隔离：alarm 尾部四步（后台 reaper → 调度 → finish reaper → 两项恢复）
// 任一步抛错不能拖垮其余步骤；finally 必须在抛错后照样续挂下一次 alarm。
describe("JobRunnerDO 恢复期隔离", () => {
  it("四项恢复各执行一次；中途两个恢复抛错也不影响后续与续挂", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const alarms: number[] = [];
    const ctx = {
      storage: {
        getAlarm: async () => null,
        setAlarm: async (t: number) => {
          alarms.push(t);
        },
      },
    };
    const runner = new JobRunnerDO(ctx as never, { DB: createTestD1(sqlite) } as unknown as Bindings);

    const roundSpy = vi.mocked(runJobRunnerRound).mockClear();
    const finishReapSpy = vi.mocked(reapStaleFinishJobs).mockClear();
    const scopesSpy = vi.mocked(recoverInjuryScopes).mockClear();
    const deferredSpy = vi.mocked(recoverFinishInjuryDeferred).mockClear();
    scopesSpy.mockRejectedValueOnce(new Error("scope recovery exploded"));
    deferredSpy.mockRejectedValueOnce(new Error("finish deferred recovery exploded"));
    const before = Date.now();

    await runner.alarm();

    expect(roundSpy).toHaveBeenCalledTimes(1);
    expect(finishReapSpy).toHaveBeenCalledTimes(1);
    expect(scopesSpy).toHaveBeenCalledTimes(1);
    expect(deferredSpy).toHaveBeenCalledTimes(1);
    // 顺序固定：调度先于 finish reaper，两项恢复都在 reaper 之后依次执行。
    const order = [roundSpy, finishReapSpy, scopesSpy, deferredSpy].map(
      (spy) => spy.mock.invocationCallOrder[0]
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // finish reaper 只清 120s 前卡在 running 的行。
    const cutoff = finishReapSpy.mock.calls[0][1];
    expect(Date.parse(cutoff)).toBeGreaterThanOrEqual(before - 120_000 - 1_000);
    expect(Date.parse(cutoff)).toBeLessThanOrEqual(Date.now() - 120_000 + 1_000);
    // scopes 抛错后 deferred 照样执行，且 alarm 仍然续挂。
    expect(alarms).toHaveLength(1);
    expect(alarms[0]).toBeGreaterThan(Date.now());
  });
});
