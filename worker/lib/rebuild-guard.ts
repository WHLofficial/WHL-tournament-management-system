// 积分榜重算自愈（v5.8.0）：主写入与「后续处理欠账」标记同批提交，后续处理（榜重算 / 晋级填位 /
// 下一阶段首轮生成）失败时不再留下静默的半截状态（病根与协议见
// docs/superpowers/specs/2026-10-15-standings-rebuild-self-heal-design.md）。
//
// 依赖方向：本文件只 import lib/ 内的 standings 与伤停快照/入队。下一阶段首轮生成器（buildAutoFillPlan）住在
// routes/admin/schedule.ts，由调用方以参数注入——否则 lib 与 routes 互相 import 成环。
import {
  AdvancerError,
  buildAdvanceStmts,
  buildStandingsChainStmts,
  buildStandingsForStagesStmts,
} from "./standings";
import { injuryIdsForEntities, snapshotStageEntities } from "./injuryTriggers";
import type { EntityKey } from "./injuryTriggers";
import { QualifierError, qualifierShape } from "./qualifier";
import { buildQualifierAdvanceStmts } from "./qualifierBracket";
import { enqueueStageInjuryScans } from "./injury-scan-triggers";

// 触发点：六个写入点（五类链）。存进 rebuild_pending.source 只为排查时能追源头。
export type RebuildSource =
  | "scoring" // 报分/改判/弃权（scoring.ts）
  | "carry" // 带入积分配置（schedule.ts）
  | "generate" // 生成赛程（schedule.ts）
  | "delete_match" // 删单场（schedule.ts）
  | "delete_stage" // 一键清除阶段场次（schedule.ts）
  | "deduction"; // 扣分整表替换（tournaments.ts）

export interface PendingRebuildMark {
  stageId: number;
  tournamentId: number;
  source: RebuildSource;
}

// 一批后续处理语句。必须是「函数」而不是现成数组：自动生成那一批要等前一批提交后
// 才能构建（回填取人读的是重算后的榜——scoring.ts 里 D1 缺陷的教训）。
export type FollowUpStep = () => Promise<D1PreparedStatement[]>;

// 下一阶段首轮生成器（routes/admin/schedule.ts 的 buildAutoFillPlan）。
// skipped 让「为什么没生成」成为可读数据：调用方可用它提示管理端，不必靠猜。
export type AutoFillSkipReason =
  | "no_source"
  | "not_trigger"
  | "source_elim"
  | "source_unfinished"
  | "target_elim"
  | "target_started"
  | "target_scheduled"
  | "already_current"
  | "pool_too_small"
  | "source_error";

export interface AutoFillSkip {
  stageId: number;
  reason: AutoFillSkipReason;
  message: string;
}

export interface AutoFillPlan {
  stmts: D1PreparedStatement[];
  filled: Array<{ stageId: number; poolSize: number; replaced: boolean }>;
  skipped: AutoFillSkip[];
}

export type AutoFillBuilder = (
  env: { DB: D1Database },
  tournamentId: number,
  prevStageId: number
) => Promise<AutoFillPlan>;

export interface ReplacedStage {
  stageId: number;
  /** 旧场次删除前解析的伤停快照；scan 会与提交后的当前实体取并集。 */
  injuryIds: number[];
}

export interface RebuildGuardResult {
  followUpOk: boolean;
  error?: string;
  /** 本次按新名次清空重建过的下游阶段；首次生成不算重建 */
  replacedStageIds?: number[];
  /** 重建阶段的伤停快照，供调用方入队 stage scan。 */
  replacedStages?: ReplacedStage[];
}

interface FollowUpResult {
  stageIds: number[];
  stages: ReplacedStage[];
}

type AutoBatchExtra = (info: {
  filledStageIds: number[];
  replacedStageIds: number[];
}) => D1PreparedStatement[];

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// 标记与主写入同批：ON CONFLICT 只刷新 source，保留 created_at（欠账年龄）与 attempts（失败次数）。
// stage_id 是行的身份——同一阶段并发写入天然收敛成一行。
export function pendingMarkStmt(db: D1Database, mark: PendingRebuildMark): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO rebuild_pending (stage_id, tournament_id, source)
       VALUES (?, ?, ?)
       ON CONFLICT(stage_id) DO UPDATE SET source = excluded.source`
    )
    .bind(mark.stageId, mark.tournamentId, mark.source);
}

export function pendingClearStmt(db: D1Database, stageId: number): D1PreparedStatement {
  return db.prepare("DELETE FROM rebuild_pending WHERE stage_id = ?").bind(stageId);
}

// 补跑一个阶段的欠账：与当初触发时的后续处理同范围、同顺序。
export function stageFollowUpSteps(
  db: D1Database,
  mark: PendingRebuildMark,
  opts?: {
    autoFill?: AutoFillBuilder;
    autoBatchExtra?: AutoBatchExtra;
    onRebuilt?: (rows: Array<{ stageId: number; snapshot: EntityKey[] }>) => void;
  }
): FollowUpStep[] {
  const first: FollowUpStep = async () => {
    const st = await db
      .prepare(
        `SELECT s.kind, s.config_json,
                (SELECT COUNT(*) FROM stage_entry se
                  WHERE se.stage_id = s.id AND se.status = 'active') AS n
           FROM stage s WHERE s.id = ?`
      )
      .bind(mark.stageId)
      .first<{ kind: string; config_json: string | null; n: number }>();
    // 阶段已被删除（欠账还挂着）：退化成全赛事重算，别留「标记在、榜没修」的僵局
    if (!st) return buildStandingsForStagesStmts(db, mark.tournamentId, [null]);
    if (st.kind === "qualifier") {
      // 资格赛没有积分榜；报分/改判后按 tree_no 把胜者推进下一轮。
      if (mark.source !== "scoring") return buildStandingsChainStmts(db, mark.stageId);
      const cfg = JSON.parse(st.config_json ?? "{}") as { qualifyCount?: number };
      const rawQ = Number(cfg.qualifyCount ?? 2);
      const q = Number.isFinite(rawQ) ? Math.max(1, Math.floor(rawQ)) : 2;
      let shape;
      try {
        shape = qualifierShape(Number(st.n ?? 0), q);
      } catch (e) {
        // 脏配置/名册异常属于永久错误：不能让 rebuild_pending 永远补跑失败。
        // 清掉欠账，留给管理端修正配置后重算。
        if (e instanceof QualifierError) return [];
        throw e;
      }
      return buildQualifierAdvanceStmts(db, mark.stageId, shape);
    }
    if (st.kind === "elim") {
      // 晋级填位只在报分链上；删除场次等其他触发点沿用现状：走榜链
      // （淘汰阶段自身无榜，重算的是排在它后面的积分阶段）
      return mark.source === "scoring"
        ? buildAdvanceStmts(db, mark.stageId)
        : buildStandingsChainStmts(db, mark.stageId);
    }
    return buildStandingsChainStmts(db, mark.stageId);
  };
  if (mark.source !== "scoring" || !opts?.autoFill) return [first];
  // 第二个 step 实际填过的阶段 id：第三个 step 必须等它跑完才知道范围，不能提前构建。
  let filledStageIds: number[] = [];
  let replacedStageIds: number[] = [];
  const auto: FollowUpStep = async () => {
    const st = await db
      .prepare("SELECT kind FROM stage WHERE id = ?")
      .bind(mark.stageId)
      .first<{ kind: string }>();
    if (!st || st.kind === "elim") return [];
    const plan = await opts.autoFill!({ DB: db }, mark.tournamentId, mark.stageId);
    filledStageIds = plan.filled.map((f) => f.stageId);
    const replaced = plan.filled.filter((f) => f.replaced);
    replacedStageIds = replaced.map((f) => f.stageId);
    // 重建会把旧场次（连同伤停缺阵行）删掉；删除前的名册快照必须现在取——
    // plan.stmts（含 DELETE）要等本步骤返回后才由调用方提交。
    if (replaced.length > 0) {
      const rows: Array<{ stageId: number; snapshot: EntityKey[] }> = [];
      for (const f of replaced) {
        rows.push({ stageId: f.stageId, snapshot: await snapshotStageEntities(db, f.stageId) });
      }
      opts?.onRebuilt?.(rows);
    }
    // 审计等附加语句并入自动生成这一批：与 DELETE + INSERT 同事务提交
    return [
      ...plan.stmts,
      ...(opts?.autoBatchExtra?.({ filledStageIds, replacedStageIds }) ?? []),
    ];
  };
  // 重建/生成之后清掉残留的旧榜行：榜的参赛名册跟着新场次走
  const restat: FollowUpStep = async () =>
    filledStageIds.length === 0
      ? []
      : buildStandingsForStagesStmts(db, mark.tournamentId, filledStageIds);
  return [first, auto, restat];
}

// 后续处理：瞬时失败（网络抖动/实例中断）就地重试一次——重试会重读重算，不重放上一轮的语句。
// 仍失败则抛出，由调用方决定降级还是回滚。
async function runStageFollowUp(
  db: D1Database,
  mark: PendingRebuildMark,
  opts?: {
    firstBatchExtra?: D1PreparedStatement[];
    onAutoGenerated?: () => void;
    autoFill?: AutoFillBuilder;
    autoBatchExtra?: AutoBatchExtra;
    actorUserId?: number | null;
  }
): Promise<FollowUpResult> {
  let replacedStageIds: number[] = [];
  let lastError: unknown = null;
  // 重建前名册快照按阶段留存：重试时旧场次已被第一批提交删掉，
  // 必须保留首次尝试的快照（离队球队否则会漏出重算范围）。
  const snapshots = new Map<number, EntityKey[]>();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // 本次尝试刚算出的重建阶段：只有 auto 批次提交成功后才并入 replacedStageIds。
      // 重试时若目标已是 already_current、auto 步骤不再产批，上一次已提交的结果仍保留。
      let pendingStageIds: number[] = [];
      const steps = stageFollowUpSteps(db, mark, {
        autoFill: opts?.autoFill,
        // 记录本次实际重建的阶段，同时把调用方的附加语句（审计）转发给自动生成批次
        autoBatchExtra: (info) => {
          pendingStageIds = info.replacedStageIds;
          return opts?.autoBatchExtra?.(info) ?? [];
        },
        // Map 声明在重试循环外才是保护（重试时旧场次已被删、新名册已没有离队球队）；
        // 这里的「首次优先」只是 defence-in-depth，避免重试路径把已存的快照覆盖掉。
        onRebuilt: (rows) => {
          for (const { stageId, snapshot } of rows) {
            if (!snapshots.has(stageId)) snapshots.set(stageId, snapshot);
          }
        },
      });
      // 审计等语句必须跟着第一个真实批次提交（不能单独跑空批丢账）
      let extra = [...(opts?.firstBatchExtra ?? [])];
      let index = 0;
      for (const step of steps) {
        const stmts = await step();
        // auto 是第二个 step（index === 1）：只在自动生成批次回调一次，
        // 第三个 restat 批次不再重复触发（否则 regenerated 语义会被重算放大）
        const isAuto = index === 1;
        index++;
        if (stmts.length === 0 && extra.length === 0) continue;
        await db.batch([...stmts, ...extra]);
        if (isAuto) {
          // 只有真正提交了 auto 批次才算重建成功；retry 后 already_current 不会重复计
          replacedStageIds = [...new Set([...replacedStageIds, ...pendingStageIds])];
          opts?.onAutoGenerated?.();
        }
        extra = [];
      }
      if (extra.length > 0) await db.batch(extra);
      // 重建完成后再解析伤停快照：旧场次已删，但 injury 行还在，按首次快照的 (team, season)
      // 取 id；调用方用它入队 stage scan（scan 再与提交后的当前实体取并集）。
      const stages: ReplacedStage[] = [];
      for (const stageId of replacedStageIds) {
        let injuryIds: number[] = [];
        try {
          injuryIds = await injuryIdsForEntities(db, snapshots.get(stageId) ?? []);
        } catch (err) {
          console.warn("injury snapshot resolve failed（不阻断后续处理）", { stageId, error: errText(err) });
        }
        stages.push({ stageId, injuryIds });
      }
      return { stageIds: replacedStageIds, stages };
    } catch (e) {
      // 语义冲突（下游已开打需换人）不是「补跑没跑完」，不能靠重试或降级糊过去：
      // 立刻交给调用方（scoring 回滚终场写入并清标记）
      if (e instanceof AdvancerError) throw e;
      lastError = e;
    }
  }
  throw lastError ?? new Error("后续处理失败");
}

async function recordFollowUpFailure(db: D1Database, stageId: number, e: unknown): Promise<void> {
  await db
    .prepare("UPDATE rebuild_pending SET attempts = attempts + 1, last_error = ? WHERE stage_id = ?")
    .bind(errText(e).slice(0, 500), stageId)
    .run()
    .catch(() => {});
}

/**
 * 六触发点的统一写入口：主写入 + 标记同批 → 后续处理（重试一次）→ 销账。
 *
 * 返回值表达「后续处理是否跑完」，并在确实重建了下游时携带 replacedStageIds：
 *   followUpOk=false → 已降级（标记留库，cron 兜底）；报分接口据此回 standingsPending。
 * AdvancerError 原样抛出：调用方回滚主写入，并把标记一并删掉（没有欠账）。
 */
export async function runStageRebuildGuard(
  db: D1Database,
  mark: PendingRebuildMark,
  writeStmts: D1PreparedStatement[],
  opts?: {
    firstBatchExtra?: D1PreparedStatement[];
    onAutoGenerated?: () => void;
    autoFill?: AutoFillBuilder;
    autoBatchExtra?: AutoBatchExtra;
    actorUserId?: number | null;
  }
): Promise<RebuildGuardResult> {
  // 1) 主写入与标记同批：要么一起生效，要么一起不生效——不能出现「改了榜的输入已落库、
  //    却没人记得要重算」的静默状态（193 事故就是这样丢的）
  await db.batch([...writeStmts, pendingMarkStmt(db, mark)]);

  // 2) 后续处理
  let followed: FollowUpResult = { stageIds: [], stages: [] };
  try {
    followed = await runStageFollowUp(db, mark, opts);
  } catch (e) {
    if (e instanceof AdvancerError) throw e;
    const msg = errText(e);
    await recordFollowUpFailure(db, mark.stageId, e);
    return { followUpOk: false, error: msg };
  }

  // 3) 销账：后续处理全部成功之后单独一批删除。销账失败不影响结果（重算幂等，cron 还会再补一次），
  //    只把原因记在标记上，便于管理端体检看到「处理已跑完、账没销掉」
  try {
    await db.batch([pendingClearStmt(db, mark.stageId)]);
  } catch (e) {
    await db
      .prepare("UPDATE rebuild_pending SET last_error = ? WHERE stage_id = ?")
      .bind(`销账失败：${errText(e)}`.slice(0, 500), mark.stageId)
      .run()
      .catch(() => {});
  }
  // 4) 重建阶段的重算交给分片 scan：每个阶段一条，带删除前快照；入队失败只记日志。
  if (followed.stages.length > 0) {
    await enqueueStageInjuryScans({ DB: db }, followed.stages, {
      trigger: "bracket_change",
      actorUserId: opts?.actorUserId ?? null,
      readModelQueries: [`rebuild=toplists&tid=${mark.tournamentId}`],
    });
  }
  // 字段只在确实重建过下游时出现：非报分链 / 首次生成保持原有结果形状
  return followed.stageIds.length > 0
    ? {
        followUpOk: true,
        replacedStageIds: followed.stageIds,
        replacedStages: followed.stages,
      }
    : { followUpOk: true };
}

/** 未传 limit 的历史调用一次扫一批；cron-task 每轮显式传 limit 分片。 */
const REBUILD_HEAL_SCAN_LIMIT = 100;

/**
 * cron 兜底：把 rebuild_pending 里的欠账按阶段补跑干净。
 * 按 stage_id 游标分片：只处理 afterStageId 之后的 limit 条，lastStageId 是本批最后一条
 * 「尝试过」的行（失败也算），调用方据此续跑并保证一条坏行不会卡死整条链。
 * 单行失败只记 attempts/last_error 并继续下一行；整体吞异常记日志（cron 没有重试，
 * 一次网络抖动不该把这次调度记成失败——与 runRosterSync 等任务同口径）。
 */
export async function healPendingRebuilds(
  env: { DB: D1Database },
  opts?: {
    autoFill?: AutoFillBuilder;
    logger?: (message: string) => void;
    afterStageId?: number;
    limit?: number;
  }
): Promise<{ healed: number; failed: number; attempted: number; lastStageId: number | null }> {
  const log = opts?.logger ?? ((m: string) => console.log(m));
  const result = { healed: 0, failed: 0, attempted: 0, lastStageId: null as number | null };
  try {
    const rows = await env.DB.prepare(
      `SELECT stage_id, tournament_id, source FROM rebuild_pending
       WHERE stage_id > ? ORDER BY stage_id LIMIT ?`
    )
      .bind(opts?.afterStageId ?? 0, opts?.limit ?? REBUILD_HEAL_SCAN_LIMIT)
      .all<{ stage_id: number; tournament_id: number; source: string }>();
    for (const r of rows.results ?? []) {
      const mark: PendingRebuildMark = {
        stageId: r.stage_id,
        tournamentId: r.tournament_id,
        source: r.source as RebuildSource,
      };
      result.attempted++;
      result.lastStageId = r.stage_id;
      try {
        const followed = await runStageFollowUp(env.DB, mark, { autoFill: opts?.autoFill });
        if (followed.stages.length > 0) {
          await enqueueStageInjuryScans(env, followed.stages, {
            trigger: "bracket_change",
            actorUserId: null,
            readModelQueries: [`rebuild=toplists&tid=${mark.tournamentId}`],
          });
        }
        await env.DB.batch([pendingClearStmt(env.DB, mark.stageId)]);
        result.healed++;
      } catch (e) {
        await recordFollowUpFailure(env.DB, mark.stageId, e);
        result.failed++;
        log(`[rebuild-heal] 阶段 ${mark.stageId}（${mark.source}）补跑失败：${errText(e)}`);
      }
    }
  } catch (e) {
    log(`[rebuild-heal] 欠账扫描失败：${errText(e)}`);
  }
  return result;
}

// ---------- 管理端体检 ----------

export interface PendingRebuildRow {
  stageId: number;
  stageName: string | null;
  source: string;
  createdAt: string;
  attempts: number;
  lastError: string | null;
}

export async function listPendingRebuilds(
  db: D1Database,
  tournamentId: number
): Promise<PendingRebuildRow[]> {
  const res = await db
    .prepare(
      `SELECT p.stage_id AS stageId, s.name AS stageName, p.source, p.created_at AS createdAt,
              p.attempts, p.last_error AS lastError
       FROM rebuild_pending p LEFT JOIN stage s ON s.id = p.stage_id
       WHERE p.tournament_id = ?
       ORDER BY p.created_at, p.stage_id`
    )
    .bind(tournamentId)
    .all<PendingRebuildRow>();
  return res.results ?? [];
}

export interface StandingsMismatchRow {
  stageId: number;
  stageName: string | null;
  entryId: number;
  teamName: string | null;
  played: number;
  expected: number;
  carriedPlayed: number;
}

/**
 * 对账软信号：榜上的 played 应等于「本阶段完赛场次 + 带入基数」。
 * 镜像 computeStageStandings 的跳过规则——只数「两边都在该阶段榜上」的完赛场次，
 * 否则 scope 取人/沿用旧行等边界会变成假阳性（精确等式的意义就在这）。
 */
export async function findStandingsMismatches(
  db: D1Database,
  tournamentId: number
): Promise<StandingsMismatchRow[]> {
  const res = await db
    .prepare(
      `WITH pairs AS (
         SELECT m.stage_id, m.home_entry_id AS home, m.away_entry_id AS away
         FROM match m
         WHERE m.status = 'finished' AND m.home_entry_id IS NOT NULL AND m.away_entry_id IS NOT NULL
       ),
       counted AS (
         SELECT stage_id, entry_id, COUNT(*) AS n FROM (
           SELECT p.stage_id, p.home AS entry_id FROM pairs p
           WHERE EXISTS (SELECT 1 FROM standing rh WHERE rh.stage_id = p.stage_id AND rh.entry_id = p.home)
             AND EXISTS (SELECT 1 FROM standing ra WHERE ra.stage_id = p.stage_id AND ra.entry_id = p.away)
           UNION ALL
           SELECT p.stage_id, p.away FROM pairs p
           WHERE EXISTS (SELECT 1 FROM standing rh WHERE rh.stage_id = p.stage_id AND rh.entry_id = p.home)
             AND EXISTS (SELECT 1 FROM standing ra WHERE ra.stage_id = p.stage_id AND ra.entry_id = p.away)
         ) GROUP BY stage_id, entry_id
       )
       SELECT s.id AS stageId, s.name AS stageName, x.entry_id AS entryId, tm.name AS teamName,
              x.played AS played, x.carried_played AS carriedPlayed,
              COALESCE(c.n, 0) + x.carried_played AS expected
       FROM standing x
       JOIN stage s ON s.id = x.stage_id
       JOIN entry e ON e.id = x.entry_id
       LEFT JOIN team tm ON tm.id = e.team_id
       LEFT JOIN counted c ON c.stage_id = x.stage_id AND c.entry_id = x.entry_id
       WHERE s.tournament_id = ? AND s.kind != 'elim'
         AND x.played != COALESCE(c.n, 0) + x.carried_played
       ORDER BY s.sort_order, x.entry_id`
    )
    .bind(tournamentId)
    .all<StandingsMismatchRow>();
  return res.results ?? [];
}
