// 钉子豁免规则的单元测试：只测 withoutPinCausedViolations 的边界，
// 不碰求解器/路由。容量违规用 matchId=0 + segmentId/day/time 指向档位，
// 间隔违规用 matchId/relatedMatchId 指向两场。
import { describe, expect, it } from "vitest";
import { withoutPinCausedViolations } from "../worker/lib/kickoffSeason";
import type { SeasonViolation } from "../worker/lib/kickoffSeason";

const capacity = (segmentId: number, day: number, time: string): SeasonViolation => ({
  matchId: 0,
  level: "hard",
  segmentId,
  day,
  time,
  reason: `第 ${day} 天 ${time} 档超出容量 2/1`,
});

const gap = (matchId: number, relatedMatchId: number): SeasonViolation => ({
  matchId,
  relatedMatchId,
  level: "hard",
  teamId: 2,
  reason: "队伍 2 间隔 3.0h < 48h",
});

const PIN_SLOTS = [{ segmentId: 201, day: 2, time: "18:00" }];

describe("withoutPinCausedViolations", () => {
  it("移除钉子档位上的容量违规", () => {
    const v = capacity(201, 2, "18:00");
    expect(withoutPinCausedViolations([v], [9001], PIN_SLOTS)).toEqual([]);
  });

  it("保留同段其他档位的容量违规", () => {
    const v = capacity(201, 2, "21:00");
    expect(withoutPinCausedViolations([v], [9001], PIN_SLOTS)).toEqual([v]);
  });

  it("钉子存在时仍保留两场非钉子之间的间隔违规", () => {
    const v = gap(9002, 9003);
    expect(withoutPinCausedViolations([v], [9001], PIN_SLOTS)).toEqual([v]);
  });

  it("移除 relatedMatchId 是钉子的间隔违规", () => {
    const v = gap(9002, 9001);
    expect(withoutPinCausedViolations([v], [9001], PIN_SLOTS)).toEqual([]);
  });

  it("没有钉子时原样返回", () => {
    const list = [capacity(201, 2, "18:00"), gap(9002, 9001)];
    expect(withoutPinCausedViolations(list, [], [])).toBe(list);
  });
});
