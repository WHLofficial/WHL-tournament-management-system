// 伤停重算 scan/chunk（injury shard design §4–§7）。
//
// scan 只解析实体、把伤病 id 列表落库，并把“第一个 chunk”与 scope 写在同一个 batch；
// chunk 一次最多重算 chunk_size（默认 2）条，然后排下一个 chunk。这样请求路径和单次
// 后台 alarm 的查询数都可控，长列表（联赛级 40 队 × 多赛季、整期赛事）不会撑爆 Free 预算。
import type { D1PreparedStatement } from "@cloudflare/workers-types";
import type { Bindings } from "../env";
import type { InjuryTrigger } from "../../shared/types";
import { budgetedD1, DbQueryBudgetExceeded } from "./db-budget";
import { enqueueBackgroundJob } from "./background-jobs";
import { recalcInjuryLifecycle } from "./injuryLifecycle";
import { enqueueFeedRebuild } from "./feed-control";
import {
  dedupeKeys,
  entityKeysForMatchIds,
  entityKeysForStage,
  injuryIdsForEntities,
} from "./injuryTriggers";

export type InjuryRecalcScope = "sweep" | "stage" | "tournament" | "players" | "matches";

/** scan 任务的完整描述；chunk 只需要 scopeId（其余状态都落在 injury_recalc_scope）。 */
export interface InjuryRecalcDescriptor {
  scope: InjuryRecalcScope;
  /** 仅 sweep 必填（cron 小时桶等外部身份）；其余 scope 由实体解析出 key。 */
  scopeKey?: string;
  generation: number;
  trigger: string;
  actorUserId: number | null;
  /** 显式 id（例如 finish 任务已经算好的名单）：与解析结果取并集，不替换。 */
  injuryIds?: number[];
  stageId?: number;
  tournamentId?: number;
  playerIds?: number[];
  matchIds?: number[];
  /** 完成/失败时的读模型重建查询；scope 本身只负责把它带过 scan。 */
  readModelQueries: string[];
}

interface ScopeRow {
  id: number;
  scope: string;
  scopeKey: string;
  generation: number;
  idsJson: string;
  cursor: number;
  chunkSize: number;
  status: string;
  attempts: number;
  failedCount: number;
  skippedCount: number;
  lastSkippedCode: string | null;
  readModelQueriesJson: string;
  readModelEnqueued: number;
  trigger: string;
  actorUserId: number | null;
  lastError: string | null;
}

interface FinishDeferredRow {
  stageId: number;
  tournamentId: number;
  generation: number;
  injuryIdsJson: string | null;
}

const SCOPES: readonly InjuryRecalcScope[] = ["sweep", "stage", "tournament", "players", "matches"];

/**
 * chunk 消费的是 scan 落库的 trigger 字符串。用 Record 把「认识的 trigger」钉成穷尽表：
 * 以后 shared/types 的 InjuryTrigger 增删值会在这里编译报错，而不是默默把新值当旧值跑。
 * T6 会把 finish / archive 并进 InjuryTrigger，本表的额外键不影响兼容。
 */
const REPLAY_TRIGGERS: Record<InjuryTrigger | "finish" | "archive", true> = {
  manual: true,
  create: true,
  update: true,
  schedule_generate: true,
  schedule_add: true,
  schedule_bulk: true,
  schedule_delete: true,
  schedule_clear: true,
  stage_delete: true,
  bracket_change: true,
  group_move: true,
  complete_double: true,
  kickoff_commit: true,
  kickoff_clear: true,
  kickoff_patch: true,
  kickoff_restore: true,
  season_commit: true,
  restore: true,
  tournament_archive: true,
  backfill_matches: true,
  backfill: true,
  player_transfer: true,
  cron: true,
  finish: true,
  archive: true,
};

function narrowInjuryTrigger(value: string): InjuryTrigger {
  if (!Object.prototype.hasOwnProperty.call(REPLAY_TRIGGERS, value)) {
    throw new Error(`unknown_injury_trigger: ${value}`);
  }
  return value as InjuryTrigger;
}

/** 一个 chunk 的重算条数与查询预算（design §8.1：单请求最多 28 条）。 */
const CHUNK_SIZE = 2;
const CHUNK_QUERY_BUDGET = 28;
const MAX_SCOPE_ATTEMPTS = 3;
const STALE_SCOPE_MS = 120_000;
const MAX_LIST_LENGTH = 2000;
const MAX_READ_MODEL_QUERIES = 10;
/** 每次收尾最多带 3 条读模型查询（design §5.3），空 scope 与 chunk 共用。 */
const MAX_ENQUEUED_READ_MODEL = 3;
/** recover 的三段扫描各 1 条读，写操作合并成一个 batch：预算按 3 读 + 1 写钉死。 */
const RECOVER_SCOPE_QUERY_BUDGET = 4;
/** finish 重建：1 条读 + 1 条批量插入/计数更新。 */
const RECOVER_FINISH_QUERY_BUDGET = 2;

const SCOPE_COLUMNS = `id, scope, scope_key AS scopeKey, generation, ids_json AS idsJson,
  cursor, chunk_size AS chunkSize, status, attempts, failed_count AS failedCount,
  skipped_count AS skippedCount, last_skipped_code AS lastSkippedCode,
  read_model_queries_json AS readModelQueriesJson,
  read_model_enqueued AS readModelEnqueued, "trigger" AS trigger,
  actor_user_id AS actorUserId, last_error AS lastError`;

/** payload 校验失败；任务会直接 failed，不落半截 scope。 */
export class InjuryRecalcPayloadError extends Error {
  constructor(detail: string) {
    super(`invalid_injury_recalc_payload: ${detail}`);
    this.name = "InjuryRecalcPayloadError";
  }
}

function payloadError(detail: string): InjuryRecalcPayloadError {
  return new InjuryRecalcPayloadError(detail);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function intList(value: unknown, field: string): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_LIST_LENGTH) throw payloadError(`${field} 必须是整数数组`);
  const out = new Set<number>();
  for (const item of value) {
    if (!isPositiveInt(item)) throw payloadError(`${field} 含非法 id`);
    out.add(item);
  }
  return [...out];
}

function stringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_READ_MODEL_QUERIES) {
    throw payloadError("readModelQueries 必须是字符串数组");
  }
  return value.map((item) => {
    if (typeof item !== "string" || item.trim() === "" || item.length > 500) {
      throw payloadError("readModelQueries 含非法查询");
    }
    return item.trim();
  });
}

/** 校验并归一化 scan 描述；enqueue 与 run 走同一套规则，坏 payload 直接让任务 failed。 */
function normalizeDescriptor(input: InjuryRecalcDescriptor): InjuryRecalcDescriptor {
  if (!isRecord(input)) throw payloadError("descriptor");
  const scope = input.scope;
  if (typeof scope !== "string" || !(SCOPES as readonly string[]).includes(scope)) {
    throw payloadError("scope");
  }
  const typedScope = scope as InjuryRecalcScope;
  // sweep 的 scope_key 是外部身份（小时桶），必须显式给；其他 scope 由解析结果生成，
  // design §4.2 的 payload 示例本来就不带 scopeKey。
  if (typedScope === "sweep") {
    if (typeof input.scopeKey !== "string" || input.scopeKey.trim() === "" || input.scopeKey.length > 200) {
      throw payloadError("scopeKey");
    }
  } else if (input.scopeKey !== undefined) {
    if (typeof input.scopeKey !== "string" || input.scopeKey.length > 200) throw payloadError("scopeKey");
  }
  if (!Number.isInteger(input.generation) || input.generation < 0) throw payloadError("generation");
  if (typeof input.trigger !== "string" || input.trigger.trim() === "" || input.trigger.length > 64) {
    throw payloadError("trigger");
  }
  if (input.actorUserId !== null && !isPositiveInt(input.actorUserId)) throw payloadError("actorUserId");
  if (input.stageId !== undefined && !isPositiveInt(input.stageId)) throw payloadError("stageId");
  if (input.tournamentId !== undefined && !isPositiveInt(input.tournamentId)) throw payloadError("tournamentId");

  const descriptor: InjuryRecalcDescriptor = {
    scope: typedScope,
    generation: input.generation,
    trigger: input.trigger,
    actorUserId: input.actorUserId,
    readModelQueries: stringList(input.readModelQueries) ?? [],
  };
  if (input.scopeKey !== undefined) descriptor.scopeKey = input.scopeKey;
  const injuryIds = intList(input.injuryIds, "injuryIds");
  if (injuryIds) descriptor.injuryIds = sortIds(injuryIds);
  if (input.stageId !== undefined) descriptor.stageId = input.stageId;
  if (input.tournamentId !== undefined) descriptor.tournamentId = input.tournamentId;
  const playerIds = intList(input.playerIds, "playerIds");
  if (playerIds) descriptor.playerIds = sortIds(playerIds);
  const matchIds = intList(input.matchIds, "matchIds");
  if (matchIds) descriptor.matchIds = sortIds(matchIds);

  if (typedScope === "stage" && descriptor.stageId === undefined) throw payloadError("stage 缺少 stageId");
  if (typedScope === "tournament") {
    if (descriptor.tournamentId === undefined) throw payloadError("tournament 缺少 tournamentId");
    // 归档/删除赛事没有 stage 维度：这两种 trigger 用 tournamentId 作身份，不要求 stageId。
    const tournamentWide =
      descriptor.trigger === "archive" || descriptor.trigger === "tournament_archive";
    if (!tournamentWide && descriptor.stageId === undefined) {
      throw payloadError("tournament 缺少 stageId");
    }
  }
  if (typedScope === "players" && descriptor.playerIds === undefined) throw payloadError("players 缺少 playerIds");
  if (typedScope === "matches" && descriptor.matchIds === undefined) throw payloadError("matches 缺少 matchIds");
  return descriptor;
}

type ParsedPayload =
  | { phase: "scan"; descriptor: InjuryRecalcDescriptor }
  | { phase: "chunk"; scopeId: number };

/** 后台任务 payload：{"phase":"scan",...} 或 {"phase":"chunk","scopeId":N}。 */
export function parseInjuryRecalcPayload(payload: string): ParsedPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    throw payloadError("not json");
  }
  if (!isRecord(raw)) throw payloadError("not object");
  if (raw.phase === "chunk") {
    if (!isPositiveInt(raw.scopeId)) throw payloadError("scopeId");
    return { phase: "chunk", scopeId: raw.scopeId };
  }
  if (raw.phase !== "scan") throw payloadError("phase");
  return {
    phase: "scan",
    descriptor: normalizeDescriptor({
      scope: raw.scope as InjuryRecalcScope,
      scopeKey: raw.scopeKey as string | undefined,
      generation: raw.generation as number,
      trigger: raw.trigger as string,
      actorUserId: (raw.actorUserId ?? null) as number | null,
      injuryIds: intList(raw.injuryIds, "injuryIds"),
      stageId: raw.stageId as number | undefined,
      tournamentId: raw.tournamentId as number | undefined,
      playerIds: intList(raw.playerIds, "playerIds"),
      matchIds: intList(raw.matchIds, "matchIds"),
      readModelQueries: (stringList(raw.readModelQueries) ?? []) as string[],
    }),
  };
}

/** 入队顺序固定（phase, scope, scopeKey, generation, trigger, actorUserId, …），payload 才能幂等。 */
function buildScanPayload(descriptor: InjuryRecalcDescriptor): string {
  const payload: Record<string, unknown> = {
    phase: "scan",
    scope: descriptor.scope,
  };
  // 只有显式给了 scopeKey 才写：非 sweep 的 key 由运行侧解析生成（design §4.2 示例）。
  if (descriptor.scopeKey !== undefined) payload.scopeKey = descriptor.scopeKey;
  payload.generation = descriptor.generation;
  payload.trigger = descriptor.trigger;
  payload.actorUserId = descriptor.actorUserId;
  if (descriptor.injuryIds !== undefined) payload.injuryIds = [...descriptor.injuryIds];
  if (descriptor.stageId !== undefined) payload.stageId = descriptor.stageId;
  if (descriptor.tournamentId !== undefined) payload.tournamentId = descriptor.tournamentId;
  if (descriptor.playerIds !== undefined) payload.playerIds = [...descriptor.playerIds];
  if (descriptor.matchIds !== undefined) payload.matchIds = [...descriptor.matchIds];
  payload.readModelQueries = [...descriptor.readModelQueries];
  return JSON.stringify(payload);
}

function chunkPayload(scopeId: number): string {
  return JSON.stringify({ phase: "chunk", scopeId });
}

function sortIds(ids: number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

function parseIds(json: string): number[] {
  try {
    const raw: unknown = JSON.parse(json);
    return Array.isArray(raw) ? sortIds(raw.filter(isPositiveInt)) : [];
  } catch {
    return [];
  }
}

function parseQueries(json: string): string[] {
  try {
    const raw: unknown = JSON.parse(json);
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function uniqueQueries(queries: string[]): string[] {
  const out: string[] = [];
  for (const query of queries) {
    const trimmed = query.trim();
    if (trimmed !== "" && !out.includes(trimmed)) out.push(trimmed);
  }
  return out.slice(0, MAX_READ_MODEL_QUERIES);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 只负责 scope 身份：stage/tournament 用已有 key，players/matches 用排序后 id 列表的短哈希。 */
async function scopeKeyFor(descriptor: InjuryRecalcDescriptor): Promise<string> {
  switch (descriptor.scope) {
    case "stage":
      return String(descriptor.stageId);
    case "tournament":
      // 正常 finish 用 <stageId>:<generation>；整赛事归档没有 stage，用 design/迁移注释里的
      // archive:<tid>（归档没有 generation 语义）。
      return descriptor.stageId !== undefined
        ? `${descriptor.stageId}:${descriptor.generation}`
        : `archive:${descriptor.tournamentId}`;
    case "players":
      return (await sha256Hex(sortIds(descriptor.playerIds ?? []).join(","))).slice(0, 16);
    case "matches":
      return `m:${(await sha256Hex(sortIds(descriptor.matchIds ?? []).join(","))).slice(0, 16)}`;
    case "sweep":
      return descriptor.scopeKey ?? "";
  }
}

/**
 * 解析 scope 命中的全部自动登记 id（含显式 injuryIds 的并集）。
 * tournament 的赛季来自该赛事窗口（给了 stageId 时只看该阶段用到的窗口），队伍来自条目。
 */
export async function resolveInjuryScope(
  db: D1Database,
  input: InjuryRecalcDescriptor,
): Promise<{ ids: number[]; scopeKey: string }> {
  const descriptor = normalizeDescriptor(input);
  const ids = new Set<number>();

  switch (descriptor.scope) {
    case "sweep": {
      const rows = await db
        .prepare(
          `SELECT id FROM injury
            WHERE auto_expand = 1 AND COALESCE(healed_source, '') <> 'manual'
            ORDER BY (last_recalc_at IS NULL) DESC, last_recalc_at ASC, id ASC
            LIMIT 80`,
        )
        .all<{ id: number }>();
      for (const row of rows.results ?? []) ids.add(row.id);
      break;
    }
    case "stage": {
      const keys = dedupeKeys(await entityKeysForStage(db, descriptor.stageId!));
      for (const id of await injuryIdsForEntities(db, keys)) ids.add(id);
      break;
    }
    case "tournament": {
      const tournamentId = descriptor.tournamentId!;
      const stageId = descriptor.stageId ?? null;
      const seasons = await db
        .prepare(
          `SELECT DISTINCT rw.season_id AS seasonId
             FROM round_window rw
            WHERE rw.tournament_id = ?1
              AND (?2 IS NULL OR EXISTS (
                    SELECT 1 FROM stage_round_window srw
                     WHERE srw.window_id = rw.id AND srw.stage_id = ?2))`,
        )
        .bind(tournamentId, stageId)
        .all<{ seasonId: number }>();
      const teams = await db
        .prepare("SELECT team_id AS teamId FROM entry WHERE tournament_id = ? ORDER BY team_id")
        .bind(tournamentId)
        .all<{ teamId: number }>();
      const keys = dedupeKeys(
        (seasons.results ?? []).flatMap((season) =>
          (teams.results ?? []).map((team) => ({ teamId: team.teamId, seasonId: season.seasonId })),
        ),
      );
      for (const id of await injuryIdsForEntities(db, keys)) ids.add(id);
      break;
    }
    case "players": {
      const playerIds = sortIds(descriptor.playerIds ?? []);
      if (playerIds.length === 0) break;
      const rows = await db
        .prepare(
          `SELECT id FROM injury
            WHERE auto_expand = 1 AND healed_at IS NULL
              AND player_id IN (SELECT value FROM json_each(?))
            ORDER BY id`,
        )
        .bind(JSON.stringify(playerIds))
        .all<{ id: number }>();
      for (const row of rows.results ?? []) ids.add(row.id);
      break;
    }
    case "matches": {
      const keys = dedupeKeys(await entityKeysForMatchIds(db, descriptor.matchIds ?? []));
      for (const id of await injuryIdsForEntities(db, keys)) ids.add(id);
      break;
    }
  }

  for (const id of descriptor.injuryIds ?? []) ids.add(id);
  return { ids: sortIds([...ids]), scopeKey: await scopeKeyFor(descriptor) };
}

export async function enqueueInjuryRecalcScan(
  env: Pick<Bindings, "DB">,
  descriptor: InjuryRecalcDescriptor,
): Promise<void> {
  const normalized = normalizeDescriptor(descriptor);
  await enqueueBackgroundJob(env.DB, "injury-recalc", buildScanPayload(normalized));
}

/**
 * scan 入队的语句版（finish design §7.5）：finish cron 必须把 scan 入队、读模型入队与
 * finish_job checkpoint 放进同一个 batch，不能先 enqueue 再写 checkpoint。
 * 复用 enqueue 的同一套校验与 payload 顺序，幂等键与 enqueueInjuryRecalcScan 完全一致。
 */
export function buildInjuryRecalcScanStmt(
  db: D1Database,
  descriptor: InjuryRecalcDescriptor,
): D1PreparedStatement {
  const normalized = normalizeDescriptor(descriptor);
  return db
    .prepare("INSERT OR IGNORE INTO background_job (kind, payload) VALUES ('injury-recalc', ?)")
    .bind(buildScanPayload(normalized));
}

function readModelStmt(db: D1Database, query: string): D1PreparedStatement {
  return db.prepare("INSERT OR IGNORE INTO background_job (kind, payload) VALUES ('read-model', ?)").bind(query);
}

function chunkJobStmt(db: D1Database, scopeId: number): D1PreparedStatement {
  return db
    .prepare("INSERT OR IGNORE INTO background_job (kind, payload) VALUES ('injury-recalc', ?)")
    .bind(chunkPayload(scopeId));
}

async function readScope(db: D1Database, scopeId: number): Promise<ScopeRow | null> {
  return db.prepare(`SELECT ${SCOPE_COLUMNS} FROM injury_recalc_scope WHERE id = ?`).bind(scopeId).first<ScopeRow>();
}

/** 空 scope 不落库：只把映射好的读模型重建排进去，并清掉 finish 的 deferred 标志。 */
async function handleEmptyScope(
  db: D1Database,
  descriptor: InjuryRecalcDescriptor,
  queries: string[],
): Promise<void> {
  const now = new Date().toISOString();
  // 空 ids 说明这个 scope 已经没有活要干：别的 scope 是否在跑与它的收尾无关。
  const statements: D1PreparedStatement[] = uniqueQueries(queries)
    .slice(0, MAX_ENQUEUED_READ_MODEL)
    .map((query) => readModelStmt(db, query));

  // stage 的 generation 恒为 0，无法与 finish 的 generation 对齐，因此只有 finish 的
  // tournament scope 才能清标志（design §5 空 ids 规则）。
  if (descriptor.scope === "tournament" && descriptor.stageId !== undefined) {
    statements.push(
      db
        .prepare(
          `UPDATE finish_job SET injuries_deferred = 0, read_model_pending = 0, updated_at = ?
            WHERE stage_id = ? AND generation = ?`,
        )
        .bind(now, descriptor.stageId, descriptor.generation),
    );
  }
  if (statements.length > 0) await db.batch(statements);
}

/**
 * scan：解析 → 落 scope → 排首个 chunk。三者按需合并进一个 batch，失败时不留半截状态。
 * pending/running 的 scope 复用并合并 id；done/failed 的 scope 重置游标与计数后重跑。
 */
async function runScan(env: Bindings, descriptor: InjuryRecalcDescriptor): Promise<void> {
  const { ids, scopeKey } = await resolveInjuryScope(env.DB, descriptor);
  const queries = uniqueQueries(descriptor.readModelQueries);
  if (ids.length === 0) {
    await handleEmptyScope(env.DB, descriptor, queries);
    return;
  }

  const now = new Date().toISOString();
  const existing = await env.DB
    .prepare(
      `SELECT ${SCOPE_COLUMNS} FROM injury_recalc_scope
        WHERE scope = ? AND scope_key = ? AND generation = ?`,
    )
    .bind(descriptor.scope, scopeKey, descriptor.generation)
    .first<ScopeRow>();

  if (!existing) {
    const statements = [
      env.DB
        .prepare(
          `INSERT OR IGNORE INTO injury_recalc_scope (
             scope, scope_key, generation, ids_json, cursor, chunk_size, status, attempts,
             failed_count, skipped_count, "trigger", actor_user_id, read_model_queries_json,
             created_at, updated_at
           ) VALUES (?,?,?,?,0,?,'pending',0,0,0,?,?,?,?,?)`,
        )
        .bind(
          descriptor.scope,
          scopeKey,
          descriptor.generation,
          JSON.stringify(ids),
          CHUNK_SIZE,
          descriptor.trigger,
          descriptor.actorUserId,
          JSON.stringify(queries),
          now,
          now,
        ),
      env.DB
        .prepare(
          `INSERT OR IGNORE INTO background_job (kind, payload)
           SELECT 'injury-recalc', '{"phase":"chunk","scopeId":' || CAST(id AS TEXT) || '}'
             FROM injury_recalc_scope
            WHERE scope = ? AND scope_key = ? AND generation = ?`,
        )
        .bind(descriptor.scope, scopeKey, descriptor.generation),
    ];
    await env.DB.batch(statements);
    return;
  }

  if (existing.status === "pending" || existing.status === "running") {
    const mergedQueries = uniqueQueries([...parseQueries(existing.readModelQueriesJson), ...queries]);
    if (existing.cursor > 0) {
      // cursor 是 ids_json 的下标：已经跑过半程后重排 ids 会让重算错位。只补查询与 chunk。
      await env.DB.batch([
        env.DB
          .prepare(
            `UPDATE injury_recalc_scope
                SET read_model_queries_json = ?, "trigger" = ?, actor_user_id = ?, updated_at = ?
              WHERE id = ? AND status IN ('pending','running')`,
          )
          .bind(
            JSON.stringify(mergedQueries),
            descriptor.trigger,
            descriptor.actorUserId,
            now,
            existing.id,
          ),
        chunkJobStmt(env.DB, existing.id),
      ]);
      return;
    }
    const mergedIds = sortIds([...parseIds(existing.idsJson), ...ids]);
    await env.DB.batch([
      env.DB
        .prepare(
          `UPDATE injury_recalc_scope
              SET ids_json = ?, read_model_queries_json = ?, "trigger" = ?, actor_user_id = ?, updated_at = ?
            WHERE id = ? AND status IN ('pending','running')`,
        )
        .bind(
          JSON.stringify(mergedIds),
          JSON.stringify(mergedQueries),
          descriptor.trigger,
          descriptor.actorUserId,
          now,
          existing.id,
        ),
      chunkJobStmt(env.DB, existing.id),
    ]);
    return;
  }

  await env.DB.batch([
    env.DB
      .prepare(
        `UPDATE injury_recalc_scope
            SET ids_json = ?, cursor = 0, chunk_size = ?, status = 'pending', attempts = 0,
                failed_count = 0, skipped_count = 0, last_skipped_code = NULL, last_error = NULL,
                read_model_enqueued = 0, read_model_queries_json = ?, "trigger" = ?,
                actor_user_id = ?, updated_at = ?
          WHERE id = ?`,
      )
      .bind(
        JSON.stringify(ids),
        CHUNK_SIZE,
        JSON.stringify(queries),
        descriptor.trigger,
        descriptor.actorUserId,
        now,
        existing.id,
      ),
    chunkJobStmt(env.DB, existing.id),
  ]);
}

interface CheckpointPatch {
  cursor: number;
  status: "pending" | "done" | "failed";
  attempts: number;
  failedCount: number;
  skippedCount: number;
  lastSkippedCode: string | null;
  lastError: string | null;
  lastQueryCount: number;
  lastElapsedMs: number;
  readModelEnqueued: number;
  updatedAt: string;
}

function checkpointStmt(db: D1Database, scopeId: number, patch: CheckpointPatch): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE injury_recalc_scope
          SET cursor = ?, status = ?, attempts = ?, failed_count = ?, skipped_count = ?,
              last_skipped_code = ?, last_query_count = ?, last_elapsed_ms = ?,
              last_error = ?, read_model_enqueued = ?, updated_at = ?
        WHERE id = ?`,
    )
    .bind(
      patch.cursor,
      patch.status,
      patch.attempts,
      patch.failedCount,
      patch.skippedCount,
      patch.lastSkippedCode,
      patch.lastQueryCount,
      patch.lastElapsedMs,
      patch.lastError,
      patch.readModelEnqueued,
      patch.updatedAt,
      scopeId,
    );
}

/** stage/tournament 的完成收尾目标：scope_key 已编码 stageId（tournament 还带 generation）。 */
function finishTarget(row: ScopeRow): { stageId: number; generation: number } | null {
  if (row.scope === "stage") {
    const stageId = Number(row.scopeKey);
    return isPositiveInt(stageId) ? { stageId, generation: row.generation } : null;
  }
  if (row.scope === "tournament") {
    const match = /^(\d+):(\d+)$/.exec(row.scopeKey);
    if (!match) return null;
    return { stageId: Number(match[1]), generation: Number(match[2]) };
  }
  return null;
}

/** 伤停重算写入落库后，按发生变化的比赛/伤停反查赛事并触发 feed 分段重建。 */
export async function enqueueFeedForChanges(
  env: Bindings,
  changedMatchIds: Set<number>,
  healedInjuryIds: Set<number>,
): Promise<void> {
  if (!env.COMPUTE || (changedMatchIds.size === 0 && healedInjuryIds.size === 0)) return;
  try {
    const tids = new Set<number>();
    if (changedMatchIds.size > 0) {
      const mids = [...changedMatchIds];
      const placeholders = mids.map(() => "?").join(",");
      const rows = await env.DB
        .prepare(
          `SELECT DISTINCT s.tournament_id AS tid
             FROM match m JOIN stage s ON s.id = m.stage_id
            WHERE m.id IN (${placeholders})`,
        )
        .bind(...mids)
        .all<{ tid: number }>();
      for (const r of rows.results) tids.add(r.tid);
    }
    if (healedInjuryIds.size > 0) {
      const healed = [...healedInjuryIds];
      const placeholders = healed.map(() => "?").join(",");
      const rows = await env.DB
        .prepare(
          `SELECT DISTINCT s.tournament_id AS tid
             FROM injury i
             JOIN match_event me ON me.id = i.event_id
             JOIN match m ON m.id = me.match_id
             JOIN stage s ON s.id = m.stage_id
            WHERE i.id IN (${placeholders})`,
        )
        .bind(...healed)
        .all<{ tid: number }>();
      for (const r of rows.results) tids.add(r.tid);
    }
    for (const tid of tids) await enqueueFeedRebuild(env, tid);
  } catch (e) {
    console.error("feed enqueue failed:", e instanceof Error ? e.message : String(e));
  }
}

async function runChunk(env: Bindings, scopeId: number): Promise<void> {
  const budget = budgetedD1(env.DB, CHUNK_QUERY_BUDGET);
  const startedAt = Date.now();
  const row = await readScope(budget.db, scopeId);
  if (!row) return;
  if (row.status === "done" || row.status === "failed") return;

  let trigger: InjuryTrigger;
  try {
    trigger = narrowInjuryTrigger(row.trigger);
  } catch (err) {
    // trigger 是 scan 落库的字符串。未知值说明写入侧与执行侧版本不一致，不能当业务失败吞掉。
    await env.DB
      .prepare(
        `UPDATE injury_recalc_scope
            SET status = 'failed', attempts = ?, failed_count = ?, last_error = ?, updated_at = ?
          WHERE id = ?`,
      )
      .bind(row.attempts + 1, row.failedCount + 1, errorMessage(err), new Date().toISOString(), scopeId)
      .run();
    throw err;
  }

  const ids = parseIds(row.idsJson);
  const total = ids.length;
  const size = Math.max(1, row.chunkSize);
  let cursor = Math.min(row.cursor, total);
  let failed = 0;
  let skipped = 0;
  let lastSkippedCode = row.lastSkippedCode;
  let lastError: string | null = null;
  let failFast = false;
  let downgrade = false;
  let budgetExceeded = false;
  let tournamentBudgetError: DbQueryBudgetExceeded | null = null;

  // 领走本段：running 让 recoverInjuryScopes 能发现中途挂掉的 chunk。
  const startedAtIso = new Date().toISOString();
  await budget.db
    .prepare("UPDATE injury_recalc_scope SET status = 'running', updated_at = ? WHERE id = ?")
    .bind(startedAtIso, scopeId)
    .run();

  const slice = ids.slice(cursor, cursor + size);
  // 本 chunk 实际改变了伤停归属/状态的证据：终态落库后据此精确触发 feed 分段重建。
  const changedMatchIds = new Set<number>();
  const healedInjuryIds = new Set<number>();
  for (let i = 0; i < slice.length; i += 1) {
    try {
      const outcome = await recalcInjuryLifecycle(
        budget.db,
        slice[i],
        trigger,
        new Date().toISOString(),
        { actorUserId: row.actorUserId ?? undefined, budgetMs: Infinity },
      );
      if (!outcome.ok) {
        skipped += 1;
        lastSkippedCode = outcome.code;
      } else if (!outcome.dryRun) {
        for (const mid of outcome.added) changedMatchIds.add(mid);
        for (const mid of outcome.removed) changedMatchIds.add(mid);
        if (outcome.healed || outcome.unhealed) healedInjuryIds.add(outcome.injuryId);
      }
    } catch (err) {
      if (err instanceof DbQueryBudgetExceeded) {
        budgetExceeded = true;
        // design §8：预算不够时先把本段缩到 1 条原地重排；缩到 1 还超才是真失败。
        // 已处理过的条目不能重复跑，所以降级时游标要前进。
        if (size > 1 && i > 0) {
          downgrade = true;
          cursor += i;
          break;
        }
        if (row.scope === "tournament") {
          // tournament（finish/archive）一条失败就整段停：游标留在本段起点。
          tournamentBudgetError = err;
          break;
        }
        if (size > 1) {
          downgrade = true;
          break;
        }
        failed += 1;
        lastError = "query_budget_exceeded";
        // 游标由循环后的统一推进处理（本段只有 1 条）。
        continue;
      }
      // 非预算异常：tournament 一条失败就整段停；其他 scope 记一次失败后继续，避免卡住整轮。
      failed += 1;
      lastError = errorMessage(err);
      if (row.scope === "tournament") {
        failFast = true;
        break;
      }
    }
  }
  if (!failFast && !downgrade && tournamentBudgetError === null) cursor += slice.length;

  const now = new Date().toISOString();
  const queryCount = budget.used() + 1; // 收尾 batch 自身也算一条
  const elapsed = Date.now() - startedAt;
  // 预算已超时 wrapper 会把收尾 batch 也拒掉：失败记账必须走原始 DB，否则 scope 永远停在 running。
  const checkpointDb = budgetExceeded ? env.DB : budget.db;

  if (tournamentBudgetError) {
    // 预算错误在 checkpoint 之前抛出会留下 running scope（recover 兜不住）：先记失败再抛。
    await env.DB.batch([
      checkpointStmt(env.DB, scopeId, {
        cursor: row.cursor,
        status: "failed",
        attempts: row.attempts + 1,
        failedCount: row.failedCount + 1,
        skippedCount: row.skippedCount + skipped,
        lastSkippedCode,
        lastError: "query_budget_exceeded",
        lastQueryCount: queryCount,
        lastElapsedMs: elapsed,
        readModelEnqueued: 0,
        updatedAt: now,
      }),
    ]);
    await enqueueFeedForChanges(env, changedMatchIds, healedInjuryIds);
    throw tournamentBudgetError;
  }

  if (downgrade) {
    // 缩到 1 条原地重排：不算失败、不动 attempts，也不碰 finish 标志与读模型。
    // 本段已处理出的失败与 skipped 状态必须一起落库，否则重排后会被洗掉。
    await env.DB.batch([
      env.DB
        .prepare(
          `UPDATE injury_recalc_scope
              SET chunk_size = 1, cursor = ?, status = 'pending', failed_count = ?,
                  skipped_count = ?, last_skipped_code = ?, last_error = COALESCE(?, last_error),
                  updated_at = ?
            WHERE id = ?`,
        )
        .bind(
          cursor,
          row.failedCount + failed,
          row.skippedCount + skipped,
          lastSkippedCode,
          lastError,
          now,
          scopeId,
        ),
      chunkJobStmt(env.DB, scopeId),
    ]);
    await enqueueFeedForChanges(env, changedMatchIds, healedInjuryIds);
    return;
  }

  if (failFast) {
    // 联赛级 scope 一条失败就整段停：游标留在本段起点，finish 的标志与读模型都不动。
    await budget.db.batch([
      checkpointStmt(budget.db, scopeId, {
        cursor: row.cursor,
        status: "failed",
        attempts: row.attempts + 1,
        failedCount: row.failedCount + failed,
        skippedCount: row.skippedCount + skipped,
        lastSkippedCode,
        lastError,
        lastQueryCount: queryCount,
        lastElapsedMs: elapsed,
        readModelEnqueued: 0,
        updatedAt: now,
      }),
    ]);
    await enqueueFeedForChanges(env, changedMatchIds, healedInjuryIds);
    throw new Error(lastError ?? "injury_recalc_failed");
  }

  const exhausted = cursor >= total;
  // 前面 chunk 的失败也要算进终态：否则最后一小段干净收尾会把 failed 洗成 done。
  const failedTotal = row.failedCount + failed;
  const status: "pending" | "done" | "failed" = exhausted
    ? failedTotal > 0
      ? "failed"
      : "done"
    : "pending";
  const enqueueReadModel = status === "done" || (status === "failed" && row.scope !== "tournament");
  const target = status === "done" ? finishTarget(row) : null;
  const clearTarget = target && target.generation > 0 ? target : null;
  const statements: D1PreparedStatement[] = [
    checkpointStmt(checkpointDb, scopeId, {
      cursor,
      status,
      // 失败只在本段真实失败时 +1；本段干净（即使历史 failed_count>0）也要清零。
      attempts: failed > 0 ? row.attempts + 1 : 0,
      failedCount: failedTotal,
      skippedCount: row.skippedCount + skipped,
      lastSkippedCode,
      // 本 chunk 没报错时保留上一段的错误，别让终态看起来是干净完成。
      lastError: lastError ?? row.lastError,
      lastQueryCount: queryCount,
      lastElapsedMs: elapsed,
      readModelEnqueued: enqueueReadModel ? 1 : 0,
      updatedAt: now,
    }),
  ];

  if (status === "pending") {
    statements.push(chunkJobStmt(checkpointDb, scopeId));
  } else if (enqueueReadModel) {
    for (const query of parseQueries(row.readModelQueriesJson).slice(0, MAX_ENQUEUED_READ_MODEL)) {
      statements.push(readModelStmt(checkpointDb, query));
    }
  }

  if (clearTarget && enqueueReadModel) {
    // 本 scope 已终态：finish 的 deferred 标志只属于这个 scope，其他 scope 在跑与它无关。
    // 清标志与读模型入队同一 batch，避免“标志已清、读模型没排上”的窗口。
    statements.push(
      checkpointDb
        .prepare(
          `UPDATE finish_job SET injuries_deferred = 0, read_model_pending = 0, updated_at = ?
            WHERE stage_id = ? AND generation = ?`,
        )
        .bind(now, clearTarget.stageId, clearTarget.generation),
    );
  }

  await checkpointDb.batch(statements);

  // feed 触发在 chunk 落库之后做，独立于 chunk 记账：解析不到赛事/入队失败只记日志，不影响 chunk 结果。
  await enqueueFeedForChanges(env, changedMatchIds, healedInjuryIds);
}

export async function runInjuryRecalcJob(env: Bindings, payload: string): Promise<void> {
  const parsed = parseInjuryRecalcPayload(payload);
  if (parsed.phase === "scan") {
    await runScan(env, parsed.descriptor);
  } else {
    await runChunk(env, parsed.scopeId);
  }
}

/**
 * cron 兜底：重排 stale 的 running scope、补排丢了 chunk 的 pending scope、
 * 以及 done 但读模型还没排上的 scope（design §5.3）。
 */
export async function recoverInjuryScopes(db: D1Database): Promise<void> {
  // 三段扫描各 1 条读，全部写语句合并成一个 batch：查询数固定为 3 读 + 1 写。
  const budget = budgetedD1(db, RECOVER_SCOPE_QUERY_BUDGET);
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - STALE_SCOPE_MS).toISOString();

  const stale = await budget.db
    .prepare(
      `SELECT ${SCOPE_COLUMNS} FROM injury_recalc_scope s
        WHERE s.status = 'running' AND s.updated_at < ?
          AND NOT EXISTS (
                SELECT 1 FROM background_job j
                 WHERE j.kind = 'injury-recalc'
                   AND j.status IN ('pending','running')
                   AND j.payload = ('{"phase":"chunk","scopeId":' || CAST(s.id AS TEXT) || '}'))
        ORDER BY s.id LIMIT 10`,
    )
    .bind(staleBefore)
    .all<ScopeRow>();
  const staleStatements: D1PreparedStatement[] = [];
  for (const row of stale.results ?? []) {
    const attempts = row.attempts + 1;
    if (attempts >= MAX_SCOPE_ATTEMPTS) {
      staleStatements.push(
        budget.db
          .prepare(
            `UPDATE injury_recalc_scope
                SET status = 'failed', attempts = ?, last_error = ?, updated_at = ?
              WHERE id = ?`,
          )
          .bind(attempts, "stale_scope_retry_exhausted", now, row.id),
      );
    } else {
      staleStatements.push(
        budget.db
          .prepare(
            `UPDATE injury_recalc_scope
                SET status = 'pending', attempts = ?, updated_at = ?
              WHERE id = ?`,
          )
          .bind(attempts, now, row.id),
        chunkJobStmt(budget.db, row.id),
      );
    }
  }
  const lost = await budget.db
    .prepare(
      `SELECT ${SCOPE_COLUMNS} FROM injury_recalc_scope s
        WHERE s.status = 'pending'
          AND NOT EXISTS (
                SELECT 1 FROM background_job j
                 WHERE j.kind = 'injury-recalc'
                   AND j.status IN ('pending','running')
                   AND j.payload = ('{"phase":"chunk","scopeId":' || CAST(s.id AS TEXT) || '}'))
        ORDER BY s.id LIMIT 10`,
    )
    .all<ScopeRow>();
  const lostStatements = (lost.results ?? []).map((row) => chunkJobStmt(budget.db, row.id));

  const unqueued = await budget.db
    .prepare(
      `SELECT ${SCOPE_COLUMNS} FROM injury_recalc_scope
        WHERE status = 'done' AND read_model_enqueued = 0
        ORDER BY id LIMIT 2`,
    )
    .all<ScopeRow>();
  const unqueuedStatements: D1PreparedStatement[] = [];
  for (const row of unqueued.results ?? []) {
    for (const query of parseQueries(row.readModelQueriesJson).slice(0, MAX_ENQUEUED_READ_MODEL)) {
      unqueuedStatements.push(readModelStmt(budget.db, query));
    }
    unqueuedStatements.push(
      budget.db
        .prepare("UPDATE injury_recalc_scope SET read_model_enqueued = 1, updated_at = ? WHERE id = ?")
        .bind(now, row.id),
    );
  }
  const statements = [...staleStatements, ...lostStatements, ...unqueuedStatements];
  if (statements.length > 0) await budget.db.batch(statements);
}

/**
 * finish 的 deferred 伤停（design §5.4）：赛事切 done 时若伤停还没算完，finish 会保留
 * injuries_deferred + read_model_pending。这里为每个还在等伤停的 finish_job 重建一个
 * tournament scope；新 generation 会自然重试，旧 scope（任何状态）都算已处理。
 */
export async function recoverFinishInjuryDeferred(db: D1Database): Promise<void> {
  const budget = budgetedD1(db, RECOVER_FINISH_QUERY_BUDGET);
  const now = new Date().toISOString();
  const rows = await budget.db
    .prepare(
      `SELECT fj.stage_id AS stageId, fj.tournament_id AS tournamentId,
              fj.generation AS generation, fj.injury_ids_json AS injuryIdsJson
         FROM finish_job fj
        WHERE fj.status = 'done'
          AND fj.injuries_deferred = 1
          AND fj.read_model_pending = 1
          AND fj.injury_recover_attempts < 3
          AND NOT EXISTS (
                SELECT 1 FROM injury_recalc_scope s
                 WHERE s.scope = 'tournament'
                   AND s.scope_key = CAST(fj.stage_id AS TEXT) || ':' || CAST(fj.generation AS TEXT))
          AND NOT EXISTS (
                -- 按语义字段判断是否已有排队 scan：payload 键序/是否带 scopeKey 都不影响。
                -- 不用 LIKE：pattern 超过 50 字节会被 D1 拒绝（LIKE or GLOB pattern too complex）。
                SELECT 1 FROM background_job j
                 WHERE j.kind = 'injury-recalc'
                   AND j.status IN ('pending','running')
                   AND json_extract(j.payload, '$.phase') = 'scan'
                   AND json_extract(j.payload, '$.scope') = 'tournament'
                   AND json_extract(j.payload, '$.stageId') = fj.stage_id
                   AND json_extract(j.payload, '$.generation') = fj.generation)
        ORDER BY fj.updated_at, fj.stage_id
        LIMIT 20`,
    )
    .all<FinishDeferredRow>();

  const statements: D1PreparedStatement[] = [];
  for (const row of rows.results ?? []) {
    const scopeKey = `${row.stageId}:${row.generation}`;
    const payload = buildScanPayload(
      normalizeDescriptor({
        scope: "tournament",
        scopeKey,
        generation: row.generation,
        trigger: "finish",
        actorUserId: null,
        injuryIds: parseIds(row.injuryIdsJson ?? "[]"),
        stageId: row.stageId,
        tournamentId: row.tournamentId,
        readModelQueries: [`rebuild=toplists&tid=${row.tournamentId}`],
      }),
    );
    statements.push(
      budget.db
        .prepare("INSERT OR IGNORE INTO background_job (kind, payload) VALUES ('injury-recalc', ?)")
        .bind(payload),
      budget.db
        .prepare(
          `UPDATE finish_job SET injury_recover_attempts = injury_recover_attempts + 1, updated_at = ?
            WHERE stage_id = ? AND generation = ?`,
        )
        .bind(now, row.stageId, row.generation),
    );
  }
  // 重建与计数同一 batch：排队期间 cron 再跑也不会重复加 attempts。
  if (statements.length > 0) await budget.db.batch(statements);
}
