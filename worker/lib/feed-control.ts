// feed 入队控制（Task 3）：feed_meta 是唯一控制状态，不另建状态表。
// 全量首建/周报按尝试次数退避，top 修复 60s 节流；所有安全入队 helper 捕获异常只记日志，
// 不把已成功的写入变成 500。
import type { Bindings } from "../env";
import { buildEnqueueBackgroundJobStmt, enqueueBackgroundJob } from "./background-jobs";
import { shanghaiMonday } from "./feedNews";
import {
  getFeedMeta,
  hasUsableFeedReadModel,
  setFeedMeta,
  type FeedMetaKey,
} from "./feed-store";
import { enqueueReadModelRebuild } from "./read-model";

export const FEED_FULL_PAYLOAD = "rebuild=feed";
export const FEED_FULL_FORCE_PAYLOAD = "rebuild=feed&force=1";

const FEED_WEEKLY_PAYLOAD = "rebuild=feed&weekly=1";
const FEED_TOP_PAYLOAD = "rebuild=feed&top=1";
const INCREMENTAL_PAYLOAD_RE = /^rebuild=feed&tid=\d+$/;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BACKOFF_SHORT_MS = 30 * MINUTE_MS;
const BACKOFF_LONG_MS = 6 * HOUR_MS;
const BACKOFF_LONG_AFTER_ATTEMPTS = 3;
const TOP_REFRESH_WINDOW_MS = 60_000;

export type EnqueueResult = "enqueued" | "skipped";

function parseAttempts(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

function parseTimeMs(raw: string | undefined): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

function backoffMs(attempts: number): number {
  return attempts < BACKOFF_LONG_AFTER_ATTEMPTS ? BACKOFF_SHORT_MS : BACKOFF_LONG_MS;
}

function logEnqueueError(e: unknown): void {
  console.error("feed enqueue failed:", e instanceof Error ? e.message : e);
}

/** 同一 (kind, payload) 已有 pending/running 行时视为活跃，不重复入队。 */
async function hasActiveReadModelJob(db: D1Database, payloads: string[]): Promise<boolean> {
  const placeholders = payloads.map(() => "?").join(", ");
  const row = await db
    .prepare(
      `SELECT id FROM background_job
       WHERE kind = 'read-model' AND status IN ('pending', 'running')
         AND payload IN (${placeholders})
       LIMIT 1`,
    )
    .bind(...payloads)
    .first<{ id: number }>();
  return row != null;
}

/** 入队与 feed_meta 归因写在同一 batch：attempt/last_attempt 记录在入队时，不等消费结果。 */
async function enqueueWithMeta(
  db: D1Database,
  payload: string,
  metaEntries: Array<[FeedMetaKey, string]>,
): Promise<void> {
  const statements = [buildEnqueueBackgroundJobStmt(db, "read-model", payload)];
  for (const [key, value] of metaEntries) {
    statements.push(
      db
        .prepare(
          `INSERT INTO feed_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(key, value),
    );
  }
  await db.batch(statements);
}

/** 单赛事段增量重建：无 COMPUTE 或入队失败只返回 skipped，不抛。 */
export async function enqueueFeedRebuild(env: Bindings, tid: number): Promise<EnqueueResult> {
  if (!env.COMPUTE) return "skipped";
  try {
    await enqueueReadModelRebuild(env, `rebuild=feed&tid=${tid}`);
    return "enqueued";
  } catch (e) {
    logEnqueueError(e);
    return "skipped";
  }
}

/** 全量首建：已 seeded 且 feed/0 可用则不再跑；force 跳过该守卫并重置退避。 */
export async function enqueueFeedFullSeed(
  env: Bindings,
  opts?: { force?: boolean },
): Promise<EnqueueResult> {
  if (!env.COMPUTE) return "skipped";
  try {
    const force = opts?.force === true;
    const meta = await getFeedMeta(env.DB);
    const seeded = meta.seeded === "1";
    if (!force && seeded && (await hasUsableFeedReadModel(env.DB))) return "skipped";
    // 活跃去重在 force 重置之前：已有全量任务时既不重复入队，也不改写 attempts。
    if (await hasActiveReadModelJob(env.DB, [FEED_FULL_PAYLOAD, FEED_FULL_FORCE_PAYLOAD])) {
      return "skipped";
    }
    let attempts: number;
    let lastAttemptMs: number;
    if (force) {
      await setFeedMeta(env.DB, "seed_attempts", "0");
      await setFeedMeta(env.DB, "seed_last_attempt_at", "");
      attempts = 0;
      lastAttemptMs = 0;
    } else {
      attempts = parseAttempts(meta.seed_attempts);
      lastAttemptMs = parseTimeMs(meta.seed_last_attempt_at);
    }
    const now = Date.now();
    if (now - lastAttemptMs < backoffMs(attempts)) return "skipped";
    await enqueueWithMeta(env.DB, force ? FEED_FULL_FORCE_PAYLOAD : FEED_FULL_PAYLOAD, [
      ["seed_attempts", String(attempts + 1)],
      ["seed_last_attempt_at", new Date(now).toISOString()],
    ]);
    return "enqueued";
  } catch (e) {
    logEnqueueError(e);
    return "skipped";
  }
}

/** 周报：仅在已 seeded 后运行；退避窗口与全量首建一致（前 3 次 30 分钟，之后 6 小时）。 */
export async function enqueueFeedWeeklyRefresh(
  env: Bindings,
  opts?: { force?: boolean },
): Promise<EnqueueResult> {
  if (!env.COMPUTE) return "skipped";
  try {
    const force = opts?.force === true;
    const meta = await getFeedMeta(env.DB);
    if (meta.seeded !== "1") return "skipped";
    if (await hasActiveReadModelJob(env.DB, [FEED_WEEKLY_PAYLOAD])) return "skipped";
    let attempts: number;
    let lastAttemptMs: number;
    if (force) {
      await setFeedMeta(env.DB, "weekly_attempts", "0");
      await setFeedMeta(env.DB, "weekly_last_attempt_at", "");
      attempts = 0;
      lastAttemptMs = 0;
    } else {
      attempts = parseAttempts(meta.weekly_attempts);
      lastAttemptMs = parseTimeMs(meta.weekly_last_attempt_at);
    }
    const now = Date.now();
    if (now - lastAttemptMs < backoffMs(attempts)) return "skipped";
    await enqueueWithMeta(env.DB, FEED_WEEKLY_PAYLOAD, [
      ["weekly_attempts", String(attempts + 1)],
      ["weekly_last_attempt_at", new Date(now).toISOString()],
    ]);
    return "enqueued";
  } catch (e) {
    logEnqueueError(e);
    return "skipped";
  }
}

/** top 修复：feed/0 不可用时重建前 50 条；60 秒内不重复（force 跳过）。 */
export async function enqueueFeedTopRefresh(
  env: Bindings,
  opts?: { force?: boolean },
): Promise<EnqueueResult> {
  if (!env.COMPUTE) return "skipped";
  try {
    const force = opts?.force === true;
    const meta = await getFeedMeta(env.DB);
    if (meta.seeded !== "1") return "skipped";
    if (await hasActiveReadModelJob(env.DB, [FEED_TOP_PAYLOAD])) return "skipped";
    const now = Date.now();
    if (!force && now - parseTimeMs(meta.top_last_attempt_at) < TOP_REFRESH_WINDOW_MS) {
      return "skipped";
    }
    await enqueueWithMeta(env.DB, FEED_TOP_PAYLOAD, [
      ["top_last_attempt_at", new Date(now).toISOString()],
    ]);
    return "enqueued";
  } catch (e) {
    logEnqueueError(e);
    return "skipped";
  }
}

/** 5 分钟 cron 的 feed 维护：只写 job 行，不直接调 DO。 */
export async function runFeedCronMaintenance(env: Bindings): Promise<void> {
  const meta = await getFeedMeta(env.DB);
  if (meta.seeded !== "1") {
    await enqueueFeedFullSeed(env);
    return;
  }
  if (!(await hasUsableFeedReadModel(env.DB))) {
    await enqueueFeedTopRefresh(env);
    return;
  }
  if (meta.weekly_week !== shanghaiMonday(new Date())) {
    await enqueueFeedWeeklyRefresh(env);
  }
}

/** 单赛事段增量重建失败后的带标记重试：只认 `rebuild=feed&tid=N`，同 payload 重试任务不重复。 */
export async function enqueueFeedIncrementalRetry(env: Bindings, payload: string): Promise<void> {
  if (!INCREMENTAL_PAYLOAD_RE.test(payload)) return;
  try {
    const retryPayload = `${payload}&retry=1`;
    if (await hasActiveReadModelJob(env.DB, [retryPayload])) return;
    await enqueueBackgroundJob(env.DB, "read-model", retryPayload);
  } catch (e) {
    logEnqueueError(e);
  }
}

/** 该队参与且非 draft、存在 finished 比赛或任意 match_event 的赛事（升学/红牌/战报要重算）。 */
export async function feedScopeTournamentIdsForTeam(
  env: Bindings,
  teamId: number,
): Promise<number[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT t.id AS tid
     FROM tournament t
     JOIN entry e ON e.tournament_id = t.id
     WHERE e.team_id = ?
       AND t.status != 'draft'
       AND (
         EXISTS (
           SELECT 1
           FROM stage s
           JOIN match m ON m.stage_id = s.id
           WHERE s.tournament_id = t.id AND m.status = 'finished'
         )
         OR EXISTS (
           SELECT 1
           FROM stage s
           JOIN match m ON m.stage_id = s.id
           JOIN match_event me ON me.match_id = m.id
           WHERE s.tournament_id = t.id
         )
       )
     ORDER BY t.id`,
  )
    .bind(teamId)
    .all<{ tid: number }>();
  return (results ?? []).map((r) => r.tid);
}

/** 球队维度增量重建：逐赛事入队，返回成功入队的 tid 列表。 */
export async function enqueueFeedRebuildForTeam(
  env: Bindings,
  teamId: number,
): Promise<number[]> {
  try {
    const tids = await feedScopeTournamentIdsForTeam(env, teamId);
    const enqueued: number[] = [];
    for (const tid of tids) {
      if ((await enqueueFeedRebuild(env, tid)) === "enqueued") enqueued.push(tid);
    }
    return enqueued;
  } catch (e) {
    logEnqueueError(e);
    return [];
  }
}
