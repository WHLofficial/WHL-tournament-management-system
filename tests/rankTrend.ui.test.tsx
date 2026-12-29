// @vitest-environment jsdom
// 排名走势图组件（方案 A）：背景线 + 选中队高亮、下拉切换、触屏钉住、键盘读数、隐藏数据表。
// 仓库未装 @testing-library，沿用 tests/standings.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cloneElement, type ReactElement, type ReactNode } from "react";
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

const chartMock = vi.hoisted(() => ({
  containerProps: [] as Array<Record<string, unknown>>,
  lineChartProps: [] as Array<Record<string, unknown>>,
  lines: [] as Array<Record<string, unknown>>,
  yAxes: [] as Array<Record<string, unknown>>,
  xAxes: [] as Array<Record<string, unknown>>,
  referenceLines: [] as Array<Record<string, unknown>>,
  tooltips: [] as Array<Record<string, unknown>>,
  lastClick: null as
    | ((state: unknown, event?: { clientX?: number }) => void)
    | null,
}));

function resetChartMock() {
  chartMock.containerProps.length = 0;
  chartMock.lineChartProps.length = 0;
  chartMock.lines.length = 0;
  chartMock.yAxes.length = 0;
  chartMock.xAxes.length = 0;
  chartMock.referenceLines.length = 0;
  chartMock.tooltips.length = 0;
  chartMock.lastClick = null;
}

// jsdom 下没有真实尺寸；把 Recharts 换成可断言的轻量组件，保留 props 以检查模型输出。
vi.mock("recharts", async () => {
  const React = await import("react");
  type Props = Record<string, unknown> & { children?: unknown };
  return {
    ResponsiveContainer: (props: Props) => {
      chartMock.containerProps.push({ ...props, children: undefined });
      return React.createElement("div", { "data-testid": "chart-box" }, props.children as never);
    },
    LineChart: (props: Props) => {
      const { children, ...rest } = props;
      chartMock.lineChartProps.push(rest);
      if (typeof props.onClick === "function") {
        chartMock.lastClick = props.onClick as (
          state: unknown,
          event?: { clientX?: number },
        ) => void;
      }
      return React.createElement("div", { "data-testid": "line-chart" }, children as never);
    },
    Line: (props: Props) => {
      chartMock.lines.push({ ...props });
      return React.createElement("div", {
        "data-testid": `line-${String(props.dataKey ?? "")}`,
        "data-key": String(props.dataKey ?? ""),
        "data-stroke": String(props.stroke ?? ""),
        "data-stroke-width": String(props.strokeWidth ?? ""),
        "data-stroke-opacity": String(props.strokeOpacity ?? ""),
      });
    },
    XAxis: (props: Props) => {
      chartMock.xAxes.push({ ...props });
      return null;
    },
    YAxis: (props: Props) => {
      chartMock.yAxes.push({ ...props });
      return null;
    },
    CartesianGrid: () => null,
    Tooltip: (props: Props) => {
      chartMock.tooltips.push({ ...props });
      return null;
    },
    ReferenceLine: (props: Props) => {
      chartMock.referenceLines.push({ ...props });
      return React.createElement("div", {
        "data-testid": "reference-line",
        "data-x": String(props.x ?? ""),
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

function rerender(node: ReactNode) {
  act(() => root!.render(node));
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

function pressKey(el: Element, key: string) {
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

// jsdom 里所有布局尺寸都是 0；按元素角色返回固定尺寸，供定位断言使用。
function mockLayout(
  plotWidth: number,
  plotHeight: number,
  bubbleWidth: number,
  bubbleHeight: number,
): () => void {
  const proto = HTMLElement.prototype;
  const keys = ["clientWidth", "clientHeight", "offsetWidth", "offsetHeight"] as const;
  const originals = keys.map((key) => Object.getOwnPropertyDescriptor(proto, key));
  const define = (key: (typeof keys)[number], get: (el: HTMLElement) => number) => {
    Object.defineProperty(proto, key, {
      configurable: true,
      get(this: HTMLElement) {
        return get(this);
      },
    });
  };
  define("clientWidth", (el) =>
    el.classList.contains("rank-trend-plot") ? plotWidth : 0,
  );
  define("clientHeight", (el) =>
    el.classList.contains("rank-trend-plot") ? plotHeight : 0,
  );
  define("offsetWidth", (el) =>
    el.classList.contains("rank-trend-tooltip--pinned") ? bubbleWidth : 0,
  );
  define("offsetHeight", (el) =>
    el.classList.contains("rank-trend-tooltip--pinned") ? bubbleHeight : 0,
  );
  return () => {
    keys.forEach((key, index) => {
      const original = originals[index];
      if (original) Object.defineProperty(proto, key, original);
      else delete (proto as unknown as Record<string, unknown>)[key];
    });
  };
}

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

beforeEach(() => {
  resetChartMock();
});

afterEach(() => {
  unmountCurrent();
  resetChartMock();
});

describe("RankTrendChart 方案 A", () => {
  it("multi 方案 A：背景线与选中队高亮、下拉切换、读数/摘要更新", () => {
    mount(<RankTrendChart rows={rows} />);

    expect(host!.querySelector(".rank-trend-card")?.getAttribute("aria-label")).toBe("排名走势");
    expect(host!.querySelector(".rank-trend-title")?.textContent).toBe("排名走势");
    expect(text()).toContain("名次越靠上越好 · 浅色线为其他球队");

    const select = host!.querySelector(
      'select[aria-label="查看球队排名走势"]',
    ) as HTMLSelectElement;
    expect(select).toBeTruthy();
    expect(select.value).toBe("1");
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "第 1 名 · 甲队",
      "第 2 名 · 乙队",
      "第 3 名 · 丙队",
    ]);

    // 背景 2 条 + 选中 1 条，选中线最后绘制（置顶）
    expect(chartMock.lines).toHaveLength(3);
    expect(chartMock.lines.map((l) => l.dataKey)).toEqual(["team_2", "team_3", "team_1"]);
    const bgLines = chartMock.lines.slice(0, 2);
    for (const line of bgLines) {
      expect(line.type).toBe("linear");
      expect(line.stroke).toBe("var(--muted)");
      expect(line.strokeWidth).toBe(1.25);
      expect(line.strokeOpacity).toBe(0.35);
      expect(line.dot).toBe(false);
      expect(line.activeDot).toBe(false);
      expect(line.connectNulls).toBe(false);
      expect(line.isAnimationActive).toBe(false);
    }
    const selectedLine = chartMock.lines[2];
    expect(selectedLine.stroke).toBe("#0e7a46");
    expect(selectedLine.strokeWidth).toBe(2.25);
    expect(selectedLine.dot).toEqual({
      r: 3.5,
      strokeWidth: 2,
      stroke: "var(--card)",
      fill: "#0e7a46",
    });
    expect(selectedLine.activeDot).toEqual({ r: 5 });
    expect(selectedLine.connectNulls).toBe(false);
    expect(selectedLine.isAnimationActive).toBe(false);

    const yAxis = chartMock.yAxes.at(-1)!;
    expect(yAxis.reversed).toBe(true);
    expect(yAxis.domain).toEqual([1, 3]);
    expect(yAxis.ticks).toEqual([1, 2, 3]);
    expect(yAxis.interval).toBe(0);
    expect(yAxis.allowDecimals).toBe(false);
    expect(chartMock.lineChartProps.at(-1)!.accessibilityLayer).toBe(false);
    expect(chartMock.xAxes.at(-1)!.interval).toBe("preserveStartEnd");

    const chartData = chartMock.lineChartProps.at(-1)!.data as Array<Record<string, unknown>>;
    expect(chartData).toHaveLength(3);
    expect(chartData[0]).toMatchObject({
      round: 16,
      label: "第 16 轮",
      team_1: 1,
      team_2: 2,
      team_3: 3,
    });
    expect(chartData[1]).toMatchObject({
      round: 17,
      label: "第 17 轮",
      team_1: 2,
      team_2: 1,
      team_3: 3,
    });
    expect(chartData[2]).toMatchObject({
      round: 18,
      label: "第 18 轮",
      team_1: 1,
      team_2: 3,
      team_3: 2,
    });
    expect(chartMock.containerProps.at(-1)!.height).toBe(236);
    expect(chartMock.referenceLines.at(-1)!.x).toBe("第 18 轮");

    const readout = host!.querySelector(".rank-trend-readout") as HTMLElement;
    expect(readout.getAttribute("role")).toBe("status");
    expect(readout.getAttribute("aria-live")).toBe("polite");
    expect(readout.textContent).toContain(
      "第 18 轮后：甲队 第 1 名 · 9 分 · 净胜 +5 · 已赛 3 场",
    );

    const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
    expect(plot.textContent ?? "").toBe("");
    expect(plot.getAttribute("aria-label")).toContain("甲队");
    expect(plot.getAttribute("aria-label")).toContain("第 18 轮第 1 名");
    expect(plot.getAttribute("aria-label")).toContain("左右方向键");

    // 切换下拉到乙队：高亮线、读数、摘要与隐藏表同步更新
    resetChartMock();
    selectOption(select, "2");

    expect(chartMock.lines).toHaveLength(3);
    expect(chartMock.lines.map((l) => l.dataKey)).toEqual(["team_1", "team_3", "team_2"]);
    expect(chartMock.lines[2].stroke).toBe("#0e7a46");
    for (const line of chartMock.lines.slice(0, 2)) {
      expect(line.stroke).toBe("var(--muted)");
    }
    const updatedReadout = host!.querySelector(".rank-trend-readout")!.textContent ?? "";
    expect(updatedReadout).toContain("乙队");
    expect(updatedReadout).toContain("第 18 轮后：乙队 第 3 名 · 6 分 · 净胜 +0 · 已赛 3 场");

    const updatedAria = host!.querySelector(".rank-trend-plot")!.getAttribute("aria-label") ?? "";
    expect(updatedAria).toContain("乙队");
    expect(updatedAria).toContain("第 16 轮第 2 名");
    expect(updatedAria).toContain("第 17 轮第 1 名");
    expect(updatedAria).toContain("第 18 轮第 3 名");

    const tableText = host!.querySelector(".rank-trend-table")!.textContent ?? "";
    expect(tableText).toContain("乙队");
    expect(tableText).toContain("第 17 轮");

    // rows 变化且当前选中队不存在时重置为默认队（第一队）
    rerender(<RankTrendChart rows={rows.filter((r) => r.teamId !== 2)} />);
    const nextSelect = host!.querySelector(
      'select[aria-label="查看球队排名走势"]',
    ) as HTMLSelectElement;
    expect(nextSelect.value).toBe("1");
  });

  it("空数据/单轮/部分队缺轮次/单队模式安全渲染", () => {
    // 空 rows
    mount(<RankTrendChart rows={[]} />);
    expect(host!.querySelector(".rank-trend-card")).toBeTruthy();
    expect(text()).toContain("排名走势");
    expect(text()).toContain("暂无排名走势（首轮全部结束后生成）");
    expect(host!.querySelector("select")).toBeNull();
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();
    expect(host!.querySelector(".rank-trend-table")).toBeNull();

    // 所有队 rankTrend 为空
    mount(
      <RankTrendChart
        rows={[
          { teamId: 1, teamName: "甲队", rankTrend: [] },
          { teamId: 2, teamName: "乙队", rankTrend: undefined },
        ]}
      />,
    );
    expect(text()).toContain("暂无排名走势（首轮全部结束后生成）");
    expect(host!.querySelector("select")).toBeNull();
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();

    // 单轮：图与隐藏表都渲染，无 NaN，readout 有内容，主线圆点仍生效
    resetChartMock();
    const oneRound: TrendTeamInput[] = [
      { teamId: 1, teamName: "甲队", rankTrend: [point(1, null, 1, 1, 3, 1)] },
      { teamId: 2, teamName: "乙队", rankTrend: [point(1, null, 2, 1, 0, -1)] },
    ];
    mount(<RankTrendChart rows={oneRound} />);
    expect(host!.querySelector(".rank-trend-plot")).toBeTruthy();
    expect(host!.querySelector(".rank-trend-table")).toBeTruthy();
    expect(text()).not.toContain("NaN");
    expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
      "第 1 轮后：甲队 第 1 名 · 3 分 · 净胜 +1 · 已赛 1 场",
    );
    const oneRoundData = chartMock.lineChartProps.at(-1)!.data as Array<
      Record<string, unknown>
    >;
    expect(oneRoundData).toHaveLength(1);
    expect(oneRoundData[0]).toMatchObject({
      round: 1,
      label: "第 1 轮",
      team_1: 1,
      team_2: 2,
    });
    expect(chartMock.lines.at(-1)!.dot).toMatchObject({ r: 3.5 });
    const oneRoundY = chartMock.yAxes.at(-1)!;
    expect(oneRoundY.domain).toEqual([1, 2]);
    expect(oneRoundY.ticks).toEqual([1, 2]);

    // 部分队缺轮次 + 某队完全无 rankTrend
    resetChartMock();
    const partial: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "甲队",
        rankTrend: [point(1, 16, 2, 1, 0, -1)],
      },
      {
        teamId: 2,
        teamName: "乙队",
        rankTrend: [point(2, 17, 1, 2, 3, 1)],
      },
      { teamId: 3, teamName: "丙队" },
    ];
    mount(<RankTrendChart rows={partial} />);
    expect(text()).not.toContain("NaN");
    // 默认选中甲队；最后一轮（第 17 轮）甲队无点 → 明确提示，而不是 NaN/错位
    expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
      "第 17 轮：甲队 该轮无数据",
    );
    const partialData = chartMock.lineChartProps.at(-1)!.data as Array<
      Record<string, unknown>
    >;
    expect(partialData[1]).toMatchObject({
      round: 17,
      label: "第 17 轮",
      team_1: null,
      team_2: 1,
      team_3: null,
    });
    expect(chartMock.lines.every((l) => l.connectNulls === false)).toBe(true);

    const partialSelect = host!.querySelector(
      'select[aria-label="查看球队排名走势"]',
    ) as HTMLSelectElement;
    resetChartMock();
    selectOption(partialSelect, "3");
    expect(text()).not.toContain("NaN");
    expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
      "第 17 轮：丙队 该轮无数据",
    );
    expect(chartMock.lines.at(-1)!.dataKey).toBe("team_3");
    expect(chartMock.lines.at(-1)!.stroke).toBe("#0e7a46");
    // 隐藏表覆盖每队每轮，缺失值为破折号
    const partialRows = [
      ...host!.querySelectorAll(".rank-trend-table tbody tr"),
    ].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
    expect(partialRows).toHaveLength(6);
    expect(partialRows).toContainEqual(["丙队", "第 16 轮", "—", "—", "—", "—"]);

    // 单队模式：无 select、无背景线、只 1 条线，标题/高度/className 生效
    resetChartMock();
    mount(
      <RankTrendChart
        rows={rows}
        mode="single"
        title="我的排名"
        height={176}
        className="extra-class"
      />,
    );
    expect(host!.querySelector("select")).toBeNull();
    expect(host!.querySelector(".rank-trend-title")!.textContent).toBe("我的排名");
    expect(text()).not.toContain("名次越靠上越好");
    expect(chartMock.lines).toHaveLength(1);
    expect(chartMock.lines[0].dataKey).toBe("team_1");
    expect(chartMock.lines[0].stroke).toBe("#0e7a46");
    expect(chartMock.lines[0].strokeWidth).toBe(2.25);
    expect(chartMock.containerProps.at(-1)!.height).toBe(176);
    const singleCard = host!.querySelector(".rank-trend-card") as HTMLElement;
    expect(singleCard.className).toContain("rank-trend-card--single");
    expect(singleCard.className).toContain("extra-class");
  });

  it("单队模式纵轴按真实名次展开；多队仍把异常大排名收敛到队数", () => {
    resetChartMock();
    const oneTeam: TrendTeamInput[] = [
      {
        teamId: 9,
        teamName: "本队",
        rankTrend: [
          point(1, 16, 6, 1, 0, -2),
          point(2, 17, 7, 2, 0, -4),
        ],
      },
    ];
    mount(<RankTrendChart rows={oneTeam} mode="single" />);
    const singleY = chartMock.yAxes.at(-1)!;
    expect(singleY.reversed).toBe(true);
    expect(singleY.domain).toEqual([1, 7]);
    expect(singleY.ticks).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(chartMock.lines).toHaveLength(1);
    expect(chartMock.lines[0].dataKey).toBe("team_9");

    resetChartMock();
    const corruptRank: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "甲队",
        rankTrend: [point(1, 16, 99, 1, 3, 1)],
      },
      {
        teamId: 2,
        teamName: "乙队",
        rankTrend: [point(1, 16, 1, 1, 0, -1)],
      },
      {
        teamId: 3,
        teamName: "丙队",
        rankTrend: [point(1, 16, 2, 1, 0, 0)],
      },
    ];
    mount(<RankTrendChart rows={corruptRank} />);
    const multiY = chartMock.yAxes.at(-1)!;
    expect(multiY.domain).toEqual([1, 3]);
    expect(multiY.ticks).toEqual([1, 2, 3]);
  });

  it("大联赛（20 队）纵轴抽样刻度：含 1 与 20、稀疏且保持 reversed/interval=0/allowDecimals=false", () => {
    const bigRows: TrendTeamInput[] = Array.from({ length: 20 }, (_, i) => ({
      teamId: i + 1,
      teamName: `队${i + 1}`,
      rankTrend: [
        point(1, 16, i + 1, 1, 20 - i, 0),
        point(2, 17, 20 - i, 2, 20 - i, 0),
      ],
    }));

    resetChartMock();
    mount(<RankTrendChart rows={bigRows} />);
    const multiY = chartMock.yAxes.at(-1)!;
    expect(multiY.domain).toEqual([1, 20]);
    const multiTicks = multiY.ticks as number[];
    expect(multiTicks[0]).toBe(1);
    expect(multiTicks.at(-1)).toBe(20);
    expect(multiTicks.length).toBeLessThan(20);
    expect(multiTicks.length).toBeLessThanOrEqual(14);
    expect(new Set(multiTicks).size).toBe(multiTicks.length);
    expect(multiTicks).toEqual([...multiTicks].sort((a, b) => a - b));
    expect(multiY.interval).toBe(0);
    expect(multiY.reversed).toBe(true);
    expect(multiY.allowDecimals).toBe(false);

    resetChartMock();
    mount(<RankTrendChart rows={[bigRows[19]]} mode="single" />);
    const singleY = chartMock.yAxes.at(-1)!;
    expect(singleY.domain).toEqual([1, 20]);
    expect(singleY.ticks).toEqual(multiTicks);
    expect(singleY.interval).toBe(0);
    expect(singleY.reversed).toBe(true);
    expect(singleY.allowDecimals).toBe(false);
  });

  it("hover tooltip 内容展示选中队五项数据，钉住时隐藏", () => {
    mount(<RankTrendChart rows={rows} />);
    const initialTooltip = chartMock.tooltips.at(-1)!;
    expect(initialTooltip.trigger).toBe("hover");
    const initialContent = initialTooltip.content as ReactElement<Record<string, unknown>>;
    expect(initialContent).toBeTruthy();
    expect(initialContent.props.hide).toBe(false);

    mount(cloneElement(initialContent, { active: true, label: "第 17 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeTruthy();
    const hoverText = text();
    expect(hoverText).toContain("第 17 轮");
    expect(hoverText).toContain("甲队");
    expect(hoverText).toContain("第 2 名");
    expect(hoverText).toContain("4 分");
    expect(hoverText).toContain("净胜 +1");
    expect(hoverText).toContain("已赛 2 场");

    // 非激活状态不渲染
    mount(cloneElement(initialContent, { active: false, label: "第 17 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(text()).toBe("");

    // 钉住/键盘面板出现时，hover 内容隐藏，二者互斥
    mount(<RankTrendChart rows={rows} />);
    act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
    const pinnedTooltip = chartMock.tooltips.at(-1)!;
    const pinnedContent = pinnedTooltip.content as ReactElement<Record<string, unknown>>;
    expect(pinnedContent.props.hide).toBe(true);
    mount(cloneElement(pinnedContent, { active: true, label: "第 17 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(text()).toBe("");
  });

  it("rows 变化时清除钉住与键盘游标", () => {
    mount(<RankTrendChart rows={rows} />);
    const readout = () => host!.querySelector(".rank-trend-readout")!.textContent ?? "";
    const shiftedRows = (delta: number): TrendTeamInput[] =>
      rows.map((team) => ({
        ...team,
        rankTrend: (team.rankTrend ?? []).map((p) => ({
          ...p,
          round: p.round + 10,
          displayRound: p.displayRound === null ? null : p.displayRound + delta,
        })),
      }));

    act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeTruthy();
    rerender(<RankTrendChart rows={shiftedRows(2)} />);
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(readout()).toContain("第 20 轮后：甲队 第 1 名");

    pressKey(host!.querySelector(".rank-trend-plot")!, "ArrowLeft");
    expect(readout()).toContain("第 19 轮后：甲队 第 2 名");
    rerender(<RankTrendChart rows={shiftedRows(4)} />);
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(readout()).toContain("第 22 轮后：甲队 第 1 名");
  });

  it("触屏点击钉住、再点取消；键盘 ←→ Home End Esc 更新读数", () => {
    mount(<RankTrendChart rows={rows} />);
    const readout = () => host!.querySelector(".rank-trend-readout")!.textContent ?? "";
    expect(readout()).toContain("第 18 轮后：甲队 第 1 名 · 9 分 · 净胜 +5 · 已赛 3 场");
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();

    // 点击（Recharts onClick 的 activeLabel）钉住第 17 轮
    act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeTruthy();
    expect(text()).toContain("第 17 轮");
    expect(text()).toContain("甲队");
    expect(text()).toContain("第 2 名");
    expect(text()).toContain("4 分");
    expect(text()).toContain("净胜 +1");
    expect(text()).toContain("已赛 2 场");
    expect(readout()).toContain("第 17 轮后：甲队 第 2 名 · 4 分 · 净胜 +1 · 已赛 2 场");
    expect(chartMock.referenceLines.at(-1)!.x).toBe("第 17 轮");

    // 同轮再点取消
    act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(readout()).toContain("第 18 轮后");
    expect(chartMock.referenceLines.at(-1)!.x).toBe("第 18 轮");

    // activeLabel 缺失时回退到 activePayload[0].payload.round
    act(() =>
      chartMock.lastClick!({
        activePayload: [{ payload: { round: 16 } }],
      }),
    );
    expect(host!.querySelector(".rank-trend-tooltip")).toBeTruthy();
    expect(readout()).toContain("第 16 轮后：甲队 第 1 名 · 3 分 · 净胜 +2 · 已赛 1 场");
    act(() => chartMock.lastClick!({ activeLabel: undefined }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();

    // 键盘：←/→ 逐轮、Home/End 首尾、边界不越界
    const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
    pressKey(plot, "ArrowLeft");
    expect(readout()).toContain("第 17 轮后：甲队 第 2 名");
    expect(host!.querySelector(".rank-trend-tooltip")).toBeTruthy();
    pressKey(plot, "ArrowLeft");
    expect(readout()).toContain("第 16 轮后：甲队 第 1 名");
    pressKey(plot, "ArrowLeft");
    expect(readout()).toContain("第 16 轮后：甲队 第 1 名");
    pressKey(plot, "Home");
    expect(readout()).toContain("第 16 轮后");
    pressKey(plot, "ArrowRight");
    expect(readout()).toContain("第 17 轮后：甲队 第 2 名");
    pressKey(plot, "End");
    expect(readout()).toContain("第 18 轮后：甲队 第 1 名");
    pressKey(plot, "End");
    expect(readout()).toContain("第 18 轮后：甲队 第 1 名");
    pressKey(plot, "ArrowRight");
    expect(readout()).toContain("第 18 轮后");

    // Esc 清除键盘选择
    pressKey(plot, "Escape");
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(readout()).toContain("第 18 轮后");

    // Esc 也清除钉住
    act(() => chartMock.lastClick!({ activeLabel: "第 16 轮" }));
    expect(host!.querySelector(".rank-trend-tooltip")).toBeTruthy();
    pressKey(plot, "Escape");
    expect(host!.querySelector(".rank-trend-tooltip")).toBeNull();
    expect(readout()).toContain("第 18 轮后：甲队 第 1 名");
  });

  it("纵轴域：rankDomainMax 展开完整联赛名次、缺省回退旧逻辑、不缩到名次极值以下", () => {
    const leagueRows: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "本队",
        rankTrend: [
          point(1, 1, 10, 1, 0, -5),
          point(2, 2, 9, 2, 3, -2),
        ],
      },
    ];
    resetChartMock();
    mount(<RankTrendChart rows={leagueRows} mode="single" rankDomainMax={12} />);
    let yAxis = chartMock.yAxes.at(-1)!;
    expect(yAxis.domain).toEqual([1, 12]);
    expect(yAxis.ticks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(yAxis.reversed).toBe(true);

    // 第三阶段小组 8 队：rankDomainMax=8 时域扩到 1..8
    const maxSeven: TrendTeamInput[] = [
      {
        teamId: 9,
        teamName: "本队",
        rankTrend: [
          point(1, 16, 6, 1, 0, -2),
          point(2, 17, 7, 2, 0, -4),
        ],
      },
    ];
    resetChartMock();
    mount(<RankTrendChart rows={maxSeven} mode="single" rankDomainMax={8} />);
    yAxis = chartMock.yAxes.at(-1)!;
    expect(yAxis.domain).toEqual([1, 8]);
    expect(yAxis.ticks).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // 多队无 rankDomainMax：保持旧逻辑（异常大排名收敛到队数）
    resetChartMock();
    mount(<RankTrendChart rows={rows} />);
    yAxis = chartMock.yAxes.at(-1)!;
    expect(yAxis.domain).toEqual([1, 3]);
    expect(yAxis.ticks).toEqual([1, 2, 3]);

    // 多队 rankDomainMax=16 大于极值：域按 16 展开（刻度抽样仍保留首尾）
    resetChartMock();
    mount(<RankTrendChart rows={rows} rankDomainMax={16} />);
    yAxis = chartMock.yAxes.at(-1)!;
    expect(yAxis.domain).toEqual([1, 16]);
    const multiTicks = yAxis.ticks as number[];
    expect(multiTicks[0]).toBe(1);
    expect(multiTicks.at(-1)).toBe(16);
    expect(multiTicks.length).toBeLessThanOrEqual(14);

    // rankDomainMax 小于极值时不缩域：域 4、极值 7 → 1..7
    resetChartMock();
    mount(<RankTrendChart rows={maxSeven} mode="single" rankDomainMax={4} />);
    yAxis = chartMock.yAxes.at(-1)!;
    expect(yAxis.domain).toEqual([1, 7]);
    expect(yAxis.ticks).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("rankTrendOverall 为 true 时在标题旁显示「按联赛总名次」，false/缺省不显示", () => {
    mount(<RankTrendChart rows={rows} />);
    expect(host!.querySelector(".rank-trend-overall-note")).toBeNull();
    expect(text()).not.toContain("按联赛总名次");

    rerender(<RankTrendChart rows={rows} rankTrendOverall />);
    const note = host!.querySelector(".rank-trend-head .rank-trend-overall-note");
    expect(note).toBeTruthy();
    expect(note!.textContent).toBe("按联赛总名次");
    expect(host!.querySelector(".rank-trend-title")!.nextElementSibling).toBe(note);

    rerender(<RankTrendChart rows={rows} rankTrendOverall={false} />);
    expect(host!.querySelector(".rank-trend-overall-note")).toBeNull();
    expect(text()).not.toContain("按联赛总名次");
  });

  it("钉住气泡绝对定位在绘图区内、读屏文本 sr-only；再点/Esc 清除", () => {
    const restore = mockLayout(600, 236, 140, 110);
    try {
      mount(<RankTrendChart rows={rows} />);
      const plot = host!.querySelector('[data-testid="rank-trend-plot"]') as HTMLElement;
      const readout = host!.querySelector(".rank-trend-readout") as HTMLElement;
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(readout.classList.contains("rank-trend-sr-only")).toBe(true);
      expect(readout.getAttribute("role")).toBe("status");
      expect(readout.getAttribute("aria-live")).toBe("polite");
      expect(readout.textContent).toContain(
        "第 18 轮后：甲队 第 1 名 · 9 分 · 净胜 +5 · 已赛 3 场",
      );
      expect(host!.querySelectorAll(".rank-trend-readout")).toHaveLength(1);
      expect(host!.querySelector(".rank-trend-table")).toBeTruthy();

      // 钉住第 17 轮：气泡在绘图区内部，按数据点锚定
      act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
      const bubble = plot.querySelector(".rank-trend-tooltip--pinned") as HTMLElement;
      expect(bubble).toBeTruthy();
      expect(bubble.parentElement).toBe(plot);
      expect(bubble.style.left).toBe("239px");
      expect(bubble.style.top).toBe("113px");
      expect(bubble.dataset.placement).toBe("below");
      expect(bubble.textContent).toContain("第 17 轮");
      expect(bubble.textContent).toContain("甲队");
      expect(bubble.textContent).toContain("第 2 名");
      expect(readout.textContent).toContain(
        "第 17 轮后：甲队 第 2 名 · 4 分 · 净胜 +1 · 已赛 2 场",
      );

      // 同轮再点取消钉住
      act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(readout.textContent).toContain("第 18 轮后：甲队 第 1 名");

      // Esc 清除钉住
      act(() => chartMock.lastClick!({ activeLabel: "第 16 轮" }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      pressKey(plot, "Escape");
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(host!.querySelector(".rank-trend-table")).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("钉住或键盘选轮后切换球队，气泡与键盘游标都清空", () => {
    const restore = mockLayout(600, 236, 140, 110);
    try {
      mount(<RankTrendChart rows={rows} />);
      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      const select = host!.querySelector(
        'select[aria-label="查看球队排名走势"]',
      ) as HTMLSelectElement;

      act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      selectOption(select, "2");
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 18 轮后：乙队 第 3 名 · 6 分 · 净胜 +0 · 已赛 3 场",
      );

      pressKey(plot, "ArrowLeft");
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 17 轮后：乙队 第 1 名 · 6 分 · 净胜 +2 · 已赛 2 场",
      );
      selectOption(select, "3");
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 18 轮后：丙队 第 2 名 · 4 分 · 净胜 -1 · 已赛 3 场",
      );
    } finally {
      restore();
    }
  });

  it("该队缺轮次时仍可钉住/键盘查看：锚点垂直居中、不崩且气泡在绘图区内", () => {
    const gapRows: TrendTeamInput[] = [
      {
        teamId: 1,
        teamName: "甲队",
        rankTrend: [point(1, 16, 2, 1, 0, -1)],
      },
      {
        teamId: 2,
        teamName: "乙队",
        rankTrend: [
          point(1, 16, 1, 1, 3, 1),
          point(2, 17, 2, 2, 4, 2),
        ],
      },
    ];
    const restore = mockLayout(600, 236, 140, 110);
    try {
      mount(<RankTrendChart rows={gapRows} />);
      const plot = host!.querySelector(".rank-trend-plot") as HTMLElement;
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 17 轮：甲队 该轮无数据",
      );

      act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
      expect(text()).not.toContain("NaN");
      const bubble = plot.querySelector(".rank-trend-tooltip--pinned") as HTMLElement;
      expect(bubble).toBeTruthy();
      expect(bubble.textContent).toContain("该轮无数据");
      // 无点轮次锚点 y = 绘图区垂直中点 118；第 2/2 轮点 x=588，气泡宽 140 夹紧到右侧 600-140-8=452
      expect(bubble.style.left).toBe("452px");
      expect(bubble.style.top).toBe("118px");
      expect(bubble.dataset.placement).toBe("below");
      const left = Number.parseFloat(bubble.style.left);
      const top = Number.parseFloat(bubble.style.top);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(left + 140).toBeLessThanOrEqual(600 - 8);
      expect(top + 110).toBeLessThanOrEqual(236 - 8);

      pressKey(plot, "Escape");
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      pressKey(plot, "ArrowLeft");
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 16 轮后：甲队 第 2 名",
      );
      pressKey(plot, "ArrowRight");
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 17 轮：甲队 该轮无数据",
      );
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
    } finally {
      restore();
    }
  });

  it("首次点击按指针 X 解析轮次：无 hover 状态也能钉住，且指针位置优先于陈旧 activeLabel", () => {
    const restore = mockLayout(600, 236, 140, 110);
    try {
      mount(<RankTrendChart rows={rows} />);
      const plot = host!.querySelector('[data-testid="rank-trend-plot"]') as HTMLElement;
      // 绘图区左边界在视口 x=100，宽 600（内宽 600 - 30 - 12 = 558；3 个点刻度首尾贴边，间距 279）
      plot.getBoundingClientRect = () =>
        ({
          left: 100,
          top: 0,
          right: 700,
          bottom: 236,
          width: 600,
          height: 236,
          x: 100,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      const xForRoundIndex = (index: number) =>
        anchorForTrendPoint({
          plotWidth: 600,
          plotHeight: 236,
          roundIndex: index,
          roundCount: 3,
          rank: 1,
          tickMax: 3,
        }).x;

      const pinnedText = () =>
        plot.querySelector(".rank-trend-tooltip--pinned")?.textContent ?? "";

      // 首次点击：state 完全没有 activeLabel/activePayload（Recharts 首次点击的真实情况）
      act(() => chartMock.lastClick!(undefined, { clientX: 100 + xForRoundIndex(0) }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      expect(pinnedText()).toContain("第 16 轮");
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 16 轮后：甲队 第 1 名 · 3 分 · 净胜 +2 · 已赛 1 场",
      );

      // 第二次点到新位置：按新指针位置钉住第 18 轮，而不是停留/取消上一轮
      act(() => chartMock.lastClick!(undefined, { clientX: 100 + xForRoundIndex(2) }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      expect(pinnedText()).toContain("第 18 轮");
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 18 轮后：甲队 第 1 名 · 9 分 · 净胜 +5 · 已赛 3 场",
      );

      // 同一指针位置再点：仍按同轮切换取消
      act(() => chartMock.lastClick!(undefined, { clientX: 100 + xForRoundIndex(2) }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();

      // 指针位置优先于 state 里陈旧的 activeLabel（旧轮次 A，指针指向轮次 B）
      act(() =>
        chartMock.lastClick!(
          { activeLabel: "第 16 轮" },
          { clientX: 100 + xForRoundIndex(1) },
        ),
      );
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      expect(pinnedText()).toContain("第 17 轮");
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 17 轮后：甲队 第 2 名 · 4 分 · 净胜 +1 · 已赛 2 场",
      );

      // 指针落在左轴槽内（内绘图区外）：只信指针结果（未点中），不回退陈旧 activeLabel
      act(() =>
        chartMock.lastClick!({ activeLabel: "第 16 轮" }, { clientX: 100 + 10 }),
      );
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 18 轮后",
      );
      // 无指针坐标（仅 state）时仍回退到 state 解析
      act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
      expect(pinnedText()).toContain("第 17 轮");
    } finally {
      restore();
    }
  });

  it("指针落在内绘图区外时只信指针结果：不回退陈旧 activeLabel，并清除已有钉住", () => {
    const restore = mockLayout(600, 236, 140, 110);
    try {
      mount(<RankTrendChart rows={rows} />);
      const plot = host!.querySelector('[data-testid="rank-trend-plot"]') as HTMLElement;
      plot.getBoundingClientRect = () =>
        ({
          left: 100,
          top: 0,
          right: 700,
          bottom: 236,
          width: 600,
          height: 236,
          x: 100,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;

      // 左轴槽（x=10 < 30）内带陈旧 activeLabel 点击：不钉住，也不回退到第 16 轮
      act(() =>
        chartMock.lastClick!({ activeLabel: "第 16 轮" }, { clientX: 100 + 10 }),
      );
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 18 轮后",
      );

      // 先正常钉住第 17 轮，再点右侧边距（内绘图区右界 600-12=588，x=598 在外）：
      // 应按未点中清除钉住，而不是沿用 state 里的第 17 轮
      act(() => chartMock.lastClick!({ activeLabel: "第 17 轮" }));
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeTruthy();
      act(() =>
        chartMock.lastClick!({ activeLabel: "第 17 轮" }, { clientX: 100 + 598 }),
      );
      expect(plot.querySelector(".rank-trend-tooltip--pinned")).toBeNull();
      expect(host!.querySelector(".rank-trend-readout")!.textContent).toContain(
        "第 18 轮后",
      );
    } finally {
      restore();
    }
  });

  it("隐藏数据表包含每队每轮名次", () => {
    mount(<RankTrendChart rows={rows} />);
    const table = host!.querySelector(".rank-trend-table") as HTMLTableElement;
    expect(table).toBeTruthy();
    expect(table.querySelector("caption")?.textContent).toBe("排名走势数据");
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "球队",
      "轮次",
      "名次",
      "积分",
      "净胜",
      "已赛",
    ]);
    const bodyRows = [...table.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent),
    );
    expect(bodyRows).toHaveLength(9);
    expect(bodyRows).toContainEqual(["甲队", "第 16 轮", "1", "3", "+2", "1"]);
    expect(bodyRows).toContainEqual(["乙队", "第 17 轮", "1", "6", "+2", "2"]);
    expect(bodyRows).toContainEqual(["丙队", "第 18 轮", "2", "4", "-1", "3"]);
    for (const team of ["甲队", "乙队", "丙队"]) {
      for (const label of ["第 16 轮", "第 17 轮", "第 18 轮"]) {
        expect(bodyRows.some((r) => r[0] === team && r[1] === label)).toBe(true);
      }
    }
  });
});
