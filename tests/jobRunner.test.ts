// JobRunnerDO 的两个依赖点：DO 本身很薄，逻辑落在
// runReadModelJob（worker/lib/read-model-job.ts，把载荷转成 ComputeDO 重建）与
// ensureJobRunner（worker/lib/background-jobs.ts，单例 alarm 自举）。
// 这里用桩对象钉住二者对绑定的调用面与失败语义，不引入 DO 测试框架。
import { describe, expect, it } from "vitest";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import { ensureJobRunner } from "../worker/lib/background-jobs";
import { runReadModelJob } from "../worker/lib/read-model-job";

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

// cron 布线回归：5 分钟档只自举 JobRunnerDO 并立刻 return，不能顺带跑整点重任务。
// 用会在访问时抛错的 DB getter 钉住「return 丢了」——那时 scheduled 会同步抛错。
describe("scheduled 5 分钟档", () => {
  it("只对 JobRunnerDO 调 /ensure，不触碰整点重任务用的 DB", async () => {
    const fetched: string[] = [];
    const pending: Promise<unknown>[] = [];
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
      get DB(): D1Database {
        throw new Error("5 分钟档不应触发整点重任务");
      },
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
  });
});
