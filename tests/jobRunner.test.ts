// JobRunnerDO 的三个依赖点：DO 本身很薄，逻辑落在
// runReadModelJob（worker/lib/read-model-job.ts，把载荷转成 ComputeDO 重建）、
// runHourlyCron（worker/lib/cron-jobs.ts，整点重任务）与
// ensureJobRunner（worker/lib/background-jobs.ts，单例 alarm 自举）。
// handler map 抽在 worker/lib/job-handlers.ts：这里只测纯函数，不加载 cloudflare:workers 的 DO。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import { ensureJobRunner } from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { runReadModelJob } from "../worker/lib/read-model-job";
import { applyMigrations, createTestD1, sqlAll } from "./d1";

// 整点任务整段替换掉：handler map 只负责「选对人」，runHourlyCron 自己的顺序在
// tests/cronJobs.test.ts 里单独钉。read-model 保留真实实现（包一层 spy），
// 既有的 runReadModelJob 用例继续断言真实行为。
vi.mock("../worker/lib/cron-jobs", () => ({ runHourlyCron: vi.fn(async () => {}) }));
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
  });

  it("只注册 read-model 与 cron-hourly 两种 kind", () => {
    expect(Object.keys(createJobHandlers({} as Bindings)).sort()).toEqual([
      "cron-hourly",
      "read-model",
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
