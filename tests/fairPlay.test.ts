import { describe, expect, it } from "vitest";
import {
  DEFAULT_FAIR_PLAY_COEFFS,
  fairPlayByEntry,
  fairPlayPoints,
  normalizeFairPlayCoeffs,
  parseFairPlayCoeffs,
} from "../shared/fairPlay";
import type { FairPlayCardEvent, FairPlayCoeffs } from "../shared/fairPlay";

describe("fairPlayPoints", () => {
  it("默认系数（黄 1 红 2）与自定义系数", () => {
    expect(fairPlayPoints(2, 1)).toBe(4);
    expect(fairPlayPoints(2, 1, { yellow: 3, red: 5 })).toBe(11);
  });

  it("无牌或系数为 0 时得 0 分", () => {
    expect(fairPlayPoints(0, 0)).toBe(0);
    expect(fairPlayPoints(5, 3, { yellow: 0, red: 0 })).toBe(0);
    expect(DEFAULT_FAIR_PLAY_COEFFS).toEqual({ yellow: 1, red: 2 });
  });
});

describe("normalizeFairPlayCoeffs", () => {
  it("缺省/非对象/非法字段逐项回退默认值", () => {
    expect(normalizeFairPlayCoeffs(undefined)).toEqual({ yellow: 1, red: 2 });
    expect(normalizeFairPlayCoeffs(null)).toEqual({ yellow: 1, red: 2 });
    expect(normalizeFairPlayCoeffs("x")).toEqual({ yellow: 1, red: 2 });
    expect(normalizeFairPlayCoeffs(42)).toEqual({ yellow: 1, red: 2 });
    expect(normalizeFairPlayCoeffs([1, 2])).toEqual({ yellow: 1, red: 2 });
    expect(normalizeFairPlayCoeffs({ yellow: -1, red: "a" })).toEqual({ yellow: 1, red: 2 });
  });

  it("合法值保留，部分字段合法时另一字段回退默认", () => {
    expect(normalizeFairPlayCoeffs({ yellow: 0, red: 99 })).toEqual({ yellow: 0, red: 99 });
    expect(normalizeFairPlayCoeffs({ yellow: 5 })).toEqual({ yellow: 5, red: 2 });
    expect(normalizeFairPlayCoeffs({ red: 0 })).toEqual({ yellow: 1, red: 0 });
  });

  it("越界整数/小数/非有限数逐项回退默认值（固定行为：字段级回退）", () => {
    expect(normalizeFairPlayCoeffs({ yellow: 100, red: 3 })).toEqual({ yellow: 1, red: 3 });
    expect(normalizeFairPlayCoeffs({ yellow: 1.5, red: -1 })).toEqual({ yellow: 1, red: 2 });
    expect(normalizeFairPlayCoeffs({ yellow: Number.NaN, red: Number.POSITIVE_INFINITY })).toEqual({
      yellow: 1,
      red: 2,
    });
  });

  it("返回新对象，修改结果不会污染默认系数", () => {
    const normalized = normalizeFairPlayCoeffs(undefined);
    normalized.yellow = 9;
    expect(DEFAULT_FAIR_PLAY_COEFFS).toEqual({ yellow: 1, red: 2 });
  });
});

describe("parseFairPlayCoeffs", () => {
  it("接受 0–99 的整数对（含边界）", () => {
    expect(parseFairPlayCoeffs({ yellow: 1, red: 2 })).toEqual({ yellow: 1, red: 2 });
    expect(parseFairPlayCoeffs({ yellow: 0, red: 99 })).toEqual({ yellow: 0, red: 99 });
  });

  it("缺字段、负数、越界、小数、字符串、null、数组一律返回 null", () => {
    const invalid: unknown[] = [
      undefined,
      null,
      "x",
      42,
      [],
      [1, 2],
      {},
      { yellow: 1 },
      { red: 2 },
      { yellow: -1, red: 2 },
      { yellow: 1, red: -1 },
      { yellow: 100, red: 2 },
      { yellow: 1, red: 100 },
      { yellow: 1.5, red: 2 },
      { yellow: 1, red: 2.5 },
      { yellow: "1", red: 2 },
      { yellow: 1, red: "2" },
      { yellow: Number.NaN, red: 2 },
    ];
    for (const raw of invalid) {
      expect(parseFairPlayCoeffs(raw), JSON.stringify(raw)).toBeNull();
    }
  });
});

const DEFAULT: FairPlayCoeffs = { yellow: 1, red: 2 };

describe("fairPlayByEntry", () => {
  const events: FairPlayCardEvent[] = [
    // 同场同人 yellow + red_2y：黄牌不计，只计 red_2y 的 2 分
    { matchId: 1, round: 1, entryId: 10, playerId: 100, type: "yellow" },
    { matchId: 1, round: 1, entryId: 10, playerId: 100, type: "red_2y" },
    // 同场另一人的黄牌正常计数
    { matchId: 1, round: 1, entryId: 10, playerId: 101, type: "yellow" },
    // 不同场同球员的黄牌正常累计（red_2y 只排除同场同人）
    { matchId: 2, round: 2, entryId: 10, playerId: 100, type: "yellow" },
    // 直接红牌计 2 分
    { matchId: 2, round: 2, entryId: 10, playerId: 102, type: "red" },
    // 另一队：1 张黄牌
    { matchId: 1, round: 1, entryId: 20, playerId: 200, type: "yellow" },
    // 非牌事件不计分
    { matchId: 1, round: 1, entryId: 20, playerId: 201, type: "goal" },
    { matchId: 1, round: 1, entryId: 20, playerId: 202, type: "injury_minor" },
    // 只有非牌事件的 entry：不产生 fairPlay 条目
    { matchId: 11, round: 1, entryId: 30, playerId: 5, type: "goal" },
  ];

  it("按 entry 汇总黄/红牌积分，red_2y 同场同人黄牌不计", () => {
    const map = fairPlayByEntry(events);
    // entry 10：黄 2（player101 第1场 + player100 第2场）× 1 + 红 2（red_2y + red）× 2 = 6
    expect(map.get(10)).toBe(6);
    // entry 20：1 张黄牌 = 1
    expect(map.get(20)).toBe(1);
    // 无事件 entry 不在 Map 中（调用方以 ?? 0 兜底）
    expect(map.get(999)).toBeUndefined();
    expect(map.get(999) ?? 0).toBe(0);
    // 只有非牌事件的 entry 同样不建键（先显式断言 undefined，避免 ?? 0 断言空转）
    expect(map.get(30)).toBeUndefined();
    expect(map.has(30)).toBe(false);
    expect(map.get(30) ?? 0).toBe(0);
  });

  it("自定义系数生效", () => {
    const map = fairPlayByEntry(events, { yellow: 3, red: 5 });
    expect(map.get(10)).toBe(2 * 3 + 2 * 5);
    expect(map.get(20)).toBe(3);
  });

  it("red_2y 出现在 yellow 之前也能排除同场黄牌", () => {
    const map = fairPlayByEntry(
      [
        { matchId: 5, round: 1, entryId: 1, playerId: 7, type: "red_2y" },
        { matchId: 5, round: 1, entryId: 1, playerId: 7, type: "yellow" },
      ],
      DEFAULT
    );
    expect(map.get(1)).toBe(2);
  });

  it("空事件返回空 Map", () => {
    expect(fairPlayByEntry([]).size).toBe(0);
  });
});
