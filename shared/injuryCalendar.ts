// 伤停日历纯函数（前后端共用）：虚拟赛历、复出文案、自动缺阵筛选。
// 口径见 docs/superpowers/specs/2026-12-05-auto-injury-lifecycle-design.md §5。
//
// 时间轴 0-based：absoluteDay(week, day) = (week - 1) * 7 + (day - 1)，day 1 = 周一。
// 伤停窗口 [D + 1, D + N]，复出日 R = D + N + 1（当天可出场）；事件当天 D 不计入缺阵。
import type { InjuryCalendarDTO } from "./types";

/** 虚拟赛历：周/日 → 绝对日（0-based）。公式来自 migrations/0031 与 spec §3.1。 */
export function absoluteDay(week: number, day: number): number {
  return (week - 1) * 7 + (day - 1);
}

/** 绝对日 → 周（1-based）。 */
export function weekOfAbsoluteDay(day: number): number {
  return Math.floor(day / 7) + 1;
}

/** 绝对日 → 周内第几天（1 = 周一 … 7 = 周日）。 */
export function dayOfWeekOfAbsoluteDay(day: number): number {
  return (day % 7) + 1;
}

export const WEEKDAY_LABELS = [
  "周一",
  "周二",
  "周三",
  "周四",
  "周五",
  "周六",
  "周日",
] as const;

/**
 * 复出文案，严格用 UI spec Copy Deck：`预计第 N 周 周X复出`。
 * 空值（未登记天数 / 旧记录）返回 `—`，由调用方决定是否包一层灰字。
 */
export function formatReturnLabel(
  returnWeek: number | null | undefined,
  returnDayOfWeek: number | null | undefined,
): string {
  if (
    !Number.isInteger(returnWeek) ||
    !Number.isInteger(returnDayOfWeek) ||
    (returnWeek as number) < 1 ||
    (returnDayOfWeek as number) < 1 ||
    (returnDayOfWeek as number) > 7
  ) {
    return "—";
  }
  return `预计第 ${returnWeek} 周 ${WEEKDAY_LABELS[(returnDayOfWeek as number) - 1]}复出`;
}

export interface BuildInjuryCalendarInput {
  seasonId: number;
  seasonWeeks: number | null;
  kickoffWeek: number;
  kickoffDay: number;
  outDays: number;
}

/**
 * 由事件比赛开球日 + out_days 生成日历。不做 DB 读取，便于测试与复算。
 * 输入非法（周 < 1、日不在 1..7、outDays < 1 或非整数）直接抛 RangeError。
 */
export function buildInjuryCalendar(
  input: BuildInjuryCalendarInput,
): InjuryCalendarDTO {
  const { seasonId, seasonWeeks, kickoffWeek, kickoffDay, outDays } = input;
  if (!Number.isInteger(kickoffWeek) || kickoffWeek < 1) {
    throw new RangeError(`buildInjuryCalendar: kickoffWeek=${kickoffWeek} 非法`);
  }
  if (!Number.isInteger(kickoffDay) || kickoffDay < 1 || kickoffDay > 7) {
    throw new RangeError(`buildInjuryCalendar: kickoffDay=${kickoffDay} 非法`);
  }
  if (!Number.isInteger(outDays) || outDays < 1) {
    throw new RangeError(`buildInjuryCalendar: outDays=${outDays} 非法`);
  }
  const injuryDay = absoluteDay(kickoffWeek, kickoffDay);
  // 不变量 1（spec §3.2）：R = D + N + 1，N 天覆盖 [D + 1, D + N]。
  const returnDay = injuryDay + outDays + 1;
  // 赛季天数 = weeks * 7，绝对日 0..weeks*7-1；R 落在赛季末之后即「赛季结束后」。
  const seasonEndsAfterReturn =
    seasonWeeks != null && seasonWeeks > 0 && returnDay >= seasonWeeks * 7;
  return {
    seasonId,
    injuryDay,
    injuryWeek: weekOfAbsoluteDay(injuryDay),
    injuryDayOfWeek: dayOfWeekOfAbsoluteDay(injuryDay),
    returnDay,
    returnWeek: weekOfAbsoluteDay(returnDay),
    returnDayOfWeek: dayOfWeekOfAbsoluteDay(returnDay),
    seasonEndsAfterReturn,
  };
}
export type InjuryMissStageKind = "elim" | "round_robin" | "group" | "qualifier";
export type InjuryMissMatchStatus = "pending" | "live" | "finished";

/** 自动展开的候选行：由 SQL（spec §5.2 伪 SQL）查出后交给纯函数筛选。 */
export interface InjuryMissCandidateRow {
  matchId: number;
  tournamentId: number;
  tournamentName: string;
  round: number;
  stageKind: InjuryMissStageKind;
  status: InjuryMissMatchStatus;
  homeTeamId: number;
  awayTeamId: number | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  kickoffWeek: number | null;
  kickoffDay: number | null;
  kickoffTime: string | null;
  seasonId: number | null;
}

/** 自动入选的缺阵行：字段即管理端 DTO，source 恒为 auto。 */
export interface InjuryMissSelection {
  matchId: number;
  tournamentId: number;
  tournamentName: string;
  round: number;
  stageKind: InjuryMissStageKind;
  status: InjuryMissMatchStatus;
  homeTeamId: number;
  awayTeamId: number | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  kickoffWeek: number;
  kickoffDay: number;
  kickoffTime: string | null;
  dayIndex: number;
  source: "auto";
}

export interface SelectInjuryMissesArgs {
  candidates: readonly InjuryMissCandidateRow[];
  eventMatchId: number;
  seasonId: number;
  /** 事件比赛开球绝对日 D。 */
  injuryDay: number;
  /** 复出日 R = D + out_days + 1（= 窗口末端 D + N 的次日）。 */
  returnDay: number;
}

/**
 * 自动展开筛选（spec §5.2）：
 * 同赛季、有开球周/日、D < day < R（即 [D + 1, D + N]）、排除事件比赛本身；不限状态/赛事/主客。
 * 排序：开球周 → 开球日 → 开球时间 → matchId（无开球的已先被排除）。
 */
export function selectInjuryMisses(
  args: SelectInjuryMissesArgs,
): InjuryMissSelection[] {
  const { candidates, eventMatchId, seasonId, injuryDay, returnDay } = args;
  const picked: InjuryMissSelection[] = [];

  for (const c of candidates) {
    if (c.matchId === eventMatchId) continue;
    if (c.seasonId == null || c.seasonId !== seasonId) continue;
    if (c.kickoffWeek == null || c.kickoffDay == null) continue;

    const dayIndex = absoluteDay(c.kickoffWeek, c.kickoffDay);
    if (!(dayIndex > injuryDay && dayIndex < returnDay)) continue;

    picked.push({
      matchId: c.matchId,
      tournamentId: c.tournamentId,
      tournamentName: c.tournamentName,
      round: c.round,
      stageKind: c.stageKind,
      status: c.status,
      homeTeamId: c.homeTeamId,
      awayTeamId: c.awayTeamId,
      homeTeamName: c.homeTeamName,
      awayTeamName: c.awayTeamName,
      kickoffWeek: c.kickoffWeek,
      kickoffDay: c.kickoffDay,
      kickoffTime: c.kickoffTime,
      dayIndex,
      source: "auto",
    });
  }

  picked.sort(
    (a, b) =>
      a.kickoffWeek - b.kickoffWeek ||
      a.kickoffDay - b.kickoffDay ||
      (a.kickoffTime ?? "").localeCompare(b.kickoffTime ?? "") ||
      a.matchId - b.matchId,
  );
  return picked;
}
