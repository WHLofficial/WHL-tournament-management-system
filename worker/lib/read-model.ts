import type { Context } from "hono";
import type { Bindings } from "../env";

/** 公开读模型的四类行：赛事级三种 + 单场战报。主键另一半由 model_key 区分。 */
export type ReadModelKind = "standings" | "toplists" | "stats" | "report";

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

/** 赛事数据变更后清掉该赛事的所有派生读模型（含各场战报）。 */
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
 * 触发读模型的后台重建。
 *
 * 返回 null 表示当前环境没有 COMPUTE 绑定（本地单测/无 DO 部署），调用方直接跳过。
 * 调用方负责把 Promise 交给 waitUntil，并吞掉失败：读模型是派生数据，重建失败不能影响写路径。
 */
export function rebuildReadModel(env: Bindings, query: string): Promise<Response> | null {
  if (!env.COMPUTE) return null;
  const tid = new URLSearchParams(query).get("tid");
  // 沿用已上线的 DO ID：赛事级读模型落在 standings:${tid}，全局读模型落 standings:global。
  const id = env.COMPUTE.idFromName(tid ? `standings:${tid}` : "standings:global");
  return env.COMPUTE.get(id).fetch(`https://compute.internal/rebuild?${query}`);
}

export function rebuildStandingsReadModel(
  env: Bindings,
  tournamentId: number
): Promise<Response> | null {
  return rebuildReadModel(env, `rebuild=standings&tid=${tournamentId}`);
}

/** 把重建 Promise 挂到请求生命周期；单测/本地没有 executionCtx 时静默跳过。 */
export function backgroundRebuild(
  c: Context<{ Bindings: Bindings }>,
  p: Promise<Response> | null
): void {
  if (!p) return;
  try {
    c.executionCtx.waitUntil(p.catch(() => {}));
  } catch {
    // 单测无 executionCtx
  }
}

/** 命中读模型：原样返回物化 body，并标记来源为 D1。 */
export function readModelResponse(c: Context<{ Bindings: Bindings }>, body: string): Response {
  return c.body(body, 200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-read-model": "d1",
  });
}

/** 未命中：后台触发重建，先回 503 让客户端重试。 */
export function readModelMiss(c: Context<{ Bindings: Bindings }>, query: string): Response {
  backgroundRebuild(c, rebuildReadModel(c.env, query));
  return c.body(
    JSON.stringify({ error: "read_model_missing", message: "数据准备中，请稍后重试" }),
    503,
    {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "1",
    }
  );
}
