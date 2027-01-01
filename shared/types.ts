// 前后端共享的类型与常量。
import type { AssistMethod, GoalMethod } from "./methods";
import type { FairPlayCoeffs } from "./fairPlay";
import type {
  InjuryDrawV2,
  InjuryDurationPolicy,
  InjuryFallbackReason,
  InjurySeverity,
} from "./injuries";
import type { AssignKey } from "./tactics";

// 伤病档位 / 抽选元数据定义在 shared/injuries.ts（与伤病名库同文件，便于一处维护），这里转出
export type {
  InjuryDrawV2,
  InjuryDurationPolicy,
  InjuryFallbackReason,
  InjurySeverity,
};

export type Role = "coach" | "admin" | "superadmin";
export type TournamentStatus = "draft" | "registering" | "running" | "archived";
export type TournamentFormat = "single_elim" | "round_robin" | "group_knockout" | "custom";
/** 赛季生命周期，跟随 Club：preparing 未开赛 → running 进行中 → settled 已结算（只读） */
export type SeasonStatus = "preparing" | "running" | "settled";
/** 赛事类型，与 Club `season_tournaments.competition_type` 对齐 */
export type CompetitionType =
  | "league_premier"
  | "league_second"
  | "champions_cup"
  | "super_cup"
  | "qualifying";
export const COMPETITION_TYPES = [
  "league_premier",
  "league_second",
  "champions_cup",
  "super_cup",
  "qualifying",
] as const satisfies readonly CompetitionType[];
export function isCompetitionType(v: unknown): v is CompetitionType {
  return typeof v === "string" && (COMPETITION_TYPES as readonly string[]).includes(v);
}
export type StageKind = "elim" | "round_robin" | "group" | "qualifier";
/**
 * 淘汰赛型阶段：有对阵树、没有积分榜。资格赛按树形淘汰推进，和 elim 同属一类；
 * 但「季军赛」「双方弃权判定」这类规则只对 elim 成立，不要用这个函数代替判断。
 */
export function isKnockoutKind(kind: StageKind): kind is "elim" | "qualifier" {
  return kind === "elim" || kind === "qualifier";
}
export type MatchStatus = "pending" | "live" | "finished";
export type EventType = "goal" | "yellow" | "red";

// ---------- 行类型（与 D1 schema 一一对应） ----------

export interface UserRow {
  id: number;
  name: string;
  email: string | null;
  password_hash: string;
  role: Role;
  created_at: string;
}

export interface TeamRow {
  id: number;
  org_id: number;
  name: string;
  created_by: number | null;
  created_at: string;
}

export interface PlayerRow {
  id: number;
  team_id: number;
  name: string;
  number: string | null;
  created_at: string;
}

export interface SeasonRow {
  id: number;
  name: string;
  weeks: number;
  /** Club 赛季号（如 9）；未绑定 Club 的历史赛季为 null */
  club_season: number | null;
  status: SeasonStatus;
  /** 最近一次与 Club 同步的时间；从未同步为 null */
  club_synced_at: string | null;
  created_at: string;
}

export interface TournamentRow {
  id: number;
  org_id: number;
  name: string;
  description: string | null;
  format: TournamentFormat;
  status: TournamentStatus;
  config_json: string;
  created_by: number;
  created_at: string;
  /** 所属赛季；历史赛事可能为 null */
  season_id: number | null;
  /** 赛事类型；未回填/未指定为 null */
  competition_type: CompetitionType | null;
}

export interface StageRow {
  id: number;
  tournament_id: number;
  kind: StageKind;
  sort_order: number;
  config_json: string;
  created_at: string;
}

export interface GroupRow {
  id: number;
  stage_id: number;
  name: string;
  sort_order: number;
}

export interface EntryRow {
  id: number;
  tournament_id: number;
  team_id: number;
  seed: number;
  group_id: number | null;
  created_at: string;
}

export interface MatchRow {
  id: number;
  stage_id: number;
  round: number;
  slot: number;
  leg: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  status: MatchStatus;
  winner_entry_id: number | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface StandingRow {
  id: number;
  stage_id: number;
  group_id: number | null;
  entry_id: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  pts: number;
  gf: number;
  ga: number;
  pen_won: number;
  pen_lost: number;
}

export interface MatchEventRow {
  id: number;
  match_id: number;
  entry_id: number;
  player_id: number | null;
  type: EventType;
  minute: number | null;
  created_by: number;
  created_at: string;
}

// ---------- 阶段名册（stage_entry，migrations/0043） ----------
/** 名册行来源：第一阶段补齐 / 手动指定 / 区间取人 / 交叉对阵 / 上游晋级 / 存量回填 */
export type EntrySource = "initial" | "manual" | "range" | "cross" | "promote" | "backfill";

/** 一支队在一个阶段的报名视图（含队伍名，管理端与公开页共用） */
export interface StageEntryDTO {
  entryId: number;
  teamId: number;
  teamName: string;
  seed: number;
  entrySource: EntrySource;
  status: "active" | "withdrawn";
  groupId: number | null;
  fromStageId: number | null;
}

/** 名册健康度：空 → 首阶段缺报名队 → 场次引用名册外 entry → ok（仅管理端详情带） */
export type StageRosterState = "ok" | "empty" | "missing_initial" | "matches_outside_roster";

// 同分决胜链的可用比较项（积分永远第一，种子位永远兜底）
export type TiebreakerKey = "gd" | "gf" | "h2h";

// ---------- 停赛规则（存 config_json.suspension） ----------

export interface SuspensionConfig {
  redBan: number; // 直红停赛场数
  red2yBan: number; // 两黄变一红停赛场数
  yellowThreshold: number; // 累积黄牌停赛阈值，0 = 不启用黄牌累积停赛
  yellowResetAt: string | null; // 手动"清零黄牌累计"的时间戳锚点；锚点后录入的黄牌重新计数
}

// 单个球员的停赛/黄牌累积状态（纯派生，实时计算）
export interface SuspensionStatusDTO {
  playerId: number;
  playerName: string;
  teamId: number;
  teamName: string;
  entryId: number;
  remaining: number; // 剩余停赛场数，> 0 即停赛中
  yellows: number; // 当前累积黄牌数（清零锚点后口径）
}

export interface SuspensionsResp {
  config: SuspensionConfig;
  players: SuspensionStatusDTO[]; // 只含有红黄牌记录的球员
}

// ---------- 伤停登记（injury / injury_miss 表，状态查询时派生） ----------

// 一条伤停登记关联的缺阵比赛（跨赛事；赛事名标注用）
export interface InjuryMissDTO {
  matchId: number;
  tournamentId: number;
  tournamentName: string;
  round: number;
  stageKind: StageKind;
  status: "pending" | "live" | "finished";
}

export type InjuryMissSource = "manual" | "auto";

// 管理端缺阵行：在公开形状上补来源与开球日（dayIndex 用于排序，无开球排最后）。
// 新字段可选：spec §6.3 要求「新增字段可选/可空，不破坏」；管理端新接口会全部返回。
export interface AdminInjuryMissDTO extends InjuryMissDTO {
  source?: InjuryMissSource;
  kickoffWeek?: number | null;
  kickoffDay?: number | null;
  kickoffTime?: string | null;
  /** 开球日绝对日序号 = (kickoffWeek - 1) * 7 + (kickoffDay - 1)；无开球为 null。 */
  dayIndex?: number | null;
}

export type InjuryRandomSource = "crypto" | "random.org";

// 管理端单条伤停登记
export interface InjuryStatusDTO {
  id: number;
  // 受伤事实，永久快照（spec §4.3）：受伤队与受伤时队名/队徽，不随转会、改名变化。
  teamId: number;
  teamName: string;
  teamLogoUrl?: string | null;
  // 展示队：season_end_team_id ?? current_team_id ?? team_id；管理页表格、筛选与详情用。
  displayTeamId: number;
  displayTeamName: string;
  displayTeamLogoUrl?: string | null;
  playerId: number;
  playerName: string;
  position: string | null;
  eventId: number; // 挂靠的伤病事件（injury_minor / injury_major）
  severity: InjurySeverity; // 派生自事件类型；改事件类型会被拒绝（先删登记）
  injuryName: string | null;
  note: string | null;
  createdAt: string;
  fromMatchId: number; // 受伤那一场（event 所属比赛）
  fromLabel: string; // 受伤那场的可读标签（赛事名 · 第几轮）
  fromOpponentName?: string | null; // 受伤场对手；旧接口缺省
  fromMinute?: number | null; // 受伤事件分钟；旧接口缺省
  misses: AdminInjuryMissDTO[];
  recoverPercent: number; // 伤愈进度 = 已打完的缺阵场 / 总勾选缺阵场
  // 以下为伤停日历扩展字段（spec §7.5）：管理端新接口返回；旧接口/旧记录可缺省，读取按 ?? null 处理。
  outDays?: number | null; // 伤停天数；null = 未登记天数（手动模式）
  returnDay?: number | null; // 复出日 absoluteDay = D + out_days + 1（当天可出场）
  injuryDay?: number | null; // 受伤日 absoluteDay D；旧接口缺省，客户端按 returnDay/outDays 反推
  calendarSeasonId?: number | null; // 解析伤停窗口时用的赛季（防止跨赛季复用）
  autoExpand?: boolean; // true = 缺阵比赛按日历自动展开
  randomSource?: InjuryRandomSource | null; // 本次抽选实际使用的随机源
  draw?: InjuryDrawV2 | null; // 抽名/抽时长审计元数据；不含 secret
  // 生命周期（spec 2026-12-05 §7.3）：阶段 4 起由管理端接口填充；旧接口缺省，读取按 ?? null 容错。
  state?: InjuryLifecycleState;
  stateReason?: InjuryStateReason;
  healedAt?: string | null;
  healedSource?: "auto" | "manual" | null;
  autoHealPaused?: boolean;
  lastRecalcAt?: string | null;
  lastRecalcDiff?: InjuryRecalcDiff | null;
  currentDay?: number | null; // 该队该赛季的当前日（spec §4）
  healConflict?: InjuryHealConflict | null; // 仅 healed_source='manual'
  windowBacklog?: InjuryWindowBacklog | null; // 窗口内未记录的 live/finished；无 R/无赛季为 null
}

export interface InjuryListResp {
  injuries: InjuryStatusDTO[];
}

// 可勾选为「缺阵」的比赛：该队跨赛事全量（含已完赛，支持补录）
export interface InjuryMissCandidateDTO extends AdminInjuryMissDTO {
  homeTeamId: number; // 与登记球队的 teamId 比对，决定显示「主」还是「客」
  awayTeamId: number | null; // 对手未编排时为 null
  homeTeamName: string | null;
  awayTeamName: string | null;
}

export interface InjuryCandidatesResp {
  candidates: InjuryMissCandidateDTO[];
}

// 伤停日历：absoluteDay = (week-1)*7 + (day-1)，1 基；窗口 [D+1, D+N]，复出日 returnDay = D+N+1 当天可出场。
export interface InjuryCalendarDTO {
  seasonId: number;
  injuryDay: number;
  injuryWeek: number;
  injuryDayOfWeek: number; // 1..7（周一..周日）
  returnDay: number;
  returnWeek: number;
  returnDayOfWeek: number;
  seasonEndsAfterReturn: boolean;
}

export type InjuryCalendarReason = "season_mapping_missing" | "kickoff_missing";

// POST /api/admin/injuries/roll 的响应（spec §7.1）
export interface InjuryRollResp {
  eventId: number;
  severity: InjurySeverity;
  maxOutDays: 53 | 84;
  durationPolicy: InjuryDurationPolicy;
  injuryName: string;
  outDays: number;
  source: InjuryRandomSource;
  fallback: boolean;
  fallbackReason?: InjuryFallbackReason;
  draw: InjuryDrawV2;
  calendar: InjuryCalendarDTO | null;
  autoEligible: boolean;
  reason: InjuryCalendarReason | null;
  misses: AdminInjuryMissDTO[];
}

// GET /api/admin/injuries/config：客户端不得硬编码 53/84，读这里
export interface InjuryConfigResp {
  maxOutDays: 53 | 84;
  hardMaxOutDays: 84;
  durationPolicy: InjuryDurationPolicy;
  catalogVersion: number;
  /** 窗口口径版本：2 = [D+1, D+N]、R = D+N+1；旧服务端缺省按 1（旧口径）。 */
  windowVersion?: 1 | 2;
  /** 窗口口径文案（spec §10.1）：版本 2 起给出，供前端展示与自检。 */
  window?: InjuryWindowConfig;
  /** 自动伤愈宽限天数（spec §6.5）：currentDay == R 仍等待，> R 才结案。 */
  autoHealGraceDays?: number;
}

export interface InjuryWindowConfig {
  start: "D+1";
  end: "D+N";
  return: "D+N+1";
}

// POST /api/admin/injuries、PUT /api/admin/injuries/:id 的响应
export interface InjurySaveResp {
  ok: true;
  id: number;
  misses: AdminInjuryMissDTO[];
  /** 保存后的派生状态（spec §7.3/§10.6.1）。 */
  state?: InjuryLifecycleState;
  stateReason?: InjuryStateReason;
  /** 本次保存是否清掉了 healed_at / healed_source（管理员改了缺阵集合）。 */
  reopened?: boolean;
  /** auto 记录省略 autoExpand 却带了 missMatchIds：集合被忽略。 */
  ignoredMissMatchIds?: boolean;
  /** 保存后重查的窗口缺口；无 R/无赛季为 null。 */
  windowBacklog?: InjuryWindowBacklog | null;
}

// POST /api/admin/injuries/:id/recalc 的响应（spec §10.3）
export interface InjuryRecalcResp {
  ok: true;
  injuryId?: number;
  state?: InjuryLifecycleState;
  stateReason?: InjuryStateReason;
  injuryDay?: number | null;
  /** 该队该赛季的当前日（spec §4）。 */
  currentDay?: number | null;
  added: number[];
  removed: number[];
  skipped?: number[];
  unhealed?: boolean;
  healed?: boolean;
  partial?: boolean;
  healConflict?: InjuryHealConflict | null;
  windowBacklog?: InjuryWindowBacklog | null;
  dryRun?: boolean;
  lastRecalcAt?: string | null;
  misses: AdminInjuryMissDTO[];
  returnDay: number | null;
}

export interface InjuryRecalcReq {
  dryRun?: boolean;
}

export interface InjuryBackfillReq {
  confirm?: boolean;
}

// POST /api/admin/injuries/:id/heal 的响应（spec §10.4）
export interface InjuryHealResp {
  ok: true;
  id: number;
  state: InjuryLifecycleState;
  stateReason: InjuryStateReason;
  healedAt: string;
  healedSource: "manual";
  healConflict: InjuryHealConflict;
  voidedMatchIds: number[];
  voidedCount: number;
  windowBacklog: InjuryWindowBacklog | null;
  currentDay: number | null;
}

export interface InjuryHealReq {
  /** 只进审计 payload，不改登记备注。 */
  note?: string;
}

// POST /api/admin/injuries/:id/unheal 的响应（spec §10.5）
export interface InjuryUnhealResp {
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

// ───────────────────────── 伤停生命周期（spec 2026-12-05 §6/§7.3/§8） ─────────────────────────

export type InjuryLifecycleState = "active" | "awaiting_schedule" | "healed";

export type InjuryStateReason =
  | "before_return" // active，未到 R
  | "manual_no_return" // 新写入的手动/无时长登记，R 为空；不显示「存量」
  | "missing_duration" // 自动模式却缺 out_days/return_day，数据异常
  | "legacy_no_return" // 存量（legacy_lifecycle=1）无 R
  | "legacy_finished" // 存量回退：有缺阵行且全部完赛
  | "legacy_zero_closed" // 存量回退：0 缺阵且赛季已关
  | "awaiting_auto" // 到 R，自动模式，等 sweep
  | "awaiting_manual" // 到 R，手动模式，永不自动结案
  | "awaiting_paused" // 到 R，自动模式但 auto_heal_paused=1
  | "awaiting_live" // 到 R，窗口内有进行中且无缺阵行的比赛，先补行
  | "healed_auto"
  | "healed_manual";

export interface InjuryHealConflict {
  /** 窗口内已排期、仍未开打/进行中、且当前没有对应缺阵行的比赛（desired − 已有行）。 */
  pendingMatchIds: number[];
  /** 该登记下当前 status='pending' 的缺阵行：heal 会把这些行同批作废（保留 live/finished）。 */
  voidMatchIds: number[];
}

export interface InjuryWindowBacklog {
  /** 窗口内 status='live' 且完全没有 injury_miss 行；非空则禁止自动结案。 */
  liveMatchIds: number[];
  /** 窗口内 status='finished' 且完全没有 injury_miss 行；不阻止结案，但必须提示。 */
  finishedMatchIds: number[];
}

export type InjuryRecalcDiffReason =
  | "recalc"
  | "auto_heal"
  | "season_closed"
  | "backfill"
  | "backfill_matches"
  | "mode_change"
  | "legacy_finished"
  | "legacy_zero_closed"
  | "stage_delete"
  | "tournament_archive";

export interface InjuryRecalcDiff {
  added: number[];
  removed: number[];
  skipped?: number[];
  unhealed?: boolean;
  healed?: boolean;
  partial?: boolean;
  windowBacklog?: InjuryWindowBacklog;
  healConflict?: InjuryHealConflict;
  reason?: InjuryRecalcDiffReason;
  /** 有效队（当前队）与受伤队不同时标注，供 UI 提示转会后的重算范围。 */
  teamChanged?: boolean;
  fromTeamId?: number;
  toTeamId?: number;
  trigger: string;
  at: string;
}

export type InjuryTrigger =
  | "manual"
  | "create"
  | "update"
  | "schedule_generate"
  | "schedule_add"
  | "schedule_bulk"
  | "schedule_delete"
  | "schedule_clear"
  | "stage_delete"
  | "bracket_change"
  | "group_move"
  | "complete_double"
  | "kickoff_commit"
  | "kickoff_clear"
  | "kickoff_patch"
  | "kickoff_restore"
  | "season_commit"
  | "restore"
  | "tournament_archive"
  | "backfill_matches"
  | "backfill"
  | "player_transfer"
  | "cron";

export type InjuryLifecycleError =
  | "injury_not_found"
  | "not_auto"
  | "injury_healed"
  | "out_days_missing"
  | "out_days_invalid"
  | "season_mapping_missing"
  | "team_season_mismatch"
  | "kickoff_missing";

/** 重算选项（spec §8.1）。actorUserId 为审计 actor 的实现期补充：cron/回填传 null（§10.7）。 */
export interface RecalcOptions {
  /** 显式补录：把窗口内 finished 的缺失行也写进来；默认 false（默认含 pending + live）。 */
  includeFinished?: boolean;
  /** 只插不改：忽略 removed / 撤销 / 自动伤愈 / return_day 更新；仅 backfill_matches 使用。 */
  insertOnly?: boolean;
  /** 预演：只读规划并返回 added/removed/skipped/windowBacklog，不写任何表（§10.3）。 */
  dryRun?: boolean;
  /** 是否允许 planner 计算 §8.4 第 6 步的自动伤愈；回填用 false。 */
  autoHeal?: boolean;
  /** 仅管理员显式「重算」或保存自动模式时传 true。 */
  clearPause?: boolean;
  /** 请求内预算；默认 1500ms。cron/backfill 传 Infinity。 */
  budgetMs?: number;
  /** 审计 actor；不传按 null（cron / 脚本）。 */
  actorUserId?: number | null;
}

/** 重算结果（spec §8.1）。healed 为附加字段：告诉 cron/调用方本轮是否写了自动结案。 */
export interface RecalcResult {
  ok: true;
  injuryId: number;
  state: InjuryLifecycleState;
  stateReason: InjuryStateReason;
  injuryDay: number | null;
  returnDay: number | null;
  currentDay: number | null;
  added: number[];
  removed: number[];
  skipped: number[];
  unhealed: boolean;
  healed: boolean;
  partial: boolean;
  healConflict: InjuryHealConflict | null;
  windowBacklog: InjuryWindowBacklog;
  dryRun: boolean;
  lastRecalcAt: string | null;
}

/** 纯规划输入（spec §8.1）；trigger 为实现期补充：审计 payload 需要它。 */
export interface LifecyclePlanInput {
  injury: {
    id: number;
    teamId: number;
    eventMatchId: number | null;
    outDays: number | null;
    returnDay: number | null;
    autoExpand: boolean;
    healedAt: string | null;
    healedSource: "auto" | "manual" | null;
    autoHealPaused: boolean;
    legacyLifecycle: boolean;
  };
  season: {
    seasonId: number;
    seasonWeeks: number | null;
    kickoffWeek: number;
    kickoffDay: number;
  } | null;
  candidates: Array<{
    matchId: number;
    dayIndex: number;
    status: "pending" | "live" | "finished";
    kickoffTime: string | null;
  }>;
  existing: Array<{
    matchId: number;
    source: "auto" | "manual";
    status: "pending" | "live" | "finished";
  }>;
  currentDay: number | null;
  seasonClosed: boolean;
  /** has_open=0 且赛事仍未 archived：后续比赛可能还没生成，不能按 currentDay>R 结案。 */
  hasUnscheduled: boolean;
  now: string;
  trigger: InjuryTrigger;
  opts: RecalcOptions;
}

/**
 * 规划语句（spec §8.1）：只描述意图，不携带 D1PreparedStatement。
 * Worker 适配器转 prepared statement；回填脚本转 SQL 文本。
 */
export type PlannedStatement =
  | { kind: "clear_pause"; injuryId: number }
  | { kind: "unheal"; injuryId: number }
  | {
      kind: "update_injury";
      injuryId: number;
      returnDay: number | null;
      seasonId: number | null;
      lastRecalcAt: string;
      insertOnly: boolean;
    }
  | { kind: "delete"; injuryId: number; matchId: number }
  | {
      kind: "insert";
      injuryId: number;
      matchId: number;
      injuryDay: number;
      returnDay: number;
      eventMatchId: number | null;
      includeFinished: boolean;
      insertOnly: boolean;
    }
  | { kind: "heal"; injuryId: number; healedAt: string; guard: AutoHealGuard }
  | {
      kind: "audit";
      action: string;
      targetId: number;
      actorUserId: number | null;
      detail: Record<string, unknown>;
    };

/** §8.8 自动伤愈 SQL 的绑定参数（唯一口径在 SQL 里，planner 只负责条件判定）。 */
export interface AutoHealGuard {
  seasonClosed: boolean;
  currentDay: number | null;
  /** 本轮候选 matchId（含 live）：窗口内还有 live 就不结案。 */
  candidateMatchIds: number[];
  hasUnscheduled: boolean;
}

export interface LifecyclePlan {
  injuryDay: number | null;
  returnDay: number | null;
  added: number[];
  removed: number[];
  skipped: number[];
  desired: number[];
  unhealed: boolean;
  healed: boolean;
  partial: boolean;
  healConflict: InjuryHealConflict | null;
  windowBacklog: InjuryWindowBacklog;
  statements: PlannedStatement[];
  /** true = 预演，statements 为空。 */
  dryRun: boolean;
  /** healed_source='manual'：只读早退，不生成任何写语句（§8.2 #12）。 */
  manualHealed: boolean;
}

// 集中登记页的「待登记」清单：已记 injury_minor/major、但还没建伤停登记的事件
export interface InjuryEventCandidateDTO {
  eventId: number;
  matchId: number;
  tournamentId: number;
  tournamentName: string;
  round: number;
  stageKind: StageKind;
  matchStatus: "pending" | "live" | "finished";
  teamId: number;
  teamName: string;
  playerId: number | null; // 事件没记球员时为 null（这种事件要先去赛程里补上球员才能登记）
  playerName: string | null;
  severity: InjurySeverity;
  minute: number | null;
  opponentName: string | null;
  finishedAt: string | null;
}

export interface InjuryEventCandidatesResp {
  events: InjuryEventCandidateDTO[];
}

// 公开端「因伤缺阵」名单：某场比赛中被登记为缺阵的球员（按队分组）
export interface PublicAbsenceDTO {
  playerId: number;
  playerName: string;
  teamId: number;
  severity: InjurySeverity;
  injuryName: string | null;
  note: string | null;
  recoverPercent: number; // 只给进度条用；对外文案用 recoverStageLabel 的自然阶段词
}

export interface MatchAbsencesResp {
  home: PublicAbsenceDTO[];
  away: PublicAbsenceDTO[];
}

// 公开端「伤停动态」：仍在伤停中的登记（剩余缺阵场在前，跨赛事标注赛事名）
export interface InjuryWatchDTO {
  playerId: number;
  playerName: string;
  teamId: number;
  teamName: string;
  severity: InjurySeverity;
  injuryName: string | null;
  note: string | null;
  recoverPercent: number;
  misses: InjuryMissDTO[];
  injuredInLabel: string; // 受伤那一场的可读标签（赛事名 · 第几轮）
}

export interface InjuryWatchGroupDTO {
  teamId: number;
  teamName: string;
  logoUrl: string | null;
  injuries: InjuryWatchDTO[];
}

export interface TournamentInjuriesResp {
  groups: InjuryWatchGroupDTO[];
}

// ---------- 配置（存 config_json 的形状） ----------

// 非首阶段声明"从上一阶段拿谁"
export interface StageSource {
  // entries：直接指定 entry id（手动编排用）；take：按上一阶段排名取人；
  // cross：小组交叉映射模板，如 ["A1-B2", "C1-D2", "B1-A2", "D1-C1"]
  take?: number; // 取上一阶段前 N 名（等价 from:1, to:take，保留兼容）
  from?: number; // 名次区间起点（含），如 5
  to?: number; // 名次区间终点（含），如 8；与 from 搭配取第 from..to 名
  fromStage?: number; // 取自哪个阶段（stage id）；缺省 = 上一阶段
  cross?: string[];
  entries?: number[];
}

export interface ElimStageConfig {
  legs?: 1 | 2; // 各轮回合数
  final_legs?: 1 | 2; // 决赛回合数；季军赛与决赛一致。缺省跟随 legs
  third_place?: boolean;
  source?: StageSource;
}

export interface RoundRobinStageConfig {
  loops?: 1 | 2;
  /** 双循环模式（spec §4.2）：缺省/非法值 → asymmetric；单循环忽略 */
  secondLoopMode?: "mirror" | "asymmetric";
  source?: StageSource;
  carry?: CarryConfig;
}

// 循环赛阶段从上游循环赛阶段带分进来，按倍数折算。没有这个键 = 不带入（历史行为）。
// 折算基数 = 源阶段榜上的实际积分（源榜的 pts，已扣过该阶段命中的扣分），四舍五入到整数分。
export interface CarryConfig {
  fromStage?: number; // 源阶段 id；缺省 = 排在本阶段前面的最近一个 round_robin 阶段
  mode?: CarryMode; // 缺省 "record"
  multiplier: number; // 倍数：浮点且 ≥ 0，1 = 源分照搬、0.5 = 一半、0 = 不带分（v5.6.1 起从百分数改口径）
}

// points：只带折算后的分（场次列只算本阶段）；record：场次列也叠加源阶段战绩（苏超式总战绩）
export type CarryMode = "points" | "record";

export interface GroupStageConfig {
  group_count?: number;
  loops?: 1 | 2;
  /** 双循环模式（spec §4.2）：缺省/非法值 → asymmetric；单循环忽略 */
  secondLoopMode?: "mirror" | "asymmetric";
  qualify_per_group?: number;
  cross?: string[]; // 出线映射模板
  source?: StageSource;
}

export type StageConfig = ElimStageConfig | RoundRobinStageConfig | GroupStageConfig;

// 建赛预设：新建赛事时写入 tournament.config_json，编排引擎按它生成 stage 结构。
// custom = 空白编排，没有预设，也不预建任何阶段。
export const DEFAULT_TOURNAMENT_CONFIG: Partial<Record<TournamentFormat, StageConfig>> = {
  single_elim: { legs: 1, third_place: false },
  round_robin: { loops: 2 },
  group_knockout: { group_count: 4, loops: 1, qualify_per_group: 2 },
};

// ---------- 排名段标记（存 config_json.rankZones / rankZoneStyle） ----------

export type RankZoneStyle = "strip" | "divider"; // 左缘色条+图例 / 区间分隔线

export type RankZoneScope =
  | { kind: "all" } // 全部积分表
  | { kind: "stage"; stageId: number } // 指定阶段（循环/小组）
  | { kind: "group"; groupId: number }; // 指定小组

export interface RankZone {
  id: string; // 稳定 key（编辑不丢）
  name: string; // 如「升级区」，图例/线名直接用它
  from: number; // 名次区间起点（含），1 起
  to: number; // 名次区间终点（含），from ≤ to
  color: string; // #rrggbb
  enabled: boolean; // 停用：不渲染、不参与命中
  scope: RankZoneScope;
}

// 解析+校验+命中规则在 shared/rankZones.ts；数组顺序即优先级，越前越高。
export interface RankZoneSettings {
  style: RankZoneStyle;
  zones: RankZone[];
}

// ---------- API 载荷 ----------

export interface RegisterReq {
  name: string;
  password: string;
  signupCode: string;
  email?: string;
}

export interface LoginReq {
  name: string;
  password: string;
}

export interface MeResp {
  id: number;
  name: string;
  role: Role;
  teamId: number | null; // 绑定的队伍，未绑为 null
  locked: boolean; // 观众号：无码注册被锁定，解锁后才能绑队
  mustChangePassword: boolean; // 密码被重置后未改密：强制先改密码
}

// GET /api/auth/me 响应（统一认证迁移步骤②）：user 与认证模式一起下发。
// authMode=oidc 时前端把登录/注册/改密/登出入口指向认证中心（authHome）。
// syncProbe（进站即探测）：匿名 + oidc + 非冷却期时为 true，前端据此自动跳 /api/auth/sync
export interface MeEnvelope {
  user: MeResp | null;
  authMode: "oidc" | "shared";
  authHome: string | null;
  syncProbe?: boolean;
}

// ---------- API DTO（camelCase，路由层做映射） ----------

export interface TeamDTO {
  id: number;
  name: string;
  playerCount: number;
  entryCount: number;
  logoUrl: string | null;
}

export interface PlayerDTO {
  id: number;
  name: string;
  number: string | null;
}

export interface TournamentDTO {
  id: number;
  name: string;
  description: string | null;
  format: TournamentFormat;
  status: TournamentStatus;
  createdAt: string;
  entryCount: number;
  coverUrl: string | null;
  /** 所属赛季；历史赛事/未回填时为 null */
  seasonId?: number | null;
  /** 赛事类型；未指定时缺省或 null */
  competitionType?: CompetitionType | null;
  /** 所属赛季名（仅列表接口带，随 seasonId 一起 JOIN 出来） */
  seasonName?: string | null;
}

export interface EntryDTO {
  id: number;
  teamId: number;
  teamName: string;
  seed: number;
  groupId: number | null;
  playerCount: number;
  /** 该队全部扣分合计（各阶段明细见 deductions） */
  pointsDeducted: number;
  teamLogoUrl: string | null;
  /** 扣分记录（仅管理端赛事详情带；公开端不带） */
  deductions?: DeductionDTO[];
}

// 一条扣分：只作用于 stageId 那个阶段；stageId 为 null = 全赛事所有积分阶段
export interface DeductionDTO {
  id: number;
  points: number;
  stageId: number | null;
}

export interface StageDTO {
  id: number;
  kind: StageKind;
  sortOrder: number;
  /** 阶段显示名，空时前端用赛制名兜底 */
  name: string | null;
  config: StageConfig;
  /** 名次取人就绪提示（仅管理端详情带；null = 无取人规则、名册已与来源一致，或目标阶段是淘汰赛） */
  autofillHint?: string | null;
  /** 阶段名册（详情接口带；公开端只含 active，管理端含 withdrawn） */
  entries?: StageEntryDTO[];
  /** 名册健康度（仅管理端详情带） */
  rosterState?: StageRosterState;
  /** 阶段轮次 → 排期显示轮次（详情接口带；空数组 = 未导赛历，前端回落阶段内轮次） */
  roundDisplay?: StageRoundDisplayDTO[];
}

/** 轮次映射：round 是阶段内轮次，displayRound 是排期页同口径的显示轮次（null = 不显示数字） */
export interface StageRoundDisplayDTO {
  round: number;
  displayRound: number | null;
}

export interface GroupDTO {
  id: number;
  stageId: number;
  name: string;
  sortOrder: number;
}

export interface TournamentDetailDTO {
  tournament: TournamentDTO;
  stages: StageDTO[];
  groups: GroupDTO[];
  entries: EntryDTO[];
  tiebreakers?: TiebreakerKey[];
  rankZones?: RankZoneSettings | null;
  /** 公平竞赛系数（黄牌/红牌权重，缺省/非法项归一化回 1/2） */
  fairPlay: FairPlayCoeffs;
}

export interface SignupCodeResp {
  code: string;
  maxUses: number | null;
  expiresAt: string | null;
}

// ---------- 编排 ----------

export interface MatchDTO {
  id: number;
  stageId: number;
  round: number;
  slot: number;
  /** 资格赛「第几棵树」（1..qualifyCount）：同一棵树是一张完整对阵图；非资格赛场次为 null */
  treeNo: number | null;
  leg: number | null;
  homeEntryId: number | null;
  awayEntryId: number | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  scoreHome: number | null;
  scoreAway: number | null;
  penHome: number | null;
  penAway: number | null;
  status: "pending" | "live" | "finished";
  winnerEntryId: number | null;
  note: string | null;
  /** 弃权方：home / away / both；普通场为空 */
  walkoverSide?: "home" | "away" | "both" | null;
  /** 开球时刻（虚拟时刻：赛季第几周 / 周几 / HH:MM，不换算真实日期与时区） */
  kickoffWeek?: number | null;
  kickoffDay?: number | null;
  kickoffTime?: string | null;
  /** 比分曾改判过（公开单场页提示用，不给明细） */
  rescored?: boolean;
  /** 管理端赛程列表附带：双方是否已提交战术阵容（公开端不带） */
  homeLineupSubmitted?: boolean;
  awayLineupSubmitted?: boolean;
  /** 淘汰赛空席位候选占位（仅公开赛程下发；非空席位或算不出时缺省） */
  homePlaceholder?: string | null;
  awayPlaceholder?: string | null;
  events?: PublicMatchEventDTO[];
  stageKind?: StageKind;
  /** 所属阶段显示名，单轮查询时前端直接用作阶段头 */
  stageName?: string | null;
  homeLogoUrl?: string | null;
  awayLogoUrl?: string | null;
}

// 审计留痕（audit_log，排期 #10）：比赛域操作记录，管理端查看
export interface AuditEntryDTO {
  id: number;
  action: string;
  targetMatchId: number;
  actorName: string | null;
  detailJson: string | null;
  createdAt: string;
}

// ---------- 战术阵容提交（tactic_submission，migration 0009/0011） ----------

// slots_json 的存储形态：首发 {lid,position,player_id} + 替补 {kind:'bench',player_id}
export type StoredLineupSlot =
  | { lid: number; position: string; player_id: number }
  | { kind: "bench"; player_id: number };

// PUT /api/coach/matches/:mid/lineup 请求体
export interface LineupSubmitBody {
  form: string;
  slots: StoredLineupSlot[];
  /** 战术板编码串（FUT26 格式），随阵容存档；管理端备案可见 */
  code?: string;
  /** 球员指派：角色码 → 球员 id（见 shared/tactics 的 ASSIGN_GROUPS），只带已填项 */
  assign?: Record<string, number>;
}

// 球员附加信息（属性 / 徽章 / 身高）。player 表只有 id/name/number，这几个字段来自
// player_meta 表 —— 随名册同步从俱乐部平台镜像（见 worker/lib/clubMeta.ts），
// 读侧是 worker/lib/playerMeta.ts，查不到就整条不返回，前端「有才渲染」。
export interface PlayerMeta {
  /** game_attrs 原样镜像：英文键 → 0-99 数值。属性键见 shared/tactics 的 ATTR_KEYS 与
   *  shared/roleFit 的 FIT_ATTR_KEYS；另含 RoleID1-5 / PosID1-4（熟悉度与位置 id，
   *  fitScore 加分项输入）与展示参考用的 CA/PA（fitScore 引擎不读、不参与计算与排序）。
   *  名册级下发走 trimPlayerMetaForPool 白名单 */
  attrs?: Record<string, number>;
  /** FC26 PlayStyle id（金徽 = 基础 id + 100，口径见 shared/fc26Playstyles；可能是银也可能是金） */
  playstyles?: number[];
  /** 身高 cm；俱乐部平台取不到是 null（game_attrs.height 是回退来源，见 assignAttrValue） */
  height?: number | null;
}

export interface LineupPlayerDTO {
  playerId: number;
  /** 球员被删后为 null，前端显示「已离队」 */
  name: string | null;
  number: string | null;
  meta?: PlayerMeta;
}

export interface LineupStarterDTO extends LineupPlayerDTO {
  kind: "starter";
  lid: number;
  position: string;
}

export interface LineupBenchDTO extends LineupPlayerDTO {
  kind: "bench";
}

// 球员指派项。按 shared/tactics 的 ASSIGN_GROUPS 顺序输出；
// starter=false = 该球员已不在本场首发（保留不静默清空，前端标黄提示）。
export interface LineupAssignDTO {
  key: AssignKey;
  playerId: number;
  name: string | null;
  number: string | null;
  starter: boolean;
  meta?: PlayerMeta;
}

export interface TeamLineupDTO {
  teamId: number;
  teamName: string;
  /** 阵型值（如 433），展示用 shared/tactics 的 formTitle() 转义 */
  form: string;
  submittedAt: string;
  submittedBy: string | null;
  /** true = 这份阵容是经管理员授权的代打提交的（submittedBy 是代打者，不是本队教练） */
  viaProxy: boolean;
  starters: LineupStarterDTO[];
  bench: LineupBenchDTO[];
  /** 球员指派（未填则空数组） */
  assign: LineupAssignDTO[];
}

export interface MatchLineupDTO {
  home: TeamLineupDTO | null;
  away: TeamLineupDTO | null;
}

// ---------- 阵容「较上场」差异（管理端备案，v5.14.0） ----------

// 差异条目里的球员。按球员 id 认人；名字/号码只出现在上一场的人按 id 现查 player 表
// （改过名/换过号就显示最新值，球员被删后为 null，与 LineupPlayerDTO 口径一致）
export interface LineupDiffPlayerDTO {
  playerId: number;
  name: string | null;
  number: string | null;
  /** 仅首发有；in 取本场位置、out 取上一场位置 */
  position?: string;
}

export interface LineupDiffDTO {
  formChanged: boolean;
  /** null = 上一场没存战术码，只能提示「没存」；true/false = 码变/没变 */
  codeChanged: boolean | null;
  /** 本场有、上一场没有 */
  inStarters: LineupDiffPlayerDTO[];
  /** 上一场有、本场没有 */
  outStarters: LineupDiffPlayerDTO[];
  inBench: LineupDiffPlayerDTO[];
  outBench: LineupDiffPlayerDTO[];
}

// 管理端 GET /api/admin/matches/:id/lineup：在 MatchLineupDTO 上附加战术码备案（公开端不返回码）
// 与较上场阵容差异；没有上一场已结束场次（或上一场没交阵容）时 diff 为 null
export type AdminMatchLineupDTO = MatchLineupDTO & {
  homeCode: string;
  awayCode: string;
  homeDiff: LineupDiffDTO | null;
  awayDiff: LineupDiffDTO | null;
};

// ---------- 阵容代打（migration 0023） ----------
// 管理员把「提交某队某场阵容」的权限临时授给另一个账号；精确到单场，
// 有效性 = 未撤销且比赛未开打，故没有 expires_at。

// 教练端 GET /api/coach/proxy/sessions：我被授权代打的清单
export interface ProxySessionDTO {
  matchId: number;
  teamId: number;
  teamName: string;
  opponentName: string | null;
  side: "home" | "away";
  tournamentId: number;
  tournamentName: string;
  stageName: string | null;
  stageKind: StageKind;
  round: number;
  leg: number | null;
  submitted: boolean;
  submittedBy: string | null;
  grantedByName: string | null;
  grantedAt: string;
}

// 教练端 GET /api/coach/proxy/:mid/board：代打模式一次取全（名单 + 伤停停赛 + 已交阵容）
export interface ProxyBoardResp {
  session: ProxySessionDTO;
  // meta 随名册下发（裁剪版，口径见 worker/lib/playerMeta.ts 的 trimPlayerMetaForPool）：
  // 被代打队的阵容可能从没交过，候选行的属性 pill / 徽章不能只指望阵容 DTO
  players: { id: number; name: string; number: string | null; meta?: PlayerMeta }[];
  status: CoachStatusResp;
  lineup: TeamLineupDTO | null;
}

// 管理端 GET /api/admin/proxy-grants
export interface AdminProxyGrantDTO {
  id: number;
  matchId: number;
  teamId: number;
  teamName: string;
  opponentName: string | null;
  side: "home" | "away";
  tournamentId: number;
  tournamentName: string;
  stageName: string | null;
  round: number;
  granteeUserId: number;
  granteeName: string | null;
  granteeTeamName: string | null;
  grantedBy: number;
  grantedByName: string | null;
  createdAt: string;
  revokedAt: string | null;
  /** 未撤销且比赛未开打 */
  active: boolean;
  /** 被代打的那一队这场是否已有阵容 */
  submitted: boolean;
}

// 管理端 GET /api/admin/proxy-grants/context：授权页的候选账号
// （姓名取 auth 库 account.name；不带角色——教练端能不能用由权限点判定，看本库 role 会误判）
export interface ProxyGrantCandidateDTO {
  userId: number;
  name: string;
  teamId: number | null;
  teamName: string | null;
}

// 管理端 GET /api/admin/proxy-grants/match/:mid：选好比赛后取两队的 id 与已有授权
// （比赛列表 DTO 里没有 team id，靠队名反查不可靠）
export interface ProxyMatchSidesDTO {
  matchId: number;
  status: MatchStatus;
  tournamentId: number;
  tournamentName: string;
  stageName: string | null;
  round: number;
  leg: number | null;
  homeTeamId: number | null;
  homeTeamName: string | null;
  awayTeamId: number | null;
  awayTeamName: string | null;
  grants: AdminProxyGrantDTO[];
}

// ---------- 战术存档（tactic 表，migration 0009/0017） ----------

// /api/coach/tactics 列表项；roster 为战术页人员分配映射 {"首发lid"|"b0".."b8": "player_id"}
export interface TacticArchiveDTO {
  id: number;
  /** 11/12 位战术码（FUT26/FUT25），载入走解码回填 */
  code: string;
  form: string;
  buildup: string;
  lineHeight: number;
  note: string;
  roster: Record<string, string>;
  /** 球员指派：角色码 → 球员 id（跨场复用回填用） */
  assign: Record<string, number>;
  createdAt: string;
}

// ---------- 赛前情报：未开赛详情页三 Tab（交锋 / 球员 / 阵容） ----------

// GET /api/public/tournaments/:tid/matches/:mid/h2h
export interface H2HMeetingDTO {
  matchId: number;
  tournamentId: number;
  tournamentName: string;
  stageName: string | null;
  round: number;
  leg: number | null;
  /** 完赛日期 YYYY-MM-DD（缺失为空串） */
  dateLabel: string;
  homeTeamId: number | null;
  awayTeamId: number | null;
  homeTeamName: string;
  awayTeamName: string;
  homeLogoUrl: string | null;
  awayLogoUrl: string | null;
  scoreHome: number;
  scoreAway: number;
  penHome: number | null;
  penAway: number | null;
  walkoverSide: "home" | "away" | "both" | null;
  /** 胜方球队 id；平局 null（口径同积分榜：点球点胜=胜、双弃权双方不计胜） */
  winnerTeamId: number | null;
  isThisTournament: boolean;
}

export interface H2HFormItem {
  matchId: number;
  result: "W" | "D" | "L";
  /** 该队视角比分，如 "2:1" */
  scoreLabel: string;
  opponentName: string | null;
}

export interface H2HRankSide {
  rank: number;
  pts: number;
  played: number;
  groupName: string | null;
}

export interface H2HDTO {
  home: { teamId: number; teamName: string; logoUrl: string | null } | null;
  away: { teamId: number; teamName: string; logoUrl: string | null } | null;
  /** 跨赛事总交锋（全量场次计，不只展示的前 10 场）；无历史为 null */
  overall: {
    played: number;
    winsHome: number;
    draws: number;
    winsAway: number;
    avgGoals: number;
  } | null;
  meetings: H2HMeetingDTO[];
  /** 趣味彩蛋文案（最多 3 条）：连胜/不败、点球宿敌、最大分差之战、场均进球 */
  storylines: string[];
  homeForm: H2HFormItem[];
  awayForm: H2HFormItem[];
  /** 两队同在一个非淘汰赛阶段（同组/同循环赛）时才有当前排名 */
  ranks: { label: string; home: H2HRankSide; away: H2HRankSide } | null;
}

// GET /api/public/tournaments/:tid/matches/:mid/lineup-stats
export interface TacticXIPlayerDTO {
  lid: number;
  position: string;
  playerId: number;
  name: string | null;
  number: string | null;
  /** 窗口内该阵型位上的首发次数 */
  starts: number;
}

export interface TeamTacticsDTO {
  teamId: number;
  teamName: string;
  /** 计入统计的场次（含自动沿用上一场的） */
  sampleSize: number;
  /** 其中教练真实提交阵容的场次 */
  realSubmissions: number;
  /** 阵型使用分布，按次数降序 */
  forms: { form: string; n: number }[];
  typicalForm: string | null;
  /** 最常用阵型下各位置历史首发最多的球员（只含有人的位） */
  typicalXI: TacticXIPlayerDTO[];
  topStarter: {
    playerId: number;
    name: string;
    number: string | null;
    position: string;
    starts: number;
  } | null;
}

export interface LineupStatsDTO {
  home: TeamTacticsDTO | null;
  away: TeamTacticsDTO | null;
}

// ---------- 教练端：我的球队（/me/team，MyTeam 工作台） ----------
// positionGroup 只挂 MyTeam 局部 DTO，不污染 PlayerDTO（Tactics 等旧消费方不读新字段）。

export type CoachPositionGroup = "GK" | "DEF" | "MID" | "FWD";

export interface MyTeamPlayerDTO {
  id: number;
  name: string;
  number: string | null;
  /** 由 PlayerMeta.attrs.PosID1..4 推导；没有 meta/位置码时为 null */
  positionGroup: CoachPositionGroup | null;
  meta?: PlayerMeta;
}

export interface MyTeamDTO {
  id: number;
  name: string;
  /** 线上队徽；team.logo_key 为空时 null */
  logoUrl: string | null;
  players: MyTeamPlayerDTO[];
  members: { id: number; name: string; joinedAt: string }[];
  entries: {
    id: number;
    tournamentName: string;
    status: string;
    groupName: string | null;
    seed: number;
  }[];
}

// 教练端可提交的待开比赛
export interface CoachPendingMatchDTO {
  id: number;
  tournamentId: number;
  tournamentName: string;
  stageName: string | null;
  stageKind: StageKind;
  round: number;
  leg: number | null;
  side: "home" | "away";
  opponentName: string | null;
  submitted: boolean;
  /** 本场本队已授权他人代打：这期间本队教练提交会被拒 */
  proxyGranted: boolean;
  /** 赛季周 / 星期几（1–7）/ 开球档位；未排期时为 null，前端按「待定」显示 */
  kickoffWeek: number | null;
  kickoffDay: number | null;
  kickoffTime: string | null;
}

// ---------- 教练端：本队伤停/停赛概览（战术板用，只读派生） ----------
// 停赛按赛事算（红黄牌在赛事内独立累计）→ 板上要选赛事；伤停跨赛事 → 不随赛事切换。

// 概览里的赛事项：本队已报名、且赛事已发布（非草稿）
export interface CoachStatusTournamentDTO {
  tournamentId: number;
  name: string;
  default: boolean; // 本队最近一场待开比赛所在赛事；没有待开比赛时取最新赛事
}

// 本队球员在所选赛事里的停赛/黄牌状态（只含有红黄牌记录的人）
export interface CoachStatusPlayerDTO {
  playerId: number;
  playerName: string;
  remaining: number; // 剩余停赛场数，> 0 即停赛中
  yellows: number; // 当前累积黄牌数
}

export interface CoachStatusResp {
  tournaments: CoachStatusTournamentDTO[];
  tournamentId: number | null; // 生效赛事（传入的赛事不属于本队时静默回落默认）；无赛事时为 null
  yellowThreshold: number; // 0 = 不启用黄牌累积停赛
  players: CoachStatusPlayerDTO[];
  injuries: InjuryWatchDTO[]; // 伤停中（跨赛事口径，不随 tournamentId 变化）
}

/** 球员本赛季俱乐部口径数据；club 查不到该球员时为 null，前端显示「—」 */
export interface CoachPlayerSeasonStatDTO {
  appearances: number;
  goals: number;
  assists: number;
  yellow: number;
  red: number;
  ratingCount: number;
  avgRating: number | null;
  /** 门将口径：零封场数；club 缺字段时 BFF 填 0（非门将恒 0） */
  cleanSheets: number;
  /** 门将口径：扑救次数；club 缺字段时 BFF 填 0（非门将恒 0） */
  saves: number;
}

export interface CoachPlayerStatsPlayerDTO {
  playerId: number;
  name: string;
  number: string | null;
  /** club 顶层 player.position（如 GK）；club 不可达时为 null */
  position: string | null;
  stats: CoachPlayerSeasonStatDTO | null;
}

export interface CoachPlayerStatsResp {
  season: number | null;
  players: CoachPlayerStatsPlayerDTO[];
  /** 任一球员的 club 数据没取到；true 时前端按「部分数据暂不可用」降级 */
  degraded: boolean;
}

// ---------- 教练端：本队赛季（/me/season，MyTeam 工作台 B/C 共用） ----------

export interface CoachMeSeasonMatchDTO {
  id: number;
  tournamentId: number;
  tournamentName: string;
  stageId: number;
  stageName: string | null;
  stageKind: StageKind;
  round: number;
  leg: number | null;
  kickoffWeek: number | null;
  kickoffDay: number | null;
  kickoffTime: string | null;
  status: "pending" | "live" | "finished";
  side: "home" | "away";
  isBye: boolean;
  /** 对手未定时为 null（entry 还没落位） */
  opponent: {
    teamId: number;
    name: string;
    logoUrl: string | null;
  } | null;
  scoreFor: number | null;
  scoreAgainst: number | null;
  penFor: number | null;
  penAgainst: number | null;
  /** finished 时按本队视角；pending/live 为 null */
  result: "W" | "D" | "L" | null;
  walkoverSide: "home" | "away" | "both" | null;
  lineupSubmitted: boolean;
  proxyGranted: boolean;
  /** 仅 nextMatch 且默认阶段积分榜有对手行时返回；淘汰赛/榜上无行时为 null */
  opponentRecord?: { won: number; drawn: number; lost: number } | null;
}

export interface CoachMeSeasonResp {
  season: {
    tournamentId: number;
    tournamentName: string;
    tournamentStatus: string;
    entryId: number;
    stageId: number | null;
    stageName: string | null;
    stageKind: StageKind | null;
    stageLabel: string;
    team: { id: number; name: string; logoUrl: string | null };
    summary: {
      played: number;
      won: number;
      drawn: number;
      lost: number;
      goalsFor: number;
      goalsAgainst: number;
      goalDiff: number;
      points: number | null;
      rank: number | null;
      rankLabel: string | null;
      stageName: string | null;
      form: ("W" | "D" | "L")[];
      rankTrend: StandingTrendPointDTO[];
      /** 走势图纵轴排名域上限（联赛/组队数或 carry 链根阶段规模）；计算不到时省略 */
      rankDomainMax?: number;
      /** 该走势是否使用了跨阶段总名次映射 */
      rankTrendOverall?: boolean;
    };
    /** 默认赛事场次；赛季状态/摘要按此口径 */
    matches: CoachMeSeasonMatchDTO[];
    nextMatch: CoachMeSeasonMatchDTO | null;
    recentMatches: CoachMeSeasonMatchDTO[];
    nextMatches: CoachMeSeasonMatchDTO[];
    /** 本队所有已发布赛事（含默认赛事）的场次；C 赛程与 B 右栏近期比赛用 */
    allMatches: CoachMeSeasonMatchDTO[];
    allRecentMatches: CoachMeSeasonMatchDTO[];
    allNextMatches: CoachMeSeasonMatchDTO[];
  } | null;
}

export interface RoundMetaDTO {
  round: number;
  /** 排期显示轮次（stage_round_window；null = 该阶段明确不显示轮次数字，缺省 = 无映射回落 round） */
  displayRound?: number | null;
  count: number; // 本轮的场次数（含轮空）
  live: number;
  finished: number;
  pending: number; // 还要打的场次数（不含轮空——轮空 status 也是 pending 但不会再打）
}

export interface StageRoundsDTO {
  stageId: number;
  name: string | null;
  kind: StageKind;
  sortOrder: number;
  rounds: RoundMetaDTO[];
}

export interface MatchSummaryDTO {
  recent: MatchDTO[];
  upcoming: MatchDTO[];
}

export type MatchEventType =
  | "goal"
  | "pen_goal"
  | "pen_miss"
  | "own_goal"
  | "injury_minor"
  | "injury_major"
  | "yellow"
  | "red"
  | "red_2y"; // 两黄变一红：录第二张黄牌时后端自动转存，只由系统生成

// 公开端事件视图：不暴露内部 id，side 标主/客
export interface PublicMatchEventDTO {
  id: number;
  type: MatchEventType;
  minute: number | null;
  side: "home" | "away";
  playerName: string | null;
  assistPlayerName: string | null;
}

export interface UpcomingDTO {
  tournamentId: number;
  tournamentName: string;
  matchId: number;
  stageKind: StageKind;
  stageOrder: number;
  round: number;
  homeTeamName: string;
  awayTeamName: string;
}

export interface RecentDTO {
  tournamentId: number;
  tournamentName: string;
  matchId: number;
  stageKind: StageKind;
  round: number;
  homeTeamName: string;
  awayTeamName: string;
  scoreHome: number;
  scoreAway: number;
  finishedAt: string | null;
  events: PublicMatchEventDTO[];
}

export interface LiveDTO {
  tournamentId: number;
  tournamentName: string;
  matchId: number;
  stageKind: StageKind;
  round: number;
  homeTeamName: string;
  awayTeamName: string;
  scoreHome: number;
  scoreAway: number;
  events: PublicMatchEventDTO[];
}

export interface MatchEventDTO {
  id: number;
  matchId: number;
  type: MatchEventType;
  entryId: number;
  playerId: number | null;
  assistPlayerId: number | null;
  // 进球方式 / 助攻方式（迁移 0038，词表真源 shared/methods.ts）：
  // 仅 goal 类事件可带值；pen_goal / own_goal 两列拒绝，solo 与 free_kick（直接）无助攻，旧行为 NULL
  method: GoalMethod | null;
  assistMethod: AssistMethod | null;
  minute: number | null;
  createdAt: string;
}

// ---------- 积分榜（管理端与公开页共用） ----------
/** 近 5 场状态：W/D/L，按轮次正序（左边最早、最近一场在最右）；不足 5 场就是实际场次 */
export type FormLetter = "W" | "D" | "L";

/** 「下轮」对手：接口响应时现算，不进读模型快照 */
export interface NextOpponentDTO {
  teamId: number;
  teamName: string;
  teamLogoUrl: string | null;
}

/** 积分榜逐轮排名趋势点（来自 standing_rank_snapshot）；无窗口映射时 displayRound 为 null */
export interface StandingTrendPointDTO {
  round: number;
  displayRound: number | null;
  rank: number;
  played: number;
  pts: number;
  goalDiff: number;
}

export interface StandingRowDTO {
  entryId: number;
  teamId: number;
  teamName: string;
  teamLogoUrl: string | null;
  seed: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  penWon: number;
  penLost: number;
  pts: number;
  /** 本阶段命中的扣分合计（阶段级 + 全赛事），已从 pts 里扣掉 */
  pointsDeducted: number;
  /** 从上游阶段带入的分（已含在 pts 里）；不带入时为 0 */
  carriedPts: number;
  /** 公平竞赛积分 = 黄牌×黄牌系数 + 红牌×红牌系数（低者靠前） */
  fairPlay: number;
  /** 近 5 场状态（本赛事全部已完赛场次，含小组赛/淘汰赛，按轮次正序）；一场未完时为空 */
  form?: FormLetter[];
  /** 下一场对手（接口响应时现算，不进读模型快照）；无下一场或对手未定时为 null */
  nextOpponent?: NextOpponentDTO | null;
  /** 逐轮排名趋势（轮次升序）；无快照时为空数组 */
  rankTrend?: StandingTrendPointDTO[];
  rank: number;
}

export interface StandingGroupDTO {
  groupId: number | null;
  name: string;
  rows: StandingRowDTO[];
  /** 走势图纵轴排名域上限（组内队数）；计算不到时省略 */
  rankDomainMax?: number;
  /** 该走势是否使用了跨阶段总名次映射 */
  rankTrendOverall?: boolean;
}

export interface StageStandingDTO {
  stageId: number;
  kind: "group" | "round_robin";
  /** 管理员自定义的阶段显示名（编排页可改）；空 = 用 kind 默认名 */
  name: string | null;
  sortOrder: number;
  groups: StandingGroupDTO[];
  /** 本阶段的带入说明（供榜单脚注）；不带入时为 null */
  carry: StageCarryInfoDTO | null;
  /** 阶段是否已打完（接口响应时现算，不进读模型快照）：无 pending/live 非轮空比赛为 true */
  finished?: boolean;
}

export interface StageCarryInfoDTO {
  mode: CarryMode;
  multiplier: number;
  fromStageId: number;
  /** 源阶段显示名（含兜底），前端直接用 */
  fromStageName: string;
}

// ---------- 排名常量（P2 才做成赛事级配置） ----------

export const POINTS = { win: 3, draw: 1, loss: 0, penWin: 2, penLoss: 1 } as const;
