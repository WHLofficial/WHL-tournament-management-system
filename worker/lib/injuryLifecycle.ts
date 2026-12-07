// 伤停生命周期服务（spec 2026-12-05 §4/§6/§8/§10.4/§10.5/§8.9）。
// 读库 → 纯规划器（injuryLifecyclePlan.ts）→ 一次 db.batch → 按 meta.changes 校正 → 尽力写 diff。
// 所有触发点只调用这里，不各自拼 SQL（§8 首段）。
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import type {
  InjuryHealConflict,
  InjuryLifecycleError,
  InjuryLifecycleState,
  InjuryRecalcDiff,
  InjuryStateReason,
  InjuryTrigger,
  InjuryWindowBacklog,
  LifecyclePlan,
  PlannedStatement,
  RecalcOptions,
  RecalcResult,
} from "../../shared/types";
import { auditStmt } from "./audit";
import { listAutoMissCandidates, loadOpenTeamId, resolveEventSeason } from "./injuryCalendar";
import { planInjuryLifecycle, planReason, resolveInjuryWindow } from "./injuryLifecyclePlan";

export { planInjuryLifecycle, resolveInjuryWindow } from "./injuryLifecyclePlan";
export { MAX_WRITE_STATEMENTS } from "./injuryLifecyclePlan";

/** 请求内单条规划预算（spec §8.1）；单条规划不按它截断，由触发点循环外层检查。 */
export const DEFAULT_RECALC_BUDGET_MS = 1500;
/** cron sweep 单轮最多 80 条（spec §8.9）。 */
export const MAX_SWEEP_INJURIES = 80;
/** cron sweep 外层循环预算 20s（spec §8.9）。 */
export const DEFAULT_SWEEP_BUDGET_MS = 20_000;

export interface TeamSeasonClock {
  currentDay: number | null;
  seasonClosed: boolean;
  hasUnscheduled: boolean;
  /** 该队本赛季比赛场次（0 = 没有比赛）。 */
  matchCount: number;
  /** 该队本赛季是否有报名（tournament entry）；创建/同步/重算的赛季守卫读它。 */
  hasEntry: boolean;
}

export interface RecalcError {
  ok: false;
  code: InjuryLifecycleError;
  message: string;
  healConflict?: InjuryHealConflict | null;
  windowBacklog?: InjuryWindowBacklog | null;
  state?: InjuryLifecycleState;
  stateReason?: InjuryStateReason;
}

export type RecalcOutcome = RecalcResult | RecalcError;

interface InjuryCoreRow {
  id: number;
  team_id: number;
  player_id: number;
  current_team_id: number | null;
  season_end_team_id: number | null;
  event_id: number;
  out_days: number | null;
  return_day: number | null;
  calendar_season_id: number | null;
  auto_expand: number;
  healed_at: string | null;
  healed_source: "auto" | "manual" | null;
  auto_heal_paused: number;
  legacy_lifecycle: number;
  last_recalc_at: string | null;
  heal_snapshot: string | null;
  match_id: number;
}

interface ExistingMissRow {
  match_id: number;
  source: "auto" | "manual";
  status: "pending" | "live" | "finished";
}

interface ClockRow {
  team_id: number;
  season_id: number;
  earliest_pending: number | null;
  last_finished: number | null;
  has_open: number;
  match_count: number;
  has_running_tournament: number;
  entry_count: number;
}

interface InjuryStateMiss {
  status: "pending" | "live" | "finished";
}

export interface InjuryStateInput {
  healedAt: string | null;
  healedSource: "auto" | "manual" | null;
  injuryDay: number | null;
  outDays: number | null;
  returnDay: number | null;
  autoExpand: boolean;
  autoHealPaused: boolean;
  legacyLifecycle: boolean;
  misses: readonly InjuryStateMiss[];
}

const INJURY_CORE_SQL = `SELECT i.id, i.team_id, i.player_id, i.current_team_id, i.season_end_team_id,
       i.event_id, i.out_days, i.return_day,
       i.calendar_season_id, i.auto_expand, i.healed_at, i.healed_source,
       i.auto_heal_paused, i.legacy_lifecycle, i.last_recalc_at, i.heal_snapshot,
       me.match_id
  FROM injury i
  JOIN match_event me ON me.id = i.event_id
 WHERE i.id = ?`;

// §4.2：一次批量算多个 (teamId, seasonId)，只绑定一个 JSON 字符串。
const TEAM_SEASON_CLOCK_SQL = `WITH pairs AS (
  SELECT CAST(json_extract(value, '$[0]') AS INTEGER) AS team_id,
         CAST(json_extract(value, '$[1]') AS INTEGER) AS season_id
    FROM json_each(?1)
), team_match AS (
  SELECT DISTINCT p.team_id, p.season_id, m.status,
         (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) AS day
    FROM pairs p
    JOIN round_window rw ON rw.season_id = p.season_id
    JOIN tournament t ON t.id = rw.tournament_id
    JOIN stage_round_window srw ON srw.window_id = rw.id
    JOIN match m ON m.stage_id = srw.stage_id
                AND m.round = srw.stage_round
                AND COALESCE(m.leg, 0) = srw.leg
    JOIN entry e ON e.team_id = p.team_id
                AND (e.id = m.home_entry_id OR e.id = m.away_entry_id)
), match_clock AS (
  SELECT team_id, season_id,
         MIN(CASE WHEN status = 'pending' AND day IS NOT NULL THEN day END) AS earliest_pending,
         MAX(CASE WHEN status = 'finished' AND day IS NOT NULL THEN day END) AS last_finished,
         MAX(CASE WHEN status IN ('pending', 'live') THEN 1 ELSE 0 END) AS has_open,
         COUNT(*) AS match_count
    FROM team_match
   GROUP BY team_id, season_id
), team_tournament AS (
  SELECT DISTINCT p.team_id, p.season_id, t.status
    FROM pairs p
    JOIN round_window rw ON rw.season_id = p.season_id
    JOIN tournament t ON t.id = rw.tournament_id
    JOIN entry e ON e.tournament_id = t.id AND e.team_id = p.team_id
), tournament_clock AS (
  SELECT team_id, season_id,
         MAX(CASE WHEN status != 'archived' THEN 1 ELSE 0 END) AS has_running_tournament,
         COUNT(*) AS entry_count
    FROM team_tournament
   GROUP BY team_id, season_id
)
SELECT p.team_id, p.season_id,
       mc.earliest_pending,
       mc.last_finished,
       COALESCE(mc.has_open, 0) AS has_open,
       COALESCE(mc.match_count, 0) AS match_count,
       COALESCE(tc.has_running_tournament, 0) AS has_running_tournament,
       COALESCE(tc.entry_count, 0) AS entry_count
  FROM pairs p
  LEFT JOIN match_clock mc
         ON mc.team_id = p.team_id AND mc.season_id = p.season_id
  LEFT JOIN tournament_clock tc
         ON tc.team_id = p.team_id AND tc.season_id = p.season_id`;

// §8.11：一次批量窗口 backlog（缺口事实），与 AUTO_MISS_CANDIDATES_SQL 同窗口条件。
const WINDOW_BACKLOG_SQL = `WITH target AS (
  SELECT CAST(json_extract(value, '$.injuryId') AS INTEGER) AS injury_id,
         CAST(json_extract(value, '$.teamId') AS INTEGER) AS team_id,
         CAST(json_extract(value, '$.seasonId') AS INTEGER) AS season_id,
         CAST(json_extract(value, '$.eventMatchId') AS INTEGER) AS event_match_id,
         CAST(json_extract(value, '$.injuryDay') AS INTEGER) AS injury_day,
         CAST(json_extract(value, '$.returnDay') AS INTEGER) AS return_day
    FROM json_each(?1)
), cand AS (
  SELECT t.injury_id, m.id AS match_id, m.status
    FROM target t
    JOIN round_window rw ON rw.season_id = t.season_id
    JOIN stage_round_window srw ON srw.window_id = rw.id
    JOIN match m ON m.stage_id = srw.stage_id
                AND m.round = srw.stage_round
                AND COALESCE(m.leg, 0) = srw.leg
   WHERE m.id <> t.event_match_id
     AND m.kickoff_week IS NOT NULL AND m.kickoff_day IS NOT NULL
     AND (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) > t.injury_day
     AND (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) < t.return_day
     AND EXISTS (
       SELECT 1 FROM entry e
        WHERE e.team_id = t.team_id
          AND (e.id = m.home_entry_id OR e.id = m.away_entry_id)
     )
)
SELECT c.injury_id, c.status, c.match_id
  FROM cand c
  LEFT JOIN injury_miss im ON im.injury_id = c.injury_id AND im.match_id = c.match_id
 WHERE im.id IS NULL`;

const EXISTING_MISSES_SQL = `SELECT im.match_id, im.source, m.status
  FROM injury_miss im JOIN match m ON m.id = im.match_id
 WHERE im.injury_id = ?`;

const PENDING_MISSES_SQL = `SELECT im.match_id, im.source, m.status,
       m.kickoff_week, m.kickoff_day, m.kickoff_time
  FROM injury_miss im JOIN match m ON m.id = im.match_id
 WHERE im.injury_id = ? AND m.status = 'pending'
 ORDER BY m.kickoff_week, m.kickoff_day, m.kickoff_time, m.id`;

const DELETE_MISS_SQL = `DELETE FROM injury_miss
 WHERE injury_id = ?1
   AND match_id = ?2
   AND source = 'auto'
   AND EXISTS (SELECT 1 FROM match m WHERE m.id = ?2 AND m.status = 'pending')
   AND EXISTS (
     SELECT 1 FROM injury i
      WHERE i.id = ?1
        AND i.auto_expand = 1
        AND (i.healed_at IS NULL OR i.healed_source <> 'manual')
   )`;

const UPDATE_INJURY_SQL = `UPDATE injury
   SET return_day = ?, calendar_season_id = ?, last_recalc_at = ?
 WHERE id = ? AND auto_expand = 1
   AND (healed_source IS NULL OR healed_source <> 'manual')`;

const UPDATE_INJURY_LAST_RECALC_SQL = `UPDATE injury SET last_recalc_at = ?
 WHERE id = ? AND auto_expand = 1
   AND (healed_source IS NULL OR healed_source <> 'manual')`;

// spec 2026-12-06 §5.2：未冻结时把 current_team_id 跟到实时开放窗口。
const SYNC_CURRENT_TEAM_SQL = `UPDATE injury SET current_team_id = ?
 WHERE id = ? AND season_end_team_id IS NULL`;

// 转会后的归属订正：保留下的旧队 pending 自动行改挂有效队；finished/manual 行不动。
// 只订正有效队确实参加的比赛：partial 截断没删掉旧行时，不能把旧队的缺阵挂到没参赛的新队。
const FIX_MISS_TEAM_SQL = `UPDATE injury_miss SET team_id = ?1
 WHERE injury_id = ?2
   AND source = 'auto'
   AND team_id IS NOT ?1
   AND EXISTS (
     SELECT 1
       FROM match m
       JOIN entry e ON e.id IN (m.home_entry_id, m.away_entry_id)
      WHERE m.id = injury_miss.match_id
        AND m.status = 'pending'
        AND e.team_id = ?1
   )`;

const UNHEAL_SQL = `UPDATE injury SET healed_at = NULL, healed_source = NULL
 WHERE id = ? AND healed_source = 'auto' AND auto_expand = 1`;

const CLEAR_PAUSE_SQL = `UPDATE injury SET auto_heal_paused = 0
 WHERE id = ? AND auto_expand = 1`;

// §8.8：自动伤愈唯一 SQL 口径。
const AUTO_HEAL_SQL = `UPDATE injury
   SET healed_at = ?2, healed_source = 'auto'
 WHERE id = ?1
   AND healed_at IS NULL
   AND auto_expand = 1
   AND auto_heal_paused = 0
   AND ?6 = 0
   AND return_day IS NOT NULL
   AND (?3 = 1 OR return_day < ?4)
   AND NOT EXISTS (
     SELECT 1 FROM injury_miss im JOIN match m ON m.id = im.match_id
      WHERE im.injury_id = injury.id AND m.status <> 'finished'
   )
   AND NOT EXISTS (
     SELECT 1 FROM json_each(?5) j
       JOIN match m ON m.id = CAST(j.value AS INTEGER)
      WHERE m.status = 'live'
   )`;

function insertMissSql(includeFinished: boolean, insertOnly: boolean): string {
  const statuses = insertOnly
    ? "'live', 'finished'"
    : includeFinished
      ? "'pending', 'live', 'finished'"
      : "'pending', 'live'";
  return `INSERT INTO injury_miss (injury_id, match_id, source, team_id)
SELECT ?1, m.id, 'auto', ?6
  FROM match m
 WHERE m.id = ?2
   AND m.status IN (${statuses})
   AND m.kickoff_week IS NOT NULL
   AND m.kickoff_day IS NOT NULL
   AND ((m.kickoff_week - 1) * 7 + (m.kickoff_day - 1)) > ?3
   AND ((m.kickoff_week - 1) * 7 + (m.kickoff_day - 1)) < ?4
   AND (?5 IS NULL OR m.id <> ?5)
   AND EXISTS (
     SELECT 1 FROM injury i
      WHERE i.id = ?1
        AND i.auto_expand = 1
        AND (i.healed_at IS NULL OR i.healed_source <> 'manual')
   )
ON CONFLICT(injury_id, match_id) DO NOTHING`;
}

function toPrepared(
  db: D1Database,
  st: PlannedStatement,
  teamId: number,
): D1PreparedStatement {
  switch (st.kind) {
    case "clear_pause":
      return db.prepare(CLEAR_PAUSE_SQL).bind(st.injuryId);
    case "unheal":
      return db.prepare(UNHEAL_SQL).bind(st.injuryId);
    case "update_injury":
      return st.insertOnly
        ? db.prepare(UPDATE_INJURY_LAST_RECALC_SQL).bind(st.lastRecalcAt, st.injuryId)
        : db
            .prepare(UPDATE_INJURY_SQL)
            .bind(st.returnDay, st.seasonId, st.lastRecalcAt, st.injuryId);
    case "delete":
      return db.prepare(DELETE_MISS_SQL).bind(st.injuryId, st.matchId);
    case "insert":
      return db
        .prepare(insertMissSql(st.includeFinished, st.insertOnly))
        .bind(st.injuryId, st.matchId, st.injuryDay, st.returnDay, st.eventMatchId, teamId);
    case "heal":
      return db
        .prepare(AUTO_HEAL_SQL)
        .bind(
          st.injuryId,
          st.healedAt,
          st.guard.seasonClosed ? 1 : 0,
          st.guard.currentDay,
          JSON.stringify(st.guard.candidateMatchIds),
          st.guard.hasUnscheduled ? 1 : 0,
        );
    case "audit":
      return auditStmt(db, st.actorUserId, st.action, st.targetId, st.detail);
  }
}

function changesOf(res: unknown): number {
  const meta = (res as { meta?: { changes?: number } } | null)?.meta;
  return typeof meta?.changes === "number" ? meta.changes : 0;
}

function errorOf(
  code: InjuryLifecycleError,
  message: string,
  extra: Partial<RecalcError> = {},
): RecalcError {
  return { ok: false, code, message, ...extra };
}

interface EffectiveTeamFields {
  team_id: number;
  /** 0 = 手动登记，不跟随转会，仍用受伤队。 */
  auto_expand?: number;
  current_team_id?: number | null;
  season_end_team_id?: number | null;
}

/**
 * 读存储值的有效队（spec 2026-12-06 §5.2）：自动登记取
 * season_end_team_id ?? current_team_id ?? team_id；手动登记仍用受伤队。
 * 未冻结时的实时开放窗口解析只在 recalcInjuryLifecycle 里做。
 */
function effectiveStoredTeamId(row: EffectiveTeamFields): number {
  if (row.auto_expand !== 1) return row.team_id;
  return row.season_end_team_id ?? row.current_team_id ?? row.team_id;
}

async function readInjuryCore(
  db: D1Database,
  injuryId: number,
): Promise<InjuryCoreRow | null> {
  return db.prepare(INJURY_CORE_SQL).bind(injuryId).first<InjuryCoreRow>();
}

async function readExistingMisses(
  db: D1Database,
  injuryId: number,
): Promise<ExistingMissRow[]> {
  const r = await db.prepare(EXISTING_MISSES_SQL).bind(injuryId).all<ExistingMissRow>();
  return r.results ?? [];
}

function clockFromRow(row: ClockRow | null): TeamSeasonClock {
  if (!row) {
    return {
      currentDay: null,
      seasonClosed: false,
      hasUnscheduled: false,
      matchCount: 0,
      hasEntry: false,
    };
  }
  const hasOpen = Number(row.has_open ?? 0);
  const hasRunning = Number(row.has_running_tournament ?? 0);
  const currentDay =
    row.earliest_pending != null
      ? row.earliest_pending
      : row.last_finished != null
        ? row.last_finished + 1
        : null;
  return {
    currentDay,
    seasonClosed: Number(row.match_count ?? 0) > 0 && hasOpen === 0 && hasRunning === 0,
    hasUnscheduled: hasOpen === 0 && hasRunning === 1,
    matchCount: Number(row.match_count ?? 0),
    hasEntry: Number(row.entry_count ?? 0) > 0,
  };
}

/** §4.2 批量时钟：一次查询拿多个 (teamId, seasonId)。 */
export async function loadTeamSeasonClocks(
  db: D1Database,
  pairs: Array<{ teamId: number; seasonId: number }>,
): Promise<Map<string, TeamSeasonClock>> {
  const map = new Map<string, TeamSeasonClock>();
  if (pairs.length === 0) return map;
  const payload = JSON.stringify(pairs.map((p) => [p.teamId, p.seasonId]));
  const r = await db.prepare(TEAM_SEASON_CLOCK_SQL).bind(payload).all<ClockRow>();
  for (const row of r.results ?? []) {
    map.set(`${row.team_id}:${row.season_id}`, clockFromRow(row));
  }
  return map;
}

export async function loadTeamSeasonClock(
  db: D1Database,
  teamId: number,
  seasonId: number,
): Promise<TeamSeasonClock> {
  const map = await loadTeamSeasonClocks(db, [{ teamId, seasonId }]);
  return (
    map.get(`${teamId}:${seasonId}`) ?? {
      currentDay: null,
      seasonClosed: false,
      hasUnscheduled: false,
      matchCount: 0,
      hasEntry: false,
    }
  );
}

export interface BacklogTarget {
  injuryId: number;
  teamId: number;
  seasonId: number;
  eventMatchId: number;
  injuryDay: number;
  returnDay: number;
}

/** §8.11 批量窗口 backlog；返回 injuryId → 缺口（无缺口的也会有空数组项）。 */
export async function listInjuryWindowBacklog(
  db: D1Database,
  targets: BacklogTarget[],
): Promise<Map<number, InjuryWindowBacklog>> {
  const map = new Map<number, InjuryWindowBacklog>();
  if (targets.length === 0) return map;
  for (const t of targets) {
    map.set(t.injuryId, { liveMatchIds: [], finishedMatchIds: [] });
  }
  const payload = JSON.stringify(
    targets.map((t) => ({
      injuryId: t.injuryId,
      teamId: t.teamId,
      seasonId: t.seasonId,
      eventMatchId: t.eventMatchId,
      injuryDay: t.injuryDay,
      returnDay: t.returnDay,
    })),
  );
  const r = await db
    .prepare(WINDOW_BACKLOG_SQL)
    .bind(payload)
    .all<{ injury_id: number; status: string; match_id: number }>();
  for (const row of r.results ?? []) {
    const bucket = map.get(row.injury_id);
    if (!bucket) continue;
    // §8.11：live 算缺口；finished 单独分桶；pending 属于正常待补，不进 backlog。
    if (row.status === "finished") bucket.finishedMatchIds.push(row.match_id);
    else if (row.status === "live") bucket.liveMatchIds.push(row.match_id);
  }
  for (const bucket of map.values()) {
    bucket.liveMatchIds.sort((a, b) => a - b);
    bucket.finishedMatchIds.sort((a, b) => a - b);
  }
  return map;
}

/** §6.2 状态派生：落库的只有 healed_at / healed_source，其余只读。 */
export function deriveInjuryState(
  inj: InjuryStateInput,
  clock: TeamSeasonClock,
  backlog: InjuryWindowBacklog | null = null,
): { state: InjuryLifecycleState; reason: InjuryStateReason } {
  if (inj.healedAt != null) {
    return {
      state: "healed",
      reason: inj.healedSource === "manual" ? "healed_manual" : "healed_auto",
    };
  }

  const R =
    inj.injuryDay != null && inj.outDays != null
      ? inj.injuryDay + inj.outDays + 1
      : inj.returnDay;

  if (R == null) {
    if (inj.legacyLifecycle) {
      if (backlog != null && backlog.liveMatchIds.length > 0) {
        return { state: "awaiting_schedule", reason: "awaiting_live" };
      }
      if (inj.misses.length > 0 && inj.misses.every((m) => m.status === "finished")) {
        return { state: "healed", reason: "legacy_finished" };
      }
      if (inj.misses.length === 0 && clock.seasonClosed) {
        return { state: "healed", reason: "legacy_zero_closed" };
      }
      return { state: "active", reason: "legacy_no_return" };
    }
    return inj.autoExpand
      ? { state: "active", reason: "missing_duration" }
      : { state: "active", reason: "manual_no_return" };
  }

  if (clock.currentDay != null && clock.currentDay >= R) {
    if (!inj.autoExpand) return { state: "awaiting_schedule", reason: "awaiting_manual" };
    if (inj.autoHealPaused) return { state: "awaiting_schedule", reason: "awaiting_paused" };
    if (backlog != null && backlog.liveMatchIds.length > 0) {
      return { state: "awaiting_schedule", reason: "awaiting_live" };
    }
    return { state: "awaiting_schedule", reason: "awaiting_auto" };
  }
  return { state: "active", reason: "before_return" };
}

function coreStateInput(
  core: InjuryCoreRow,
  window: { injuryDay: number; outDays: number; returnDay: number } | null,
  misses: readonly InjuryStateMiss[],
): InjuryStateInput {
  return {
    healedAt: core.healed_at,
    healedSource: core.healed_source,
    injuryDay: window?.injuryDay ?? null,
    outDays: window?.outDays ?? core.out_days,
    returnDay: window?.returnDay ?? core.return_day,
    autoExpand: core.auto_expand === 1,
    autoHealPaused: core.auto_heal_paused === 1,
    legacyLifecycle: core.legacy_lifecycle === 1,
    misses,
  };
}

export async function recalcInjuryLifecycle(
  db: D1Database,
  injuryId: number,
  trigger: InjuryTrigger,
  now: string,
  opts: RecalcOptions = {},
): Promise<RecalcOutcome> {
  const core = await readInjuryCore(db, injuryId);
  if (!core) return errorOf("injury_not_found", "登记不存在");
  if (core.auto_expand !== 1) {
    return errorOf("not_auto", "该登记不是自动展开模式，无法重算");
  }

  const resolution = await resolveEventSeason(db, core.match_id);
  if (!resolution || resolution.seasonId == null) {
    return errorOf("season_mapping_missing", "解析不出伤病事件所属赛季");
  }
  if (resolution.reason === "kickoff_missing") {
    return errorOf("kickoff_missing", "伤病事件所属比赛缺少开球周/日");
  }
  if (
    resolution.kickoffWeek == null ||
    resolution.kickoffDay == null ||
    resolution.seasonId == null
  ) {
    return errorOf(
      resolution.reason ?? "season_mapping_missing",
      "解析不出伤病事件所属赛季",
    );
  }

  const season = {
    seasonId: resolution.seasonId,
    seasonWeeks: resolution.seasonWeeks,
    kickoffWeek: resolution.kickoffWeek,
    kickoffDay: resolution.kickoffDay,
  };
  const window = resolveInjuryWindow(
    { outDays: core.out_days, returnDay: core.return_day },
    season,
  );
  if (!window) {
    return errorOf("out_days_missing", "该登记缺少伤停天数，请先补全");
  }

  // spec 2026-12-06 §5.2：先解析有效队。已冻结：season_end_team_id ?? current_team_id ?? team_id；
  // 未冻结：实时开放窗口 → current_team_id → team_id。
  const frozenTeamId =
    core.season_end_team_id ?? core.current_team_id ?? core.team_id;
  let effectiveTeamId: number;
  let openTeamId: number | null = null;
  if (core.season_end_team_id != null) {
    effectiveTeamId = frozenTeamId;
  } else {
    openTeamId = await loadOpenTeamId(db, core.player_id);
    if (openTeamId != null) {
      effectiveTeamId = openTeamId;
    } else {
      effectiveTeamId = core.current_team_id ?? core.team_id;
      console.warn("current_team_missing", {
        injuryId: core.id,
        playerId: core.player_id,
      });
    }
  }

  const clock = await loadTeamSeasonClock(db, effectiveTeamId, season.seasonId);
  // 跨赛季保护（spec §5.2 硬约束）：有效队与受伤队不同时，当前队必须在登记赛季有报名且有比赛。
  // 否则零写入：候选为空会把旧队 pending 自动行全部判 removed，而新队时钟 currentDay=null 永不结案。
  if (
    effectiveTeamId !== core.team_id &&
    (clock.matchCount === 0 || !clock.hasEntry)
  ) {
    console.warn("injury_team_season_mismatch", {
      injuryId: core.id,
      from: core.team_id,
      to: effectiveTeamId,
      seasonId: season.seasonId,
    });
    return errorOf(
      "team_season_mismatch",
      "当前队在登记赛季没有报名或没有比赛，已跳过重算",
    );
  }

  const candidates = await listAutoMissCandidates(db, {
    teamId: effectiveTeamId,
    seasonId: season.seasonId,
    eventMatchId: core.match_id,
    injuryDay: window.injuryDay,
    returnDay: window.returnDay,
  });
  const existing = await readExistingMisses(db, injuryId);

  const plan: LifecyclePlan = planInjuryLifecycle({
    injury: {
      id: core.id,
      teamId: effectiveTeamId,
      eventMatchId: core.match_id,
      outDays: core.out_days,
      returnDay: core.return_day,
      autoExpand: true,
      healedAt: core.healed_at,
      healedSource: core.healed_source,
      autoHealPaused: core.auto_heal_paused === 1,
      legacyLifecycle: core.legacy_lifecycle === 1,
    },
    season,
    candidates: candidates.map((c) => ({
      matchId: c.matchId,
      dayIndex: (c.kickoffWeek! - 1) * 7 + (c.kickoffDay! - 1),
      status: c.status,
      kickoffTime: c.kickoffTime,
    })),
    existing: existing.map((m) => ({
      matchId: m.match_id,
      source: m.source,
      status: m.status,
    })),
    currentDay: clock.currentDay,
    seasonClosed: clock.seasonClosed,
    hasUnscheduled: clock.hasUnscheduled,
    now,
    trigger,
    opts,
  });

  const stateInput = coreStateInput(core, window, existing.map((m) => ({ status: m.status })));

  if (plan.manualHealed) {
    const derived = deriveInjuryState(stateInput, clock, plan.windowBacklog);
    return errorOf("injury_healed", "该登记已手动标记伤愈，请先撤销伤愈", {
      healConflict: plan.healConflict,
      windowBacklog: plan.windowBacklog,
      state: derived.state,
      stateReason: derived.reason,
    });
  }

  const backlogTarget: BacklogTarget = {
    injuryId,
    teamId: effectiveTeamId,
    seasonId: season.seasonId,
    eventMatchId: core.match_id,
    injuryDay: window.injuryDay,
    returnDay: window.returnDay,
  };

  if (plan.dryRun) {
    const derived = deriveInjuryState(stateInput, clock, plan.windowBacklog);
    return {
      ok: true,
      injuryId,
      state: derived.state,
      stateReason: derived.reason,
      injuryDay: plan.injuryDay,
      returnDay: plan.returnDay,
      currentDay: clock.currentDay,
      added: plan.added,
      removed: plan.removed,
      skipped: plan.skipped,
      unhealed: plan.unhealed,
      healed: plan.healed,
      partial: plan.partial,
      healConflict: plan.healConflict,
      windowBacklog: plan.windowBacklog,
      dryRun: true,
      lastRecalcAt: core.last_recalc_at,
    };
  }

  // §8.4 第 7 步：整个重算只有一次 batch（D1 batch 为隐式事务）。
  // 追加语句一律放在 plan.statements 之后，保持 results[i] 与 plan.statements[i] 的对应。
  const teamChanged = effectiveTeamId !== core.team_id;
  const prepared = plan.statements.map((st) =>
    toPrepared(db, st, effectiveTeamId),
  );
  let syncIndex = -1;
  let ownershipIndex = -1;
  if (
    core.season_end_team_id == null &&
    openTeamId != null &&
    openTeamId !== core.current_team_id
  ) {
    syncIndex = prepared.length;
    prepared.push(db.prepare(SYNC_CURRENT_TEAM_SQL).bind(openTeamId, injuryId));
  }
  // insertOnly（补记）不删旧队 pending 行，也就不能改写它们的归属：
  // 否则旧队的缺阵会被挂到一场新队没参加的比赛上，违背「只增不删」。
  if (teamChanged && opts.insertOnly !== true && prepared.length > 0) {
    ownershipIndex = prepared.length;
    prepared.push(
      db.prepare(FIX_MISS_TEAM_SQL).bind(effectiveTeamId, injuryId),
    );
  }
  const results = prepared.length > 0 ? await db.batch(prepared) : [];

  const added: number[] = [];
  const removed: number[] = [];
  const skipped: number[] = [];
  plan.statements.forEach((st, i) => {
    const changes = changesOf(results[i]);
    if (st.kind === "delete") (changes > 0 ? removed : skipped).push(st.matchId);
    if (st.kind === "insert") (changes > 0 ? added : skipped).push(st.matchId);
  });
  const syncedCurrentTeam =
    syncIndex >= 0 && changesOf(results[syncIndex]) > 0;
  const reassignedMissTeam =
    ownershipIndex >= 0 && changesOf(results[ownershipIndex]) > 0;

  // §8.4 第 8 步：重查 backlog；diff 单条尽力写，失败只记日志。
  let windowBacklog: InjuryWindowBacklog = { liveMatchIds: [], finishedMatchIds: [] };
  try {
    const map = await listInjuryWindowBacklog(db, [backlogTarget]);
    windowBacklog = map.get(injuryId) ?? windowBacklog;
  } catch (err) {
    console.warn("injury_lifecycle_backlog_failed", injuryId, err);
  }

  const fresh = (await readInjuryCore(db, injuryId)) ?? core;
  const freshStateInput = coreStateInput(
    fresh,
    window,
    existing.map((m) => ({ status: m.status })),
  );
  const derived = deriveInjuryState(freshStateInput, clock, windowBacklog);

  // 以重算前后的实际 healed_at 为准：计划说 healed 但 UPDATE 守卫命中时，响应和 diff 不能谎报。
  const didHeal = core.healed_at == null && fresh.healed_at != null;
  const didUnheal = core.healed_at != null && fresh.healed_at == null;
  const changed =
    added.length > 0 ||
    removed.length > 0 ||
    skipped.length > 0 ||
    didUnheal ||
    didHeal ||
    syncedCurrentTeam ||
    reassignedMissTeam;
  if (changed) {
    const diff: InjuryRecalcDiff = {
      added,
      removed,
      skipped: skipped.length > 0 ? skipped : undefined,
      unhealed: didUnheal || undefined,
      healed: didHeal || undefined,
      partial: plan.partial || undefined,
      windowBacklog,
      healConflict: plan.healConflict ?? undefined,
      reason: planReason({
        healed: didHeal,
        seasonClosed: clock.seasonClosed,
        insertOnly: opts.insertOnly === true,
      }),
      teamChanged: teamChanged || undefined,
      fromTeamId: teamChanged ? core.team_id : undefined,
      toTeamId: teamChanged ? effectiveTeamId : undefined,
      trigger,
      at: now,
    };
    try {
      await db
        .prepare("UPDATE injury SET last_recalc_diff = ? WHERE id = ?")
        .bind(JSON.stringify(diff), injuryId)
        .run();
    } catch (err) {
      console.warn("injury_lifecycle_diff_failed", injuryId, err);
    }
  }

  return {
    ok: true,
    injuryId,
    state: derived.state,
    stateReason: derived.reason,
    injuryDay: plan.injuryDay,
    returnDay: plan.returnDay,
    currentDay: clock.currentDay,
    added,
    removed,
    skipped,
    unhealed: didUnheal,
    healed: didHeal,
    partial: plan.partial,
    healConflict: plan.healConflict,
    windowBacklog,
    dryRun: false,
    lastRecalcAt: fresh.last_recalc_at ?? now,
  };
}

// ───────────────────────── heal / unheal（spec §10.4 / §10.5） ─────────────────────────

interface HealConflictCore {
  id: number;
  team_id: number;
  match_id: number;
  out_days: number | null;
  return_day: number | null;
  auto_expand?: number;
  current_team_id?: number | null;
  season_end_team_id?: number | null;
}

interface SeasonInfo {
  seasonId: number;
  kickoffWeek: number;
  kickoffDay: number;
}

/**
 * healConflict（§8.2 第 11 步 / §10.4）：voidMatchIds 是当前全部 pending 行（按赛历排序），
 * pendingMatchIds 是窗口内还没被任何行覆盖的 pending/live；R 不可得时 pendingMatchIds=[]。
 */
async function healConflictFor(
  db: D1Database,
  core: HealConflictCore,
  pendingRows: PendingMissRow[],
  seasonInfo: SeasonInfo | null,
): Promise<InjuryHealConflict> {
  const voidMatchIds = pendingRows.map((r) => r.match_id);
  let pendingMatchIds: number[] = [];
  if (seasonInfo) {
    const window = resolveInjuryWindow(
      { outDays: core.out_days, returnDay: core.return_day },
      seasonInfo,
    );
    if (window) {
      const candidates = await listAutoMissCandidates(db, {
        teamId: effectiveStoredTeamId(core),
        seasonId: seasonInfo.seasonId,
        eventMatchId: core.match_id,
        injuryDay: window.injuryDay,
        returnDay: window.returnDay,
      });
      const existing = await readExistingMisses(db, core.id);
      const existingIds = new Set(existing.map((m) => m.match_id));
      const autoPending = new Set(
        existing
          .filter((m) => m.source === "auto" && m.status === "pending")
          .map((m) => m.match_id),
      );
      pendingMatchIds = candidates
        .filter(
          (c) =>
            (c.status === "pending" || c.status === "live") &&
            !existingIds.has(c.matchId) &&
            !autoPending.has(c.matchId),
        )
        .map((c) => c.matchId)
        .sort((a, b) => a - b);
    }
  }
  return { pendingMatchIds, voidMatchIds };
}

/** 列表/详情复用：只对 healed_source='manual' 计算（spec §10.2）。 */
export async function computeInjuryHealConflict(
  db: D1Database,
  input: {
    id: number;
    teamId: number;
    eventMatchId: number;
    outDays: number | null;
    returnDay: number | null;
    autoExpand?: boolean;
    currentTeamId?: number | null;
    seasonEndTeamId?: number | null;
  },
): Promise<InjuryHealConflict> {
  const core: HealConflictCore = {
    id: input.id,
    team_id: input.teamId,
    match_id: input.eventMatchId,
    out_days: input.outDays,
    return_day: input.returnDay,
    auto_expand: input.autoExpand === true ? 1 : 0,
    current_team_id: input.currentTeamId ?? null,
    season_end_team_id: input.seasonEndTeamId ?? null,
  };
  const pending = await db.prepare(PENDING_MISSES_SQL).bind(input.id).all<PendingMissRow>();
  const resolution = await resolveEventSeason(db, input.eventMatchId);
  const seasonInfo =
    resolution &&
    resolution.reason === null &&
    resolution.seasonId != null &&
    resolution.kickoffWeek != null &&
    resolution.kickoffDay != null
      ? {
          seasonId: resolution.seasonId,
          kickoffWeek: resolution.kickoffWeek,
          kickoffDay: resolution.kickoffDay,
        }
      : null;
  return healConflictFor(db, core, pending.results ?? [], seasonInfo);
}

export interface InjuryLifecycleSnapshot {
  state: InjuryLifecycleState;
  stateReason: InjuryStateReason;
  injuryDay: number | null;
  returnDay: number | null;
  currentDay: number | null;
  windowBacklog: InjuryWindowBacklog | null;
  healConflict: InjuryHealConflict | null;
}

/**
 * 保存/详情响应用的一次性装饰（§10.2/§10.6.1）：派生 state、窗口缺口与手动伤愈冲突。
 * 与列表装饰共用 deriveInjuryState / batch backlog，保证口径一致。
 */
export async function loadInjuryLifecycleSnapshot(
  db: D1Database,
  injuryId: number,
): Promise<InjuryLifecycleSnapshot | null> {
  const core = await readInjuryCore(db, injuryId);
  if (!core) return null;
  const resolution = await resolveEventSeason(db, core.match_id);
  const season =
    resolution &&
    resolution.reason === null &&
    resolution.seasonId != null &&
    resolution.kickoffWeek != null &&
    resolution.kickoffDay != null
      ? {
          seasonId: resolution.seasonId,
          seasonWeeks: resolution.seasonWeeks,
          kickoffWeek: resolution.kickoffWeek,
          kickoffDay: resolution.kickoffDay,
        }
      : null;
  const window = resolveInjuryWindow(
    { outDays: core.out_days, returnDay: core.return_day },
    season,
  );
  let clock: TeamSeasonClock = {
    currentDay: null,
    seasonClosed: false,
    hasUnscheduled: false,
    matchCount: 0,
    hasEntry: false,
  };
  const teamId = effectiveStoredTeamId(core);
  if (season) clock = await loadTeamSeasonClock(db, teamId, season.seasonId);

  let windowBacklog: InjuryWindowBacklog | null = null;
  if (season && window) {
    try {
      const map = await listInjuryWindowBacklog(db, [
        {
          injuryId,
          teamId,
          seasonId: season.seasonId,
          eventMatchId: core.match_id,
          injuryDay: window.injuryDay,
          returnDay: window.returnDay,
        },
      ]);
      windowBacklog = map.get(injuryId) ?? { liveMatchIds: [], finishedMatchIds: [] };
    } catch (err) {
      console.warn("injury_snapshot_backlog_failed", injuryId, err);
    }
  }

  const existing = await readExistingMisses(db, injuryId);
  const derived = deriveInjuryState(
    coreStateInput(core, window, existing.map((m) => ({ status: m.status }))),
    clock,
    windowBacklog,
  );
  let healConflict: InjuryHealConflict | null = null;
  if (core.healed_source === "manual") {
    healConflict = await computeInjuryHealConflict(db, {
      id: core.id,
      teamId,
      eventMatchId: core.match_id,
      outDays: core.out_days,
      returnDay: core.return_day,
      autoExpand: core.auto_expand === 1,
      currentTeamId: core.current_team_id,
      seasonEndTeamId: core.season_end_team_id,
    });
  }
  return {
    state: derived.state,
    stateReason: derived.reason,
    injuryDay: window?.injuryDay ?? null,
    returnDay: core.return_day,
    currentDay: clock.currentDay,
    windowBacklog,
    healConflict,
  };
}

export interface HealOptions {
  note?: string;
  actorUserId?: number | null;
}

export interface HealResult {
  ok: true;
  id: number;
  state: InjuryLifecycleState;
  stateReason: InjuryStateReason;
  healedAt: string | null;
  healedSource: "manual";
  healConflict: InjuryHealConflict;
  voidedMatchIds: number[];
  voidedCount: number;
  windowBacklog: InjuryWindowBacklog;
  currentDay: number | null;
}

export type HealOutcome = HealResult | RecalcError;

interface PendingMissRow {
  match_id: number;
  source: "auto" | "manual";
  status: "pending";
}

function parseSnapshot(raw: string | null): Record<string, "auto" | "manual"> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, "auto" | "manual"> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "auto" || v === "manual") out[k] = v;
      else out[k] = "manual";
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 手动伤愈（spec §10.4）：同一 batch 内合并快照 → 作废本次快照内的 pending 行 → 审计。
 * live/finished 行保留；再次调用幂等（无 pending 行时不写第二条审计）。
 */
export async function healInjury(
  db: D1Database,
  injuryId: number,
  now: string,
  opts: HealOptions = {},
): Promise<HealOutcome> {
  const core = await readInjuryCore(db, injuryId);
  if (!core) return errorOf("injury_not_found", "登记不存在");

  const pending = await db
    .prepare(PENDING_MISSES_SQL)
    .bind(injuryId)
    .all<PendingMissRow>();
  const pendingRows = pending.results ?? [];

  const snapshot = { ...parseSnapshot(core.heal_snapshot) };
  for (const row of pendingRows) snapshot[String(row.match_id)] = row.source;
  const snapshotJson = JSON.stringify(snapshot);

  // healConflict：pendingMatchIds 只报窗口内还没被任何行覆盖的 pending/live（§8.2 #11）。
  let seasonInfo: SeasonInfo | null = null;
  const resolution = await resolveEventSeason(db, core.match_id);
  if (
    resolution &&
    resolution.reason === null &&
    resolution.seasonId != null &&
    resolution.kickoffWeek != null &&
    resolution.kickoffDay != null
  ) {
    seasonInfo = {
      seasonId: resolution.seasonId,
      kickoffWeek: resolution.kickoffWeek,
      kickoffDay: resolution.kickoffDay,
    };
  }
  const voidMatchIds = pendingRows.map((r) => r.match_id);
  // healConflict 必须是写入前的口径：voidMatchIds = 当前全部 pending 行；
  // pendingMatchIds = desired − autoPending。若放到 DELETE 之后再算，
  // 刚被作废的场次会重新变成「未覆盖」而回流进 pendingMatchIds（§10.4）。
  const healConflict = await healConflictFor(db, core, pendingRows, seasonInfo);

  const alreadyManual = core.healed_source === "manual";
  const writeAudit = !alreadyManual || voidMatchIds.length > 0;

  const batch: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE injury
            SET heal_snapshot = json_patch(COALESCE(heal_snapshot, '{}'), ?),
                healed_at = COALESCE(healed_at, ?),
                healed_source = 'manual'
          WHERE id = ?`,
      )
      .bind(snapshotJson, now, injuryId),
    db
      .prepare(
        `DELETE FROM injury_miss
          WHERE injury_id = ?
            AND match_id IN (SELECT CAST(key AS INTEGER) FROM json_each(?))
            AND EXISTS (
              SELECT 1 FROM match
               WHERE match.id = injury_miss.match_id AND match.status = 'pending'
            )`,
      )
      .bind(injuryId, snapshotJson),
  ];
  if (writeAudit) {
    batch.push(
      auditStmt(db, opts.actorUserId ?? null, "injury_heal", core.match_id, {
        injuryId,
        note: opts.note ?? null,
        previousHealedSource: core.healed_source,
        voidedMatchIds: voidMatchIds,
        voidedCount: voidMatchIds.length,
        snapshotAdded: voidMatchIds.length,
      }),
    );
  }
  const results = await db.batch(batch);
  const voidedCount = changesOf(results[1]);

  let windowBacklog: InjuryWindowBacklog = { liveMatchIds: [], finishedMatchIds: [] };
  let currentDay: number | null = null;
  const effectiveTeamId = effectiveStoredTeamId(core);
  if (seasonInfo) {
    const window = resolveInjuryWindow(
      { outDays: core.out_days, returnDay: core.return_day },
      seasonInfo,
    );
    if (window) {
      const clock = await loadTeamSeasonClock(db, effectiveTeamId, seasonInfo.seasonId);
      currentDay = clock.currentDay;
      try {
        const map = await listInjuryWindowBacklog(db, [
          {
            injuryId,
            teamId: effectiveTeamId,
            seasonId: seasonInfo.seasonId,
            eventMatchId: core.match_id,
            injuryDay: window.injuryDay,
            returnDay: window.returnDay,
          },
        ]);
        windowBacklog = map.get(injuryId) ?? windowBacklog;
      } catch (err) {
        console.warn("injury_heal_backlog_failed", injuryId, err);
      }
    }
  }

  const fresh = (await readInjuryCore(db, injuryId)) ?? core;
  const healedAt = fresh.healed_at ?? now;
  return {
    ok: true,
    id: injuryId,
    state: "healed",
    stateReason: "healed_manual",
    healedAt,
    healedSource: "manual",
    healConflict,
    voidedMatchIds: voidMatchIds,
    voidedCount,
    windowBacklog,
    currentDay,
  };
}

export interface UnhealOptions {
  actorUserId?: number | null;
}

export interface UnhealResult {
  ok: true;
  id: number;
  state: InjuryLifecycleState;
  stateReason: InjuryStateReason;
  healedAt: null;
  healedSource: null;
  autoHealPaused: boolean;
  restoredMatchIds: number[];
  restoredCount: number;
  restoredSkippedMatchIds: number[];
  windowBacklog: InjuryWindowBacklog | null;
  currentDay: number | null;
}

export type UnhealOutcome = UnhealResult | RecalcError;

/** 撤销伤愈（spec §10.5）：恢复快照 → 清 healed_at/source → auto_expand=1 时暂停自动伤愈 → 审计。 */
export async function unhealInjury(
  db: D1Database,
  injuryId: number,
  now: string,
  opts: UnhealOptions = {},
): Promise<UnhealOutcome> {
  const core = await readInjuryCore(db, injuryId);
  if (!core) return errorOf("injury_not_found", "登记不存在");

  const snapshot = parseSnapshot(core.heal_snapshot);
  const snapshotIds = Object.keys(snapshot).map((k) => Number(k));
  const snapshotJson = JSON.stringify(snapshot);

  const skippedRes = await db
    .prepare(
      `SELECT CAST(j.key AS INTEGER) AS match_id
         FROM json_each(?) j
        WHERE NOT EXISTS (
          SELECT 1 FROM match m WHERE m.id = CAST(j.key AS INTEGER)
        )`,
    )
    .bind(snapshotJson)
    .all<{ match_id: number }>();
  const restoredSkippedMatchIds = (skippedRes.results ?? []).map((r) => r.match_id);
  const restorable = snapshotIds.filter((id) => !restoredSkippedMatchIds.includes(id));

  const wasHealed = core.healed_at != null;
  const effectiveTeamId = effectiveStoredTeamId(core);
  const batch: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO injury_miss (injury_id, match_id, source, team_id)
         SELECT ?, CAST(j.key AS INTEGER),
                CASE WHEN j.value IN ('auto', 'manual') THEN j.value ELSE 'manual' END,
                CASE WHEN j.value = 'auto' THEN ? ELSE ? END
           FROM json_each(?) j
          WHERE EXISTS (SELECT 1 FROM match m WHERE m.id = CAST(j.key AS INTEGER))
         ON CONFLICT(injury_id, match_id) DO NOTHING`,
      )
      .bind(injuryId, effectiveTeamId, core.team_id, snapshotJson),
    db
      .prepare(
        `UPDATE injury
            SET healed_at = NULL,
                healed_source = NULL,
                heal_snapshot = NULL,
                auto_heal_paused = CASE WHEN auto_expand = 1 THEN 1 ELSE auto_heal_paused END
          WHERE id = ? AND healed_at IS NOT NULL`,
      )
      .bind(injuryId),
    db
      .prepare(`UPDATE injury SET heal_snapshot = NULL WHERE id = ? AND healed_at IS NULL`)
      .bind(injuryId),
  ];
  if (wasHealed || restorable.length > 0) {
    batch.push(
      auditStmt(db, opts.actorUserId ?? null, "injury_unheal", core.match_id, {
        injuryId,
        restoredMatchIds: restorable,
        restoredSkippedMatchIds,
        previousHealedSource: core.healed_source,
        paused: core.auto_expand === 1,
        at: now,
      }),
    );
  }
  const results = await db.batch(batch);
  const restoredCount = changesOf(results[0]);

  const fresh = (await readInjuryCore(db, injuryId)) ?? core;
  const resolution = await resolveEventSeason(db, core.match_id);
  const season =
    resolution &&
    resolution.reason === null &&
    resolution.seasonId != null &&
    resolution.kickoffWeek != null &&
    resolution.kickoffDay != null
      ? {
          seasonId: resolution.seasonId,
          seasonWeeks: resolution.seasonWeeks,
          kickoffWeek: resolution.kickoffWeek,
          kickoffDay: resolution.kickoffDay,
        }
      : null;
  const window = resolveInjuryWindow(
    { outDays: fresh.out_days, returnDay: fresh.return_day },
    season,
  );

  let clock: TeamSeasonClock = {
    currentDay: null,
    seasonClosed: false,
    hasUnscheduled: false,
    matchCount: 0,
    hasEntry: false,
  };
  let windowBacklog: InjuryWindowBacklog | null = null;
  const freshTeamId = effectiveStoredTeamId(fresh);
  if (season && window) {
    clock = await loadTeamSeasonClock(db, freshTeamId, season.seasonId);
    try {
      const map = await listInjuryWindowBacklog(db, [
        {
          injuryId,
          teamId: freshTeamId,
          seasonId: season.seasonId,
          eventMatchId: core.match_id,
          injuryDay: window.injuryDay,
          returnDay: window.returnDay,
        },
      ]);
      windowBacklog = map.get(injuryId) ?? { liveMatchIds: [], finishedMatchIds: [] };
    } catch (err) {
      console.warn("injury_unheal_backlog_failed", injuryId, err);
    }
  }

  const existing = await readExistingMisses(db, injuryId);
  const derived = deriveInjuryState(
    {
      ...coreStateInput(fresh, window, existing.map((m) => ({ status: m.status }))),
      healedAt: null,
      healedSource: null,
    },
    clock,
    windowBacklog,
  );

  return {
    ok: true,
    id: injuryId,
    state: derived.state,
    stateReason: derived.reason,
    healedAt: null,
    healedSource: null,
    autoHealPaused: fresh.auto_heal_paused === 1,
    restoredMatchIds: restorable,
    restoredCount,
    restoredSkippedMatchIds,
    windowBacklog,
    currentDay: clock.currentDay,
  };
}

// ───────────────────────── cron sweep（spec §8.9） ─────────────────────────

export interface SweepOptions {
  now?: string;
  budgetMs?: number;
  limit?: number;
  actorUserId?: number | null;
}

export interface SweepResult {
  ok: true;
  scanned: number;
  recalculated: number;
  healed: number;
  failed: Array<{ injuryId: number; code: string }>;
  deferred: number;
  results: RecalcResult[];
}

const SWEEP_IDS_SQL = `SELECT i.id
  FROM injury i
 WHERE i.auto_expand = 1
   AND COALESCE(i.healed_source, '') <> 'manual'
 ORDER BY (i.last_recalc_at IS NULL) DESC, i.last_recalc_at ASC, i.id ASC
 LIMIT ?`;

/**
 * 每轮最多 80 条自动登记，按 last_recalc_at 升序（NULL 最前）+ id 分页；
 * 每条完整重算（补行 / 撤销 / 结案），外层 20s 预算在记录之间检查。
 */
export async function sweepInjuryLifecycle(
  db: D1Database,
  now: string,
  opts: SweepOptions = {},
): Promise<SweepResult> {
  const limit = Math.min(opts.limit ?? MAX_SWEEP_INJURIES, MAX_SWEEP_INJURIES);
  const budgetMs = opts.budgetMs ?? DEFAULT_SWEEP_BUDGET_MS;
  const startedAt = Date.now();
  const idsRes = await db.prepare(SWEEP_IDS_SQL).bind(limit).all<{ id: number }>();
  const ids = (idsRes.results ?? []).map((r) => r.id);

  const result: SweepResult = {
    ok: true,
    scanned: ids.length,
    recalculated: 0,
    healed: 0,
    failed: [],
    deferred: 0,
    results: [],
  };

  for (let i = 0; i < ids.length; i += 1) {
    if (Date.now() - startedAt > budgetMs) {
      result.deferred = ids.length - i;
      break;
    }
    try {
      const outcome = await recalcInjuryLifecycle(db, ids[i], "cron", now, {
        actorUserId: opts.actorUserId ?? null,
        // 单条规划不按预算截断；外层循环预算由本函数控制。
        budgetMs: Infinity,
      });
      if (outcome.ok) {
        result.recalculated += 1;
        if (outcome.healed) result.healed += 1;
        result.results.push(outcome);
      } else {
        result.failed.push({ injuryId: ids[i], code: outcome.code });
      }
    } catch (err) {
      // 单条异常不能中断整轮 sweep；记失败，下一轮继续。
      console.warn("injury_lifecycle_sweep_row_failed", ids[i], err);
      result.failed.push({ injuryId: ids[i], code: "exception" });
    }
  }
  return result;
}

// ───────────────────── 转会同步与赛季末冻结（spec 2026-12-06 §5.2） ─────────────────────

export interface CurrentTeamRow {
  id: number;
  player_id: number;
  team_id: number;
  current_team_id: number | null;
  calendar_season_id: number | null;
}

export interface FreezeKey {
  teamId: number;
  seasonId: number;
}

export interface CurrentTeamReconcileStats {
  /** 参与对账的球员数（去重后）。 */
  players: number;
  /** 实际改写 current_team_id 的登记行数。 */
  changed: number;
  /** 因新队当季未参赛而保持原值的登记行数。 */
  blocked: number;
  /** 没有开放窗口（已离队 / 历史无履历）的球员数。 */
  missing: number;
}

// 每位球员取与 loadOpenTeamId 相同的「最新开放窗口」；一次查完再在内存里取首条。
const OPEN_TEAM_WINDOWS_SQL = `SELECT h.player_id, h.team_id
  FROM player_team_history h
 WHERE h.left_at IS NULL
   AND h.player_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))
 ORDER BY h.joined_at DESC, h.id DESC`;

const CURRENT_TEAM_CANDIDATES_SQL = `SELECT id, player_id, team_id, current_team_id, calendar_season_id
  FROM injury
 WHERE season_end_team_id IS NULL
   AND player_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))`;

const SET_CURRENT_TEAM_SQL = `UPDATE injury SET current_team_id = ?1
 WHERE season_end_team_id IS NULL
   AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?2))`;

// 冻结后展示队固定为 COALESCE(season_end_team_id, current_team_id, team_id)；
// 队名/队徽取冻结时刻的球队现行值。重复执行时 season_end_team_id 已非空，天然幂等。
const FREEZE_SEASON_END_SQL = `UPDATE injury
   SET season_end_team_id = COALESCE(season_end_team_id, current_team_id, team_id),
       season_end_team_name_snapshot = (
         SELECT t.name FROM team t
          WHERE t.id = COALESCE(injury.season_end_team_id, injury.current_team_id, injury.team_id)),
       season_end_team_logo_key_snapshot = (
         SELECT t.logo_key FROM team t
          WHERE t.id = COALESCE(injury.season_end_team_id, injury.current_team_id, injury.team_id))
 WHERE season_end_team_id IS NULL
   AND calendar_season_id = ?2
   AND COALESCE(season_end_team_id, current_team_id, team_id) = ?1`;

const FREEZE_CANDIDATES_SQL = `SELECT id, player_id, team_id, current_team_id, calendar_season_id
  FROM injury
 WHERE season_end_team_id IS NULL`;

function displayTeamId(row: Pick<CurrentTeamRow, "team_id" | "current_team_id">): number {
  return row.current_team_id ?? row.team_id;
}

function dedupePlayerIds(playerIds: number[]): number[] {
  return [...new Set(playerIds.filter((id) => Number.isInteger(id)))];
}

function dedupeFreezeKeys(keys: FreezeKey[]): FreezeKey[] {
  const seen = new Set<string>();
  const out: FreezeKey[] = [];
  for (const key of keys) {
    const k = `${key.teamId}:${key.seasonId}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(key);
  }
  return out;
}

async function readOpenTeamByPlayer(
  db: D1Database,
  playerIds: number[],
): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  if (playerIds.length === 0) return map;
  const res = await db
    .prepare(OPEN_TEAM_WINDOWS_SQL)
    .bind(JSON.stringify(playerIds))
    .all<{ player_id: number; team_id: number }>();
  for (const row of res.results ?? []) {
    // 结果已按 joined_at DESC, id DESC 排序，每人取第一条即最新开放窗口。
    if (!map.has(row.player_id)) map.set(row.player_id, row.team_id);
  }
  return map;
}

async function applyCurrentTeamUpdates(
  db: D1Database,
  byTeam: Map<number, number[]>,
): Promise<number> {
  if (byTeam.size === 0) return 0;
  const statements = [...byTeam.entries()].map(([teamId, ids]) =>
    db.prepare(SET_CURRENT_TEAM_SQL).bind(teamId, JSON.stringify(ids)),
  );
  const results = await db.batch(statements);
  let changes = 0;
  for (const res of results) changes += changesOf(res);
  return changes;
}

async function applyFreeze(
  db: D1Database,
  keys: FreezeKey[],
): Promise<number> {
  if (keys.length === 0) return 0;
  const statements = keys.map((key) =>
    db.prepare(FREEZE_SEASON_END_SQL).bind(key.teamId, key.seasonId),
  );
  const results = await db.batch(statements);
  let changes = 0;
  for (const res of results) changes += changesOf(res);
  return changes;
}

async function reconcileCurrentTeams(
  db: D1Database,
  playerIds: number[],
  reason: "roster_sync" | "cron",
): Promise<CurrentTeamReconcileStats> {
  const stats: CurrentTeamReconcileStats = {
    players: playerIds.length,
    changed: 0,
    blocked: 0,
    missing: 0,
  };
  if (playerIds.length === 0) return stats;

  const res = await db
    .prepare(CURRENT_TEAM_CANDIDATES_SQL)
    .bind(JSON.stringify(playerIds))
    .all<CurrentTeamRow>();
  const rows = res.results ?? [];
  if (rows.length === 0) return stats;

  const openTeams = await readOpenTeamByPlayer(db, playerIds);

  const allowed: CurrentTeamRow[] = [];
  const guardPairs: FreezeKey[] = [];
  const seenPairs = new Set<string>();
  const missingPlayers: number[] = [];
  for (const row of rows) {
    const openTeamId = openTeams.get(row.player_id);
    if (openTeamId == null) {
      if (reason === "roster_sync" && !missingPlayers.includes(row.player_id)) {
        missingPlayers.push(row.player_id);
      }
      stats.missing += 1;
      continue;
    }
    if (openTeamId === row.current_team_id) continue;
    if (row.calendar_season_id == null) {
      allowed.push(row);
      continue;
    }
    const k = `${openTeamId}:${row.calendar_season_id}`;
    if (!seenPairs.has(k)) {
      seenPairs.add(k);
      guardPairs.push({ teamId: openTeamId, seasonId: row.calendar_season_id });
    }
    allowed.push(row);
  }

  if (missingPlayers.length > 0) {
    console.warn("current_team_missing", { playerIds: missingPlayers });
  }

  // 新队当季没有参赛记录（未报名 / 赛季未映射）时不能把缺阵挂过去，保持原值等下一轮。
  const clocks = await loadTeamSeasonClocks(db, guardPairs);
  const byTeam = new Map<number, number[]>();
  for (const row of allowed) {
    const openTeamId = openTeams.get(row.player_id)!;
    if (row.calendar_season_id != null) {
      const clock = clocks.get(`${openTeamId}:${row.calendar_season_id}`);
      if (clock?.hasEntry !== true) {
        stats.blocked += 1;
        console.warn("injury_team_season_mismatch", {
          injuryId: row.id,
          from: row.current_team_id ?? row.team_id,
          to: openTeamId,
          seasonId: row.calendar_season_id,
        });
        continue;
      }
    }
    const bucket = byTeam.get(openTeamId);
    if (bucket) bucket.push(row.id);
    else byTeam.set(openTeamId, [row.id]);
  }

  stats.changed = await applyCurrentTeamUpdates(db, byTeam);
  return stats;
}

/**
 * 把未冻结登记（season_end_team_id IS NULL）的 current_team_id 跟到球员当前开放窗口。
 * 只写 current_team_id；calendar_season_id 非空且新队当季未参赛时保持原值并记日志。
 * 返回实际改写的行数。
 */
export async function updateInjuryCurrentTeam(
  db: D1Database,
  playerIds: number[],
  opts: { reason?: "roster_sync" | "cron" } = {},
): Promise<number> {
  const players = dedupePlayerIds(playerIds);
  if (players.length === 0) return 0;
  const stats = await reconcileCurrentTeams(db, players, opts.reason ?? "roster_sync");
  return stats.changed;
}

/**
 * 给定 (展示队, 赛季) 冻结：仅当该队赛季已关闭（有比赛、无未开赛、无进行中赛事）时，
 * 把展示队写进 season_end_team_id 并存下当时的队名/队徽。手动登记、已伤愈登记一并冻结；
 * 条件带 season_end_team_id IS NULL，重复调用不产生新写入。
 */
export async function freezeSeasonEndInjuries(
  db: D1Database,
  pairs: FreezeKey[],
): Promise<number> {
  const keys = dedupeFreezeKeys(pairs);
  if (keys.length === 0) return 0;
  const clocks = await loadTeamSeasonClocks(db, keys);
  const closed = keys.filter(
    (key) => clocks.get(`${key.teamId}:${key.seasonId}`)?.seasonClosed === true,
  );
  return applyFreeze(db, closed);
}

/**
 * cron 兜底（spec 2026-12-06 §6）：先把已关闭（展示队, 赛季）的登记冻结，
 * 再对没被冻结的登记按球员对账 current_team_id（遗留形态回填、休赛期转会等）。
 * 只写 current_team_id / season_end_*，不动 injury.team_id 和已完赛缺阵行。
 */
export async function freezeClosedSeasonInjuries(db: D1Database): Promise<number> {
  const res = await db.prepare(FREEZE_CANDIDATES_SQL).all<CurrentTeamRow>();
  const rows = res.results ?? [];
  if (rows.length === 0) return 0;

  const pairs: FreezeKey[] = [];
  const seenPairs = new Set<string>();
  for (const row of rows) {
    if (row.calendar_season_id == null) continue;
    const key = `${displayTeamId(row)}:${row.calendar_season_id}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    pairs.push({ teamId: displayTeamId(row), seasonId: row.calendar_season_id });
  }

  const clocks = await loadTeamSeasonClocks(db, pairs);
  const closedKeys = pairs.filter(
    (key) => clocks.get(`${key.teamId}:${key.seasonId}`)?.seasonClosed === true,
  );
  const frozen = await applyFreeze(db, closedKeys);

  const closedSet = new Set(closedKeys.map((key) => `${key.teamId}:${key.seasonId}`));
  const remaining = rows.filter(
    (row) =>
      row.calendar_season_id == null ||
      !closedSet.has(`${displayTeamId(row)}:${row.calendar_season_id}`),
  );
  const playerIds = dedupePlayerIds(remaining.map((row) => row.player_id));
  const stats = await reconcileCurrentTeams(db, playerIds, "cron");
  console.log("injury_current_team_reconcile", stats);
  return frozen;
}
