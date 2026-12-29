// @vitest-environment jsdom
// 数据页签「排名走势」区块：独立拉取 /standings，多阶段/多组选择、空态、错误隔离与公开/管理端 base URL。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { StatsDashboard } from "../src/components/StatsDashboard";
import type { RankTrendChartProps } from "../src/components/RankTrendChart";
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

// 包一层真实图表记录传入的 props：既验证接线，又保留真实图表渲染供其他用例断言。
const { chartProps } = vi.hoisted(() => ({ chartProps: [] as RankTrendChartProps[] }));
vi.mock("../src/components/RankTrendChart", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/components/RankTrendChart")>();
  const React = await import("react");
  return {
    ...actual,
    default: (props: RankTrendChartProps) => {
      chartProps.push(props);
      return React.createElement(actual.default, props);
    },
  };
});

// jsdom 下没有真实尺寸；Recharts 用轻量占位组件，图表业务由真实 RankTrendChart 渲染。
vi.mock("recharts", async () => {
  const React = await import("react");
  type Props = Record<string, unknown> & { children?: unknown };
  const Box = (props: Props) =>
    React.createElement("div", null, props.children as never);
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
let paths: string[] = [];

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

// 图表经 React.lazy 动态加载：轮询 flush 直到断言通过（避免依赖 import 与定时器的先后）。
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

function text(): string {
  return host?.textContent ?? "";
}

function selectOption(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  act(() => {
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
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

function trend(baseRank: number): StandingTrendPointDTO[] {
  return [
    { round: 1, displayRound: 16, rank: baseRank, played: 1, pts: 3, goalDiff: 1 },
    {
      round: 2,
      displayRound: 17,
      rank: baseRank === 1 ? 2 : 1,
      played: 2,
      pts: 4,
      goalDiff: 2,
    },
  ];
}

function standingRow(
  teamId: number,
  teamName: string,
  rankTrend: StandingTrendPointDTO[] | undefined,
): StandingRowDTO {
  return {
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
  };
}

const multiStandings: StageStandingDTO[] = [
  {
    stageId: 10,
    kind: "group",
    name: "小组赛",
    sortOrder: 1,
    carry: null,
    groups: [
      {
        groupId: 101,
        name: "A 组",
        rows: [standingRow(1, "甲队", []), standingRow(2, "乙队", undefined)],
      },
      {
        groupId: 102,
        name: "B 组",
        rows: [standingRow(3, "丙队", trend(2)), standingRow(4, "丁队", trend(1))],
        rankDomainMax: 12,
        rankTrendOverall: true,
      },
    ],
  },
  {
    stageId: 11,
    kind: "round_robin",
    name: "联赛",
    sortOrder: 2,
    carry: null,
    groups: [
      {
        groupId: null,
        name: "联赛",
        rows: [standingRow(5, "戊队", trend(1)), standingRow(6, "己队", trend(2))],
        rankDomainMax: 8,
        rankTrendOverall: false,
      },
    ],
  },
];

function mockApi(
  over: {
    stats?: unknown;
    standings?: StageStandingDTO[] | null;
    statsError?: Error;
    standingsError?: Error;
  } = {},
) {
  apiMock.mockImplementation(async (path: string) => {
    paths.push(path);
    if (path.endsWith("/stats")) {
      if (over.statsError) throw over.statsError;
      return over.stats ?? statsFixture();
    }
    if (path.endsWith("/standings")) {
      if (over.standingsError) throw over.standingsError;
      return { standings: over.standings ?? multiStandings, rankZones: null };
    }
    throw new Error(`unexpected api path: ${path}`);
  });
}

beforeEach(() => {
  paths = [];
  chartProps.length = 0;
  apiMock.mockReset();
});

afterEach(() => {
  unmountCurrent();
  apiMock.mockReset();
});

describe("StatsDashboard 排名走势", () => {
  it("多阶段多组：选择器选项按组、默认首个有 trend 的组、切换后图表数据更新", async () => {
    mockApi();
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    await waitFor(() =>
      expect(host!.querySelector('select[aria-label="查看球队排名走势"]')).toBeTruthy(),
    );

    expect(text()).toContain("排名走势");
    const groupSelect = host!.querySelector(
      'select[aria-label="选择阶段或小组"]',
    ) as HTMLSelectElement;
    expect(groupSelect).toBeTruthy();
    expect([...groupSelect.options].map((o) => o.textContent)).toEqual([
      "小组赛 · A 组",
      "小组赛 · B 组",
      "联赛",
    ]);
    // A 组无 trend，默认落到第一个有 trend 的 B 组
    expect(groupSelect.value).toBe("10:102");

    // 图表默认队为所选组的第一队（丙队）
    const teamSelect = host!.querySelector(
      'select[aria-label="查看球队排名走势"]',
    ) as HTMLSelectElement;
    expect(teamSelect).toBeTruthy();
    expect(teamSelect.value).toBe("3");
    expect([...teamSelect.options].map((o) => o.textContent)).toEqual([
      "第 1 名 · 丙队",
      "第 2 名 · 丁队",
    ]);
    const chartTable = () => host!.querySelector(".rank-trend-table")?.textContent ?? "";
    expect(chartTable()).toContain("丙队");
    expect(chartTable()).toContain("丁队");

    // 切到「联赛」：图表 rows 换成戊队/己队，内部选中队重置为该组第一队
    selectOption(groupSelect, "11:0");
    await flush();
    expect(groupSelect.value).toBe("11:0");
    expect(chartTable()).toContain("戊队");
    expect(chartTable()).toContain("己队");
    expect(chartTable()).not.toContain("丙队");
    const nextTeamSelect = host!.querySelector(
      'select[aria-label="查看球队排名走势"]',
    ) as HTMLSelectElement;
    expect(nextTeamSelect.value).toBe("5");
  });

  it("单组/单阶段无选择器但渲染图；无 rankTrend 或 standings 为空显示空态", async () => {
    const single: StageStandingDTO[] = [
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
            rows: [standingRow(5, "戊队", trend(1)), standingRow(6, "己队", trend(2))],
          },
        ],
      },
    ];
    mockApi({ standings: single });
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    await waitFor(() => {
      expect(host!.querySelector(".rank-trend-plot")).toBeTruthy();
      expect(host!.querySelector(".rank-trend-table")?.textContent).toContain("戊队");
    });
    expect(host!.querySelector('select[aria-label="选择阶段或小组"]')).toBeNull();
    expect(text()).toContain("排名走势");

    // standings 全空
    mockApi({ standings: [] });
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    expect(text()).toContain("暂无排名走势（首轮全部结束后生成）");
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();
    expect(host!.querySelector(".rank-trend-card")).toBeNull();

    // 有组但所有队都没有 rankTrend
    const noTrend: StageStandingDTO[] = [
      {
        stageId: 10,
        kind: "group",
        name: "小组赛",
        sortOrder: 1,
        carry: null,
        groups: [
          {
            groupId: 101,
            name: "A 组",
            rows: [standingRow(1, "甲队", []), standingRow(2, "乙队", undefined)],
          },
        ],
      },
    ];
    mockApi({ standings: noTrend });
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    expect(text()).toContain("暂无排名走势（首轮全部结束后生成）");
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();
    expect(host!.querySelector(".rank-trend-table")).toBeNull();
  });

  it("/standings 失败不影响原有 stats 区块；stats 失败时排名走势仍渲染", async () => {
    mockApi({ standingsError: new Error("standings down") });
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    expect(text()).toContain("排名走势暂不可用");
    expect(text()).toContain("概览");
    expect(text()).toContain("趣味数据");
    expect(text()).toContain("总场次");
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();
    expect(host!.querySelector(".error-msg")).toBeNull();

    mockApi({ statsError: new Error("stats down") });
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    await waitFor(() => {
      expect(host!.querySelector(".rank-trend-plot")).toBeTruthy();
      expect(host!.querySelector(".rank-trend-table")?.textContent).toContain("丙队");
    });
    expect(host!.querySelector(".error-msg")?.textContent).toBe("stats down");
    expect(text()).toContain("排名走势");
    expect(text()).not.toContain("排名走势暂不可用");
  });

  it("所选组的 rankDomainMax / rankTrendOverall 透传给图表；切换组更新，缺省为 undefined", async () => {
    mockApi();
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    await waitFor(() =>
      expect(host!.querySelector('select[aria-label="查看球队排名走势"]')).toBeTruthy(),
    );
    const latestProps = () => chartProps[chartProps.length - 1];
    // 默认落到有 trend 的 B 组：12 / true
    expect(latestProps().rankDomainMax).toBe(12);
    expect(latestProps().rankTrendOverall).toBe(true);

    const groupSelect = host!.querySelector(
      'select[aria-label="选择阶段或小组"]',
    ) as HTMLSelectElement;
    // 切到联赛：8 / false
    selectOption(groupSelect, "11:0");
    await flush();
    expect(latestProps().rankDomainMax).toBe(8);
    expect(latestProps().rankTrendOverall).toBe(false);

    // 切到 A 组（字段缺省）：undefined
    selectOption(groupSelect, "10:101");
    await flush();
    expect(latestProps().rankDomainMax).toBeUndefined();
    expect(latestProps().rankTrendOverall).toBeUndefined();
  });

  it("公开/管理端 base URL 分别请求各自的 stats 与 standings", async () => {
    mockApi();
    mount(<StatsDashboard tid={1} base="/api/public" />);
    await flush();
    expect(paths).toContain("/api/public/tournaments/1/stats");
    expect(paths).toContain("/api/public/tournaments/1/standings");

    paths = [];
    mount(<StatsDashboard tid={1} base="/api/admin" />);
    await flush();
    expect(paths).toContain("/api/admin/tournaments/1/stats");
    expect(paths).toContain("/api/admin/tournaments/1/standings");
  });
});
