// DB 侧伤停日历：事件赛季解析、自动展开候选查询与计划；纯函数在 shared/injuryCalendar.ts。
// 口径见 docs/superpowers/specs/2026-12-05-auto-injury-lifecycle-design.md §5。
import type { D1Database } from "@cloudflare/workers-types";
import type {
  AdminInjuryMissDTO,
  InjuryCalendarDTO,
  InjuryCalendarReason,
} from "../../shared/types";
import {
  buildInjuryCalendar,
  selectInjuryMisses,
  type InjuryMissCandidateRow,
  type InjuryMissMatchStatus,
  type InjuryMissSelection,
  type InjuryMissStageKind,
} from "../../shared/injuryCalendar";

export * from "../../shared/injuryCalendar";

export interface EventSeasonResolution {
  matchId: number;
  kickoffWeek: number | null;
  kickoffDay: number | null;
  seasonId: number | null;
  seasonWeeks: number | null;
  /** null = 可自动展开；否则是 422 的 reason。 */
  reason: InjuryCalendarReason | null;
}

interface EventSeasonRow {
  match_id: number;
  kickoff_week: number | null;
  kickoff_day: number | null;
  season_id: number | null;
  season_weeks: number | null;
}

/**
 * 解析事件比赛所属赛季（spec §5.1）：只认 stage_round_window → round_window.season_id，
 * 不按 kind/stream 猜。查不到比赛返回 null；映射缺失 / 开球日缺失给出 reason。
 */
export async function resolveEventSeason(
  db: D1Database,
  matchId: number,
): Promise<EventSeasonResolution | null> {
  const row = await db
    .prepare(
      `SELECT m.id AS match_id,
              m.kickoff_week,
              m.kickoff_day,
              rw.season_id,
              s.weeks AS season_weeks
         FROM match m
         LEFT JOIN stage_round_window srw
                ON srw.stage_id = m.stage_id
               AND srw.stage_round = m.round
               AND srw.leg = COALESCE(m.leg, 0)
         LEFT JOIN round_window rw ON rw.id = srw.window_id
         LEFT JOIN season s ON s.id = rw.season_id
        WHERE m.id = ?`,
    )
    .bind(matchId)
    .first<EventSeasonRow>();
  if (!row) return null;

  const seasonId = row.season_id ?? null;
  const kickoffWeek = row.kickoff_week ?? null;
  const kickoffDay = row.kickoff_day ?? null;
  const reason: InjuryCalendarReason | null =
    seasonId == null
      ? "season_mapping_missing"
      : kickoffWeek == null || kickoffDay == null
        ? "kickoff_missing"
        : null;

  if (reason !== null) {
    return {
      matchId: row.match_id,
      kickoffWeek,
      kickoffDay,
      seasonId,
      seasonWeeks: row.season_weeks ?? null,
      reason,
    };
  }

  // 映射在但 season.weeks 缺失属于数据异常：仍返回 resolved，由 buildInjuryCalendar
  // 按 seasonWeeks=null 处理（seasonEndsAfterReturn=false），不冒充 mapping_missing。
  return {
    matchId: row.match_id,
    kickoffWeek,
    kickoffDay,
    seasonId,
    seasonWeeks: row.season_weeks ?? null,
    reason: null,
  };
}


/**
 * 球员当前开放履历球队（spec 2026-12-06 §5.1）：left_at IS NULL 的
 * joined_at DESC, id DESC 第一条；没有开放履历返回 null。
 *
 * 放在 injuryCalendar 而不是 injury：Task 5 的 injuryLifecycle 也要用，
 * 放 injury 会与 injury → injuryLifecycle 形成循环 import。
 */
export async function loadOpenTeamId(
  db: D1Database,
  playerId: number,
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT h.team_id
         FROM player_team_history h
        WHERE h.player_id = ?
          AND h.left_at IS NULL
        ORDER BY h.joined_at DESC, h.id DESC
        LIMIT 1`,
    )
    .bind(playerId)
    .first<{ team_id: number }>();
  return row?.team_id ?? null;
}

export const AUTO_MISS_CANDIDATES_SQL = `SELECT m.id AS match_id, t2.id AS tournament_id, t2.name AS tournament_name,
              m.round, s.kind AS stage_kind, m.status,
              eh.id AS home_team_id, eh.name AS home_team_name,
              ea.id AS away_team_id, ea.name AS away_team_name,
              m.kickoff_week, m.kickoff_day, m.kickoff_time,
              rw.season_id
       FROM match m
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t2 ON t2.id = s.tournament_id
       JOIN entry e1 ON e1.id = m.home_entry_id
       JOIN team eh ON eh.id = e1.team_id
       LEFT JOIN entry e2 ON e2.id = m.away_entry_id
       LEFT JOIN team ea ON ea.id = e2.team_id
       JOIN stage_round_window srw
         ON srw.stage_id = m.stage_id
        AND srw.stage_round = m.round
        AND srw.leg = COALESCE(m.leg, 0)
       JOIN round_window rw ON rw.id = srw.window_id
       WHERE (m.home_entry_id IN (SELECT id FROM entry WHERE team_id = ?)
           OR m.away_entry_id IN (SELECT id FROM entry WHERE team_id = ?))
         AND rw.season_id = ?
         AND m.id <> ?
         AND m.kickoff_week IS NOT NULL
         AND m.kickoff_day IS NOT NULL
         AND ((m.kickoff_week - 1) * 7 + (m.kickoff_day - 1)) > ?
         AND ((m.kickoff_week - 1) * 7 + (m.kickoff_day - 1)) < ?
       ORDER BY m.kickoff_week, m.kickoff_day, m.kickoff_time, m.id`;

export interface AutoMissCandidatesArgs {
  teamId: number;
  seasonId: number;
  eventMatchId: number;
  injuryDay: number;
  returnDay: number;
}

interface AutoMissCandidateRow {
  match_id: number;
  tournament_id: number;
  tournament_name: string;
  round: number;
  stage_kind: InjuryMissStageKind;
  status: InjuryMissMatchStatus;
  home_team_id: number;
  home_team_name: string | null;
  away_team_id: number | null;
  away_team_name: string | null;
  kickoff_week: number | null;
  kickoff_day: number | null;
  kickoff_time: string | null;
  season_id: number | null;
}

/** 读自动展开候选（DB 侧已按窗口过滤，纯函数 selectInjuryMisses 再兜一层不变量）。 */
export async function listAutoMissCandidates(
  db: D1Database,
  args: AutoMissCandidatesArgs,
): Promise<InjuryMissCandidateRow[]> {
  const r = await db
    .prepare(AUTO_MISS_CANDIDATES_SQL)
    .bind(
      args.teamId,
      args.teamId,
      args.seasonId,
      args.eventMatchId,
      args.injuryDay,
      args.returnDay,
    )
    .all<AutoMissCandidateRow>();
  return (r.results ?? []).map((x) => ({
    matchId: x.match_id,
    tournamentId: x.tournament_id,
    tournamentName: x.tournament_name,
    round: x.round,
    stageKind: x.stage_kind,
    status: x.status,
    homeTeamId: x.home_team_id,
    awayTeamId: x.away_team_id,
    homeTeamName: x.home_team_name,
    awayTeamName: x.away_team_name,
    kickoffWeek: x.kickoff_week,
    kickoffDay: x.kickoff_day,
    kickoffTime: x.kickoff_time,
    seasonId: x.season_id,
  }));
}

export interface AutoExpansionArgs {
  /** 事件比赛（受伤那一场）。 */
  eventMatchId: number;
  teamId: number;
  outDays: number;
}

export type AutoExpansionResult =
  | { ok: true; calendar: InjuryCalendarDTO; misses: InjuryMissSelection[] }
  | { ok: false; reason: InjuryCalendarReason };

/**
 * 自动展开的统一入口（roll 预览 / create / update / recalc 共用）：
 * 解析事件比赛赛季 → 生成日历 → 按窗口重算候选。失败只回 reason，不写库。
 */
export async function planAutoExpansion(
  db: D1Database,
  args: AutoExpansionArgs,
): Promise<AutoExpansionResult> {
  const resolution = await resolveEventSeason(db, args.eventMatchId);
  if (
    !resolution ||
    resolution.reason !== null ||
    resolution.seasonId == null ||
    resolution.kickoffWeek == null ||
    resolution.kickoffDay == null
  ) {
    return { ok: false, reason: resolution?.reason ?? "season_mapping_missing" };
  }
  const calendar = buildInjuryCalendar({
    seasonId: resolution.seasonId,
    seasonWeeks: resolution.seasonWeeks,
    kickoffWeek: resolution.kickoffWeek,
    kickoffDay: resolution.kickoffDay,
    outDays: args.outDays,
  });
  const candidates = await listAutoMissCandidates(db, {
    teamId: args.teamId,
    seasonId: resolution.seasonId,
    eventMatchId: args.eventMatchId,
    injuryDay: calendar.injuryDay,
    returnDay: calendar.returnDay,
  });
  const misses = selectInjuryMisses({
    candidates,
    eventMatchId: args.eventMatchId,
    seasonId: resolution.seasonId,
    injuryDay: calendar.injuryDay,
    returnDay: calendar.returnDay,
  });
  return { ok: true, calendar, misses };
}

/** 类型收窄辅助：把 selection 当 AdminInjuryMissDTO 用（字段全含且可空字段为具体值）。 */
export type InjuryMissSelectionDTO = InjuryMissSelection &
  Required<Pick<AdminInjuryMissDTO, "source" | "dayIndex">>;
