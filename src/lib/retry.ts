import { ApiError } from "../api";

// 读模型 miss 时服务端返回 503 + Retry-After: 10，JobRunnerDO 每 10s 消费一次。
// 延迟按 alarm 周期固定：立即、1s、5s、10s 后（累计约 16s），覆盖至少一个重建周期。
// 只重试 503——0/401/403/404/500 重试也不会变好，重试只会让用户多等。最后一次不吞。
export const READ_MODEL_RETRY_DELAYS = [1000, 5000, 10000] as const;

export async function withReadModelRetry<T>(
  fn: () => Promise<T>,
  delays: readonly number[] = READ_MODEL_RETRY_DELAYS,
): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!(e instanceof ApiError) || e.status !== 503 || attempt === delays.length) throw e;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
  throw last;
}
