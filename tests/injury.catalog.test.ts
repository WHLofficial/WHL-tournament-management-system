import { describe, it, expect } from "vitest";
import {
  INJURY_CATALOG,
  INJURY_CATALOG_VERSION,
  INJURY_HARD_MAX_OUT_DAYS,
  INJURY_MAX_OUT_DAYS,
  findInjuryCatalog,
  injuryDrawPool,
  injuryPoolForDays,
  pickInjuryNameAt,
  InjuryCatalogGapError,
} from "../shared/injuries";

// 目录口径：docs/superpowers/specs/2026-12-01-injury-schedule-integration-design.md
// 附录 A（137 条）+ A.1（覆盖检查）。这些断言是数据回归线，改目录必须同步改 spec。
describe("伤病目录（附录 A）", () => {
  it("137 条、name 唯一、全部 active", () => {
    expect(INJURY_CATALOG).toHaveLength(137);
    const names = INJURY_CATALOG.map((it) => it.name);
    expect(new Set(names).size).toBe(137);
    expect(INJURY_CATALOG.every((it) => it.active)).toBe(true);
  });

  it("区间落在 1..84 且 minDays <= maxDays，weight 只允许 1..4", () => {
    for (const it of INJURY_CATALOG) {
      expect(Number.isInteger(it.minDays)).toBe(true);
      expect(Number.isInteger(it.maxDays)).toBe(true);
      expect(it.minDays).toBeGreaterThanOrEqual(1);
      expect(it.minDays).toBeLessThanOrEqual(it.maxDays);
      expect(it.maxDays).toBeLessThanOrEqual(INJURY_HARD_MAX_OUT_DAYS);
      expect(it.weight).toBeGreaterThanOrEqual(1);
      expect(it.weight).toBeLessThanOrEqual(4);
    }
    expect(INJURY_HARD_MAX_OUT_DAYS).toBe(84);
    expect(INJURY_MAX_OUT_DAYS).toBe(53);
    expect(INJURY_CATALOG_VERSION).toBe(4);
  });

  it("17 条长伤 maxDays=84，其余不超过 53", () => {
    expect(INJURY_CATALOG.filter((it) => it.maxDays === 84)).toHaveLength(17);
    expect(INJURY_CATALOG.filter((it) => it.maxDays > 53 && it.maxDays !== 84)).toHaveLength(0);
  });

  it("已删除 knocks 四条，不再有「xx紧张」式命名", () => {
    const names = new Set(INJURY_CATALOG.map((it) => it.name));
    for (const knock of ["鼻出血", "眉骨缝针", "牙齿折断", "肌肉抽筋"]) {
      expect(names.has(knock)).toBe(false);
    }
    expect(INJURY_CATALOG.filter((it) => it.name.includes("紧张"))).toHaveLength(0);
  });

  it("1..53 每天至少 11 条候选，54..84 每天 17 条长伤", () => {
    for (let day = 1; day <= 53; day++) {
      expect(injuryPoolForDays(day).length).toBeGreaterThanOrEqual(11);
    }
    for (let day = 54; day <= 84; day++) {
      expect(injuryPoolForDays(day)).toHaveLength(17);
    }
  });

  it("关键天数候选数与 spec A.1 一致", () => {
    const expected: Record<number, number> = {
      1: 15,
      4: 30,
      5: 31,
      7: 42,
      14: 53,
      21: 64,
      28: 64,
      40: 50,
      46: 36,
      50: 36,
      53: 36,
      54: 17,
      70: 17,
      84: 17,
    };
    for (const [day, count] of Object.entries(expected)) {
      expect(injuryPoolForDays(Number(day)), `第 ${day} 天`).toHaveLength(count);
    }
  });

  it("候选池只按天数选，不看 severity/weight", () => {
    const pool = injuryPoolForDays(3);
    expect(pool.length).toBeGreaterThan(0);
    expect(pool.every((it) => it.minDays <= 3 && 3 <= it.maxDays)).toBe(true);
    // 3 天池里既有轻伤名也有重伤名，说明没有按档位过滤
    expect(pool.some((it) => it.maxDays <= 21)).toBe(true);
    expect(pool.some((it) => it.minDays >= 14)).toBe(false);

    expect(injuryPoolForDays(0)).toEqual([]);
    expect(injuryPoolForDays(85)).toEqual([]);
    expect(injuryPoolForDays(2.5)).toEqual([]);
  });
});

describe("天数优先抽名", () => {
  it("pickInjuryNameAt 按目录顺序累计 weight 命中", () => {
    const pool = injuryPoolForDays(1);
    expect(pool).toHaveLength(15);
    const total = pool.reduce((sum, it) => sum + it.weight, 0);
    expect(pickInjuryNameAt(1, 1).name).toBe(pool[0].name);

    let acc = 0;
    for (const it of pool) {
      acc += it.weight;
      expect(pickInjuryNameAt(1, acc).name).toBe(it.name);
    }
    expect(pickInjuryNameAt(1, total).name).toBe(pool[pool.length - 1].name);
    expect(() => pickInjuryNameAt(1, 0)).toThrow(RangeError);
    expect(() => pickInjuryNameAt(1, total + 1)).toThrow(RangeError);
  });

  it("避免同一条重复：avoid 命中后从池里摘掉", () => {
    const pool = injuryPoolForDays(7);
    const first = pool[0];
    const rest = injuryDrawPool(7, first.name);
    expect(rest.map((it) => it.name)).not.toContain(first.name);
    expect(pickInjuryNameAt(7, 1, first.name).name).toBe(pool[1].name);
  });

  it("空池抛 catalog_gap（500），不是静默回退", () => {
    expect(() => pickInjuryNameAt(0, 1)).toThrow(InjuryCatalogGapError);
    try {
      pickInjuryNameAt(85, 1);
      expect.unreachable("应当抛 catalog_gap");
    } catch (err) {
      expect(err).toBeInstanceOf(InjuryCatalogGapError);
      expect((err as InjuryCatalogGapError).code).toBe("catalog_gap");
      expect((err as InjuryCatalogGapError).outDays).toBe(85);
    }
  });

  it("findInjuryCatalog 仍按名称精确查", () => {
    expect(findInjuryCatalog("跖骨骨折")).not.toBeNull();
    expect(findInjuryCatalog("牙齿折断")).toBeNull();
  });
});
