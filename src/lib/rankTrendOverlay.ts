// 排名走势图钉住气泡的纯定位函数（不含 DOM、不含 React）：
// 气泡按数据点锚定在绘图区内，水平夹紧、上下翻转；无点轮次锚 X、垂直居中。

export type PinnedPositionInput = {
  plotWidth: number;
  plotHeight: number;
  bubbleWidth: number;
  bubbleHeight: number;
  anchorX: number;
  anchorY: number;
  edge?: number;
  gap?: number;
};

export type PinnedTooltipPosition = {
  left: number;
  top: number;
  placement: "above" | "below";
};

/** 按锚点与气泡尺寸计算绘图区内绝对定位；上方不足时翻到下方，两侧夹紧在边距内。 */
export function computePinnedPosition(input: PinnedPositionInput): PinnedTooltipPosition {
  const edge = Math.max(0, input.edge ?? 8);
  const gap = Math.max(0, input.gap ?? 8);
  const clamp = (v: number, min: number, max: number) =>
    Math.min(Math.max(v, min), Math.max(min, max));
  const plotW = Math.max(0, input.plotWidth);
  const plotH = Math.max(0, input.plotHeight);
  const bubbleW = Math.max(0, input.bubbleWidth);
  const bubbleH = Math.max(0, input.bubbleHeight);
  const left = clamp(input.anchorX - bubbleW / 2, edge, plotW - bubbleW - edge);
  const aboveTop = input.anchorY - gap - bubbleH;
  if (aboveTop >= edge) return { left, top: aboveTop, placement: "above" };
  const top = clamp(input.anchorY + gap, edge, plotH - bubbleH - edge);
  return { left, top, placement: "below" };
}

export type TrendPointAnchorInput = {
  plotWidth: number;
  plotHeight: number;
  roundIndex: number;
  roundCount: number;
  rank: number | null;
  tickMax: number;
};

// 图表布局常量与 LineChart margin/轴宽一致：左轴 30、右边距 12、上边距 8、
// XAxis 高 30 + 底边距 4；水平与垂直内收均为 42。
const AXIS_LEFT = 30;
const MARGIN_RIGHT = 12;
const MARGIN_TOP = 8;
const X_AXIS_HEIGHT = 30;
const MARGIN_BOTTOM = 4;

/**
 * 按数据点计算锚点坐标：
 * x = 30 + (plotW - 42) * ((index + 0.5) / count)：默认类目轴把点画在档位中点
 * （单轮自然为 0.5，即绘图区水平中点）；
 * y = 8 + (plotH - 42) * ((rank - 1) / max(1, tickMax - 1))；
 * 无 rank（该队该轮无点）时锚该轮档位 X、取整图垂直中点 plotH / 2。
 */
export function anchorForTrendPoint(input: TrendPointAnchorInput): { x: number; y: number } {
  const plotW = Math.max(0, input.plotWidth);
  const plotH = Math.max(0, input.plotHeight);
  const count = Math.max(1, input.roundCount);
  const index = Math.min(Math.max(0, input.roundIndex), count - 1);
  const ratio = (index + 0.5) / count;
  const x = AXIS_LEFT + (plotW - AXIS_LEFT - MARGIN_RIGHT) * ratio;
  if (input.rank === null || !Number.isFinite(input.rank)) {
    return { x, y: plotH / 2 };
  }
  const span = Math.max(1, input.tickMax - 1);
  const ratioY = (input.rank - 1) / span;
  const y =
    MARGIN_TOP +
    (plotH - MARGIN_TOP - X_AXIS_HEIGHT - MARGIN_BOTTOM) * ratioY;
  return { x, y };
}
