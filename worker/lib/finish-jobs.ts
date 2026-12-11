// finish 异步任务原语（finish design §4/§7.1）：payload 解析、finish_job 读面、
// generation 守卫语句与 phase checkpoint 语句。
// 这里只生成语句/读行，不执行 phase；执行器见 runFinishJob。

export type FinishPhase = "standings" | "advance" | "autofill" | "restat" | "reports" | "cron" | "done";

export type FinishJobStatus = "pending" | "running" | "done" | "conflict" | "failed";

export interface FinishJobRow {
  stageId: number;
  tournamentId: number;
  generation: number;
  status: FinishJobStatus;
  phase: FinishPhase;
  cursorJson: string | null;
  attempts: number;
  lastMatchId: number | null;
  lastRound: number | null;
  lastActorUserId: number | null;
  lastOrigin: string | null;
  injuryIdsJson: string | null;
  lastError: string | null;
  lastQueryCount: number | null;
  lastElapsedMs: number | null;
  injuriesDeferred: number;
  readModelPending: number;
  injuryRecoverAttempts: number;
  cronEnqueuedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FinishCheckpointPatch {
  status?: FinishJobStatus;
  cursorJson?: string | null;
  attempts?: number;
  lastMatchId?: number | null;
  lastRound?: number | null;
  lastActorUserId?: number | null;
  lastOrigin?: string | null;
  injuryIdsJson?: string | null;
  lastError?: string | null;
  lastQueryCount?: number | null;
  lastElapsedMs?: number | null;
  injuriesDeferred?: number;
  readModelPending?: number;
  cronEnqueuedAt?: string | null;
}

const FINISH_PHASES: readonly FinishPhase[] = [
  "standings",
  "advance",
  "autofill",
  "restat",
  "reports",
  "cron",
  "done",
];

const FINISH_JOB_COLUMNS = `stage_id AS stageId, tournament_id AS tournamentId, generation, status, phase,
  cursor_json AS cursorJson, attempts, last_match_id AS lastMatchId, last_round AS lastRound,
  last_actor_user_id AS lastActorUserId, last_origin AS lastOrigin,
  injury_ids_json AS injuryIdsJson, last_error AS lastError,
  last_query_count AS lastQueryCount, last_elapsed_ms AS lastElapsedMs,
  injuries_deferred AS injuriesDeferred, read_model_pending AS readModelPending,
  injury_recover_attempts AS injuryRecoverAttempts, cron_enqueued_at AS cronEnqueuedAt,
  created_at AS createdAt, updated_at AS updatedAt`;

export async function readFinishJob(db: D1Database, stageId: number): Promise<FinishJobRow | null> {
  return db
    .prepare(`SELECT ${FINISH_JOB_COLUMNS} FROM finish_job WHERE stage_id = ?`)
    .bind(stageId)
    .first<FinishJobRow>();
}

const INVALID_PAYLOAD = "invalid_finish_payload";

// payload 是 finish_job 的唯一键，非规范写法（前导零、正负号、空格）会绕过去重，必须拒绝。
const CANONICAL_POSITIVE_INT = /^[1-9]\d*$/;

export function parseFinishPayload(payload: string): {
  stageId: number;
  generation: number;
  phase: FinishPhase;
} {
  const parts = payload.split(":");
  if (parts.length !== 3) throw new Error(INVALID_PAYLOAD);

  const [stageText, generationText, phaseText] = parts;
  if (!CANONICAL_POSITIVE_INT.test(stageText) || !CANONICAL_POSITIVE_INT.test(generationText)) {
    throw new Error(INVALID_PAYLOAD);
  }

  const stageId = Number(stageText);
  const generation = Number(generationText);
  if (!Number.isSafeInteger(stageId) || !Number.isSafeInteger(generation)) {
    throw new Error(INVALID_PAYLOAD);
  }

  if (!(FINISH_PHASES as readonly string[]).includes(phaseText)) {
    throw new Error(INVALID_PAYLOAD);
  }

  return { stageId, generation, phase: phaseText as FinishPhase };
}

const GUARD_SQL = `INSERT INTO finish_job_guard(stage_id,generation) VALUES(?,?)
ON CONFLICT(stage_id) DO UPDATE SET generation=excluded.generation`;

export function buildFinishJobGuardStmt(
  db: D1Database,
  stageId: number,
  generation: number,
): D1PreparedStatement {
  return db.prepare(GUARD_SQL).bind(stageId, generation);
}

const PATCH_COLUMNS: ReadonlyArray<readonly [keyof FinishCheckpointPatch, string]> = [
  ["cursorJson", "cursor_json"],
  ["lastMatchId", "last_match_id"],
  ["lastRound", "last_round"],
  ["lastActorUserId", "last_actor_user_id"],
  ["lastOrigin", "last_origin"],
  ["injuryIdsJson", "injury_ids_json"],
  ["lastError", "last_error"],
  ["lastQueryCount", "last_query_count"],
  ["lastElapsedMs", "last_elapsed_ms"],
  ["injuriesDeferred", "injuries_deferred"],
  ["readModelPending", "read_model_pending"],
  ["cronEnqueuedAt", "cron_enqueued_at"],
];

export function buildFinishCheckpointStmt(
  db: D1Database,
  job: { stageId: number; generation: number; phase: FinishPhase },
  nextPhase: FinishPhase,
  patch: FinishCheckpointPatch = {},
): D1PreparedStatement {
  const failed = patch.status === "failed" || patch.status === "conflict";
  const status: FinishJobStatus = patch.status ?? (nextPhase === "done" ? "done" : "pending");
  const updatedAt = new Date().toISOString();

  const sets = ["phase = ?", "status = ?"];
  const bindings: unknown[] = [nextPhase, status];

  if (patch.attempts !== undefined) {
    sets.push("attempts = ?");
    bindings.push(patch.attempts);
  } else {
    sets.push(failed ? "attempts = attempts + 1" : "attempts = 0");
  }

  sets.push("updated_at = ?");
  bindings.push(updatedAt);

  for (const [key, column] of PATCH_COLUMNS) {
    const value = patch[key];
    if (value === undefined) continue;
    sets.push(`${column} = ?`);
    bindings.push(value);
  }

  bindings.push(job.stageId, job.generation, job.phase);

  return db
    .prepare(
      `UPDATE finish_job SET ${sets.join(", ")}
       WHERE stage_id = ? AND generation = ? AND phase = ?
         AND status IN ('pending','running')`,
    )
    .bind(...bindings);
}

/**
 * 超时判死：alarm 中途崩掉/被杀时任务行会停在 running，之后每次 alarm 的幂等检查
 * （status='running' 即跳过）都会永远放过它。这里按 updated_at 兜底置 failed。
 * 只动 running 行——pending 是排队中的正常状态，不能误杀；也不删行，保留现场。
 */
export async function reapStaleFinishJobs(
  db: D1Database,
  staleBeforeIso: string,
): Promise<number> {
  const r = await db
    .prepare(
      `UPDATE finish_job
       SET status = 'failed', last_error = 'stale', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE status = 'running' AND updated_at < ?`,
    )
    .bind(staleBeforeIso)
    .run();
  return r.meta.changes ?? 0;
}
