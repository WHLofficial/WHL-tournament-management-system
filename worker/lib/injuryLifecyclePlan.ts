// 伤停生命周期纯规划器（spec 2026-12-05 §8.2/§8.4）。
// 不 import D1Database、不读环境、不取 Date.now()：单测与回填脚本直接 import 同一份规划代码。
// SQL 适配在 worker/lib/injuryLifecycle.ts（Worker）与回填脚本（SQL 文本）。
import { absoluteDay } from "../../shared/injuryCalendar";
import type {
  InjuryHealConflict,
  InjuryTrigger,
  InjuryWindowBacklog,
  LifecyclePlan,
  LifecyclePlanInput,
  PlannedStatement,
  RecalcOptions,
} from "../../shared/types";

/** 整批语句数硬上限（spec §8.2 第 13 步 / §8.9）。 */
export const MAX_WRITE_STATEMENTS = 80;

export interface ResolvedInjuryWindow {
  injuryDay: number;
  outDays: number;
  returnDay: number;
}

/**
 * 服务端判定 D / N / R 的唯一公式（spec §6.2 / §8.2 第 4 步）：
 * D = absoluteDay(kickoff)；N 取 out_days，缺失时按 0041 后的 return_day 反推；
 * R = D + N + 1（不变量 1）。返回 null 表示窗口不可得（缺赛季/开球/天数）。
 */
export function resolveInjuryWindow(
  injury: { outDays: number | null; returnDay: number | null },
  season: { kickoffWeek: number; kickoffDay: number } | null,
): ResolvedInjuryWindow | null {
  if (!season) return null;
  const { kickoffWeek, kickoffDay } = season;
  if (
    !Number.isInteger(kickoffWeek) ||
    kickoffWeek < 1 ||
    !Number.isInteger(kickoffDay) ||
    kickoffDay < 1 ||
    kickoffDay > 7
  ) {
    return null;
  }
  const injuryDay = absoluteDay(kickoffWeek, kickoffDay);
  const derived =
    injury.outDays ??
    (injury.returnDay != null ? injury.returnDay - injuryDay - 1 : null);
  if (derived == null || !Number.isInteger(derived) || derived < 1) return null;
  return { injuryDay, outDays: derived, returnDay: injuryDay + derived + 1 };
}

interface OrderKey {
  dayIndex: number;
  kickoffTime: string;
  matchId: number;
}

function compareOrder(a: OrderKey, b: OrderKey): number {
  if (a.dayIndex !== b.dayIndex) return a.dayIndex - b.dayIndex;
  if (a.kickoffTime !== b.kickoffTime) return a.kickoffTime < b.kickoffTime ? -1 : 1;
  return a.matchId - b.matchId;
}

/** 计划写入语句的固定开销（spec §8.2 第 13 步）：2 条登记更新（insertOnly 时 1）+ 审计 + 伤愈 + 清暂停。 */
function fixedOverhead(args: {
  insertOnly: boolean;
  audit: boolean;
  heal: boolean;
  clearPause: boolean;
}): number {
  return (
    (args.insertOnly ? 1 : 2) +
    (args.audit ? 1 : 0) +
    (args.heal ? 1 : 0) +
    (args.clearPause ? 1 : 0)
  );
}

/**
 * 单条登记的重算规划（spec §8.2）：
 * 1–12 步算 desired / added / removed / backlog / healConflict 与自动结案条件；
 * 第 13 步按 80 条整批上限截断（removed 优先，其次 added）；第 14 步 dryRun 不生成语句。
 */
export function planInjuryLifecycle(input: LifecyclePlanInput): LifecyclePlan {
  const {
    injury,
    season,
    candidates,
    existing,
    currentDay,
    seasonClosed,
    hasUnscheduled,
    now,
    trigger,
    opts,
  } = input;
  const insertOnly = opts.insertOnly === true;
  const includeFinished = opts.includeFinished === true;
  const dryRun = opts.dryRun === true;
  const autoHealEnabled = opts.autoHeal !== false;
  const clearPause = opts.clearPause === true;

  const window = resolveInjuryWindow(injury, season);
  const injuryDay = window?.injuryDay ?? null;
  const returnDay = window?.returnDay ?? null;

  // 候选已由 SQL 按窗口过滤；这里再兜一层不变量（D < day < R、排除事件场），
  // 与 §8.5 插入 SQL 的窗口复查保持同一口径。
  const inWindow = (c: { matchId: number; dayIndex: number }): boolean =>
    injuryDay != null &&
    returnDay != null &&
    c.dayIndex > injuryDay &&
    c.dayIndex < returnDay &&
    c.matchId !== injury.eventMatchId;

  const candidateById = new Map(candidates.map((c) => [c.matchId, c]));
  const orderKey = (matchId: number): OrderKey => {
    const c = candidateById.get(matchId);
    return {
      dayIndex: c ? c.dayIndex : Number.MAX_SAFE_INTEGER,
      kickoffTime: c?.kickoffTime ?? "",
      matchId,
    };
  };
  const sortIds = (ids: Iterable<number>): number[] =>
    [...ids]
      .map((id) => ({ id, key: orderKey(id) }))
      .sort((a, b) => compareOrder(a.key, b.key))
      .map((x) => x.id);

  const existingIds = new Set(existing.map((e) => e.matchId));
  const frozenIds = new Set(
    existing.filter((e) => e.status !== "pending").map((e) => e.matchId),
  );
  const manualPendingIds = new Set(
    existing
      .filter((e) => e.source === "manual" && e.status === "pending")
      .map((e) => e.matchId),
  );
  const autoPendingIds = new Set(
    existing
      .filter((e) => e.source === "auto" && e.status === "pending")
      .map((e) => e.matchId),
  );

  // §8.2 第 8 步：默认 pending+live；includeFinished 时含 finished；insertOnly 只补 live/finished。
  const allowedStatus = (status: "pending" | "live" | "finished"): boolean =>
    insertOnly
      ? status === "live" || status === "finished"
      : includeFinished || status !== "finished";

  const desiredSet = new Set<number>();
  for (const c of candidates) {
    if (!inWindow(c)) continue;
    if (frozenIds.has(c.matchId)) continue;
    if (manualPendingIds.has(c.matchId)) continue;
    if (!allowedStatus(c.status)) continue;
    desiredSet.add(c.matchId);
  }
  const desired = sortIds(desiredSet);
  const desiredIds = new Set(desired);

  // §8.2 第 9 步：backlog = 候选 − 所有现有行，按状态拆 live / finished。
  const windowBacklog: InjuryWindowBacklog = {
    liveMatchIds: sortIds(
      candidates
        .filter((c) => c.status === "live" && !existingIds.has(c.matchId))
        .map((c) => c.matchId),
    ),
    finishedMatchIds: sortIds(
      candidates
        .filter((c) => c.status === "finished" && !existingIds.has(c.matchId))
        .map((c) => c.matchId),
    ),
  };

  const addedAll = sortIds(desired.filter((id) => !autoPendingIds.has(id)));
  const removedAll = insertOnly
    ? []
    : sortIds([...autoPendingIds].filter((id) => !desiredIds.has(id)));

  // §8.2 第 11 步：healConflict 只服务 healed_source='manual'。
  let healConflict: InjuryHealConflict | null = null;
  if (injury.healedSource === "manual") {
    healConflict = {
      pendingMatchIds: sortIds(desired.filter((id) => !autoPendingIds.has(id))),
      voidMatchIds: sortIds(
        existing.filter((e) => e.status === "pending").map((e) => e.matchId),
      ),
    };
  }

  // §8.2 第 12 步：手动伤愈直接早退，不生成任何写入（不改 last_recalc_at / 不增删行）。
  if (injury.healedSource === "manual") {
    return {
      injuryDay,
      returnDay,
      added: [],
      removed: [],
      skipped: [],
      desired,
      unhealed: false,
      healed: false,
      partial: false,
      healConflict,
      windowBacklog,
      statements: [],
      dryRun,
      manualHealed: true,
    };
  }

  // §8.4 第 1 步：只撤销自动伤愈（manual 在上面已早退）。
  const unhealed =
    !insertOnly &&
    injury.healedAt != null &&
    injury.healedSource === "auto" &&
    desired.length > 0;

  // §8.4 第 6 步 / §8.8：自动结案条件。SQL 里还会再复查一遍（唯一口径）。
  const noUnfinishedRows =
    existing.length === 0 || existing.every((e) => e.status === "finished");
  const healed =
    autoHealEnabled &&
    !insertOnly &&
    !includeFinished &&
    injury.healedAt == null &&
    !injury.autoHealPaused &&
    returnDay != null &&
    desired.length === 0 &&
    windowBacklog.liveMatchIds.length === 0 &&
    noUnfinishedRows &&
    !hasUnscheduled &&
    currentDay != null &&
    (seasonClosed || currentDay > returnDay);

  // §8.2 第 13 步：先扣固定开销，再按赛历顺序截断 removed → added。
  const auditPlanned = addedAll.length > 0 || removedAll.length > 0 || unhealed || healed;
  const overhead = fixedOverhead({ insertOnly, audit: auditPlanned, heal: healed, clearPause });
  const available = Math.max(0, MAX_WRITE_STATEMENTS - overhead);
  let removed = removedAll;
  let added = addedAll;
  let partial = false;
  if (removedAll.length + addedAll.length > available) {
    partial = true;
    removed = removedAll.slice(0, available);
    added = addedAll.slice(0, Math.max(0, available - removed.length));
  }

  // §8.2 第 14 步：dryRun 返回计划值（完整集合），不生成任何语句。
  if (dryRun) {
    return {
      injuryDay,
      returnDay,
      added: addedAll,
      removed: removedAll,
      skipped: [],
      desired,
      unhealed,
      healed,
      partial,
      healConflict,
      windowBacklog,
      statements: [],
      dryRun: true,
      manualHealed: false,
    };
  }

  const statements: PlannedStatement[] = [];
  if (clearPause) statements.push({ kind: "clear_pause", injuryId: injury.id });
  if (unhealed) statements.push({ kind: "unheal", injuryId: injury.id });
  statements.push({
    kind: "update_injury",
    injuryId: injury.id,
    returnDay,
    seasonId: season?.seasonId ?? null,
    lastRecalcAt: now,
    insertOnly,
  });
  for (const matchId of removed) {
    statements.push({ kind: "delete", injuryId: injury.id, matchId });
  }
  for (const matchId of added) {
    statements.push({
      kind: "insert",
      injuryId: injury.id,
      matchId,
      injuryDay: injuryDay!,
      returnDay: returnDay!,
      eventMatchId: injury.eventMatchId,
      includeFinished,
      insertOnly,
    });
  }
  if (auditPlanned) {
    statements.push({
      kind: "audit",
      action: insertOnly ? "injury_backfill_matches" : "injury_recalc",
      targetId: injury.eventMatchId ?? injury.id,
      actorUserId: opts.actorUserId ?? null,
      detail: {
        injuryId: injury.id,
        before: sortIds(existingIds),
        after: desired,
        plannedAdded: addedAll,
        plannedRemoved: removedAll,
        added,
        removed,
        returnDay,
        unhealed,
        healed,
        partial,
        windowBacklog,
        healConflict,
        trigger,
        matchStatuses: Object.fromEntries(
          candidates.map((c) => [String(c.matchId), c.status]),
        ),
      },
    });
  }
  if (healed) {
    statements.push({
      kind: "heal",
      injuryId: injury.id,
      healedAt: now,
      guard: {
        seasonClosed,
        currentDay,
        candidateMatchIds: sortIds(candidates.map((c) => c.matchId)),
        hasUnscheduled,
      },
    });
  }

  return {
    injuryDay,
    returnDay,
    added,
    removed,
    skipped: [],
    desired,
    unhealed,
    healed,
    partial,
    healConflict,
    windowBacklog,
    statements,
    dryRun: false,
    manualHealed: false,
  };
}

/** 审计/差异里的 reason（spec §7.3 / §8.4 第 8 步）。 */
export function planReason(args: {
  healed: boolean;
  seasonClosed: boolean;
  insertOnly: boolean;
}): "recalc" | "auto_heal" | "season_closed" | "backfill_matches" {
  if (args.healed) return args.seasonClosed ? "season_closed" : "auto_heal";
  return args.insertOnly ? "backfill_matches" : "recalc";
}

export type { InjuryTrigger, RecalcOptions };
