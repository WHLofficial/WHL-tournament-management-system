import type { Bindings } from "../env";
import { enqueueFeedIncrementalRetry } from "./feed-control";
import { rebuildReadModel } from "./read-model";

/**
 * 消费一条 read-model 后台任务。
 *
 * 只允许 JobRunnerDO 调用；请求路径用 enqueueReadModelRebuild，绝不能直接调这里。
 * rebuildReadModel 返回 null 表示没有 COMPUTE 绑定；任务表要记失败，不能静默 done。
 * 增量 feed 失败额外入队一次带 retry=1 的重试（非增量 payload 由 helper 内部忽略）。
 */
export async function runReadModelJob(env: Bindings, payload: string): Promise<void> {
  try {
    const pending = rebuildReadModel(env, payload);
    if (!pending) throw new Error("COMPUTE binding missing");
    const res = await pending;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`read-model rebuild failed: ${res.status} ${text.slice(0, 200)}`);
    }
  } catch (err) {
    // 仅入队一次增量重试；非增量 payload 由 helper 内部忽略。
    await enqueueFeedIncrementalRetry(env, payload);
    throw err;
  }
}
