import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api } from "../../api";
import { fmtDateTime } from "../../lib/datetime";
import {
  pickBest,
  revisionStatusText,
  seasonNumberFromName,
  seasonSyncSummary,
  segmentRoundDisplay,
  tournamentRows,
  useSeasonAdmin,
  useSeasonSchedule,
  type CandidateDto,
  type OverviewDto,
  type PreviewDto,
  type SeasonExplainDto,
  type SeasonMatchDto,
  type SeasonViolationDto,
  type SegmentDto,
} from "./data";
import { phaseOf } from "./CalendarView";
import { ExplainPanel, PinDialog } from "./BoardView";
import { SeasonRulesDrawer } from "./SeasonRulesDrawer";
import { SeasonStatusBar } from "./SeasonStatusBar";
import { CalendarEditor } from "./CalendarEditor";
import { Modal, ModalPortal } from "../../components/Modal";
import "./scheduleRedesign.css";

const WD = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"] as const;
const COMP_SHORT: Record<string, string> = { top: "顶级", sub: "次级", cup: "冠军杯" };
const COMP_LABEL: Record<string, string> = { top: "顶级联赛", sub: "次级联赛", cup: "冠军杯" };
const COMP_ORDER: Record<string, number> = { top: 0, sub: 1, cup: 2 };
const RANGES = [
  { key: "1-10", label: "开局 1–10", from: 1, to: 10 },
  { key: "11-20", label: "中段 11–20", from: 11, to: 20 },
  { key: "21-31", label: "收官 21–31", from: 21, to: 31 },
];

function useMediaQuery(query: string): boolean {
  const get = () =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false;
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query);
    const on = () => setMatches(mq.matches);
    on();
    if (mq.addEventListener) mq.addEventListener("change", on);
    else mq.addListener?.(on);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", on);
      else mq.removeListener?.(on);
    };
  }, [query]);
  return matches;
}

function Icon({ name, lg = false }: { name: string; lg?: boolean }) {
  return (
    <svg className={`icon${lg ? " lg" : ""}`} aria-hidden="true">
      <use href={`#sp-i-${name}`} />
    </svg>
  );
}

function Sprite() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
      <symbol id="sp-i-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M8.2 12.4l2.5 2.5 5.1-5.4" /></symbol>
      <symbol id="sp-i-alert" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4l9 16H3L12 4z" /><path d="M12 10v4" /><path d="M12 17h.01" /></symbol>
      <symbol id="sp-i-clock" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></symbol>
      <symbol id="sp-i-info" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 11v5" /><path d="M12 8h.01" /></symbol>
      <symbol id="sp-i-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 018 0v3" /></symbol>
      <symbol id="sp-i-x" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></symbol>
      <symbol id="sp-i-cal" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M8 3v4M16 3v4" /></symbol>
      <symbol id="sp-i-list" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M5 7h14M5 12h14M5 17h14" /></symbol>
      <symbol id="sp-i-print" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M7 9V4h10v5" /><rect x="4" y="9" width="16" height="8" rx="2" /><path d="M7 14h10v6H7z" /></symbol>
      <symbol id="sp-i-plus" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></symbol>
    </svg>
  );
}

// 只信服务端显式标记：旧后端不返回 legacy 时不能自行推断，否则界面会提前放行
// 「公布」，而真正的 publish 仍按硬冲突拦截，出现 409。
function isLegacyViolation(v: SeasonViolationDto): boolean {
  return v.legacy === true;
}

function matchName(overview: OverviewDto | null, matchId: number): string | null {
  if (!overview) return null;
  const m = overview.matches?.find((x) => x.matchId === matchId);
  if (m) {
    if (m.homeTeamName || m.awayTeamName) return `${m.homeTeamName ?? "主队"} vs ${m.awayTeamName ?? "客队"}`;
    return null;
  }
  const p = overview.placements.find((x) => x.matchId === matchId);
  if (p && (p.homeTeamName || p.awayTeamName)) return `${p.homeTeamName ?? "主队"} vs ${p.awayTeamName ?? "客队"}`;
  return null;
}

function violationSubject(overview: OverviewDto, v: SeasonViolationDto): string {
  if (v.matchLabel) return v.matchLabel;
  if (v.matchId > 0) return matchName(overview, v.matchId) ?? `#${v.matchId}`;
  return v.segmentLabel ?? "池容量";
}

function violationText(v: SeasonViolationDto, overview?: OverviewDto | null): string {
  let text = v.reason;
  const teamNames = new Map<number, string>();
  if (v.teamName && v.teamId != null) teamNames.set(v.teamId, v.teamName);
  for (const m of overview?.matches ?? []) {
    if (m.homeTeamId != null && m.homeTeamName) teamNames.set(m.homeTeamId, m.homeTeamName);
    if (m.awayTeamId != null && m.awayTeamName) teamNames.set(m.awayTeamId, m.awayTeamName);
  }
  for (const [id, name] of teamNames) text = text.split(`队伍 ${id} `).join(`${name} `);
  if (v.matchId === 0 && v.segmentLabel && !text.startsWith(v.segmentLabel)) return `${v.segmentLabel}：${text}`;
  return text;
}

/** 本段相关违规（与后端 scopedCommitViolations 同口径）：局部预览的整季 hard 不能卡本段。 */
function scopedCandidateIssues(
  segId: number,
  rows: Array<{ matchId: number }>,
  cand: CandidateDto,
): { hard: number; soft: number } {
  const ids = new Set(rows.map((r) => r.matchId));
  let hard = 0;
  let soft = 0;
  for (const v of cand.violations ?? []) {
    if (v.legacy === true) continue;
    const related =
      (v.segmentId != null && v.segmentId === segId) ||
      ids.has(v.matchId) ||
      (v.relatedMatchId != null && ids.has(v.relatedMatchId));
    if (!related) continue;
    if (v.level === "hard") hard += 1;
    else if (v.level === "soft") soft += 1;
  }
  return { hard, soft };
}

function segTitle(overview: OverviewDto, seg: SegmentDto): string {
  return `${seg.tournamentName} · ${segmentRoundDisplay(overview, seg).round}`;
}

function segShortRound(overview: OverviewDto, seg: SegmentDto): string {
  return segmentRoundDisplay(overview, seg).short;
}

function poolTimes(seg: SegmentDto, day: number): string[] {
  const list = seg.pool?.[day];
  if (!list) return [];
  return list.map((s) => s.time).sort();
}

type Row = {
  matchId: number;
  stageId: number | null;
  round: number;
  leg: number | null;
  slot: number;
  status: string;
  scoreHome: number | null;
  scoreAway: number | null;
  homeTeamName: string | null;
  awayTeamName: string | null;
  playable: boolean;
  day: number | null;
  time: string | null;
  week: number | null;
  override: boolean;
  reason: string | null;
};

function rowsForSegment(overview: OverviewDto, seg: SegmentDto): Row[] {
  const placements = new Map(
    overview.placements.filter((p) => p.segmentId === seg.id).map((p) => [p.matchId, p]),
  );
  if (overview.matches && overview.matches.length > 0) {
    return overview.matches
      .filter((m) => m.segmentId === seg.id)
      .map((m: SeasonMatchDto) => {
        const p = placements.get(m.matchId);
        return {
          matchId: m.matchId,
          stageId: m.stageId ?? null,
          round: m.round,
          leg: m.leg,
          slot: m.slot,
          status: m.status,
          scoreHome: m.scoreHome,
          scoreAway: m.scoreAway,
          homeTeamName: m.homeTeamName,
          awayTeamName: m.awayTeamName,
          playable: m.playable ?? (m.homeTeamId != null && m.awayTeamId != null),
          day: p?.day ?? m.kickoffDay ?? null,
          time: p?.time ?? m.kickoffTime ?? null,
          week: p?.week ?? m.kickoffWeek ?? null,
          override: p?.override ?? m.override ?? false,
          reason: p?.reason ?? m.reason ?? null,
        };
      })
      .sort((a, b) => a.slot - b.slot || a.matchId - b.matchId);
  }
  return [...placements.values()]
    .map((p, i) => ({
      matchId: p.matchId,
      stageId: null,
      round: seg.round,
      leg: seg.leg,
      slot: i + 1,
      status: "pending",
      scoreHome: null,
      scoreAway: null,
      homeTeamName: p.homeTeamName,
      awayTeamName: p.awayTeamName,
      playable: true,
      day: p.day,
      time: p.time,
      week: p.week,
      override: p.override,
      reason: p.reason,
    }))
    .sort((a, b) => a.matchId - b.matchId);
}

function groupLabel(seg: SegmentDto, stageId: number | null): string | null {
  if (stageId == null) return null;
  if (seg.competition === "sub") {
    if (stageId === 3) return "冲刺组";
    if (stageId === 4) return "挑战组";
  }
  if (seg.competition === "cup") return seg.stream === "group" ? "小组赛" : "淘汰赛";
  return null;
}

function rangeForWeek(w: number) {
  if (w <= 10) return RANGES[0];
  if (w <= 20) return RANGES[1];
  return RANGES[2];
}

function blockedForCandidate(preview: PreviewDto, cand: CandidateDto): string | null {
  if (cand.metrics.hard > 0) return "有必须解决的时间冲突，提交会被拒";
  if ((cand.unplacedMatchIds?.length ?? 0) > 0)
    return `排法 ${cand.key} 还有 ${cand.unplacedMatchIds.length} 场没落档，先补齐`;
  if (preview.blockedSegmentIds.length > 0) return "还有段缺时刻池，先补池子";
  return null;
}

function describeCandidate(key: string, cand: CandidateDto): string {
  if (key === "A") return "默认策略：先满足硬约束与软间隔，再尽量把场次放进可用档位。";
  if (key === "B") return `随机扰动策略（seed ${cand.seed}）：打散初始落位，减少多场挤在同一档位。`;
  return "早场偏好策略：在可行档位里优先较早开球，降低晚场占比。";
}

export function SeasonScheduleEntry() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ id: number }>("/api/admin/seasons/current")
      .then((s) => {
        if (alive) navigate(`/admin/seasons/${s.id}/schedule`, { replace: true });
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : "读取当前赛季失败");
      });
    return () => {
      alive = false;
    };
  }, [navigate]);
  return (
    <main id="main-content" tabIndex={-1} className="container">
      <p className="muted">{error ? `读取当前赛季失败：${error}` : "正在打开当前赛季…"}</p>
    </main>
  );
}

export function SeasonSchedulePage() {
  const params = useParams();
  const navigate = useNavigate();
  const rawId = Number(params.seasonId);
  const seasonId = Number.isInteger(rawId) && rawId > 0 ? rawId : 1;
  const [searchParams, setSearchParams] = useSearchParams();
  const narrow = useMediaQuery("(max-width: 1080px)");

  const [confirmReq, setConfirmReq] = useState<{ message: string; resolve: (v: boolean) => void } | null>(null);
  const ask = useCallback(
    (message: string) => new Promise<boolean>((resolve) => setConfirmReq({ message, resolve })),
    [],
  );
  const resolveConfirm = (ok: boolean) => {
    confirmReq?.resolve(ok);
    setConfirmReq(null);
  };

  const hook = useSeasonSchedule(seasonId, ask);
  const admin = useSeasonAdmin(seasonId);
  const {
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
    publishRevision,
    restoreRevision,
    setPin,
    clearPin,
    explain,
  } = hook;

  const [view, setView] = useState<"calendar" | "board">(searchParams.get("view") === "board" ? "board" : "calendar");
  const [rangeKey, setRangeKey] = useState<string>("11-20");
  const [compFilter, setCompFilter] = useState<"all" | "top" | "sub" | "cup">("all");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedInitialized, setSelectedInitialized] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [plansOpen, setPlansOpen] = useState(false);
  const [planChoice, setPlanChoice] = useState<string | null>(null);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [calendarEditorOpen, setCalendarEditorOpen] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ matchId: number; day: number; time: string; reason?: string; error?: string } | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockReason, setUnlockReason] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [notesExpanded, setNotesExpanded] = useState(false);
  const [segProposal, setSegProposal] = useState<{ segmentId: number; preview: PreviewDto; best: CandidateDto | null } | null>(null);
  const [pinTarget, setPinTarget] = useState<{ matchId: number; segmentId: number } | null>(null);
  const [explainTarget, setExplainTarget] = useState<number | null>(null);
  const [explainState, setExplainState] = useState<{ data: SeasonExplainDto | null; loading: boolean; error: string | null }>({
    data: null,
    loading: false,
    error: null,
  });
  const explainSeq = useRef(0);
  const toastTimer = useRef<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const workBusy = busy || localBusy;
  const settled = admin.current?.status === "settled";

  const confirmLeaveEditor = async (): Promise<boolean> => {
    if (!calendarEditorOpen || !editorDirty) return true;
    return ask("赛历有未保存修改，确定离开？");
  };
  const openRules = () => {
    void (async () => {
      setMsg(null);
      clearRuleImpact();
      if (!(await confirmLeaveEditor())) return;
      setEditorDirty(false);
      setCalendarEditorOpen(false);
      setRulesOpen(true);
    })();
  };

  useEffect(() => {
    if (!msg) return;
    setToast(msg);
    if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
    return () => {
      if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    };
  }, [msg]);

  useEffect(() => {
    setSelectedId(null);
    setSelectedInitialized(false);
    setView(searchParams.get("view") === "board" ? "board" : "calendar");
    setPlansOpen(false);
    setPlanChoice(null);
    setVersionsOpen(false);
    setLegacyOpen(false);
    setIssuesOpen(false);
    setRulesOpen(false);
    setCalendarEditorOpen(false);
    setEditorDirty(false);
    setSyncError(null);
    setEditing(null);
    setUnlockOpen(false);
    setUnlockReason("");
    setUnlockError(null);
    setNotesExpanded(false);
    setSegProposal(null);
    setPinTarget(null);
    setExplainTarget(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seasonId]);

  // 浏览器前进/后退或外部链接改了 ?segment= 时，同步抽屉选中。
  // 记录上一次已消费的 segment 参数：关闭抽屉会同时清空选中和参数，而路由更新走 transition，
  // 在参数尚未移除的中间渲染里若按旧参数重新选中，会把刚关上的抽屉又打开。
  const lastSegmentParam = useRef<string | null>(null);
  useEffect(() => {
    if (!overview || !selectedInitialized) return;
    const raw = searchParams.get("segment");
    if (raw === lastSegmentParam.current) return;
    lastSegmentParam.current = raw;
    if (raw == null) return;
    const id = Number(raw);
    if (!Number.isInteger(id) || selectedId === id) return;
    const seg = overview.segments.find((s) => s.id === id);
    if (!seg) return;
    setSelectedId(seg.id);
    setRangeKey(rangeForWeek(seg.week).key);
    setEditing(null);
    setUnlockOpen(false);
    setUnlockError(null);
    setNotesExpanded(false);
    setSegProposal(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, overview, selectedInitialized, selectedId]);

  useEffect(() => {
    if (!overview || selectedInitialized) return;
    const segParam = Number(searchParams.get("segment"));
    const exists = (id: number) => overview.segments.some((s) => s.id === id);
    if (Number.isInteger(segParam) && exists(segParam)) {
      const seg = overview.segments.find((s) => s.id === segParam)!;
      setSelectedId(seg.id);
      setRangeKey(rangeForWeek(seg.week).key);
      setSelectedInitialized(true);
      return;
    }
    if (narrow) {
      setSelectedId(null);
      setSelectedInitialized(true);
      return;
    }
    const mid = overview.segments.filter((s) => s.week >= 11 && s.week <= 20);
    const preferred =
      mid.find((s) => s.competition === "top" && s.week === 13) ??
      mid.find((s) => s.competition === "top") ??
      mid[0] ??
      overview.segments[0] ??
      null;
    setSelectedId(preferred?.id ?? null);
    if (preferred) setRangeKey(rangeForWeek(preferred.week).key);
    setSelectedInitialized(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overview, selectedInitialized, narrow]);

  const changeView = (next: "calendar" | "board") => {
    setView(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === "board") nextParams.set("view", "board");
    else nextParams.delete("view");
    setSearchParams(nextParams, { replace: true });
  };

  const selectSegment = (seg: SegmentDto) => {
    setSelectedId(seg.id);
    setEditing(null);
    setUnlockOpen(false);
    setUnlockReason("");
    setUnlockError(null);
    setNotesExpanded(false);
    setSegProposal(null);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("segment", String(seg.id));
    setSearchParams(nextParams, { replace: true });
  };
  const closeDrawer = () => {
    setSelectedId(null);
    setEditing(null);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("segment");
    setSearchParams(nextParams, { replace: true });
  };

  const selectedSeg = overview?.segments.find((s) => s.id === selectedId) ?? null;

  const violations = overview?.violations ?? [];
  const legacyFlags = useMemo(
    () => new Map(violations.map((v) => [v, isLegacyViolation(v)] as const)),
    [violations, overview],
  );
  const actionableViolations = violations.filter((v) => !legacyFlags.get(v));
  const legacyViolations = violations.filter((v) => legacyFlags.get(v));
  const hardTotal = actionableViolations.filter((v) => v.level === "hard").length;
  const softTotal = actionableViolations.filter((v) => v.level === "soft").length;
  const reportTotal = actionableViolations.filter((v) => v.level === "report").length;
  const legacyTotal = legacyViolations.length;

  const latestRevision = overview?.revisions[0] ?? null;
  const seasonNumber = overview ? seasonNumberFromName(overview.season.name, seasonId) : seasonId;
  const showPublish = !!latestRevision && latestRevision.status !== "published";
  const publishDisabled = workBusy || !latestRevision || hardTotal > 0 || latestRevision.assignmentCount === 0;
  const publishTitle = !latestRevision
    ? "还没有可公布的版本"
    : latestRevision.assignmentCount === 0
      ? "这个版本还没排任何场次"
      : hardTotal > 0
        ? `还有 ${hardTotal} 处时间冲突没解决`
        : "公布并锁定这个版本覆盖的窗口";

  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[1];
  const visibleSegments = useMemo(() => {
    if (!overview) return [];
    return overview.segments
      .filter((s) => s.week >= range.from && s.week <= range.to && (compFilter === "all" || s.competition === compFilter))
      .sort((a, b) => COMP_ORDER[a.competition] - COMP_ORDER[b.competition] || a.dayStart - b.dayStart || a.id - b.id);
  }, [overview, range.from, range.to, compFilter]);

  const weekHasLegacy = useMemo(() => {
    const set = new Set<number>();
    if (!overview) return set;
    for (const v of legacyViolations) {
      const segId = v.segmentId ?? overview.placements.find((p) => p.matchId === v.matchId)?.segmentId;
      const seg = overview.segments.find((s) => s.id === segId);
      if (seg) set.add(seg.week);
    }
    return set;
  }, [overview, legacyViolations]);

  const weekLocked = useMemo(() => {
    const set = new Set<number>();
    for (const s of overview?.segments ?? []) if (s.lockedAt) set.add(s.week);
    return set;
  }, [overview]);

  const segLegacyCount = (seg: SegmentDto) => legacyViolations.filter((v) => v.segmentId === seg.id).length;

  const rows = selectedSeg && overview ? rowsForSegment(overview, selectedSeg) : [];
  const segViolations =
    selectedSeg && overview
      ? violations
          .filter((v) => v.segmentId === selectedSeg.id)
          .sort((a, b) => {
            const rank: Record<string, number> = { hard: 0, soft: 1, report: 2 };
            return rank[a.level] - rank[b.level];
          })
      : [];
  const visibleNotes = notesExpanded ? segViolations : segViolations.slice(0, 2);

  const segRound = selectedSeg && overview ? segmentRoundDisplay(overview, selectedSeg) : null;
  const segFinished = rows.length > 0 && rows.every((r) => r.status !== "pending");
  const segLocked = !!selectedSeg?.lockedAt;
  const segUnplayable = rows.length > 0 ? rows.every((r) => !r.playable) : false;
  const segEditable = !!selectedSeg && !settled && !segFinished && !segLocked && !segUnplayable;
  const segHasNoSlots = !!selectedSeg && selectedSeg.pool != null && Object.values(selectedSeg.pool).every((list) => !list || list.length === 0);
  const segHasUnscheduled = rows.some((r) => r.day == null || r.time == null);

  const pins = overview?.pins ?? [];
  const segProposalIssues =
    segProposal?.best && selectedSeg
      ? scopedCandidateIssues(selectedSeg.id, rows, segProposal.best)
      : { hard: 0, soft: 0 };
  const segProposalBlockedByPool =
    !!segProposal && !!selectedSeg && segProposal.preview.blockedSegmentIds.includes(selectedSeg.id);

  const runDirect = async (fn: () => Promise<unknown>, note: string) => {
    setLocalBusy(true);
    setMsg(null);
    try {
      await fn();
      await refresh();
      setMsg(note);
      return true;
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "操作失败");
      return false;
    } finally {
      setLocalBusy(false);
    }
  };

  const saveEdit = async (seg: SegmentDto) => {
    if (!editing) return;
    const { matchId, day, time } = editing;
    const reason = (editing.reason ?? "").trim();
    if (!Number.isInteger(day) || day < 1 || day > 7) {
      setEditing({ ...editing, error: "请选择合法的星期" });
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(time)) {
      setEditing({ ...editing, error: "请选择开球时刻" });
      return;
    }
    setLocalBusy(true);
    setMsg(null);
    try {
      await api(`/api/admin/tournaments/${seg.tournamentId}/matches/${matchId}/kickoff`, {
        method: "PATCH",
        body: { week: seg.week, day, time, ...(reason ? { reason } : {}) },
      });
      setEditing(null);
      await refresh();
      setMsg(`已改期到 ${WD[day]} ${time}。`);
    } catch (e) {
      setEditing({ ...editing, error: e instanceof Error ? e.message : "改期失败" });
    } finally {
      setLocalBusy(false);
    }
  };

  const clearSegment = async (seg: SegmentDto) => {
    const ok = await ask(`清空「${segTitle(overview!, seg)}」里未开赛的时刻？已开赛的场次不受影响。`);
    if (!ok) return;
    await runDirect(
      () => api(`/api/admin/tournaments/${seg.tournamentId}/windows/${seg.id}/schedule`, { method: "DELETE" }),
      "已清空本段未开赛时刻。",
    );
  };

  const submitUnlock = async (seg: SegmentDto) => {
    const reason = unlockReason.trim();
    if (!reason) {
      setUnlockError("解锁理由必填");
      return;
    }
    setLocalBusy(true);
    setMsg(null);
    try {
      await api(`/api/admin/tournaments/${seg.tournamentId}/windows/${seg.id}/unlock`, {
        method: "POST",
        body: { reason },
      });
      setUnlockOpen(false);
      setUnlockReason("");
      setUnlockError(null);
      await refresh();
      setMsg("已解锁窗口。");
    } catch (e) {
      setUnlockError(e instanceof Error ? e.message : "解锁失败");
    } finally {
      setLocalBusy(false);
    }
  };

  const previewSegment = async (seg: SegmentDto) => {
    setLocalBusy(true);
    setMsg(null);
    try {
      const p = await api<PreviewDto>(`/api/admin/seasons/${seasonId}/schedule/preview`, {
        method: "POST",
        body: { segmentIds: [seg.id] },
        timeoutMs: 60_000,
      });
      const best = pickBest(p.candidates) ?? p.candidates[0] ?? null;
      setSegProposal({ segmentId: seg.id, preview: p, best });
      if (!best) setMsg("该段没有可排的场次（对手未定或没有时刻档）");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "生成提案失败");
    } finally {
      setLocalBusy(false);
    }
  };

  const openPlans = () => {
    setPlansOpen(true);
    setPlanChoice(null);
    void genPreview();
  };

  useEffect(() => {
    if (!plansOpen || !preview) return;
    setPlanChoice(pickBest(preview.candidates)?.key ?? preview.candidates[0]?.key ?? null);
  }, [plansOpen, preview]);

  const applySegmentProposal = async (seg: SegmentDto) => {
    if (!segProposal?.best) return;
    const done = await commitCandidate(segProposal.best, [seg.id]);
    if (done) setSegProposal(null);
  };

  const openPin = (matchId: number, segmentId: number) => {
    setMsg(null);
    setPinTarget({ matchId, segmentId });
  };

  const openExplain = async (matchId: number) => {
    setExplainTarget(matchId);
    setExplainState({ data: null, loading: true, error: null });
    const seq = ++explainSeq.current;
    try {
      const r = await explain(matchId);
      if (seq !== explainSeq.current) return;
      setExplainState({ data: r, loading: false, error: r ? null : "这场没有有效落点，没法解释。" });
    } catch (e) {
      if (seq !== explainSeq.current) return;
      setExplainState({ data: null, loading: false, error: e instanceof Error ? e.message : "解释失败" });
    }
  };

  const onSync = () => {
    setSyncError(null);
    void admin
      .sync()
      .then(async (r) => {
        if (r) setMsg(seasonSyncSummary(r));
        try {
          await refresh();
        } catch {
          setMsg((prev) => `${prev ?? "已同步"}；总览刷新失败，请手动重试`);
        }
        if (calendarEditorOpen) await admin.loadWindows();
      })
      .catch((e) => setSyncError(e instanceof Error ? e.message : "同步失败"));
  };

  const openCalendarEditor = () => {
    setMsg(null);
    setCalendarEditorOpen(true);
    void admin.loadWindows();
  };

  const editorSeason = admin.windows?.season ?? {
    id: seasonId,
    name: overview?.season.name ?? `赛季 ${seasonId}`,
    weeks: overview?.season.weeks ?? 31,
    status: admin.current?.status ?? ("preparing" as const),
  };
  const editorRows = useMemo(() => tournamentRows(overview), [overview]);
  const pinSeg = pinTarget ? overview?.segments.find((s) => s.id === pinTarget.segmentId) ?? null : null;
  const pinPlacement = pinTarget ? overview?.placements.find((p) => p.matchId === pinTarget.matchId) ?? null : null;

  const descTotals = useMemo(() => {
    if (!overview) return { matches: 0, segments: 0, locked: 0 };
    const locked = overview.segments.filter((s) => s.lockedAt).length;
    return { matches: overview.counts.matches, segments: overview.segments.length, locked };
  }, [overview]);

  if (loading && !overview) {
    return (
      <main id="main-content" tabIndex={-1} className="sp-page">
        <Sprite />
        <div className="page">
          <div className="crumbs"><span className="crumb-sep">赛季 / 正在加载…</span></div>
          <div className="page-head">
            <div>
              <p className="eyebrow">排期工作台</p>
              <h1>赛季排期</h1>
              <p className="lede">正在读取赛季总览与时刻池…</p>
            </div>
          </div>
          <div className="health" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (
              <div className="health-cell" key={i}><div className="health-label">&nbsp;</div><div className="health-val">—</div><div className="health-sub">&nbsp;</div></div>
            ))}
          </div>
          <section className="panel" style={{ padding: 28, textAlign: "center" }} aria-busy="true">
            <p className="muted">正在加载赛季排期…</p>
          </section>
        </div>
      </main>
    );
  }
  if (!overview) {
    return (
      <main id="main-content" tabIndex={-1} className="sp-page">
        <Sprite />
        <div className="page">
          <div className="crumbs"><span className="crumb-sep">赛季 / 赛季排期</span></div>
          <section className="panel" style={{ padding: 28 }}>
            <h2 style={{ fontFamily: "var(--font-display)", marginTop: 0 }}>赛季总览加载失败</h2>
            <p className="muted">{msg ?? "网络异常或服务暂时不可用，请稍后重试。"}</p>
            <button className="btn primary" type="button" onClick={() => void refresh()}>重试</button>
          </section>
        </div>
      </main>
    );
  }
  const segDrawerBody = selectedSeg && segRound ? (
    <>
              <div className="drawer-head">
                <div className="drawer-topline">
                  <span>第 {selectedSeg.week} 周 · {phaseOf(selectedSeg.week).name} · {WD[selectedSeg.dayStart]}{selectedSeg.dayStart !== selectedSeg.dayEnd ? `至${WD[selectedSeg.dayEnd]}` : ""}</span>
                  <button className="icon-btn" type="button" aria-label="关闭排期段详情" onClick={closeDrawer}><Icon name="x" /></button>
                </div>
                <h2>{segTitle(overview, selectedSeg)}</h2>
                <div className="drawer-tags">
                  {segLocked ? (
                    <span className="tag lock"><Icon name="lock" />已公布 · 锁定</span>
                  ) : segFinished ? (
                    <span className="tag finished"><Icon name="check" />已完赛 · {rows.length} 场</span>
                  ) : (
                    <span className="tag draft">待赛 · {overview.savedSegmentIds.includes(selectedSeg.id) ? "已保存" : "草稿"}</span>
                  )}
                  {segUnplayable && <span className="tag">对手未定</span>}
                  {rows.some((r) => r.stageId === 3) && <span className="tag">冲刺组 / 挑战组</span>}
                </div>
              </div>

              <div className="drawer-body">
                {(settled || segLocked || segFinished || segUnplayable) && (
                  <div className="drawer-sec" style={{ borderBottom: 0, paddingBottom: 6 }}>
                    {settled ? (
                      <div className="notice"><Icon name="lock" /><div>本赛季已结算，排期只读；不能再解锁、改期或重排。</div></div>
                    ) : segLocked ? (
                      <div className="notice lock"><Icon name="lock" /><div>本段已公布并锁定，不能直接重排。若要调整，需要解锁并填写理由，解锁记录会进审计。</div></div>
                    ) : segFinished ? (
                      <div className="notice"><Icon name="info" /><div>本段已完赛，仅供查看与回溯；历史遗留提示仍会展示，但不再阻塞提交与公布。</div></div>
                    ) : (
                      <div className="notice tbd"><Icon name="info" /><div>淘汰赛对阵未定：本段场次暂不可排期，等上一轮结果确定后再补齐时刻。</div></div>
                    )}
                  </div>
                )}

                <div className="drawer-sec">
                  <div className="sec-head">
                    <h3>比赛安排</h3>
                    <span>{rows.length} 场</span>
                  </div>
                  {rows.length === 0 ? (
                    <p className="quiet">这个排期段还没有场次。</p>
                  ) : (
                    (() => {
                      const dayBuckets = new Map<number | null, Row[]>();
                      for (const r of rows) {
                        const list = dayBuckets.get(r.day) ?? [];
                        list.push(r);
                        dayBuckets.set(r.day, list);
                      }
                      const days = [...dayBuckets.keys()].sort((a, b) => (a ?? 99) - (b ?? 99));
                      return days.map((day) => {
                        const list = (dayBuckets.get(day) ?? [])
                          .slice()
                          .sort((a, b) => String(a.time ?? "").localeCompare(String(b.time ?? "")) || a.slot - b.slot);
                        const dayGroups = new Map<string, Row[]>();
                        for (const r of list) {
                          const key = groupLabel(selectedSeg, r.stageId) ?? "未分组";
                          const bucket = dayGroups.get(key) ?? [];
                          bucket.push(r);
                          dayGroups.set(key, bucket);
                        }
                        const showGroups = [...dayGroups.keys()].some((k) => k !== "未分组") || dayGroups.size > 1;
                        const renderRow = (row: Row) => {
                          const pin = pins.find((p) => p.matchId === row.matchId);
                          const pinned = !!pin;
                          const pinTitle = pin
                            ? `第 ${selectedSeg.week} 周 · ${WD[pin.day] ?? `第${pin.day}天`} ${pin.time}${pin.note ? ` · 备注：${pin.note}` : ""}`
                            : "";
                          const invalid =
                            row.time != null &&
                            row.day != null &&
                            selectedSeg.pool &&
                            !poolTimes(selectedSeg, row.day).includes(row.time);
                          const canEditRow = segEditable && row.status === "pending" && row.playable;
                          const isEditing = editing?.matchId === row.matchId;
                          const showScore = row.scoreHome != null && row.scoreAway != null;
                          const times = editing && editing.matchId === row.matchId ? poolTimes(selectedSeg, editing.day) : [];
                          const pending = row.status === "pending";
                          const pinDisabledReason = !row.playable
                            ? "场次没有双方球队"
                            : segLocked
                              ? "已公布，不能钉住"
                              : segHasNoSlots
                                ? "该阶段没有可开球档位"
                                : !segEditable
                                  ? "本段只读，不能钉住"
                                  : null;
                          const unpinDisabledReason = segLocked
                            ? "已公布，不能取消钉子"
                            : !segEditable
                              ? "本段只读，不能取消钉子"
                              : null;
                          return (
                            <div key={row.matchId}>
                              <div className={`match-row${!row.playable ? " tbd" : ""}`} data-match-id={row.matchId}>
                                <span className={`m-time${invalid ? " invalid" : ""}${row.time == null ? " empty" : ""}`}>
                                  {invalid && <Icon name="alert" />}
                                  {row.time ?? "未排"}
                                </span>
                                <span className="m-home">{row.homeTeamName ?? "待定"}</span>
                                <span className={`m-score${showScore ? "" : " vs"}`}>
                                  {showScore ? <>{row.scoreHome}<span>:</span>{row.scoreAway}</> : "vs"}
                                </span>
                                <span className="m-away">{row.awayTeamName ?? "待定"}</span>
                                <span className="m-act">
                                  {canEditRow && (
                                    <button
                                      className="link-btn"
                                      type="button"
                                      onClick={() => {
                                        const d = row.day ?? selectedSeg.dayStart;
                                        const ts = poolTimes(selectedSeg, d);
                                        setEditing({
                                          matchId: row.matchId,
                                          day: d,
                                          time: row.time ?? ts[0] ?? "",
                                          reason: row.override ? "" : row.reason ?? "",
                                        });
                                      }}
                                    >
                                      改期
                                    </button>
                                  )}
                                  {pin && !row.override && (
                                    <span className="tag pin" title={pinTitle}>已钉住</span>
                                  )}
                                  {pin && row.override && (
                                    <span className="tag warn" title="该场次已越窗改期，钉子不参与求解">钉子未生效</span>
                                  )}
                                  {pending && row.override && <span className="tbd" title="改期不可钉">改期不可钉</span>}
                                  {pending && !row.override && !pinned && (
                                    <button
                                      className="link-btn"
                                      type="button"
                                      disabled={!!pinDisabledReason}
                                      title={pinDisabledReason ?? undefined}
                                      onClick={() => openPin(row.matchId, selectedSeg.id)}
                                    >
                                      钉住
                                    </button>
                                  )}
                                  {pending && pinned && (
                                    <button
                                      className="link-btn"
                                      type="button"
                                      disabled={!!unpinDisabledReason}
                                      title={unpinDisabledReason ?? pinTitle}
                                      onClick={() => void clearPin(row.matchId)}
                                    >
                                      取消钉住
                                    </button>
                                  )}
                                  {(pending || row.override) &&
                                    ((pending && row.day != null && row.time != null) || row.override) && (
                                    <button
                                      className="link-btn"
                                      type="button"
                                      disabled={row.override || !row.playable}
                                      title={
                                        row.override
                                          ? "改期场次按窗口落位解释，暂不支持"
                                          : !row.playable
                                            ? "场次没有双方球队"
                                            : undefined
                                      }
                                      onClick={() => void openExplain(row.matchId)}
                                    >
                                      解释
                                    </button>
                                  )}
                                  {!row.playable && <span className="tbd">待定</span>}
                                </span>
                              </div>
                              {isEditing && editing && (
                                <div className="edit-panel">
                                  <label>
                                    日期
                                    <select
                                      aria-label="日期"
                                      value={editing.day}
                                      onChange={(e) => {
                                        const day = Number(e.target.value);
                                        const ts = poolTimes(selectedSeg, day);
                                        setEditing({
                                          ...editing,
                                          day,
                                          time: ts.includes(editing.time) ? editing.time : ts[0] ?? "",
                                          error: undefined,
                                        });
                                      }}
                                    >
                                      {Array.from({ length: selectedSeg.dayEnd - selectedSeg.dayStart + 1 }, (_, i) => selectedSeg.dayStart + i).map((d) => (
                                        <option key={d} value={d}>{WD[d]}</option>
                                      ))}
                                    </select>
                                  </label>
                                  <label>
                                    时刻
                                    {selectedSeg.pool == null ? (
                                      <input
                                        aria-label="时刻"
                                        value={editing.time}
                                        onChange={(e) => setEditing({ ...editing, time: e.target.value, error: undefined })}
                                        placeholder="HH:MM"
                                        style={{ width: 64 }}
                                      />
                                    ) : (
                                      <select
                                        aria-label="时刻"
                                        value={editing.time}
                                        onChange={(e) => setEditing({ ...editing, time: e.target.value, error: undefined })}
                                      >
                                        {times.length === 0 && <option value="">当天无可用档位</option>}
                                        {times.map((t) => <option key={t} value={t}>{t}</option>)}
                                      </select>
                                    )}
                                  </label>
                                  <label>
                                    理由
                                    <input
                                      aria-label="改期理由"
                                      value={editing.reason ?? ""}
                                      onChange={(e) => setEditing({ ...editing, reason: e.target.value, error: undefined })}
                                      placeholder="越窗/冲突时必填"
                                      style={{ width: 130 }}
                                    />
                                  </label>
                                  <span className="spacer" />
                                  <button className="btn sm" type="button" onClick={() => setEditing(null)} disabled={workBusy}>取消</button>
                                  <button className="btn sm primary" type="button" onClick={() => void saveEdit(selectedSeg)} disabled={workBusy || !editing.time}>保存</button>
                                  {editing.error && <p className="form-err" role="alert" style={{ width: "100%", margin: 0 }}>{editing.error}</p>}
                                  <p className="edit-hint">只列出该日可用档位，避免手输产生非法时刻；越窗或整季冲突时需填写理由。</p>
                                </div>
                              )}
                            </div>
                          );
                        };
                        return (
                          <div className="day-block" key={day ?? "none"}>
                            <div className="day-head-row">
                              <strong>{day == null ? "未排时间" : WD[day]}</strong>
                              <span>{list.length} 场</span>
                            </div>
                            {showGroups ? (
                              [...dayGroups.entries()].map(([g, gi]) => (
                                <div key={g}>
                                  <div className="group-label">{g}<span>{gi.length} 场</span></div>
                                  {gi.map(renderRow)}
                                </div>
                              ))
                            ) : (
                              list.map(renderRow)
                            )}
                          </div>
                        );
                      });
                    })()
                  )}
                </div>

                <div className="drawer-sec">
                  <div className="sec-head">
                    <h3>告警与提示</h3>
                    <span>{segViolations.length} 条</span>
                  </div>
                  {segViolations.length === 0 ? (
                    <p className="quiet">这一段没有时间冲突或提示。</p>
                  ) : (
                    <div className="notes">
                      {visibleNotes.map((v, idx) => {
                        const legacy = !!legacyFlags.get(v);
                        const iconName = v.level === "report" ? "info" : "alert";
                        return (
                          <div className={`note ${v.level}`} key={`${v.matchId}-${v.teamId ?? 0}-${v.day ?? 0}-${v.time ?? ""}-${idx}`}>
                            <Icon name={iconName} />
                            <div>
                              <div className="note-sub">
                                <span>{violationSubject(overview, v)}</span>
                                {legacy && <span className="pill-legacy">遗留</span>}
                              </div>
                              <span>{violationText(v, overview)}</span>
                            </div>
                          </div>
                        );
                      })}
                      {segViolations.length > 2 && (
                        <button className="link-btn notes-more" type="button" onClick={() => setNotesExpanded((x) => !x)}>
                          {notesExpanded ? "收起提示" : `展开全部 ${segViolations.length} 条`}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {segProposal && segProposal.segmentId === selectedSeg.id && (
                  <div className="proposal-box">
                    {segProposal.best ? (
                      <>
                        <p>
                          本段提案：方案 {segProposal.best.key}（本段硬 {segProposalIssues.hard} / 软 {segProposalIssues.soft}
                          {segProposal.best.unplacedMatchIds.length > 0 ? ` / 未落档 ${segProposal.best.unplacedMatchIds.length} 场` : ""}
                          ）{segProposal.best.unplacedMatchIds.length > 0
                            ? "；还有场次没落档，先补齐池子或调整窗口。"
                            : segProposalBlockedByPool
                              ? "；本段缺少时刻池，先补池子。"
                              : "。只动这一段，已开赛/已公布的场不动；别段的冲突不影响本段提交。"}
                        </p>
                        <div className="pb-actions">
                          <button
                            className="btn sm primary"
                            type="button"
                            disabled={
                              workBusy ||
                              segProposal.best.unplacedMatchIds.length > 0 ||
                              segProposalBlockedByPool ||
                              segProposalIssues.hard > 0
                            }
                            title={
                              segProposalIssues.hard > 0
                                ? "本段方案仍有硬冲突，提交会被拒"
                                : segProposalBlockedByPool
                                  ? "本段缺少时刻池，先补池子"
                                  : undefined
                            }
                            onClick={() => void applySegmentProposal(selectedSeg)}
                          >
                            应用这套
                          </button>
                          <button className="btn sm" type="button" onClick={() => setSegProposal(null)} disabled={workBusy}>放弃</button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p>该段没有可排的场次（对手未定或没有时刻档）。</p>
                        <div className="pb-actions">
                          <button className="btn sm" type="button" onClick={() => setSegProposal(null)}>知道了</button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="drawer-foot">
                {settled ? (
                  <p className="foot-note" style={{ margin: 0 }}>本赛季已结算，排期只读，不能再改期、解锁或重排。</p>
                ) : segLocked ? (
                  !unlockOpen ? (
                    <>
                      <p className="foot-note">本段已锁定。需要调整时刻？先解锁并填写理由。</p>
                      <button className="btn sm" type="button" onClick={() => setUnlockOpen(true)} disabled={workBusy}>申请解锁本段</button>
                    </>
                  ) : (
                    <div className="unlock-form">
                      <label className="form-label" htmlFor="sp-unlock-reason">解锁理由（必填）</label>
                      <textarea
                        id="sp-unlock-reason"
                        value={unlockReason}
                        onChange={(e) => {
                          setUnlockReason(e.target.value);
                          setUnlockError(null);
                        }}
                        placeholder="例如：第 13 轮延后一周，需要重排本段时刻"
                        aria-invalid={!!unlockError}
                      />
                      {unlockError && <p className="form-err" role="alert" style={{ margin: 0 }}>{unlockError}</p>}
                      <div className="uf-actions">
                        <button className="btn sm" type="button" onClick={() => { setUnlockOpen(false); setUnlockError(null); }} disabled={workBusy}>取消</button>
                        <button className="btn sm primary" type="button" onClick={() => void submitUnlock(selectedSeg)} disabled={workBusy}>确认解锁</button>
                      </div>
                    </div>
                  )
                ) : segEditable ? (
                  <>
                    <p className="foot-note">生成提案只重排本段未开赛的场次，不改变已锁定的窗口。</p>
                    <button className="btn sm primary" type="button" onClick={() => void previewSegment(selectedSeg)} disabled={workBusy}>
                      <Icon name="plus" />{segProposal && segProposal.segmentId === selectedSeg.id ? "重新生成本段提案" : "生成本段提案"}
                    </button>
                    <button
                      className="btn sm danger"
                      type="button"
                      onClick={() => void clearSegment(selectedSeg)}
                      disabled={workBusy || !rows.some((r) => r.day != null || r.time != null)}
                      title={rows.some((r) => r.day != null || r.time != null) ? undefined : "本段还没有已排时刻"}
                    >
                      清空时刻
                    </button>
                    {segHasUnscheduled && <p className="foot-note">还有场次没有时刻，可手动改期或生成提案补齐。</p>}
                  </>
                ) : (
                  <p className="foot-note" style={{ margin: 0 }}>
                    {segFinished ? "本段已完赛，只读查看；历史遗留提示不影响公布。" : "本段暂不可排期（对手未定），等对阵确定后再补齐时刻。"}
                  </p>
                )}
              </div>
    </>
  ) : null;

  const headerUI = (
    <>
    <nav className="crumbs" aria-label="面包屑">
      <Link to="/admin">管理台</Link>
      <span className="crumb-sep">/</span>
      <Link to="/admin/seasons">赛季</Link>
      <span className="crumb-sep">/</span>
      <strong>{overview.season.name}</strong>
      <span className="crumb-sep">/</span>
      <span>赛季排期</span>
    </nav>

    <header className="page-head">
      <div>
        <p className="eyebrow">排期工作台</p>
        <h1>赛季排期</h1>
        <p className="lede">
          {overview.segments.length === 0
            ? `${overview.season.name} 还没有轮次安排，先去赛历里创建窗口。`
            : `把 ${overview.season.weeks} 周、${editorRows.length} 项赛事、${descTotals.matches} 场比赛放进同一张赛历：先体检，再生成，最后公布。`}
        </p>
      </div>
      <div className="head-side">
        <div className="status-row">
          {latestRevision ? (
            <span className={`status-pill${latestRevision.status === "published" ? "" : " draft"}`}>
              <span className="dot" />
              {revisionStatusText(latestRevision.status)} · 第 {latestRevision.revision} 版
            </span>
          ) : (
            <span className="status-pill draft"><span className="dot" />草稿 · 尚未保存版本</span>
          )}
          <span className="status-meta">SEASON {seasonNumber}</span>
        </div>
        <div className="head-actions">
          {!settled && (
            <button className="btn" type="button" onClick={openCalendarEditor} disabled={workBusy}>编辑赛历</button>
          )}
          <button className="btn" type="button" onClick={openRules}>规则与约束</button>
          <button className="btn" type="button" onClick={() => setVersionsOpen(true)}>版本记录 {overview.revisions.length}</button>
          <button className="btn" type="button" onClick={() => window.print()}><Icon name="print" />导出赛历图</button>
          <button className="btn" type="button" onClick={openPlans} disabled={workBusy}><Icon name="plus" />生成新排法</button>
          {showPublish && (
            <button
              className="btn primary"
              type="button"
              disabled={publishDisabled}
              title={publishTitle}
              onClick={() => latestRevision && void publishRevision(latestRevision)}
            >
              公布第 {latestRevision.revision} 版
            </button>
          )}
        </div>
      </div>
    </header>

    <SeasonStatusBar
      current={admin.current}
      seasons={admin.seasons}
      onSelect={(id) => {
        void (async () => {
          if (!(await confirmLeaveEditor())) return;
          setEditorDirty(false);
          navigate(`/admin/seasons/${id}/schedule`);
        })();
      }}
      onSync={onSync}
      syncing={admin.syncing}
      error={syncError}
    />


    </>
  );


  const noSegments = overview.segments.length === 0;
  const activeWeek = selectedSeg?.week ?? range.from;
  const weeks = Array.from({ length: overview.season.weeks }, (_, i) => i + 1);
  const byWeek = new Map<number, SegmentDto[]>();
  for (const seg of visibleSegments) {
    const list = byWeek.get(seg.week) ?? [];
    list.push(seg);
    byWeek.set(seg.week, list);
  }

  return (
    <main id="main-content" tabIndex={-1} className="sp-page">
      <Sprite />
      <div className="page">
        {headerUI}

        {noSegments ? (
          <section className="panel" style={{ padding: 28 }}>
            <h2 style={{ fontFamily: "var(--font-display)", marginTop: 0 }}>本赛季还没有轮次安排</h2>
            <p className="muted">先在赛季赛事里建立轮次窗口，再回来排期。</p>
            <Link className="btn primary" to="/admin/seasons">去赛季列表</Link>
          </section>
        ) : (
          <>
        <section className="health" aria-label="排期体检摘要">
          <div className={`health-cell${hardTotal === 0 ? " ok" : ""}`}>
            <div className="health-label"><Icon name={hardTotal === 0 ? "check" : "alert"} />待解决硬冲突</div>
            <div className="health-val">{hardTotal}<small>处</small></div>
            <div className="health-sub">{hardTotal === 0 ? "提交与公布不被阻塞" : "提交与公布前需要先解决"}</div>
            {actionableViolations.length > 0 && (
              <button className="health-link" type="button" onClick={() => setIssuesOpen(true)}>查看明细</button>
            )}
          </div>
          <div className={`health-cell${softTotal === 0 ? " ok" : ""}`}>
            <div className="health-label"><Icon name={softTotal === 0 ? "check" : "alert"} />待处理软建议</div>
            <div className="health-val">{softTotal}<small>处</small></div>
            <div className="health-sub">64 小时内非两连主提示</div>
          </div>
          <div className="health-cell legacy">
            <div className="health-label"><Icon name="clock" />历史遗留</div>
            <div className="health-val">
              {legacyTotal} <small>处</small>
              {legacyTotal > 0 && (
                <button className="health-link" type="button" onClick={() => setLegacyOpen(true)}>查看明细</button>
              )}
            </div>
            <div className="health-sub">{legacyTotal === 0 ? "没有已完赛的历史冲突" : "已完赛场次，不再阻塞公布"}</div>
          </div>
          <div className="health-cell">
            <div className="health-label"><Icon name="cal" />已排场次</div>
            <div className="health-val">
              {overview.counts.scheduled} <small>/ {overview.counts.matches} 场</small>
            </div>
            <div className="health-sub">{descTotals.segments} 个排期段 · {descTotals.locked} 个窗口已锁定</div>
          </div>
        </section>

        {reportTotal > 0 && (
          <p className="muted" style={{ margin: "0 0 12px" }} role="status">
            另有 {reportTotal} 条备用报告（≥72 小时提示），不阻塞提交与公布。
          </p>
        )}

        <section className="ruler-card" aria-label="赛季周次导航">
          <div className="ruler-title">
            <strong>赛季周次</strong>
            <span>点周次跳到对应周段</span>
          </div>
          <div className="ruler-scroll">
            <div className="ruler">
              {weeks.map((w) => {
                const ph = phaseOf(w);
                return (
                  <button
                    key={w}
                    type="button"
                    className={`week-btn ${ph.tone}${weekHasLegacy.has(w) ? " has-legacy" : ""}${weekLocked.has(w) ? " locked" : ""}`}
                    aria-pressed={activeWeek === w}
                    aria-label={`第 ${w} 周 ${ph.name}${weekLocked.has(w) ? " 已锁定" : ""}`}
                    onClick={() => {
                      setRangeKey(rangeForWeek(w).key);
                      const first = overview.segments
                        .filter((s) => s.week === w)
                        .sort((a, b) => COMP_ORDER[a.competition] - COMP_ORDER[b.competition] || a.dayStart - b.dayStart)[0];
                      if (first) selectSegment(first);
                    }}
                  >
                    <span>{w}</span>
                    {weekHasLegacy.has(w) && <span className="legacy-dot" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="ruler-legend" aria-label="图例">
            <span className="rleg"><i className="sw-summer" />夏季</span>
            <span className="rleg"><i className="sw-winter" />冬季</span>
            <span className="rleg"><i className="sw-dot" />遗留</span>
            <span className="rleg"><i className="sw-lock" />锁定</span>
          </div>
        </section>

        <div className={`workspace${selectedSeg ? "" : " drawer-closed"}`}>
          <section className="panel" aria-label="赛历工作区">
            <div className="cal-toolbar">
              <div className="cal-title">
                <h2>赛季赛历</h2>
                <span>{`第 ${range.from}–${range.to} 周 · ${range.to - range.from + 1} 周`}</span>
              </div>
              <div className="toolbar-right">
                <div className="seg-control" role="group" aria-label="视图">
                  <button type="button" aria-pressed={view === "calendar"} onClick={() => changeView("calendar")}><Icon name="cal" />赛历</button>
                  <button type="button" aria-pressed={view === "board"} onClick={() => changeView("board")}><Icon name="list" />宽屏总览</button>
                </div>
                <label className="field-select">
                  <span className="sr-only">赛事筛选</span>
                  <select value={compFilter} onChange={(e) => setCompFilter(e.target.value as typeof compFilter)}>
                    <option value="all">全部赛事</option>
                    <option value="top">顶级联赛</option>
                    <option value="sub">次级联赛</option>
                    <option value="cup">冠军杯</option>
                  </select>
                </label>
              </div>
            </div>

            <div className="range-bar">
              <div className="range-tabs" role="tablist" aria-label="周段范围">
                {RANGES.map((r) => (
                  <button
                    key={r.key}
                    type="button"
                    role="tab"
                    className="range-tab"
                    aria-selected={range.key === r.key}
                    onClick={() => setRangeKey(r.key)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
              <div className="cal-legend" aria-label="赛事图例">
                <span className="cl"><i className="c-top" />顶级</span>
                <span className="cl"><i className="c-sub" />次级</span>
                <span className="cl"><i className="c-cup" />冠军杯</span>
                <span className="cl"><i className="c-lock" />锁定</span>
                <span className="cl"><i className="c-legacy" />遗留</span>
              </div>
            </div>

            {view === "calendar" ? (
              <div className="cal-scroll">
                <div className="cal-grid">
                  <div className="day-head">
                    <span className="dh-week">周次</span>
                    {["周一", "周二", "周三", "周四", "周五", "周六", "周日"].map((d) => (
                      <span className="dh-day" key={d}>{d}</span>
                    ))}
                  </div>
                  {Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i).map((w) => {
                    const ph = phaseOf(w);
                    const segs = (byWeek.get(w) ?? [])
                      .slice()
                      .sort((a, b) => COMP_ORDER[a.competition] - COMP_ORDER[b.competition] || a.dayStart - b.dayStart || a.id - b.id);
                    return (
                      <div className={`week-row${activeWeek === w ? " selected-week" : ""}`} data-week={w} key={w}>
                        <div className="week-label">
                          <span className="wl-num">第 {w} 周</span>
                          <span className="wl-phase">{ph.name}</span>
                        </div>
                        <div className="week-grid">
                          {segs.length === 0 ? (
                            <div className="week-empty">本周没有排期段</div>
                          ) : (
                            segs.map((seg, idx) => {
                              const legacyN = segLegacyCount(seg);
                              const locked = !!seg.lockedAt;
                              return (
                                <div key={seg.id} style={{ gridColumn: `${seg.dayStart} / ${seg.dayEnd + 1}`, gridRow: idx + 1, minWidth: 0 }}>
                                  <button
                                    type="button"
                                    className={`seg-tile comp-${seg.competition}${locked ? " locked" : ""}`}
                                    data-seg={seg.id}
                                    aria-pressed={selectedId === seg.id}
                                    title={`${segTitle(overview, seg)}${locked ? "（已锁定）" : ""}`}
                                    onClick={() => selectSegment(seg)}
                                  >
                                    <span className="t-top">
                                      <span className="t-comp">{COMP_SHORT[seg.competition]}</span>
                                      <span className="t-name">{segShortRound(overview, seg)}</span>
                                      {locked && <Icon name="lock" />}
                                    </span>
                                    <span className="t-bottom">
                                      <span className="t-mono">{seg.matchCount} 场 · 周{WD[seg.dayStart]}{seg.dayStart !== seg.dayEnd ? `–${WD[seg.dayEnd]}` : ""}</span>
                                      {legacyN > 0 && <span className="t-flag"><Icon name="alert" />遗留</span>}
                                    </span>
                                  </button>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="board-panel">
                <p className="board-hint">
                  宽屏总览：一屏对照赛事与周次，点任意排期段在右侧查看详情与操作。
                  <button className="link-btn" type="button" style={{ marginLeft: 8 }} onClick={() => changeView("calendar")}>切回赛历</button>
                </p>
                <div className="board-scroll">
                  <div
                    className="board-grid"
                    style={{ gridTemplateColumns: `104px repeat(${range.to - range.from + 1}, minmax(146px, 1fr))` }}
                  >
                    <div className="b-head b-week">赛事 / 周次</div>
                    {Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i).map((w) => (
                      <div className="b-head b-week" key={w}>
                        第 {w} 周
                        <span style={{ display: "block", fontWeight: 400, color: "var(--muted)", fontFamily: "var(--font-sans)", letterSpacing: 0 }}>{phaseOf(w).name}</span>
                      </div>
                    ))}
                    {(["top", "sub", "cup"] as const)
                      .filter((c) => compFilter === "all" || compFilter === c)
                      .map((comp) => {
                        const color = comp === "top" ? "#0e7a46" : comp === "sub" ? "#3f6b8a" : "#a5731f";
                        return (
                          <div key={comp} style={{ display: "contents" }}>
                            <div className="b-row-label"><i style={{ background: color }} />{COMP_LABEL[comp]}</div>
                            {Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i).map((w) => {
                              const segs = (byWeek.get(w) ?? []).filter((s) => s.competition === comp);
                              return (
                                <div className={`b-cell${segs.length === 0 ? " b-empty-cell" : ""}`} key={`${comp}-${w}`}>
                                  {segs.length === 0 ? (
                                    <span className="b-none">—</span>
                                  ) : (
                                    segs.map((seg) => {
                                      const legacyN = segLegacyCount(seg);
                                      const locked = !!seg.lockedAt;
                                      return (
                                        <button
                                          key={seg.id}
                                          type="button"
                                          className={`seg-tile comp-${seg.competition}${locked ? " locked" : ""}`}
                                          data-seg={seg.id}
                                          aria-pressed={selectedId === seg.id}
                                          title={`${segTitle(overview, seg)}${locked ? "（已锁定）" : ""}`}
                                          onClick={() => selectSegment(seg)}
                                        >
                                          <span className="t-top">
                                            <span className="t-comp">{COMP_SHORT[seg.competition]}</span>
                                            <span className="t-name">{segShortRound(overview, seg)}</span>
                                            {locked && <Icon name="lock" />}
                                          </span>
                                          <span className="t-bottom">
                                            <span className="t-mono">{seg.matchCount} 场 · 周{WD[seg.dayStart]}{seg.dayStart !== seg.dayEnd ? `–${WD[seg.dayEnd]}` : ""}</span>
                                            {legacyN > 0 && <span className="t-flag"><Icon name="alert" />遗留</span>}
                                          </span>
                                        </button>
                                      );
                                    })
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        );
                      })}
                  </div>
                </div>
              </div>
            )}
          </section>

          {!narrow && segDrawerBody && (
            <aside className="seg-drawer" aria-label="排期段详情">
              {segDrawerBody}
            </aside>
          )}
        </div>

          </>
        )}

        <p className="page-foot">排期工作台 · {overview.season.name} · 数据以服务端返回为准</p>

        {narrow && segDrawerBody && (
          <Modal
            label="排期段详情"
            scopeClassName="sp-page"
            layerClassName="drawer-layer"
            backdropClassName="drawer-backdrop show"
            dialogClassName="seg-drawer modal-open"
            closeOnEsc
            closeOnBackdrop
            onRequestClose={closeDrawer}
            initialFocus="panel"
          >
            {segDrawerBody}
          </Modal>
        )}

        {confirmReq && (
          <Modal
            labelledBy="sp-confirm-title"
            scopeClassName="sp-page"
            layerClassName="modal confirm"
            backdropClassName="modal-backdrop"
            dialogClassName="modal-dialog narrow"
            closeOnEsc
            closeOnBackdrop
            onRequestClose={() => resolveConfirm(false)}
          >
            <div className="modal-head">
              <div><h2 id="sp-confirm-title">确认操作</h2></div>
            </div>
            <div className="modal-body">
              <p className="confirm-text">{confirmReq.message}</p>
            </div>
            <div className="modal-foot">
              <button className="btn" type="button" onClick={() => resolveConfirm(false)}>取消</button>
              <button className="btn primary" type="button" onClick={() => resolveConfirm(true)}>确认</button>
            </div>
          </Modal>
        )}

        <SeasonRulesDrawer
          open={rulesOpen}
          rules={overview.rules}
          busy={workBusy}
          impact={ruleImpact}
          message={msg}
          onClose={() => setRulesOpen(false)}
          onPreview={(next) => void previewRules(next)}
          onSave={(next) => void saveRules(next)}
          onClearImpact={clearRuleImpact}
        />

        {issuesOpen && (
          <Modal
            labelledBy="sp-issues-title"
            scopeClassName="sp-page"
            layerClassName="modal"
            backdropClassName="modal-backdrop"
            dialogClassName="modal-dialog mid"
            closeOnEsc
            closeOnBackdrop
            onRequestClose={() => setIssuesOpen(false)}
          >
            <div className="modal-head">
                <div>
                  <h2 id="sp-issues-title">待解决告警 · {actionableViolations.length} 处</h2>
                  <p>包含还没挂到任何排期段的场次或容量提示；这些告警会阻塞提交与公布。</p>
                </div>
                <button className="icon-btn" type="button" aria-label="关闭待解决告警" onClick={() => setIssuesOpen(false)}><Icon name="x" /></button>
              </div>
              <div className="modal-body">
                {actionableViolations.length === 0 ? (
                  <p className="quiet">没有待解决告警。</p>
                ) : (
                  <div className="legacy-list">
                    {actionableViolations.map((v, i) => {
                      const segId = v.segmentId ?? overview.placements.find((p) => p.matchId === v.matchId)?.segmentId ?? null;
                      const seg = segId != null ? overview.segments.find((s) => s.id === segId) ?? null : null;
                      const segLabel = v.segmentLabel ?? (seg ? segTitle(overview, seg) : "未挂到任何排期段（无窗口映射）");
                      return (
                        <div className="legacy-row" key={`${v.matchId}-${v.teamId ?? 0}-${i}`}>
                          <span className={`lvl ${v.level === "hard" ? "lvl-hard" : "lvl-report"}`}>
                            {v.level === "hard" ? "硬冲突" : v.level === "soft" ? "软建议" : "备用报告"}
                          </span>
                          <div className="txt">
                            <b>{segLabel}</b>
                            <span> · {violationSubject(overview, v)}：{violationText(v, overview)}</span>
                            {seg && (
                              <button
                                className="link-btn"
                                type="button"
                                style={{ marginLeft: 8 }}
                                onClick={() => {
                                  setIssuesOpen(false);
                                  setRangeKey(rangeForWeek(seg.week).key);
                                  selectSegment(seg);
                                }}
                              >
                                看这一段
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <p className="legacy-note">
                  共 {actionableViolations.length} 条：硬冲突 {hardTotal} · 软建议 {softTotal} · 备用报告 {reportTotal}。
                  未挂段告警先检查赛事窗口/阶段映射是否齐全。
                </p>
              </div>
              <div className="modal-foot">
                <button className="btn" type="button" onClick={() => setIssuesOpen(false)}>关闭</button>
              </div>
          </Modal>
        )}

        {legacyOpen && (
          <Modal
            labelledBy="sp-legacy-title"
            scopeClassName="sp-page"
            layerClassName="modal"
            backdropClassName="modal-backdrop"
            dialogClassName="modal-dialog mid"
            closeOnEsc
            closeOnBackdrop
            onRequestClose={() => setLegacyOpen(false)}
          >
            <div className="modal-head">
                <div>
                  <h2 id="sp-legacy-title">历史遗留 · {legacyTotal} 处</h2>
                  <p>这些提示来自已完赛的场次，不会再被改动，因此只展示、不阻塞提交与公布。</p>
                </div>
                <button className="icon-btn" type="button" aria-label="关闭历史遗留明细" onClick={() => setLegacyOpen(false)}><Icon name="x" /></button>
              </div>
              <div className="modal-body">
                {legacyViolations.length === 0 ? (
                  <p className="quiet">没有历史遗留提示。</p>
                ) : (
                  <div className="legacy-list">
                    {legacyViolations.map((v, i) => {
                      const seg = overview.segments.find((s) => s.id === v.segmentId);
                      const segLabel = v.segmentLabel ?? (seg ? segTitle(overview, seg) : "");
                      return (
                        <div className="legacy-row" key={`${v.matchId}-${i}`}>
                          <span className={`lvl ${v.level === "hard" ? "lvl-hard" : "lvl-report"}`}>
                            {v.level === "hard" ? "遗留硬冲突" : v.level === "soft" ? "遗留软建议" : "备用报告"}
                          </span>
                          <div className="txt">
                            <b>{segLabel}</b>
                            <span> · {violationSubject(overview, v)}：{violationText(v, overview)}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                <p className="legacy-note">
                  共 {legacyTotal} 条：硬冲突 {legacyViolations.filter((v) => v.level === "hard").length} · 软建议{" "}
                  {legacyViolations.filter((v) => v.level === "soft").length} · 备用报告{" "}
                  {legacyViolations.filter((v) => v.level === "report").length}。如需消除历史遗留，请通过赛历调整或新赛季规则迁移处理。
                </p>
              </div>
              <div className="modal-foot">
                <button className="btn" type="button" onClick={() => setLegacyOpen(false)}>关闭</button>
              </div>
          </Modal>
        )}

        {versionsOpen && (
          <Modal
            labelledBy="sp-versions-title"
            scopeClassName="sp-page"
            layerClassName="modal"
            backdropClassName="modal-backdrop"
            dialogClassName="modal-dialog wide"
            closeOnEsc
            closeOnBackdrop
            onRequestClose={() => setVersionsOpen(false)}
          >
            <div className="modal-head">
                <div>
                  <h2 id="sp-versions-title">版本记录 · {overview.revisions.length} 个版本</h2>
                  <p>每次提交、改期和回滚都会留档；公布后窗口会锁定。</p>
                </div>
                <button className="icon-btn" type="button" aria-label="关闭版本记录" onClick={() => setVersionsOpen(false)}><Icon name="x" /></button>
              </div>
              <div className="modal-body">
                {overview.revisions.length === 0 ? (
                  <p className="quiet">还没有保存过版本。</p>
                ) : (
                  <div className="rev-list">
                    {overview.revisions.map((rev) => {
                      const isCurrent = latestRevision?.id === rev.id;
                      return (
                        <div className={`rev${isCurrent ? " current" : ""}`} key={rev.id}>
                          <div className="rev-main">
                            <div className="rev-title">
                              第 {rev.revision} 版
                              <span className="tag">{revisionStatusText(rev.status)}</span>
                              {isCurrent && <span className="tag draft">当前</span>}
                            </div>
                            <div className="rev-meta">
                              {fmtDateTime(rev.createdAt)} · 已排 {rev.assignmentCount} 场
                              {rev.metrics ? ` · 硬 ${rev.metrics.hard} · 软 ${rev.metrics.soft}` : ""}
                              {rev.note ? ` · ${rev.note}` : ""}
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                            {rev.status !== "published" ? (
                              <button
                                className="btn sm primary"
                                type="button"
                                disabled={workBusy || hardTotal > 0 || rev.assignmentCount === 0}
                                title={hardTotal > 0 ? `还有 ${hardTotal} 处时间冲突没解决` : undefined}
                                onClick={() => void publishRevision(rev)}
                              >
                                公布
                              </button>
                            ) : null}
                            <button
                              className="btn sm"
                              type="button"
                              disabled={workBusy}
                              onClick={() => void restoreRevision(rev)}
                              title={`回滚到版本 r${rev.revision}`}
                            >
                              恢复
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="modal-foot">
                <button className="btn" type="button" onClick={() => setVersionsOpen(false)}>关闭</button>
              </div>
          </Modal>
        )}

        {plansOpen && (
          <Modal
            labelledBy="sp-plans-title"
            scopeClassName="sp-page"
            layerClassName="modal"
            backdropClassName="modal-backdrop"
            dialogClassName="modal-dialog wide"
            closeOnEsc
            closeOnBackdrop
            onRequestClose={() => setPlansOpen(false)}
          >
            <div className="modal-head">
                <div>
                  <h2 id="sp-plans-title">生成新排法</h2>
                  <p>基于当前锁定窗口和历史结果生成三套不同策略的排法；在相同条件下每次结果可复现。</p>
                </div>
                <button className="icon-btn" type="button" aria-label="关闭生成新排法" onClick={() => setPlansOpen(false)}><Icon name="x" /></button>
              </div>
              <div className="modal-body">
                {!preview && busy ? (
                  <p className="quiet" role="status">正在生成三套排法…</p>
                ) : !preview ? (
                  <p className="quiet">暂时没有可用的排法预览，请重试。</p>
                ) : preview.candidates.length === 0 ? (
                  <p className="quiet">没有可排的场次（可能都已锁定或对手未定）。</p>
                ) : (
                  <div className="cands" role="radiogroup" aria-label="候选排法">
                    {preview.candidates.map((cand) => {
                      const best = pickBest(preview.candidates);
                      const checked = planChoice === cand.key;
                      const unplaced = cand.unplacedMatchIds?.length ?? 0;
                      const blocked = blockedForCandidate(preview, cand);
                      return (
                        <label className={`cand${blocked ? " blocked" : ""}`} key={cand.key} title={blocked ?? undefined}>
                          <input
                            type="radio"
                            name="sp-plan"
                            value={cand.key}
                            checked={checked}
                            disabled={!!blocked}
                            onChange={() => setPlanChoice(cand.key)}
                          />
                          <div className="cand-top">
                            <span className="cand-title"><span className="cand-radio" aria-hidden="true" />排法 {cand.key}</span>
                            {best?.key === cand.key && <span className="badge-rec">综合最优</span>}
                          </div>
                          <p className="cand-desc">{describeCandidate(cand.key, cand)}</p>
                          <div className="cand-metrics">
                            <div><dt>待解决冲突</dt><dd>{cand.metrics.hard} 硬 / {cand.metrics.soft} 软</dd></div>
                            <div><dt>最小间隔</dt><dd>{cand.metrics.minGapHours == null ? "—" : `${cand.metrics.minGapHours}h`}</dd></div>
                            <div><dt>晚场占比</dt><dd>{Math.round(cand.metrics.lateRatio * 100)}%</dd></div>
                            <div><dt>最大连续负荷</dt><dd>{cand.metrics.maxConsecutiveLoad} 场 / 7 天</dd></div>
                          </div>
                          <div className="cand-foot">
                            <span>seed {cand.seed}</span>
                            {Array.isArray(cand.pinnedMatchIds) && cand.pinnedMatchIds.length > 0 && (
                              <span>已钉 {cand.pinnedMatchIds.length} 场</span>
                            )}
                            <span>{unplaced > 0 ? `未落档 ${unplaced} 场` : "可复现"}</span>
                          </div>
                          {blocked && <span className="form-err" style={{ margin: 0 }}>{blocked}</span>}
                        </label>
                      );
                    })}
                  </div>
                )}
                {preview && preview.blockedSegmentIds.length > 0 && (
                  <p className="quiet" style={{ marginTop: 10 }}>以下排期段缺少时刻池：{preview.blockedSegmentIds.join("、")}</p>
                )}
                {plansOpen && !preview && !busy && (
                  <button className="btn sm" type="button" onClick={() => void genPreview()}>重新生成</button>
                )}
              </div>
              <div className="modal-foot">
                <span className="foot-left">保存为新版本不会立即对外生效；仍需在页头点击“公布”。</span>
                <button className="btn" type="button" onClick={() => setPlansOpen(false)}>取消</button>
                <button
                  className="btn primary"
                  type="button"
                  disabled={
                    workBusy ||
                    !preview ||
                    !planChoice ||
                    !preview.candidates.some((c) => c.key === planChoice) ||
                    !!blockedForCandidate(preview, preview.candidates.find((c) => c.key === planChoice)!)
                  }
                  title={
                    preview && planChoice
                      ? (() => {
                          const picked = preview.candidates.find((c) => c.key === planChoice);
                          return picked ? blockedForCandidate(preview, picked) ?? undefined : undefined;
                        })()
                      : undefined
                  }
                  onClick={() => {
                    const cand = preview?.candidates.find((c) => c.key === planChoice);
                    if (!cand) return;
                    void (async () => {
                      const done = await commitCandidate(cand);
                      if (done) setPlansOpen(false);
                    })();
                  }}
                >
                  用这套排法
                </button>
              </div>
          </Modal>
        )}

        {pinTarget && pinSeg && (
          <PinDialog
            key={pinTarget.matchId}
            matchId={pinTarget.matchId}
            seg={pinSeg}
            placement={pinPlacement}
            busy={workBusy}
            error={msg}
            defaultNote={pins.find((p) => p.matchId === pinTarget.matchId)?.note ?? ""}
            onClose={() => setPinTarget(null)}
            onConfirm={(input) => {
              void (async () => {
                const ok = await setPin(pinTarget.matchId, {
                  segmentId: pinTarget.segmentId,
                  day: input.day,
                  time: input.time,
                  ...(input.note ? { note: input.note } : {}),
                });
                if (ok) setPinTarget(null);
              })();
            }}
          />
        )}
        {explainTarget != null && (
          <ExplainPanel
            key={explainTarget}
            matchId={explainTarget}
            data={explainState.data}
            loading={explainState.loading}
            error={explainState.error}
            onClose={() => {
              setExplainTarget(null);
              explainSeq.current++;
            }}
          />
        )}

        {calendarEditorOpen && (
          <CalendarEditor
            season={editorSeason}
            rows={admin.windows?.tournaments ?? []}
            seasons={admin.seasons}
            loading={admin.windowsLoading}
            error={admin.windowsError}
            onClose={() => {
              setCalendarEditorOpen(false);
              setEditorDirty(false);
            }}
            onDirtyChange={setEditorDirty}
            ask={ask}
            onSaved={async () => {
              await admin.loadWindows();
              await refresh();
            }}
          />
        )}

        <ModalPortal scopeClassName="sp-page">
          <div className={`toast${toast ? " show" : ""}`} role="status" aria-live="polite">
            {toast}
          </div>
        </ModalPortal>
      </div>
    </main>
  );
}

export default SeasonSchedulePage;
