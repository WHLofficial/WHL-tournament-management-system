// finish 后台状态机（finish design §7）：每个 alarm 只跑一个 phase，phase 只构建语句，
// 由 runFinishJob 把「业务写入 + checkpoint + 下一 trigger」放进同一个 D1 batch，
// 第一条是 generation 守卫（旧 generation 整批回滚）。查询预算 28 条/phase，
// 预算或 25s 墙钟超限写 terminal 终态，不重试。
import type { Bindings } from "../env";
import { budgetedD1, DbQueryBudgetExceeded, type BudgetedD1 } from "./db-budget";
import {
  buildFinishCheckpointStmt,
  buildFinishJobGuardStmt,
  parseFinishPayload,
  readFinishJob,
  type FinishCheckpointPatch,
  type FinishJobRow,
  type FinishPhase,
} from "./finish-jobs";
import { AdvancerError, buildAdvanceStmts, buildStandingsForOneStageStmts } from "./standings";
import { stageFollowUpSteps } from "./rebuild-guard";
import { buildAutoFillPlan } from "../routes/admin/schedule";
import { buildInjuryRecalcScanStmt } from "./injury-recalc";
import { injuryIdsForEntities, snapshotStageEntities, type EntityKey } from "./injuryTriggers";
import { buildMatchReport } from "./report";
import { readModelKey } from "./read-model";
import { publicTournamentUrls, purgePublicUrls } from "./public-cache";

/** design §8.1：一个 phase 最多 28 条查询（batch 整批算 1）。 */
const PHASE_QUERY_BUDGET = 28;
/** design §8.2：phase 墙钟上限；超限与预算超限同口径，写 terminal 终态。 */
const PHASE_TIME_BUDGET_MS = 25_000;
const TERMINAL_BUDGET_ERROR = "terminal:phase_budget_exceeded";
const STAGE_MISSING_ERROR = "stage_not_found";
/** 当前 phase 连续失败 3 次即 failed（design §7.7）；成功 checkpoint 会重置。 */
const MAX_PHASE_ATTEMPTS = 3;

/**
 * phase 只描述「这一批要写什么」，不执行：
 * runFinishJob 负责 guard 首条、checkpoint 与下一 trigger 的同批提交。
 *
 * cursorJson 是 checkpoint 的一部分（brief 的 PhaseResult 字段表未列出，但 standings/restat
 * 的游标必须落库，故在此显式声明）：undefined = 不动原游标，null = 清空，字符串 = 写入。
 */
export type PhaseResult = {
  nextPhase: FinishPhase;
  stmts: D1PreparedStatement[];
  /** budget.used()：本 phase 已用查询数（不含本次 batch）。 */
  queryCount: number;
  conflict?: string;
  lastError?: string | null;
  injuryIds?: number[];
  filledStageIds?: number[];
  replacedStageIds?: number[];
  reportMatchId?: number | null;
  purgeMatchIds?: number[];
  cursorJson?: string | null;
};

type StageCursor = { ids: number[]; index: number };

const nowIso = (): string => new Date().toISOString();
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function finishTriggerPayload(stageId: number, generation: number, phase: FinishPhase): string {
  return `${stageId}:${generation}:${phase}`;
}

function buildFinishTriggerStmt(
  db: D1Database,
  stageId: number,
  generation: number,
  phase: FinishPhase,
): D1PreparedStatement {
  return db
    .prepare("INSERT OR IGNORE INTO background_job (kind, payload) VALUES ('finish', ?)")
    .bind(finishTriggerPayload(stageId, generation, phase));
}

function writeReportStmt(db: D1Database, matchId: number, report: unknown): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO public_read_model (kind, model_key, body, updated_at)
       VALUES ('report', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(kind, model_key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    )
    .bind(readModelKey(matchId), JSON.stringify({ report }));
}

function parseIntList(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isInteger(item) || item <= 0) return null;
    out.push(item);
  }
  return out;
}

/** 解析本模块写出的两种游标；坏游标返回 null，由 phase 重新初始化（幂等自愈）。 */
function parseCursor(json: string | null, key: "stageIds" | "matchIds"): StageCursor | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    const ids = parseIntList(raw[key]);
    const index = raw.index;
    if (ids === null || typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > ids.length) {
      return null;
    }
    return { ids, index };
  } catch {
    return null;
  }
}

function parseInjuryIds(json: string | null): number[] {
  if (!json) return [];
  try {
    return parseIntList(JSON.parse(json)) ?? [];
  } catch {
    return [];
  }
}

function dedupeKeys(keys: EntityKey[]): EntityKey[] {
  const seen = new Set<string>();
  const out: EntityKey[] = [];
  for (const key of keys) {
    const k = `${key.teamId}:${key.seasonId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(key);
  }
  return out;
}

async function readStageKind(budget: BudgetedD1, stageId: number): Promise<{ kind: string } | null> {
  return budget.db.prepare("SELECT kind FROM stage WHERE id = ?").bind(stageId).first<{ kind: string }>();
}

// ---------- phase：standings ----------
// elim 无榜；其余按 sort_order 一次只重算一个阶段。下游只排不进本批：
// 下一阶段必须等本批提交后再读，才能看到新的上游带入基数。
async function phaseStandings(
  _env: Bindings,
  job: FinishJobRow,
  budget: BudgetedD1,
  stageKind: string,
): Promise<PhaseResult> {
  if (stageKind === "elim" || stageKind === "qualifier") {
    return { nextPhase: "advance", stmts: [], queryCount: budget.used() };
  }

  let cursor = parseCursor(job.cursorJson, "stageIds");
  if (!cursor) {
    const res = await budget.db
      .prepare(
        `SELECT id FROM stage
          WHERE tournament_id = ? AND kind != 'elim'
            AND sort_order >= (SELECT sort_order FROM stage WHERE id = ?)
          ORDER BY sort_order`,
      )
      .bind(job.tournamentId, job.stageId)
      .all<{ id: number }>();
    cursor = { ids: (res.results ?? []).map((r) => r.id), index: 0 };
  }

  const stageId = cursor.ids[cursor.index];
  const stmts = stageId == null ? [] : await buildStandingsForOneStageStmts(budget.db, stageId);
  const nextIndex = cursor.index + 1;
  const nextPhase: FinishPhase = nextIndex < cursor.ids.length ? "standings" : "autofill";
  return {
    nextPhase,
    stmts,
    queryCount: budget.used(),
    cursorJson: nextPhase === "standings" ? JSON.stringify({ stageIds: cursor.ids, index: nextIndex }) : null,
  };
}

// ---------- phase：advance ----------
async function phaseAdvance(_env: Bindings, job: FinishJobRow, budget: BudgetedD1): Promise<PhaseResult> {
  const stage = await readStageKind(budget, job.stageId);
  if (!stage) {
    return { nextPhase: "reports", stmts: [], queryCount: budget.used() };
  }
  if (stage.kind === "qualifier") {
    // 资格赛没有积分榜：按 tree_no 把胜者推进下一轮。复用 rebuild-guard 的
    // 同一段 qualifier 逻辑，避免 finish 链与同步报分链出现两套晋级规则。
    const step = stageFollowUpSteps(budget.db, {
      stageId: job.stageId,
      tournamentId: job.tournamentId,
      source: "scoring",
    })[0];
    const stmts = await step();
    return { nextPhase: "reports", stmts, queryCount: budget.used() };
  }
  if (stage.kind !== "elim") {
    return { nextPhase: "reports", stmts: [], queryCount: budget.used() };
  }
  try {
    const stmts = await buildAdvanceStmts(budget.db, job.stageId);
    return { nextPhase: "reports", stmts, queryCount: budget.used() };
  } catch (err) {
    // 冲突是数据事实：match 已 finished，bracket 保持旧胜者，不能回滚也不能重试
    if (err instanceof AdvancerError) {
      return { nextPhase: "reports", conflict: err.message, stmts: [], queryCount: budget.used() };
    }
    throw err;
  }
}

// ---------- phase：autofill ----------
async function phaseAutofill(_env: Bindings, job: FinishJobRow, budget: BudgetedD1): Promise<PhaseResult> {
  const stage = await readStageKind(budget, job.stageId);
  if (!stage || stage.kind === "elim") {
    return { nextPhase: "reports", stmts: [], queryCount: budget.used() };
  }

  const plan = await buildAutoFillPlan({ DB: budget.db }, job.tournamentId, job.stageId, budget.db);
  if (plan.filled.length === 0) {
    // plan 决策（覆盖 design §7.3 的「空 → cron」）：reports 必须重建成触发场战报，
    // 即使没有下游可填也要走完，所以这里进 reports 而不是直接收敛。
    return { nextPhase: "reports", stmts: plan.stmts, queryCount: budget.used() };
  }

  // 重建会删掉旧场次（连同伤停缺阵行）：DELETE 提交前先快照旧名册，
  // 离队球队的自动登记才不会在 cron scan 时解析不到。
  const keys: EntityKey[] = [...(await snapshotStageEntities(budget.db, job.stageId))];
  const replaced = plan.filled.filter((f) => f.replaced);
  for (const target of replaced) {
    keys.push(...(await snapshotStageEntities(budget.db, target.stageId)));
  }
  const injuryIds = await injuryIdsForEntities(budget.db, dedupeKeys(keys));
  const stageIds = plan.filled.map((f) => f.stageId);

  return {
    nextPhase: "restat",
    stmts: plan.stmts,
    queryCount: budget.used(),
    injuryIds,
    filledStageIds: stageIds,
    replacedStageIds: replaced.map((f) => f.stageId),
    cursorJson: JSON.stringify({ stageIds, index: 0 }),
  };
}

// ---------- phase：restat ----------
// 只重算 autofill 实际填过的目标阶段，不展开下游。
async function phaseRestat(_env: Bindings, job: FinishJobRow, budget: BudgetedD1): Promise<PhaseResult> {
  const cursor = parseCursor(job.cursorJson, "stageIds") ?? { ids: [], index: 0 };
  const stageId = cursor.ids[cursor.index];
  const stmts = stageId == null ? [] : await buildStandingsForOneStageStmts(budget.db, stageId);
  const nextIndex = cursor.index + 1;
  const nextPhase: FinishPhase = nextIndex < cursor.ids.length ? "restat" : "reports";
  return {
    nextPhase,
    stmts,
    queryCount: budget.used(),
    cursorJson: nextPhase === "restat" ? JSON.stringify({ stageIds: cursor.ids, index: nextIndex }) : null,
  };
}

// ---------- phase：reports ----------
// finish_job_match 累积本阶段所有触发场；改判后 generation 更新会把旧行一并带过来，
// 所以每场重跑都重建本阶段全部触发场战报。行永不删除（stage 删除时 CASCADE）。
async function phaseReports(_env: Bindings, job: FinishJobRow, budget: BudgetedD1): Promise<PhaseResult> {
  let cursor = parseCursor(job.cursorJson, "matchIds");
  if (!cursor) {
    const res = await budget.db
      .prepare(
        `SELECT match_id AS matchId FROM finish_job_match
          WHERE stage_id = ? AND generation = ?
          ORDER BY match_id`,
      )
      .bind(job.stageId, job.generation)
      .all<{ matchId: number }>();
    cursor = { ids: (res.results ?? []).map((r) => r.matchId), index: 0 };
  }

  const matchId = cursor.ids[cursor.index];
  const stmts: D1PreparedStatement[] = [];
  let reportMatchId: number | null = null;
  if (matchId != null) {
    const report = await buildMatchReport(budget.db, matchId);
    // null = 已不是完赛场/行不存在：跳过该场但游标照常前进，避免永久卡死
    if (report) {
      reportMatchId = matchId;
      stmts.push(writeReportStmt(budget.db, matchId, report));
    }
  }

  const nextIndex = cursor.index + 1;
  const nextPhase: FinishPhase = nextIndex < cursor.ids.length ? "reports" : "cron";
  return {
    nextPhase,
    stmts,
    queryCount: budget.used(),
    reportMatchId,
    cursorJson: nextPhase === "reports" ? JSON.stringify({ matchIds: cursor.ids, index: nextIndex }) : null,
  };
}

// ---------- phase：cron ----------
// 伤停 scan 与 standings/stats 重建入队必须和 done checkpoint 同批：要么一起生效，
// 要么整批回滚（不会出现「任务 done 但伤停/读模型没人排」）。purge 在提交后 best-effort。
async function phaseCron(
  env: Bindings,
  job: FinishJobRow,
  budget: BudgetedD1,
  _ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<PhaseResult> {
  const res = await budget.db
    .prepare(
      `SELECT match_id AS matchId FROM finish_job_match
        WHERE stage_id = ? AND generation = ?
        ORDER BY match_id`,
    )
    .bind(job.stageId, job.generation)
    .all<{ matchId: number }>();
  const purgeMatchIds = (res.results ?? []).map((r) => r.matchId);
  const injuryIds = parseInjuryIds(job.injuryIdsJson);

  const stmts: D1PreparedStatement[] = [
    buildInjuryRecalcScanStmt(env.DB, {
      scope: "tournament",
      tournamentId: job.tournamentId,
      stageId: job.stageId,
      generation: job.generation,
      trigger: "finish",
      actorUserId: job.lastActorUserId,
      injuryIds,
      // only toplists 读伤停（design §7.5）：由 scope 完成时入队并清 read_model_pending
      readModelQueries: [`rebuild=toplists&tid=${job.tournamentId}`],
    }),
  ];
  // standings/stats 与 feed 分段重建不等伤停；没有 COMPUTE（本地/测试）就不排，read_model_pending 保持 1
  if (env.COMPUTE) {
    const insert = "INSERT OR IGNORE INTO background_job (kind, payload) VALUES ('read-model', ?)";
    stmts.push(env.DB.prepare(insert).bind(`rebuild=standings,stats&tid=${job.tournamentId}`));
    stmts.push(env.DB.prepare(insert).bind(`rebuild=feed&tid=${job.tournamentId}`));
  }

  return {
    nextPhase: "done",
    stmts,
    queryCount: budget.used(),
    purgeMatchIds,
    injuryIds,
    cursorJson: null,
  };
}

type PhaseRunner = (job: FinishJobRow, budget: BudgetedD1, stageKind: string) => Promise<PhaseResult>;

function dispatchPhase(
  env: Bindings,
  job: FinishJobRow,
  budget: BudgetedD1,
  stageKind: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<PhaseResult> {
  const runners: Record<Exclude<FinishPhase, "done">, PhaseRunner> = {
    standings: (j, b, kind) => phaseStandings(env, j, b, kind),
    advance: (j, b) => phaseAdvance(env, j, b),
    autofill: (j, b) => phaseAutofill(env, j, b),
    restat: (j, b) => phaseRestat(env, j, b),
    reports: (j, b) => phaseReports(env, j, b),
    cron: (j, b) => phaseCron(env, j, b, ctx),
  };
  return runners[job.phase as Exclude<FinishPhase, "done">](job, budget, stageKind);
}

/** terminal 失败（预算/墙钟/阶段缺失）：只写 finish_job，不重试。raw DB，绝不走预算代理。 */
async function markTerminal(env: Bindings, job: FinishJobRow, reason: string): Promise<void> {
  try {
    await buildFinishCheckpointStmt(env.DB, job, job.phase, {
      status: "failed",
      lastError: reason,
    }).run();
  } catch (err) {
    console.error(`[finish] stage=${job.stageId} 写终态失败`, err);
  }
}

/**
 * 非预算异常（design §7.7）：attempts + 1，未到 3 次退回 pending 并重排当前 phase，
 * 到 3 次 failed。UPDATE 带 generation/phase 条件：旧 generation 被顶掉时两句话都命中 0 行，
 * 绝不重置新 job。整个 catch 不抛出，background_job 行按本次结果正常收尾。
 */
async function scheduleRetry(env: Bindings, job: FinishJobRow, err: unknown): Promise<void> {
  const message = errorText(err).slice(0, 500);
  const payload = finishTriggerPayload(job.stageId, job.generation, job.phase);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE finish_job
            SET attempts = attempts + 1,
                status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'pending' END,
                last_error = CASE WHEN attempts + 1 >= ? THEN ? ELSE last_error END,
                updated_at = ?
          WHERE stage_id = ? AND generation = ? AND phase = ?
            AND status IN ('pending','running')`,
      ).bind(MAX_PHASE_ATTEMPTS, MAX_PHASE_ATTEMPTS, message, nowIso(), job.stageId, job.generation, job.phase),
      env.DB.prepare(
        `INSERT OR IGNORE INTO background_job (kind, payload)
         SELECT 'finish', ?
          WHERE EXISTS (SELECT 1 FROM finish_job
                         WHERE stage_id = ? AND generation = ? AND phase = ? AND status = 'pending')`,
      ).bind(payload, job.stageId, job.generation, job.phase),
    ]);
  } catch (retryErr) {
    console.error(`[finish] stage=${job.stageId} 失败后重排失败`, retryErr);
  }
}

async function handlePhaseError(
  env: Bindings,
  job: FinishJobRow,
  err: unknown,
  elapsedMs: number,
): Promise<void> {
  if (err instanceof DbQueryBudgetExceeded || elapsedMs > PHASE_TIME_BUDGET_MS) {
    await markTerminal(env, job, TERMINAL_BUDGET_ERROR);
    return;
  }
  await scheduleRetry(env, job, err);
}

/** cron 提交后的公开缓存 purge：每个触发场独立 best-effort，绝不进入 retry。 */
function scheduleTriggerPurges(
  env: Bindings,
  job: FinishJobRow,
  matchIds: number[],
  ctx?: Pick<ExecutionContext, "waitUntil">,
): void {
  const origin = job.lastOrigin;
  if (!origin) return;
  for (const matchId of [...new Set(matchIds)]) {
    const purge = purgeTriggerMatch(env, origin, job, matchId).catch((err) => {
      console.warn(`[finish] stage=${job.stageId} match=${matchId} purge 失败（不影响任务）`, err);
    });
    if (ctx) ctx.waitUntil(purge);
    else void purge;
  }
}

async function purgeTriggerMatch(
  env: Bindings,
  origin: string,
  job: FinishJobRow,
  matchId: number,
): Promise<void> {
  const row = await env.DB.prepare("SELECT round FROM match WHERE id = ?").bind(matchId).first<{ round: number }>();
  const urls = publicTournamentUrls(origin, job.tournamentId, matchId, job.stageId, row?.round);
  await purgePublicUrls(env, urls);
}

/**
 * JobRunnerDO 的 finish handler 入口。payload = `stageId:generation:phase`。
 * 同一个 (stage,generation,phase) 只跑一次：phase 不匹配/终态/generation 被顶掉都是幂等 no-op；
 * claim 用一条条件 UPDATE，抢不到（已被新 generation 取代）直接返回。
 */
export async function runFinishJob(
  env: Bindings,
  payload: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const parsed = parseFinishPayload(payload);
  const job = await readFinishJob(env.DB, parsed.stageId);
  if (!job) return;
  if (job.generation !== parsed.generation) return;
  if (job.status === "done" || job.status === "conflict" || job.status === "failed") return;
  if (job.phase !== parsed.phase || job.phase === "done") return;

  const claimed = await env.DB.prepare(
    `UPDATE finish_job SET status = 'running', updated_at = ?
      WHERE stage_id = ? AND generation = ? AND phase = ?
        AND status IN ('pending','running')`,
  )
    .bind(nowIso(), job.stageId, job.generation, job.phase)
    .run();
  if ((claimed.meta.changes ?? 0) === 0) return;

  const startedAt = Date.now();
  const budget = budgetedD1(env.DB, PHASE_QUERY_BUDGET);

  let result: PhaseResult;
  try {
    const stage = await readStageKind(budget, job.stageId);
    if (!stage) {
      await markTerminal(env, job, STAGE_MISSING_ERROR);
      return;
    }
    result = await dispatchPhase(env, job, budget, stage.kind, ctx);
  } catch (err) {
    await handlePhaseError(env, job, err, Date.now() - startedAt);
    return;
  }

  const patch: FinishCheckpointPatch = {
    lastQueryCount: result.queryCount,
    lastElapsedMs: Date.now() - startedAt,
  };
  if (result.cursorJson !== undefined) patch.cursorJson = result.cursorJson;
  if (result.injuryIds !== undefined) patch.injuryIdsJson = JSON.stringify(result.injuryIds);

  const conflict = result.conflict;
  const failed = !conflict && Boolean(result.lastError);
  if (conflict) {
    patch.status = "conflict";
    patch.lastError = conflict;
  } else if (failed) {
    patch.status = "failed";
    patch.lastError = result.lastError ?? null;
  }
  if (!conflict && !failed && result.nextPhase === "done") {
    // cron 收敛完成：伤停/读模型由后续任务清零，这里只留「已排」标记
    patch.status = "done";
    patch.injuriesDeferred = 1;
    patch.readModelPending = 1;
    patch.cronEnqueuedAt = nowIso();
    patch.cursorJson = null;
  }

  // 冲突不推进 phase：留在 conflict 的 phase 上，等人工修正后 generation+1 重跑
  const checkpointPhase = conflict || failed ? job.phase : result.nextPhase;
  const batch: D1PreparedStatement[] = [
    buildFinishJobGuardStmt(env.DB, job.stageId, job.generation),
    ...result.stmts,
    buildFinishCheckpointStmt(env.DB, job, checkpointPhase, patch),
  ];
  if (!conflict && !failed && result.nextPhase !== "done") {
    batch.push(buildFinishTriggerStmt(env.DB, job.stageId, job.generation, result.nextPhase));
  }

  try {
    await budget.db.batch(batch);
  } catch (err) {
    await handlePhaseError(env, job, err, Date.now() - startedAt);
    return;
  }

  if (result.nextPhase === "done" && result.purgeMatchIds && result.purgeMatchIds.length > 0) {
    scheduleTriggerPurges(env, job, result.purgeMatchIds, ctx);
  }
}
