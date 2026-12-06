// 伤停存量回填的纯规划层（spec 2026-12-05 §13.2／§13.4）。
//
// 脚本只负责取数（legacy 行 / 候选 / 现有缺阵 / 球队赛季时钟）与执行通道；
// 一行登记「该写什么」的判断全部在这里，单测直接覆盖分类、缺阵行增删、
// 一次性结案与 fingerprint（dry-run 与 commit 必须同一份判断）。

import { createHash } from "node:crypto";
import type { InjuryTrigger, InjuryWindowBacklog } from "../../shared/types.ts";
import {
  planInjuryLifecycle,
  resolveInjuryWindow,
} from "../../worker/lib/injuryLifecyclePlan.ts";

export interface LegacyRow {
  id: number;
  team_id: number;
  event_id: number;
  event_match_id: number;
  out_days: number | null;
  return_day: number | null;
  season_id: number | null;
  auto_expand: number;
  healed_at: string | null;
  healed_source: string | null;
  auto_heal_paused: number;
  last_recalc_at: string | null;
  kickoff_week: number | null;
  kickoff_day: number | null;
  resolved_season_id: number | null;
  season_weeks: number | null;
  legacy_lifecycle: number;
  /** 伤病事件所属 entry 的 team_id：与 injury.team_id 不一致即 team_mismatch（§13.2）。 */
  event_team_id: number | null;
}

export interface CandidateRow {
  match_id: number;
  status: "pending" | "live" | "finished";
  kickoff_time: string | null;
  day_index: number;
}

export interface ExistingRow {
  match_id: number;
  source: "auto" | "manual";
  status: "pending" | "live" | "finished";
}

export interface ClockRow {
  team_id: number;
  season_id: number;
  earliest_pending: number | null;
  last_finished: number | null;
  has_open: number;
  match_count: number;
  has_running_tournament: number;
}

export interface PreparedRow {
  id: number;
  teamId: number;
  eventMatchId: number;
  injuryDay: number | null;
  returnDay: number | null;
  outDays: number | null;
  seasonId: number | null;
  autoExpand: boolean;
  healedAt: string | null;
  healedSource: "auto" | "manual" | null;
  autoHealPaused: boolean;
  classification: string;
  healReason: "season_closed" | "legacy_finished" | "legacy_zero_closed" | null;
  manualReason: string | null;
  /** §13.6：人工清单行只报告、不写库（无 SQL，commit 不执行）。 */
  write: boolean;
  /** §13.5/§13.6 报告用：时钟日、赛季是否已关、未完成的手工缺阵行数（含窗口外）。 */
  currentDay: number | null;
  seasonClosed: boolean;
  unfinishedManualMisses: number;
  added: number[];
  removed: number[];
  keptMisses: number;
  fingerprint: string;
  sql: string;
  summary: Record<string, unknown>;
}

export interface BuildRowOptions {
  now: string;
  /** --no-legacy-heal：关闭 auto_expand=0 存量快照的结案。 */
  noLegacyHeal?: boolean;
}

function sqlStr(v: string | null): string {
  if (v == null) return "NULL";
  return `'${v.replace(/'/g, "''")}'`;
}

function sqlNum(v: number | null): string {
  return v == null ? "NULL" : String(v);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function classify(row: LegacyRow, n: number | null, r: number | null): string {
  if (row.auto_expand === 0) return "manual_no_expand";
  if (row.out_days == null && row.return_day == null) return "zero_misses_without_out_days";
  if (r == null) return "duration_unknown";
  if (row.out_days == null) return "out_days_derived";
  return n != null ? "auto_window" : "duration_unknown";
}

/**
 * 一行 legacy 登记 → 要写回的字段、自动缺阵行增删、一次性结案结论与 SQL。
 * SQL 顺序固定：撤销 → 补齐 → 审计 → 最后一条 UPDATE（legacy_lifecycle = 0 是提交标记，
 * 只有整行成功才落，重跑时已归零的行会被 LEGACY_SQL 跳过）。
 */
export function buildBackfillPlanRow(
  row: LegacyRow,
  candidates: CandidateRow[],
  existing: ExistingRow[],
  clock: ClockRow | null,
  opts: BuildRowOptions,
): PreparedRow {
  const now = opts.now;
  const noLegacyHeal = opts.noLegacyHeal === true;
  const resolvedSeasonId = row.resolved_season_id ?? row.season_id ?? null;
  const weeks = row.season_weeks;
  // §13.2 解析失败分类：先看赛季映射，再看开球时刻，最后看事件队伍归属。
  const mappingMissing = resolvedSeasonId == null;
  const kickoffMissing =
    !mappingMissing &&
    (row.kickoff_week == null ||
      row.kickoff_day == null ||
      row.kickoff_week < 1 ||
      row.kickoff_day < 1 ||
      row.kickoff_day > 7);
  const teamMismatch = row.event_team_id != null && row.event_team_id !== row.team_id;
  const seasonReady = !mappingMissing && !kickoffMissing;
  const window = seasonReady
    ? resolveInjuryWindow(
        { outDays: row.out_days, returnDay: row.return_day },
        { kickoffWeek: row.kickoff_week!, kickoffDay: row.kickoff_day! },
      )
    : null;
  const injuryDay = window?.injuryDay ?? null;
  const returnDay = window?.returnDay ?? null;
  const outDays = window?.outDays ?? row.out_days ?? null;

  const currentDay =
    clock == null
      ? null
      : clock.earliest_pending != null
        ? clock.earliest_pending
        : clock.last_finished != null
          ? clock.last_finished + 1
          : null;
  const seasonClosed =
    clock != null && clock.match_count > 0 && clock.has_open === 0 && clock.has_running_tournament === 0;
  const hasUnscheduled = clock != null && clock.has_open === 0 && clock.has_running_tournament === 1;

  let added: number[] = [];
  let removed: number[] = [];
  let windowBacklog: InjuryWindowBacklog = {
    liveMatchIds: [],
    finishedMatchIds: [],
  };
  let keepMisses = existing.length;

  const planUsable = row.auto_expand === 1 && returnDay != null && resolvedSeasonId != null && injuryDay != null;
  if (planUsable) {
    const plan = planInjuryLifecycle({
      injury: {
        id: row.id,
        teamId: row.team_id,
        eventMatchId: row.event_match_id,
        outDays,
        returnDay,
        autoExpand: true,
        healedAt: row.healed_at,
        healedSource: (row.healed_source as "auto" | "manual" | null) ?? null,
        autoHealPaused: row.auto_heal_paused === 1,
        legacyLifecycle: true,
      },
      season: {
        seasonId: resolvedSeasonId!,
        seasonWeeks: weeks,
        kickoffWeek: row.kickoff_week!,
        kickoffDay: row.kickoff_day!,
      },
      candidates: candidates.map((c) => ({
        matchId: c.match_id,
        dayIndex: c.day_index,
        status: c.status,
        kickoffTime: c.kickoff_time,
      })),
      existing: existing.map((e) => ({ matchId: e.match_id, source: e.source, status: e.status })),
      currentDay,
      seasonClosed,
      hasUnscheduled,
      now,
      trigger: "backfill" as InjuryTrigger,
      opts: { autoHeal: false, actorUserId: null },
    });
    added = plan.added;
    removed = plan.removed;
    windowBacklog = plan.windowBacklog;
    keepMisses = existing.length - removed.length + added.length;
  }

  // 一次性结案（§13.2 第 7 步 / §13.4）：先算缺口事实，再判定是否属于三种可结案形态。
  const unfinished = existing.filter((e) => e.status !== "finished");
  const liveAdded = added.filter((id) => candidates.find((c) => c.match_id === id)?.status === "live");
  const noLiveBacklog = windowBacklog.liveMatchIds.length === 0 && liveAdded.length === 0;
  const healEligible =
    row.healed_at == null &&
    row.auto_heal_paused === 0 &&
    unfinished.length === 0 &&
    noLiveBacklog &&
    (row.auto_expand === 1 || !noLegacyHeal);

  let healReason: PreparedRow["healReason"] = null;
  let manualReason: string | null = null;
  // §13.6：解析失败与零比赛必须独立于 healed_at 进入人工清单，且必须先于结案判定。
  // 否则 team_mismatch 行会满足 season_closed 被直接写库，已伤愈的解析失败行也会从清单消失。
  if (mappingMissing) manualReason = "season_mapping_missing";
  else if (kickoffMissing) manualReason = "kickoff_missing";
  else if (teamMismatch) manualReason = "team_mismatch";
  else if (returnDay != null && (clock == null || clock.match_count === 0))
    manualReason = "season_zero_matches";

  if (manualReason == null) {
    if (healEligible) {
      if (returnDay != null) {
        if ((currentDay != null && currentDay > returnDay) || seasonClosed) healReason = "season_closed";
      } else if (existing.length > 0) {
        healReason = "legacy_finished";
      } else if (seasonClosed) {
        healReason = "legacy_zero_closed";
      }
    }
    if (healReason == null) {
      // §13.6 人工清单：只列清单、不写库。解析失败必须先于 live_backlog 报出，
      // 否则解析不出赛季时窗口候选为空，会被误标成 live_backlog。
      if (!noLiveBacklog) manualReason = "live_backlog";
      else if (returnDay == null && existing.length === 0) manualReason = "zero_misses_season_open";
      else if (returnDay == null) manualReason = "duration_unknown";
    }
  }
  // season_open（R 非空、赛季未关）是正常可写行，不是人工清单（§13.6）。
  const write = manualReason == null;

  const classification = classify(row, outDays, returnDay);
  const diff = {
    trigger: "backfill",
    reason: healReason ?? "backfill",
    classification,
    added,
    removed,
    healed: healReason != null,
    windowBacklog,
    currentDay,
    seasonClosed,
    hasUnscheduled,
  };

  const stmts: string[] = [];
  if (write) {
    for (const matchId of removed) {
      stmts.push(
        `DELETE FROM injury_miss
 WHERE injury_id = ${row.id} AND match_id = ${matchId} AND source = 'auto'
   AND EXISTS (SELECT 1 FROM match m WHERE m.id = injury_miss.match_id AND m.status = 'pending')`,
      );
    }
    for (const matchId of added) {
      stmts.push(
        `INSERT INTO injury_miss (injury_id, match_id, source)
SELECT ${row.id}, ${matchId}, 'auto'
 WHERE NOT EXISTS (SELECT 1 FROM injury_miss WHERE injury_id = ${row.id} AND match_id = ${matchId})
   AND EXISTS (SELECT 1 FROM match m WHERE m.id = ${matchId} AND m.status IN ('pending','live'))`,
      );
    }
    stmts.push(
      `INSERT INTO audit_log (actor_user_id, action, target_type, target_id, detail_json)
VALUES (NULL, 'injury_backfill', 'injury', ${row.id}, ${sqlStr(JSON.stringify(diff))})`,
    );
    const healedSet =
      healReason != null
        ? `healed_at = COALESCE(healed_at, ${sqlStr(now)}), healed_source = 'auto',`
        : "";
    // §13.3：结案 UPDATE 必须带双守卫（未伤愈 + 无未完成缺阵行）。
    // 守卫命中时 changes=0，legacy_lifecycle 保持 1，提交标记不落下，批后对账列入人工清单。
    const healGuard =
      healReason != null
        ? `
   AND healed_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM injury_miss im
      JOIN match m ON m.id = im.match_id
     WHERE im.injury_id = ${row.id} AND m.status <> 'finished'
   )`
        : "";
    // §13.2：R 推不出时只写 calendar_season_id，不能把 return_day 归一成 NULL。
    const returnDaySet = returnDay != null ? `return_day = ${sqlNum(returnDay)},` : "";
    stmts.push(
      `UPDATE injury
   SET ${returnDaySet}
       calendar_season_id = COALESCE(${sqlNum(resolvedSeasonId)}, calendar_season_id),
       out_days = COALESCE(out_days, ${sqlNum(outDays)}),
       last_recalc_at = ${sqlStr(now)},
       last_recalc_diff = ${sqlStr(JSON.stringify(diff))},
       ${healedSet}
       legacy_lifecycle = 0
 WHERE id = ${row.id} AND legacy_lifecycle = 1${healGuard}`,
    );
  }

  const fingerprint = sha256(
    JSON.stringify({
      row: {
        id: row.id,
        team_id: row.team_id,
        event_team_id: row.event_team_id,
        event_match_id: row.event_match_id,
        out_days: row.out_days,
        return_day: row.return_day,
        season_id: row.season_id,
        auto_expand: row.auto_expand,
        healed_at: row.healed_at,
        healed_source: row.healed_source,
        auto_heal_paused: row.auto_heal_paused,
      },
      candidates,
      existing,
      clock,
      injuryDay,
      returnDay,
      outDays,
      added,
      removed,
      healReason,
    }),
  );

  return {
    id: row.id,
    teamId: row.team_id,
    eventMatchId: row.event_match_id,
    injuryDay,
    returnDay,
    outDays,
    seasonId: resolvedSeasonId,
    autoExpand: row.auto_expand === 1,
    healedAt: row.healed_at,
    healedSource: (row.healed_source as "auto" | "manual" | null) ?? null,
    autoHealPaused: row.auto_heal_paused === 1,
    classification,
    healReason,
    manualReason,
    write,
    currentDay,
    seasonClosed,
    unfinishedManualMisses: existing.filter((e) => e.source === "manual" && e.status !== "finished")
      .length,
    added,
    removed,
    keptMisses: keepMisses,
    fingerprint,
    sql: stmts.length > 0 ? `${stmts.join(";\n")};\n` : "",
    summary: { added, removed, healed: healReason != null, windowBacklog },
  };
}
