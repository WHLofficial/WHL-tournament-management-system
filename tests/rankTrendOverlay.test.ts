// 钉住气泡与数据锚点的纯定位函数（src/lib/rankTrendOverlay.ts）。
// 这层不碰 DOM：只按绘图区/气泡尺寸与数据点计算坐标，供 RankTrendChart 直接使用。
import { describe, expect, it } from "vitest";
import {
  anchorForTrendPoint,
  computePinnedPosition,
  trendRoundIndexAtX,
} from "../src/lib/rankTrendOverlay";

describe("computePinnedPosition 钉住气泡定位", () => {
  const base = {
    plotWidth: 320,
    plotHeight: 236,
    bubbleWidth: 120,
    bubbleHeight: 80,
  };

  it("空间充足时放在锚点上方并水平居中（gap 8、edge 8）", () => {
    expect(
      computePinnedPosition({ ...base, anchorX: 160, anchorY: 100 }),
    ).toEqual({ left: 100, top: 12, placement: "above" });
  });

  it("水平方向夹紧在左右边距内", () => {
    expect(
      computePinnedPosition({ ...base, anchorX: 300, anchorY: 100 }).left,
    ).toBe(192);
    expect(
      computePinnedPosition({ ...base, anchorX: 10, anchorY: 100 }).left,
    ).toBe(8);
  });

  it("气泡比绘图区还宽时仍夹紧到左边距", () => {
    expect(
      computePinnedPosition({
        ...base,
        bubbleWidth: 400,
        anchorX: 160,
        anchorY: 100,
      }).left,
    ).toBe(8);
  });

  it("上方空间不足时翻到下方", () => {
    expect(
      computePinnedPosition({ ...base, anchorX: 160, anchorY: 40 }),
    ).toEqual({ left: 100, top: 48, placement: "below" });
  });

  it("上方空间足够时保持上方", () => {
    expect(
      computePinnedPosition({ ...base, anchorX: 160, anchorY: 220 }),
    ).toEqual({ left: 100, top: 132, placement: "above" });
  });

  it("高度极窄时下方位置仍夹紧到边距", () => {
    expect(
      computePinnedPosition({
        ...base,
        plotHeight: 90,
        anchorX: 160,
        anchorY: 40,
      }),
    ).toEqual({ left: 100, top: 8, placement: "below" });
  });
});

describe("anchorForTrendPoint 数据锚点", () => {
  const plot = { plotWidth: 320, plotHeight: 236 };

  it("三轮时按 Recharts 点刻度首尾贴边（30 / 169 / 308）且第 1 名贴顶部", () => {
    const anchors = [0, 1, 2].map((roundIndex) =>
      anchorForTrendPoint({
        ...plot,
        roundIndex,
        roundCount: 3,
        rank: 1,
        tickMax: 12,
      }),
    );
    expect(anchors[0].x).toBeCloseTo(30, 6);
    expect(anchors[1].x).toBeCloseTo(169, 6);
    expect(anchors[2].x).toBeCloseTo(308, 6);
    for (const anchor of anchors) expect(anchor.y).toBe(8);
  });

  it("两轮时按点刻度贴左右边缘（30 / 308）", () => {
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 0,
        roundCount: 2,
        rank: 1,
        tickMax: 12,
      }).x,
    ).toBe(30);
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 1,
        roundCount: 2,
        rank: 1,
        tickMax: 12,
      }).x,
    ).toBe(308);
  });

  it("15 轮等距铺满内绘图区（30 … 316）", () => {
    const width = 328;
    const innerWidth = width - 30 - 12;
    for (let i = 0; i < 15; i += 1) {
      expect(
        anchorForTrendPoint({
          plotWidth: width,
          plotHeight: 236,
          roundIndex: i,
          roundCount: 15,
          rank: 1,
          tickMax: 12,
        }).x,
      ).toBeCloseTo(30 + (innerWidth * i) / 14, 6);
    }
    expect(
      anchorForTrendPoint({
        plotWidth: width,
        plotHeight: 236,
        roundIndex: 0,
        roundCount: 15,
        rank: 1,
        tickMax: 12,
      }).x,
    ).toBeCloseTo(30, 6);
    expect(
      anchorForTrendPoint({
        plotWidth: width,
        plotHeight: 236,
        roundIndex: 14,
        roundCount: 15,
        rank: 1,
        tickMax: 12,
      }).x,
    ).toBeCloseTo(316, 6);
  });

  it("20 轮等距铺满内绘图区（首尾贴边）", () => {
    const width = 640;
    const innerWidth = width - 30 - 12;
    expect(
      anchorForTrendPoint({
        plotWidth: width,
        plotHeight: 236,
        roundIndex: 0,
        roundCount: 20,
        rank: 1,
        tickMax: 20,
      }).x,
    ).toBeCloseTo(30, 6);
    expect(
      anchorForTrendPoint({
        plotWidth: width,
        plotHeight: 236,
        roundIndex: 19,
        roundCount: 20,
        rank: 1,
        tickMax: 20,
      }).x,
    ).toBeCloseTo(30 + innerWidth, 6);
    for (let i = 0; i < 20; i += 1) {
      expect(
        anchorForTrendPoint({
          plotWidth: width,
          plotHeight: 236,
          roundIndex: i,
          roundCount: 20,
          rank: 1,
          tickMax: 20,
        }).x,
      ).toBeCloseTo(30 + (innerWidth * i) / 19, 6);
    }
  });

  it("最大名次锚定绘图区底部内收 42（XAxis 30 + 底边距 4 + 上边距 8）", () => {
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 0,
        roundCount: 3,
        rank: 12,
        tickMax: 12,
      }).y,
    ).toBe(202);
  });

  it("单轮时锚定绘图区水平中点（30 + 278 * 0.5）", () => {
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 0,
        roundCount: 1,
        rank: 1,
        tickMax: 12,
      }).x,
    ).toBe(169);
  });

  it("该队该轮无点时锚定该轮点 X（非中点）、整图垂直居中", () => {
    const anchor = anchorForTrendPoint({
      ...plot,
      roundIndex: 2,
      roundCount: 3,
      rank: null,
      tickMax: 12,
    });
    expect(anchor.x).toBeCloseTo(308, 6);
    expect(anchor.y).toBe(118);
  });

  it("tickMax=1 时不除零", () => {
    const anchor = anchorForTrendPoint({
      ...plot,
      roundIndex: 0,
      roundCount: 3,
      rank: 1,
      tickMax: 1,
    });
    expect(anchor.y).toBe(8);
    expect(Number.isFinite(anchor.y)).toBe(true);
  });
});

describe("trendRoundIndexAtX 按指针 X 解析最近轮次", () => {
  // 内宽 = 328 - 30(左轴) - 12(右边距) = 286；15 个点刻度按最近点命中，
  // 相邻刻度间距 286 / 14 ≈ 20.4286
  const width = 328;
  const count = 15;
  const innerWidth = width - 30 - 12;
  const step = innerWidth / (count - 1);

  it("左轴外、右内边外返回 null；边界内包含容差", () => {
    expect(trendRoundIndexAtX(width, 29, count)).toBeNull();
    expect(trendRoundIndexAtX(width, 29.6, count)).toBe(0);
    expect(trendRoundIndexAtX(width, 30, count)).toBe(0);
    expect(trendRoundIndexAtX(width, 317, count)).toBeNull();
    expect(trendRoundIndexAtX(width, 316, count)).toBe(14);
    expect(trendRoundIndexAtX(width, 316.4, count)).toBe(14);
  });

  it("最近刻度命中：首尾刻度、半程前后与四舍五入边界", () => {
    expect(trendRoundIndexAtX(width, 30, count)).toBe(0);
    expect(trendRoundIndexAtX(width, 40.2, count)).toBe(0);
    expect(trendRoundIndexAtX(width, 40.3, count)).toBe(1);
    expect(trendRoundIndexAtX(width, 30 + step / 2 - 0.01, count)).toBe(0);
    expect(trendRoundIndexAtX(width, 30 + step / 2 + 0.01, count)).toBe(1);
    expect(trendRoundIndexAtX(width, 316, count)).toBe(14);
    const mid1314 = 30 + innerWidth * (13.5 / 14);
    expect(mid1314).toBeCloseTo(305.7857143, 6);
    expect(trendRoundIndexAtX(width, mid1314 - 0.01, count)).toBe(13);
    expect(trendRoundIndexAtX(width, mid1314 + 0.01, count)).toBe(14);
    for (let i = 0; i < count; i += 1) {
      const tickX = 30 + (innerWidth * i) / (count - 1);
      expect(trendRoundIndexAtX(width, tickX, count)).toBe(i);
    }
  });

  it("单轮时整个内宽都落到第 0 轮", () => {
    expect(trendRoundIndexAtX(width, 173, 1)).toBe(0);
    expect(trendRoundIndexAtX(width, 30, 1)).toBe(0);
    expect(trendRoundIndexAtX(width, 316, 1)).toBe(0);
    expect(trendRoundIndexAtX(width, 29, 1)).toBeNull();
    expect(trendRoundIndexAtX(width, 317, 1)).toBeNull();
  });

  it("绘图区过窄/零宽/负宽、非法轮数、非有限值都返回 null", () => {
    expect(trendRoundIndexAtX(30, 30, count)).toBeNull();
    expect(trendRoundIndexAtX(42, 30, count)).toBeNull();
    expect(trendRoundIndexAtX(0, 0, count)).toBeNull();
    expect(trendRoundIndexAtX(-100, 30, count)).toBeNull();
    expect(trendRoundIndexAtX(width, 173, 0)).toBeNull();
    expect(trendRoundIndexAtX(width, 173, -3)).toBeNull();
    expect(trendRoundIndexAtX(Number.NaN, 173, count)).toBeNull();
    expect(trendRoundIndexAtX(width, Number.NaN, count)).toBeNull();
    expect(trendRoundIndexAtX(width, 173, Number.NaN)).toBeNull();
    expect(trendRoundIndexAtX(Number.POSITIVE_INFINITY, 173, count)).toBeNull();
    expect(trendRoundIndexAtX(width, Number.POSITIVE_INFINITY, count)).toBeNull();
    expect(trendRoundIndexAtX(width, 173, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("20 轮宽度抽样：按最近点刻度命中 anchorForTrendPoint 的锚点 X", () => {
    const plotWidth = 640;
    const roundCount = 20;
    const innerWidth20 = plotWidth - 30 - 12;
    for (let i = 0; i < roundCount; i += 1) {
      const anchorX = anchorForTrendPoint({
        plotWidth,
        plotHeight: 236,
        roundIndex: i,
        roundCount,
        rank: 1,
        tickMax: 20,
      }).x;
      expect(trendRoundIndexAtX(plotWidth, anchorX, roundCount)).toBe(i);
    }
    // 内宽 = 598，相邻点间距 598 / 19 ≈ 31.4737
    expect(trendRoundIndexAtX(plotWidth, 30, roundCount)).toBe(0);
    expect(trendRoundIndexAtX(plotWidth, 628, roundCount)).toBe(19);
    expect(trendRoundIndexAtX(plotWidth, 29, roundCount)).toBeNull();
    expect(trendRoundIndexAtX(plotWidth, 629, roundCount)).toBeNull();
    const mid34 = 30 + innerWidth20 * (3.5 / 19);
    expect(trendRoundIndexAtX(plotWidth, mid34 - 0.01, roundCount)).toBe(3);
    expect(trendRoundIndexAtX(plotWidth, mid34 + 0.01, roundCount)).toBe(4);
  });
});
