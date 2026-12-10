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
  /** 受伤时快照；抽屉头始终展示这一队名。 */
  teamId: number;
  teamName: string;
  /** 展示队（season_end ?? current ?? 受伤队）；只有已有登记才有，仅转会（展示队 id ≠ 受伤队 id）时提示现队。 */
  displayTeamId?: number;
  displayTeamName?: string;
  displayTeamLogoUrl?: string | null;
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
  // lifecycle spec §11.2：优先信服务端 state；旧接口无 state 才用缺阵行回退。
  // 回退时 0 场不能算已伤愈（旧实现把 0 场手动登记误判为 healed）。
  if (injury.state != null) return injury.state === "healed";
  return injury.misses.length > 0 && injury.misses.every((m) => m.status === "finished");
}

export function isAwaiting(injury: InjuryStatusDTO): boolean {
  return injury.state === "awaiting_schedule";
}

export function isActive(injury: InjuryStatusDTO): boolean {
  return !isHealed(injury);
}

/** 状态补充文案：awaiting 的原因 / active 的遗留原因；已伤愈与正常 active 返回 null。 */
export function stateHint(injury: InjuryStatusDTO): string | null {
  switch (injury.stateReason) {
    case "awaiting_manual":
      return COPY.stateAwaitingManual;
    case "awaiting_paused":
      return COPY.stateAwaitingPaused;
    case "awaiting_live":
      return COPY.stateAwaitingLive;
    case "awaiting_auto":
      return COPY.stateAwaiting;
    case "manual_no_return":
      return COPY.stateManualNoReturn;
    case "missing_duration":
      return COPY.stateMissingDuration;
    case "legacy_no_return":
      return COPY.stateLegacy;
    default:
      return null;
  }
}

/** awaiting 徽标的 title：暂停 / 手动 / 有进行中补行，按 stateReason 给解释。 */
export function stateHintTitle(injury: InjuryStatusDTO): string | undefined {
  switch (injury.stateReason) {
    case "awaiting_paused":
      return COPY.heal.paused;
    case "awaiting_manual":
      return COPY.heal.manualHint;
    case "awaiting_live":
      return COPY.backlog.live(injury.windowBacklog?.liveMatchIds.length ?? 0);
    default:
      return undefined;
  }
}

/** 窗口外手工勾选的缺阵行数：进度分母包含它们，用 tooltip 说明。 */
export function outsideWindowManualCount(injury: InjuryStatusDTO): number {
  if (injury.injuryDay == null || injury.returnDay == null) return 0;
  return injury.misses.filter(
    (m) =>
      m.source === "manual" &&
      m.dayIndex != null &&
      !(m.dayIndex > injury.injuryDay! && m.dayIndex < injury.returnDay!),
  ).length;
}

/** 页面时钟：取所有记录 currentDay 的最小值；旧 DTO 没有该字段时返回 null。 */
export function pageDayOf(injuries: readonly InjuryStatusDTO[]): number | null {
  let min: number | null = null;
  for (const injury of injuries) {
    if (injury.currentDay == null) continue;
    if (min == null || injury.currentDay < min) min = injury.currentDay;
  }
  return min;
}

/** 旧记录没有 auto_expand 字段，按手动处理（与后端缺省语义一致）。 */
export function modeOf(injury: InjuryStatusDTO): RegistrationMode {
  return injury.autoExpand === true ? "auto" : "manual";
}

export function returnWeekOf(injury: InjuryStatusDTO): number | null {
  return injury.returnDay != null ? weekOfAbsoluteDay(injury.returnDay) : null;
}

/**
 * 页面当前周：lifecycle spec §11.2 统一用 min(currentDay) 折算；
 * 旧 DTO 没有 currentDay 时回退旧的近似（最早未开打周，否则最后完赛周 + 1）。
 */
export function currentWeekOf(injuries: readonly InjuryStatusDTO[]): number | null {
  const day = pageDayOf(injuries);
  if (day != null) return weekOfAbsoluteDay(day);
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
    if (filters.teamId != null && injury.displayTeamId !== filters.teamId) return false;
    if (filters.mode !== "all" && modeOf(injury) !== filters.mode) return false;
    if (
      filters.tournamentId != null &&
      !injury.misses.some((m) => m.tournamentId === filters.tournamentId)
    ) {
      return false;
    }
    if (q) {
      // 展示队（现队/赛季末冻结队）与受伤时队名都可搜，避免转会后旧名搜不到人
      const hay =
        `${injury.playerName} ${injury.displayTeamName} ${injury.teamName} ${injury.injuryName ?? ""}`.toLowerCase();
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
  // 展示队分组/筛选：赛季末冻结队 ?? 当前队 ?? 受伤队
  const seen = new Map<number, string>();
  for (const injury of list) {
    if (!seen.has(injury.displayTeamId)) seen.set(injury.displayTeamId, injury.displayTeamName);
  }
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

export function roundLabel(stageKind: "elim" | "round_robin" | "group" | "qualifier", round: number): string {
  if (stageKind === "group") return `小组赛第 ${round} 轮`;
  if (stageKind === "qualifier") return `资格赛第 ${round} 轮`;
  return `第 ${round} 轮`;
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

/** 自动勾选（客户端近似）：窗口 D<day<R（即 [D+1, D+N]）、排除受伤场；赛季维度由 interface 的 seasonId 统一填充。 */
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
    // 不变量 1（spec §3.2）：R = D + N + 1。
    returnDay: injuryDay + outDays + 1,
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
    // 头部用受伤时快照；展示队只用于“现队”提示，不参与主客判定。
    displayTeamId: injury.displayTeamId,
    displayTeamName: injury.displayTeamName,
    displayTeamLogoUrl: injury.displayTeamLogoUrl,
    playerId: injury.playerId,
    playerName: injury.playerName,
    severity: injury.severity,
    eventLine: `${injury.fromLabel}${injury.fromOpponentName ? ` vs ${injury.fromOpponentName}` : ""}`,
    minute: injury.fromMinute ?? null,
  };
}
