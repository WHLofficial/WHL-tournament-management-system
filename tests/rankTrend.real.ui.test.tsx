// @vitest-environment jsdom
// 真实 Recharts 冒烟测试：图表组件全部走真实 recharts@3.11.3（仅给 jsdom 布局尺寸打桩），
// 验证真实 SVG 路径、点刻度几何、单队纵轴与无障碍层不产生重复焦点。
import { afterEach, describe, expect, it } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import RankTrendChart from "../src/components/RankTrendChart";
import { anchorForTrendPoint } from "../src/lib/rankTrendOverlay";
import type { TrendTeamInput } from "../src/lib/rankTrend";
import type { StandingTrendPointDTO } from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// jsdom 无布局：给绘图区与 ResponsiveContainer 容器固定的 clientWidth/clientHeight，
// 让真实 ResponsiveContainer 测到指定宽度，真实 Recharts 才会绘制 SVG 与圆点。
function mockLayout(width: number, height: number): () => void {
  const proto = HTMLElement.prototype;
  const keys = ["clientWidth", "clientHeight"] as const;
  const originals = keys.map((key) => Object.getOwnPropertyDescriptor(proto, key));
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("rank-trend-plot") ||
        this.classList.contains("recharts-responsive-container")
        ? width
        : 0;
    },
  });
  Object.defineProperty(proto, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains("rank-trend-plot")) return height;
      if (this.classList.contains("recharts-responsive-container")) {
        const styleHeight = Number.parseFloat(this.style.height);
        return Number.isFinite(styleHeight) ? styleHeight : height;
      }
      return 0;
    },
  });
  return () => {
    keys.forEach((key, index) => {
      const original = originals[index];
      if (original) Object.defineProperty(proto, key, original);
      else delete (proto as unknown as Record<string, unknown>)[key];
    });
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function unmountCurrent() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

afterEach(() => {
  unmountCurrent();
});

function point(
  round: number,
  displayRound: number | null,
  rank: number,
  played: number,
  pts: number,
  goalDiff: number,
): StandingTrendPointDTO {
  return { round, displayRound, rank, played, pts, goalDiff };
}

const rows: TrendTeamInput[] = [
  {
    teamId: 1,
    teamName: "甲队",
    teamLogoUrl: null,
    rankTrend: [
      point(1, 16, 1, 1, 3, 2),
      point(2, 17, 2, 2, 4, 1),
      point(3, 18, 1, 3, 9, 5),
    ],
  },
  {
    teamId: 2,
    teamName: "乙队",
    teamLogoUrl: null,
    rankTrend: [
      point(1, 16, 2, 1, 3, 1),
      point(2, 17, 1, 2, 6, 2),
      point(3, 18, 3, 3, 6, 0),
    ],
  },
  {
    teamId: 3,
    teamName: "丙队",
    teamLogoUrl: null,
    rankTrend: [
      point(1, 16, 3, 1, 0, -3),
      point(2, 17, 3, 2, 1, -2),
      point(3, 18, 2, 3, 4, -1),
    ],
  },
];

describe("RankTrendChart 真实 Recharts 冒烟", () => {
  it("多队模式：真实 SVG 折线渲染、无 NaN、唯一键盘焦点", async () => {
    const restore = mockLayout(640, 236);
    try {
      mount(<RankTrendChart rows={rows} />);
      await flush();

      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      expect(plot).toBeTruthy();
      const svg = plot.querySelector("svg");
      expect(svg).toBeTruthy();
      expect(plot.querySelectorAll("path.recharts-line-curve")).toHaveLength(3);

      const paths = [...plot.querySelectorAll("path")];
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        const d = path.getAttribute("d");
        if (d) expect(d).not.toContain("NaN");
      }
      expect(plot.innerHTML).not.toContain("NaN");

      // accessibilityLayer={false}：外层 plot 是唯一 tabIndex=0，无内层 role=application
      expect(host!.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
      expect(host!.querySelector('[tabindex="0"]')).toBe(plot);
      expect(plot.querySelector('[role="application"]')).toBeNull();
    } finally {
      restore();
    }
  });

  it("单队模式：真实纵轴包含 6/7 名，折线渲染且无 NaN", async () => {
    const singleRows: TrendTeamInput[] = [
      {
        teamId: 9,
        teamName: "本队",
        rankTrend: [
          point(1, 16, 6, 1, 0, -2),
          point(2, 17, 7, 2, 0, -4),
        ],
      },
    ];
    const restore = mockLayout(640, 236);
    try {
      mount(<RankTrendChart rows={singleRows} mode="single" />);
      await flush();

      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      const svg = plot.querySelector("svg");
      expect(svg).toBeTruthy();
      expect(plot.querySelectorAll("path.recharts-line-curve")).toHaveLength(1);
      expect(plot.innerHTML).not.toContain("NaN");

      const tickTexts = [...plot.querySelectorAll(".recharts-cartesian-axis-tick-value")]
        .map((el) => el.textContent)
        .filter((t): t is string => t !== null);
      expect(tickTexts).toContain("6");
      expect(tickTexts).toContain("7");
    } finally {
      restore();
    }
  });

  it("三轮绘图区宽 320：真实圆点 cx 为 30 / 169 / 308，与 anchorForTrendPoint 对齐", async () => {
    const restore = mockLayout(320, 236);
    try {
      mount(<RankTrendChart rows={rows} height={236} />);
      await flush();

      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      const dots = [...plot.querySelectorAll("circle.recharts-line-dot")];
      expect(dots).toHaveLength(3);
      const cx = dots.map((dot) => Number(dot.getAttribute("cx")));
      expect(cx[0]).toBeCloseTo(30, 5);
      expect(cx[1]).toBeCloseTo(169, 5);
      expect(cx[2]).toBeCloseTo(308, 5);
      for (let index = 0; index < 3; index += 1) {
        const anchor = anchorForTrendPoint({
          plotWidth: 320,
          plotHeight: 236,
          roundIndex: index,
          roundCount: 3,
          rank: rows[0].rankTrend![index].rank,
          tickMax: 3,
        });
        expect(Math.abs(cx[index] - anchor.x)).toBeLessThanOrEqual(0.5);
      }
    } finally {
      restore();
    }
  });

  it("十五轮绘图区宽 328：真实圆点首尾贴边 30 / 316，全部与锚点 X 对齐", async () => {
    const roundCount = 15;
    const fifteenRows: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "甲队",
        teamLogoUrl: null,
        rankTrend: Array.from({ length: roundCount }, (_, index) =>
          point(
            index + 1,
            16 + index,
            1 + (index % 3),
            index + 1,
            index + 3,
            index % 2 === 0 ? 1 : -1,
          ),
        ),
      },
    ];
    const restore = mockLayout(328, 236);
    try {
      mount(
        <RankTrendChart rows={fifteenRows} mode="single" height={236} />,
      );
      await flush();

      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      const dots = [...plot.querySelectorAll("circle.recharts-line-dot")];
      expect(dots).toHaveLength(roundCount);
      const cx = dots.map((dot) => Number(dot.getAttribute("cx")));
      expect(cx[0]).toBeCloseTo(30, 5);
      expect(cx[roundCount - 1]).toBeCloseTo(316, 5);
      for (let index = 0; index < roundCount; index += 1) {
        const anchor = anchorForTrendPoint({
          plotWidth: 328,
          plotHeight: 236,
          roundIndex: index,
          roundCount,
          rank: 1 + (index % 3),
          tickMax: 3,
        });
        expect(Math.abs(cx[index] - anchor.x)).toBeLessThanOrEqual(0.5);
      }
    } finally {
      restore();
    }
  });

  it("单轮绘图区宽 320：真实圆点居中于 169", async () => {
    const oneRoundRows: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "甲队",
        teamLogoUrl: null,
        rankTrend: [point(1, 16, 1, 1, 3, 2)],
      },
    ];
    const restore = mockLayout(320, 236);
    try {
      mount(<RankTrendChart rows={oneRoundRows} mode="single" height={236} />);
      await flush();

      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      const dots = [...plot.querySelectorAll("circle.recharts-line-dot")];
      expect(dots).toHaveLength(1);
      const cx = Number(dots[0].getAttribute("cx"));
      expect(cx).toBeCloseTo(169, 5);
      const anchor = anchorForTrendPoint({
        plotWidth: 320,
        plotHeight: 236,
        roundIndex: 0,
        roundCount: 1,
        rank: 1,
        tickMax: 2,
      });
      expect(Math.abs(cx - anchor.x)).toBeLessThanOrEqual(0.5);
    } finally {
      restore();
    }
  });
});
