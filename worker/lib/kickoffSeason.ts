// 赛季级排期（S2）：赛季总览取数、整季体检、赛季级求解引擎、基线归档。
//
// 设计见 docs/design-season-scheduler.md：
//   season（赛季）→ segment（段，物理表仍是 round_window）→ slot（周/天/时刻）。
//   S1 落地只读总览 + revision 1 基线归档；S2 在这里补齐：
//     - scheduleSeason：整季（或指定段）一次解出 3 套可复现的候选方案；
//     - auditSeason / validateSeason：48h/64h/72h、两连主、末轮同开、容量、跨段相邻场。
//   S3 的赛季级五端点（preview/commit/publish/restore）以后也在这里接。
//
// 和窗口级接口的关系：
//   - 窗口级预览/提交/公布/回滚仍在 routes/admin/kickoff.ts，读写 match.kickoff_* 与
//     schedule_snapshot；本文件不碰 schedule_snapshot。
//   - 0039 起段与场次的挂接走 stage_round_window 映射表（见 stageRoundKey/DAO 一节），
//     两侧不再各自按 stage.kind/config_json.source/stream/round0 猜测；
//     kickoff.ts 的窗口取数与这里共用同一张表。
import { auditStmt } from "./audit";
import { sha256Hex } from "./crypto";
import { phaseForWeek, type Competition, type Stream } from "./kickoffCalendar";
import { listSeasonPins, type SeasonPin } from "./schedulePins";
import {
  absHours,
  mulberry32,
  parseTime,
  scheduleWindow,
  type History,
  type Slot,
  type SlotPreference,
} from "./kickoffScheduler";

// ---------- 类型 ----------

export type SeasonRow = {
  id: number;
  name: string;
  weeks: number;
};

export type SeasonSegment = {
  id: number;
  tournamentId: number;
  tournamentName: string;
  competition: Competition;
  stream: Stream;
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
  slotOverride: string | null;
  lockedAt: string | null;
  /** 该段挂的 stage id（0039 起直查 stage_round_window；一个窗口可同挂多个 stage，如 S9 冲刺/挑战组） */
  stageIds: number[];
};

export type SeasonMatch = {
  id: number;
  stageId: number;
  round: number;
  leg: number | null;
  slot: number;
  status: string;
  scoreHome: number | null;
  scoreAway: number | null;
  homeTeamId: number | null;
  awayTeamId: number | null;
  /** 主/客队名（entry→team JOIN 带出，赛历详情栏展示）；entry 悬空或对手未定时为 null，前端兜底「主队/客队」 */
  homeTeamName: string | null;
  awayTeamName: string | null;
  kickoffWeek: number | null;
  kickoffDay: number | null;
  kickoffTime: string | null;
  override: boolean;
  reason: string | null;
  /** 0039 映射查出来的段；null = 该 (stage, round, leg) 没有 stage_round_window 行（hard violation，归档时单列） */
  segmentId: number | null;
};

export type SeasonPlacement = {
  matchId: number;
  segmentId: number | null;
  week: number;
  day: number;
  time: string;
  override: boolean;
  reason: string | null;
  homeTeamId: number | null;
  awayTeamId: number | null;
};

/** 一段的时刻池：slot_override 优先，否则按周次的 phase 取 time_pool（S2）。 */
export type SegmentPool = {
  segmentId: number;
  /** day → 档位 */
  pool: Record<number, Slot[]>;
  dayStart: number;
  dayEnd: number;
  /** slot_override 生效（该轮窗口口径里视为已同开） */
  overridden: boolean;
  /** 该赛事 stream 的最后一轮（末轮同开约束挂在它上面） */
  lastRound: boolean;
};

export type SeasonData = {
  season: SeasonRow | null;
  segments: SeasonSegment[];
  /** 赛季内所有场次（含未排时刻的） */
  matches: SeasonMatch[];
  /** 已排时刻的场次（week/day/time 齐全） */
  placements: SeasonPlacement[];
  /** 已排时刻但映射不到段的场次（异常，归档时记 id） */
  unmatched: SeasonMatch[];
  /** 每段一条的时刻池（体检的容量/末轮同开、引擎的档位都从这里来） */
  pools: SegmentPool[];
  /** 0039 映射明细：体检把段翻成「赛事 · 第 N 轮」可读标签用（旧调用方可不传，退回 ID 文案） */
  stageRoundWindows?: StageRoundWindowDto[];
};

export type SeasonRule = {
  competition: "all" | Competition;
  minGapHours: number;
  softGapHours: number;
  reportGapHours: number;
  consecutiveHomeExempt: boolean;
  lastRoundSimultaneous: boolean;
};

export const DEFAULT_SEASON_RULE: Omit<SeasonRule, "competition"> = {
  minGapHours: 48,
  softGapHours: 64,
  reportGapHours: 72,
  consecutiveHomeExempt: true,
  lastRoundSimultaneous: true,
};

export type SeasonViolation = {
  matchId: number;
  /** hard = 拒绝提交；soft = 警告；report = 72h 备用约束，只报告不动门槛 */
  level: "hard" | "soft" | "report";
  reason: string;
  teamId?: number;
  segmentId?: number | null;
  /**
   * 同队间隔类违规牵涉两场：matchId 是后一场，relatedMatchId 是前一场。
   * 窗口级门槛靠它判断「另一条腿在不在本窗口」——两边都不在本窗口的预存冲突，
   * 本窗口重排修不了，不该卡窗口提交（Medium-2）。
   */
  relatedMatchId?: number;
  /**
   * 容量类违规（matchId=0）指向的档位：段 + 天 + 时刻。
   * 只用于把体检结果指到具体档位；commit 门槛不按钉子豁免任何硬冲突。
   */
  day?: number;
  time?: string;
  /**
   * 可读上下文（展示用）：id 仍是机器键，前端优先展示这些标签。
   * 旧调用方不传 matches / stageRoundWindows 时保持缺省，前端回落到 #id 文案。
   */
  matchLabel?: string;
  relatedMatchLabel?: string;
  teamName?: string;
  segmentLabel?: string;
  relatedSegmentLabel?: string;
  /**
   * 历史遗留：牵涉的场次全部已开赛/完赛（status !== pending），重排改不了。
   * 保留在 violations 里展示，但不计入指标、不卡提交/公布。
   */
  legacy?: boolean;
};

/** P2 解释落位：把某场假设放到一个 slot，问「会撞什么、同段别处怎么样」。 */
export type SeasonExplainInput = {
  matchId: number;
  segmentId: number;
  day: number;
  time: string;
};

export type SeasonExplainAlternative = {
  segmentId: number;
  day: number;
  time: string;
  /** 只统计本场（matchId / relatedMatchId）的违规，不含赛季既有的其他冲突 */
  counts: RuleImpactCounts;
};

export type SeasonExplain = {
  /** 段已公布：blockers 照常算，但不给 alternatives（锁定后不能改） */
  locked: boolean;
  /** 假设落位后与本场直接相关的违规（matchId 或 relatedMatchId 是本场） */
  blockers: SeasonViolation[];
  /** 同段池子里除当前 slot 外的档位，按本场违规数升序，最多 5 条 */
  alternatives: SeasonExplainAlternative[];
};

export type RevisionStatus = "draft" | "committed" | "published" | "restored";

export type RevisionMetrics = {
  segments: number;
  matches: number;
  scheduled: number;
  unmatchedMatchIds: number[];
  hard: number;
  soft: number;
};

export type SeasonRevisionSummary = {
  id: number;
  seasonId: number;
  revision: number;
  hash: string;
  status: RevisionStatus;
  lockedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  metrics: RevisionMetrics | null;
  note: string | null;
  assignmentCount: number;
};

export type ArchiveSeasonRevisionResult = SeasonRevisionSummary & {
  alreadyArchived: boolean;
  unmatchedMatchIds: number[];
};

// S3：赛季级五端点的业务错误码。
//   season_not_found / revision_not_found → 404
//   segment_not_found → 400（preview/commit 的 segmentIds 参数不合法）
//   empty_schedule / hash_mismatch / segment_locked → 409
export type SeasonRevisionErrorCode =
  | "season_not_found"
  | "empty_schedule"
  | "segment_not_found"
  | "revision_not_found"
  | "hash_mismatch"
  | "segment_locked"
  | "baseline_mismatch"
  | "revision_incomplete"
  | "restore_conflict"
  | "revision_conflict"
  | "invalid_schedule";

export class SeasonRevisionError extends Error {
  constructor(
    public readonly code: SeasonRevisionErrorCode,
    message: string
  ) {
    super(message);
    this.name = "SeasonRevisionError";
  }
}

/** P2 解释落位的业务错误：match_not_found → 404，其余 → 400（路由映射，不落 500）。 */
export type SeasonExplainErrorCode =
  | "match_not_found"
  | "match_not_pending"
  | "segment_not_found"
  | "segment_mismatch"
  | "teams_unknown"
  | "day_out_of_window"
  | "time_not_in_pool";

export class SeasonExplainError extends Error {
  constructor(
    public readonly code: SeasonExplainErrorCode,
    message: string
  ) {
    super(message);
    this.name = "SeasonExplainError";
  }
}

// ---------- 取数 ----------

type WindowRow = {
  id: number;
  season_id: number;
  tournament_id: number;
  stream: Stream;
  round: number;
  leg: number | null;
  week: number;
  day_start: number;
  day_end: number;
  slot_override: string | null;
  locked_at: string | null;
  tournament_name: string;
};

type MatchRow = {
  id: number;
  stage_id: number;
  round: number;
  leg: number | null;
  slot: number;
  status: string;
  score_home: number | null;
  score_away: number | null;
  home_team_id: number | null;
  away_team_id: number | null;
  home_team_name: string | null;
  away_team_name: string | null;
  kickoff_week: number | null;
  kickoff_day: number | null;
  kickoff_time: string | null;
  kickoff_override: number;
  kickoff_reason: string | null;
};

type SeasonRuleRow = {
  competition: string;
  min_gap_hours: number;
  soft_gap_hours: number;
  report_gap_hours: number;
  consecutive_home_exempt: number;
  last_round_simultaneous: number;
};

type RevisionRow = {
  id: number;
  season_id: number;
  revision: number;
  hash: string;
  status: string;
  locked_at: string | null;
  created_by: string | null;
  created_at: string;
  metrics_json: string | null;
  note: string | null;
  assignment_count: number;
};

export function competitionOf(name: string): Competition {
  if (name.includes("冠军杯")) return "cup";
  if (name.includes("次级")) return "sub";
  return "top";
}

// ---------- stage_round_window 映射（0039）：stage 轮次 → 排期窗口的正式口径 ----------
// stage 挂哪个窗口不再按 kind/source/stream/round0 猜，一律查 stage_round_window。

type StageRoundWindowRow = {
  stage_id: number;
  stage_round: number;
  leg: number;
  window_id: number;
  display_round: number | null;
};

/** 映射查表键：`${stageId}:${round}:${leg ?? 0}`；无腿/单腿记 0，与 stage_round_window.leg 同口径。 */
export function stageRoundKey(stageId: number, round: number, leg: number | null): string {
  return `${stageId}:${round}:${leg ?? 0}`;
}

/**
 * 赛季的映射原始行（一趟查回来给 map / segments / DTO 三用，别各查一遍）。
 * 表不存在（0039 迁移没跑）时 SQLite 会抛「no such table: stage_round_window」，
 * 由 worker/index.ts 的 onError 统一转成 503 + 修复指引，路由不用各自兜。
 */
async function stageRoundWindowRows(db: D1Database, seasonId: number): Promise<StageRoundWindowRow[]> {
  const { results } = await db
    .prepare(
      `SELECT m.stage_id, m.stage_round, m.leg, m.window_id, m.display_round
         FROM stage_round_window m
         JOIN round_window w ON w.id = m.window_id
        WHERE w.season_id = ?
        ORDER BY m.stage_id, m.stage_round, m.leg`
    )
    .bind(seasonId)
    .all<StageRoundWindowRow>();
  return results;
}

/** 赛季的「stage 轮次腿 → 窗口 id」全表；窗口按 season 圈定，跨季不串。 */
export async function getStageRoundWindowMap(
  db: D1Database,
  seasonId: number,
  rows?: StageRoundWindowRow[]
): Promise<Map<string, number>> {
  const list = rows ?? (await stageRoundWindowRows(db, seasonId));
  const map = new Map<string, number>();
  for (const row of list) {
    map.set(stageRoundKey(row.stage_id, row.stage_round, row.leg), row.window_id);
  }
  return map;
}

/** 一个窗口挂在哪些 stage 上（窗口级接口当 stageIds 用；S9 冲刺/挑战组窗口同挂两个 stage）。 */
export async function getWindowStageIds(db: D1Database, windowId: number): Promise<number[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT stage_id FROM stage_round_window WHERE window_id = ? ORDER BY stage_id`
    )
    .bind(windowId)
    .all<{ stage_id: number }>();
  return results.map((r) => r.stage_id);
}

export type StageRoundWindowDto = {
  stageId: number;
  stageRound: number;
  leg: number;
  windowId: number;
  displayRound: number | null;
};

/** GET /seasons/:id/schedule 的映射明细（stageRoundWindows 字段）。 */
export async function listStageRoundWindows(
  db: D1Database,
  seasonId: number,
  rows?: StageRoundWindowRow[]
): Promise<StageRoundWindowDto[]> {
  const list = rows ?? (await stageRoundWindowRows(db, seasonId));
  return list.map((r) => ({
    stageId: r.stage_id,
    stageRound: r.stage_round,
    leg: r.leg,
    windowId: r.window_id,
    displayRound: r.display_round,
  }));
}

async function loadSeasonSegments(
  db: D1Database,
  seasonId: number,
  mappingRows: StageRoundWindowRow[]
): Promise<SeasonSegment[]> {
  const { results: windows } = await db
    .prepare(
      `SELECT w.id, w.season_id, w.tournament_id, w.stream, w.round, w.leg, w.week,
              w.day_start, w.day_end, w.slot_override, w.locked_at,
              t.name AS tournament_name
         FROM round_window w
         JOIN tournament t ON t.id = w.tournament_id
        WHERE w.season_id = ?
        ORDER BY w.week, w.tournament_id, w.stream, w.round, w.leg`
    )
    .bind(seasonId)
    .all<WindowRow>();
  if (windows.length === 0) return [];

  // 0039：窗口挂哪些 stage 直查 stage_round_window，不再按 kind/source/stream/round0 猜。
  // mappingRows 已按 stage_id 升序，同窗的 stage 顺序天然稳定。
  const stageIdsByWindow = new Map<number, number[]>();
  for (const m of mappingRows) {
    const list = stageIdsByWindow.get(m.window_id);
    if (list) list.push(m.stage_id);
    else stageIdsByWindow.set(m.window_id, [m.stage_id]);
  }

  return windows.map((w) => ({
    id: w.id,
    tournamentId: w.tournament_id,
    tournamentName: w.tournament_name,
    competition: competitionOf(w.tournament_name),
    stream: w.stream,
    round: w.round,
    leg: w.leg,
    week: w.week,
    dayStart: w.day_start,
    dayEnd: w.day_end,
    slotOverride: w.slot_override,
    lockedAt: w.locked_at,
    stageIds: stageIdsByWindow.get(w.id) ?? [],
  }));
}

/** 场次落在哪个窗口：直查 stage_round_window 映射（stage + round + leg 都对上才算），缺失即 null。 */
function segmentIdForMatch(
  windowByStageRound: Map<string, number>,
  match: Pick<MatchRow, "stage_id" | "round" | "leg">
): number | null {
  return windowByStageRound.get(stageRoundKey(match.stage_id, match.round, match.leg)) ?? null;
}

/**
 * 赛季可见的 stage：该赛季有排期窗口的赛事下的全部 stage。
 * 刻意不依赖 stage_round_window——某个 stage 一行映射都没有时（stage 重建级联删、
 * 新建 stage、S10 未回填），它的场次也必须进总览/体检，否则「无映射 → hard」根本看不见，
 * 数量、revision 的 totalMatches、commit/publish 闸门全会跟着漏（评审 HIGH）。
 */
async function seasonStageIds(db: D1Database, seasonId: number): Promise<number[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT s.id AS id
         FROM stage s
         JOIN round_window w ON w.tournament_id = s.tournament_id
        WHERE w.season_id = ?
        ORDER BY s.id`
    )
    .bind(seasonId)
    .all<{ id: number }>();
  return results.map((r) => r.id);
}

async function loadSeasonMatches(
  db: D1Database,
  seasonId: number,
  windowByStageRound: Map<string, number>
): Promise<SeasonMatch[]> {
  const stageIds = await seasonStageIds(db, seasonId);
  if (stageIds.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT m.id, m.stage_id, m.round, m.leg, m.slot, m.status,
              m.score_home, m.score_away,
              m.kickoff_week, m.kickoff_day, m.kickoff_time,
              m.kickoff_override, m.kickoff_reason,
              he.team_id AS home_team_id, ae.team_id AS away_team_id,
              ht.name AS home_team_name, at.name AS away_team_name
         FROM match m
         LEFT JOIN entry he ON he.id = m.home_entry_id
         LEFT JOIN team ht ON ht.id = he.team_id
         LEFT JOIN entry ae ON ae.id = m.away_entry_id
         LEFT JOIN team at ON at.id = ae.team_id
        WHERE m.stage_id IN (SELECT value FROM json_each(?))
        ORDER BY m.id`
    )
    .bind(JSON.stringify(stageIds))
    .all<MatchRow>();
  return results.map((m) => ({
    id: m.id,
    stageId: m.stage_id,
    round: m.round,
    leg: m.leg,
    slot: m.slot,
    status: m.status,
    scoreHome: m.score_home,
    scoreAway: m.score_away,
    homeTeamId: m.home_team_id,
    awayTeamId: m.away_team_id,
    homeTeamName: m.home_team_name,
    awayTeamName: m.away_team_name,
    kickoffWeek: m.kickoff_week,
    kickoffDay: m.kickoff_day,
    kickoffTime: m.kickoff_time,
    override: m.kickoff_override === 1,
    reason: m.kickoff_reason,
    segmentId: segmentIdForMatch(windowByStageRound, m),
  }));
}

/** 赛季总览取数：赛季 + 段 + 场次 + 已排时刻 + 每段时刻池。 */
export async function loadSeasonData(db: D1Database, seasonId: number): Promise<SeasonData> {
  const season = await db
    .prepare(`SELECT id, name, weeks FROM season WHERE id = ?`)
    .bind(seasonId)
    .first<SeasonRow>();
  if (!season) {
    return { season: null, segments: [], matches: [], placements: [], unmatched: [], pools: [] };
  }
  // 映射行只查一趟：segments 的 stageIds、场次查表 map、GET schedule 的明细 DTO 三用。
  const mappingRows = await stageRoundWindowRows(db, seasonId);
  const segments = await loadSeasonSegments(db, seasonId, mappingRows);
  const windowByStageRound = await getStageRoundWindowMap(db, seasonId, mappingRows);
  const matches = await loadSeasonMatches(db, seasonId, windowByStageRound);
  const placements: SeasonPlacement[] = [];
  for (const m of matches) {
    if (m.kickoffWeek == null || m.kickoffDay == null || m.kickoffTime == null) continue;
    placements.push({
      matchId: m.id,
      segmentId: m.segmentId,
      week: m.kickoffWeek,
      day: m.kickoffDay,
      time: m.kickoffTime,
      override: m.override,
      reason: m.reason,
      homeTeamId: m.homeTeamId,
      awayTeamId: m.awayTeamId,
    });
  }
  const unmatched = matches.filter(
    (m) =>
      m.segmentId == null &&
      m.kickoffWeek != null &&
      m.kickoffDay != null &&
      m.kickoffTime != null
  );
  const pools = await loadSeasonPools(db, seasonId, segments);
  const stageRoundWindows = await listStageRoundWindows(db, seasonId, mappingRows);
  return { season, segments, matches, placements, unmatched, pools, stageRoundWindows };
}

/** 解析 round_window.slot_override；口径与 routes/admin/kickoff.ts 的 parseOverride 一致。 */
function parseSlotOverride(raw: string | null, dayEnd: number): { day: number; slots: Slot[] } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    // 兼容 0031 刚落地时的旧形态（纯数组，视为窗口最后一天）
    if (Array.isArray(v)) return { day: dayEnd, slots: cleanSlots(v) };
    const o = v as { day?: number; slots?: unknown };
    if (o && Number.isInteger(o.day) && Array.isArray(o.slots))
      return { day: o.day!, slots: cleanSlots(o.slots) };
  } catch {
    /* 坏 JSON 当没有覆盖 */
  }
  return null;
}

function slotCountOf(pool: SegmentPool): number {
  return Object.values(pool.pool).reduce((n, slots) => n + slots.length, 0);
}

/** 池子里的脏时刻（"99:99"、空串）不能让求解器在 parseTime 上抛 500；直接当无效档位丢掉。 */
function cleanSlots(raw: unknown): Slot[] {
  if (!Array.isArray(raw)) return [];
  const out: Slot[] = [];
  for (const v of raw) {
    const s = v as Partial<Slot>;
    if (typeof s?.time !== "string") continue;
    try {
      parseTime(s.time);
      out.push({ time: s.time, cap: typeof s.cap === "number" && s.cap > 0 ? s.cap : 1 });
    } catch {
      /* 脏时刻丢弃 */
    }
  }
  return out;
}

/**
 * 每段的时刻池：slot_override 优先，否则 time_pool（phase 由周次推出）。
 * 口径与 routes/admin/kickoff.ts 的 poolFor 一致（S3 收口时合并）；
 * 这里只给「原始池 + 是否末轮」，末轮要不要折叠由 season_rule 决定（见 effectivePoolOf）。
 * 周次超出 1–31 等异常数据按「没有池子」处理：求解会把段记进 blockedSegmentIds。
 */
async function loadSeasonPools(
  db: D1Database,
  seasonId: number,
  segments: SeasonSegment[]
): Promise<SegmentPool[]> {
  if (segments.length === 0) return [];
  const { results: maxRows } = await db
    .prepare(
      `SELECT tournament_id, stream, MAX(round) AS m
         FROM round_window WHERE season_id = ? GROUP BY tournament_id, stream`
    )
    .bind(seasonId)
    .all<{ tournament_id: number; stream: string; m: number | null }>();
  const maxRoundKey = new Map(maxRows.map((r) => [`${r.tournament_id}|${r.stream}`, r.m]));

  const poolCache = new Map<string, Record<number, Slot[]>>();
  const loadPhasePool = async (phase: string, competition: string): Promise<Record<number, Slot[]>> => {
    const cached = poolCache.get(`${phase}|${competition}`);
    if (cached) return cached;
    const { results } = await db
      .prepare(`SELECT day, slots FROM time_pool WHERE season_id = ? AND phase = ? AND competition = ?`)
      .bind(seasonId, phase, competition)
      .all<{ day: number; slots: string }>();
    const pool: Record<number, Slot[]> = {};
    for (const row of results) {
      try {
        pool[row.day] = cleanSlots(JSON.parse(row.slots));
      } catch {
        pool[row.day] = [];
      }
    }
    poolCache.set(`${phase}|${competition}`, pool);
    return pool;
  };

  const out: SegmentPool[] = [];
  for (const seg of segments) {
    const override = parseSlotOverride(seg.slotOverride, seg.dayEnd);
    let pool: Record<number, Slot[]>;
    let dayStart = seg.dayStart;
    let dayEnd = seg.dayEnd;
    let overridden = false;
    if (override && override.slots.length > 0) {
      pool = { [override.day]: override.slots };
      dayStart = override.day;
      dayEnd = override.day;
      overridden = true;
    } else {
      pool = {};
      let phase: string | null = null;
      try {
        phase = phaseForWeek(seg.week);
      } catch {
        // 周次超界：没有池子，调用方按「无档位」处理
      }
      if (phase != null) {
        // D1/解析错误不能吞：否则总览会把「读不到池子」伪装成「没配池子」。
        pool = await loadPhasePool(phase, seg.competition);
      }
    }
    const maxRound = maxRoundKey.get(`${seg.tournamentId}|${seg.stream}`) ?? null;
    out.push({
      segmentId: seg.id,
      pool,
      dayStart,
      dayEnd,
      overridden,
      lastRound: maxRound != null && seg.round === maxRound,
    });
  }
  return out;
}

// ---------- 规则 ----------

function ruleFromRow(row: SeasonRuleRow): SeasonRule {
  return {
    competition: row.competition as "all" | Competition,
    minGapHours: row.min_gap_hours,
    softGapHours: row.soft_gap_hours,
    reportGapHours: row.report_gap_hours,
    consecutiveHomeExempt: row.consecutive_home_exempt === 1,
    lastRoundSimultaneous: row.last_round_simultaneous === 1,
  };
}

/** 赛季规则：永远带一条 'all'（DB 没有就用内置默认值），competition 行覆盖它。 */
export async function loadSeasonRules(db: D1Database, seasonId: number): Promise<SeasonRule[]> {
  const { results } = await db
    .prepare(
      `SELECT competition, min_gap_hours, soft_gap_hours, report_gap_hours,
              consecutive_home_exempt, last_round_simultaneous
         FROM season_rule
        WHERE season_id = ?
        ORDER BY competition`
    )
    .bind(seasonId)
    .all<SeasonRuleRow>();
  const byCompetition = new Map<string, SeasonRule>();
  byCompetition.set("all", { competition: "all", ...DEFAULT_SEASON_RULE });
  for (const row of results) byCompetition.set(row.competition, ruleFromRow(row));
  return [...byCompetition.values()].sort((a, b) =>
    a.competition === "all" ? -1 : b.competition === "all" ? 1 : a.competition.localeCompare(b.competition)
  );
}

// ---------- 规则读写与影响试算（P1） ----------

/** 违规按 hard/soft/report 分档计数（影响试算与规则对比共用）。 */
export type RuleImpactCounts = { hard: number; soft: number; report: number };

export type SeasonRuleImpact = {
  before: RuleImpactCounts;
  after: RuleImpactCounts;
  delta: RuleImpactCounts;
  byCompetition: Array<{
    competition: Competition | "all";
    before: RuleImpactCounts;
    after: RuleImpactCounts;
  }>;
};

export function countsOf(violations: SeasonViolation[]): RuleImpactCounts {
  return {
    hard: violations.filter((v) => v.level === "hard").length,
    soft: violations.filter((v) => v.level === "soft").length,
    report: violations.filter((v) => v.level === "report").length,
  };
}

/** 规则集的静态校验：null = 合法，否则返回给用户看的原因（路由直接 400）。 */
export function validateSeasonRuleSet(rules: SeasonRule[]): string | null {
  if (!Array.isArray(rules)) return "rules 必须是数组";
  if (rules.length === 0) return "规则不能为空";
  const seen = new Set<string>();
  for (const r of rules) {
    // 请求体来自客户端：数组里可能是 null/标量，不能让这里抛异常把 PUT 打成 500。
    if (r == null || typeof r !== "object") return "规则格式不合法";
    if (!["all", "top", "sub", "cup"].includes(r.competition)) return `未知赛事类型：${r.competition}`;
    if (seen.has(r.competition)) return `赛事类型重复：${r.competition}`;
    seen.add(r.competition);
    if (typeof r.consecutiveHomeExempt !== "boolean" || typeof r.lastRoundSimultaneous !== "boolean")
      return "consecutiveHomeExempt / lastRoundSimultaneous 必须是布尔值";
    for (const [key, value] of Object.entries({
      minGapHours: r.minGapHours,
      softGapHours: r.softGapHours,
      reportGapHours: r.reportGapHours,
    })) {
      // DB 是权威（CHECK min_gap_hours > 0）：三档下限是 1，上限按 spec 到 336。
      if (!Number.isInteger(value) || value < 1 || value > 336) return `${key} 必须是 1..336 的整数`;
    }
    if (!(r.minGapHours <= r.softGapHours && r.softGapHours <= r.reportGapHours))
      return "间隔必须满足 min <= soft <= report";
  }
  if (!seen.has("all")) return "必须包含 all 行";
  return null;
}

/**
 * 全量替换赛季规则：先读旧规则做审计 before，再在同一个 batch 里
 * DELETE + 逐行 INSERT（布尔写 1/0，updated_by 记操作者）+ audit_log，
 * 最后用 loadSeasonRules 回读，返回的即是下一次体检会用的规则。
 */
export async function saveSeasonRules(
  db: D1Database,
  seasonId: number,
  rules: SeasonRule[],
  actorUserId: number | null
): Promise<SeasonRule[]> {
  const before = await loadSeasonRules(db, seasonId);
  const updatedBy = actorUserId == null ? null : String(actorUserId);
  const stmts: D1PreparedStatement[] = [
    db.prepare("DELETE FROM season_rule WHERE season_id = ?").bind(seasonId),
    ...rules.map((r) =>
      db
        .prepare(
          `INSERT INTO season_rule
             (season_id, competition, min_gap_hours, soft_gap_hours, report_gap_hours,
              consecutive_home_exempt, last_round_simultaneous, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          seasonId,
          r.competition,
          r.minGapHours,
          r.softGapHours,
          r.reportGapHours,
          r.consecutiveHomeExempt ? 1 : 0,
          r.lastRoundSimultaneous ? 1 : 0,
          updatedBy
        )
    ),
    auditStmt(db, actorUserId, "season_rule_update", seasonId, { before, after: rules }, "season"),
  ];
  await db.batch(stmts);
  return loadSeasonRules(db, seasonId);
}

/**
 * 规则影响试算（只读）：同一份全季数据分别按「库里现有规则」与「候选规则」体检，
 * 对比 hard/soft/report 违规条数。byCompetition 按场次所属段（R2：match.segmentId 优先，
 * segmentId 为空时用 stageId 映射到段）归到赛事桶；matchId 0 的池容量违规和归不了桶的
 * 违规计入 "all"。
 */
export async function impactSeasonRules(
  db: D1Database,
  seasonId: number,
  rules: SeasonRule[]
): Promise<SeasonRuleImpact> {
  const data = await loadSeasonData(db, seasonId);
  const beforeRules = await loadSeasonRules(db, seasonId);
  const beforeViolations = auditSeason(data, beforeRules).violations;
  const afterViolations = auditSeason(data, rules).violations;
  const before = countsOf(beforeViolations);
  const after = countsOf(afterViolations);
  const delta: RuleImpactCounts = {
    hard: after.hard - before.hard,
    soft: after.soft - before.soft,
    report: after.report - before.report,
  };

  const segmentById = new Map(data.segments.map((s) => [s.id, s]));
  const segmentByStage = new Map<number, SeasonSegment>();
  for (const seg of data.segments) {
    for (const stageId of seg.stageIds) {
      if (!segmentByStage.has(stageId)) segmentByStage.set(stageId, seg);
    }
  }
  const competitionByMatch = new Map<number, Competition>();
  for (const m of data.matches) {
    const seg = m.segmentId != null ? segmentById.get(m.segmentId) : segmentByStage.get(m.stageId);
    if (seg) competitionByMatch.set(m.id, seg.competition);
  }

  const competitions = new Set<Competition>(competitionByMatch.values());
  const buckets: Array<Competition | "all"> = ["all", ...[...competitions].sort()];
  const byCompetition = buckets.map((competition) => {
    const pick = (violations: SeasonViolation[]): RuleImpactCounts =>
      countsOf(
        violations.filter((v) =>
          competition === "all"
            ? v.matchId === 0 || !competitionByMatch.has(v.matchId)
            : competitionByMatch.get(v.matchId) === competition
        )
      );
    return { competition, before: pick(beforeViolations), after: pick(afterViolations) };
  });

  return { before, after, delta, byCompetition };
}

export function resolveSeasonRule(rules: SeasonRule[], competition: Competition | null): SeasonRule {
  if (competition) {
    const exact = rules.find((r) => r.competition === competition);
    if (exact) return exact;
  }
  return rules.find((r) => r.competition === "all") ?? { competition: "all", ...DEFAULT_SEASON_RULE };
}

// ---------- 体检 ----------

/** 20:00 及以后算晚场。设计只要求「晚场占比」，没有给阈值，这里按 20:00 钉死。 */
const LATE_KICKOFF_MINUTES = 20 * 60;
/**
 * 「连续负荷」= 每队在任意连续 168h（一周）窗口内的最多场次，取全季各队最大值。
 * 设计同样没给数值定义，按「周内连场密度」钉死：它对换天/换时刻最敏感，也最直观。
 */
const CONSECUTIVE_LOAD_WINDOW_HOURS = 168;

export type SeasonMetrics = {
  /** 硬冲突数（拒绝提交） */
  hard: number;
  /** 软冲突数（64h 非两连主等） */
  soft: number;
  /** 72h 备用约束的命中数（只报告） */
  report: number;
  /** 全季同队相邻两场的最小间隔（小时）；一对都没有时为 null */
  minGapHours: number | null;
  /** 晚场占比（0–1） */
  lateRatio: number;
  /** 每队在任意连续 168h 窗口内的最大场次，取全队最大值 */
  maxConsecutiveLoad: number;
};

export type SeasonAudit = { violations: SeasonViolation[]; metrics: SeasonMetrics };

type SeasonAuditInput = Pick<SeasonData, "placements" | "segments"> & {
  pools?: SegmentPool[];
  season?: SeasonRow | null;
  /** 0039：给了就连未排场次一起查「没有窗口映射」；不给则维持旧口径（只查已排的）。 */
  matches?: SeasonMatch[];
  /** 0039：给了就把段翻成「赛事 · 第 N 轮」可读标签；不给则保持 ID 口径。 */
  stageRoundWindows?: StageRoundWindowDto[];
};

const STREAM_LABEL_FALLBACK: Record<string, string> = {
  league: "联赛",
  playoff: "季后赛",
  group: "小组赛",
  elim: "淘汰赛",
  qualifier: "资格赛",
};

const CUP_ELIM_STAGE_NAMES = ["1/4 决赛", "半决赛", "决赛"] as const;

/**
 * 排期段的人类可读标签（赛事 · 轮次），与前端 roundDisplayOf 同口径。
 * 缺 tournamentName 或映射时返回 undefined，调用方回落旧文案。
 */
function seasonSegmentLabel(
  seg: SeasonSegment,
  mappings: StageRoundWindowDto[] | undefined
): string | undefined {
  if (!seg.tournamentName) return undefined;
  const rows = (mappings ?? []).filter((r) => r.windowId === seg.id);
  const displayRound = rows.length > 0 ? rows[0]!.displayRound : undefined;
  const stageId = rows[0]?.stageId;
  const stageRoundCount =
    stageId == null
      ? undefined
      : Math.max(
          0,
          ...(mappings ?? [])
            .filter((r) => r.stageId === stageId && r.displayRound != null)
            .map((r) => r.displayRound as number)
        ) || undefined;
  const legPart = seg.leg != null ? `（第 ${seg.leg} 回合）` : "";
  let roundText: string;
  if (displayRound === undefined) {
    const streamLabel = STREAM_LABEL_FALLBACK[seg.stream] ?? seg.stream;
    roundText = `${streamLabel}第 ${seg.round} 轮${legPart}`;
  } else if (displayRound == null) {
    const legText = seg.leg === 1 ? "首回合" : seg.leg === 2 ? "次回合" : null;
    roundText = legText ? `升级附加赛 · ${legText}` : "升级附加赛";
  } else if (seg.competition === "cup" && seg.stream === "elim") {
    const stageName =
      stageRoundCount === CUP_ELIM_STAGE_NAMES.length
        ? CUP_ELIM_STAGE_NAMES[displayRound - 1]
        : undefined;
    roundText =
      stageName != null
        ? `${stageName}${legPart}`
        : `淘汰赛第 ${displayRound} 轮${legPart}`;
  } else if (seg.competition === "sub" && seg.stream === "playoff") {
    roundText = `决赛阶段第 ${displayRound} 轮`;
  } else {
    const streamLabel = STREAM_LABEL_FALLBACK[seg.stream] ?? seg.stream;
    roundText = `${streamLabel}第 ${displayRound} 轮${legPart}`;
  }
  return `${seg.tournamentName} · ${roundText}`;
}

/**
 * 整季体检 + 指标（S2 完整版）。一次扫描覆盖：
 *   1. 映射不到窗口的场次（hard，0039 起含未排的：给了 matches 就一起查）；
 *   2. 同队间隔：全季 placements 混在一个时间轴上，跨赛事、跨段、前后相邻场全覆盖
 *      —— gap < minGap（48h）hard；gap < softGap（64h）且非两连主 soft；gap < reportGap（72h）report；
 *   3. 档位池：天数越界 / 时刻不在池子 / 同段同档超容量（越窗 override 的场豁免）；
 *   4. 末轮同开：该赛事 stream 的最后一轮所有场次压到同一天同一时刻（规则可关）。
 * 池检查只对「配了池子的段」生效（库里没配 time_pool 时无从校验，跳过不报假冲突）。
 */
export function auditSeason(
  data: SeasonAuditInput,
  rules: SeasonRule[] = []
): SeasonAudit {
  const pools = data.pools ?? [];
  const poolsById = new Map(pools.map((p) => [p.segmentId, p]));
  const ruleCache = new Map<number, SeasonRule>();
  const ruleFor = (segmentId: number | null): SeasonRule => {
    if (segmentId == null) return resolveSeasonRule(rules, null);
    const cached = ruleCache.get(segmentId);
    if (cached) return cached;
    const seg = data.segments.find((s) => s.id === segmentId);
    const rule = resolveSeasonRule(rules, seg?.competition ?? null);
    ruleCache.set(segmentId, rule);
    return rule;
  };

  const placements = data.placements;
  const segmentsById = new Map(data.segments.map((s) => [s.id, s]));
  const matchStatusById = new Map((data.matches ?? []).map((m) => [m.id, m.status]));
  const out: SeasonViolation[] = [];

  // 可读上下文（展示用）：场次对阵、球队名、排期段标签。取不到时保持 undefined，前端回落 #id。
  const matchesById = new Map((data.matches ?? []).map((m) => [m.id, m]));
  const placementsByMatchId = new Map(placements.map((p) => [p.matchId, p]));
  const teamNameById = new Map<number, string>();
  for (const m of data.matches ?? []) {
    if (m.homeTeamId != null && m.homeTeamName) teamNameById.set(m.homeTeamId, m.homeTeamName);
    if (m.awayTeamId != null && m.awayTeamName) teamNameById.set(m.awayTeamId, m.awayTeamName);
  }
  const matchLabelOf = (matchId: number): string | undefined => {
    const m = matchesById.get(matchId);
    if (!m) return undefined;
    if (m.homeTeamName == null && m.awayTeamName == null) return undefined;
    return `${m.homeTeamName ?? "主队"} vs ${m.awayTeamName ?? "客队"}`;
  };
  const segmentLabelCache = new Map<number, string | undefined>();
  const segmentLabelFor = (segmentId: number | null | undefined): string | undefined => {
    if (segmentId == null) return undefined;
    if (segmentLabelCache.has(segmentId)) return segmentLabelCache.get(segmentId);
    const seg = segmentsById.get(segmentId);
    // 只有带排期窗口映射的调用方（loadSeasonData）才切到可读文案；旧的纯体检调用保持原串。
    const label =
      data.stageRoundWindows != null && seg
        ? seasonSegmentLabel(seg, data.stageRoundWindows)
        : undefined;
    segmentLabelCache.set(segmentId, label);
    return label;
  };

  // 没有窗口映射：已排的从 placements 里查，未排的从 matches 里补（同一场只报一次）。
  const unmappedScheduled = new Set<number>();
  for (const p of placements) {
    if (p.segmentId == null) {
      out.push({ matchId: p.matchId, level: "hard", reason: "该场次没有窗口映射" });
      unmappedScheduled.add(p.matchId);
    }
  }
  if (data.matches) {
    for (const m of data.matches) {
      if (m.segmentId != null || unmappedScheduled.has(m.id)) continue;
      out.push({ matchId: m.id, level: "hard", reason: "该场次没有窗口映射" });
    }
  }

  // 脏数据兜底：坏 week/time 只报 hard，不让 validateSeason 抛异常把整页/整条写路径打成 500。
  const maxWeek = data.season?.weeks ?? 31;
  const checkable: SeasonPlacement[] = [];
  for (const p of placements) {
    let ok = true;
    if (!Number.isInteger(p.week) || p.week < 1 || p.week > maxWeek) {
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: p.segmentId,
        reason: `第 ${p.week} 周超出赛季范围 1–${maxWeek}`,
      });
      ok = false;
    }
    // day 是独立维度，不能因为段没配池子/是越窗 override 就跳过；
    // 0/8/9 这类脏 day 必须报 hard，否则会被审计和 restore 原样吞掉。
    if (!Number.isInteger(p.day) || p.day < 1 || p.day > 7) {
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: p.segmentId,
        reason: `第 ${p.day} 天不是合法比赛日 1–7`,
      });
      ok = false;
    }
    try {
      parseTime(p.time);
    } catch {
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: p.segmentId,
        reason: `时刻 ${p.time} 不是合法 HH:MM`,
      });
      ok = false;
    }
    if (ok) checkable.push(p);
  }

  // 同队间隔：跨赛事、跨段、前后相邻场次的同队间隔
  type Entry = { at: number; p: SeasonPlacement };
  const byTeam = new Map<number, Entry[]>();
  for (const p of checkable) {
    const at = absHours(p.week, p.day, p.time);
    for (const team of [p.homeTeamId, p.awayTeamId]) {
      if (team == null) continue;
      const list = byTeam.get(team);
      const entry = { at, p };
      if (list) list.push(entry);
      else byTeam.set(team, [entry]);
    }
  }

  let pairs = 0;
  let minGap = Number.POSITIVE_INFINITY;
  let maxLoad = 0;
  for (const [team, list] of byTeam) {
    list.sort((a, b) => a.at - b.at || a.p.matchId - b.p.matchId);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1];
      const cur = list[i];
      const gap = cur.at - prev.at;
      pairs += 1;
      if (gap < minGap) minGap = gap;
      const rule = ruleFor(cur.p.segmentId);
      // 两连主：只影响软约束（64h）豁免；48h 硬线一律不豁免
      const exempt =
        rule.consecutiveHomeExempt && prev.p.homeTeamId === team && cur.p.homeTeamId === team;
      // 有队名 / 对手场次信息时出可读文案；上下文缺失（旧调用方 / 合成数据）保持旧文案不动。
      const teamName = teamNameById.get(team);
      const teamLabel = teamName ?? `队伍 ${team}`;
      const prevMatchLabel = matchLabelOf(prev.p.matchId);
      const prevSegLabel = segmentLabelFor(prev.p.segmentId);
      const prevText = prevMatchLabel
        ? `上一场：${prevMatchLabel}${prevSegLabel ? `（${prevSegLabel}）` : ""}`
        : null;
      const readable = teamName != null || prevText != null;
      if (gap < rule.minGapHours) {
        out.push({
          matchId: cur.p.matchId,
          relatedMatchId: prev.p.matchId,
          level: "hard",
          teamId: team,
          segmentId: cur.p.segmentId,
          reason: readable
            ? `${teamLabel} 与上一场间隔 ${gap.toFixed(1)}h < ${rule.minGapHours}h${prevText ? `（${prevText}）` : ""}`
            : `队伍 ${team} 间隔 ${gap.toFixed(1)}h < ${rule.minGapHours}h`,
        });
      } else if (gap < rule.softGapHours && !exempt) {
        out.push({
          matchId: cur.p.matchId,
          relatedMatchId: prev.p.matchId,
          level: "soft",
          teamId: team,
          segmentId: cur.p.segmentId,
          reason: readable
            ? `${teamLabel} 与上一场间隔 ${gap.toFixed(1)}h < ${rule.softGapHours}h（非两连主${prevText ? `；${prevText}` : ""}）`
            : `队伍 ${team} 间隔 ${gap.toFixed(1)}h < ${rule.softGapHours}h（非两连主）`,
        });
      } else if (gap < rule.reportGapHours) {
        out.push({
          matchId: cur.p.matchId,
          relatedMatchId: prev.p.matchId,
          level: "report",
          teamId: team,
          segmentId: cur.p.segmentId,
          reason: readable
            ? `${teamLabel} 与上一场间隔 ${gap.toFixed(1)}h < ${rule.reportGapHours}h（备用报告${prevText ? `；${prevText}` : ""}）`
            : `队伍 ${team} 间隔 ${gap.toFixed(1)}h < ${rule.reportGapHours}h（备用报告）`,
        });
      }
    }
    // 连续负荷：以每场开球为锚，数 [锚点, 锚点+168h) 窗口内的场次
    let k = 0;
    for (let i = 0; i < list.length; i += 1) {
      while (list[i].at - list[k].at >= CONSECUTIVE_LOAD_WINDOW_HOURS) k += 1;
      maxLoad = Math.max(maxLoad, i - k + 1);
    }
  }

  // 档位池：天数 / 时刻 / 容量。越窗 override 的场是人工决定，不做池校验。
  type CapSlot = { segmentId: number; day: number; time: string };
  const capUsed = new Map<string, number>();
  const capMeta = new Map<string, CapSlot>();
  for (const p of checkable) {
    if (p.override || p.segmentId == null) continue;
    const seg = segmentsById.get(p.segmentId);
    const segLabel = segmentLabelFor(p.segmentId);
    if (seg && p.week !== seg.week) {
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: p.segmentId,
        reason: segLabel
          ? `${segLabel}：第 ${p.week} 周与排期段第 ${seg.week} 周不一致`
          : `第 ${p.week} 周与排期段第 ${seg.week} 周不一致`,
      });
    }
    const pool = poolsById.get(p.segmentId);
    if (!pool) continue;
    if (p.day < pool.dayStart || p.day > pool.dayEnd) {
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: p.segmentId,
        reason: segLabel
          ? `${segLabel}：第 ${p.day} 天不在排期段 ${pool.dayStart}–${pool.dayEnd}`
          : `第 ${p.day} 天不在排期段 ${pool.dayStart}–${pool.dayEnd}`,
      });
    }
    // 空池也要先校验天/周，否则 day=0/9 的脏数据会被 continue 放过去。
    if (slotCountOf(pool) === 0) continue;
    const slots = pool.pool[p.day] ?? [];
    if (!slots.some((s) => s.time === p.time)) {
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: p.segmentId,
        reason: segLabel
          ? `${segLabel}：时刻 ${p.time} 不在第 ${p.day} 天可用时刻池`
          : `时刻 ${p.time} 不在第 ${p.day} 天的池子`,
      });
    }
    const key = `${p.segmentId}|${p.day}|${p.time}`;
    capUsed.set(key, (capUsed.get(key) ?? 0) + 1);
    capMeta.set(key, { segmentId: p.segmentId, day: p.day, time: p.time });
  }
  for (const [key, n] of capUsed) {
    const meta = capMeta.get(key)!;
    const pool = poolsById.get(meta.segmentId);
    const slot = pool?.pool[meta.day]?.find((s) => s.time === meta.time);
    // 时刻不在池子里的已经在上面逐场报过，这里不再叠一条「容量」
    if (!slot || n <= slot.cap) continue;
    // 末轮同开的段：引擎折叠到同档时容量放开到整轮场次（cap=max(playable,1)），审计对齐口径；
    // 是否真的同开由下面的末轮检查单独把关，这里不再重复报容量。
    if (pool?.lastRound && ruleFor(meta.segmentId).lastRoundSimultaneous) continue;
    const segLabel = segmentLabelFor(meta.segmentId);
    out.push({
      matchId: 0,
      level: "hard",
      segmentId: meta.segmentId,
      day: meta.day,
      time: meta.time,
      reason: segLabel
        ? `${segLabel}：第 ${meta.day} 天 ${meta.time} 档最多 ${slot.cap} 场，实际排了 ${n} 场`
        : `第 ${meta.day} 天 ${meta.time} 档超出容量 ${n}/${slot.cap}`,
    });
  }

  // 末轮同开：基准槽 = 人多的那档；打平取更早的（确定性）
  for (const pool of pools) {
    if (!pool.lastRound) continue;
    const rule = ruleFor(pool.segmentId);
    if (!rule.lastRoundSimultaneous) continue;
    const inSeg = checkable.filter((p) => p.segmentId === pool.segmentId && !p.override);
    if (inSeg.length < 2) continue;
    const counts = new Map<string, { day: number; time: string; n: number; at: number }>();
    for (const p of inSeg) {
      const at = absHours(p.week, p.day, p.time);
      const key = `${p.day}|${p.time}`;
      const hit = counts.get(key);
      if (hit) hit.n += 1;
      else counts.set(key, { day: p.day, time: p.time, n: 1, at });
    }
    const ref = [...counts.values()].sort((a, b) => b.n - a.n || a.at - b.at)[0];
    const segLabel = segmentLabelFor(pool.segmentId);
    for (const p of inSeg) {
      if (p.day === ref.day && p.time === ref.time) continue;
      out.push({
        matchId: p.matchId,
        level: "hard",
        segmentId: pool.segmentId,
        reason: segLabel
          ? `${segLabel}：末轮应同开，该场在第 ${p.day} 天 ${p.time}，基准是第 ${ref.day} 天 ${ref.time}`
          : `末轮应同开：该场在第 ${p.day} 天 ${p.time}，基准是第 ${ref.day} 天 ${ref.time}`,
      });
    }
  }

  const late = checkable.reduce(
    (n, p) => n + (parseTime(p.time) >= LATE_KICKOFF_MINUTES ? 1 : 0),
    0
  );
  const allFrozen = (ids: number[]): boolean =>
    ids.length > 0 &&
    ids.every((id) => {
      const st = matchStatusById.get(id);
      return st != null && st !== "pending";
    });
  const tagged: SeasonViolation[] = out.map((v) => {
    let legacy = false;
    if (v.matchId > 0) {
      const ids = [v.matchId];
      if (v.relatedMatchId != null) ids.push(v.relatedMatchId);
      legacy = allFrozen(ids);
    } else if (v.matchId === 0 && v.segmentId != null && v.day != null && v.time != null) {
      const bucket = checkable.filter(
        (p) =>
          p.segmentId === v.segmentId &&
          p.day === v.day &&
          p.time === v.time &&
          !p.override
      );
      legacy = allFrozen(bucket.map((p) => p.matchId));
    }
    return legacy ? { ...v, legacy: true } : v;
  });
  const actionable = tagged.filter((v) => !v.legacy);
  const metrics: SeasonMetrics = {
    hard: actionable.filter((v) => v.level === "hard").length,
    soft: actionable.filter((v) => v.level === "soft").length,
    report: actionable.filter((v) => v.level === "report").length,
    minGapHours: pairs === 0 ? null : minGap,
    lateRatio: placements.length === 0 ? 0 : late / placements.length,
    maxConsecutiveLoad: maxLoad,
  };
  // 附加展示标签（不改 id 字段、不影响任何门槛判断）；上下文缺失时保持旧结构。
  const violations = tagged.map((v): SeasonViolation => {
    const enriched: SeasonViolation = { ...v };
    if (v.matchId > 0) {
      const label = matchLabelOf(v.matchId);
      if (label) enriched.matchLabel = label;
    }
    if (v.relatedMatchId != null) {
      const related = matchLabelOf(v.relatedMatchId);
      if (related) enriched.relatedMatchLabel = related;
      const relPlacement = placementsByMatchId.get(v.relatedMatchId);
      const relSeg = segmentLabelFor(relPlacement?.segmentId);
      if (relSeg) enriched.relatedSegmentLabel = relSeg;
    }
    if (v.teamId != null) {
      const name = teamNameById.get(v.teamId);
      if (name) enriched.teamName = name;
    }
    if (v.segmentId != null) {
      const label = segmentLabelFor(v.segmentId);
      if (label) enriched.segmentLabel = label;
    }
    return enriched;
  });
  return { violations, metrics };
}

/** 整季体检（只出违规清单；要指标用 auditSeason）。preview/commit/PATCH/publish/restore 统一走它。 */
export function validateSeason(
  data: SeasonAuditInput,
  rules: SeasonRule[] = []
): SeasonViolation[] {
  return auditSeason(data, rules).violations;
}

// ---------- P2：解释落位 ----------

const EXPLAIN_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * 只看与本场直接相关的违规：同队间隔类可能记在 relatedMatchId 上；
 * 容量类记在 matchId=0 + segmentId/day/time 上，只认「本场要落的那个档位」，
 * 别的档位满了不是本场的锅（R33）。
 */
function ownViolations(
  violations: SeasonViolation[],
  matchId: number,
  slot: { segmentId: number; day: number; time: string }
): SeasonViolation[] {
  return violations.filter(
    (v) =>
      v.matchId === matchId ||
      v.relatedMatchId === matchId ||
      (v.matchId === 0 &&
        v.segmentId === slot.segmentId &&
        v.day === slot.day &&
        v.time === slot.time)
  );
}

/**
 * 解释落位（P2，只读）：把假设的 slot 放进本赛季的副本里再跑整季体检，
 * 只报与本场直接相关的违规；同段候选按「本场违规数」升序给前 5 个。
 * 段已公布（locked_at）时不抛 409：blockers 照常返回，alternatives 为空。
 */
export async function explainSeasonPlacement(
  db: D1Database,
  seasonId: number,
  input: SeasonExplainInput
): Promise<SeasonExplain> {
  const data = await loadSeasonData(db, seasonId);
  const match = data.matches.find((m) => m.id === input.matchId);
  if (!match) throw new SeasonExplainError("match_not_found", `场次 ${input.matchId} 不存在`);
  if (match.status !== "pending") {
    throw new SeasonExplainError("match_not_pending", `场次 ${input.matchId} 只有待排状态能调整落位`);
  }
  const seg = data.segments.find((s) => s.id === input.segmentId);
  if (!seg) throw new SeasonExplainError("segment_not_found", `排期段 ${input.segmentId} 不存在`);
  if (match.segmentId !== seg.id) {
    throw new SeasonExplainError("segment_mismatch", `场次 ${match.id} 不属于排期段 ${seg.id}`);
  }
  if (match.homeTeamId == null || match.awayTeamId == null) {
    throw new SeasonExplainError("teams_unknown", `场次 ${match.id} 的双方球队尚未确定`);
  }
  // R37：day 是 1..7（不是 0..7），且必须落在段窗口内
  if (!Number.isInteger(input.day) || input.day < 1 || input.day > 7) {
    throw new SeasonExplainError("day_out_of_window", "day 要是 1–7 的整数");
  }
  if (input.day < seg.dayStart || input.day > seg.dayEnd) {
    throw new SeasonExplainError(
      "day_out_of_window",
      `第 ${input.day} 天不在排期段 ${seg.dayStart}–${seg.dayEnd}`
    );
  }
  if (typeof input.time !== "string" || !EXPLAIN_TIME.test(input.time)) {
    throw new SeasonExplainError("time_not_in_pool", "time 要是 HH:MM 格式");
  }
  const pool = data.pools.find((p) => p.segmentId === seg.id);
  // 段配了池子时，时刻必须是该天池子里的真实档位。
  // 空池 = 没有可选档位（auditSeason 对空池不报违规）：这里不拦，下面的 alternatives 会直接为空。
  if (
    pool &&
    slotCountOf(pool) > 0 &&
    !(pool.pool[input.day] ?? []).some((s) => s.time === input.time)
  ) {
    throw new SeasonExplainError(
      "time_not_in_pool",
      `时刻 ${input.time} 不在第 ${input.day} 天的可开球档位`
    );
  }

  const rules = await loadSeasonRules(db, seasonId);
  // R30：假设落位按段窗口口径（override=false / reason=null），周次、天窗口、池子都照常校验。
  const hypothetical: SeasonData = {
    ...data,
    placements: [
      ...data.placements.filter((p) => p.matchId !== match.id),
      {
        matchId: match.id,
        segmentId: seg.id,
        week: seg.week,
        day: input.day,
        time: input.time,
        override: false,
        reason: null,
        homeTeamId: match.homeTeamId,
        awayTeamId: match.awayTeamId,
      },
    ],
  };
  // R33：同队间隔只认 matchId / relatedMatchId；容量类（matchId=0）只认本场要落的档位。
  const blockers = ownViolations(auditSeason(hypothetical, rules).violations, match.id, {
    segmentId: seg.id,
    day: input.day,
    time: input.time,
  });
  if (seg.lockedAt) return { locked: true, blockers, alternatives: [] };

  // R34：候选只取本段池子的真实档位；跳过当前 slot、段窗口外的天、按 day|time 去重。
  const seen = new Set<string>();
  const alternatives: SeasonExplainAlternative[] = [];
  for (const [rawDay, slots] of Object.entries(pool?.pool ?? {})) {
    const day = Number(rawDay);
    // 池子按 phase 配了整周的天，段窗口只开其中几天；窗口外的档位落下去必是 hard。
    if (day < seg.dayStart || day > seg.dayEnd) continue;
    for (const slot of slots) {
      const key = `${day}|${slot.time}`;
      if ((day === input.day && slot.time === input.time) || seen.has(key)) continue;
      seen.add(key);
      const trial: SeasonData = {
        ...hypothetical,
        placements: hypothetical.placements.map((p) =>
          p.matchId === match.id ? { ...p, day, time: slot.time } : p
        ),
      };
      alternatives.push({
        segmentId: seg.id,
        day,
        time: slot.time,
        counts: countsOf(
          ownViolations(auditSeason(trial, rules).violations, match.id, {
            segmentId: seg.id,
            day,
            time: slot.time,
          })
        ),
      });
    }
  }
  alternatives.sort(
    (a, b) =>
      a.counts.hard - b.counts.hard ||
      a.counts.soft - b.counts.soft ||
      a.counts.report - b.counts.report ||
      a.day - b.day ||
      a.time.localeCompare(b.time)
  );
  return { locked: false, blockers, alternatives: alternatives.slice(0, 5) };
}

/**
 * commit 门槛（设计 §4.4）：有硬冲突直接拒绝，没有绕过开关。
 * S2 是 lib 层，S3 的 commit 路由接这个函数。
 */
export function seasonCommitGate(violations: SeasonViolation[]): {
  canCommit: boolean;
  hard: SeasonViolation[];
} {
  const hard = violations.filter((v) => v.level === "hard" && !v.legacy);
  return { canCommit: hard.length === 0, hard };
}

// ---------- 引擎 ----------

/** 默认固定 seed：可复现验收的锚点。三套候选分别用 seed / seed+7919 / seed+2×7919。 */
export const SEASON_SCHEDULER_SEED = 42;
/** 默认固定步数（设计先钉 2000；后续嫌慢/嫌糙在路由层调 steps）。 */
export const SEASON_SCHEDULER_STEPS = 2000;
/** 三套候选的 seed 间隔（素数，避免短随机周期互撞） */
const CANDIDATE_SEED_STRIDE = 7919;
const CANDIDATE_KEYS = ["A", "B", "C"] as const;

export type ScheduleSeasonOptions = {
  /** 只重排这些段（部分求解）；不传 = 整季 */
  segmentIds?: number[];
  /** 固定 seed，默认 42 */
  seed?: number;
  /** 固定步数，默认 2000 */
  steps?: number;
  /** 测试注入的钉子；不传 = 读库（生产路径）。请求体永远传不到这里（R24）。 */
  pins?: SeasonPin[];
};

/** 一场的求解位置：段内 week 由 segmentId 决定，状态里只存段/天/时刻 */
type SlotPos = { segmentId: number; day: number; time: string };

/**
 * 段内移动：换天 + 换时刻。本期只产生 reslot（不跨段）；
 * resegment（把场挪到另一个段）是预留接口——applySeasonMove 两分支都已实现，
 * 接跨段搜索 / CP-SAT 时在 proposeSeasonMove 里放开即可。
 */
type SeasonMove =
  | { kind: "reslot"; matchId: number; segmentId: number; day: number; time: string }
  | { kind: "resegment"; matchId: number; segmentId: number; day: number; time: string };

export type SeasonCandidate = {
  key: (typeof CANDIDATE_KEYS)[number];
  seed: number;
  steps: number;
  /** 可动场的新时刻（override 一律 false；不动场不在这里，见 result.fixed） */
  assignments: SeasonPlacement[];
  /** 本候选钉住的场次（排序去重；时刻在 fixed，不进 assignments） */
  pinnedMatchIds: number[];
  metrics: SeasonMetrics;
  violations: SeasonViolation[];
  /** 该候选最终状态下仍未排上的可动场（不是搜索前的快照） */
  unplacedMatchIds: number[];
  /** 该候选最终状态下不动的现有时刻（已开赛 / 已公布段 / 越窗改期 / 范围外 / 钉住） */
  fixed: SeasonPlacement[];
  /** 提案指纹：不动场 + 本提案的全量 placements 的 SHA-256（与 revision hash 同口径） */
  hash: string;
};

export type ScheduleSeasonResult = {
  seasonId: number;
  /** 本次重排的段 */
  segmentIds: number[];
  /** 全季段数（含未选进 scope 的） */
  totalSegments: number;
  /** 没有可用档位、无法重排的段（time_pool 缺配置 / 周次超界等） */
  blockedSegmentIds: number[];
  /** 范围内对手未定的场次 */
  unplayableMatchIds: number[];
  /** 可动但初始化没排上的场次（档位满了等；它们的旧时刻保留在 fixed） */
  unplacedMatchIds: number[];
  /** 不动场的现有时刻：已开赛 / 已公布段 / 越窗改期 / 范围外的场，作为上下文参与体检与指标 */
  fixed: SeasonPlacement[];
  /** 预览时线上全季排期的 hash；commit 用它做值级 CAS，防止「预览后别人改了场次」 */
  baseHash: string;
  candidates: SeasonCandidate[];
};

/** 段的有效池：末轮按规则折叠成单档（容量放开到全场数），与窗口级 collapseToCommonSlot 同口径。 */
type EffectivePool = SegmentPool & { simultaneous: boolean };

function effectivePoolOf(raw: SegmentPool, rule: SeasonRule, playable: number): EffectivePool {
  if (raw.overridden) return { ...raw, simultaneous: true };
  if (!raw.lastRound || !rule.lastRoundSimultaneous) return { ...raw, simultaneous: false };
  for (let day = raw.dayEnd; day >= raw.dayStart; day -= 1) {
    const slots = raw.pool[day];
    if (!slots || slots.length === 0) continue;
    const latest = slots.reduce((a, b) => (parseTime(b.time) > parseTime(a.time) ? b : a));
    return {
      segmentId: raw.segmentId,
      pool: { [day]: [{ time: latest.time, cap: Math.max(playable, 1) }] },
      dayStart: day,
      dayEnd: day,
      overridden: true,
      lastRound: raw.lastRound,
      simultaneous: true,
    };
  }
  return { ...raw, simultaneous: false };
}

/** 单场是否可动：段已解锁且有可用档位、双方球队已定、待开打、未越窗改期。 */
function isMovableSeasonMatch(
  segment: SeasonSegment,
  match: SeasonMatch,
  effective: EffectivePool
): boolean {
  if (segment.lockedAt != null) return false;
  if (slotCountOf(effective) === 0) return false;
  if (match.homeTeamId == null || match.awayTeamId == null) return false;
  return match.status === "pending" && !(match.override && match.kickoffTime != null);
}

/**
 * 可动场判定（求解器与 PUT 写钉子共用）：这些场会为钉子让位，不参与钉子静态检查。
 * scopeIds 为空表示全部段。口径与 scheduleSeason 的求解集合一致。
 */
export function movableSeasonMatchIds(
  data: SeasonData,
  rules: SeasonRule[],
  scopeIds?: ReadonlySet<number>
): Set<number> {
  const poolsById = new Map(data.pools.map((p) => [p.segmentId, p]));
  const matchesBySegment = new Map<number, SeasonMatch[]>();
  const playableBySegment = new Map<number, number>();
  for (const m of data.matches) {
    if (m.segmentId == null) continue;
    const list = matchesBySegment.get(m.segmentId);
    if (list) list.push(m);
    else matchesBySegment.set(m.segmentId, [m]);
    if (m.homeTeamId != null && m.awayTeamId != null) {
      playableBySegment.set(m.segmentId, (playableBySegment.get(m.segmentId) ?? 0) + 1);
    }
  }

  const movable = new Set<number>();
  for (const segment of data.segments) {
    if (scopeIds != null && !scopeIds.has(segment.id)) continue;
    const raw = poolsById.get(segment.id);
    if (!raw) continue;
    const effective = effectivePoolOf(
      raw,
      resolveSeasonRule(rules, segment.competition),
      playableBySegment.get(segment.id) ?? 0
    );
    for (const match of matchesBySegment.get(segment.id) ?? []) {
      if (isMovableSeasonMatch(segment, match, effective)) movable.add(match.id);
    }
  }
  return movable;
}

/** 随机提议一个移动；本期只有段内 reslot。原地踏步返回 null（不算一步）。 */
function proposeSeasonMove(
  target: { matchId: number; segmentId: number },
  options: Array<{ day: number; time: string }>,
  current: Map<number, SlotPos>,
  rng: () => number
): SeasonMove | null {
  const opt = options[Math.floor(rng() * options.length)];
  if (!opt) return null;
  const cur = current.get(target.matchId);
  if (cur && cur.segmentId === target.segmentId && cur.day === opt.day && cur.time === opt.time)
    return null;
  return { kind: "reslot", matchId: target.matchId, segmentId: target.segmentId, day: opt.day, time: opt.time };
}

/** 应用移动到状态。resegment（跨段）分支同样可用，等接入跨段搜索。 */
function applySeasonMove(state: Map<number, SlotPos>, move: SeasonMove): void {
  state.set(move.matchId, { segmentId: move.segmentId, day: move.day, time: move.time });
}

/** 求解前就能判定的钉子冲突：档位不在有效池、超容量、同队间隔不足。 */
export type SeasonPinConflict = {
  aMatchId: number;
  bMatchId: number | null;
  segmentId: number;
  day: number;
  time: string;
  reason: "pool" | "capacity" | "gap" | "restore";
  teamId?: number;
  message: string;
};

export class SeasonPinConflictError extends Error {
  readonly code = "pin_conflicts";

  constructor(readonly conflicts: SeasonPinConflict[]) {
    super("钉子冲突");
    this.name = "SeasonPinConflictError";
  }
}

/**
 * 剔除失效钉子（求解前 / 写钉子前共用）：
 *   - 段不存在 / 已公布 / 不在本次范围；
 *   - 场次不存在 / 段不符 / 已开赛（非 pending）/ 已越窗改期。
 * 同一场次只保留排序后的第一颗（与旧求解器行为一致）。返回顺序按 matchId 升序。
 */
export function normalizeSeasonPins(
  data: SeasonData,
  pins: SeasonPin[],
  scopeIds?: ReadonlySet<number>
): SeasonPin[] {
  const segmentsById = new Map(data.segments.map((s) => [s.id, s]));
  const matchesById = new Map(data.matches.map((m) => [m.id, m]));
  const seen = new Set<number>();
  const out: SeasonPin[] = [];
  for (const p of [...pins].sort((a, b) => a.matchId - b.matchId)) {
    if (seen.has(p.matchId)) continue;
    const segment = segmentsById.get(p.segmentId);
    const match = matchesById.get(p.matchId);
    if (!segment || segment.lockedAt != null) continue;
    if (scopeIds != null && !scopeIds.has(segment.id)) continue;
    if (!match || match.segmentId !== p.segmentId || match.status !== "pending" || match.override)
      continue;
    seen.add(p.matchId);
    out.push(p);
  }
  return out;
}

/**
 * 钉子静态检查（求解前 / 写钉子前）：
 *   - pool：钉子时刻不在该段「有效池」里（末轮同开的段只留折叠后的那一档）；
 *   - capacity：钉子档位上的不动场 + 全部钉子超过档位容量；
 *   - gap：钉子和不动场 / 其他钉子同队间隔不足 minGapHours。
 * 可动场由求解器让位，不参与检查；调用方要先用 normalizeSeasonPins 剔除失效钉子
 * （段不在范围/已公布、场次不存在/已开赛/越窗改期、段不符）。
 */
export function validateSeasonPins(
  data: SeasonData,
  pins: SeasonPin[],
  movableMatchIds: Set<number>,
  rules: SeasonRule[]
): SeasonPinConflict[] {
  const segmentsById = new Map(data.segments.map((s) => [s.id, s]));
  const matchesById = new Map(data.matches.map((m) => [m.id, m]));
  const pinIds = new Set(pins.map((p) => p.matchId));
  const slotKey = (segmentId: number, day: number, time: string) => `${segmentId}|${day}|${time}`;
  const sortedPins = [...pins].sort((a, b) => a.matchId - b.matchId);

  // 有效池：末轮同开的段折叠成单档，容量放开到整轮场次（与求解器同口径）
  const playableBySegment = new Map<number, number>();
  for (const m of data.matches) {
    if (m.segmentId == null || m.homeTeamId == null || m.awayTeamId == null) continue;
    playableBySegment.set(m.segmentId, (playableBySegment.get(m.segmentId) ?? 0) + 1);
  }
  const effectivePools = new Map<number, EffectivePool>();
  for (const raw of data.pools) {
    const seg = segmentsById.get(raw.segmentId);
    if (!seg) continue;
    effectivePools.set(
      raw.segmentId,
      effectivePoolOf(
        raw,
        resolveSeasonRule(rules, seg.competition),
        playableBySegment.get(raw.segmentId) ?? 0
      )
    );
  }

  // 档位占用：不动场 + 全部钉子（可动场会让位，不计）
  type FixedPlacement = SeasonPlacement & { segmentId: number };
  const fixedPlacements: FixedPlacement[] = [];
  for (const p of data.placements) {
    if (p.segmentId == null) continue;
    if (movableMatchIds.has(p.matchId) || pinIds.has(p.matchId)) continue;
    fixedPlacements.push({ ...p, segmentId: p.segmentId });
  }
  const slotCounts = new Map<string, number>();
  const bump = (segmentId: number, day: number, time: string) => {
    const key = slotKey(segmentId, day, time);
    slotCounts.set(key, (slotCounts.get(key) ?? 0) + 1);
  };
  for (const p of fixedPlacements) bump(p.segmentId, p.day, p.time);
  for (const p of sortedPins) bump(p.segmentId, p.day, p.time);

  // 同队时间轴：不动场 + 钉子（钉住场的 week 取自所属段）
  type GapEntry = { matchId: number; at: number };
  const byTeam = new Map<number, GapEntry[]>();
  const addTeams = (
    matchId: number,
    at: number,
    homeTeamId: number | null,
    awayTeamId: number | null
  ) => {
    for (const team of [homeTeamId, awayTeamId]) {
      if (team == null) continue;
      const list = byTeam.get(team);
      const entry = { matchId, at };
      if (list) list.push(entry);
      else byTeam.set(team, [entry]);
    }
  };
  for (const p of fixedPlacements) {
    try {
      addTeams(p.matchId, absHours(p.week, p.day, p.time), p.homeTeamId, p.awayTeamId);
    } catch {
      // 脏数据由 auditSeason 报 hard，这里不能把它变成 500
    }
  }
  for (const pin of sortedPins) {
    const segment = segmentsById.get(pin.segmentId);
    const match = matchesById.get(pin.matchId);
    if (!segment || !match) continue;
    try {
      addTeams(pin.matchId, absHours(segment.week, pin.day, pin.time), match.homeTeamId, match.awayTeamId);
    } catch {
      // 同上的脏数据兜底
    }
  }

  const conflicts: SeasonPinConflict[] = [];
  const seen = new Set<string>();
  const push = (conflict: SeasonPinConflict) => {
    const key = `${conflict.aMatchId}|${conflict.bMatchId ?? ""}|${conflict.reason}|${
      conflict.teamId ?? ""
    }|${conflict.segmentId}|${conflict.day}|${conflict.time}`;
    if (seen.has(key)) return;
    seen.add(key);
    conflicts.push(conflict);
  };

  for (const pin of sortedPins) {
    const match = matchesById.get(pin.matchId);
    if (!match) continue;
    const segment = segmentsById.get(pin.segmentId);
    const rule = resolveSeasonRule(rules, segment?.competition ?? null);

    const slot = effectivePools
      .get(pin.segmentId)
      ?.pool[pin.day]?.find((s) => s.time === pin.time);
    if (!slot) {
      push({
        aMatchId: pin.matchId,
        bMatchId: null,
        segmentId: pin.segmentId,
        day: pin.day,
        time: pin.time,
        reason: "pool",
        message: "钉子时刻不在该段有效档位（末轮需同开）",
      });
    } else {
      const used = slotCounts.get(slotKey(pin.segmentId, pin.day, pin.time)) ?? 0;
      if (used > slot.cap) {
        push({
          aMatchId: pin.matchId,
          bMatchId: null,
          segmentId: pin.segmentId,
          day: pin.day,
          time: pin.time,
          reason: "capacity",
          message: `第 ${pin.day} 天 ${pin.time} 档超出容量 ${used}/${slot.cap}`,
        });
      }
    }

    if (!segment) continue;
    let at: number;
    try {
      at = absHours(segment.week, pin.day, pin.time);
    } catch {
      continue;
    }
    for (const team of [match.homeTeamId, match.awayTeamId]) {
      if (team == null) continue;
      for (const other of byTeam.get(team) ?? []) {
        if (other.matchId === pin.matchId) continue;
        const gap = Math.abs(at - other.at);
        if (gap >= rule.minGapHours) continue;
        push({
          aMatchId: pin.matchId,
          bMatchId: other.matchId,
          segmentId: pin.segmentId,
          day: pin.day,
          time: pin.time,
          reason: "gap",
          teamId: team,
          message: `队伍 ${team} 间隔 ${gap.toFixed(1)}h < ${rule.minGapHours}h`,
        });
      }
    }
  }
  return conflicts;
}

/**
 * 赛季级求解（S2，设计 §4.2）：一次解整季（或指定段），出 3 套可复现的候选方案。
 *
 * 流程：
 *   1. 初始化：段按周次升序，逐段跑现有 scheduleWindow()（贪心、越疲劳越先排），
 *      每队「上一场」历史跨段累积，与窗口级排期口径一致；
 *   2. 局部搜索：只做段内「换天 + 换时刻」（SeasonMove），固定 seed + 固定步数，
 *      cost = hard×10000 + soft×100 + report（hard 是底线，绝不拿硬冲突换软指标）；
 *   3. 三套候选用三个 seed 各跑一遍，指标对比交给上层（局部最优风险走「多方案对比」缓解）。
 *
 * 不动场（已开赛 / 已公布段 / 越窗改期 / 范围外）保持现状，作为上下文参与体检。
 * 只读不写库：scheduleSeason 不落任何数据，落库由 S3 的 preview/commit 走。
 */
export async function scheduleSeason(
  db: D1Database,
  seasonId: number,
  opts: ScheduleSeasonOptions = {}
): Promise<ScheduleSeasonResult> {
  const data = await loadSeasonData(db, seasonId);
  if (!data.season) throw new SeasonRevisionError("season_not_found", "赛季不存在");
  if (data.segments.length === 0)
    throw new SeasonRevisionError("empty_schedule", "赛季没有排期段，无料可排");
  if (opts.segmentIds != null) {
    const known = new Set(data.segments.map((s) => s.id));
    for (const id of opts.segmentIds) {
      if (!known.has(id))
        throw new SeasonRevisionError("segment_not_found", `排期段 ${id} 不在赛季 ${seasonId}`);
    }
  }

  const rules = await loadSeasonRules(db, seasonId);
  const scopeIds =
    opts.segmentIds != null ? new Set(opts.segmentIds) : new Set(data.segments.map((s) => s.id));
  const ordered = [...data.segments.filter((s) => scopeIds.has(s.id))].sort(
    (a, b) => a.week - b.week || a.dayStart - b.dayStart || a.id - b.id
  );

  // 钉子：测试可从 opts 注入；生产一律读库（R24，请求体不参与）。
  // 失效钉子统一由 normalizeSeasonPins 忽略，写钉子接口也用同一套口径。
  const pins = normalizeSeasonPins(data, opts.pins ?? (await listSeasonPins(db, seasonId)), scopeIds);
  const segmentsById = new Map(data.segments.map((s) => [s.id, s]));
  const matchesById = new Map(data.matches.map((m) => [m.id, m]));
  const pinByMatch = new Map(pins.map((p) => [p.matchId, p]));
  const pinPlacements: SeasonPlacement[] = [];
  for (const p of pins) {
    const m = matchesById.get(p.matchId);
    const seg = segmentsById.get(p.segmentId);
    if (!m || !seg) continue; // 上面已过滤；这里只是收窄类型（R26：不写非空断言）
    pinPlacements.push({
      matchId: p.matchId,
      segmentId: p.segmentId,
      week: seg.week,
      day: p.day,
      time: p.time,
      override: false,
      reason: "钉住",
      homeTeamId: m.homeTeamId,
      awayTeamId: m.awayTeamId,
    });
  }
  const pinnedMatchIds = [...new Set(pinPlacements.map((p) => p.matchId))].sort((a, b) => a - b);

  const poolsById = new Map(data.pools.map((p) => [p.segmentId, p]));
  const matchesBySegment = new Map<number, SeasonMatch[]>();
  for (const m of data.matches) {
    if (m.segmentId == null) continue;
    const list = matchesBySegment.get(m.segmentId);
    if (list) list.push(m);
    else matchesBySegment.set(m.segmentId, [m]);
  }

  // 可动段 / 可动场判定
  const effById = new Map<number, EffectivePool>();
  const blockedSegmentIds: number[] = [];
  const unplayableMatchIds: number[] = [];
  const movable = new Map<number, SeasonMatch>();
  for (const seg of ordered) {
    const segMatches = matchesBySegment.get(seg.id) ?? [];
    for (const m of segMatches) {
      if (m.homeTeamId == null || m.awayTeamId == null) unplayableMatchIds.push(m.id);
    }
    const raw = poolsById.get(seg.id);
    if (!raw) continue; // 理论上每段一条（loadSeasonPools 保证）；防御
    const playable = segMatches.filter((m) => m.homeTeamId != null && m.awayTeamId != null).length;
    const eff = effectivePoolOf(raw, resolveSeasonRule(rules, seg.competition), playable);
    effById.set(seg.id, eff);
    if (seg.lockedAt != null) continue; // 已公布：不动
    if (slotCountOf(eff) === 0) {
      blockedSegmentIds.push(seg.id); // 没配池子：没法排，明说而不是静默
      continue;
    }
    for (const m of segMatches) {
      if (isMovableSeasonMatch(seg, m, eff)) movable.set(m.id, m);
    }
  }

  // 钉子只和不动场/其他钉子比档位；可动场交给求解器让位。冲突在求解前拒绝。
  const pinConflicts = validateSeasonPins(data, pins, new Set(movable.keys()), rules);
  if (pinConflicts.length > 0) throw new SeasonPinConflictError(pinConflicts);
  for (const id of pinByMatch.keys()) movable.delete(id);

  // 1) 初始化：每套候选按自己的策略与 seed 跑 scheduleWindow（分散用天/档），历史跨段累积。
  //    A = 稳定顺序 + 最晚档（旧口径）；B = 随机顺序 + 随机平局偏好；C = 随机顺序 + 最早档。
  const buildInitialState = (
    seed: number,
    strategy: { preference: SlotPreference; randomize: boolean }
  ): Map<number, SlotPos> => {
    const st = new Map<number, SlotPos>();
    const rng = strategy.randomize ? mulberry32(seed) : undefined;
    const events: Array<{ at: number; teamId: number; wasHome: boolean }> = [];
    for (const p of data.placements) {
      // 可动场和钉住场的旧时刻都不进历史：前者由求解重排，后者以钉子档位为准
      if (movable.has(p.matchId) || pinByMatch.has(p.matchId)) continue;
      // 历史脏数据（坏 week/time）由 auditSeason 报 hard；这里不能因为 absHours 抛错把预览打成 500。
      let at: number;
      try {
        at = absHours(p.week, p.day, p.time);
      } catch {
        continue;
      }
      if (p.homeTeamId != null) events.push({ at, teamId: p.homeTeamId, wasHome: true });
      if (p.awayTeamId != null) events.push({ at, teamId: p.awayTeamId, wasHome: false });
    }
    for (const seg of ordered) {
      if (seg.lockedAt != null) continue; // 已公布：不动
      const eff = effById.get(seg.id);
      if (eff && slotCountOf(eff) > 0) {
        const schedMatches = (matchesBySegment.get(seg.id) ?? [])
          .filter((m) => movable.has(m.id))
          .map((m) => ({ id: m.id, slot: m.slot, homeTeamId: m.homeTeamId!, awayTeamId: m.awayTeamId! }));
        if (schedMatches.length > 0) {
          // 与窗口级 loadHistory 同口径：只看窗口开始之前的场
          const windowStart = absHours(seg.week, eff.dayStart, "00:00");
          const history: History = new Map();
          for (const ev of events) {
            if (ev.at >= windowStart) continue;
            const prev = history.get(ev.teamId);
            if (!prev || prev.lastStartHours < ev.at)
              history.set(ev.teamId, { lastStartHours: ev.at, lastWasHome: ev.wasHome });
          }
          const { assignments } = scheduleWindow({
            week: seg.week,
            dayStart: eff.dayStart,
            dayEnd: eff.dayEnd,
            pool: eff.pool,
            matches: schedMatches,
            history,
            preference: strategy.preference,
            random: rng,
          });
          for (const a of assignments) {
            st.set(a.matchId, { segmentId: seg.id, day: a.day, time: a.time });
            const m = movable.get(a.matchId)!;
            const at = absHours(seg.week, a.day, a.time);
            if (m.homeTeamId != null) events.push({ at, teamId: m.homeTeamId, wasHome: true });
            if (m.awayTeamId != null) events.push({ at, teamId: m.awayTeamId, wasHome: false });
          }
        }
      }
      // 钉住的场次不经过 scheduleWindow，但同样占用球队历史（按钉子档位）
      for (const p of pinPlacements) {
        if (p.segmentId !== seg.id) continue;
        const at = absHours(seg.week, p.day, p.time);
        if (p.homeTeamId != null) events.push({ at, teamId: p.homeTeamId, wasHome: true });
        if (p.awayTeamId != null) events.push({ at, teamId: p.awayTeamId, wasHome: false });
      }
    }
    return st;
  };

  // 不动场 = 提案没覆盖的现有时刻（unplaced 场保留旧时刻，不凭空消失）；
  // 钉住场次单独覆盖：以钉子档位为准，不用库里的旧时刻（两者可能不同）。
  const fixedFor = (positions: Map<number, SlotPos>): SeasonPlacement[] => [
    ...data.placements.filter((p) => !positions.has(p.matchId) && !pinByMatch.has(p.matchId)),
    ...pinPlacements,
  ];

  // 2) 局部搜索：段内换天/换时刻；单档段（末轮折叠/slot_override）没有移动空间，不参与
  const optionsBySegment = new Map<number, Array<{ day: number; time: string }>>();
  for (const [id, eff] of effById) {
    const list: Array<{ day: number; time: string }> = [];
    for (const day of Object.keys(eff.pool).map(Number).sort((a, b) => a - b)) {
      for (const s of [...eff.pool[day]].sort((a, b) => parseTime(a.time) - parseTime(b.time)))
        list.push({ day, time: s.time });
    }
    optionsBySegment.set(id, list);
  }
  const searchSpace = ordered
    .filter((seg) => (optionsBySegment.get(seg.id) ?? []).length > 1 && seg.lockedAt == null)
    .flatMap((seg) =>
      (matchesBySegment.get(seg.id) ?? [])
        .filter((m) => movable.has(m.id))
        .map((m) => ({ matchId: m.id, segmentId: seg.id }))
    );
  const placementsOf = (positions: Map<number, SlotPos>): SeasonPlacement[] =>
    [...positions]
      .sort((a, b) => a[0] - b[0])
      .map(([matchId, pos]) => {
        const seg = segmentsById.get(pos.segmentId)!;
        const m = movable.get(matchId)!;
        return {
          matchId,
          segmentId: pos.segmentId,
          week: seg.week,
          day: pos.day,
          time: pos.time,
          override: false,
          reason: null,
          homeTeamId: m.homeTeamId,
          awayTeamId: m.awayTeamId,
        };
      });
  const auditOf = (positions: Map<number, SlotPos>): SeasonAudit => {
    // fixedFor 里可能还留着「可动但初始化没排上」的旧时刻；搜索把它排上位后要摘掉，避免一场算两次
    const fixedForState = fixedFor(positions).filter((p) => !positions.has(p.matchId));
    return auditSeason(
      {
        placements: [...fixedForState, ...placementsOf(positions)],
        segments: data.segments,
        pools: data.pools,
        season: data.season,
        // 0039：候选体检也要看无映射的未排场次，别让它们混进「可以提交」的候选里。
        matches: data.matches,
        stageRoundWindows: data.stageRoundWindows,
      },
      rules
    );
  };
  type Cost = {
    hard: number;
    soft: number;
    report: number;
    /** 同段同天同时刻的场次对数（越少越分散开球） */
    simultaneousPairs: number;
    /** 同段同天的场次对数（越少越不会把可用日空着不用） */
    dayPairs: number;
    /** 晚场（>=20:00）场次数，越少越好 */
    lateCount: number;
  };
  const costOf = (a: SeasonAudit, positions: Map<number, SlotPos>): Cost => {
    const slotCounts = new Map<string, number>();
    const dayCounts = new Map<string, number>();
    let simultaneousPairs = 0;
    let dayPairs = 0;
    let lateCount = 0;
    const all = [...fixedFor(positions).filter((p) => !positions.has(p.matchId)), ...placementsOf(positions)];
    for (const p of all) {
      const slotKey = `${p.segmentId}|${p.week}|${p.day}|${p.time}`;
      const prev = slotCounts.get(slotKey) ?? 0;
      simultaneousPairs += prev;
      slotCounts.set(slotKey, prev + 1);
      const dayKey = `${p.segmentId}|${p.week}|${p.day}`;
      const dprev = dayCounts.get(dayKey) ?? 0;
      dayPairs += dprev;
      dayCounts.set(dayKey, dprev + 1);
      try {
        if (parseTime(p.time) >= LATE_KICKOFF_MINUTES) lateCount += 1;
      } catch {
        // 历史脏时刻由 auditSeason 报 hard，这里不计入偏好
      }
    }
    return {
      hard: a.metrics.hard,
      soft: a.metrics.soft,
      report: a.metrics.report,
      simultaneousPairs,
      dayPairs,
      lateCount,
    };
  };
  // 字典序：hard > soft > report > 同时开球配对 > 同日扎堆 > 晚场数
  const costLess = (a: Cost, b: Cost): boolean => {
    if (a.hard !== b.hard) return a.hard < b.hard;
    if (a.soft !== b.soft) return a.soft < b.soft;
    if (a.report !== b.report) return a.report < b.report;
    if (a.simultaneousPairs !== b.simultaneousPairs)
      return a.simultaneousPairs < b.simultaneousPairs;
    if (a.dayPairs !== b.dayPairs) return a.dayPairs < b.dayPairs;
    return a.lateCount < b.lateCount;
  };
  const costLe = (a: Cost, b: Cost): boolean => !costLess(b, a);

  // 3) 三套候选：三种初始化策略 + 三个 seed 各自搜
  const baseSeed = opts.seed ?? SEASON_SCHEDULER_SEED;
  const steps = opts.steps ?? SEASON_SCHEDULER_STEPS;
  const strategies: Array<{ preference: SlotPreference; randomize: boolean }> = [
    { preference: "late", randomize: false },
    { preference: "random", randomize: true },
    { preference: "early", randomize: true },
  ];
  const candidates: SeasonCandidate[] = [];
  for (let k = 0; k < CANDIDATE_KEYS.length; k += 1) {
    const seed = baseSeed + k * CANDIDATE_SEED_STRIDE;
    const rng = mulberry32(seed);
    const strategy = strategies[k % strategies.length];
    let cur = buildInitialState(seed, strategy);
    let audit = auditOf(cur);
    let cost = costOf(audit, cur);
    let best = new Map(cur);
    let bestAudit = audit;
    let bestCost = cost;
    for (let step = 0; step < steps && searchSpace.length > 0; step += 1) {
      const target = searchSpace[Math.floor(rng() * searchSpace.length)];
      const move = proposeSeasonMove(target, optionsBySegment.get(target.segmentId)!, cur, rng);
      if (!move) continue;
      const prev = cur.get(move.matchId);
      applySeasonMove(cur, move);
      const nextAudit = auditOf(cur);
      const nextCost = costOf(nextAudit, cur);
      if (costLe(nextCost, cost)) {
        // 接受：等代价也走（平台游走，帮搜索挪出平顶）；best 只记更优
        cost = nextCost;
        audit = nextAudit;
        if (costLess(nextCost, bestCost)) {
          best = new Map(cur);
          bestAudit = nextAudit;
          bestCost = nextCost;
        }
      } else {
        if (prev == null) cur.delete(move.matchId);
        else cur.set(move.matchId, prev);
      }
    }
    const assignments = placementsOf(best);
    const fixedForBest = fixedFor(best).filter((p) => !best.has(p.matchId));
    const bestAssignedIds = new Set(best.keys());
    candidates.push({
      key: CANDIDATE_KEYS[k],
      seed,
      steps,
      assignments,
      pinnedMatchIds,
      metrics: bestAudit.metrics,
      violations: bestAudit.violations,
      unplacedMatchIds: [...movable.keys()].filter((id) => !bestAssignedIds.has(id)),
      fixed: fixedForBest,
      hash: await hashSeasonAssignments([...fixedForBest, ...assignments]),
    });
  }

  // 结果级 unplaced/fixed 也按「三套候选里是否至少有一套排上」重算，
  // 不再返回搜索前的旧快照。
  const assignedByAny = new Set(candidates.flatMap((c) => c.assignments.map((a) => a.matchId)));
  const resultUnplaced = [...movable.keys()].filter((id) => !assignedByAny.has(id));
  const resultFixed = [
    ...data.placements.filter((p) => !assignedByAny.has(p.matchId) && !pinByMatch.has(p.matchId)),
    ...pinPlacements,
  ];

  return {
    seasonId,
    segmentIds: ordered.map((s) => s.id),
    totalSegments: data.segments.length,
    blockedSegmentIds,
    unplayableMatchIds,
    unplacedMatchIds: resultUnplaced,
    fixed: resultFixed,
    baseHash: await hashSeasonAssignments(data.placements),
    candidates,
  };
}

// ---------- 版本 ----------

/**
 * 赛季版本 hash：必须覆盖所有会影响「锁定/回滚语义」的字段。
 * 旧窗口的 hashProposal 只含周/天/时刻；版本历史额外带 segment、override、reason，
 * 否则同一时刻换了段、或改期理由被清掉，hash 仍相等，publish 会误判「当前版本没变」。
 */
export async function hashSeasonAssignments(
  placements: Array<
    Pick<
      SeasonPlacement,
      "matchId" | "segmentId" | "week" | "day" | "time" | "override" | "reason" | "homeTeamId" | "awayTeamId"
    >
  >
): Promise<string> {
  const canonical = [...placements]
    .sort((a, b) => a.matchId - b.matchId)
    .map(
      (p) =>
        `${p.matchId}:${p.segmentId ?? ""}:${p.week}:${p.day}:${p.time}:${p.override ? "1" : "0"}:${p.reason ?? ""}:${p.homeTeamId ?? ""}:${p.awayTeamId ?? ""}`
    )
    .join("|");
  return sha256Hex(canonical);
}

/** 落版本前把旧 PATCH/手工 SQL 留下的脏 week/day/time 拦成业务错误，而不是让 DB CHECK 变 500。 */
function assertPlacementsWritable(placements: SeasonPlacement[]): void {
  for (const p of placements) {
    let timeOk = true;
    try {
      parseTime(p.time);
    } catch {
      timeOk = false;
    }
    if (p.week < 1 || p.day < 1 || p.day > 7 || !timeOk) {
      throw new SeasonRevisionError(
        "invalid_schedule",
        `场次 ${p.matchId} 的周/天/时刻不合法（第 ${p.week} 周 第 ${p.day} 天 ${p.time}），不能落版本；先修正旧排期`
      );
    }
  }
}

function parseMetrics(raw: string | null): RevisionMetrics | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RevisionMetrics;
  } catch {
    return null;
  }
}

function toSummary(row: RevisionRow): SeasonRevisionSummary {
  return {
    id: row.id,
    seasonId: row.season_id,
    revision: row.revision,
    hash: row.hash,
    status: row.status as RevisionStatus,
    lockedAt: row.locked_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    metrics: parseMetrics(row.metrics_json),
    note: row.note,
    assignmentCount: row.assignment_count,
  };
}

const REVISION_SELECT = `SELECT r.id, r.season_id, r.revision, r.hash, r.status, r.locked_at,
       r.created_by, r.created_at, r.metrics_json, r.note,
       (SELECT COUNT(*) FROM schedule_revision_assignment a WHERE a.revision_id = r.id) AS assignment_count
  FROM schedule_revision r`;

export async function getRevisionByNumber(
  db: D1Database,
  seasonId: number,
  revision: number
): Promise<SeasonRevisionSummary | null> {
  const row = await db
    .prepare(`${REVISION_SELECT} WHERE r.season_id = ? AND r.revision = ?`)
    .bind(seasonId, revision)
    .first<RevisionRow>();
  return row ? toSummary(row) : null;
}

/** 读当前最高版本号，作为「本次写库基于哪个快照」的乐观锁基线。 */
export async function getSeasonRevisionBase(db: D1Database, seasonId: number): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(MAX(revision), 0) AS m FROM schedule_revision WHERE season_id = ?`)
    .bind(seasonId)
    .first<{ m: number }>();
  return row?.m ?? 0;
}

export async function listSeasonRevisions(
  db: D1Database,
  seasonId: number
): Promise<SeasonRevisionSummary[]> {
  const { results } = await db
    .prepare(`${REVISION_SELECT} WHERE r.season_id = ? ORDER BY r.revision DESC`)
    .bind(seasonId)
    .all<RevisionRow>();
  return results.map(toSummary);
}

/**
 * 把当前线上排期一次性归档为 revision 1（幂等）。
 *
 * - 只读 match.kickoff_*，不碰 schedule_snapshot；
 * - 已有 revision 1 时原样返回，不覆盖（避免把后来的改动冲掉）；
 * - 没有已排场次时拒绝，避免造一个空基线；
 * - 整个写入（revision + 每场 assignment + audit）在一个 db.batch 里，
 *   并发重复调用由 UNIQUE(season_id, revision) 兜底，输的一方回读已有版本。
 */
export async function archiveSeasonRevision(
  db: D1Database,
  seasonId: number,
  actor: { createdBy: string | null; actorUserId?: number | null } = { createdBy: null }
): Promise<ArchiveSeasonRevisionResult> {
  const data = await loadSeasonData(db, seasonId);
  if (!data.season) throw new SeasonRevisionError("season_not_found", "赛季不存在");
  if (data.placements.length === 0)
    throw new SeasonRevisionError("empty_schedule", "当前赛季没有已排场次，无法归档");
  const hash = await hashSeasonAssignments(data.placements);

  const existing = await getRevisionByNumber(db, seasonId, 1);
  if (existing) {
    if (existing.hash !== hash) {
      throw new SeasonRevisionError(
        "baseline_mismatch",
        "r1 已存在且与当前排期不一致（可能已被旧窗口提交占用），不能重复归档；先确认基线版本"
      );
    }
    return {
      ...existing,
      alreadyArchived: true,
      unmatchedMatchIds: existing.metrics?.unmatchedMatchIds ?? [],
    };
  }

  const rules = await loadSeasonRules(db, seasonId);
  const violations = validateSeason(data, rules);
  const metrics: RevisionMetrics = {
    segments: data.segments.length,
    matches: data.matches.length,
    scheduled: data.placements.length,
    unmatchedMatchIds: data.unmatched.map((m) => m.id),
    hard: violations.filter((v) => v.level === "hard").length,
    soft: violations.filter((v) => v.level === "soft").length,
  };
  const createdAt = new Date().toISOString();
  const note = "S1 基线归档：旧窗口排期";
  assertPlacementsWritable(data.placements);
  // 整季可能有几百场，逐场一条 INSERT 会撞 D1 的 batch 语句数上限；
  // 这里把 assignments 作为一个 JSON 参数，用 json_each 在库内展开成行。
  const assignmentJson = JSON.stringify(
    data.placements.map((p) => ({
      segmentId: p.segmentId,
      matchId: p.matchId,
      week: p.week,
      day: p.day,
      time: p.time,
      override: p.override ? 1 : 0,
      reason: p.reason,
    }))
  );

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO schedule_revision
           (season_id, revision, hash, status, locked_at, created_by, created_at, metrics_json, note)
         VALUES (?, 1, ?, 'committed', NULL, ?, ?, ?, ?)`
      )
      .bind(seasonId, hash, actor.createdBy, createdAt, JSON.stringify(metrics), note),
    // revision 刚在同一 batch 里插入，用子查询取 id，避免依赖 last_insert_rowid 的跨语句行为。
    db
      .prepare(
        `INSERT INTO schedule_revision_assignment
           (revision_id, season_id, segment_id, match_id, match_key, week, day, time, override, reason)
         SELECT r.id, ?,
                json_extract(j.value, '$.segmentId'),
                json_extract(j.value, '$.matchId'),
                m.stage_id || ':' || m.round || ':' || COALESCE(m.slot, '') || ':' ||
                  COALESCE(m.leg, '') || ':' || COALESCE(m.home_entry_id, '') || ':' ||
                  COALESCE(m.away_entry_id, ''),
                json_extract(j.value, '$.week'),
                json_extract(j.value, '$.day'),
                json_extract(j.value, '$.time'),
                json_extract(j.value, '$.override'),
                json_extract(j.value, '$.reason')
           FROM schedule_revision r, json_each(?) j
           JOIN match m ON m.id = CAST(json_extract(j.value, '$.matchId') AS INTEGER)
          WHERE r.season_id = ? AND r.revision = 1`
      )
      .bind(seasonId, assignmentJson, seasonId),
    guardChangesStmt(db, data.placements.length),
    auditStmt(
      db,
      actor.actorUserId ?? null,
      "schedule_revision_archive",
      seasonId,
      {
        revision: 1,
        hash,
        count: data.placements.length,
        unmatched: metrics.unmatchedMatchIds,
      },
      "season"
    ),
  ];

  try {
    await db.batch(stmts);
  } catch (err) {
    // changes() 守卫：placements 读库后 match 被删/重建时，assignment 会少行。
    if (err instanceof Error && err.message.includes("malformed JSON")) {
      throw new SeasonRevisionError(
        "revision_incomplete",
        "归档时场次已被删除或重建，assignment 行数与预期不一致；请刷新后重试"
      );
    }
    // 并发归档：另一请求先写成功，回读它的结果。
    // 但只有 hash 一致才算「同一次归档」；hash 不一致时说明 r1 已被别的排期占用，
    // 不能把本次调用伪装成 alreadyArchived，否则调用方会以为基线就是当前排期。
    const again = await getRevisionByNumber(db, seasonId, 1);
    if (again) {
      if (again.hash !== hash) {
        throw new SeasonRevisionError(
          "baseline_mismatch",
          "r1 已存在且与当前排期不一致（可能已被旧窗口提交占用），不能重复归档；先确认基线版本"
        );
      }
      return {
        ...again,
        alreadyArchived: true,
        unmatchedMatchIds: again.metrics?.unmatchedMatchIds ?? [],
      };
    }
    throw err;
  }

  const created = await getRevisionByNumber(db, seasonId, 1);
  if (!created) throw new Error("归档写入后读不到 revision 1");
  return {
    ...created,
    alreadyArchived: false,
    unmatchedMatchIds: metrics.unmatchedMatchIds,
  };
}

/** commitSeasonRevision 的入参（S3）。 */
export type CommitSeasonRevisionInput = {
  createdBy: string | null;
  actorUserId?: number | null;
  /** 版本状态：引擎/窗口提交落版用 committed，回滚落版用 restored，窗口公布落版用 published */
  status: "committed" | "restored" | "published";
  /** published 版本需要带锁定时间，其他状态保持 NULL */
  lockedAt?: string | null;
  note: string | null;
  /** 落版后整季体检的结果（hard/soft 计数进 metrics；回滚路径即使有 hard 也照样落版） */
  violations: SeasonViolation[];
  totalMatches: number;
  unmatchedMatchIds: number[];
};

/**
 * 构造「落一个新版本」的全部语句（revision 行 + json_each 展开的 assignment 行 + 审计）。
 * 抽出来是为了让 restore / 旧窗口 commit / PATCH 把这些语句并进它们自己的 db.batch，
 * 业务写库与版本落账一个事务（High-2：避免「场次改了但版本流断了」）。
 */
export async function buildSeasonRevisionStmts(
  db: D1Database,
  seasonId: number,
  placements: SeasonPlacement[],
  input: CommitSeasonRevisionInput,
  revisionOverride?: number
): Promise<{ revision: number; stmts: D1PreparedStatement[] }> {
  const revision =
    revisionOverride ??
    (((
      await db
        .prepare(`SELECT MAX(revision) AS m FROM schedule_revision WHERE season_id = ?`)
        .bind(seasonId)
        .first<{ m: number | null }>()
    )?.m ?? 0) +
      1);

  // 旧 PATCH / 手工 SQL 可能留下 week=0、day=9、time=99:99；不要让它们撞
  // schedule_revision_assignment 的 CHECK 变成 500，先在业务层给出可读的 409。
  assertPlacementsWritable(placements);

  const hash = await hashSeasonAssignments(placements);
  const segmentIds = new Set<number>();
  for (const p of placements) if (p.segmentId != null) segmentIds.add(p.segmentId);
  const metrics: RevisionMetrics = {
    segments: segmentIds.size,
    matches: input.totalMatches,
    scheduled: placements.length,
    unmatchedMatchIds: input.unmatchedMatchIds,
    hard: input.violations.filter((v) => v.level === "hard").length,
    soft: input.violations.filter((v) => v.level === "soft").length,
  };
  const createdAt = new Date().toISOString();
  const assignmentJson = JSON.stringify(
    placements.map((p) => ({
      segmentId: p.segmentId,
      matchId: p.matchId,
      week: p.week,
      day: p.day,
      time: p.time,
      override: p.override ? 1 : 0,
      reason: p.reason,
    }))
  );

  return {
    revision,
    stmts: [
      db
        .prepare(
          `INSERT INTO schedule_revision
             (season_id, revision, hash, status, locked_at, created_by, created_at, metrics_json, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          seasonId,
          revision,
          hash,
          input.status,
          input.lockedAt ?? null,
          input.createdBy,
          createdAt,
          JSON.stringify(metrics),
          input.note
        ),
      db
        .prepare(
          `INSERT INTO schedule_revision_assignment
             (revision_id, season_id, segment_id, match_id, match_key, week, day, time, override, reason)
           SELECT r.id, ?,
                  json_extract(j.value, '$.segmentId'),
                  json_extract(j.value, '$.matchId'),
                  m.stage_id || ':' || m.round || ':' || COALESCE(m.slot, '') || ':' ||
                    COALESCE(m.leg, '') || ':' || COALESCE(m.home_entry_id, '') || ':' ||
                    COALESCE(m.away_entry_id, ''),
                  json_extract(j.value, '$.week'),
                  json_extract(j.value, '$.day'),
                  json_extract(j.value, '$.time'),
                  json_extract(j.value, '$.override'),
                  json_extract(j.value, '$.reason')
           FROM schedule_revision r, json_each(?) j
           JOIN match m ON m.id = CAST(json_extract(j.value, '$.matchId') AS INTEGER)
          WHERE r.season_id = ? AND r.revision = ?`
        )
        .bind(seasonId, assignmentJson, seasonId, revision),
      // 若 placements 读库后又有 match 被删/重建，JOIN match 会少插行；
      // 这里用 changes() 守住「版本头说 N 场、assignment 真写 N 行」。
      guardChangesStmt(db, placements.length),
      auditStmt(
        db,
        input.actorUserId ?? null,
        input.status === "restored"
          ? "schedule_revision_restore"
          : input.status === "published"
            ? "schedule_revision_publish"
            : "schedule_revision_commit",
        seasonId,
        { revision, hash, count: placements.length },
        "season"
      ),
    ],
  };
}

/** 并发写 paths 撞 UNIQUE(season_id, revision) 时的识别；调用方据此重试一次。 */
function isRevisionConflict(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes("UNIQUE constraint failed") &&
    message.includes("schedule_revision.revision")
  );
}

/**
 * 业务写库 + 版本落账同批执行，并在 revision 号撞车时自动重试。
 * 入参的 businessStmts 必须先于版本语句执行（通常是对 match / round_window 的写）；
 * 它们不依赖 revision 号，因此可以安全重放到新 revision 上。
 */
type RevisionBatchResults = Awaited<ReturnType<D1Database["batch"]>>;

/**
 * batch 内守卫：business UPDATE 的实际 changes 与预期不符时抛错，整批回滚。
 * SQLite 没有 RAISE() 可用于普通 SELECT，这里用 json() 解析非法串抛
 * "malformed JSON"；调用方把它映射成 409。
 */
export function guardChangesStmt(db: D1Database, expected: number): D1PreparedStatement {
  return db
    .prepare(`SELECT json(CASE WHEN changes() = ? THEN '1' ELSE 'x' END)`)
    .bind(expected);
}

/** 乐观并发：调用方读全季状态时看到的 revision 若已变化，整批回滚。 */
export function guardRevisionStmt(
  db: D1Database,
  seasonId: number,
  expected: number
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT json(CASE WHEN (SELECT COALESCE(MAX(revision), 0) FROM schedule_revision WHERE season_id = ?) = ? THEN '1' ELSE 'x' END)`
    )
    .bind(seasonId, expected);
}

export async function runSeasonRevisionBatch(
  db: D1Database,
  seasonId: number,
  placements: SeasonPlacement[],
  input: CommitSeasonRevisionInput,
  businessStmts: D1PreparedStatement[] = [],
  // 不在 helper 里重试：调用方传进来的 placements 是进入函数前的快照，重试时只换
  // revision 号、不重读全季状态，会写出「版本 hash 与库不一致」的假成功。冲突就直接
  // 409，让前端重新预览/重新读库。
  maxAttempts = 1,
  // 与 businessStmts 逐条对应；给了数字就在该语句后插一条 changes() 守卫。
  expectedChanges: number[] = [],
  // 调用方读全季状态时看到的 revision；给了就在 batch 最前面加乐观锁守卫。
  expectedBaseRevision?: number
): Promise<{
  revision: number;
  summary: SeasonRevisionSummary;
  /** 仅 businessStmts 的结果，按调用方传入顺序；guard 语句不会混进来。 */
  businessResults: RevisionBatchResults;
}> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const maxRow = await db
      .prepare(`SELECT MAX(revision) AS m FROM schedule_revision WHERE season_id = ?`)
      .bind(seasonId)
      .first<{ m: number | null }>();
    const revision = (maxRow?.m ?? 0) + 1;
    const { stmts } = await buildSeasonRevisionStmts(
      db,
      seasonId,
      placements,
      input,
      revision
    );
    // 每条业务写后面插 changes() 守卫：只要有一场被并发改掉/已开赛，整批回滚，
    // 不会出现「版本已落、场次只改了一半」的半成功状态。
    const guardedBusiness = businessStmts.flatMap((stmt, i) =>
      expectedChanges[i] == null ? [stmt] : [stmt, guardChangesStmt(db, expectedChanges[i])]
    );
    const prefix =
      expectedBaseRevision == null
        ? []
        : [guardRevisionStmt(db, seasonId, expectedBaseRevision)];
    try {
      const rawResults = await db.batch([...prefix, ...guardedBusiness, ...stmts]);
      const businessResults: RevisionBatchResults = [];
      let cursor = prefix.length;
      for (let i = 0; i < businessStmts.length; i += 1) {
        businessResults.push(rawResults[cursor]);
        cursor += expectedChanges[i] == null ? 1 : 2;
      }
      const summary = await getRevisionByNumber(db, seasonId, revision);
      if (!summary) throw new Error(`版本 ${revision} 写入后读不到`);
      return { revision, summary, businessResults };
    } catch (err) {
      if (isRevisionConflict(err)) {
        throw new SeasonRevisionError(
          "revision_conflict",
          "排期版本号冲突（有人同时提交），请刷新后重试"
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("malformed JSON")) {
        throw new SeasonRevisionError(
          "revision_conflict",
          "场次已被并发修改或已开赛，本次写入已整体回滚，请刷新后重试"
        );
      }
      throw err;
    }
  }
  throw new SeasonRevisionError("revision_conflict", "排期版本号分配失败，请重试");
}

/**
 * 把一份整季 placements 落成新版本（S3）。
 *
 * 与 archiveSeasonRevision 的差别：不幂等、revision 取 MAX+1、status/note 由调用方定。
 * revision 的 assignments 仍然只存「有时刻」的场次（含已开赛场——它们的时刻是历史事实）。
 */
export async function commitSeasonRevision(
  db: D1Database,
  seasonId: number,
  placements: SeasonPlacement[],
  input: CommitSeasonRevisionInput
): Promise<SeasonRevisionSummary> {
  const { summary } = await runSeasonRevisionBatch(db, seasonId, placements, input);
  return summary;
}

export type RestoreSkipReason = "not_pending" | "scope_missing";

/** restoreSeasonRevision 的返回（S3）。 */
export type RestoreSeasonRevisionResult = {
  /** 回滚后新落成的 restored 版本 */
  revision: SeasonRevisionSummary;
  restoredMatchIds: number[];
  /** 目标版本 scope 内、当前有排期但目标版本没有的场次：回滚时清空 */
  clearedMatchIds: number[];
  /** 已开赛/有比分的场次：保持现状不写回（时刻本来也不会再变） */
  skippedMatchIds: number[];
  /** 跳过原因：让调用方区分“已开赛”与“赛历重建后对不上” */
  skippedReasons: Array<{ matchId: number; reason: RestoreSkipReason }>;
  /** 回滚后的整季体检（回滚是逃生通道：有 hard 也不拒绝，原样报告） */
  violations: SeasonViolation[];
};

/**
 * 把排期回滚到某个版本的时刻（S3）。
 *
 * - 已公布（锁定）的段：目标时刻与当前不同 → 整体拒绝（segment_locked），要解锁再回滚；
 * - 已开赛/有比分的场次跳过（保持现状）；
 * - 回滚本身也落成新版本（status='restored'，note 记来源），版本流不中断；
 * - 回滚后的整季体检只报告不拦截——回滚就是修复手段，不能把人锁死。
 */
export async function restoreSeasonRevision(
  db: D1Database,
  seasonId: number,
  revision: number,
  actor: { createdBy: string | null; actorUserId?: number | null }
): Promise<RestoreSeasonRevisionResult> {
  // 读全季状态前先记版本基线；之后的写库如果被别人插了 revision，乐观锁会让整批回滚。
  const baseRevision = await getSeasonRevisionBase(db, seasonId);
  const target = await getRevisionByNumber(db, seasonId, revision);
  if (!target) throw new SeasonRevisionError("revision_not_found", `排期版本 ${revision} 不存在`);

  const { results: assignments } = await db
    .prepare(
      `SELECT match_id, match_key, segment_id, week, day, time, override, reason
         FROM schedule_revision_assignment
        WHERE season_id = ? AND revision_id = ?`
    )
    .bind(seasonId, target.id)
    .all<{
      match_id: number;
      match_key: string;
      segment_id: number | null;
      week: number;
      day: number;
      time: string;
      override: number;
      reason: string | null;
    }>();
  if (assignments.length === 0)
    throw new SeasonRevisionError("empty_schedule", `版本 ${revision} 没有场次记录`);

  const { results: lockedRows } = await db
    .prepare(`SELECT id FROM round_window WHERE season_id = ? AND locked_at IS NOT NULL`)
    .bind(seasonId)
    .all<{ id: number }>();
  const lockedSegmentIds = new Set(lockedRows.map((r) => r.id));

  const data = await loadSeasonData(db, seasonId);
  if (!data.season) throw new SeasonRevisionError("season_not_found", "赛季不存在");
  const rules = await loadSeasonRules(db, seasonId);
  const matchById = new Map(data.matches.map((m) => [m.id, m]));
  const currentPlacementById = new Map(data.placements.map((p) => [p.matchId, p]));

  const { results: currentRows } = await db
    .prepare(
      `SELECT m.id, m.status, m.score_home, m.score_away,
              m.stage_id, m.round, m.slot, m.leg,
              m.home_entry_id, m.away_entry_id,
              m.kickoff_week, m.kickoff_day, m.kickoff_time,
              m.kickoff_override, m.kickoff_reason,
              a.segment_id, a.match_key,
              he.team_id AS home_team_id, ae.team_id AS away_team_id,
              ht.name AS home_team_name, at.name AS away_team_name
         FROM match m
         JOIN schedule_revision_assignment a ON a.match_id = m.id
         LEFT JOIN entry he ON he.id = m.home_entry_id
         LEFT JOIN team ht ON ht.id = he.team_id
         LEFT JOIN entry ae ON ae.id = m.away_entry_id
         LEFT JOIN team at ON at.id = ae.team_id
        WHERE a.season_id = ? AND a.revision_id = ?`
    )
    .bind(seasonId, target.id)
    .all<{
      id: number;
      status: string;
      score_home: number | null;
      score_away: number | null;
      stage_id: number;
      round: number;
      slot: number | null;
      leg: number | null;
      home_entry_id: number | null;
      away_entry_id: number | null;
      kickoff_week: number | null;
      kickoff_day: number | null;
      kickoff_time: string | null;
      kickoff_override: number;
      kickoff_reason: string | null;
      segment_id: number | null;
      home_team_id: number | null;
      away_team_id: number | null;
      home_team_name: string | null;
      away_team_name: string | null;
      match_key: string;
    }>();
  if (currentRows.length !== assignments.length) {
    throw new SeasonRevisionError(
      "revision_incomplete",
      `版本 ${revision} 包含 ${assignments.length} 场，但当前库只剩 ${currentRows.length} 场（赛事/阶段被删过），不能完整回滚`
    );
  }
  const currentById = new Map(currentRows.map((m) => [m.id, m]));
  // 目标版本里的场次可能因为 stage 被删而不在 loadSeasonData 的当前段范围内；
  // restore 会按 assignment 把它们写回，因此 match 元数据也必须能从 currentRows 补全，
  // 否则「已恢复」的场次不会进新 revision 的 placements/hash。
  for (const cur of currentRows) {
    if (matchById.has(cur.id)) continue;
    matchById.set(cur.id, {
      id: cur.id,
      stageId: cur.stage_id,
      round: cur.round,
      leg: cur.leg,
      slot: cur.slot ?? 0,
      status: cur.status,
      scoreHome: cur.score_home,
      scoreAway: cur.score_away,
      homeTeamId: cur.home_team_id,
      awayTeamId: cur.away_team_id,
      homeTeamName: cur.home_team_name,
      awayTeamName: cur.away_team_name,
      kickoffWeek: cur.kickoff_week,
      kickoffDay: cur.kickoff_day,
      kickoffTime: cur.kickoff_time,
      override: cur.kickoff_override === 1,
      reason: cur.kickoff_reason,
      segmentId: cur.segment_id,
    });
  }
  const currentKeyOf = (m: (typeof currentRows)[number]): string =>
    [
      m.stage_id,
      m.round,
      m.slot ?? "",
      m.leg ?? "",
      m.home_entry_id ?? "",
      m.away_entry_id ?? "",
    ].join(":");
  for (const a of assignments) {
    const cur = currentById.get(a.match_id);
    if (!cur || currentKeyOf(cur) !== a.match_key) {
      throw new SeasonRevisionError(
        "revision_incomplete",
        `版本 ${revision} 的 match ${a.match_id} 身份已变化（赛事/阶段被重建过），不能按旧快照回滚`
      );
    }
  }

  // 先算出哪些场次回滚时不会写：已开赛/有比分的场不该因为「目标时刻不同」
  // 触发锁定冲突，否则回滚逃生通道会被一场已完赛的场次卡死。
  const restoredMatchIds: number[] = [];
  const skippedMatchIds: number[] = [];
  const skippedSet = new Set<number>();
  const skippedReasons: Array<{ matchId: number; reason: RestoreSkipReason }> = [];
  const markSkipped = (matchId: number, reason: RestoreSkipReason): void => {
    if (skippedSet.has(matchId)) return;
    skippedSet.add(matchId);
    skippedMatchIds.push(matchId);
    skippedReasons.push({ matchId, reason });
  };
  for (const a of assignments) {
    const cur = currentById.get(a.match_id);
    const m = matchById.get(a.match_id);
    if (!cur || !m || m.segmentId == null) {
      // 当前赛历已不再覆盖这个场次（阶段/窗口被重建）：写回会让新 revision 的 hash
      // 与线上 loadSeasonData 的口径不一致，直接跳过并在结果里说明。
      markSkipped(a.match_id, "scope_missing");
      continue;
    }
    if (cur.status !== "pending" || cur.score_home != null || cur.score_away != null) {
      markSkipped(a.match_id, "not_pending");
      continue;
    }
    restoredMatchIds.push(a.match_id);
  }

  // 锁定段检查：目标段或当前所在段只要有一边已公布，且回滚会改变时刻/归属，
  // 就必须先解锁。只看目标段会漏掉「场次当前在锁定段、目标版本把它拉回未锁段」。
  const lockedConflicts = new Set<number>();
  for (const a of assignments) {
    if (skippedSet.has(a.match_id)) continue;
    const cur = currentById.get(a.match_id);
    const curSeg = currentPlacementById.get(a.match_id)?.segmentId ?? null;
    const targetLocked = a.segment_id != null && lockedSegmentIds.has(a.segment_id);
    const currentLocked = curSeg != null && lockedSegmentIds.has(curSeg);
    if (!targetLocked && !currentLocked) continue;
    const same =
      cur != null &&
      cur.kickoff_week === a.week &&
      cur.kickoff_day === a.day &&
      cur.kickoff_time === a.time &&
      curSeg === a.segment_id;
    if (!same) {
      if (targetLocked) lockedConflicts.add(a.segment_id!);
      if (currentLocked) lockedConflicts.add(curSeg!);
    }
  }
  if (lockedConflicts.size > 0) {
    const ids = [...lockedConflicts].sort((a, b) => a - b).join("、");
    throw new SeasonRevisionError("segment_locked", `段 ${ids} 已公布且目标时刻不同，先解锁再回滚`);
  }

  const restoredSet = new Set(restoredMatchIds);
  const restoreJson = JSON.stringify(
    assignments
      .filter((a) => restoredSet.has(a.match_id))
      .map((a) => ({ matchId: a.match_id, week: a.week, day: a.day, time: a.time, override: a.override, reason: a.reason }))
  );

  // 回滚后的整季状态在写库前就算好（不经二次读库）：
  // 不在版本里的场次保持现状；要回滚的场次换成版本时刻（跳过的保持现状）。
  const restoreById = new Map<number, (typeof assignments)[number]>();
  for (const a of assignments) {
    if (restoredSet.has(a.match_id)) restoreById.set(a.match_id, a);
  }
  const targetIds = new Set(assignments.map((a) => a.match_id));
  const clearedMatchIds: number[] = [];
  const placements: SeasonPlacement[] = [];
  for (const p of data.placements) {
    const a = restoreById.get(p.matchId);
    if (a && !skippedSet.has(p.matchId)) {
      // 场次被回滚：换成版本里的时刻 / override / reason（segmentId 用版本存的，回滚不猜）
      placements.push({
        matchId: p.matchId,
        // 回滚只改时刻/override/reason；段归属沿用当前赛历派生，避免旧 segment_id 已被重建。
        segmentId: p.segmentId,
        week: a.week,
        day: a.day,
        time: a.time,
        override: a.override === 1,
        reason: a.reason,
        homeTeamId: p.homeTeamId,
        awayTeamId: p.awayTeamId,
      });
      continue;
    }
    // 所有 revision 都是整季快照：当前有排期、目标版本里没有的场次，回滚时应清掉。
    // 只清还能改的场（pending、无比分）；已开赛/有比分的保留现状并计入 skipped。
    if (!targetIds.has(p.matchId)) {
      const m = matchById.get(p.matchId);
      const mutable =
        m != null &&
        m.status === "pending" &&
        m.scoreHome == null &&
        m.scoreAway == null;
      const locked = p.segmentId != null && lockedSegmentIds.has(p.segmentId);
      if (mutable && !locked) {
        clearedMatchIds.push(p.matchId);
        continue;
      }
      if (!mutable) markSkipped(p.matchId, "not_pending");
    }
    placements.push(p);
  }
  // 版本里有、当前没排上的场次（提交后被清空过）也要回到版本状态。
  const placedIds = new Set(placements.map((p) => p.matchId));
  for (const [id, a] of restoreById) {
    if (placedIds.has(id)) continue;
    if (skippedSet.has(id)) continue; // 已开赛/有比分的场不写回目标时刻
    const m = matchById.get(id);
    if (!m) continue;
    placements.push({
      matchId: id,
      // 段归属以当前赛历派生为准；旧版本里的 segment_id 可能已被重建。
      segmentId: m.segmentId,
      week: a.week,
      day: a.day,
      time: a.time,
      override: a.override === 1,
      reason: a.reason,
      homeTeamId: m.homeTeamId,
      awayTeamId: m.awayTeamId,
    });
  }
  placements.sort((a, b) => a.matchId - b.matchId);

  // 回滚也不能把已钉场次悄悄挪走：目标时刻与钉子不一致就整次拒绝。
  // 只检查本次回滚实际会写的场次；已开赛/无比分跳过的场次不会被移动。
  const pins = await listSeasonPins(db, seasonId);
  if (pins.length > 0) {
    const targetById = new Map(placements.map((p) => [p.matchId, p]));
    const pinConflicts: SeasonPinConflict[] = [];
    for (const pin of pins) {
      if (!currentPlacementById.has(pin.matchId) || skippedSet.has(pin.matchId)) continue;
      const next = targetById.get(pin.matchId);
      if (
        !next ||
        next.segmentId !== pin.segmentId ||
        next.day !== pin.day ||
        next.time !== pin.time
      ) {
        const seg = data.segments.find((s) => s.id === pin.segmentId);
        const where = seg ? `${seg.tournamentName} ${seg.stream}` : `段 ${pin.segmentId}`;
        const message = `#${pin.matchId} 已钉在 ${where} 第 ${pin.day} 天 ${pin.time}，回滚会移动或清空它`;
        pinConflicts.push({
          aMatchId: pin.matchId,
          bMatchId: null,
          segmentId: pin.segmentId,
          day: pin.day,
          time: pin.time,
          reason: "restore",
          message,
        });
      }
    }
    if (pinConflicts.length > 0) throw new SeasonPinConflictError(pinConflicts);
  }

  const violations = validateSeason(
    {
      segments: data.segments,
      placements,
      pools: data.pools,
      season: data.season,
      matches: data.matches,
      stageRoundWindows: data.stageRoundWindows,
    },
    rules
  );

  const stmts: D1PreparedStatement[] = [];
  let restoreStmtIndex = -1;
  if (restoredMatchIds.length > 0) {
    restoreStmtIndex = stmts.length;
    stmts.push(
      db.prepare(
        `UPDATE match AS m SET
                kickoff_week = CAST(json_extract(j.value, '$.week') AS INTEGER),
                kickoff_day = CAST(json_extract(j.value, '$.day') AS INTEGER),
                kickoff_time = json_extract(j.value, '$.time'),
                kickoff_override = CAST(json_extract(j.value, '$.override') AS INTEGER),
                kickoff_reason = json_extract(j.value, '$.reason')
           FROM json_each(?) AS j
          WHERE m.id = CAST(json_extract(j.value, '$.matchId') AS INTEGER)
            AND m.status = 'pending'
            AND m.score_home IS NULL
            AND m.score_away IS NULL`
      ).bind(restoreJson)
    );
  }
  let clearStmtIndex = -1;
  if (clearedMatchIds.length > 0) {
    clearStmtIndex = stmts.length;
    stmts.push(
      db.prepare(
        `UPDATE match AS m SET
                kickoff_week = NULL, kickoff_day = NULL, kickoff_time = NULL,
                kickoff_override = 0, kickoff_reason = NULL
           FROM json_each(?) AS j
          WHERE m.id = CAST(json_extract(j.value, '$.matchId') AS INTEGER)
            AND m.status = 'pending'
            AND m.score_home IS NULL
            AND m.score_away IS NULL`
      ).bind(JSON.stringify(clearedMatchIds.map((matchId) => ({ matchId }))))
    );
  }
  const expectedChanges: number[] = [];
  if (restoreStmtIndex >= 0) expectedChanges[restoreStmtIndex] = restoredMatchIds.length;
  if (clearStmtIndex >= 0) expectedChanges[clearStmtIndex] = clearedMatchIds.length;
  const { summary } = await runSeasonRevisionBatch(
    db,
    seasonId,
    placements,
    {
      createdBy: actor.createdBy,
      actorUserId: actor.actorUserId ?? null,
      status: "restored",
      note: `回滚自版本 r${revision}`,
      violations,
      totalMatches: data.matches.length,
      unmatchedMatchIds: placements.filter((p) => p.segmentId == null).map((p) => p.matchId),
    },
    stmts,
    1,
    expectedChanges,
    baseRevision
  );
  return {
    revision: summary,
    restoredMatchIds,
    clearedMatchIds,
    skippedMatchIds,
    skippedReasons: skippedReasons.sort((a, b) => a.matchId - b.matchId),
    violations,
  };
}
