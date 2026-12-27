// 赛季排期数据层（IA 迁移，design-season-scheduler-ui.md §7.1）：
// 原 ScheduleSeasonTab.tsx（已删除）整体迁出的后端 DTO、聚合工具与
// preview / commit / publish / restore 操作，以及赛季级 useSeasonSchedule hook。
// 页面（SeasonSchedulePage）与赛历/宽屏两个视图都从这里拿数据。
import { useCallback, useEffect, useRef, useState } from "react";
import type { CompetitionType, SeasonStatus } from "../../../shared/types";
import { ApiError, api } from "../../api";

// —— 后端 DTO（worker/routes/admin/kickoffSeason.ts 的响应形状）——

export type SegmentDto = {
  id: number;
  tournamentId: number;
  tournamentName: string;
  /** 后端 competitionOf 的三值归类（worker/lib/kickoffSeason.ts 同口径） */
  competition: "top" | "sub" | "cup";
  stream: string;
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
  lockedAt: string | null;
  hasOverride: boolean;
  matchCount: number;
  scheduledCount: number;
  playableCount: number;
  /**
   * 该段的时刻池（day → 档位），与 worker/lib/kickoffSeason.ts 的 SegmentPool.pool 同形。
   * GET /schedule 现在会带池子；`{}` 表示该段没有可开球档位（钉住按钮置灰），
   * `null` 只是防御性兜底（旧响应缺键是 `undefined`）；两者都回落时间输入，由 PUT 校验档位。
   */
  pool?: Record<number, Array<{ time: string }>> | null;
};

/** 赛季级排期钉子（worker/routes/admin/kickoffSeason.ts 的 pins 形状） */
export type SeasonPinDto = {
  matchId: number;
  segmentId: number;
  day: number;
  time: string;
  note: string | null;
  createdBy?: number | null;
  createdAt?: string;
};

/** PUT /schedule/pins/:matchId 的请求体；note 省略 = 不写备注 */
export type SeasonPinInput = {
  segmentId: number;
  day: number;
  time: string;
  note?: string | null;
};

/** 与 worker/lib/kickoffSeason.ts 的 SeasonViolation 同形（体检 / explain 的 blockers 共用） */
export type SeasonViolationDto = {
  matchId: number; // 0 = 池容量类违规
  level: "hard" | "soft" | "report";
  reason: string;
  teamId?: number;
  segmentId?: number | null;
  relatedMatchId?: number;
  day?: number;
  time?: string;
  /** 可读上下文（worker auditSeason 附加；旧响应缺这些键时前端回落 #id 文案） */
  matchLabel?: string | null;
  relatedMatchLabel?: string | null;
  teamName?: string | null;
  segmentLabel?: string | null;
  relatedSegmentLabel?: string | null;
  /** 历史遗留（牵涉场次都已完赛/不可重排）：仅展示，不算硬冲突、不阻塞提交/公布 */
  legacy?: boolean;
};

/** GET /schedule 的可选 matches 明细（重做排期页抽屉用；旧后端可能不返回） */
export type SeasonMatchDto = {
  matchId: number;
  stageId: number;
  segmentId: number | null;
  round: number;
  leg: number | null;
  slot: number;
  status: string;
  scoreHome: number | null;
  scoreAway: number | null;
  homeTeamId: number | null;
  awayTeamId: number | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  kickoffWeek: number | null;
  kickoffDay: number | null;
  kickoffTime: string | null;
  override: boolean;
  reason: string | null;
  playable: boolean;
};

/** 违规主体：优先可读的场次对阵 / 排期段标签，旧响应缺标签时回落 #id / 池容量。 */
export function violationSubject(v: SeasonViolationDto): string {
  if (v.matchId > 0) return v.matchLabel ?? `#${v.matchId}`;
  return v.segmentLabel ?? "池容量";
}

/** 单行违规文案：主体 + 原因；容量类原因已以段标签开头时不重复前缀。 */
export function violationLine(v: SeasonViolationDto): string {
  if (v.matchId === 0 && v.segmentLabel && v.reason.startsWith(v.segmentLabel)) return v.reason;
  return `${violationSubject(v)} · ${v.reason}`;
}

/** 关联场次标签：优先 relatedMatchLabel，缺省回落 #id。 */
export function relatedViolationLabel(v: SeasonViolationDto): string {
  return v.relatedMatchLabel ?? (v.relatedMatchId != null ? `#${v.relatedMatchId}` : "");
}

/** 场次对阵标签：队名都缺失（旧响应 / 悬空 entry）时返回 undefined，调用方回落 #id。 */
export function placementMatchLabel(
  p: { homeTeamName?: string | null; awayTeamName?: string | null } | null | undefined,
): string | undefined {
  if (!p || (p.homeTeamName == null && p.awayTeamName == null)) return undefined;
  return `${p.homeTeamName ?? "主队"} vs ${p.awayTeamName ?? "客队"}`;
}

export type RevisionDto = {
  id: number;
  seasonId: number;
  revision: number;
  hash: string;
  status: string;
  lockedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  metrics: { segments: number; matches: number; scheduled: number; unmatchedMatchIds: number[]; hard: number; soft: number } | null;
  note: string | null;
  assignmentCount: number;
};

export type OverviewDto = {
  season: { id: number; name: string; weeks: number };
  counts: {
    segments: number;
    matches: number;
    scheduled: number;
    unscheduled: number;
    /** 已排时刻但映射不到排期段（归档/总览/回滚的“烂账”口径） */
    unmatched: number;
    /** 对手未定，当前根本排不了 */
    unplayable: number;
  };
  segments: SegmentDto[];
  /**
   * segmentId 可为 null（后端 SeasonPlacement 同形）：时刻还在、但映射不到排期段的「烂账」。
   * 这类场次只在 counts.unmatched 里计数，赛历/总览不展示，解释入口也必须禁用（R59）。
   */
  placements: Array<{ matchId: number; segmentId: number | null; week: number; day: number; time: string; override: boolean; reason: string | null; homeTeamName: string | null; awayTeamName: string | null }>;
  unmatchedMatchIds: number[];
  /** 至少落入过一个非草稿版本的段：用于区分「已保存」与「草稿」 */
  savedSegmentIds: number[];
  violations: SeasonViolationDto[];
  revisions: RevisionDto[];
  /** season_rule 全量行（后端保证至少有一行 all）；规则抽屉是它的唯一编辑入口 */
  rules: SeasonRuleDto[];
  /** 赛季级钉子（Task 3 起 GET /schedule 内联；旧后端没有时按空数组） */
  pins?: SeasonPinDto[];
  /**
   * 0039 §4.3：stage_round_window 映射行（段=窗口，windowId 即 segments[].id）。
   * 可选字段：后端未部署/未迁移时响应里没有它，展示一律回落裸 round（旧口径）。
   */
  stageRoundWindows?: StageRoundWindowDto[];
  /** 重做排期页的场次明细（状态/比分/组别/未排场）；旧后端缺省时前端由 placements 派生 */
  matches?: SeasonMatchDto[];
};

/** 与 worker/lib/kickoffSeason.ts 的 SeasonRule 同形（GET/PUT /schedule/rules） */
export type SeasonRuleDto = {
  competition: "all" | "top" | "sub" | "cup";
  minGapHours: number;
  softGapHours: number;
  reportGapHours: number;
  consecutiveHomeExempt: boolean;
  lastRoundSimultaneous: boolean;
};

export type RuleImpactCounts = { hard: number; soft: number; report: number };

/** PUT /schedule/rules 且 body 带 dryRun: true 的试算结果：before=当前库里的规则，after=提交的规则 */
export type RuleImpactDto = {
  before: RuleImpactCounts;
  after: RuleImpactCounts;
  delta: RuleImpactCounts;
  byCompetition: Array<{
    competition: SeasonRuleDto["competition"];
    before: RuleImpactCounts;
    after: RuleImpactCounts;
  }>;
};

/**
 * POST /schedule/explain 的响应：与 worker/lib/kickoffSeason.ts 的 SeasonExplain 同形（R58）。
 * blockers 保留完整 SeasonViolation（level/matchId/relatedMatchId/reason/segmentId/day/time），
 * alternatives 只给同段其它时刻及其硬/软/报告计数；locked 段的 alternatives 恒为空。
 */
export type SeasonExplainDto = {
  locked: boolean;
  blockers: SeasonViolationDto[];
  alternatives: Array<{ segmentId: number; day: number; time: string; counts: RuleImpactCounts }>;
};

/** 0039 §4.3：GET /schedule 的映射行（worker/routes/admin/kickoffSeason.ts:192 组装） */
export type StageRoundWindowDto = {
  stageId: number;
  stageRound: number;
  leg: number;
  windowId: number;
  /** null=映射明确「不显示轮次数字」（升级附加赛） */
  displayRound: number | null;
};

export type CandidateMetrics = {
  hard: number;
  soft: number;
  report: number;
  minGapHours: number | null;
  lateRatio: number;
  maxConsecutiveLoad: number;
};

export type CandidateDto = {
  key: "A" | "B" | "C";
  seed: number;
  steps: number;
  metrics: CandidateMetrics;
  violations: SeasonViolationDto[];
  /** 该候选自己的钉子数（后端求解时按钉子固定）；旧后端没有这个键，展示按 0 */
  pinnedMatchIds?: number[];
  /** 该候选自己还没落档的场次；结果级 unplacedMatchIds 是三套并集，不能拿来判断单套 */
  unplacedMatchIds: number[];
  hash: string;
};

export type PreviewDto = {
  ok: boolean;
  seasonId: number;
  segmentIds: number[];
  totalSegments: number;
  blockedSegmentIds: number[];
  unplayableMatchIds: number[];
  unplacedMatchIds: number[];
  fixed: Array<{ matchId: number; segmentId: number; week: number; day: number; time: string }>;
  candidates: CandidateDto[];
};

export type CommitDto = {
  ok: boolean;
  revision: RevisionDto;
  applied: number;
  violations: SeasonViolationDto[];
};

export type RestoreDto = {
  ok: boolean;
  revision: RevisionDto;
  restoredMatchIds: number[];
  clearedMatchIds: number[];
  skippedMatchIds: number[];
  skippedReasons: Array<{ matchId: number; reason: "not_pending" | "scope_missing" }>;
  violations: SeasonViolationDto[];
};

/** 版本状态文案：draft / committed / published / restored 全口径 */
export function revisionStatusText(status: string): string {
  if (status === "draft") return "草稿";
  if (status === "published") return "已公布";
  if (status === "restored") return "已恢复";
  return "已保存";
}

/** 赛季名里的序号（S9 → 9）；解析不到时退回 season id，避免同屏出现两套序号 */
export function seasonNumberFromName(name: string, fallbackId: number): number {
  const m = /^S(\d+)$/i.exec(name.trim());
  return m ? Number(m[1]) : fallbackId;
}

export type SegmentStatus = "published" | "saved" | "draft";

/** 段级三态：已公布（locked）> 已保存（至少进过一个非草稿版本）> 草稿 */
export function segmentStatus(seg: SegmentDto, savedSegmentIds: readonly number[]): SegmentStatus {
  if (seg.lockedAt != null) return "published";
  return savedSegmentIds.includes(seg.id) ? "saved" : "draft";
}

/** 该段某一天的候选档位（去重升序）；池子缺失时返回空数组，由调用方决定回落方式 */
export function segmentPoolTimes(seg: SegmentDto, day: number): string[] {
  const slots = seg.pool?.[day] ?? [];
  return [...new Set(slots.map((slot) => slot.time))].sort();
}

/**
 * 段是否还有可开球档位：池子缺失视为「未知」→ 保持可点（PUT 会以 400 兜底），
 * 带池子但全空才是真的没档位（钉住按钮置灰）。
 */
export function segmentHasKickoffSlots(seg: SegmentDto): boolean {
  if (seg.pool == null) return true;
  return Object.values(seg.pool).some((slots) => slots.length > 0);
}

/** 三套候选里挑综合最优：先排除自己还有未落档场次的候选，再按硬→软→报告比较 */
export function pickBest(candidates: CandidateDto[]): CandidateDto | null {
  if (candidates.length === 0) return null;
  const complete = candidates.filter((c) => c.unplacedMatchIds.length === 0);
  const pool = complete.length > 0 ? complete : candidates;
  return [...pool].sort(
    (a, b) =>
      a.metrics.hard - b.metrics.hard || a.metrics.soft - b.metrics.soft || a.metrics.report - b.metrics.report,
  )[0];
}

/** 违规按段归类（自原 ScheduleSeasonTab 迁出） */
export function violationsBySegment(overview: OverviewDto | null): Map<number, SeasonViolationDto[]> {
  const m = new Map<number, SeasonViolationDto[]>();
  for (const v of overview?.violations ?? []) {
    if (v.segmentId == null) continue;
    m.set(v.segmentId, [...(m.get(v.segmentId) ?? []), v]);
  }
  return m;
}

/**
 * 解释入口的准入：只有「有落位且段已知」的场次才能问 explain（R59/R61）。
 * 没落位的场次在 inspector 里本来就不出行；segmentId null 的烂账行即使出现也置灰，
 * hook 侧同样返回 null（不发请求）。
 */
export function explainSubject(
  overview: OverviewDto | null,
  matchId: number,
): { segmentId: number; day: number; time: string } | null {
  const p = overview?.placements.find((x) => x.matchId === matchId);
  if (!p || p.segmentId == null) return null;
  return { segmentId: p.segmentId, day: p.day, time: p.time };
}

/**
 * 按赛事聚合轮次安排（自原 ScheduleSeasonTab 迁出）：
 * 后端按周次排序，联赛与杯赛会交替出现；必须按赛事聚合，不能假设相邻即同一赛事。
 */
export function tournamentRows(
  overview: OverviewDto | null,
): Array<{ tournamentId: number; name: string; segs: SegmentDto[] }> {
  const rows = new Map<number, { tournamentId: number; name: string; segs: SegmentDto[] }>();
  for (const seg of overview?.segments ?? []) {
    const row = rows.get(seg.tournamentId);
    if (row) row.segs.push(seg);
    else rows.set(seg.tournamentId, { tournamentId: seg.tournamentId, name: seg.tournamentName, segs: [seg] });
  }
  return [...rows.values()];
}

// —— 0039 §4.3–4.4：stage_round_window 映射驱动的轮次展示 ——

export const STREAM_LABEL: Record<string, string> = {
  league: "联赛",
  playoff: "季后赛",
  group: "小组赛",
  elim: "淘汰赛",
  qualifier: "资格赛",
};

/** 赛事归类（与 worker/lib/kickoffSeason.ts competitionOf 同口径）：冠军杯→cup、次级→sub、其余 top */
export type Competition = "top" | "sub" | "cup";
export function competitionOfName(name: string): Competition {
  if (name.includes("冠军杯")) return "cup";
  if (name.includes("次级")) return "sub";
  return "top";
}

/**
 * 冠军杯淘汰赛按 displayRound 出阶段名（S9 形状：8 队晋级 → 1/4 决赛 / 半决赛 / 决赛）。
 * 轮数对不上（赛制变化）就回落「淘汰赛第 N 轮」，不硬造名字。
 */
const CUP_ELIM_STAGE_NAMES = ["1/4 决赛", "半决赛", "决赛"] as const;

/**
 * 0039 §4.1 同口径的映射查询 helper：按 (stageId, round, leg) 查 displayRound。
 * leg 用 null 视作 0，与后端 stageRoundKey 一致。
 * 返回三态：undefined=查不到映射行（回落裸 round）；null=映射行明确不给数字（升级附加赛）。
 */
export function displayRoundOf(
  overview: Pick<OverviewDto, "stageRoundWindows"> | null,
  stageId: number,
  round: number,
  leg: number | null,
): number | null | undefined {
  const row = (overview?.stageRoundWindows ?? []).find(
    (r) => r.stageId === stageId && r.stageRound === round && r.leg === (leg ?? 0),
  );
  return row?.displayRound;
}

/**
 * 轮次展示三件套的统一分支，赛季页（段=窗口）与单段下钻页（窗口清单）共用：
 * - stream：流别文案（badge / tile meta / lane 汇总）——次级 playoff 按映射改口「决赛阶段 / 升级附加赛」；
 * - round：轮次全称（详情 h2 / title tip / 下拉项）——displayRound 数字全部来自映射，不写死；
 * - short：块标签的 mono 短记号——只放两位数字或「附加」（冠军杯阶段名太长，会挤爆 37.5px 单日块，
 *   阶段名只进 round/title/h2 等有空间的面）。
 * 查不到映射行（旧后端 / 未迁移 / 该窗口没映射）时三样都回落原 round 口径，页面不猜。
 */
export function roundDisplayOf(input: {
  competition: Competition;
  stream: string;
  round: number;
  leg: number | null;
  /** 映射行的 displayRound：undefined=没有映射行（回落）；null=映射明确不给数字（升级附加赛） */
  displayRound: number | null | undefined;
  /** 同一 stage 的最大 displayRound；只用于判断冠军杯淘汰赛总轮数，缺省时用通用「淘汰赛第 N 轮」 */
  stageRoundCount?: number;
}): { stream: string; round: string; short: string } {
  const { competition, stream, round, leg, displayRound, stageRoundCount } = input;
  const legPart = leg != null ? `（第 ${leg} 回合）` : "";
  if (displayRound === undefined) {
    const streamLabel = STREAM_LABEL[stream] ?? stream;
    return { stream: streamLabel, round: `${streamLabel}第 ${round} 轮${legPart}`, short: String(round) };
  }
  // stage5 升级附加赛：映射 displayRound=null → 只出阶段名 + 回合，不显示轮次数字
  if (displayRound == null) {
    const legText = leg === 1 ? "首回合" : leg === 2 ? "次回合" : null;
    return {
      stream: "升级附加赛",
      round: legText ? `升级附加赛 · ${legText}` : "升级附加赛",
      short: "附加",
    };
  }
  // 冠军杯淘汰赛：只有总轮数正好是 3（S9 的 8 队形状）才用阶段名；
  // 16 队等其它规模用通用「淘汰赛第 N 轮」，不把第 1 轮硬叫成 1/4 决赛。
  if (competition === "cup" && stream === "elim") {
    const stageName = stageRoundCount === CUP_ELIM_STAGE_NAMES.length
      ? CUP_ELIM_STAGE_NAMES[displayRound - 1]
      : undefined;
    if (stageName != null) {
      return { stream: "淘汰赛", round: `${stageName}${legPart}`, short: String(displayRound) };
    }
    return { stream: "淘汰赛", round: `淘汰赛第 ${displayRound} 轮${legPart}`, short: String(displayRound) };
  }
  // 次级决赛阶段：原「季后赛第 1–6 轮」按映射改显「决赛阶段第 15–20 轮」
  if (competition === "sub" && stream === "playoff") {
    return { stream: "决赛阶段", round: `决赛阶段第 ${displayRound} 轮`, short: String(displayRound) };
  }
  // 其余（联赛 / 杯赛小组赛）：流别 + displayRound 轮号，保持旧 title 的「联赛第 1 轮」口径
  const streamLabel = STREAM_LABEL[stream] ?? stream;
  return { stream: streamLabel, round: `${streamLabel}第 ${displayRound} 轮${legPart}`, short: String(displayRound) };
}

/** 段（=窗口）的展示三件套：按 windowId 从总览映射行取 displayRound，分支全部在 roundDisplayOf */
export function segmentRoundDisplay(
  overview: Pick<OverviewDto, "stageRoundWindows"> | null,
  seg: SegmentDto,
): { stream: string; round: string; short: string } {
  const rows = (overview?.stageRoundWindows ?? []).filter((r) => r.windowId === seg.id);
  const stageId = rows[0]?.stageId;
  const stageRoundCount =
    stageId == null
      ? undefined
      : Math.max(
          0,
          ...(overview?.stageRoundWindows ?? [])
            .filter((r) => r.stageId === stageId && r.displayRound != null)
            .map((r) => r.displayRound as number),
        ) || undefined;
  return roundDisplayOf({
    competition: seg.competition,
    stream: seg.stream,
    round: seg.round,
    leg: seg.leg,
    displayRound: rows.length > 0 ? rows[0]!.displayRound : undefined,
    stageRoundCount,
  });
}

/**
 * 钉子 409 的提示文案：服务端把第一条具体冲突放在 Error 的 conflicts[] 里，
 * 只显示「钉子冲突」用户不知道是哪一档，拼上冲突原因才可指导修改（F4b）。
 */
export function pinErrorMessage(e: unknown): string {
  const base = e instanceof Error ? e.message : "操作失败";
  if (!(e instanceof ApiError) || !Array.isArray(e.conflicts)) return base;
  const first = e.conflicts[0] as { message?: unknown } | undefined;
  const detail = typeof first?.message === "string" ? first.message : "";
  return detail ? `${base}：${detail}` : base;
}

/**
 * 赛季排期总览 hook：GET /api/admin/seasons/:id/schedule + 四个写操作。
 * seasonId 来自路由参数（不再走 /windows 反查）；沿用 seasonIdRef 防旧响应覆盖新总览。
 */
export function useSeasonSchedule(
  seasonId: number,
  ask?: (message: string) => Promise<boolean>,
) {
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [preview, setPreview] = useState<PreviewDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const [ruleImpact, setRuleImpact] = useState<RuleImpactDto | null>(null);
  // 赛季切换后旧请求可能晚回来；用 ref 记当前赛季，别让旧响应覆盖新总览。
  const askRef = useRef(ask);
  useEffect(() => {
    askRef.current = ask;
  }, [ask]);
  const confirm = useCallback(
    async (message: string) => (askRef.current ? askRef.current(message) : window.confirm(message)),
    [],
  );
  const seasonIdRef = useRef(seasonId);
  useEffect(() => {
    seasonIdRef.current = seasonId;
  }, [seasonId]);

  const loadOverview = useCallback(async () => {
    const requested = seasonId;
    const body = await api<OverviewDto>(`/api/admin/seasons/${requested}/schedule`);
    if (seasonIdRef.current !== requested || body.season.id !== requested) return;
    setOverview({ ...body, rules: body.rules ?? [] });
  }, [seasonId]);

  useEffect(() => {
    setOverview(null);
    setPreview(null);
    setMsg(null);
    setRuleImpact(null);
    setLoading(true);
    let alive = true;
    loadOverview()
      .catch((e) => {
        if (alive) setMsg(e instanceof Error ? e.message : "加载赛季总览失败");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [loadOverview]);

  const refresh = useCallback(async () => {
    await loadOverview();
  }, [loadOverview]);

  const act = useCallback(async (fn: () => Promise<string | null>): Promise<boolean> => {
    setBusy(true);
    setMsg(null);
    try {
      const note = await fn();
      if (note) setMsg(note);
      return note != null;
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "操作失败");
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  /**
   * 钉子写操作：与 act 同一套 busy/msg 纪律，但返回是否成功——
   * 弹层失败要保持打开并显示服务端文案（R57），成功后 hook 侧已重拉总览。
   */
  const pinWrite = useCallback(
    async (fn: () => Promise<void>, note: string): Promise<boolean> => {
      setBusy(true);
      setMsg(null);
      try {
        await fn();
        await refresh();
        setMsg(note);
        return true;
      } catch (e) {
        setMsg(pinErrorMessage(e));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  // —— 排法预览：整季三套候选 ——
  const genPreview = () =>
    act(async () => {
      setPreview(null);
      const p = await api<PreviewDto>(`/api/admin/seasons/${seasonId}/schedule/preview`, {
        method: "POST",
        body: {},
        timeoutMs: 60_000, // 固定步数 2000×3 候选，正常几秒；放宽防慢环境
      });
      setPreview(p);
      const best = pickBest(p.candidates);
      return best
        ? `已生成 3 套方案：最优 ${best.key}（硬 ${best.metrics.hard} / 软 ${best.metrics.soft}）`
        : "没有可排的场次";
    });

  // —— 规则：PUT 全量替换；先 dryRun 试算影响，再落库并刷新体检 ——
  const previewRules = (rules: SeasonRuleDto[]) =>
    act(async () => {
      const r = await api<{ impact: RuleImpactDto }>(`/api/admin/seasons/${seasonId}/schedule/rules`, {
        method: "PUT",
        body: { rules, dryRun: true },
      });
      // 赛季已切走：试算结果属于旧赛季，别写进新赛季的抽屉
      if (seasonIdRef.current !== seasonId) return null;
      setRuleImpact(r.impact);
      return null;
    });

  const saveRules = (rules: SeasonRuleDto[]) =>
    act(async () => {
      await api(`/api/admin/seasons/${seasonId}/schedule/rules`, { method: "PUT", body: { rules } });
      setRuleImpact(null);
      await refresh();
      return "规则已保存，已按新规则重算体检。";
    });

  const clearRuleImpact = useCallback(() => setRuleImpact(null), []);

  const commitCandidate = (candidate: CandidateDto, segmentIds?: number[]) =>
    act(async () => {
      const scope = segmentIds ? `（只重排选中的段）` : "";
      if (!(await confirm(`把方案 ${candidate.key} 写进赛程${scope}？已开赛的场不动。`))) return null;
      const c = await api<CommitDto>(`/api/admin/seasons/${seasonId}/schedule/commit`, {
        method: "POST",
        body: { key: candidate.key, hash: candidate.hash, ...(segmentIds ? { segmentIds } : {}) },
      });
      setPreview(null);
      await refresh();
      return `已应用方案 ${candidate.key}：写回 ${c.applied} 场，版本 r${c.revision.revision}${
        c.violations.length > 0 ? `（剩余体检提示 ${c.violations.length} 条）` : ""
      }`;
    });

  // —— 冲突建议：对该段跑一次局部求解，挑最优候选直接应用 ——
  const applySuggestion = (segmentId: number, label: string) =>
    act(async () => {
      const p = await api<PreviewDto>(`/api/admin/seasons/${seasonId}/schedule/preview`, {
        method: "POST",
        body: { segmentIds: [segmentId] },
        timeoutMs: 60_000,
      });
      const best = pickBest(p.candidates);
      if (!best) return "该段没有可排的场次（对手未定或没有时刻档）";
      if (best.unplacedMatchIds.length > 0 || p.blockedSegmentIds.includes(segmentId))
        return `这一段还没排满（方案 ${best.key} 未落档 ${best.unplacedMatchIds.length} 场），先补池子/调整窗口`;
      // 局部预览的 metrics 仍是全季口径，别段的 hard 不该卡这一段；
      // 能不能提交交给后端按 segmentIds 过滤后的 gate 判定。
      if (!(await confirm(`把「${label}」重排成方案 ${best.key}？只动这一段，已开赛/已公布的场不动。`))) return null;
      const c = await api<CommitDto>(`/api/admin/seasons/${seasonId}/schedule/commit`, {
        method: "POST",
        body: { key: best.key, hash: best.hash, segmentIds: [segmentId] },
      });
      setPreview(null);
      await refresh();
      return `已应用建议（方案 ${best.key}）：写回 ${c.applied} 场，版本 r${c.revision.revision}`;
    });

  // —— 快照历史：公布 / 一键恢复 ——
  const publishRevision = (rev: RevisionDto) =>
    act(async () => {
      if (rev.seasonId !== seasonId) return "版本不属于当前赛季，请刷新后再试";
      if (!(await confirm(`公布版本 r${rev.revision} 并锁定它覆盖的段？`))) return null;
      const r = await api<{ lockedSegmentIds: number[]; alreadyPublished?: boolean }>(
        `/api/admin/seasons/${seasonId}/schedule/publish`,
        { method: "POST", body: { revision: rev.revision } },
      );
      setPreview(null);
      await refresh();
      return r.alreadyPublished
        ? `r${rev.revision} 已是公布状态，本次补齐锁定 ${r.lockedSegmentIds.length} 段`
        : `已公布 r${rev.revision}，锁定 ${r.lockedSegmentIds.length} 段`;
    });

  const restoreRevision = (rev: RevisionDto) =>
    act(async () => {
      if (rev.seasonId !== seasonId) return "版本不属于当前赛季，请刷新后再试";
      if (!(await confirm(`回滚到版本 r${rev.revision}？已开赛的场不动，锁定段时刻不同会被拒绝。`))) return null;
      const r = await api<RestoreDto>(`/api/admin/seasons/${seasonId}/schedule/restore/${rev.revision}`, {
        method: "POST",
      });
      setPreview(null);
      await refresh();
      const reasons = r.skippedReasons ?? [];
      const scopeMissing = reasons.filter((x) => x.reason === "scope_missing").length;
      const notPending = reasons.filter((x) => x.reason === "not_pending").length;
      return `已回滚到 r${rev.revision}：写回 ${r.restoredMatchIds.length} 场、跳过 ${
        r.skippedMatchIds.length
      } 场（已开赛 ${notPending}、赛历已重建 ${scopeMissing}），落成版本 r${r.revision.revision}${
        r.violations.length > 0 ? `；剩余体检提示 ${r.violations.length} 条` : ""
      }`;
    });

  // —— 钉子：PUT 是 upsert，DELETE 取消；写完重拉总览（徽标只认 pins） ——
  const setPin = (matchId: number, input: SeasonPinInput) =>
    pinWrite(async () => {
      await api(`/api/admin/seasons/${seasonId}/schedule/pins/${matchId}`, { method: "PUT", body: input });
    }, "已钉住。");

  const clearPin = (matchId: number) =>
    pinWrite(async () => {
      await api(`/api/admin/seasons/${seasonId}/schedule/pins/${matchId}`, { method: "DELETE" });
    }, "已取消钉住。");

  // —— 解释：只按当前落位问「会撞什么」，不写库（R62 只是参考，不改排期） ——
  const explain = (matchId: number): Promise<SeasonExplainDto | null> => {
    const subject = explainSubject(overview, matchId);
    if (!subject) return Promise.resolve(null);
    return api<SeasonExplainDto>(`/api/admin/seasons/${seasonId}/schedule/explain`, {
      method: "POST",
      body: { matchId, ...subject },
    });
  };

  return {
    overview,
    preview,
    busy,
    loading,
    msg,
    setMsg,
    refresh,
    ruleImpact,
    clearRuleImpact,
    previewRules,
    saveRules,
    genPreview,
    commitCandidate,
    applySuggestion,
    publishRevision,
    restoreRevision,
    setPin,
    clearPin,
    explain,
  };
}

// —— 赛季工作台 / 赛历编辑器（设计稿 §7.0–7.3；worker/routes/admin/kickoffSeason.ts 的响应形状）——
// 与排期数据层分开：这里只管「赛季生命周期 + 窗口」，不碰 placement/版本。

export type SeasonAdminDto = {
  id: number;
  name: string;
  weeks: number;
  status: SeasonStatus;
  /** Club 侧赛季号；未同步/历史赛季为 null */
  clubSeason: number | null;
  /** Club 同步时间（ISO）；从没同步过为 null */
  clubSyncedAt: string | null;
  tournamentCount: number;
};

/** 状态文案与 worker 的 SeasonStatus 一一对应；settled 只读由页面和路由双重兜底 */
export const SEASON_STATUS_TEXT: Record<SeasonStatus, string> = {
  preparing: "备赛期",
  running: "进行中",
  settled: "已结算",
};

/** 赛事类型文案：与「S9 | 顶级联赛」的既有命名习惯一致（同 AdminTournaments 的 COMPETITION_LABEL） */
export const COMPETITION_TYPE_TEXT: Record<CompetitionType, string> = {
  league_premier: "顶级联赛",
  league_second: "次级联赛",
  champions_cup: "冠军杯",
  super_cup: "超级杯",
  qualifying: "资格赛",
};

/** GET /:id/windows 的单窗口；used = 有版本引用 / 快照 / 已写死时刻（windowIsUsed 同口径） */
export type SeasonWindowDto = {
  id: number;
  tournamentId: number;
  tournamentName: string;
  competitionType: CompetitionType | null;
  stream: string;
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
  /** 日期级的时刻覆盖（后端 JSON 解析后的对象）；null = 用赛事默认时刻 */
  slotOverride: unknown;
  lockedAt: string | null;
  used: boolean;
  matchCount: number;
  scheduledCount: number;
  assignmentCount: number;
  stageCount: number;
};

/** GET /:id/windows 按赛事分组；只包含已有窗口的赛事 */
export type SeasonTournamentWindowsDto = {
  tournamentId: number;
  tournamentName: string;
  competitionType: CompetitionType | null;
  windows: SeasonWindowDto[];
};

export type SeasonWindowsDto = {
  season: { id: number; name: string; weeks: number; status: SeasonStatus };
  tournaments: SeasonTournamentWindowsDto[];
};

/** POST /seasons/sync 的响应（SeasonSyncResult + 未配置 Club 时的 200 message） */
export type SeasonSyncResponseDto = {
  skipped?: "no-club" | "no-club-season" | "settled-without-tour-season";
  createdSeason?: number;
  updatedSeasons: number;
  adoptedTournamentIds: number[];
  issues: string[];
  message?: string;
};

/** 同步结果的一句话反馈：优先后端 message，不然按 skipped/createdSeason 讲清楚做了什么 */
export function seasonSyncSummary(r: SeasonSyncResponseDto): string {
  if (r.message) return r.message;
  if (r.skipped === "no-club-season") return "俱乐部平台没有可用赛季，本次未同步";
  if (r.skipped === "settled-without-tour-season")
    return "最新赛季已结算且没有可回填的赛事，本次未创建新赛季";
  if (r.createdSeason) return `已创建 S${r.createdSeason}，更新 ${r.updatedSeasons} 个赛季`;
  if (r.updatedSeasons > 0) return `已同步 ${r.updatedSeasons} 个赛季`;
  return "没有需要同步的变更";
}

/**
 * 赛季工作台数据：赛季列表（状态条下拉 + 克隆来源）与当前赛季的窗口。
 * 窗口按需拉（编辑器打开时调 loadWindows），不在每次进页面时多打一发请求。
 * 赛季列表失败只让状态条静默降级，不把整页拖进错误态——排期总览才是页面主体。
 */
export function useSeasonAdmin(seasonId: number) {
  const [seasons, setSeasons] = useState<SeasonAdminDto[]>([]);
  const [windows, setWindows] = useState<SeasonWindowsDto | null>(null);
  const [windowsLoading, setWindowsLoading] = useState(false);
  const [windowsError, setWindowsError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const seasonIdRef = useRef(seasonId);
  useEffect(() => {
    seasonIdRef.current = seasonId;
  }, [seasonId]);

  const loadSeasons = useCallback(async () => {
    try {
      const body = await api<{ seasons?: SeasonAdminDto[] }>("/api/admin/seasons");
      setSeasons(Array.isArray(body?.seasons) ? body.seasons : []);
    } catch {
      // 状态条是增强信息：拿不到就退化成「只有同步/无下拉」，页面其余部分照常
      setSeasons([]);
    }
  }, []);

  useEffect(() => {
    void loadSeasons();
  }, [loadSeasons]);

  // 切赛季清掉旧窗口，避免编辑器先闪一眼上一季的窗口
  useEffect(() => {
    setWindows(null);
    setWindowsError(null);
  }, [seasonId]);

  const loadWindows = useCallback(async () => {
    const requested = seasonId;
    setWindowsLoading(true);
    setWindowsError(null);
    try {
      const body = await api<SeasonWindowsDto>(`/api/admin/seasons/${requested}/windows`);
      if (seasonIdRef.current !== requested) return;
      setWindows({
        season: body.season,
        tournaments: Array.isArray(body.tournaments) ? body.tournaments : [],
      });
    } catch (e) {
      if (seasonIdRef.current !== requested) return;
      setWindowsError(e instanceof Error ? e.message : "加载赛历窗口失败");
    } finally {
      if (seasonIdRef.current === requested) setWindowsLoading(false);
    }
  }, [seasonId]);

  const sync = useCallback(async () => {
    setSyncing(true);
    try {
      // 手动兜底与 cron 同源：15s 默认超时不够 Club 慢响应，放宽到 60s
      const result = await api<SeasonSyncResponseDto>("/api/admin/seasons/sync", {
        method: "POST",
        timeoutMs: 60_000,
      });
      await loadSeasons();
      return result;
    } finally {
      setSyncing(false);
    }
  }, [loadSeasons]);

  const current = seasons.find((s) => s.id === seasonId) ?? null;
  return {
    seasons,
    current,
    windows,
    windowsLoading,
    windowsError,
    syncing,
    loadSeasons,
    loadWindows,
    sync,
  };
}
