import type { InjuryTrigger } from "../../shared/types";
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

/** 单个 matches scan 的载荷控制在 200 个 match id；超出就拆成多条 scan。 */
const MATCH_IDS_PER_SCAN = 200;

type ScanEnv = Pick<Bindings, "DB">;

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * 开球/赛季排期类入口（T6b2）：写入提交后只入队 matches scope 的 scan，
 * 不再在请求路径内联重算或直接入队读模型。入队失败只记日志，写操作照常返回。
 */
export async function enqueueMatchesInjuryScans(
  env: ScanEnv,
  input: {
    matchIds: number[];
    trigger: InjuryTrigger;
    actorUserId?: number | null;
    readModelQueries: string[];
  },
): Promise<void> {
  const ids = [...new Set(input.matchIds.filter((id) => Number.isInteger(id) && id > 0))].sort(
    (a, b) => a - b,
  );
  for (let i = 0; i < ids.length; i += MATCH_IDS_PER_SCAN) {
    try {
      await enqueueInjuryRecalcScan(env, {
        scope: "matches",
        generation: 0,
        trigger: input.trigger,
        actorUserId: input.actorUserId ?? null,
        matchIds: ids.slice(i, i + MATCH_IDS_PER_SCAN),
        readModelQueries: input.readModelQueries,
      });
    } catch (err) {
      console.error("injury scan enqueue failed:", errorMessage(err));
    }
  }
}

/** 归档/删除赛事：tournament scope，删除前的 injury 快照显式带上，scan 再与当前实体取并集。 */
export async function enqueueTournamentInjuryScan(
  env: ScanEnv,
  input: {
    tournamentId: number;
    trigger: InjuryTrigger;
    actorUserId?: number | null;
    injuryIds?: number[];
    readModelQueries: string[];
  },
): Promise<void> {
  try {
    await enqueueInjuryRecalcScan(env, {
      scope: "tournament",
      generation: 0,
      trigger: input.trigger,
      actorUserId: input.actorUserId ?? null,
      tournamentId: input.tournamentId,
      injuryIds: input.injuryIds ?? [],
      readModelQueries: input.readModelQueries,
    });
  } catch (err) {
    console.error("injury scan enqueue failed:", errorMessage(err));
  }
}

/** 重建守卫：每个被重建的下游阶段一条 stage scan，快照里的 injury id 随 payload 带上。 */
export async function enqueueStageInjuryScans(
  env: ScanEnv,
  stages: Array<{ stageId: number; injuryIds?: number[] }>,
  input: {
    trigger: InjuryTrigger;
    actorUserId?: number | null;
    readModelQueries: string[];
  },
): Promise<void> {
  for (const stage of stages) {
    try {
      await enqueueInjuryRecalcScan(env, {
        scope: "stage",
        generation: 0,
        trigger: input.trigger,
        actorUserId: input.actorUserId ?? null,
        stageId: stage.stageId,
        injuryIds: stage.injuryIds ?? [],
        readModelQueries: input.readModelQueries,
      });
    } catch (err) {
      console.error("injury scan enqueue failed:", errorMessage(err));
    }
  }
}
