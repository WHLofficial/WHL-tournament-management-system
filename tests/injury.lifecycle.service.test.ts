// 伤停生命周期服务测试（spec 2026-12-05 §4/§6/§8/§10.4/§10.5/§8.9）。
// 用 mock DB 验证：读库参数、batch 语句顺序/守卫、meta.changes 校正、heal/unheal 快照、sweep 分页。
import { describe, expect, it, vi } from "vitest";
import {
  deriveInjuryState,
  healInjury,
  recalcInjuryLifecycle,
  sweepInjuryLifecycle,
  unhealInjury,
  type TeamSeasonClock,
} from "../worker/lib/injuryLifecycle";

type Mode = "first" | "all" | "run" | "batch";
type Handler = (sql: string, params: unknown[], mode: Mode) => unknown;

class FakeDB {
  log: Array<{ sql: string; params: unknown[]; mode: Mode }> = [];
  batchCalls: Array<Array<{ sql: string; params: unknown[] }>> = [];
  constructor(private handler: Handler) {}

  prepare(sql: string) {
    const db = this;
    const make = (params: unknown[]) => ({
      __sql: sql,
      __params: params,
      first: async (_col?: string) => {
        db.log.push({ sql, params, mode: "first" });
        return db.handler(sql, params, "first");
      },
      all: async () => {
        db.log.push({ sql, params, mode: "all" });
        const r = db.handler(sql, params, "all");
        return { results: Array.isArray(r) ? r : [] };
      },
      run: async () => {
        db.log.push({ sql, params, mode: "run" });
        const r = db.handler(sql, params, "run");
        return r ?? { meta: { changes: 1 } };
      },
      bind: (...p: unknown[]) => make(p),
    });
    return make([]);
  }

  async batch(stmts: Array<{ __sql: string; __params: unknown[] }>) {
    this.batchCalls.push(stmts.map((s) => ({ sql: s.__sql, params: s.__params })));
    return stmts.map((s) => this.handler(s.__sql, s.__params, "batch") ?? { meta: { changes: 1 } });
  }
}

const asDb = (db: FakeDB) => db as unknown as Parameters<typeof recalcInjuryLifecycle>[0];

interface Fixture {
  injury: Record<string, unknown>;
  clock: Record<string, unknown> | null;
  resolution: Record<string, unknown> | null;
  candidates: Array<Record<string, unknown>>;
  existing: Array<Record<string, unknown>>;
  pending: Array<Record<string, unknown>>;
  backlog: Array<Record<string, unknown>>;
  sweepIds: number[];
  snapshotSkipped: Array<Record<string, unknown>>;
  /** 第二次及以后读 injury 时合并的字段（模拟 batch 后的库内状态）。 */
  injuryAfter: Record<string, unknown> | null;
  /** 球员当前开放履历球队；null = 没有开放窗口。 */
  openTeam: number | null;
  deleteChanges: number;
  insertChanges: number;
  diffFails: boolean;
}

const BASE_INJURY: Record<string, unknown> = {
      id: 12,
      team_id: 3,
      player_id: 100,
      current_team_id: null,
      season_end_team_id: null,
      event_id: 77,
      out_days: 7,
      return_day: 108,
      calendar_season_id: 7,
      auto_expand: 1,
      healed_at: null,
      healed_source: null,
      auto_heal_paused: 0,
      legacy_lifecycle: 0,
      last_recalc_at: "2026-12-01T00:00:00.000Z",
      heal_snapshot: null,
  match_id: 900,
};

function fixture(overrides: Partial<Fixture> = {}): Fixture {
  const { injury, ...rest } = overrides;
  return {
    injury: { ...BASE_INJURY, ...(injury ?? {}) },
    clock: {
      team_id: 3,
      season_id: 7,
      earliest_pending: 101,
      last_finished: null,
      has_open: 1,
      match_count: 3,
      has_running_tournament: 1,
      entry_count: 1,
    },
    resolution: {
      match_id: 900,
      kickoff_week: 15,
      kickoff_day: 3,
      season_id: 7,
      season_weeks: 20,
    },
    candidates: [],
    existing: [],
    pending: [],
    backlog: [],
    sweepIds: [],
    snapshotSkipped: [],
    injuryAfter: null,
    openTeam: null,
    deleteChanges: 1,
    insertChanges: 1,
    diffFails: false,
    ...rest,
  };
}

/** dayIndex → kickoff_week/day（absoluteDay 的逆运算）。 */
function kickoff(dayIndex: number): { kickoff_week: number; kickoff_day: number } {
  const week = Math.floor(dayIndex / 7) + 1;
  return { kickoff_week: week, kickoff_day: dayIndex - (week - 1) * 7 + 1 };
}

function candidate(
  matchId: number,
  dayIndex: number,
  status: "pending" | "live" | "finished",
): Record<string, unknown> {
  return {
    match_id: matchId,
    tournament_id: 7,
    tournament_name: "联赛",
    round: 1,
    stage_kind: "group",
    status,
    home_team_id: 3,
    home_team_name: "A",
    away_team_id: 4,
    away_team_name: "B",
    ...kickoff(dayIndex),
    kickoff_time: null,
    season_id: 7,
  };
}

function makeDb(fx: Fixture): FakeDB {
  let injuryReads = 0;
  return new FakeDB((sql, _params, mode) => {
    if (sql.includes("FROM player_team_history h")) {
      return mode === "first" && fx.openTeam != null ? { team_id: fx.openTeam } : null;
    }
    if (sql.includes("WITH pairs AS")) return mode === "all" ? (fx.clock ? [fx.clock] : []) : null;
    if (sql.includes("WITH target AS")) return mode === "all" ? fx.backlog : null;
    if (sql.includes("JOIN match_event me")) {
      injuryReads += 1;
      return injuryReads > 1 && fx.injuryAfter
        ? { ...fx.injury, ...fx.injuryAfter }
        : fx.injury;
    }
    if (sql.includes("FROM injury_miss im JOIN match m") && sql.includes("m.kickoff_week")) {
      return mode === "all" ? fx.pending : null;
    }
    if (sql.includes("FROM injury_miss im JOIN match m")) {
      return mode === "all" ? fx.existing : null;
    }
    if (sql.includes("FROM json_each(?) j")) {
      return mode === "all" ? fx.snapshotSkipped : null;
    }
    if (sql.includes("SELECT i.id") && sql.includes("auto_expand = 1")) {
      return mode === "all" ? fx.sweepIds.map((id) => ({ id })) : null;
    }
    if (sql.includes("UPDATE injury SET last_recalc_diff")) {
      if (fx.diffFails) throw new Error("diff write failed");
      return { meta: { changes: 1 } };
    }
    if (sql.includes("stage_round_window") && sql.includes("LEFT JOIN round_window")) {
      return fx.resolution;
    }
    if (sql.includes("JOIN stage s ON s.id = m.stage_id")) {
      return mode === "all" ? fx.candidates : null;
    }
    if (sql.includes("DELETE FROM injury_miss") && mode === "batch") {
      return { meta: { changes: fx.deleteChanges } };
    }
    if (sql.includes("INSERT INTO injury_miss") && mode === "batch") {
      return { meta: { changes: fx.insertChanges } };
    }
    return { meta: { changes: 1 } };
  });
}

const NOW = "2026-12-05T08:00:00.000Z";

describe("deriveInjuryState（§6.2）", () => {
  const clock: TeamSeasonClock = {
    currentDay: 101,
    seasonClosed: false,
    hasUnscheduled: false,
    matchCount: 1,
    hasEntry: true,
  };
  const base = {
    healedAt: null,
    healedSource: null,
    injuryDay: 100,
    outDays: 7,
    returnDay: 108,
    autoExpand: true,
    autoHealPaused: false,
    legacyLifecycle: false,
    misses: [],
  };

  it("healed 按 healed_source 区分", () => {
    expect(
      deriveInjuryState({ ...base, healedAt: "x", healedSource: "manual" }, clock),
    ).toEqual({ state: "healed", reason: "healed_manual" });
    expect(
      deriveInjuryState({ ...base, healedAt: "x", healedSource: "auto" }, clock),
    ).toEqual({ state: "healed", reason: "healed_auto" });
  });

  it("未到 R → active/before_return；到 R 按模式/暂停/live 分流", () => {
    expect(deriveInjuryState(base, clock)).toEqual({
      state: "active",
      reason: "before_return",
    });
    const atReturn = { ...clock, currentDay: 108 };
    expect(deriveInjuryState({ ...base, autoExpand: false }, atReturn)).toEqual({
      state: "awaiting_schedule",
      reason: "awaiting_manual",
    });
    expect(deriveInjuryState({ ...base, autoHealPaused: true }, atReturn)).toEqual({
      state: "awaiting_schedule",
      reason: "awaiting_paused",
    });
    expect(
      deriveInjuryState(base, atReturn, {
        liveMatchIds: [105],
        finishedMatchIds: [],
      }),
    ).toEqual({ state: "awaiting_schedule", reason: "awaiting_live" });
    expect(deriveInjuryState(base, atReturn)).toEqual({
      state: "awaiting_schedule",
      reason: "awaiting_auto",
    });
  });

  it("无 R：新登记与存量分别落不同 reason", () => {
    const noR = { ...base, injuryDay: null, outDays: null, returnDay: null };
    expect(deriveInjuryState(noR, clock)).toEqual({
      state: "active",
      reason: "missing_duration",
    });
    expect(deriveInjuryState({ ...noR, autoExpand: false }, clock)).toEqual({
      state: "active",
      reason: "manual_no_return",
    });
    expect(deriveInjuryState({ ...noR, legacyLifecycle: true }, clock)).toEqual({
      state: "active",
      reason: "legacy_no_return",
    });
    expect(
      deriveInjuryState(
        { ...noR, legacyLifecycle: true, misses: [{ status: "finished" }] },
        clock,
      ),
    ).toEqual({ state: "healed", reason: "legacy_finished" });
    expect(
      deriveInjuryState(
        { ...noR, legacyLifecycle: true },
        { ...clock, seasonClosed: true },
      ),
    ).toEqual({ state: "healed", reason: "legacy_zero_closed" });
    expect(
      deriveInjuryState(
        { ...noR, legacyLifecycle: true },
        clock,
        { liveMatchIds: [105], finishedMatchIds: [] },
      ),
    ).toEqual({ state: "awaiting_schedule", reason: "awaiting_live" });
  });
});

describe("recalcInjuryLifecycle（§8.2/§8.4）", () => {
  it("补 auto 行、写 last_recalc_at、按 changes 校正并写 diff", async () => {
    const fx = fixture({
      candidates: [
        candidate(103, 103, "pending"),
        candidate(106, 106, "pending"),
      ],
      existing: [{ match_id: 103, source: "auto", status: "pending" }],
      backlog: [{ injury_id: 12, status: "live", match_id: 105 }],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "manual", NOW);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.added).toEqual([106]);
    expect(result.removed).toEqual([]);
    expect(result.state).toBe("active");
    expect(result.stateReason).toBe("before_return");
    expect(result.windowBacklog).toEqual({ liveMatchIds: [105], finishedMatchIds: [] });
    expect(result.dryRun).toBe(false);
    expect(result.lastRecalcAt).toBe("2026-12-01T00:00:00.000Z");

    const batch = db.batchCalls[0];
    expect(batch).toHaveLength(3); // 更新登记 + 插入 + 审计
    expect(batch[0].sql).toContain("UPDATE injury");
    expect(batch[0].params).toEqual([108, 7, NOW, 12]);
    expect(batch[1].sql).toContain("INSERT INTO injury_miss");
    expect(batch[1].sql).toContain("m.status IN ('pending', 'live')");
    expect(batch[1].sql).toContain("(i.healed_at IS NULL OR i.healed_source <> 'manual')");
    expect(batch[1].params).toEqual([12, 106, 100, 108, 900, 3]);
    expect(batch[2].sql).toContain("INSERT INTO audit_log");

    const diffWrite = db.log.find((l) => l.sql.includes("last_recalc_diff"));
    expect(diffWrite).toBeDefined();
    const diff = JSON.parse(String(diffWrite!.params[0]));
    expect(diff).toMatchObject({
      added: [106],
      removed: [],
      reason: "recalc",
      trigger: "manual",
      at: NOW,
    });
  });

  it("删除窗口收缩的自动行；每条语句带 pending/auto/模式守卫", async () => {
    const fx = fixture({
      existing: [{ match_id: 102, source: "auto", status: "pending" }],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "schedule_bulk", NOW);
    expect(result.ok && result.removed).toEqual([102]);
    const del = db.batchCalls[0].find((s) => s.sql.includes("DELETE FROM injury_miss"));
    expect(del!.sql).toContain("source = 'auto'");
    expect(del!.sql).toContain("m.status = 'pending'");
    expect(del!.sql).toContain("auto_expand = 1");
    expect(del!.params).toEqual([12, 102]);
  });

  it("插入被守卫跳过（changes=0）→ skipped，不谎报 added", async () => {
    const fx = fixture({
      candidates: [candidate(106, 106, "pending")],
      insertChanges: 0,
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "manual", NOW);
    expect(result.ok && result.added).toEqual([]);
    expect(result.ok && result.skipped).toEqual([106]);
  });

  it("dryRun 零写入、返回计划值与当前 lastRecalcAt", async () => {
    const fx = fixture({
      candidates: [candidate(106, 106, "pending")],
      existing: [{ match_id: 102, source: "auto", status: "pending" }],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "manual", NOW, {
      dryRun: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dryRun).toBe(true);
    expect(result.added).toEqual([106]);
    expect(result.removed).toEqual([102]);
    expect(db.batchCalls).toHaveLength(0);
  });

  it("手动已伤愈 → 409 injury_healed，带 healConflict/windowBacklog，零写入", async () => {
    const fx = fixture({
      injury: {
        healed_at: "2026-12-01T00:00:00.000Z",
        healed_source: "manual",
      },
      candidates: [
        candidate(106, 106, "pending"),
        candidate(105, 105, "live"),
      ],
      existing: [{ match_id: 101, source: "auto", status: "pending" }],
      backlog: [{ injury_id: 12, status: "live", match_id: 105 }],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "manual", NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("injury_healed");
    expect(result.healConflict).toEqual({
      pendingMatchIds: [105, 106],
      voidMatchIds: [101],
    });
    expect(result.windowBacklog).toEqual({ liveMatchIds: [105], finishedMatchIds: [] });
    expect(result.state).toBe("healed");
    expect(db.batchCalls).toHaveLength(0);
  });

  it("自动伤愈：currentDay > R 时同批写 heal，diff reason=auto_heal", async () => {
    const fx = fixture({
      injury: { healed_at: null, healed_source: null },
      injuryAfter: { healed_at: NOW, healed_source: "auto" },
      clock: {
        team_id: 3,
        season_id: 7,
        earliest_pending: 109,
        last_finished: null,
        has_open: 1,
        match_count: 3,
        has_running_tournament: 1,
      },
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "cron", NOW, {
      actorUserId: null,
    });
    expect(result.ok && result.healed).toBe(true);
    const heal = db.batchCalls[0].find((s) => s.sql.includes("healed_source = 'auto'"));
    expect(heal).toBeDefined();
    expect(heal!.sql).toContain("auto_heal_paused = 0");
    expect(heal!.sql).toContain("?6 = 0");
    expect(heal!.sql).toContain("json_each(?5)");
    expect(heal!.params[4]).toBe("[]");
    const diff = db.log.find((l) => l.sql.includes("last_recalc_diff"));
    expect(JSON.parse(String(diff!.params[0]))).toMatchObject({
      healed: true,
      reason: "auto_heal",
      trigger: "cron",
    });
  });

  it("healed(auto) 窗口内有 pending → 同批撤销伤愈并补行", async () => {
    const fx = fixture({
      injury: { healed_at: "2026-12-01T00:00:00.000Z", healed_source: "auto" },
      injuryAfter: { healed_at: null, healed_source: null },
      candidates: [candidate(106, 106, "pending")],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "schedule_add", NOW);
    expect(result.ok && result.unhealed).toBe(true);
    expect(result.ok && result.added).toEqual([106]);
    expect(db.batchCalls[0][0].sql).toContain("healed_at = NULL");
    expect(db.batchCalls[0][0].sql).toContain("healed_source = 'auto'");
  });

  it("早退错误码：not_auto / out_days_missing / season_mapping_missing / kickoff_missing / not_found", async () => {
    const notAuto = await recalcInjuryLifecycle(
      asDb(makeDb(fixture({ injury: { auto_expand: 0 } }))),
      12,
      "manual",
      NOW,
    );
    expect(notAuto.ok === false && notAuto.code).toBe("not_auto");

    const noDays = await recalcInjuryLifecycle(
      asDb(makeDb(fixture({ injury: { out_days: null, return_day: null } }))),
      12,
      "manual",
      NOW,
    );
    expect(noDays.ok === false && noDays.code).toBe("out_days_missing");

    const noSeason = await recalcInjuryLifecycle(
      asDb(
        makeDb(
          fixture({
            resolution: {
              match_id: 900,
              kickoff_week: 15,
              kickoff_day: 3,
              season_id: null,
              season_weeks: null,
            },
          }),
        ),
      ),
      12,
      "manual",
      NOW,
    );
    expect(noSeason.ok === false && noSeason.code).toBe("season_mapping_missing");

    const noKickoff = await recalcInjuryLifecycle(
      asDb(
        makeDb(
          fixture({
            resolution: {
              match_id: 900,
              kickoff_week: null,
              kickoff_day: null,
              season_id: 7,
              season_weeks: 20,
            },
          }),
        ),
      ),
      12,
      "manual",
      NOW,
    );
    expect(noKickoff.ok === false && noKickoff.code).toBe("kickoff_missing");

    const missingDb = new FakeDB((sql, _p, _m) =>
      sql.includes("JOIN match_event me") ? null : { meta: { changes: 1 } },
    );
    const missing = await recalcInjuryLifecycle(asDb(missingDb), 12, "manual", NOW);
    expect(missing.ok === false && missing.code).toBe("injury_not_found");
  });

  it("diff 尽力写失败不影响响应（last_recalc_at 已同批提交）", async () => {
    const fx = fixture({
      candidates: [candidate(106, 106, "pending")],
      diffFails: true,
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "manual", NOW);
    expect(result.ok).toBe(true);
    expect(db.batchCalls).toHaveLength(1);
  });
});

describe("healInjury（§10.4）", () => {
  it("合并快照 + 只删快照内 pending 行 + 写审计", async () => {
    const fx = fixture({
      pending: [
        { match_id: 101, source: "auto", status: "pending" },
        { match_id: 42, source: "manual", status: "pending" },
      ],
      deleteChanges: 2,
    });
    const db = makeDb(fx);
    const result = await healInjury(asDb(db), 12, NOW, {
      note: "球员已恢复",
      actorUserId: 1,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state).toBe("healed");
    expect(result.stateReason).toBe("healed_manual");
    expect(result.voidedMatchIds).toEqual([101, 42]);
    expect(result.voidedCount).toBe(2);

    const batch = db.batchCalls[0];
    expect(batch).toHaveLength(3);
    expect(batch[0].sql).toContain("json_patch(COALESCE(heal_snapshot, '{}'), ?)");
    expect(batch[0].sql).toContain("healed_at = COALESCE(healed_at, ?)");
    expect(JSON.parse(String(batch[0].params[0]))).toEqual({
      "101": "auto",
      "42": "manual",
    });
    expect(batch[1].sql).toContain("json_each(?)");
    expect(batch[1].sql).toContain("match.status = 'pending'");
    expect(batch[2].sql).toContain("INSERT INTO audit_log");
  });

  it("已手动伤愈且无残留 pending → 幂等，不写第二条审计", async () => {
    const fx = fixture({
      injury: {
        healed_at: "2026-12-01T00:00:00.000Z",
        healed_source: "manual",
        heal_snapshot: '{"101":"auto"}',
      },
      pending: [],
    });
    const db = makeDb(fx);
    const result = await healInjury(asDb(db), 12, NOW);
    expect(result.ok).toBe(true);
    expect(db.batchCalls[0]).toHaveLength(2);
    expect(db.batchCalls[0][1].sql).not.toContain("audit_log");
  });
});

describe("unhealInjury（§10.5）", () => {
  it("从快照恢复行、清 healed 字段、auto 时置 pause、清空快照", async () => {
    const fx = fixture({
      injury: {
        healed_at: "2026-12-01T00:00:00.000Z",
        healed_source: "manual",
        heal_snapshot: '{"101":"auto","42":"manual"}',
      },
      injuryAfter: {
        healed_at: null,
        healed_source: null,
        heal_snapshot: null,
        auto_heal_paused: 1,
      },
      snapshotSkipped: [{ match_id: 42 }],
    });
    const db = makeDb(fx);
    const result = await unhealInjury(asDb(db), 12, NOW, { actorUserId: 1 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.restoredMatchIds).toEqual([101]);
    expect(result.restoredCount).toBe(1);
    expect(result.restoredSkippedMatchIds).toEqual([42]);
    expect(result.autoHealPaused).toBe(true);
    expect(result.healedAt).toBeNull();

    const batch = db.batchCalls[0];
    expect(batch[0].sql).toContain("FROM json_each(?) j");
    expect(batch[0].sql).toContain("ON CONFLICT(injury_id, match_id) DO NOTHING");
    expect(batch[1].sql).toContain("auto_heal_paused = CASE WHEN auto_expand = 1 THEN 1");
    expect(batch[1].sql).toContain("WHERE id = ? AND healed_at IS NOT NULL");
    expect(batch.some((s) => s.sql.includes("INSERT INTO audit_log"))).toBe(true);
  });

  it("未 healed 也恢复残留快照，但不置 pause（单条 UPDATE 保证）", async () => {
    const fx = fixture({
      injury: { healed_at: null, healed_source: null, heal_snapshot: '{"101":"auto"}' },
    });
    const db = makeDb(fx);
    const result = await unhealInjury(asDb(db), 12, NOW);
    expect(result.ok).toBe(true);
    const batch = db.batchCalls[0];
    expect(batch[1].params).toEqual([12]);
    expect(batch[0].params[0]).toBe(12);
  });
});

describe("sweepInjuryLifecycle（§8.9）", () => {
  it("按 last_recalc_at 分页、每条完整重算", async () => {
    const fx = fixture({ sweepIds: [12] });
    const db = makeDb(fx);
    const result = await sweepInjuryLifecycle(asDb(db), NOW, { limit: 80 });
    expect(result.scanned).toBe(1);
    expect(result.recalculated).toBe(1);
    const sweepSql = db.log.find((l) => l.sql.includes("COALESCE(i.healed_source, '') <> 'manual'"));
    expect(sweepSql).toBeDefined();
    expect(sweepSql!.sql).toContain("ORDER BY (i.last_recalc_at IS NULL) DESC");
    expect(sweepSql!.params).toEqual([80]);
  });
});

describe("recalcInjuryLifecycle（有效队 / 跨赛季守卫，spec 2026-12-06 §5.2）", () => {
  const clockAt = (
    teamId: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    team_id: teamId,
    season_id: 7,
    earliest_pending: 101,
    last_finished: null,
    has_open: 1,
    match_count: 3,
    has_running_tournament: 1,
    entry_count: 1,
    ...overrides,
  });

  it("未转会：INSERT 绑定受伤队，不写列同步与归属订正", async () => {
    const fx = fixture({ candidates: [candidate(106, 106, "pending")] });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "manual", NOW);
    expect(result.ok).toBe(true);
    const batch = db.batchCalls[0];
    const insert = batch.find((s) => s.sql.includes("INSERT INTO injury_miss"));
    expect(insert!.sql).toContain("team_id");
    expect(insert!.params).toEqual([12, 106, 100, 108, 900, 3]);
    expect(batch.some((s) => s.sql.includes("UPDATE injury SET current_team_id"))).toBe(false);
    expect(batch.some((s) => s.sql.includes("UPDATE injury_miss SET team_id"))).toBe(false);
  });

  it("换队：时钟/候选/backlog 用开放队，旧 pending 删除、新 pending 带新队，列同步与归属订正进 batch", async () => {
    const fx = fixture({
      openTeam: 4,
      clock: clockAt(4),
      candidates: [candidate(104, 104, "pending")],
      existing: [{ match_id: 102, source: "auto", status: "pending" }],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "player_transfer", NOW);
    expect(result.ok).toBe(true);

    const clockRead = db.log.find((l) => l.sql.includes("WITH pairs AS"));
    expect(JSON.parse(String(clockRead!.params[0]))).toEqual([[4, 7]]);
    const candRead = db.log.find((l) => l.sql.includes("JOIN stage s ON s.id = m.stage_id"));
    expect(candRead!.params.slice(0, 3)).toEqual([4, 4, 7]);
    const backlogRead = db.log.find((l) => l.sql.includes("WITH target AS"));
    expect(JSON.parse(String(backlogRead!.params[0]))[0].teamId).toBe(4);

    const batch = db.batchCalls[0];
    const delIdx = batch.findIndex((s) => s.sql.includes("DELETE FROM injury_miss"));
    const insIdx = batch.findIndex((s) => s.sql.includes("INSERT INTO injury_miss"));
    expect(delIdx).toBeGreaterThanOrEqual(0);
    expect(insIdx).toBeGreaterThan(delIdx);
    expect(batch[insIdx].params).toEqual([12, 104, 100, 108, 900, 4]);

    const syncIdx = batch.findIndex((s) => s.sql.includes("UPDATE injury SET current_team_id"));
    const fixIdx = batch.findIndex((s) => s.sql.includes("UPDATE injury_miss SET team_id"));
    expect(syncIdx).toBeGreaterThan(insIdx);
    expect(fixIdx).toBeGreaterThan(syncIdx);
    expect(batch[syncIdx].params).toEqual([4, 12]);
    expect(batch[fixIdx].params).toEqual([4, 12]);

    const diff = JSON.parse(
      String(db.log.find((l) => l.sql.includes("last_recalc_diff"))!.params[0]),
    );
    expect(diff).toMatchObject({
      added: [104],
      removed: [102],
      teamChanged: true,
      fromTeamId: 3,
      toTeamId: 4,
    });
  });

  it("跨赛季/未报名：team_season_mismatch，零写入并告警", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const clock of [
        clockAt(4, { match_count: 0 }),
        clockAt(4, { entry_count: 0 }),
      ]) {
        const fx = fixture({ openTeam: 4, clock });
        const db = makeDb(fx);
        const result = await recalcInjuryLifecycle(
          asDb(db),
          12,
          "player_transfer",
          NOW,
        );
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.code).toBe("team_season_mismatch");
        expect(db.batchCalls).toHaveLength(0);
        expect(db.log.some((l) => l.sql.includes("last_recalc_diff"))).toBe(false);
        expect(warn).toHaveBeenCalledWith("injury_team_season_mismatch", {
          injuryId: 12,
          from: 3,
          to: 4,
          seasonId: 7,
        });
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("已冻结：不查开放窗口，时钟/候选按 season_end_team_id", async () => {
    const fx = fixture({
      injury: { season_end_team_id: 4 },
      clock: clockAt(4),
      candidates: [candidate(104, 104, "pending")],
    });
    const db = makeDb(fx);
    const result = await recalcInjuryLifecycle(asDb(db), 12, "player_transfer", NOW);
    expect(result.ok).toBe(true);
    expect(db.log.some((l) => l.sql.includes("player_team_history"))).toBe(false);
    const clockRead = db.log.find((l) => l.sql.includes("WITH pairs AS"));
    expect(JSON.parse(String(clockRead!.params[0]))).toEqual([[4, 7]]);
    const candRead = db.log.find((l) => l.sql.includes("JOIN stage s ON s.id = m.stage_id"));
    expect(candRead!.params.slice(0, 2)).toEqual([4, 4]);
    const insert = db.batchCalls[0].find((s) => s.sql.includes("INSERT INTO injury_miss"));
    expect(insert!.params[5]).toBe(4);
  });

  it("unheal：恢复语句按来源绑定有效队与受伤队", async () => {
    const fx = fixture({
      injury: {
        healed_at: "2026-12-01T00:00:00.000Z",
        healed_source: "manual",
        heal_snapshot: '{"101":"auto","42":"manual"}',
        current_team_id: 4,
      },
    });
    const db = makeDb(fx);
    const result = await unhealInjury(asDb(db), 12, NOW);
    expect(result.ok).toBe(true);
    const restore = db.batchCalls[0][0];
    expect(restore.sql).toContain("team_id");
    expect(restore.params).toEqual([12, 4, 3, '{"42":"manual","101":"auto"}']);
  });
});
