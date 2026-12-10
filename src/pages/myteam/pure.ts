// 我的球队工作台纯函数层：分组、缺阵映射、赛程筛选/排序、交手记录等。
// 全部无 React / DOM 依赖，便于 node 环境单测；数据形状严格对齐 shared/types.ts。
import { POSITION_GROUP_LABEL, POSITION_GROUP_ORDER } from "../../../shared/roster";
import type {
  CoachMeSeasonMatchDTO,
  CoachMeSeasonResp,
  CoachPlayerSeasonStatDTO,
  CoachPositionGroup,
  CoachStatusPlayerDTO,
  H2HDTO,
  InjuryWatchDTO,
  MyTeamPlayerDTO,
} from "../../../shared/types";

export type Season = NonNullable<CoachMeSeasonResp["season"]>;
export type SeasonMatch = CoachMeSeasonMatchDTO;

const STAGE_KIND_LABEL: Record<"elim" | "round_robin" | "group" | "qualifier", string> = {
  group: "小组赛",
  round_robin: "联赛阶段",
  elim: "淘汰赛",
  qualifier: "资格赛",
};

/**
 * 阶段文案：自定义阶段名（如「A 组」）不能把赛制类型吞掉。
 * 无自定义名时直接用 stageLabel（服务端已按 kind 兜底）；有自定义名时补「（小组赛）」。
 */
export function stageText(
  stageName: string | null | undefined,
  stageLabel: string,
  stageKind: "elim" | "round_robin" | "group" | "qualifier" | null | undefined,
): string {
  if (!stageName) return stageLabel;
  const type = stageKind ? STAGE_KIND_LABEL[stageKind] : null;
  if (!type || stageName.includes(type)) return stageName;
  // 「联赛」+「联赛阶段」这类简称/全称关系不重复拼接，直接给规范名。
  if (type.includes(stageName)) return type;
  return `${stageName}（${type}）`;
}

/**
 * 比赛阶段行：赛事名由调用方另行保留。
 * 淘汰赛的 round 表示轮次树层级（半决赛、1/4 决赛已写在 stageName 里），
 * 不能再拼「第 N 轮」；小组/循环赛才拼轮次。两回合淘汰赛补首/次回合。
 */
export function stageRoundLabel(
  stageName: string | null | undefined,
  stageLabel: string,
  stageKind: "elim" | "round_robin" | "group" | "qualifier" | null | undefined,
  round: number,
  leg: number | null,
): string {
  if (stageKind === "elim") {
    const stage = stageName || stageLabel;
    if (leg == null) return stage;
    const legText = leg === 1 ? "首回合" : leg === 2 ? "次回合" : `第 ${leg} 回合`;
    return `${stage} · ${legText}`;
  }
  return `${stageText(stageName, stageLabel, stageKind)} · 第 ${round} 轮`;
}

/** 阶段类型规范名；跨赛事卡片没有默认赛事的 stageLabel 时用它兜底。 */
export function stageLabelOf(
  stageKind: "elim" | "round_robin" | "group" | "qualifier" | null | undefined,
): string {
  return stageKind ? STAGE_KIND_LABEL[stageKind] : "";
}

/** B/C 赛程筛选口径：未踢 = pending 且非轮空。 */
export type ScheduleFilter = "all" | "home" | "away" | "upcoming";

/** 缺阵表一行（伤停/停赛同人合并）。 */
export interface AbsenceRow {
  playerId: number;
  playerName: string;
  injury: boolean;
  suspension: boolean;
  /** 停赛+伤停 / 停赛 / 伤停 */
  typeLabel: string;
  /** injuryName ?? 伤停；停赛为累计黄牌或停赛；合并时用「；」连接 */
  reason: string;
  /** 本场缺阵 / 预计 N 场 / 恢复中（NN%）/ 本场停赛 / 还剩 N 场 */
  absence: string;
  suspensionRemaining: number | null;
  injuryRecoverPercent: number | null;
}

/** 状态图标优先级：停赛 > 伤停 > 健康；无数据由组件层显示「—」。 */
export type PlayerAvailability = "suspended" | "injured" | "fit";

/** 赛程卡上的对手/本队展示行（H2H 视角）。 */
export interface H2HRow {
  matchId: number;
  result: "W" | "D" | "L";
  /** 本队在该场的主/客身份 */
  side: "home" | "away";
  /** 本队视角比分，如 `2 – 1` */
  scoreLabel: string;
  /** 本队视角点球，如 `(点球 4–3)`；无点球为 null */
  penLabel: string | null;
  /** 弃权 / 双弃权；无弃权为 null */
  walkoverLabel: string | null;
  metaLabel: string;
  /** 本队在前，与 scoreLabel 的本队视角一致 */
  meName: string;
  meLogoUrl: string | null;
  oppName: string;
  oppLogoUrl: string | null;
  dateLabel: string | null;
}

/**
 * 门将判定：赛季数据里的 position 非空时以它为准（`=== "GK"`），
 * 否则回退到名单的 positionGroup，再否则按场上球员处理。
 */
export function isGoalkeeper(
  position: string | null | undefined,
  positionGroup: CoachPositionGroup | null | undefined,
): boolean {
  if (position != null && position !== "") return position === "GK";
  return positionGroup === "GK";
}

/** 评分六档：9+ t1 / 8+ t2 / 7+ t3 / 6+ t4 / 5+ t5 / <5 t6。 */
export function ratingTier(rating: number): 1 | 2 | 3 | 4 | 5 | 6 {
  if (rating >= 9) return 1;
  if (rating >= 8) return 2;
  if (rating >= 7) return 3;
  if (rating >= 6) return 4;
  if (rating >= 5) return 5;
  return 6;
}

function injuryAbsence(injury: InjuryWatchDTO, nextMatchId: number | null): string {
  if (nextMatchId != null && injury.misses.some((m) => m.matchId === nextMatchId)) return "本场缺阵";
  const pending = injury.misses.filter((m) => m.status === "pending").length;
  if (pending > 0) return `预计 ${pending} 场`;
  return `恢复中（${injury.recoverPercent}%）`;
}

function suspensionAbsence(player: CoachStatusPlayerDTO): string {
  return player.remaining === 1 ? "本场停赛" : `还剩 ${player.remaining} 场`;
}

/**
 * 缺阵表：伤停按 playerId 去重、停赛按 remaining>0 的 playerId 去重，
 * 同一球员两个身份合为一行；排序停赛 > 伤停 > 姓名。
 */
export function absenceRows(
  injuries: InjuryWatchDTO[] | null | undefined,
  statusPlayers: CoachStatusPlayerDTO[] | null | undefined,
  nextMatchId: number | null,
): AbsenceRow[] {
  const injuryMap = new Map<number, InjuryWatchDTO>();
  for (const inj of injuries ?? []) {
    if (!injuryMap.has(inj.playerId)) injuryMap.set(inj.playerId, inj);
  }
  const suspensionMap = new Map<number, CoachStatusPlayerDTO>();
  for (const p of statusPlayers ?? []) {
    if (p.remaining > 0) suspensionMap.set(p.playerId, p);
  }

  const ids = new Set<number>([...injuryMap.keys(), ...suspensionMap.keys()]);
  const rows: AbsenceRow[] = [];
  for (const id of ids) {
    const inj = injuryMap.get(id);
    const sus = suspensionMap.get(id);
    const reasons: string[] = [];
    let absence = "";
    if (sus) {
      reasons.push(sus.yellows > 0 ? "累计黄牌" : "停赛");
      absence = suspensionAbsence(sus);
    }
    if (inj) {
      reasons.push(inj.injuryName ?? "伤停");
      const injAbsence = injuryAbsence(inj, nextMatchId);
      // 合并时取更长者；同长保留停赛口径（先到先得）
      if (injAbsence.length > absence.length) absence = injAbsence;
    }
    const playerName = sus?.playerName ?? inj?.playerName ?? "";
    rows.push({
      playerId: id,
      playerName,
      injury: Boolean(inj),
      suspension: Boolean(sus),
      typeLabel: inj && sus ? "停赛+伤停" : sus ? "停赛" : "伤停",
      reason: reasons.join("；"),
      absence,
      suspensionRemaining: sus ? sus.remaining : null,
      injuryRecoverPercent: inj ? inj.recoverPercent : null,
    });
  }

  rows.sort((a, b) => {
    const rank = (r: AbsenceRow) => (r.suspension ? 0 : 1);
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.playerName.localeCompare(b.playerName, "zh-Hans-CN");
  });
  return rows;
}

/** chips 用计数：伤停/停赛各自按 playerId 去重；交集在表格里仍只占一行。 */
export function absenceCounts(
  injuries: InjuryWatchDTO[] | null | undefined,
  statusPlayers: CoachStatusPlayerDTO[] | null | undefined,
): { injury: number; suspension: number } {
  const injury = new Set<number>();
  for (const inj of injuries ?? []) injury.add(inj.playerId);
  const suspension = new Set<number>();
  for (const p of statusPlayers ?? []) if (p.remaining > 0) suspension.add(p.playerId);
  return { injury: injury.size, suspension: suspension.size };
}

/** 本赛季与同一对手的已完赛交手次数 + 本场；用于「第 N 次交手」N≥2。 */
export function matchupCountOf(
  matches: SeasonMatch[] | null | undefined,
  opponentTeamId: number,
  currentMatchId: number,
): number {
  let finished = 0;
  for (const m of matches ?? []) {
    if (m.id === currentMatchId) continue;
    if (m.status !== "finished") continue;
    if (m.opponent?.teamId === opponentTeamId) finished += 1;
  }
  return finished + 1;
}

/** C 页筛选；不改变入参数组。 */
export function scheduleFilter(
  matches: SeasonMatch[] | null | undefined,
  filter: ScheduleFilter,
): SeasonMatch[] {
  const list = matches ?? [];
  switch (filter) {
    case "home":
      return list.filter((m) => m.side === "home");
    case "away":
      return list.filter((m) => m.side === "away");
    case "upcoming":
      return list.filter((m) => m.status === "pending" && !m.isBye);
    default:
      return [...list];
  }
}

/** C 页排序：kickoffWeek 升序（null 最后），同周 round、leg、id。 */
export function sortMatches(matches: SeasonMatch[] | null | undefined): SeasonMatch[] {
  return [...(matches ?? [])].sort((a, b) => {
    const wa = a.kickoffWeek ?? Number.POSITIVE_INFINITY;
    const wb = b.kickoffWeek ?? Number.POSITIVE_INFINITY;
    if (wa !== wb) return wa - wb;
    if (a.round !== b.round) return a.round - b.round;
    const la = a.leg ?? 0;
    const lb = b.leg ?? 0;
    if (la !== lb) return la - lb;
    return a.id - b.id;
  });
}

export interface RosterGroup {
  group: CoachPositionGroup | null;
  label: string;
  players: MyTeamPlayerDTO[];
}

function numberValue(player: MyTeamPlayerDTO): number {
  const n = player.number == null ? Number.NaN : Number(player.number);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

/** 名单分组：门将→后卫→中场→前锋→未分组；组内号码升序、无号最后，再按姓名。 */
export function rosterRows(players: MyTeamPlayerDTO[] | null | undefined): RosterGroup[] {
  const buckets = new Map<CoachPositionGroup | null, MyTeamPlayerDTO[]>();
  for (const p of players ?? []) {
    const key = p.positionGroup ?? null;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(p);
    else buckets.set(key, [p]);
  }
  const order: (CoachPositionGroup | null)[] = [...POSITION_GROUP_ORDER, null];
  const rows: RosterGroup[] = [];
  for (const group of order) {
    const list = buckets.get(group);
    if (!list || list.length === 0) continue;
    list.sort((a, b) => {
      const na = numberValue(a);
      const nb = numberValue(b);
      if (na !== nb) return na - nb;
      return a.name.localeCompare(b.name, "zh-Hans-CN");
    });
    rows.push({
      group,
      label: group == null ? "未分组" : POSITION_GROUP_LABEL[group],
      players: list,
    });
  }
  return rows;
}

/** 名单第 4/5 列：门将 cleanSheets/saves，场上 goals/assists；无数据「—」。 */
export function rosterStatCols(
  isGk: boolean,
  stats: CoachPlayerSeasonStatDTO | null | undefined,
): [string, string] {
  if (!stats) return ["—", "—"];
  return isGk
    ? [String(stats.cleanSheets), String(stats.saves)]
    : [String(stats.goals), String(stats.assists)];
}

/** 比分（本队视角），如 `2 – 1`；未产生比分「—」。 */
export function matchScoreText(m: SeasonMatch): string {
  if (m.scoreFor == null || m.scoreAgainst == null) return "—";
  return `${m.scoreFor} – ${m.scoreAgainst}`;
}

/** 右栏紧凑比分，如 `2–1`；不改变 C 赛程卡的宽松格式。 */
export function compactScoreText(m: SeasonMatch): string {
  return matchScoreText(m).replace(/\s*–\s*/g, "–");
}

/** 点球（本队视角），如 `(点球 4–3)`；无点球 null。 */
export function matchPenText(m: SeasonMatch): string | null {
  if (m.penFor == null || m.penAgainst == null) return null;
  return `(点球 ${m.penFor}–${m.penAgainst})`;
}

/** 弃权文案：单方弃权「弃权」、双方「双弃权」。 */
export function matchWalkoverText(m: SeasonMatch): string | null {
  if (!m.walkoverSide) return null;
  return m.walkoverSide === "both" ? "双弃权" : "弃权";
}

/**
 * H2H 最近交手：取前 3 场，按本队视角给出 W/D/L、比分与点球。
 * 双弃权 winnerTeamId 为 null，按 D 展示（同分/无胜者）。
 */
export function meetingsOf(h2h: H2HDTO | null | undefined, myTeamId: number): H2HRow[] {
  if (!h2h || !h2h.meetings.length) return [];
  const fallbackSide: "home" | "away" =
    h2h.away?.teamId === myTeamId && h2h.home?.teamId !== myTeamId ? "away" : "home";
  return h2h.meetings.slice(0, 3).map((m) => {
    // 每场都按该场的主客队判断本队视角；旧数据缺 teamId 时才回退到当前场。
    const mySide: "home" | "away" =
      m.homeTeamId === myTeamId
        ? "home"
        : m.awayTeamId === myTeamId
          ? "away"
          : fallbackSide;
    const meHome = mySide === "home";
    const myScore = meHome ? m.scoreHome : m.scoreAway;
    const oppScore = meHome ? m.scoreAway : m.scoreHome;
    const myPen = meHome ? m.penHome : m.penAway;
    const oppPen = meHome ? m.penAway : m.penHome;
    const result: H2HRow["result"] =
      m.winnerTeamId == null ? "D" : m.winnerTeamId === myTeamId ? "W" : "L";
    const walkoverLabel =
      m.walkoverSide == null ? null : m.walkoverSide === "both" ? "双弃权" : "弃权";
    return {
      matchId: m.matchId,
      result,
      side: mySide,
      scoreLabel:
        myScore == null || oppScore == null ? "—" : `${myScore}–${oppScore}`,
      penLabel:
        myPen == null || oppPen == null ? null : `(点球 ${myPen}–${oppPen})`,
      walkoverLabel,
      metaLabel: `${m.tournamentName} · ${m.stageName ?? `第 ${m.round} 轮`}`,
      meName: meHome ? m.homeTeamName : m.awayTeamName,
      meLogoUrl: meHome ? m.homeLogoUrl : m.awayLogoUrl,
      oppName: meHome ? m.awayTeamName : m.homeTeamName,
      oppLogoUrl: meHome ? m.awayLogoUrl : m.homeLogoUrl,
      dateLabel: m.dateLabel || null,
    };
  });
}
