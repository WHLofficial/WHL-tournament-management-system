/**
 * cron-task 执行器：整点 cron 拆出来的子任务在 JobRunnerDO 里逐个跑。
 *
 * 每个任务自带 D1 查询预算，超预算由 budget.assert() 抛错，让该行 background_job 记 failed，
 * 而不是把半截写入当成功。freeze 的 finally（§13.6 legacy 闸门 + 伤停 sweep 入队）刻意
 * 绕开预算、直接用原始 env.DB：它是「冻结失败也要跑」的收尾，不能因预算耗尽而一起丢掉。
 *
 * roster/history/heal/recover 在后续任务接入；在那之前坏载荷之外的合法载荷一律抛错，
 * 让该行 failed 而不是静默跳过（parseCronTask 已经保证坏载荷在入口就抛）。
 */
import type { Bindings } from "../env";
import { parseCronTask } from "./cron-tasks";
import { budgetedD1 } from "./db-budget";
import { freezeClosedSeasonInjuries } from "./injuryLifecycle";
import { enqueueReadModelRebuildSafe } from "./read-model";
import { enqueueInjuryRecalcScan } from "./injury-recalc";
import { syncClubSeasonFromApi } from "./seasonSync";
import { runAccountMirror } from "./accountMirror";

const ACTIVE_READ_MODEL = "rebuild=active&kinds=standings,toplists,stats";
const TOPLISTS_READ_MODEL = "rebuild=active&kinds=toplists";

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
    case "history":
    case "heal":
    case "recover":
      throw new Error(`cron task not implemented yet: ${task.task}`);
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
    await enqueueReadModelRebuildSafe({ ...env, DB: db }, TOPLISTS_READ_MODEL);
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
      readModelQueries: [ACTIVE_READ_MODEL],
    });
  } catch (err) {
    console.error("cron_freeze_finally_failed", errText(err));
  }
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
