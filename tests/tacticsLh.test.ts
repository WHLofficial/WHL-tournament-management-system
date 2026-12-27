// 防线高度四档（shared/tactics.ts）：档位边界、中英名与刻度条素材。
// 刻度条格宽只够放两个汉字，所以中文露在刻度上、英文档名进 title；
// 导入成功提示走 lhName 输出「中文 英文」，任何一处都不允许只剩英文档名。
import { describe, expect, it } from "vitest";
import { LH_TICKS, lhBucket, lhName } from "../shared/tactics";

describe("lhBucket：防线档位边界", () => {
  it("30/31、59/60、89/90 三个分界点", () => {
    expect(lhBucket(1)).toBe(0);
    expect(lhBucket(30)).toBe(0);
    expect(lhBucket(31)).toBe(1);
    expect(lhBucket(59)).toBe(1);
    expect(lhBucket(60)).toBe(2);
    expect(lhBucket(89)).toBe(2);
    expect(lhBucket(90)).toBe(3);
    expect(lhBucket(100)).toBe(3);
  });
});

describe("lhName：档名中英并列", () => {
  it("四档预置值输出「中文 英文」", () => {
    expect(lhName(25)).toBe("低位 Deep");
    expect(lhName(50)).toBe("平衡 Balanced");
    expect(lhName(70)).toBe("高位 High");
    expect(lhName(95)).toBe("激进 Aggressive");
  });

  it("非预置值在档名后带实际数值", () => {
    expect(lhName(60)).toBe("高位 High（60）");
    expect(lhName(31)).toBe("平衡 Balanced（31）");
  });
});

describe("LH_TICKS：刻度条四档逐档有中文", () => {
  it("顺序与 LHS 一致，中文名与 lhName 同口径", () => {
    expect(LH_TICKS).toEqual([
      { en: "Deep", zh: "低位" },
      { en: "Balanced", zh: "平衡" },
      { en: "High", zh: "高位" },
      { en: "Aggressive", zh: "激进" },
    ]);
  });
});
