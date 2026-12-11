import type { InjuryTrigger, RecalcOptions } from "../../shared/types";
import {
  freezeSeasonEndInjuries,
  recalcInjuryLifecycle,
  updateInjuryCurrentTeam,
} from "./injuryLifecycle";

/**
 * 请求内触发点（spec 2026-12-05 §9.2）：赛程写成功后按「受影响的 (teamId, seasonId)」
 * 找自动登记，逐条走 recalcInjuryLifecycle。
 *
 * 约定：
 * - 不抛异常。伤停是派生数据，赛程是事实源——快照/重算失败只记日志，赛程照常返回 200，
 *   下一轮 cron 的 sweepInjuryLifecycle 收敛（§9.4）。
 * - 用比赛找队伍，不用缺阵行反查：新赛程还没有缺阵行，反查会漏。
 * - 同一条登记在一次触发里只重算一次（Set 去重）；最多 50 条 / 1500ms，超出记 deferred。
 * - 删除类入口先快照（snapshotStageEntities 等），但快照失败不阻断删除。
 */

export interface EntityKey {
  teamId: number;
  seasonId: number;
}

export interface TriggerRunResult {
  /** 命中的自动登记条数（去重后）。 */
  injuries: number;
  /** 实际完成重算的条数（含服务内部报错但被捕获的）。 */
  processed: number;
  /** 重算抛异常的条数。 */
  failed: number;
  /** 因预算/上限没跑的条数，交给 cron。 */
  deferred: number;
  /** 解析不出 (teamId, seasonId) 的比赛/实体数。 */
  unresolved: number;
}

const MAX_INJURIES_PER_TRIGGER = 50;
const DEFAULT_TRIGGER_BUDGET_MS = 1500;
/** 每条查询带上限；id 走 json_each 一个参数，不受 D1 的 100 个绑定参数上限约束。 */
const MATCH_IDS_PER_QUERY = 200;

const EMPTY_RESULT: TriggerRunResult = {
  injuries: 0,
  processed: 0,
  failed: 0,
  deferred: 0,
  unresolved: 0,
};

interface MatchEntityRow {
  match_id: number;
  home_team_id: number | null;
  away_team_id: number | null;
  season_id: number | null;
}

/** 比赛 → 主客队 + 赛季（stage_round_window → round_window.season_id），不猜 kind/stream。 */
function matchEntitySql(where: string): string {
  return `SELECT m.id AS match_id,
                 eh.team_id AS home_team_id,
                 ea.team_id AS away_team_id,
                 rw.season_id AS season_id
            FROM match m
            LEFT JOIN entry eh ON eh.id = m.home_entry_id
            LEFT JOIN entry ea ON ea.id = m.away_entry_id
            LEFT JOIN stage_round_window srw
                   ON srw.stage_id = m.stage_id
                  AND srw.stage_round = m.round
                  AND srw.leg = COALESCE(m.leg, 0)
            LEFT JOIN round_window rw ON rw.id = srw.window_id
           WHERE ${where}`;
}

function keysOfRows(rows: MatchEntityRow[], unresolvedRef: { count: number }): EntityKey[] {
  const keys: EntityKey[] = [];
  for (const row of rows) {
    const seasonId = row.season_id ?? null;
    if (seasonId == null) {
      unresolvedRef.count += 1;
      continue;
    }
    if (row.home_team_id != null) keys.push({ teamId: row.home_team_id, seasonId });
    if (row.away_team_id != null) keys.push({ teamId: row.away_team_id, seasonId });
  }
  return keys;
}

export async function entityKeysForMatchIds(
  db: D1Database,
  matchIds: number[],
  unresolvedRef: { count: number } = { count: 0 },
): Promise<EntityKey[]> {
  const ids = [...new Set(matchIds.filter((id) => Number.isFinite(id)))];
  const keys: EntityKey[] = [];
  for (let i = 0; i < ids.length; i += MATCH_IDS_PER_QUERY) {
    const chunk = ids.slice(i, i + MATCH_IDS_PER_QUERY);
    const rows = await db
      .prepare(matchEntitySql("m.id IN (SELECT value FROM json_each(?))"))
      .bind(JSON.stringify(chunk))
      .all<MatchEntityRow>();
    keys.push(...keysOfRows(rows.results ?? [], unresolvedRef));
  }
  return keys;
}

export async function entityKeysForStage(
  db: D1Database,
  stageId: number,
  unresolvedRef: { count: number } = { count: 0 },
): Promise<EntityKey[]> {
  const rows = await db
    .prepare(matchEntitySql("m.stage_id = ?"))
    .bind(stageId)
    .all<MatchEntityRow>();
  return keysOfRows(rows.results ?? [], unresolvedRef);
}

/** 删除/重建前快照阶段实体（§9.2）：解析不出赛季的实体只记日志，不阻断赛程写入。 */
export async function snapshotStageEntities(
  db: D1Database,
  stageId: number,
): Promise<EntityKey[]> {
  const unresolved = { count: 0 };
  try {
    const keys = await entityKeysForStage(db, stageId, unresolved);
    if (unresolved.count > 0) {
      console.warn(
        `[injury] snapshot stage=${stageId} 有 ${unresolved.count} 场比赛解析不出赛季，已跳过（cron 兜底）`,
      );
    }
    return dedupeKeys(keys);
  } catch (err) {
    console.error(`[injury] snapshot stage=${stageId} 失败（不阻断赛程）`, err);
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

/**
 * (teamId, seasonId) → 该赛季所有自动登记 id（§9.2 第 2 步）。
 * 一次 json_each 展开全部实体键：cron 兜底最多 40 个键，逐键查询会吃掉单请求预算。
 */
export async function injuryIdsForEntities(db: D1Database, keys: EntityKey[]): Promise<number[]> {
  if (keys.length === 0) return [];
  const rows = await db
    .prepare(
      `SELECT DISTINCT i.id
         FROM injury i
         JOIN json_each(?) key
        WHERE i.auto_expand = 1
          AND i.calendar_season_id = CAST(json_extract(key.value, '$.seasonId') AS INTEGER)
          AND (i.team_id = CAST(json_extract(key.value, '$.teamId') AS INTEGER)
               OR i.current_team_id = CAST(json_extract(key.value, '$.teamId') AS INTEGER))
        ORDER BY i.id`,
    )
    .bind(JSON.stringify(keys.map((key) => ({ teamId: key.teamId, seasonId: key.seasonId }))))
    .all<{ id: number }>();
  return (rows.results ?? []).map((row) => row.id);
}

async function runRecalc(
  db: D1Database,
  injuryIds: number[],
  trigger: InjuryTrigger,
  opts: RecalcOptions,
): Promise<TriggerRunResult> {
  const limited = injuryIds.slice(0, MAX_INJURIES_PER_TRIGGER);
  const overflow = injuryIds.length - limited.length;
  const budget = opts.budgetMs ?? DEFAULT_TRIGGER_BUDGET_MS;
  const started = Date.now();
  const now = new Date().toISOString();
  let processed = 0;
  let failed = 0;
  let deferred = overflow;
  for (let i = 0; i < limited.length; i += 1) {
    if (Date.now() - started > budget) {
      deferred += limited.length - i;
      break;
    }
    const id = limited[i];
    try {
      // 单条内部预算放开：请求内预算由这里统一控制，避免服务再截断造成半截结果
      const outcome = await recalcInjuryLifecycle(db, id, trigger, now, {
        ...opts,
        budgetMs: Number.POSITIVE_INFINITY,
      });
      processed += 1;
      if (!outcome.ok) {
        console.warn(`[injury] recalc skip injuryId=${id} trigger=${trigger} code=${outcome.code}`);
      }
    } catch (err) {
      failed += 1;
      console.error(`[injury] recalc failed injuryId=${id} trigger=${trigger}`, err);
    }
  }
  if (deferred > 0) {
    console.warn(`[injury] recalc deferred ${deferred} injury(ies) trigger=${trigger}（由 cron 收敛）`);
  }
  return { ...EMPTY_RESULT, injuries: injuryIds.length, processed, failed, deferred };
}

/** 按比赛重算（新增/改期/删除/开球时刻变更，§9.1 #4 #14 #13 #12 #15）。 */
export async function recalcInjuriesForMatches(
  db: D1Database,
  matchIds: number[],
  trigger: InjuryTrigger,
  opts: RecalcOptions = {},
): Promise<TriggerRunResult> {
  if (matchIds.length === 0) return { ...EMPTY_RESULT };
  try {
    const unresolved = { count: 0 };
    const keys = dedupeKeys(await entityKeysForMatchIds(db, matchIds, unresolved));
    if (unresolved.count > 0) {
      console.warn(
        `[injury] trigger=${trigger} 有 ${unresolved.count} 场比赛解析不出赛季，已跳过（cron 兜底）`,
      );
    }
    const ids = await injuryIdsForEntities(db, keys);
    const result = await runRecalc(db, ids, trigger, opts);
    return { ...result, unresolved: unresolved.count };
  } catch (err) {
    console.error(`[injury] trigger=${trigger} 失败（不阻断赛程）`, err);
    return { ...EMPTY_RESULT };
  }
}

/**
 * 按阶段重算（生成/清空/重建/结构变更，§9.1 #3 #5 #6 #8 #8b #9 #10）：
 * 当前阶段所有比赛 + 传入的删除前快照合并去重。
 */
export async function recalcInjuriesForStage(
  db: D1Database,
  stageId: number,
  trigger: InjuryTrigger,
  snapshot: EntityKey[] = [],
  opts: RecalcOptions = {},
): Promise<TriggerRunResult> {
  const unresolved = { count: 0 };
  try {
    const current = await entityKeysForStage(db, stageId, unresolved);
    const keys = dedupeKeys([...current, ...snapshot]);
    if (unresolved.count > 0) {
      console.warn(
        `[injury] trigger=${trigger} stage=${stageId} 有 ${unresolved.count} 场比赛解析不出赛季，已跳过（cron 兜底）`,
      );
    }
    const ids = await injuryIdsForEntities(db, keys);
    const result = await runRecalc(db, ids, trigger, opts);
    return { ...result, unresolved: unresolved.count };
  } catch (err) {
    console.error(`[injury] trigger=${trigger} stage=${stageId} 失败（不阻断赛程）`, err);
    return { ...EMPTY_RESULT, unresolved: unresolved.count };
  }
}

/**
 * 按球员重算（名册同步 / 转会，spec 2026-12-06 §5.2）：只碰未伤愈的自动登记，
 * 沿用现有的 50 条 / 1500ms 上限，超出记 deferred 交给 cron。
 */
export async function recalcInjuriesForPlayers(
  db: D1Database,
  playerIds: number[],
  trigger: "player_transfer",
  opts: RecalcOptions = {},
): Promise<TriggerRunResult> {
  const ids = [...new Set(playerIds.filter((id) => Number.isInteger(id)))];
  if (ids.length === 0) return { ...EMPTY_RESULT };
  try {
    const rows = await db
      .prepare(
        `SELECT id FROM injury
          WHERE auto_expand = 1
            AND healed_at IS NULL
            AND player_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
      )
      .bind(JSON.stringify(ids))
      .all<{ id: number }>();
    const injuryIds = [...new Set((rows.results ?? []).map((row) => row.id))];
    return await runRecalc(db, injuryIds, trigger, opts);
  } catch (err) {
    console.error(`[injury] trigger=${trigger} player 重算失败（不阻断名册同步）`, err);
    return { ...EMPTY_RESULT };
  }
}

export interface AfterRosterSyncOptions {
  dryRun?: boolean;
  actorUserId?: number | null;
  budgetMs?: number;
}

/**
 * 名册同步后的伤停钩子（cron / 手动共用）：
 * 先把未冻结登记的 current_team_id 跟到开放窗口，再按球员重算自动登记。
 * 伤停是派生数据，这里任何异常都只记日志，绝不让同步返回失败。
 */
export async function afterRosterSync(
  db: D1Database,
  touchedPlayerIds: number[],
  opts: AfterRosterSyncOptions = {},
): Promise<void> {
  if (opts.dryRun === true) return;
  const playerIds = [...new Set(touchedPlayerIds.filter((id) => Number.isInteger(id)))];
  if (playerIds.length === 0) return;
  try {
    await updateInjuryCurrentTeam(db, playerIds, { reason: "roster_sync" });
    await recalcInjuriesForPlayers(db, playerIds, "player_transfer", {
      actorUserId: opts.actorUserId ?? null,
      budgetMs: opts.budgetMs,
    });
  } catch (err) {
    console.warn("injury_transfer_recalc_failed", {
      players: playerIds.length,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 按赛事重算（赛事归档，§9.1 #18）：赛季优先取 round_window.tournament_id，
 * 没有再退到 stage_round_window 的映射；球队从 entry 取——即使还没有 match 行也能找到登记。
 */
export async function recalcInjuriesForTournament(
  db: D1Database,
  tournamentId: number,
  trigger: InjuryTrigger,
  opts: RecalcOptions = {},
): Promise<TriggerRunResult> {
  try {
    let seasonIds = (
      await db
        .prepare("SELECT DISTINCT season_id FROM round_window WHERE tournament_id = ?")
        .bind(tournamentId)
        .all<{ season_id: number | null }>()
    ).results
      ?.map((r) => r.season_id)
      .filter((id): id is number => id != null) ?? [];
    if (seasonIds.length === 0) {
      seasonIds =
        (
          await db
            .prepare(
              `SELECT DISTINCT rw.season_id AS season_id
                 FROM stage s
                 JOIN stage_round_window srw ON srw.stage_id = s.id
                 JOIN round_window rw ON rw.id = srw.window_id
                WHERE s.tournament_id = ?`,
            )
            .bind(tournamentId)
            .all<{ season_id: number | null }>()
        ).results
          ?.map((r) => r.season_id)
          .filter((id): id is number => id != null) ?? [];
    }
    if (seasonIds.length === 0) {
      console.warn(`[injury] trigger=${trigger} tournament=${tournamentId} 解析不出赛季，跳过（cron 兜底）`);
      return { ...EMPTY_RESULT, unresolved: 1 };
    }
    const teamIds =
      (
        await db
          .prepare("SELECT DISTINCT team_id FROM entry WHERE tournament_id = ?")
          .bind(tournamentId)
          .all<{ team_id: number }>()
      ).results?.map((r) => r.team_id) ?? [];
    const keys = dedupeKeys(
      teamIds.flatMap((teamId) => seasonIds.map((seasonId) => ({ teamId, seasonId }))),
    );
    // 归档是赛季关闭的信号：先冻结展示队快照，再重算（冻结失败不阻断归档重算）。
    try {
      await freezeSeasonEndInjuries(db, keys);
    } catch (err) {
      console.warn("injury_freeze_failed", err);
    }
    const ids = await injuryIdsForEntities(db, keys);
    return await runRecalc(db, ids, trigger, opts);
  } catch (err) {
    console.error(`[injury] trigger=${trigger} tournament=${tournamentId} 失败（不阻断）`, err);
    return { ...EMPTY_RESULT };
  }
}

/** 供测试/调用方复用的去重工具。 */
export { dedupeKeys };
