import { describe, it, expect } from "vitest";
import {
  MAJOR_BUCKETS_84,
  MAJOR_BUCKETS_84_TOTAL,
  MINOR_MAX_OUT_DAYS,
  MINOR_MIN_OUT_DAYS,
  drawInjury,
  drawMajorDuration53,
  drawMajorDuration84,
  drawMinorDays,
  rollInjury,
  rollMajorDays53,
  rollMajorDays84,
  type RandomInt,
} from "../worker/lib/injuryDraw";
import { injuryPoolForDays } from "../shared/injuries";
import { fetchRandomOrgInt } from "../worker/lib/randomSource";

/** 注入固定序列，并断言每次调用的区间，防止实现偷偷换区间。 */
function seq(...values: number[]): RandomInt {
  const queue = [...values];
  return (min, max) => {
    const value = queue.shift();
    if (value === undefined) throw new Error(`randomInt(${min}, ${max}) 调用次数超出预期`);
    expect(value).toBeGreaterThanOrEqual(min);
    expect(value).toBeLessThanOrEqual(max);
    return value;
  };
}

const weightsOf = (days: number) => injuryPoolForDays(days).reduce((s, it) => s + it.weight, 0);

describe("轻伤时长", () => {
  it("drawMinorDays 均匀落在 1..18", () => {
    expect(drawMinorDays(() => 1)).toBe(MINOR_MIN_OUT_DAYS);
    expect(drawMinorDays(() => 18)).toBe(MINOR_MAX_OUT_DAYS);
    const seen = new Set<number>();
    for (let v = 1; v <= 18; v++) seen.add(drawMinorDays(() => v));
    expect([...seen].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 18 }, (_, i) => i + 1),
    );
  });

  it("注入源越界（19 / 0 / 非整数）直接 RangeError", () => {
    expect(() => drawMinorDays(() => 19)).toThrow(RangeError);
    expect(() => drawMinorDays(() => 0)).toThrow(RangeError);
    expect(() => drawMinorDays(() => 1.5)).toThrow(RangeError);
  });
});

describe("重伤 53：两段式", () => {
  it("first < 40 直接取 first，不再抽第二段", () => {
    expect(rollMajorDays53(seq(11))).toBe(11);
    expect(rollMajorDays53(seq(39))).toBe(39);
    const seen = new Set<number>();
    for (let first = 11; first < 40; first++) {
      expect(rollMajorDays53(seq(first))).toBe(first);
      seen.add(first);
    }
    expect(seen.size).toBe(29);
  });

  it("first = 40 时再抽 40..53，取第二段", () => {
    for (let second = 40; second <= 53; second++) {
      expect(rollMajorDays53(seq(40, second))).toBe(second);
    }
    const d = drawMajorDuration53(seq(40, 53));
    expect(d).toEqual({ outDays: 53, durationFirst: 40, durationSecond: 53 });
  });

  it("53 模式不会出现 54+（spec §8.1 不回退到 84）", () => {
    for (let first = 11; first <= 40; first++) {
      const second = first === 40 ? 53 : undefined;
      const days = second === undefined ? rollMajorDays53(seq(first)) : rollMajorDays53(seq(first, second));
      expect(days).toBeLessThanOrEqual(53);
    }
  });
});

describe("重伤 84：分桶", () => {
  it("分桶权重合计 1000，边界与 spec 一致", () => {
    expect(MAJOR_BUCKETS_84_TOTAL).toBe(1000);
    expect(MAJOR_BUCKETS_84.reduce((s, b) => s + b.weight, 0)).toBe(1000);
    expect(MAJOR_BUCKETS_84.map((b) => [b.minDays, b.maxDays, b.weight])).toEqual([
      [11, 21, 450],
      [22, 35, 350],
      [36, 45, 120],
      [46, 53, 50],
      [54, 70, 25],
      [71, 84, 5],
    ]);
  });

  it("票号边界命中正确的桶与桶内天数", () => {
    expect(drawMajorDuration84(seq(1, 11))).toEqual({
      outDays: 11,
      durationTicket: 1,
      durationBucket: "11-21",
    });
    expect(drawMajorDuration84(seq(450, 21)).durationBucket).toBe("11-21");
    expect(drawMajorDuration84(seq(451, 22)).durationBucket).toBe("22-35");
    expect(drawMajorDuration84(seq(800, 35)).durationBucket).toBe("22-35");
    expect(drawMajorDuration84(seq(801, 36)).durationBucket).toBe("36-45");
    expect(drawMajorDuration84(seq(920, 45)).durationBucket).toBe("36-45");
    expect(drawMajorDuration84(seq(921, 46)).durationBucket).toBe("46-53");
    expect(drawMajorDuration84(seq(970, 53)).durationBucket).toBe("46-53");
    expect(drawMajorDuration84(seq(971, 54)).durationBucket).toBe("54-70");
    expect(drawMajorDuration84(seq(995, 70)).durationBucket).toBe("54-70");
    expect(drawMajorDuration84(seq(996, 71)).durationBucket).toBe("71-84");
    expect(drawMajorDuration84(seq(1000, 84))).toEqual({
      outDays: 84,
      durationTicket: 1000,
      durationBucket: "71-84",
    });
  });

  it("1000 个票号全覆盖：桶占比 45/35/12/5/2.5/0.5%，54+ 合计 3%、71+ 0.5%", () => {
    const counts = new Map<string, number>();
    for (let ticket = 1; ticket <= 1000; ticket++) {
      let acc = 0;
      const bucket = MAJOR_BUCKETS_84.find((b) => {
        acc += b.weight;
        return ticket <= acc;
      })!;
      // 桶内天数只取最小值即可，这里只统计桶
      const d = drawMajorDuration84(seq(ticket, bucket.minDays));
      counts.set(d.durationBucket!, (counts.get(d.durationBucket!) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({
      "11-21": 450,
      "22-35": 350,
      "36-45": 120,
      "46-53": 50,
      "54-70": 25,
      "71-84": 5,
    });
    const long = (counts.get("54-70") ?? 0) + (counts.get("71-84") ?? 0);
    expect(long).toBe(30);
    expect(counts.get("71-84")).toBe(5);
  });

  it("rollMajorDays84 只返回天数", () => {
    expect(rollMajorDays84(seq(1000, 84))).toBe(84);
    expect(rollMajorDays84(seq(1, 11))).toBe(11);
  });
});

describe("完整抽选 drawInjury / rollInjury", () => {
  it("轻伤：先抽 1..18，再按该天数池抽名", () => {
    const outDays = 3;
    const pool = injuryPoolForDays(outDays);
    const r = drawInjury({ severity: "minor", maxOutDays: 53, randomInt: seq(outDays, 1) });
    expect(r.outDays).toBe(outDays);
    expect(r.injuryName).toBe(pool[0].name);
    expect(r.draw).toMatchObject({
      v: 2,
      catalogVersion: 4,
      maxOutDays: 53,
      durationPolicy: "two_stage_53",
      nameTicket: 1,
      nameTotal: weightsOf(outDays),
      namePoolCount: pool.length,
    });
    expect(r.draw.fallback).toBeUndefined();
  });

  it("重伤 53：draw 记录两段票号与名字池", () => {
    const r = drawInjury({ severity: "major", maxOutDays: 53, randomInt: seq(40, 40, 1) });
    expect(r.outDays).toBe(40);
    expect(r.draw).toMatchObject({
      maxOutDays: 53,
      durationPolicy: "two_stage_53",
      durationFirst: 40,
      durationSecond: 40,
      namePoolCount: injuryPoolForDays(40).length,
    });
    expect(r.draw.durationTicket).toBeUndefined();
  });

  it("重伤 84：draw 记录 durationTicket/durationBucket", () => {
    const r = drawInjury({ severity: "major", maxOutDays: 84, randomInt: seq(971, 60, 1) });
    expect(r.outDays).toBe(60);
    expect(r.draw).toMatchObject({
      maxOutDays: 84,
      durationPolicy: "buckets_84",
      durationTicket: 971,
      durationBucket: "54-70",
    });
    expect(r.draw.durationFirst).toBeUndefined();
  });

  it("同一天数下总票号 = 池内 weight 之和，最后一张票命中池尾", () => {
    const outDays = 7;
    const pool = injuryPoolForDays(outDays);
    const total = weightsOf(outDays);
    const r = rollInjury({ severity: "minor", maxOutDays: 84, randomInt: seq(outDays, total) });
    expect(r.injuryName).toBe(pool[pool.length - 1].name);
    expect(r.draw.nameTotal).toBe(total);
  });

  it("avoidInjuryName 生效：再抽不会撞刚抽到的名字", () => {
    const outDays = 5;
    const first = injuryPoolForDays(outDays)[0].name;
    const r = drawInjury({
      severity: "minor",
      maxOutDays: 53,
      randomInt: seq(outDays, 1),
      avoidInjuryName: first,
    });
    expect(r.injuryName).not.toBe(first);
    expect(r.injuryName).toBe(injuryPoolForDays(outDays)[1].name);
  });

  it("maxOutDays 只允许 53/84；randomInt 越界尽早炸", () => {
    expect(() =>
      drawInjury({ severity: "major", maxOutDays: 60 as unknown as 53, randomInt: () => 1 }),
    ).toThrow(/invalid_max_out_days/);
    expect(() =>
      drawInjury({ severity: "minor", maxOutDays: 53, randomInt: () => 0 }),
    ).toThrow(RangeError);
  });
});

describe("random.org 元数据", () => {
  const config = { apiKey: "test-key", timeoutMs: 1000 };
  const respond = (random: Record<string, unknown>): typeof fetch =>
    (async () =>
      new Response(JSON.stringify({ result: { random: { data: [7], ...random } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

  it("completionTime 按 RFC3339 字符串记录（spec §10.2）", async () => {
    const time = "2026-12-04T14:30:00.123Z";
    const r = await fetchRandomOrgInt(config, 1, 10, respond({ completionTime: time, bitsUsed: 4, requestsLeft: 9 }));
    expect(r.value).toBe(7);
    expect(r.meta.completionTime).toBe(time);
    expect(r.meta.bitsUsed).toBe(4);
    expect(r.meta.requestsLeft).toBe(9);
  });

  it("completionTime 非字符串时不写入元数据", async () => {
    const r = await fetchRandomOrgInt(config, 1, 10, respond({ completionTime: 1700000000 }));
    expect(r.meta.completionTime).toBeUndefined();
  });
});
