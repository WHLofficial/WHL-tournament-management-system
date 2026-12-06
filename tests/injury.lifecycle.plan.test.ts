// 伤停生命周期纯规划器单测（spec 2026-12-05 §8.2/§8.4/§8.9）。
// 纯函数：无 DB、无 Date.now；只断言规划结果与语句意图。
import { describe, expect, it } from "vitest";
import type { LifecyclePlanInput, PlannedStatement } from "../shared/types";
import {
  MAX_WRITE_STATEMENTS,
  planInjuryLifecycle,
  resolveInjuryWindow,
} from "../worker/lib/injuryLifecyclePlan";

// D = (15-1)*7 + (3-1) = 100；N=7 → R=108，窗口 [101,107]。
const SEASON = {
  seasonId: 7,
  seasonWeeks: 20,
  kickoffWeek: 15,
  kickoffDay: 3,
};

const NOW = "2026-12-05T08:00:00.000Z";

function baseInput(overrides: Partial<LifecyclePlanInput> = {}): LifecyclePlanInput {
  return {
    injury: {
      id: 12,
      teamId: 3,
      eventMatchId: 900,
      outDays: 7,
      returnDay: 108,
      autoExpand: true,
      healedAt: null,
      healedSource: null,
      autoHealPaused: false,
      legacyLifecycle: false,
      ...(overrides.injury ?? {}),
    },
    season: "season" in overrides ? (overrides.season ?? null) : SEASON,
    candidates: overrides.candidates ?? [],
    existing: overrides.existing ?? [],
    currentDay: overrides.currentDay ?? 101,
    seasonClosed: overrides.seasonClosed ?? false,
    hasUnscheduled: overrides.hasUnscheduled ?? false,
    now: overrides.now ?? NOW,
    trigger: overrides.trigger ?? "manual",
    opts: overrides.opts ?? {},
  };
}

const kinds = (statements: PlannedStatement[]) => statements.map((s) => s.kind);

function pending(matchId: number, dayIndex: number, kickoffTime: string | null = null) {
  return { matchId, dayIndex, status: "pending" as const, kickoffTime };
}

describe("resolveInjuryWindow（§6.2 / §8.2 第 4 步）", () => {
  it("out_days 现算 R = D + N + 1", () => {
    expect(resolveInjuryWindow({ outDays: 7, returnDay: 999 }, SEASON)).toEqual({
      injuryDay: 100,
      outDays: 7,
      returnDay: 108,
    });
  });

  it("只有 return_day 时按 N = R - D - 1 反推", () => {
    expect(resolveInjuryWindow({ outDays: null, returnDay: 108 }, SEASON)).toEqual({
      injuryDay: 100,
      outDays: 7,
      returnDay: 108,
    });
  });

  it("缺赛季 / 缺天数 / 非法 kickoff 返回 null", () => {
    expect(resolveInjuryWindow({ outDays: 7, returnDay: 108 }, null)).toBeNull();
    expect(resolveInjuryWindow({ outDays: null, returnDay: null }, SEASON)).toBeNull();
    expect(
      resolveInjuryWindow({ outDays: 7, returnDay: 108 }, { kickoffWeek: 0, kickoffDay: 1 }),
    ).toBeNull();
  });
});

describe("planInjuryLifecycle 基础增删（§8.2/§8.3）", () => {
  it("保留手工行、冻结已开赛行、删除窗口收缩的自动行", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [
          pending(103, 103),
          pending(104, 104),
          { matchId: 105, dayIndex: 105, status: "live", kickoffTime: null },
          pending(106, 106),
          { matchId: 107, dayIndex: 107, status: "finished", kickoffTime: null },
        ],
        existing: [
          { matchId: 103, source: "auto", status: "pending" },
          { matchId: 104, source: "manual", status: "pending" },
          { matchId: 102, source: "auto", status: "pending" },
          { matchId: 99, source: "auto", status: "finished" },
        ],
      }),
    );

    expect(plan.injuryDay).toBe(100);
    expect(plan.returnDay).toBe(108);
    expect(plan.desired).toEqual([103, 105, 106]);
    expect(plan.added).toEqual([105, 106]);
    expect(plan.removed).toEqual([102]);
    expect(plan.windowBacklog).toEqual({ liveMatchIds: [105], finishedMatchIds: [107] });
    expect(plan.healed).toBe(false);
    expect(plan.unhealed).toBe(false);
    expect(kinds(plan.statements)).toEqual([
      "update_injury",
      "delete",
      "insert",
      "insert",
      "audit",
    ]);
    expect(plan.statements.filter((s) => s.kind === "delete")).toEqual([
      { kind: "delete", injuryId: 12, matchId: 102 },
    ]);
  });

  it("1 天伤只覆盖 D+1；D+2=R 即使传进候选也不入选（§5.1）", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        injury: { outDays: 1, returnDay: 102 },
        candidates: [pending(101, 101), pending(102, 102)],
        existing: [],
      }),
    );
    expect(plan.returnDay).toBe(102);
    expect(plan.desired).toEqual([101]);
    expect(plan.added).toEqual([101]);
  });

  it("已开赛/已完赛的现有行永不被删除（§8.7）", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [],
        existing: [
          { matchId: 105, source: "auto", status: "live" },
          { matchId: 101, source: "auto", status: "finished" },
        ],
      }),
    );
    expect(plan.removed).toEqual([]);
    expect(plan.windowBacklog).toEqual({ liveMatchIds: [], finishedMatchIds: [] });
  });

  it("窗口外手工 pending 行保留，并进入 healConflict.voidMatchIds", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        injury: { healedSource: "manual", healedAt: "2026-12-01T00:00:00.000Z" },
        candidates: [pending(106, 106), pending(101, 101)],
        existing: [
          { matchId: 101, source: "auto", status: "pending" },
          { matchId: 42, source: "manual", status: "pending" },
        ],
      }),
    );
    expect(plan.manualHealed).toBe(true);
    expect(plan.statements).toEqual([]);
    expect(plan.added).toEqual([]);
    expect(plan.removed).toEqual([]);
    expect(plan.healConflict).toEqual({
      pendingMatchIds: [106],
      // 窗口外手工行没有 dayIndex，排序时排在窗口内行之后（fallback: dayIndex=MAX → matchId）。
      voidMatchIds: [101, 42],
    });
  });
});

describe("自动结案与撤销（§6.6 / §8.4 第 1/6 步 / §8.8）", () => {
  it("currentDay > R 且无未完成行 → healed，并生成 heal 语句", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        currentDay: 109,
        candidates: [],
        existing: [{ matchId: 101, source: "auto", status: "finished" }],
      }),
    );
    expect(plan.healed).toBe(true);
    expect(kinds(plan.statements)).toEqual(["update_injury", "audit", "heal"]);
    const heal = plan.statements.find((s) => s.kind === "heal");
    expect(heal).toMatchObject({
      kind: "heal",
      injuryId: 12,
      healedAt: NOW,
      guard: { seasonClosed: false, currentDay: 109, hasUnscheduled: false },
    });
  });

  it("currentDay == R 当天不结案（宽限 1 天）", () => {
    const plan = planInjuryLifecycle(baseInput({ currentDay: 108 }));
    expect(plan.healed).toBe(false);
    expect(kinds(plan.statements)).not.toContain("heal");
  });

  it("auto_heal_paused / hasUnscheduled / 未完成行 / live backlog 都阻止结案", () => {
    const paused = planInjuryLifecycle(
      baseInput({ currentDay: 109, injury: { autoHealPaused: true } }),
    );
    expect(paused.healed).toBe(false);

    const unscheduled = planInjuryLifecycle(
      baseInput({ currentDay: 109, hasUnscheduled: true }),
    );
    expect(unscheduled.healed).toBe(false);

    const pendingRow = planInjuryLifecycle(
      baseInput({
        currentDay: 109,
        existing: [{ matchId: 42, source: "manual", status: "pending" }],
      }),
    );
    expect(pendingRow.healed).toBe(false);

    const liveBacklog = planInjuryLifecycle(
      baseInput({
        currentDay: 109,
        candidates: [{ matchId: 106, dayIndex: 106, status: "live", kickoffTime: null }],
      }),
    );
    expect(liveBacklog.healed).toBe(false);
    expect(liveBacklog.added).toEqual([106]);
  });

  it("seasonClosed 时不等 R 就结案", () => {
    const plan = planInjuryLifecycle(
      baseInput({ currentDay: 90, seasonClosed: true }),
    );
    expect(plan.healed).toBe(true);
  });

  it("healed(auto) 且窗口内出现新 pending → 撤销伤愈并补行", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        injury: { healedAt: "2026-12-01T00:00:00.000Z", healedSource: "auto" },
        candidates: [pending(106, 106)],
      }),
    );
    expect(plan.unhealed).toBe(true);
    expect(plan.healed).toBe(false);
    expect(plan.added).toEqual([106]);
    expect(kinds(plan.statements)).toEqual([
      "unheal",
      "update_injury",
      "insert",
      "audit",
    ]);
  });

  it("healed(auto) 无新比赛 → 不撤销、不重复结案", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        injury: { healedAt: "2026-12-01T00:00:00.000Z", healedSource: "auto" },
        currentDay: 109,
      }),
    );
    expect(plan.unhealed).toBe(false);
    expect(plan.healed).toBe(false);
    expect(kinds(plan.statements)).toEqual(["update_injury"]);
  });
});

describe("补录 / 预演 / 幂等 / 上限（§8.2 第 13/14 步 / §10.3.1）", () => {
  it("insertOnly 只补 live/finished，不删除、不撤销、不结案", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [pending(103, 103), { matchId: 105, dayIndex: 105, status: "live", kickoffTime: null }, { matchId: 107, dayIndex: 107, status: "finished", kickoffTime: null }],
        existing: [{ matchId: 102, source: "auto", status: "pending" }],
        opts: { insertOnly: true },
      }),
    );
    expect(plan.removed).toEqual([]);
    expect(plan.added).toEqual([105, 107]);
    expect(kinds(plan.statements)).toEqual(["update_injury", "insert", "insert", "audit"]);
    const update = plan.statements.find((s) => s.kind === "update_injury");
    expect(update).toMatchObject({ insertOnly: true, returnDay: 108 });
  });

  it("includeFinished 把窗口内完赛场次也补进来", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [{ matchId: 104, dayIndex: 104, status: "finished", kickoffTime: null }],
        opts: { includeFinished: true },
      }),
    );
    expect(plan.added).toEqual([104]);
  });

  it("dryRun 不生成语句，added/removed 是完整计划值", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [pending(106, 106)],
        existing: [{ matchId: 102, source: "auto", status: "pending" }],
        opts: { dryRun: true },
      }),
    );
    expect(plan.dryRun).toBe(true);
    expect(plan.statements).toEqual([]);
    expect(plan.added).toEqual([106]);
    expect(plan.removed).toEqual([102]);
  });

  it("幂等：已收敛时只更新 last_recalc_at", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [pending(103, 103)],
        existing: [{ matchId: 103, source: "auto", status: "pending" }],
      }),
    );
    expect(plan.added).toEqual([]);
    expect(plan.removed).toEqual([]);
    expect(kinds(plan.statements)).toEqual(["update_injury"]);
  });

  it("超过 80 条整批上限：removed 优先、按赛历截断、partial=true", () => {
    // N=84 → 窗口 [101,184]，恰好 84 个候选日。
    const candidates = Array.from({ length: 84 }, (_, i) => pending(1000 + i, 101 + i));
    const stale = Array.from({ length: 20 }, (_, i) => ({
      matchId: 500 + i,
      source: "auto" as const,
      status: "pending" as const,
    }));
    const plan = planInjuryLifecycle(
      baseInput({
        injury: { outDays: 84, returnDay: 185 },
        candidates,
        existing: stale,
      }),
    );
    // 固定开销 2（更新+审计）+ 77 条增删；removed 先占 20，added 剩 57。
    expect(plan.partial).toBe(true);
    expect(plan.removed).toHaveLength(20);
    expect(plan.added).toHaveLength(57);
    // 固定开销预留 2 条（撤销 + 更新），本轮没有撤销语句，故实际 79 条 ≤ 80。
    expect(plan.statements.length).toBeLessThanOrEqual(MAX_WRITE_STATEMENTS);
    expect(plan.statements).toHaveLength(79);
    expect(plan.added[0]).toBe(1000);
    expect(plan.added[56]).toBe(1056);
  });

  it("增删按 dayIndex → kickoffTime → matchId 排序", () => {
    const plan = planInjuryLifecycle(
      baseInput({
        candidates: [
          pending(11, 103, "20:00"),
          pending(10, 103, "18:00"),
          pending(12, 102),
        ],
        existing: [],
      }),
    );
    expect(plan.added).toEqual([12, 10, 11]);
  });
});
