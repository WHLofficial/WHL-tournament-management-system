import { Hono } from "hono";
import type { AppEnv } from "../../env";
import { enqueueInjuryRecalcScan } from "../../lib/injury-recalc";

// 终场结算任务的只读状态与人工重试入口（T4a）。
// 终场本身在 POST /matches/:id/finish 里同步排队（202），这里只回答「结算走到哪了」
// 和把 failed / 伤停顺延的任务重新交给 JobRunnerDO；不直接重算任何比分或积分。
const app = new Hono<AppEnv>();

const fail = (c: { json: Function }, status: number, message: string) =>
  c.json({ message }, status);

type JobRow = {
  stage_id: number;
  tournament_id: number;
  generation: number;
  status: string;
  phase: string;
  cursor_json: string | null;
  attempts: number;
  last_match_id: number | null;
  last_round: number | null;
  last_actor_user_id: number | null;
  last_origin: string | null;
  injury_ids_json: string | null;
  last_error: string | null;
  last_query_count: number | null;
  last_elapsed_ms: number | null;
  injuries_deferred: number;
  read_model_pending: number;
  injury_recover_attempts: number;
  cron_enqueued_at: string | null;
  created_at: string;
  updated_at: string;
};

const JOB_COLUMNS = `stage_id, tournament_id, generation, status, phase, cursor_json,
  attempts, last_match_id, last_round, last_actor_user_id, last_origin, injury_ids_json,
  last_error, last_query_count, last_elapsed_ms, injuries_deferred, read_model_pending,
  injury_recover_attempts, cron_enqueued_at, created_at, updated_at`;

function readJob(db: D1Database, stageId: number) {
  return db
    .prepare(`SELECT ${JOB_COLUMNS} FROM finish_job WHERE stage_id = ?`)
    .bind(stageId)
    .first<JobRow>();
}

// regenerated / rebuiltStageIds 是 T3 遗留的同步接口占位：异步化后不再有「本次请求重建了哪些阶段」，
// 固定给 false / []，前端按 stageId 轮询即可。
function jobPayload(job: JobRow) {
  return {
    stageId: job.stage_id,
    tournamentId: job.tournament_id,
    generation: job.generation,
    status: job.status,
    phase: job.phase,
    attempts: job.attempts,
    regenerated: false,
    rebuiltStageIds: [] as number[],
    conflict: job.status === "conflict" ? job.last_error : null,
    injuriesDeferred: Boolean(job.injuries_deferred),
    readModelPending: Boolean(job.read_model_pending),
    lastError: job.last_error,
    lastQueryCount: job.last_query_count,
    lastElapsedMs: job.last_elapsed_ms,
    lastMatchId: job.last_match_id,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

function parseInjuryIds(raw: string | null): number[] | undefined {
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return undefined;
    const ids = value.filter((x): x is number => typeof x === "number" && x > 0);
    return ids.length ? ids : undefined;
  } catch {
    return undefined;
  }
}

type StageRef = { id: number; tournamentId: number };

function readStage(db: D1Database, stageId: number) {
  return db
    .prepare("SELECT id, tournament_id AS tournamentId FROM stage WHERE id = ?")
    .bind(stageId)
    .first<StageRef>();
}

// GET /api/admin/matches/:id/finish-status —— 记分台按场次轮询
app.get("/matches/:id/finish-status", async (c) => {
  const id = Number(c.req.param("id"));
  const match = await c.env.DB.prepare("SELECT stage_id FROM match WHERE id = ?")
    .bind(id)
    .first<{ stage_id: number }>();
  if (!match) return fail(c, 404, "比赛不存在");
  const job = await readJob(c.env.DB, match.stage_id);
  if (!job) return c.json({ ok: true, stageId: match.stage_id, status: "none" });
  return c.json({ ok: true, ...jobPayload(job) });
});

// GET /api/admin/stages/:stageId/finish-job —— 阶段页/复盘页按阶段轮询
app.get("/stages/:stageId/finish-job", async (c) => {
  const stageId = Number(c.req.param("stageId"));
  const stage = await readStage(c.env.DB, stageId);
  if (!stage) return fail(c, 404, "阶段不存在");
  const job = await readJob(c.env.DB, stageId);
  if (!job) return c.json({ ok: true, stageId, status: "none" });
  return c.json({ ok: true, ...jobPayload(job) });
});

type JobListRow = {
  stageId: number;
  stageName: string;
  generation: number;
  status: string;
  phase: string;
  attempts: number;
  lastError: string | null;
  injuriesDeferred: number;
  readModelPending: number;
  lastQueryCount: number | null;
  lastElapsedMs: number | null;
  updatedAt: string;
};

// GET /api/admin/tournaments/:id/finish-jobs —— 赛事级结算看板（只列未收尾的任务）
app.get("/tournaments/:id/finish-jobs", async (c) => {
  const id = Number(c.req.param("id"));
  const tournament = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
    .bind(id)
    .first<{ id: number }>();
  if (!tournament) return fail(c, 404, "赛事不存在");
  const rows = await c.env.DB.prepare(
    `SELECT f.stage_id AS stageId, s.name AS stageName, f.generation, f.status, f.phase,
            f.attempts, f.last_error AS lastError, f.injuries_deferred AS injuriesDeferred,
            f.read_model_pending AS readModelPending, f.last_query_count AS lastQueryCount,
            f.last_elapsed_ms AS lastElapsedMs, f.updated_at AS updatedAt
       FROM finish_job f JOIN stage s ON s.id = f.stage_id
      WHERE f.tournament_id = ? AND f.status IN ('pending','running','failed','conflict')
      ORDER BY f.updated_at DESC`
  )
    .bind(id)
    .all<JobListRow>();
  return c.json({
    ok: true,
    jobs: (rows.results ?? []).map((row) => ({
      stageId: row.stageId,
      stageName: row.stageName,
      generation: row.generation,
      status: row.status,
      phase: row.phase,
      attempts: row.attempts,
      lastError: row.lastError,
      injuriesDeferred: Boolean(row.injuriesDeferred),
      readModelPending: Boolean(row.readModelPending),
      lastQueryCount: row.lastQueryCount,
      lastElapsedMs: row.lastElapsedMs,
      updatedAt: row.updatedAt,
    })),
  });
});

// POST /api/admin/stages/:stageId/finish-job/retry —— failed 任务重排（conflict 需人工改数据，不可重试）
app.post("/stages/:stageId/finish-job/retry", async (c) => {
  const stageId = Number(c.req.param("stageId"));
  const stage = await readStage(c.env.DB, stageId);
  if (!stage) return fail(c, 404, "阶段不存在");
  const job = await readJob(c.env.DB, stageId);
  if (!job) return fail(c, 404, "该阶段暂无结算任务");
  if (job.status !== "failed") return fail(c, 409, "仅失败的任务可以重试");

  const now = new Date().toISOString();
  const updated = await c.env.DB.prepare(
    `UPDATE finish_job
        SET generation = generation + 1, status = 'pending', phase = 'standings',
            cursor_json = NULL, attempts = 0, last_error = NULL,
            injuries_deferred = 0, read_model_pending = 1, injury_recover_attempts = 0,
            cron_enqueued_at = NULL, updated_at = ?
      WHERE stage_id = ? AND status = 'failed'
      RETURNING generation`
  )
    .bind(now, stageId)
    .first<{ generation: number }>();
  if (!updated) return fail(c, 409, "仅失败的任务可以重试");

  // generation 变了，旧 trigger 的 payload 自然失效；插一条新的 pending trigger。
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO background_job(kind,payload,status,attempts,created_at)
     VALUES('finish', ?, 'pending', 0, ?)`
  )
    .bind(`${stageId}:${updated.generation}:standings`, now)
    .run();

  return c.json(
    {
      ok: true,
      finish: {
        stageId,
        generation: updated.generation,
        status: "pending",
        phase: "standings",
      },
    },
    202
  );
});

// POST /api/admin/stages/:stageId/finish-job/retry-injuries —— 伤停已顺延的任务：重扫一次出场名单
// 不推进 generation、不清 injuries_deferred（扫描成功仍由 cron phase 收尾），只累加尝试次数并排一次扫描。
app.post("/stages/:stageId/finish-job/retry-injuries", async (c) => {
  const stageId = Number(c.req.param("stageId"));
  const stage = await readStage(c.env.DB, stageId);
  if (!stage) return fail(c, 404, "阶段不存在");
  const job = await readJob(c.env.DB, stageId);
  if (!job) return fail(c, 404, "该阶段暂无结算任务");
  if (!job.injuries_deferred) return fail(c, 409, "该阶段没有待重算的伤停");

  const now = new Date().toISOString();
  await c.env.DB.prepare(
    `UPDATE finish_job
        SET injury_recover_attempts = injury_recover_attempts + 1, updated_at = ?
      WHERE stage_id = ? AND injuries_deferred = 1`
  )
    .bind(now, stageId)
    .run();

  await enqueueInjuryRecalcScan(c.env, {
    scope: "tournament",
    stageId,
    tournamentId: job.tournament_id,
    generation: job.generation,
    trigger: "manual",
    actorUserId: c.get("user")?.id ?? null,
    injuryIds: parseInjuryIds(job.injury_ids_json),
    readModelQueries: [`rebuild=toplists&tid=${job.tournament_id}`],
  });

  return c.json({ ok: true }, 202);
});

export default app;
