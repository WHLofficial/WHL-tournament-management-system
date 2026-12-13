/**
 * cron-task 协议：整点 cron 拆出来的子任务载荷。
 *
 * payload 必须固定键序、无空格：同 (kind,payload) 的 pending 去重靠 background_job 的部分
 * 唯一索引，同一任务若产生两种写法就会排两次。parseCronTask 是消费侧唯一入口，
 * 坏载荷直接抛错，让该行 failed 而不是半途而废。
 */
export type CronTask =
  | { task: "freeze" }
  | { task: "season" }
  | { task: "roster" }
  | { task: "history"; afterId: number; chunk: number }
  | { task: "heal"; afterStageId: number }
  | { task: "account" }
  | { task: "recover"; afterId: number };

export function buildCronTaskPayload(task: CronTask): string {
  switch (task.task) {
    case "freeze":
      return '{"task":"freeze"}';
    case "season":
      return '{"task":"season"}';
    case "roster":
      return '{"task":"roster"}';
    case "history":
      return `{"task":"history","afterId":${task.afterId},"chunk":${task.chunk}}`;
    case "heal":
      return `{"task":"heal","afterStageId":${task.afterStageId}}`;
    case "account":
      return '{"task":"account"}';
    case "recover":
      return `{"task":"recover","afterId":${task.afterId}}`;
  }
}

const HISTORY_CHUNKS = 5;

function invalid(payload: string): Error {
  return new Error(`invalid cron task: ${payload}`);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isChunk(value: unknown): value is number {
  return isNonNegativeInt(value) && value < HISTORY_CHUNKS;
}

export function parseCronTask(payload: string): CronTask {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw invalid(payload);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw invalid(payload);
  }

  const raw = parsed as Record<string, unknown>;
  const task = raw.task;
  switch (task) {
    case "freeze":
    case "season":
    case "roster":
    case "account":
      return { task };
    case "history": {
      const afterId = raw.afterId;
      const chunk = raw.chunk;
      if (!isNonNegativeInt(afterId) || !isChunk(chunk)) throw invalid(payload);
      return { task: "history", afterId, chunk };
    }
    case "heal": {
      const afterStageId = raw.afterStageId;
      if (!isNonNegativeInt(afterStageId)) throw invalid(payload);
      return { task: "heal", afterStageId };
    }
    case "recover": {
      const afterId = raw.afterId;
      if (!isNonNegativeInt(afterId)) throw invalid(payload);
      return { task: "recover", afterId };
    }
    default:
      throw invalid(payload);
  }
}
