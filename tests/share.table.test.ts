// 表卡纯几何助手：画布加宽 / 列布局 / 队徽列预载地址与格子定位。
// canvas 绘制本身没有测试环境，由 Task 4 的截图视觉验收覆盖。
import { describe, expect, it } from "vitest";
import {
  CARD_W,
  tableBadgeBox,
  tableBadgeLogoUrls,
  tableBudgetWidths,
  tableCardMetrics,
  tableColumnLayout,
  tableStrongCol,
} from "../src/lib/share";

describe("tableCardMetrics", () => {
  it("默认宽 890：内容区 794、二维码 chip 左缘 772", () => {
    expect(tableCardMetrics()).toEqual({ width: 890, contentW: 794, chipX: 772 });
    expect(CARD_W).toBe(890);
    expect(tableCardMetrics(CARD_W)).toEqual(tableCardMetrics());
  });

  it("加宽到 954：内容区与二维码 chip 同步右移（两侧 48、距右 34 不变）", () => {
    expect(tableCardMetrics(954)).toEqual({ width: 954, contentW: 858, chipX: 836 });
  });
});

describe("tableColumnLayout", () => {
  const baseWeights = [40, 230, 54.5, 54.5, 54.5, 54.5, 54.5, 54.5, 52, 61, 84];

  it("默认 11 列权重在 890 宽下归一化，左缘从 48 起", () => {
    const { colWs, colLeft } = tableColumnLayout(baseWeights);
    expect(colWs.reduce((a, b) => a + b, 0)).toBeCloseTo(794, 6);
    expect(colLeft[0]).toBe(48);
    expect(colLeft[1] - colLeft[0]).toBeCloseTo(colWs[0], 6);
    expect(colLeft[colLeft.length - 1] + colWs[colWs.length - 1]).toBeCloseTo(48 + 794, 6);
  });

  it("加宽到 954 且追加 64 权重的队徽列：原 11 列按比例放大，总宽 858", () => {
    const weights = [...baseWeights, 64];
    const { colWs, colLeft } = tableColumnLayout(weights, 954);
    const wsum = weights.reduce((a, b) => a + b, 0);
    expect(colWs).toHaveLength(12);
    expect(colWs.reduce((a, b) => a + b, 0)).toBeCloseTo(858, 6);
    expect(colWs[11]).toBeCloseTo((64 / wsum) * 858, 6);
    expect(colLeft[11] + colWs[11]).toBeCloseTo(48 + 858, 6);
  });

  it("不传 colWidths 时由 columns 均分", () => {
    const { colWs } = tableColumnLayout([1, 1, 1], 954);
    for (const cw of colWs) expect(cw).toBeCloseTo(286, 6);
  });

  it("权重和 <= 0 时退化为均分，不产生 NaN/Infinity", () => {
    for (const weights of [
      [0, 0, 0],
      [-1, 1],
      [-2, -1],
    ]) {
      const { colWs, colLeft } = tableColumnLayout(weights, 890);
      expect(colWs).toHaveLength(weights.length);
      for (const cw of colWs) expect(cw).toBeCloseTo(794 / weights.length, 6);
      expect(colLeft[0]).toBe(48);
      expect(colLeft[weights.length - 1] + colWs[weights.length - 1]).toBeCloseTo(48 + 794, 6);
    }
    expect(tableColumnLayout([], 890)).toEqual({ colWs: [], colLeft: [] });
  });
});

describe("tableBudgetWidths", () => {
  it("队徽列预算恒为 32px 徽标盒：row[badgeCol] 非空或为空都不变", () => {
    expect(tableBudgetWidths([24, 180, 0, 90], 2, 32)).toEqual([24, 180, 32, 90]);
    expect(tableBudgetWidths([24, 180, 240, 90], 2, 32)).toEqual([24, 180, 32, 90]);
    // 缺省 / 越界 badgeCol 原样返回
    expect(tableBudgetWidths([24, 180, 0], null, 32)).toEqual([24, 180, 0]);
    expect(tableBudgetWidths([24, 180, 0], 9, 32)).toEqual([24, 180, 0]);
  });

  it("队徽列邻列按徽标盒让位，不被空/超长 row[badgeCol] 文本挤占或贴住", () => {
    const { colWs, colLeft } = tableColumnLayout([1, 3, 1], 890);
    const badgeCol = 2;
    const box = tableBadgeBox(colLeft[badgeCol], colWs[badgeCol], 0, 64, 32);
    const center = colLeft[badgeCol] + colWs[badgeCol] / 2;
    for (const budget of [
      tableBudgetWidths([30, 100, 0], badgeCol, 32),
      tableBudgetWidths([30, 100, 300], badgeCol, 32),
    ]) {
      // 邻列计算的徽标左/右缘与 32px 徽标盒完全一致（左邻让出 20/12px 间距后不压徽标）
      expect(center - budget[badgeCol] / 2).toBeCloseTo(box.x, 6);
      expect(budget[badgeCol]).toBe(32);
      expect(center + budget[badgeCol] / 2).toBeCloseTo(box.x + 32, 6);
    }
  });
});

describe("tableStrongCol", () => {
  it("未传 strongCol 时默认末列", () => {
    expect(tableStrongCol(undefined, 11, null)).toBe(10);
    expect(tableStrongCol(undefined, 12, 9)).toBe(11);
  });

  it("默认末列恰好是队徽列时回退前一列，不再把队徽列当加粗列", () => {
    expect(tableStrongCol(undefined, 12, 11)).toBe(10);
  });

  it("显式 strongCol 始终生效", () => {
    expect(tableStrongCol(9, 12, 11)).toBe(9);
  });
});

describe("tableBadgeLogoUrls", () => {
  it("与 shown 行平行：缺项 / null badge / 无 logoUrl 返回 null（不预载）", () => {
    expect(
      tableBadgeLogoUrls(
        [
          { name: "A", logoUrl: "https://x/a.png" },
          null,
          { name: "B" },
          { name: "C", logoUrl: null },
          { name: "D", logoUrl: "" },
        ],
        5,
      ),
    ).toEqual(["https://x/a.png", null, null, null, null]);
  });

  it("badges 缺省或短于 shown 时后补 null；多于 shown 时截断（按 shown 同序截取）", () => {
    expect(tableBadgeLogoUrls(undefined, 3)).toEqual([null, null, null]);
    expect(tableBadgeLogoUrls([{ name: "A", logoUrl: "u1" }], 3)).toEqual(["u1", null, null]);
    expect(
      tableBadgeLogoUrls([{ name: "A", logoUrl: "u1" }, { name: "B", logoUrl: "u2" }], 1),
    ).toEqual(["u1"]);
  });
});

describe("tableBadgeBox", () => {
  it("32px 队徽在列内水平居中、64 行高内垂直居中", () => {
    // 列 [48, 132)：中心 90 → x = 90 − 16 = 74；行 [100, 164)：y = 100 + 16 = 116
    expect(tableBadgeBox(48, 84, 100, 64, 32)).toEqual({ x: 74, y: 116 });
  });
});
