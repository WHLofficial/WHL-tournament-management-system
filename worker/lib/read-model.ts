import type { Context } from "hono";
import type { AppEnv, Bindings } from "../env";
import { enqueueBackgroundJob } from "./background-jobs";

/**
 * 公开读模型的五种行：赛事级三种 + 单场战报 + 全局快讯流。主键另一半由 model_key 区分。
 * feed 是全局行（model_key='0'），不随赛事生命周期增删；见 deleteTournamentReadModels。
 */
export type ReadModelKind = "standings" | "toplists" | "stats" | "report" | "feed";

export function readModelKey(id: number): string {
  return String(id);
}

/** 读一行读模型；未命中返回 null（调用方决定回源或 503）。 */
export async function readReadModel(
  db: D1Database,
  kind: ReadModelKind,
  id: number
): Promise<string | null> {
  const r = await db
    .prepare("SELECT body FROM public_read_model WHERE kind = ? AND model_key = ?")
    .bind(kind, readModelKey(id))
    .first<{ body: string }>();
  return r?.body ?? null;
}

/** 整行 upsert：同一 kind+id 只保留最新一份物化响应体。 */
export async function writeReadModel(
  db: D1Database,
  kind: ReadModelKind,
  id: number,
  body: string
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO public_read_model (kind, model_key, body, updated_at)
       VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(kind, model_key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`
    )
    .bind(kind, readModelKey(id), body)
    .run();
}

/**
 * 赛事数据变更后清掉该赛事的所有派生读模型（含各场战报）。
 *
 * 前置条件：必须在删 stage/match 行之前调用——战报行靠 match 子查询定位，
 * 级联删除后再调用就找不到它们了（只清得掉赛事级三行，战报行变孤儿）。
 *
 * 全局 feed 行（kind='feed', model_key='0'）刻意不在这里清：它跨赛事聚合，
 * 赛事级内容由 feed_item 分段在增量重建中替换，全量重建/修复由 feed 任务负责，
 * 清掉只会让首页多一次 503。
 */
export async function deleteTournamentReadModels(
  db: D1Database,
  tournamentId: number
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM public_read_model
       WHERE (kind IN ('standings','toplists','stats') AND model_key = ?)
          OR (kind = 'report' AND model_key IN (
            SELECT CAST(m.id AS TEXT) FROM match m JOIN stage s ON s.id = m.stage_id WHERE s.tournament_id = ?
          ))`
    )
    .bind(readModelKey(tournamentId), tournamentId)
    .run();
}

/**
 * 调用 ComputeDO 重建读模型。
 *
 * 只允许 JobRunnerDO / runReadModelJob 调用；请求路径必须用 enqueueReadModelRebuild，
 * 否则 Workers Free 的 10ms CPU 会被 DO RPC（实测 9-11ms）吃掉。
 */
export function rebuildReadModel(env: Bindings, query: string): Promise<Response> | null {
  if (!env.COMPUTE) return null;
  const params = new URLSearchParams(query);
  const isFeed = params.get("rebuild") === "feed";
  const tid = params.get("tid");
  // feed 的 tid 增量会重算 weekly 并改写 feed/0；若按 standings:${tid} 拆到多个 DO，只会
  // 扩大并发写 feed/0 的面。所有 feed 模式固定进 standings:global；真正让 feed 重建单飞的
  // 是单一 background-job runner 逐条消费 read-model 任务（DO 本身只串行同一实例的 storage 等待，
  // 不保证跨请求互斥）。
  const id = env.COMPUTE.idFromName(isFeed || !tid ? "standings:global" : `standings:${tid}`);
  return env.COMPUTE.get(id).fetch(`https://compute.internal/rebuild?${query}`);
}

export function rebuildStandingsReadModel(
  env: Bindings,
  tournamentId: number
): Promise<Response> | null {
  return rebuildReadModel(env, `rebuild=standings&tid=${tournamentId}`);
}

/** 命中读模型：原样返回物化 body，并标记来源为 D1。 */
export function readModelResponse(c: Context<AppEnv>, body: string): Response {
  return c.body(body, 200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-read-model": "d1",
  });
}

/**
 * 请求路径唯一允许的读模型触发方式：只写一行 pending job，不调用 DO。
 *
 * 没有 COMPUTE 的测试/本地环境直接跳过，保持现有 live 回退。
 * 不在这里 ensureJobRunner：请求路径不碰 DO，启动由 5 分钟 cron 负责。
 */
export async function enqueueReadModelRebuild(env: Bindings, query: string): Promise<void> {
  if (!env.COMPUTE) return;
  await enqueueBackgroundJob(env.DB, "read-model", query);
}

/**
 * 写路径的 best-effort 入队：写入已经成功，读模型是派生数据，
 * 入队失败只记日志，不能把成功的写入变成 500。
 */
export async function enqueueReadModelRebuildSafe(env: Bindings, query: string): Promise<void> {
  try {
    await enqueueReadModelRebuild(env, query);
  } catch (e) {
    console.error("read-model enqueue failed:", e instanceof Error ? e.message : e);
  }
}

/** 读模型未命中的统一 503 响应；不负责入队，由调用方选择触发策略。 */
export function readModelMissResponse(c: Context<AppEnv>): Response {
  return c.body(
    JSON.stringify({ error: "read_model_missing", message: "数据准备中，请稍后重试" }),
    503,
    {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "10",
    }
  );
}

/** 未命中：先入队重建，再回 503 让客户端重试。 */
export async function readModelMiss(c: Context<AppEnv>, query: string): Promise<Response> {
  // 入队失败也不能把本应返回的 503 变成请求异常；读模型是派生数据。
  try {
    await enqueueReadModelRebuild(c.env, query);
  } catch (e) {
    console.error("read-model enqueue failed:", e instanceof Error ? e.message : e);
  }
  return readModelMissResponse(c);
}
