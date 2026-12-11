import type { Bindings } from "../env";
import { updateInjuryCurrentTeam } from "./injuryLifecycle";
import { enqueueInjuryRecalcScan } from "./injury-recalc";

/**
 * 名册同步后的伤停入口（T6a）：先把未冻结登记的 current_team 对到球员最新开放窗口，
 * 再入队 players scope 的分片扫描；重算与读模型都交给 scan/chunk 后台任务。
 *
 * 名册同步是接口请求路径，这里只允许一次 UPDATE batch + 一次入队，禁止内联重算。
 * 入队失败不能让整次同步失败：扫描的兜底是下一轮 cron sweep。
 */
export async function afterRosterSyncScan(
  env: Bindings,
  touchedPlayerIds: number[],
  opts: { actorUserId?: number | null; dryRun?: boolean } = {},
): Promise<void> {
  if (opts.dryRun === true) return;
  const playerIds = [...new Set(touchedPlayerIds.filter(Number.isInteger))];
  if (playerIds.length === 0) return;
  try {
    await updateInjuryCurrentTeam(env.DB, playerIds, { reason: "roster_sync" });
    await enqueueInjuryRecalcScan(env, {
      scope: "players",
      generation: 0,
      trigger: "player_transfer",
      actorUserId: opts.actorUserId ?? null,
      playerIds,
      readModelQueries: ["rebuild=active&kinds=toplists,stats"],
    });
  } catch (err) {
    console.warn("injury_transfer_scan_failed", {
      players: playerIds.length,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
