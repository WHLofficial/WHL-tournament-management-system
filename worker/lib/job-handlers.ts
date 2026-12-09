import type { Bindings } from "../env";
import type { BackgroundJobHandler, BackgroundJobKind } from "./background-jobs";
import { runReadModelJob } from "./read-model-job";
import { runHourlyCron } from "./cron-jobs";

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
  };
}
