// @vitest-environment jsdom
// 真实 Recharts 冒烟测试：只替换 ResponsiveContainer（jsdom 无真实尺寸，给显式宽高），
// 其余图表组件走真实 recharts@3.11.3，验证真实 SVG 路径、单队纵轴与无障碍层不产生重复焦点。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import RankTrendChart from "../src/components/RankTrendChart";
import type { TrendTeamInput } from "../src/lib/rankTrend";
import type { StandingTrendPointDTO } from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  const React = await import("react");
  return {
    ...actual,
    ResponsiveContainer: ({
      children,
      height,
    }: {
      children?: ReactElement<{ width?: number; height?: number }>;
      height?: number | string;
    }) => {
      if (!React.isValidElement(children)) return null;
      return React.cloneElement(children, {
        width: 640,
        height: typeof height === "number" ? height : 236,
      });
    },
  };
});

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
  });
});
