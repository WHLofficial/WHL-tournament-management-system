import type { Bindings } from "../env";
import { runRosterSync } from "./clubRoster";
import { runHistoryBackfill } from "./playerHistory";
import { runAccountMirror } from "./accountMirror";
import { healPendingRebuilds } from "./rebuild-guard";
import { recoverScheduleJobs } from "./schedule-jobs";
import { freezeClosedSeasonInjuries } from "./injuryLifecycle";
import { buildAutoFillPlan } from "../routes/admin/schedule";
import { enqueueReadModelRebuildSafe } from "./read-model";
import { enqueueInjuryRecalcScan } from "./injury-recalc";
import { syncClubSeasonFromApi } from "./seasonSync";

const ACTIVE_READ_MODEL = "rebuild=active&kinds=standings,toplists,stats";

// 名册对账成功才回填履历：失败的那一轮库可能只写了一半，拿它当「已观察到的归属」会写错履历。
// 回填的 skip 是本轮 syncRosters 动过的人，他们已经在同步路径里用 observed 重建过。
async function syncRosterThenBackfill(env: Bindings): Promise<void> {
  const sync = await runRosterSync(env);
  if (!sync.ok) return;
  try {
    const r = await runHistoryBackfill(env, { skip: new Set(sync.touchedPlayerIds) });
    console.log(
      `[player-history] 回填 ${r.attempted} 人：成功 ${r.succeeded}、失败 ${r.failed}、跳过 ${r.skipped}`
    );
  } catch (e) {
    // 回填是补齐历史，失败不影响本轮名册对账结果，下一轮 cron 会重试（标记仍为 NULL）
    console.error(`[player-history] 回填失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 整点任务的完整流程。这个函数只允许在 JobRunnerDO 里跑：
 * scheduled 只负责写一行 `cron-hourly`，请求/cron invocation 不再承担这些重活。
 *
 * 顺序约束：
 * - 先冻结已关闭赛季，再 sync；冻结决定展示队，先生效后跑就晚了。
 * - 伤停 sweep 只入队 injury-recalc 分片扫描；sync 与扫描都结束后读模型由 scan 的
 *   terminal state 统一入队，请求/cron 不再直接重建。
 * - accountMirror/heal/recover 与 sync/sweep 并发，互不依赖。
 */
export async function runHourlyCron(env: Bindings): Promise<void> {
  const frozen = freezeClosedSeasonInjuries(env.DB).catch((err) => {
    console.warn("injury_freeze_failed", err);
  });

  const sync = frozen
    .then(() => syncRosterThenBackfill(env))
    .catch((err) => console.error("cron_sync_failed", err));

  const account = runAccountMirror(env);
  const heal = healPendingRebuilds(env, { autoFill: buildAutoFillPlan });
  const recover = recoverScheduleJobs(env);
  // 赛季跟随 Club：失败只记日志，不阻塞名册同步/读模型重建；下一小时整点会重试。
  const season = syncClubSeasonFromApi(env).catch((err) => {
    console.warn("season_sync_failed", err);
  });

  const sweep = frozen
    .then(async () => {
      // §13.6 部署闸门：存量自动登记回填归零前，cron 不得先按新口径重算。
      // 手动登记（auto_expand=0）不参与 sweep，不因缺 out_days 阻塞全局 cron。
      try {
        const legacy = await env.DB.prepare(
          "SELECT 1 AS x FROM injury WHERE legacy_lifecycle = 1 AND auto_expand = 1 LIMIT 1"
        ).first<{ x: number }>();
        if (legacy) {
          console.warn("injury_sweep_skipped_legacy_backfill_pending");
          await enqueueReadModelRebuildSafe(env, ACTIVE_READ_MODEL);
          return;
        }
      } catch (err) {
        console.warn("injury_sweep_legacy_gate_failed", err);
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
    })
    .catch((err) => console.error("cron_sweep_failed", errText(err)));

  await Promise.allSettled([sync, sweep, account, heal, recover, season]);
}
