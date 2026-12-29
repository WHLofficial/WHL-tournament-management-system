// @vitest-environment jsdom
// 懒加载失败兜底：图表 chunk 加载失败（404/网络抖动）只在走势卡内显示错误占位，
// 不得把异常冒到页面根，也不影响同页其他统计 / 赛季卡内容。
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

// 模拟图表 chunk 动态加载失败：import("./RankTrendChart") 会 reject。
vi.mock("../src/components/RankTrendChart", () => {
  throw new Error("Failed to fetch dynamically imported module: RankTrendChart");
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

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

beforeEach(() => {
  // 边界正常捕获是预期行为，屏蔽 React 对已捕获错误的 console.error 输出。
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  unmountCurrent();
  consoleErrorSpy.mockRestore();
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

function statsFixture() {
  return {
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
}

function standingsFixture(): StageStandingDTO[] {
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
  return [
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
}

describe("排名走势懒加载失败兜底", () => {
  it("StatsDashboard：仅走势卡显示错误占位，其他统计仍正常渲染且不抛异常", async () => {
    apiMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/stats")) return statsFixture();
      if (path.endsWith("/standings")) return { standings: standingsFixture(), rankZones: null };
      throw new Error(`unexpected api path: ${path}`);
    });

    mount(<StatsDashboard tid={1} base="/api/public" />);

    await waitFor(() => {
      expect(host!.querySelector(".rank-trend-error")?.textContent).toContain(
        "排名走势暂不可用",
      );
    });

    const errorCard = host!.querySelector(".rank-trend-error") as HTMLElement;
    const plot = errorCard.querySelector(".rank-trend-lazy-plot") as HTMLElement;
    expect(plot.style.height).toBe("236px");
    expect(host!.querySelector(".rank-trend-table")).toBeNull();

    // 同一页面的其他统计区块保持正常。
    expect(host!.querySelector(".stats-rank-trend h3")?.textContent).toBe("排名走势");
    expect(host!.textContent).toContain("概览");
    expect(host!.textContent).toContain("总场次");
    expect(host!.textContent).toContain("趣味数据");
    expect(host!.textContent).toContain("甲队");
    expect(host!.textContent).toContain("第 1 轮");
  });

  it("SeasonRail：仅走势卡显示错误占位，赛季状态与赛程仍正常渲染且不抛异常", async () => {
    mountWithRouter(
      <SeasonRail season={seasonWithTrend()} seasonErr={null} onSchedule={() => {}} />,
    );

    await waitFor(() => {
      expect(host!.querySelector(".rank-trend-error")?.textContent).toContain(
        "排名走势暂不可用",
      );
    });

    const errorCard = host!.querySelector(".rank-trend-error") as HTMLElement;
    expect(errorCard.classList.contains("rank-trend-card--single")).toBe(true);
    expect(errorCard.classList.contains("mt-rank-trend")).toBe(true);
    const plot = errorCard.querySelector(".rank-trend-lazy-plot") as HTMLElement;
    expect(plot.style.height).toBe("176px");
    expect(host!.querySelector(".rank-trend-table")).toBeNull();

    // 同一右栏的赛季状态卡与最近五场列表保持正常。
    expect(host!.textContent).toContain("赛季状态");
    expect(host!.textContent).toContain("24 分");
    expect(host!.textContent).toContain("最近五场");
    expect(host!.textContent).toContain("还没有已完赛");
  });
});
