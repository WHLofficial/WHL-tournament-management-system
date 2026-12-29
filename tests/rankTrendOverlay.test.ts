// 钉住气泡与数据锚点的纯定位函数（src/lib/rankTrendOverlay.ts）。
// 这层不碰 DOM：只按绘图区/气泡尺寸与数据点计算坐标，供 RankTrendChart 直接使用。
import { describe, expect, it } from "vitest";
import {
  anchorForTrendPoint,
  computePinnedPosition,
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

  it("首轮第 1 名锚定绘图区左上布局点（左轴 30、上边距 8）", () => {
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 0,
        roundCount: 3,
        rank: 1,
        tickMax: 12,
      }),
    ).toEqual({ x: 30, y: 8 });
  });

  it("末轮锚定右侧边距内（320 - 12）", () => {
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 2,
        roundCount: 3,
        rank: 1,
        tickMax: 12,
      }).x,
    ).toBe(308);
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

  it("单轮时锚定绘图区水平中点", () => {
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

  it("该队该轮无点时锚定 X、整图垂直居中", () => {
    expect(
      anchorForTrendPoint({
        ...plot,
        roundIndex: 1,
        roundCount: 3,
        rank: null,
        tickMax: 12,
      }),
    ).toEqual({ x: 169, y: 118 });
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
