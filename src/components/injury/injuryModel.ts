// 伤停管理页的纯派生逻辑：筛选、KPI、复出文案、自动勾选近似、事件行。
// 日历/自动展开的权威纯函数在 shared/injuryCalendar.ts（spec §10.3：不复制纯函数），
// 页面只做展示层派生；服务端保存/重算的结果始终优先于这里的客户端近似。
import type {
  AdminInjuryMissDTO,
  InjuryEventCandidateDTO,
  InjuryMissCandidateDTO,
  InjuryStatusDTO,
} from "../../../shared/types";
import {
  dayOfWeekOfAbsoluteDay,
  formatReturnLabel,
  selectInjuryMisses,
  weekOfAbsoluteDay,
  type InjuryMissCandidateRow,
} from "../../../shared/injuryCalendar";
import { COPY } from "./injuryCopy";

export type InjuryTab = "active" | "all" | "healed";
export type InjuryModeFilter = "auto" | "manual" | "all";
export type RegistrationMode = "auto" | "manual";

export interface PageFilters {
  tab: InjuryTab;
  q: string;
  tournamentId: number | null;
  teamId: number | null;
  mode: InjuryModeFilter;
}

export interface DrawerEvent {
  eventId: number;
  matchId: number;
  teamId: number;
  teamName: string;
  playerId: number | null;
  playerName: string;
  severity: "minor" | "major";
  /** 抽屉头的事件行：赛事 · 阶段/轮次 vs 对手 */
  eventLine: string;
  minute: number | null;
}

export interface DrawerSession {
  event: DrawerEvent;
  injury: InjuryStatusDTO | null;
  readOnly: boolean;
}

export function isHealed(injury: InjuryStatusDTO): boolean {
  return injury.misses.length > 0 && injury.misses.every((m) => m.status === "finished");
}

export function isActive(injury: InjuryStatusDTO): boolean {
  return !isHealed(injury);
}

/** 旧记录没有 auto_expand 字段，按手动处理（与后端缺省语义一致）。 */
export function modeOf(injury: InjuryStatusDTO): RegistrationMode {
  return injury.autoExpand === true ? "auto" : "manual";
}

export function returnWeekOf(injury: InjuryStatusDTO): number | null {
  return injury.returnDay != null ? weekOfAbsoluteDay(injury.returnDay) : null;
}

/**
 * 「本周」没有独立的后端接口（spec §13 待确认）：用赛历里最早未开打的周作为当前周，
 * 没有未开打比赛时退到「最后一场已完赛 + 1」。只用于 KPI 3 的展示口径。
 */
export function currentWeekOf(injuries: readonly InjuryStatusDTO[]): number | null {
  let minPending: number | null = null;
  let maxFinished: number | null = null;
  for (const injury of injuries) {
    for (const miss of injury.misses) {
      if (miss.kickoffWeek == null) continue;
      if (miss.status === "finished") {
        if (maxFinished == null || miss.kickoffWeek > maxFinished) maxFinished = miss.kickoffWeek;
      } else if (minPending == null || miss.kickoffWeek < minPending) {
        minPending = miss.kickoffWeek;
      }
    }
  }
  if (minPending != null) return minPending;
  if (maxFinished != null) return maxFinished + 1;
  return null;
}

export function filterInjuries(
  list: readonly InjuryStatusDTO[],
  filters: PageFilters,
): InjuryStatusDTO[] {
  const q = filters.q.trim().toLowerCase();
  return list.filter((injury) => {
    if (filters.tab === "active" && !isActive(injury)) return false;
    if (filters.tab === "healed" && !isHealed(injury)) return false;
    if (filters.teamId != null && injury.teamId !== filters.teamId) return false;
    if (filters.mode !== "all" && modeOf(injury) !== filters.mode) return false;
    if (
      filters.tournamentId != null &&
      !injury.misses.some((m) => m.tournamentId === filters.tournamentId)
    ) {
      return false;
    }
    if (q) {
      const hay = `${injury.playerName} ${injury.teamName} ${injury.injuryName ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function tournamentOptions(
  list: readonly InjuryStatusDTO[],
): { id: number; name: string }[] {
  const seen = new Map<number, string>();
  for (const injury of list) {
    for (const miss of injury.misses) {
      if (!seen.has(miss.tournamentId)) seen.set(miss.tournamentId, miss.tournamentName);
    }
  }
  return [...seen.entries()].map(([id, name]) => ({ id, name }));
}

export function teamOptions(list: readonly InjuryStatusDTO[]): { id: number; name: string }[] {
  const seen = new Map<number, string>();
  for (const injury of list) if (!seen.has(injury.teamId)) seen.set(injury.teamId, injury.teamName);
  return [...seen.entries()].map(([id, name]) => ({ id, name }));
}

/** 头像缩写：拉丁名取首字母（莫伊塞·基恩这类中文名取前两个字）。 */
export function initials(name: string): string {
  const clean = name.replace(/·/g, " ").trim();
  if (!clean) return "—";
  if (/^[A-Za-z .'-]+$/.test(clean)) {
    const parts = clean.split(/\s+/).filter(Boolean);
    const letters = parts.slice(0, 2).map((p) => p[0]?.toUpperCase() ?? "");
    return letters.join("") || "—";
  }
  return clean.replace(/\s+/g, "").slice(0, 2);
}

export function roundLabel(stageKind: "elim" | "round_robin" | "group", round: number): string {
  return stageKind === "group" ? `小组赛第 ${round} 轮` : `第 ${round} 轮`;
}

export function eventLine(event: InjuryEventCandidateDTO): string {
  const opponent = event.opponentName ? `vs ${event.opponentName}` : COPY.vsTbd;
  const minute = event.minute != null ? ` · 第 ${event.minute} 分钟` : "";
  return `${event.tournamentName} · ${roundLabel(event.stageKind, event.round)} ${opponent}${minute}`;
}

export function formatReturn(returnDay: number | null): string {
  if (returnDay == null) return "—";
  return formatReturnLabel(weekOfAbsoluteDay(returnDay), dayOfWeekOfAbsoluteDay(returnDay));
}

export function finishedCount(injury: InjuryStatusDTO): number {
  return injury.misses.filter((m) => m.status === "finished").length;
}

export function progressPercent(injury: InjuryStatusDTO): number {
  if (injury.misses.length === 0) return 0;
  return Math.round((finishedCount(injury) / injury.misses.length) * 100);
}

/** 候选 DTO → 自动展开纯函数要求的行；seasonId 由调用方补（接口当前不返回赛季）。 */
export function toAutoRows(
  candidates: readonly InjuryMissCandidateDTO[],
  seasonId: number,
): InjuryMissCandidateRow[] {
  const rows: InjuryMissCandidateRow[] = [];
  for (const c of candidates) {
    if (c.kickoffWeek == null || c.kickoffDay == null) continue;
    rows.push({
      ...c,
      seasonId,
      kickoffWeek: c.kickoffWeek,
      kickoffDay: c.kickoffDay,
      kickoffTime: c.kickoffTime ?? null,
    });
  }
  return rows;
}

/** 自动勾选（客户端近似）：窗口 D<day<R、排除受伤场；赛季维度由 interface 的 seasonId 统一填充。 */
export function computeAutoSelection(args: {
  candidates: readonly InjuryMissCandidateDTO[];
  seasonId: number;
  eventMatchId: number;
  injuryDay: number | null;
  outDays: number | null;
}): number[] {
  const { candidates, seasonId, eventMatchId, injuryDay, outDays } = args;
  if (injuryDay == null || outDays == null || outDays < 1) return [];
  return selectInjuryMisses({
    candidates: toAutoRows(candidates, seasonId),
    eventMatchId,
    seasonId,
    injuryDay,
    returnDay: injuryDay + outDays,
  }).map((m) => m.matchId);
}

export function missMatchIds(misses: readonly AdminInjuryMissDTO[]): Set<number> {
  return new Set(misses.map((m) => m.matchId));
}

export function opponentOf(miss: InjuryMissCandidateDTO, teamId: number): string | null {
  return miss.homeTeamId === teamId ? miss.awayTeamName : miss.homeTeamName;
}

export function matchRowTitle(miss: InjuryMissCandidateDTO, teamId: number): string {
  return `${roundLabel(miss.stageKind, miss.round)} · vs ${opponentOf(miss, teamId) ?? "—"}`;
}

/** 缺阵行在抽屉/重算弹窗里的标题：赛事 · 阶段/轮次 vs 对手。 */
export function missTitle(
  miss: Pick<AdminInjuryMissDTO, "tournamentName" | "round" | "stageKind">,
  opponent?: string | null,
): string {
  return `${miss.tournamentName} · ${roundLabel(miss.stageKind, miss.round)}${opponent ? ` vs ${opponent}` : ""}`;
}

export function drawerEventFromEvent(event: InjuryEventCandidateDTO): DrawerEvent {
  return {
    eventId: event.eventId,
    matchId: event.matchId,
    teamId: event.teamId,
    teamName: event.teamName,
    playerId: event.playerId,
    playerName: event.playerName ?? "—",
    severity: event.severity,
    eventLine: `${event.tournamentName} · ${roundLabel(event.stageKind, event.round)} ${
      event.opponentName ? `vs ${event.opponentName}` : COPY.vsTbd
    }`,
    minute: event.minute,
  };
}

export function drawerEventFromInjury(injury: InjuryStatusDTO): DrawerEvent {
  return {
    eventId: injury.eventId,
    matchId: injury.fromMatchId,
    teamId: injury.teamId,
    teamName: injury.teamName,
    playerId: injury.playerId,
    playerName: injury.playerName,
    severity: injury.severity,
    eventLine: `${injury.fromLabel}${injury.fromOpponentName ? ` vs ${injury.fromOpponentName}` : ""}`,
    minute: injury.fromMinute ?? null,
  };
}
