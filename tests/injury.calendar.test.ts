import { describe, it, expect } from "vitest";
import {
  absoluteDay,
  buildInjuryCalendar,
  dayOfWeekOfAbsoluteDay,
  formatReturnLabel,
  resolveEventSeason,
  selectInjuryMisses,
  weekOfAbsoluteDay,
  type InjuryMissCandidateRow,
} from "../worker/lib/injuryCalendar";

const candidate = (over: Partial<InjuryMissCandidateRow>): InjuryMissCandidateRow => ({
  matchId: 1,
  tournamentId: 31,
  tournamentName: "S9 | 顶级联赛",
  round: 15,
  stageKind: "round_robin",
  status: "pending",
  homeTeamId: 1,
  awayTeamId: 2,
  homeTeamName: "红队",
  awayTeamName: "蓝队",
  kickoffWeek: 2,
  kickoffDay: 2,
  kickoffTime: "20:00",
  seasonId: 9,
  ...over,
});

describe("虚拟赛历", () => {
  it("absoluteDay：周 1 日 1 = 0，day 7 与 week 2 day 1 相邻", () => {
    expect(absoluteDay(1, 1)).toBe(0);
    expect(absoluteDay(1, 7)).toBe(6);
    expect(absoluteDay(2, 1)).toBe(7);
    expect(absoluteDay(15, 3)).toBe(100);
    expect(absoluteDay(22, 1)).toBe(147);
  });

  it("绝对日 ↔ 周/星期可往返", () => {
    for (let day = 0; day < 7 * 30; day++) {
      expect(absoluteDay(weekOfAbsoluteDay(day), dayOfWeekOfAbsoluteDay(day))).toBe(day);
    }
    expect(weekOfAbsoluteDay(147)).toBe(22);
    expect(dayOfWeekOfAbsoluteDay(147)).toBe(1);
  });

  it("复出文案严格用 Copy Deck：预计第 N 周 周X复出；空值给 —", () => {
    expect(formatReturnLabel(22, 1)).toBe("预计第 22 周 周一复出");
    expect(formatReturnLabel(1, 7)).toBe("预计第 1 周 周日复出");
    expect(formatReturnLabel(3, 4)).toBe("预计第 3 周 周四复出");
    expect(formatReturnLabel(null, 1)).toBe("—");
    expect(formatReturnLabel(3, null)).toBe("—");
    expect(formatReturnLabel(undefined, undefined)).toBe("—");
    expect(formatReturnLabel(0, 1)).toBe("—");
    expect(formatReturnLabel(3, 8)).toBe("—");
  });

  it("buildInjuryCalendar：R = D + N + 1，窗口末尾次日复出", () => {
    const cal = buildInjuryCalendar({
      seasonId: 9,
      seasonWeeks: 30,
      kickoffWeek: 15,
      kickoffDay: 3,
      outDays: 2,
    });
    expect(cal).toEqual({
      seasonId: 9,
      injuryDay: 100,
      injuryWeek: 15,
      injuryDayOfWeek: 3,
      returnDay: 103,
      returnWeek: 15,
      returnDayOfWeek: 6,
      seasonEndsAfterReturn: false,
    });
  });

  it("跨周、跨赛季末时 returnWeek 仍按公式推进", () => {
    const crossWeek = buildInjuryCalendar({
      seasonId: 9,
      seasonWeeks: 30,
      kickoffWeek: 1,
      kickoffDay: 7,
      outDays: 1,
    });
    expect(crossWeek.returnDay).toBe(8);
    expect(crossWeek.returnWeek).toBe(2);
    expect(crossWeek.returnDayOfWeek).toBe(2);

    const beyond = buildInjuryCalendar({
      seasonId: 9,
      seasonWeeks: 20,
      kickoffWeek: 20,
      kickoffDay: 7,
      outDays: 2,
    });
    expect(beyond.returnDay).toBe(142);
    expect(beyond.returnWeek).toBe(21);
    expect(beyond.seasonEndsAfterReturn).toBe(true);
  });

  it("seasonEndsAfterReturn 边界：R 等于赛季天数即视为赛季后", () => {
    const inside = buildInjuryCalendar({
      seasonId: 1,
      seasonWeeks: 3,
      kickoffWeek: 3,
      kickoffDay: 1,
      outDays: 5,
    });
    expect(inside.returnDay).toBe(20);
    expect(inside.seasonEndsAfterReturn).toBe(false);

    const atEnd = buildInjuryCalendar({
      seasonId: 1,
      seasonWeeks: 3,
      kickoffWeek: 3,
      kickoffDay: 1,
      outDays: 6,
    });
    expect(atEnd.returnDay).toBe(21);
    expect(atEnd.seasonEndsAfterReturn).toBe(true);
  });

  it("不变量 1：R = D + N + 1 且窗口 = [D+1, R-1]（防回退到 D+N）", () => {
    for (const outDays of [1, 2, 7, 14, 53]) {
      for (const kickoffDay of [1, 3, 7]) {
        const cal = buildInjuryCalendar({
          seasonId: 1,
          seasonWeeks: 30,
          kickoffWeek: 5,
          kickoffDay,
          outDays,
        });
        expect(cal.returnDay).toBe(cal.injuryDay + outDays + 1);
        // 窗口末端 = R - 1 = D + N，D 当天永不在窗口内。
        expect(cal.returnDay - 1).toBe(cal.injuryDay + outDays);
        expect(cal.returnDay).toBeGreaterThan(cal.injuryDay + 1);
      }
    }
  });

  it("非法输入抛 RangeError（周 < 1、日越界、outDays < 1）", () => {
    const base = { seasonId: 1, seasonWeeks: 30, kickoffWeek: 2, kickoffDay: 1, outDays: 3 };
    expect(() => buildInjuryCalendar({ ...base, kickoffWeek: 0 })).toThrow(RangeError);
    expect(() => buildInjuryCalendar({ ...base, kickoffDay: 0 })).toThrow(RangeError);
    expect(() => buildInjuryCalendar({ ...base, kickoffDay: 8 })).toThrow(RangeError);
    expect(() => buildInjuryCalendar({ ...base, outDays: 0 })).toThrow(RangeError);
  });
});

describe("selectInjuryMisses", () => {
  it("只取同赛季、有开球、D < day < R，并排除事件场", () => {
    const picked = selectInjuryMisses({
      candidates: [
        candidate({ matchId: 1, kickoffWeek: 2, kickoffDay: 1 }), // D 当天：不在窗口
        candidate({ matchId: 2, kickoffWeek: 2, kickoffDay: 2 }), // D+1
        candidate({ matchId: 3, kickoffWeek: 2, kickoffDay: 3 }), // D+2
        candidate({ matchId: 4, kickoffWeek: 2, kickoffDay: 4 }), // R 当天：已复出
        candidate({ matchId: 5, kickoffWeek: 1, kickoffDay: 7, seasonId: 8 }), // 别的赛季
        candidate({ matchId: 6, kickoffWeek: null }), // 未排期
        candidate({ matchId: 2 }), // 事件比赛本身
      ],
      eventMatchId: 2,
      seasonId: 9,
      injuryDay: absoluteDay(2, 1),
      returnDay: absoluteDay(2, 1) + 3,
    });
    expect(picked.map((m) => m.matchId)).toEqual([3]);
    expect(picked[0]).toMatchObject({
      source: "auto",
      kickoffWeek: 2,
      kickoffDay: 3,
      dayIndex: 9,
    });
  });

  it("按开球周→日→时间→matchId 排序，且不筛状态/赛事", () => {
    const picked = selectInjuryMisses({
      candidates: [
        candidate({ matchId: 30, kickoffWeek: 3, kickoffDay: 1, status: "finished" }),
        candidate({ matchId: 10, kickoffWeek: 2, kickoffDay: 3, kickoffTime: "22:00" }),
        candidate({ matchId: 11, kickoffWeek: 2, kickoffDay: 3, kickoffTime: "18:00" }),
        candidate({ matchId: 12, kickoffWeek: 2, kickoffDay: 3, kickoffTime: "18:00" }),
      ],
      eventMatchId: 999,
      seasonId: 9,
      injuryDay: absoluteDay(2, 1),
      returnDay: absoluteDay(3, 1) + 1,
    });
    expect(picked.map((m) => m.matchId)).toEqual([11, 12, 10, 30]);
    expect(picked.some((m) => m.status === "finished")).toBe(true);
  });

  it("out_days = 1：只覆盖 D+1 一场，D+2（= R）已复出", () => {
    const picked = selectInjuryMisses({
      candidates: [
        candidate({ matchId: 2, kickoffWeek: 2, kickoffDay: 2 }), // D+1：缺阵
        candidate({ matchId: 3, kickoffWeek: 2, kickoffDay: 3 }), // R：已复出
      ],
      eventMatchId: 1,
      seasonId: 9,
      injuryDay: absoluteDay(2, 1),
      returnDay: absoluteDay(2, 1) + 2,
    });
    expect(picked.map((m) => m.matchId)).toEqual([2]);
  });

  it("窗口逐日覆盖 [D+1, D+N]，D 与 R 当日均不在窗口", () => {
    for (const outDays of [1, 2, 5]) {
      const injuryDay = absoluteDay(4, 2);
      const returnDay = injuryDay + outDays + 1;
      const rows = Array.from({ length: outDays + 3 }, (_, offset) => {
        const day = injuryDay + offset;
        return candidate({
          matchId: 100 + offset,
          kickoffWeek: weekOfAbsoluteDay(day),
          kickoffDay: dayOfWeekOfAbsoluteDay(day),
        });
      });
      const picked = selectInjuryMisses({
        candidates: rows,
        eventMatchId: 999,
        seasonId: 9,
        injuryDay,
        returnDay,
      });
      expect(picked.map((m) => m.dayIndex)).toEqual(
        Array.from({ length: outDays }, (_, i) => injuryDay + i + 1),
      );
    }
  });
});

describe("resolveEventSeason", () => {
  const fakeDb = (row: unknown) =>
    ({
      prepare: () => ({
        bind: () => ({
          first: async () => row,
        }),
      }),
    }) as unknown as Parameters<typeof resolveEventSeason>[0];

  it("有映射：返回 season 与开球日，reason=null", async () => {
    const res = await resolveEventSeason(
      fakeDb({
        match_id: 500,
        kickoff_week: 15,
        kickoff_day: 3,
        season_id: 9,
        season_weeks: 30,
      }),
      500,
    );
    expect(res).toEqual({
      matchId: 500,
      kickoffWeek: 15,
      kickoffDay: 3,
      seasonId: 9,
      seasonWeeks: 30,
      reason: null,
    });
  });

  it("比赛不存在返回 null（路由据此 404）", async () => {
    expect(await resolveEventSeason(fakeDb(null), 500)).toBeNull();
  });

  it("映射缺失：season_mapping_missing", async () => {
    const res = await resolveEventSeason(
      fakeDb({ match_id: 500, kickoff_week: 15, kickoff_day: 3, season_id: null, season_weeks: null }),
      500,
    );
    expect(res?.reason).toBe("season_mapping_missing");
  });

  it("开球日缺失：kickoff_missing", async () => {
    const res = await resolveEventSeason(
      fakeDb({ match_id: 500, kickoff_week: null, kickoff_day: null, season_id: 9, season_weeks: 30 }),
      500,
    );
    expect(res?.reason).toBe("kickoff_missing");
    expect(res?.seasonId).toBe(9);
  });
});
