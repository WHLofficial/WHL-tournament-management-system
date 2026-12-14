import type { Bindings } from "../env";
import type { BackgroundJobHandler, BackgroundJobKind } from "./background-jobs";
import { runReadModelJob } from "./read-model-job";
import { runHourlyCron } from "./cron-jobs";
import { runCronTaskJob } from "./cron-task-runner";
import { runInjuryRecalcJob } from "./injury-recalc";
import { runFinishJob } from "./finish-job-runner";
import { runScheduleJob } from "../routes/admin/schedule";

/**
 * JobRunnerDO 消费 background_job 时的 kind → handler 映射。
 *
 * 抽成纯函数是为了让测试不必加载 cloudflare:workers 的 DO 也能钉住每种 kind 落到哪个任务；
 * 返回类型按 BackgroundJobKind 穷举，新增 kind 忘了注册 handler 会直接 typecheck 失败
 * （运行时 processBackgroundJobs 另有 Object.hasOwn 的未知 kind 兜底）。
 */
export function createJobHandlers(
  env: Bindings
): Record<BackgroundJobKind, BackgroundJobHandler> {
  return {
    "read-model": (payload) => runReadModelJob(env, payload),
    "cron-hourly": () => runHourlyCron(env),
    // 整点 cron 拆出的子任务：每行一条，执行器自带 D1 查询预算；
    // 坏载荷由 parseCronTask 在入口抛错，让该行 failed 而不是半途而废。
    "cron-task": (payload) => runCronTaskJob(env, payload),
    // 伤停重算：scan 解析名单、chunk 每次只重算 2 条；payload 自带 phase，坏载荷直接 failed。
    "injury-recalc": (payload) => runInjuryRecalcJob(env, payload),
    // 终场后续链：每个 alarm 只跑一个 phase；坏载荷直接 failed（parseFinishPayload 抛错）。
    // T3 handler 不带 ExecutionContext：cron 的 purge 降级为 fire-and-forget，不阻塞批次。
    finish: (payload) => runFinishJob(env, payload),
    // 赛程生成的 CPU 预算远超 Free 的请求上限：请求路径只入队（payload=jobId），
    // 真正的 shuffle/退火在 JobRunnerDO 里跑。非法载荷直接让背景任务 failed。
    schedule: (payload) => {
      const jobId = Number(payload);
      if (!Number.isInteger(jobId) || jobId <= 0) {
        throw new Error(`invalid schedule job id: ${payload}`);
      }
      return runScheduleJob(env, jobId);
    },
  };
}
