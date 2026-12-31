/**
 * cron-task 执行器：整点 cron 拆出来的子任务在 JobRunnerDO 里逐个跑。
 *
 * 每个任务自带 D1 查询预算，超预算由 budget.assert() 抛错，让该行 background_job 记 failed，
 * 而不是把半截写入当成功。freeze 的 finally（§13.6 legacy 闸门 + 伤停 sweep 入队）刻意
 * 绕开预算、直接用原始 env.DB：它是「冻结失败也要跑」的收尾，不能因预算耗尽而一起丢掉。
 *
 * 整点是固定触发，不等于数据一定变了：freeze 只在真的冻结到伤停、roster 只在名册有榜单
 * 相关变化时才入队 toplists 重建，没变化就不烧 D1；history 链与服务端兜底分支照旧。
 *
 * roster/history/heal/recover 是「分片 + 游标」的链：每个 job 只跑一片，跑满就用
 * lastId/lastStageId 入队下一片；partial 批（deadline 截断、人数不够）停在原地等下一小时，
 * 绝不能跳过没执行的人。后继 payload 一律走 buildCronTaskPayload，键序固定，pending 去重
 * 才不会被两种写法排成两行。
 */
import type { Bindings } from "../env";
import { buildCronTaskPayload, parseCronTask } from "./cron-tasks";
import type { CronTask } from "./cron-tasks";
import { budgetedD1 } from "./db-budget";
import { freezeClosedSeasonInjuries } from "./injuryLifecycle";
import { enqueueReadModelRebuildSafe } from "./read-model";
import { enqueueInjuryRecalcScan } from "./injury-recalc";
import { syncClubSeasonFromApi } from "./seasonSync";
import { runAccountMirror } from "./accountMirror";
import { enqueueBackgroundJob } from "./background-jobs";
import { runRosterSync } from "./clubRoster";
import type { SyncSummary } from "./clubRoster";
import { runHistoryBackfill } from "./playerHistory";
import { healPendingRebuilds } from "./rebuild-guard";
import { recoverScheduleJobs } from "./schedule-jobs";
// 下一阶段首轮生成器住在 routes，heal 以参数注入（同 rebuild-guard 的依赖方向）。
import { buildAutoFillPlan } from "../routes/admin/schedule";

const ACTIVE_READ_MODEL = "rebuild=active&kinds=standings,toplists,stats";
const TOPLISTS_READ_MODEL = "rebuild=active&kinds=toplists";
/** cron-tasks 的 HISTORY_CHUNKS=5，chunk 0..4；最后一片跑完不再续跑。 */
const LAST_HISTORY_CHUNK = 4;

type HistoryTask = Extract<CronTask, { task: "history" }>;
type HealTask = Extract<CronTask, { task: "heal" }>;
type RecoverTask = Extract<CronTask, { task: "recover" }>;

export async function runCronTaskJob(env: Bindings, payload: string): Promise<void> {
  const task = parseCronTask(payload);
  switch (task.task) {
    case "freeze":
      return runFreeze(env);
    case "season":
      return runSeason(env);
    case "account":
      return runAccount(env);
    case "roster":
      return runRoster(env);
    case "history":
      return runHistory(env, task);
    case "heal":
      return runHeal(env, task);
    case "recover":
      return runRecover(env, task);
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function runFreeze(env: Bindings): Promise<void> {
  const budget = budgetedD1(env.DB, 20);
  const db = budget.db;
  try {
    const frozen = await freezeClosedSeasonInjuries(db);
    // 没冻结到任何伤停 = 公开小组状态/榜单口径不变，没必要整点重建 toplists。
    if (frozen > 0) {
      await enqueueReadModelRebuildSafe({ ...env, DB: db }, TOPLISTS_READ_MODEL);
    }
    console.log(`cron_task task=freeze frozen=${frozen} used=${budget.used()}`);
  } finally {
    // 收尾不依赖冻结成功与否；budget.assert() 必须留在 finally 之后，
    // 否则超预算会在收尾前抛错，sweep 入队被跳过。
    await runFreezeFinally(env);
  }
  budget.assert();
}

/**
 * freeze 的收尾：§13.6 legacy 回填闸门 + 伤停 sweep 入队。
 * 用原始 env.DB，不走预算代理；任何异常只记日志，不把已完成的冻结变成 failed。
 */
async function runFreezeFinally(env: Bindings): Promise<void> {
  try {
    let legacy: { x: number } | null;
    try {
      // 存量自动登记回填归零前，cron 不得先按新口径重算。
      // 手动登记（auto_expand=0）不参与 sweep，不因缺 out_days 阻塞全局 cron。
      legacy = await env.DB.prepare(
        "SELECT 1 AS x FROM injury WHERE legacy_lifecycle = 1 AND auto_expand = 1 LIMIT 1"
      ).first<{ x: number }>();
    } catch (err) {
      console.warn("injury_sweep_legacy_gate_failed", err);
      return;
    }
    if (legacy) {
      console.warn("injury_sweep_skipped_legacy_backfill_pending");
      await enqueueReadModelRebuildSafe(env, ACTIVE_READ_MODEL);
      return;
    }
    if (env.INJURY_RECALC_ENABLED === "false") {
      console.warn("injury_sweep_skipped_disabled");
      await enqueueReadModelRebuildSafe(env, ACTIVE_READ_MODEL);
      return;
    }
    await enqueueInjuryRecalcScan(env, {
      scope: "sweep",
      scopeKey: "hour",
      generation: 0,
      trigger: "cron",
      actorUserId: null,
      // 伤停重算只写 injury* 表，公开 standings/toplists/stats/matches 不读它们；
      // feed 变更由 chunk 的 enqueueFeedForChanges 按需触发，正常 sweep 不再顺带重建 active。
      readModelQueries: [],
    });
  } catch (err) {
    console.error("cron_freeze_finally_failed", errText(err));
  }
}

/**
 * 名册同步是否动了榜单可见的内容：现役归属（新增/换队/开窗/关窗/离队）或球员姓名。
 * 只改号码（renumbered）或计划关窗数（stale）不改变榜单输出，不该触发重建。
 */
function rosterAffectsToplists(s: SyncSummary | null): boolean {
  return (
    !!s &&
    (s.inserted > 0 ||
      s.teamMoved > 0 ||
      s.renamed > 0 ||
      s.closed > 0 ||
      s.opened > 0 ||
      s.departed > 0)
  );
}

async function runSeason(env: Bindings): Promise<void> {
  // 未配置俱乐部基址 = 整体跳过，连预算代理都不用建。
  if (!(env.CLUB_API_BASE ?? "").trim()) return;
  const budget = budgetedD1(env.DB, 28);
  await syncClubSeasonFromApi({ ...env, DB: budget.db });
  budget.assert();
}

async function runAccount(env: Bindings): Promise<void> {
  const budget = budgetedD1(env.DB, 10);
  await runAccountMirror({ ...env, DB: budget.db });
  budget.assert();
}

async function runRoster(env: Bindings): Promise<void> {
  // 未配置俱乐部基址 = 整体跳过，连预算代理都不用建。
  if (!(env.CLUB_API_BASE ?? "").trim()) return;
  const budget = budgetedD1(env.DB, 28);
  const sync = await runRosterSync({ ...env, DB: budget.db });
  // 失败的那一轮库可能只写了一半：不开 history 链，也不按半截状态重建读模型。
  if (!sync.ok) throw new Error("roster sync failed");
  // 伤停归属跟随与 players 分片扫描在 runRosterSync 内部（afterRosterSyncScan），这里不重复入队。
  // 名册快照每次都全量对账，但只有榜单可见字段真的变了才需要重建 toplists。
  if (rosterAffectsToplists(sync.summary)) {
    await enqueueReadModelRebuildSafe({ ...env, DB: budget.db }, TOPLISTS_READ_MODEL);
  }
  await enqueueBackgroundJob(
    budget.db,
    "cron-task",
    buildCronTaskPayload({ task: "history", afterId: 0, chunk: 0 })
  );
  budget.assert();
}

async function runHistory(env: Bindings, task: HistoryTask): Promise<void> {
  const budget = budgetedD1(env.DB, 28);
  const r = await runHistoryBackfill(
    { ...env, DB: budget.db },
    { afterId: task.afterId, limit: 8, deadlineMs: 20_000 }
  );
  // 只有整批 8 人都被尝试过才推进游标：deadline 截断（lastId=null）或人数不够都停在原地，
  // 下一小时从同一游标重来，绝不跳过没执行的人。失败的人也算尝试过，不会让链卡在同一人上。
  if (r.attempted === 8 && r.lastId !== null && task.chunk < LAST_HISTORY_CHUNK) {
    await enqueueBackgroundJob(
      budget.db,
      "cron-task",
      buildCronTaskPayload({ task: "history", afterId: r.lastId, chunk: task.chunk + 1 })
    );
  }
  budget.assert();
}

async function runHeal(env: Bindings, task: HealTask): Promise<void> {
  const budget = budgetedD1(env.DB, 20);
  const r = await healPendingRebuilds(
    { ...env, DB: budget.db },
    { afterStageId: task.afterStageId, limit: 1, autoFill: buildAutoFillPlan }
  );
  // 单行失败也算尝试过（lastStageId 已推进），坏行不会卡死整条链；空批才停。
  if (r.attempted === 1 && r.lastStageId !== null) {
    await enqueueBackgroundJob(
      budget.db,
      "cron-task",
      buildCronTaskPayload({ task: "heal", afterStageId: r.lastStageId })
    );
  }
  budget.assert();
}

async function runRecover(env: Bindings, task: RecoverTask): Promise<void> {
  const budget = budgetedD1(env.DB, 10);
  const r = await recoverScheduleJobs(
    { ...env, DB: budget.db },
    { afterId: task.afterId, limit: 3 }
  );
  // 不满 3 条说明已扫描到底；lastId 是本批最后一条尝试过的行，单行失败不卡链。
  if (r.attempted === 3 && r.lastId !== null) {
    await enqueueBackgroundJob(
      budget.db,
      "cron-task",
      buildCronTaskPayload({ task: "recover", afterId: r.lastId })
    );
  }
  budget.assert();
}
