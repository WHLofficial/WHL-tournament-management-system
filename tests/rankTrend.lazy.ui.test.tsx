// @vitest-environment jsdom
// 懒加载行为：首屏 Suspense fallback 先占位（预留图表高度），动态 import 完成后替换为真实图表；
// StatsDashboard 与 SeasonRail 都只在渲染排名走势时才加载 RankTrendChart/Recharts。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { SeasonRail } from "../src/pages/myteam/SeasonRail";
import { StatsDashboard } from "../src/components/StatsDashboard";
import type { Season } from "../src/pages/myteam/pure";
import type {
  StageStandingDTO,
  StandingRowDTO,
  StandingTrendPointDTO,
} from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

// jsdom 无布局尺寸，用轻量占位替代 Recharts；懒加载行为由真实 RankTrendChart 模块验证。
vi.mock("recharts", async () => {
  const React = await import("react");
  type Props = Record<string, unknown> & { children?: unknown };
  const Box = (props: Props) => React.createElement("div", null, props.children as never);
  const Empty = () => null;
  return {
    ResponsiveContainer: Box,
    LineChart: Box,
    Line: Empty,
    XAxis: Empty,
    YAxis: Empty,
    CartesianGrid: Empty,
    Tooltip: Empty,
    ReferenceLine: Empty,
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

function mountWithRouter(node: ReactNode) {
  mount(<MemoryRouter>{node}</MemoryRouter>);
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function waitFor(assertion: () => void, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (err) {
      if (Date.now() - start > timeoutMs) throw err;
      await flush();
    }
  }
}

afterEach(() => {
  unmountCurrent();
  apiMock.mockReset();
});

function seasonWithTrend(): Season {
  const rankTrend: StandingTrendPointDTO[] = [
    { round: 1, displayRound: 16, rank: 2, played: 1, pts: 3, goalDiff: 1 },
    { round: 2, displayRound: 17, rank: 1, played: 2, pts: 6, goalDiff: 3 },
  ];
  return {
    tournamentId: 1,
    tournamentName: "S9 联赛",
    tournamentStatus: "published",
    entryId: 3,
    stageId: 1,
    stageName: "小组赛",
    stageKind: "group",
    stageLabel: "小组赛",
    team: { id: 1, name: "本队", logoUrl: null },
    summary: {
      played: 12,
      won: 7,
      drawn: 3,
      lost: 2,
      goalsFor: 24,
      goalsAgainst: 11,
      goalDiff: 13,
      points: 24,
      rank: 3,
      rankLabel: "3rd",
      stageName: "A 组",
      form: ["W", "W", "D", "L", "W"],
      rankTrend,
    },
    matches: [],
    nextMatch: null,
    recentMatches: [],
    nextMatches: [],
    allMatches: [],
    allRecentMatches: [],
    allNextMatches: [],
  };
}

describe("排名走势懒加载", () => {
  it("SeasonRail：首帧显示占位卡并预留 176px 图表高度，加载完成后替换为真实单队图", async () => {
    mountWithRouter(
      <SeasonRail season={seasonWithTrend()} seasonErr={null} onSchedule={() => {}} />,
    );

    const placeholder = host!.querySelector(".rank-trend-lazy") as HTMLElement;
    expect(placeholder).toBeTruthy();
    expect(placeholder.classList.contains("rank-trend-card--single")).toBe(true);
    expect(placeholder.classList.contains("mt-rank-trend")).toBe(true);
    expect(placeholder.getAttribute("aria-busy")).toBe("true");
    const placeholderPlot = placeholder.querySelector(".rank-trend-lazy-plot") as HTMLElement;
    expect(placeholderPlot).toBeTruthy();
    expect(placeholderPlot.style.height).toBe("176px");
    expect(placeholder.textContent).toContain("加载中…");

    await waitFor(() => {
      expect(host!.querySelector(".rank-trend-lazy")).toBeNull();
      expect(host!.querySelector(".rank-trend-card--single")).toBeTruthy();
      expect(host!.querySelector(".rank-trend-plot")).toBeTruthy();
    });
    expect(host!.querySelector(".rank-trend-table")?.textContent).toContain("本队");
    expect(host!.querySelector(".rank-trend-readout")?.textContent).toContain("第 17 轮后");
  });

  it("StatsDashboard：动态加载 RankTrendChart chunk 后渲染多队图", async () => {
    const trend = (baseRank: number): StandingTrendPointDTO[] => [
      { round: 1, displayRound: 16, rank: baseRank, played: 1, pts: 3, goalDiff: 1 },
      { round: 2, displayRound: 17, rank: baseRank === 1 ? 2 : 1, played: 2, pts: 4, goalDiff: 2 },
    ];
    const row = (
      teamId: number,
      teamName: string,
      rankTrend: StandingTrendPointDTO[],
    ): StandingRowDTO => ({
      entryId: teamId,
      teamId,
      teamName,
      teamLogoUrl: null,
      seed: teamId,
      played: 2,
      won: 1,
      drawn: 1,
      lost: 0,
      goalsFor: 4,
      goalsAgainst: 2,
      penWon: 0,
      penLost: 0,
      pts: 4,
      pointsDeducted: 0,
      carriedPts: 0,
      form: ["W", "D"],
      nextOpponent: null,
      rankTrend,
      rank: teamId,
    });
    const standings: StageStandingDTO[] = [
      {
        stageId: 10,
        kind: "round_robin",
        name: "联赛",
        sortOrder: 1,
        carry: null,
        groups: [
          {
            groupId: null,
            name: "联赛",
            rows: [row(5, "戊队", trend(1)), row(6, "己队", trend(2))],
          },
        ],
      },
    ];
    const stats = {
      progress: { total: 3, finished: 2, live: 0, pending: 1 },
      goals: { total: 5, avg: 1.67, penScored: 0, penMissed: 0 },
      cards: { yellows: 3, reds: 1 },
      biggestMargin: null,
      injuryMatch: null,
      fun: {
        topTeam: { teamId: 1, teamName: "甲队", total: 4, avg: 2 },
        bestDefense: null,
        maxMatchGoals: null,
        ownGoals: 0,
      },
      topMatches: [],
      roundTrend: [{ label: "第 1 轮", goals: 3 }],
    };
    apiMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/stats")) return stats;
      if (path.endsWith("/standings")) return { standings, rankZones: null };
      throw new Error(`unexpected api path: ${path}`);
    });

    mount(<StatsDashboard tid={1} base="/api/public" />);
    await waitFor(() => {
      expect(host!.querySelector(".rank-trend-lazy")).toBeNull();
      expect(host!.querySelector(".rank-trend-table")?.textContent).toContain("戊队");
      expect(host!.querySelector(".rank-trend-plot")).toBeTruthy();
    });
  });
});
