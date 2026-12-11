import type { Bindings } from "../env";

/** 目前有读模型重建、整点 cron、赛程生成、伤停重算与终场后续链五种任务；新增任务时在这里加 kind，并在 JobRunnerDO 里注册 handler。 */
export type BackgroundJobKind = "read-model" | "cron-hourly" | "schedule" | "injury-recalc" | "finish";

/** 消费时读取的最小行投影（其余列只在 SQL 侧参与判定）。 */
export type BackgroundJobRow = {
  id: number;
  kind: string;
  payload: string;
  attempts: number;
};

export type BackgroundJobCounts = {
  claimed: number;
  done: number;
  failed: number;
};

export type BackgroundJobHandler = (payload: string) => Promise<void>;

/**
 * 入队：请求路径只做这一次 INSERT。
 *
 * 同 (kind, payload) 已有 pending 行时忽略（0043 的部分唯一索引只覆盖 pending），
 * 所以同一赛事在一个 alarm 周期内被改多次也只会重建一次；running 期间的新触发另排一行，
 * 保证重建能看到最新状态。DO 既不在这里调用，也不走 waitUntil——Free 的请求 CPU 预算很小。
 */
export async function enqueueBackgroundJob(
  db: D1Database,
  kind: BackgroundJobKind,
  payload: string
): Promise<void> {
  await db
    .prepare("INSERT OR IGNORE INTO background_job (kind, payload) VALUES (?, ?)")
    .bind(kind, payload)
    .run();
}

/** 抢位：只有 pending 行能被领走，changes=0 表示已被别人领走或已完成。 */
export async function claimBackgroundJob(db: D1Database, id: number): Promise<boolean> {
  const r = await db
    .prepare(
      `UPDATE background_job
       SET status = 'running', attempts = attempts + 1, started_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND status = 'pending'`
    )
    .bind(id)
    .run();
  return (r.meta.changes ?? 0) > 0;
}

/** 收尾：done 清空错误（重跑成功后不留旧错误），failed 记录本次错误文案。 */
export async function finishBackgroundJob(
  db: D1Database,
  id: number,
  status: "done" | "failed",
  error?: string | null
): Promise<void> {
  if (status === "done") {
    await db
      .prepare(
        `UPDATE background_job
         SET status = 'done', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error = NULL
         WHERE id = ?`
      )
      .bind(id)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE background_job
       SET status = 'failed', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error = ?
       WHERE id = ?`
    )
    .bind(error ?? null, id)
    .run();
}

/**
 * 消费一轮：按 id 顺序抢位并执行，单条失败只置该行 failed，不影响同轮其他任务。
 * 未知 kind 也算 claimed——它确实被领走了，只是没有 handler 可执行。
 *
 * onlyKinds / excludeKinds 用于把一轮 alarm 拆成互斥的两个阶段（见 runJobRunnerRound）：
 * 两者都只过滤「选哪几行」，不改变抢位与收尾语义。
 */
export async function processBackgroundJobs(
  db: D1Database,
  handlers: Record<string, BackgroundJobHandler>,
  opts?: { limit?: number; onlyKinds?: string[]; excludeKinds?: string[] }
): Promise<BackgroundJobCounts> {
  const limit = Math.min(Math.max(opts?.limit ?? 10, 1), 50);

  // onlyKinds 是白名单：[] 表示「一条都不该跑」，必须早退，不能当「不过滤」——
  // SQLite 的 kind IN () 匹配不到任何行，而 NOT IN () 匹配所有行，两者语义相反；
  // 把 [] 当无筛选会让限制任务 fail open，反向消费掉本不该动的那批 pending。
  if (opts?.onlyKinds && opts.onlyKinds.length === 0) {
    return { claimed: 0, done: 0, failed: 0 };
  }
  const onlyKinds = opts?.onlyKinds ?? null;
  // excludeKinds 是黑名单：[] 表示没有要排除的 kind，等价于不过滤。
  const excludeKinds = opts?.excludeKinds?.length ? opts.excludeKinds : null;
  const filters: string[] = [];
  const bindings: string[] = [];
  if (onlyKinds) {
    filters.push(`kind IN (${onlyKinds.map(() => "?").join(", ")})`);
    bindings.push(...onlyKinds);
  }
  if (excludeKinds) {
    filters.push(`kind NOT IN (${excludeKinds.map(() => "?").join(", ")})`);
    bindings.push(...excludeKinds);
  }
  const where = filters.length ? ` AND ${filters.join(" AND ")}` : "";

  const { results } = await db
    .prepare(
      `SELECT id, kind, payload, attempts FROM background_job WHERE status = 'pending'${where} ORDER BY id LIMIT ?`
    )
    .bind(...bindings, limit)
    .all<BackgroundJobRow>();

  const counts: BackgroundJobCounts = { claimed: 0, done: 0, failed: 0 };
  for (const job of results ?? []) {
    if (!(await claimBackgroundJob(db, job.id))) continue;
    counts.claimed++;

    // 必须查自有属性：handlers[job.kind] 会取到 Object.prototype 上的 constructor/toString，
    // 它们 truthy 且调用不抛，任务会被误标 done 而 handler 根本没跑。
    const handler = Object.hasOwn(handlers, job.kind) ? handlers[job.kind] : undefined;
    if (!handler) {
      await finishBackgroundJob(db, job.id, "failed", `unknown job kind: ${job.kind}`);
      counts.failed++;
      console.error(`[background-job] 任务 ${job.id} 类型未知：${job.kind}`);
      continue;
    }

    try {
      await handler(job.payload);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await finishBackgroundJob(db, job.id, "failed", message);
      counts.failed++;
      console.error(`[background-job] 任务 ${job.id}（${job.kind}）失败：${message}`);
      continue;
    }
    await finishBackgroundJob(db, job.id, "done");
    counts.done++;
  }
  return counts;
}

/**
 * JobRunnerDO 一轮 alarm 的调度：先跑非 schedule，且 cron-hourly 待办时整轮不碰 schedule。
 *
 * DO 每次 alarm 的 CPU 预算只有 30s。cron-hourly 自带的 sweep 预算 20s，
 * schedule 的非对称搜索可到 19.2s（16 队）/26.3s（20 队），最坏情况下两者叠加会超过
 * 30s 被平台杀掉；
 * alarm 被杀时 finally 里的续挂也跑不到，执行器就此停摆。因此：
 * 1. 本轮开始前只要还有 pending 的 cron-hourly，就整轮不碰 schedule（留到下一轮，10s 后再来）；
 * 2. 每轮最多跑一条 schedule，给读模型与超时清理留余量。
 */
export async function runJobRunnerRound(
  db: D1Database,
  handlers: Record<string, BackgroundJobHandler>,
  opts?: { limit?: number }
): Promise<BackgroundJobCounts> {
  const cronPending = await db
    .prepare("SELECT id FROM background_job WHERE kind = 'cron-hourly' AND status = 'pending' LIMIT 1")
    .first<{ id: number }>();

  const main = await processBackgroundJobs(db, handlers, {
    limit: opts?.limit ?? 10,
    excludeKinds: ["schedule"],
  });
  if (cronPending) return main;

  const schedule = await processBackgroundJobs(db, handlers, { limit: 1, onlyKinds: ["schedule"] });
  return {
    claimed: main.claimed + schedule.claimed,
    done: main.done + schedule.done,
    failed: main.failed + schedule.failed,
  };
}

/**
 * 超时判死：alarm 中途崩掉的行会一直停在 running，这里按 started_at 兜底置 failed。
 * 只动 running 行——pending 是排队中的正常状态，不能误杀。
 */
export async function reapStaleBackgroundJobs(
  db: D1Database,
  staleBeforeIso: string
): Promise<number> {
  const r = await db
    .prepare(
      `UPDATE background_job
       SET status = 'failed', last_error = 'stale', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE status = 'running' AND started_at < ?`
    )
    .bind(staleBeforeIso)
    .run();
  return r.meta.changes ?? 0;
}

/**
 * 让 JobRunnerDO 的 alarm 自举：5 分钟一次的 cron 调这里，
 * DO 不存在或 alarm 丢了都能重新挂上（已在跑则 do nothing）。
 */
export async function ensureJobRunner(env: Bindings): Promise<void> {
  if (!env.JOB_RUNNER) return;
  const id = env.JOB_RUNNER.idFromName("read-model-runner");
  const res = await env.JOB_RUNNER.get(id).fetch("https://job-runner.internal/ensure");
  // 非 2xx 说明 alarm 没挂上：这里必须抛，让 cron 日志留下痕迹；静默成功会掩盖执行器停摆。
  if (!res.ok) throw new Error(`job-runner ensure failed: ${res.status}`);
}
