// 存量回填的纯规划层（spec 2026-12-05 §13.2/§13.4）：分类、缺阵行增删、一次性结案、
// fingerprint 与 SQL 顺序（最后一条必须是 legacy_lifecycle = 0 的提交标记）。
import { describe, expect, it } from "vitest";
import { buildBackfillPlanRow } from "../scripts/lib/injury-backfill-plan";

type Row = Parameters<typeof buildBackfillPlanRow>[0];
type Candidates = Parameters<typeof buildBackfillPlanRow>[1];
type Existing = Parameters<typeof buildBackfillPlanRow>[2];
type Clock = Parameters<typeof buildBackfillPlanRow>[3];
type Opts = Parameters<typeof buildBackfillPlanRow>[4];

const NOW = "2026-12-05T12:00:00.000Z";

const row = (over: Partial<Row> = {}) => ({
  id: 1,
  team_id: 10,
  event_id: 900,
  event_match_id: 800,
  out_days: 2,
  return_day: 3,
  season_id: 9,
  auto_expand: 1,
  healed_at: null,
  healed_source: null,
  auto_heal_paused: 0,
  last_recalc_at: null,
  kickoff_week: 1,
  kickoff_day: 1,
  resolved_season_id: 9,
  season_weeks: 30,
  legacy_lifecycle: 1,
  event_team_id: 10,
  ...over,
});

const candidate = (match_id: number, day_index: number, status: "pending" | "live" | "finished" = "pending") => ({
  match_id,
  day_index,
  status,
  kickoff_time: "20:00",
});

const clock = (over: Partial<NonNullable<Clock>> = {}) => ({
  team_id: 10,
  season_id: 9,
  earliest_pending: 0,
  last_finished: null,
  has_open: 1,
  match_count: 3,
  has_running_tournament: 1,
  ...over,
});

const build = (
  over: Partial<Row> = {},
  candidates: Candidates = [candidate(801, 1), candidate(802, 2), candidate(803, 4)],
  existing: Existing = [],
  clockRow: Clock = clock(),
  opts: Opts = { now: NOW },
) => buildBackfillPlanRow(row(over), candidates, existing, clockRow, opts);

describe("伤停存量回填规划", () => {
  it("auto_window：只补窗口内 pending 行，窗口外不动", () => {
    const plan = build();
    expect(plan.classification).toBe("auto_window");
    expect(plan.injuryDay).toBe(0);
    expect(plan.returnDay).toBe(3);
    expect(plan.added).toEqual([801, 802]);
    expect(plan.removed).toEqual([]);
    expect(plan.healReason).toBeNull();
    expect(plan.manualReason).toBeNull();
    expect(plan.write).toBe(true);
  });

  it("只有 return_day：反推 N 并标 out_days_derived，字段回写 out_days", () => {
    const plan = build({ out_days: null, return_day: 3 });
    expect(plan.classification).toBe("out_days_derived");
    expect(plan.outDays).toBe(2);
    expect(plan.returnDay).toBe(3);
    expect(plan.sql).toContain("out_days = COALESCE(out_days, 2)");
  });

  it("两列都空/解析失败：人工清单行只报告、不写库（§13.6）", () => {
    const empty = build({ out_days: null, return_day: null });
    expect(empty.classification).toBe("zero_misses_without_out_days");
    expect(empty.returnDay).toBeNull();
    expect(empty.added).toEqual([]);
    expect(empty.manualReason).toBe("zero_misses_season_open");
    expect(empty.write).toBe(false);
    expect(empty.sql).toBe("");

    const unmapped = build({ resolved_season_id: null, season_id: null, kickoff_week: null, kickoff_day: null });
    expect(unmapped.classification).toBe("duration_unknown");
    expect(unmapped.manualReason).toBe("season_mapping_missing");
    expect(unmapped.added).toEqual([]);
    expect(unmapped.write).toBe(false);
    expect(unmapped.sql).toBe("");
  });

  it("手动登记：不回填缺阵行，但全完赛的历史登记可一次性结案并保留字段", () => {
    const plan = build({ auto_expand: 0 }, [], [], clock({ earliest_pending: null, has_open: 0, has_running_tournament: 0 }), {
      now: NOW,
    });
    expect(plan.classification).toBe("manual_no_expand");
    expect(plan.added).toEqual([]);
    expect(plan.healReason).toBe("season_closed");
    expect(plan.sql).toContain("healed_source = 'auto'");

    // R 为空（无 out_days/return_day）但已有缺阵行且全完赛：存量快照例外 legacy_finished。
    const legacy = build(
      { auto_expand: 0, out_days: null, return_day: null },
      [],
      [{ match_id: 803, source: "manual", status: "finished" }],
      clock({ earliest_pending: null, has_open: 0, has_running_tournament: 0 }),
    );
    expect(legacy.healReason).toBe("legacy_finished");

    const skipped = build(
      { auto_expand: 0 },
      [],
      [],
      clock({ earliest_pending: null, has_open: 0, has_running_tournament: 0 }),
      { now: NOW, noLegacyHeal: true },
    );
    expect(skipped.healReason).toBeNull();
    // --no-legacy-heal 只关结案；R 仍在，仍是可写行，不是人工清单。
    expect(skipped.manualReason).toBeNull();
    expect(skipped.write).toBe(true);
  });

  it("R 为空且 0 缺阵行、赛季已结：legacy_zero_closed", () => {
    const plan = build(
      { out_days: null, return_day: null },
      [],
      [],
      clock({ earliest_pending: null, has_open: 0, has_running_tournament: 0, match_count: 5 }),
    );
    expect(plan.healReason).toBe("legacy_zero_closed");
  });

  it("窗口内还有 live：不结案，人工原因 live_backlog", () => {
    const plan = build({}, [candidate(801, 1, "live"), candidate(802, 2)], [], clock({ has_open: 1 }));
    expect(plan.healReason).toBeNull();
    expect(plan.manualReason).toBe("live_backlog");
    expect(plan.write).toBe(false);
    expect(plan.sql).toBe("");
  });

  it("过窗口且无未完成行：season_closed；pause=1 时不结案", () => {
    const healed = build({}, [], [], clock({ earliest_pending: 20, has_open: 1 }));
    expect(healed.healReason).toBe("season_closed");

    const paused = build({ auto_heal_paused: 1 }, [], [], clock({ earliest_pending: 20, has_open: 1 }));
    expect(paused.healReason).toBeNull();
    expect(paused.manualReason).toBeNull();
    expect(paused.write).toBe(true);
  });

  it("解析不出开球 / 事件队伍不一致：kickoff_missing、team_mismatch 且不写库", () => {
    const noKickoff = build({ kickoff_week: null });
    expect(noKickoff.manualReason).toBe("kickoff_missing");
    expect(noKickoff.write).toBe(false);
    expect(noKickoff.sql).toBe("");

    const wrongTeam = build({ event_team_id: 11 });
    expect(wrongTeam.manualReason).toBe("team_mismatch");
    expect(wrongTeam.write).toBe(false);
    expect(wrongTeam.sql).toBe("");
  });

  it("R 推不出时只写 calendar_season_id，不把 return_day 归一成 NULL（§13.2）", () => {
    const plan = build(
      { out_days: null, return_day: null },
      [],
      [{ match_id: 803, source: "manual", status: "finished" }],
      clock({ earliest_pending: null, has_open: 0, has_running_tournament: 0 }),
    );
    expect(plan.healReason).toBe("legacy_finished");
    expect(plan.write).toBe(true);
    expect(plan.sql).not.toMatch(/return_day =/);
    expect(plan.sql).toContain("calendar_season_id = COALESCE(9, calendar_season_id)");
  });

  it("SQL 顺序：撤销 → 补齐 → 审计 → 最后一条才是 legacy_lifecycle = 0", () => {
    const plan = build(
      {},
      [candidate(801, 1), candidate(802, 2), candidate(803, 4, "pending")],
      [{ match_id: 803, source: "auto", status: "pending" }],
      clock({ earliest_pending: 1, has_open: 1 }),
    );
    expect(plan.removed).toEqual([803]);
    expect(plan.healReason).toBeNull();
    const sql = plan.sql;
    expect(sql.indexOf("DELETE FROM injury_miss")).toBeLessThan(sql.indexOf("INSERT INTO injury_miss"));
    expect(sql.indexOf("INSERT INTO injury_miss")).toBeLessThan(sql.indexOf("INSERT INTO audit_log"));
    expect(sql.indexOf("INSERT INTO audit_log")).toBeLessThan(sql.indexOf("UPDATE injury"));
    expect(sql.trimEnd().endsWith("legacy_lifecycle = 0\n WHERE id = 1 AND legacy_lifecycle = 1;")).toBe(true);
    expect(sql.match(/legacy_lifecycle = 0/g)).toHaveLength(1);
  });

  it("结案 UPDATE 带 healed_at IS NULL 与未完成缺阵行双守卫（§13.3）", () => {
    const plan = build({}, [], [], clock({ earliest_pending: 20, has_open: 1 }));
    expect(plan.healReason).toBe("season_closed");
    expect(plan.sql).toContain("healed_at IS NULL");
    expect(plan.sql).toContain("NOT EXISTS");
    expect(plan.sql).toContain("im.injury_id = 1 AND m.status <> 'finished'");
    expect(plan.sql.trimEnd().endsWith("legacy_lifecycle = 1;")).toBe(false);
    expect(plan.sql.trimEnd().endsWith(");")).toBe(true);
    expect(plan.sql.match(/legacy_lifecycle = 0/g)).toHaveLength(1);
  });

  it("报告字段：currentDay / seasonClosed / 未完赛手工行数（§13.5/§13.6）", () => {
    const plan = build(
      {},
      [],
      [
        { match_id: 901, source: "manual", status: "pending" },
        { match_id: 902, source: "manual", status: "finished" },
        { match_id: 903, source: "auto", status: "pending" },
      ],
      clock({ earliest_pending: 4, has_open: 1 }),
    );
    expect(plan.currentDay).toBe(4);
    expect(plan.seasonClosed).toBe(false);
    expect(plan.unfinishedManualMisses).toBe(1);

    const closed = build({}, [], [], clock({ earliest_pending: null, last_finished: 30, has_open: 0, has_running_tournament: 0 }));
    expect(closed.currentDay).toBe(31);
    expect(closed.seasonClosed).toBe(true);
    expect(closed.unfinishedManualMisses).toBe(0);
  });

  it("team_mismatch / 解析失败 / 零比赛优先于结案，且不写库", () => {
    const mismatchClosed = build(
      { event_team_id: 11 },
      [],
      [],
      clock({ earliest_pending: null, last_finished: 30, has_open: 0, has_running_tournament: 0 }),
    );
    expect(mismatchClosed.manualReason).toBe("team_mismatch");
    expect(mismatchClosed.healReason).toBeNull();
    expect(mismatchClosed.write).toBe(false);

    const healedUnmapped = build({
      healed_at: NOW,
      healed_source: "manual",
      season_id: null,
      resolved_season_id: null,
      kickoff_week: null,
      kickoff_day: null,
    });
    expect(healedUnmapped.manualReason).toBe("season_mapping_missing");
    expect(healedUnmapped.write).toBe(false);

    const healedZero = build(
      { healed_at: NOW, healed_source: "manual" },
      [],
      [],
      clock({ earliest_pending: null, has_open: 0, has_running_tournament: 0, match_count: 0 }),
    );
    expect(healedZero.manualReason).toBe("season_zero_matches");
    expect(healedZero.write).toBe(false);
  });

  it("fingerprint 包含 event_team_id", () => {
    expect(build({ event_team_id: 11 }).fingerprint).not.toBe(build().fingerprint);
  });

  it("fingerprint 稳定且随候选/时钟变化", () => {
    const a = build();
    const b = build();
    expect(a.fingerprint).toBe(b.fingerprint);
    const changedStatus = build({}, [candidate(801, 1), candidate(802, 2, "live"), candidate(803, 4)]);
    expect(changedStatus.fingerprint).not.toBe(a.fingerprint);
    const changedClock = build({}, undefined, undefined, clock({ earliest_pending: 5 }));
    expect(changedClock.fingerprint).not.toBe(a.fingerprint);
  });
});
