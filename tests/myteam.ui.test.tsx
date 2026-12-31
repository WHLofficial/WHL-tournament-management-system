// @vitest-environment jsdom
// MyTeam B/C 组件测试：队徽 onError、名单 8 列/门将列/评分档、缺阵表、
// 下一场 CTA、右栏赛季状态与 C 页筛选/下一场高亮。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import type {
  CoachMeSeasonMatchDTO,
  CoachPlayerSeasonStatDTO,
  CoachPlayerStatsResp,
  CoachStatusResp,
  H2HDTO,
  MyTeamPlayerDTO,
} from "../shared/types";
import { TeamLogo } from "../src/components/TeamLogo";
import type { RankTrendChartProps } from "../src/components/RankTrendChart";
import { RosterTable } from "../src/pages/myteam/RosterTable";
import { AbsencePanel } from "../src/pages/myteam/AbsencePanel";
import { NextMatchCard } from "../src/pages/myteam/NextMatchCard";
import { SeasonRail } from "../src/pages/myteam/SeasonRail";
import { ScheduleView } from "../src/pages/myteam/ScheduleView";
import type { Season } from "../src/pages/myteam/pure";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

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

// 右栏排名走势图依赖 Recharts；jsdom 无布局尺寸，用轻量占位。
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

function mountWithRouter(node: ReactNode) {
  mount(<MemoryRouter>{node}</MemoryRouter>);
}

beforeEach(() => {
  chartProps.length = 0;
});

afterEach(() => {
  unmountCurrent();
  vi.restoreAllMocks();
});

function text(): string {
  return host?.textContent ?? "";
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

// 右栏走势图经 React.lazy 动态加载：轮询 flush 直到断言通过。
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

function match(partial: Partial<CoachMeSeasonMatchDTO> & { id: number }): CoachMeSeasonMatchDTO {
  return {
    tournamentId: 1,
    tournamentName: "S9 联赛",
    stageId: 1,
    stageName: "小组赛",
    stageKind: "group",
    round: 1,
    leg: null,
    kickoffWeek: 1,
    kickoffDay: 6,
    kickoffTime: "17:30",
    status: "pending",
    side: "home",
    isBye: false,
    opponent: { teamId: 10, name: "红队", logoUrl: null },
    scoreFor: null,
    scoreAgainst: null,
    penFor: null,
    penAgainst: null,
    result: null,
    walkoverSide: null,
    lineupSubmitted: false,
    proxyGranted: false,
    ...partial,
  };
}

function season(partial: Partial<Season> = {}): Season {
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
      rankTrend: [],
    },
    matches: [],
    nextMatch: null,
    recentMatches: [],
    nextMatches: [],
    allMatches: [],
    allRecentMatches: [],
    allNextMatches: [],
    ...partial,
  };
}

function stats(partial: Partial<CoachPlayerSeasonStatDTO> = {}): CoachPlayerSeasonStatDTO {
  return {
    appearances: 10,
    goals: 0,
    assists: 0,
    yellow: 0,
    red: 0,
    ratingCount: 10,
    avgRating: 7,
    cleanSheets: 0,
    saves: 0,
    ...partial,
  };
}

function status(partial: Partial<CoachStatusResp> = {}): CoachStatusResp {
  return {
    tournaments: [],
    tournamentId: null,
    yellowThreshold: 5,
    players: [],
    injuries: [],
    ...partial,
  };
}

function player(partial: Partial<MyTeamPlayerDTO> & { id: number; name: string }): MyTeamPlayerDTO {
  return { number: null, positionGroup: null, ...partial };
}

describe("TeamLogo", () => {
  it("有 url 渲染 img，失败后切到首字 fallback；url 变化后重置 broken", () => {
    mount(<TeamLogo name="红队" url="/bad.png" size={48} />);
    const img = host!.querySelector("img.team-logo") as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute("src")).toBe("/bad.png");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.style.width).toBe("48px");

    act(() => {
      img.dispatchEvent(new Event("error", { bubbles: true }));
    });
    const fallback = host!.querySelector(".team-logo-fallback") as HTMLElement;
    expect(host!.querySelector("img.team-logo")).toBeNull();
    expect(fallback.textContent).toBe("红");
    expect(fallback.getAttribute("aria-hidden")).toBe("true");
    expect(fallback.hasAttribute("role")).toBe(false);
    expect(fallback.hasAttribute("aria-label")).toBe(false);

    rerender(<TeamLogo name="红队" url="/good.png" size={48} />);
    expect(host!.querySelector("img.team-logo")?.getAttribute("src")).toBe("/good.png");
  });

  it("无 url 直接 fallback，不渲染 img", () => {
    mount(<TeamLogo name="蓝队" url={null} />);
    expect(host!.querySelector("img.team-logo")).toBeNull();
    expect(host!.querySelector(".team-logo-fallback")?.textContent).toBe("蓝");
  });
});

describe("RosterTable", () => {
  const players = [
    player({ id: 1, name: "门将甲", number: "1", positionGroup: "GK" }),
    player({ id: 2, name: "后卫乙", number: "4", positionGroup: "DEF" }),
    player({ id: 3, name: "后卫丙", number: "5", positionGroup: "DEF" }),
    player({ id: 4, name: "中场丁", number: "8", positionGroup: "MID" }),
    player({ id: 5, name: "前锋戊", number: "9", positionGroup: "FWD" }),
    player({ id: 6, name: "前锋己", number: "11", positionGroup: "FWD" }),
  ];
  const playerStats: CoachPlayerStatsResp = {
    season: 2026,
    degraded: false,
    players: [
      { playerId: 1, name: "门将甲", number: "1", position: "GK", stats: stats({ cleanSheets: 3, saves: 9, goals: 0, assists: 0, avgRating: 8.4 }) },
      { playerId: 2, name: "后卫乙", number: "4", position: "CB", stats: stats({ goals: 2, assists: 1, avgRating: 6.8 }) },
      { playerId: 3, name: "后卫丙", number: "5", position: "CB", stats: stats({ ratingCount: 0, avgRating: null }) },
    ],
  };
  const statusData = status({
    players: [{ playerId: 4, playerName: "中场丁", remaining: 1, yellows: 2 }],
    injuries: [
      {
        playerId: 5,
        playerName: "前锋戊",
        teamId: 1,
        teamName: "本队",
        severity: "minor",
        injuryName: "膝伤",
        note: null,
        recoverPercent: 50,
        misses: [],
        injuredInLabel: "联赛 · 第 1 轮",
      },
    ],
  });

  function renderTable(over: Partial<ComponentProps<typeof RosterTable>> = {}) {
    mount(
      <RosterTable
        players={players}
        status={statusData}
        statusErr={null}
        playerStats={playerStats}
        playerStatsErr={null}
        {...over}
      />,
    );
  }

  function rowOf(name: string): HTMLTableRowElement {
    return [...host!.querySelectorAll("tbody tr")].find((tr) =>
      tr.textContent?.includes(name),
    ) as HTMLTableRowElement;
  }

  it("固定 8 列，默认折叠前 5 人，展开/收起 aria 正确", () => {
    renderTable();
    expect(host!.querySelectorAll("thead th[scope='col']")).toHaveLength(8);
    expect([...host!.querySelectorAll("thead th[scope='col']")].map((th) => th.textContent)).toEqual([
      "球员",
      "状态",
      "出场",
      "进球 / 零封（门将显示零封，场上球员显示进球）",
      "助攻 / 扑救（门将显示扑救，场上球员显示助攻）",
      "黄",
      "红",
      "评分",
    ]);
    const bodyRows = () => host!.querySelectorAll("#mt-roster-body tr:not(.mt-pos-head)");
    expect(bodyRows()).toHaveLength(5);
    const toggle = [...host!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("查看全部"),
    ) as HTMLButtonElement;
    expect(toggle.textContent).toBe("查看全部（6）");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    act(() => toggle.click());
    expect(bodyRows()).toHaveLength(6);
    expect(toggle.textContent).toBe("收起");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
  });

  it("门将第 4/5 列是零封/扑救，场上球员是进球/助攻", () => {
    renderTable();
    const gkCells = rowOf("门将甲").querySelectorAll("td");
    expect(gkCells[3].textContent).toBe("3");
    expect(gkCells[4].textContent).toBe("9");
    const fieldCells = rowOf("后卫乙").querySelectorAll("td");
    expect(fieldCells[3].textContent).toBe("2");
    expect(fieldCells[4].textContent).toBe("1");
  });

  it("评分六档 class、两位小数；无评分显示 —；状态优先级 停赛 > 伤停 > 健康", () => {
    renderTable();
    const gkRating = rowOf("门将甲").querySelector(".mt-score-tab") as HTMLElement;
    expect(gkRating.className).toContain("t2");
    expect(gkRating.textContent).toBe("8.40");
    expect(rowOf("后卫丙").querySelector(".mt-score-tab")).toBeNull();
    expect(rowOf("后卫丙").querySelectorAll("td")[7].textContent).toBe("—");

    expect(rowOf("中场丁").querySelector(".mt-status-icon")?.getAttribute("aria-label")).toBe("停赛");
    expect(rowOf("前锋戊").querySelector(".mt-status-icon")?.getAttribute("aria-label")).toBe("伤停");
    expect(rowOf("后卫乙").querySelector(".mt-status-icon")?.getAttribute("aria-label")).toBe("健康");
    expect(rowOf("后卫乙").querySelector(".mt-status-icon")?.textContent).toBe("✅");
  });

  it("分组头 colSpan=8、只渲染有球员的组；无数据列显示 —", () => {
    renderTable({ playerStats: { season: null, players: [], degraded: true } });
    const groupHeads = [...host!.querySelectorAll("tbody .mt-pos-head th")];
    expect(groupHeads.map((th) => th.textContent)).toEqual(["门将", "后卫", "中场", "前锋"]);
    expect(groupHeads.every((th) => th.getAttribute("colspan") === "8")).toBe(true);
    expect(rowOf("门将甲").querySelectorAll("td")[3].textContent).toBe("—");
    expect(text()).toContain("部分球员数据暂不可用，稍后刷新");
  });

  it("status 加载/失败时状态列显示 —，空名单有文案", () => {
    renderTable({ status: undefined, statusErr: null });
    expect(rowOf("门将甲").querySelector(".mt-status-icon")?.textContent).toBe("—");
    expect(rowOf("门将甲").querySelector(".mt-status-icon")?.getAttribute("aria-label")).toBe("加载中");

    renderTable({ statusErr: "boom" });
    expect(rowOf("门将甲").querySelector(".mt-status-icon")?.getAttribute("aria-label")).toBe(
      "伤停信息暂不可用",
    );

    renderTable({ players: [] });
    expect(text()).toContain("还没有球员");
    expect(host!.querySelector("table.mt-roster")).toBeNull();
  });
});

describe("AbsencePanel", () => {
  it("加载中 / 失败 / 全员可用三种态", () => {
    mount(<AbsencePanel status={undefined} statusErr={null} nextMatchId={null} nextTournamentId={null} />);
    expect(text()).toContain("加载中");

    mount(<AbsencePanel status={undefined} statusErr="boom" nextMatchId={null} nextTournamentId={null} />);
    expect(text()).toContain("伤停信息暂不可用");
    expect(text()).not.toContain("全员可用");

    mount(<AbsencePanel status={status()} statusErr={null} nextMatchId={null} nextTournamentId={null} />);
    expect(text()).toContain("全员可用");
    expect(text()).toContain("下一场没有伤停或停赛。");
  });

  it("note 区分下一场 / 同赛事后续 / 跨赛事伤停", () => {
    const miss = (partial: Partial<NonNullable<CoachStatusResp["injuries"]>[number]["misses"][number]>) => ({
      matchId: 99,
      tournamentId: 1,
      tournamentName: "联赛",
      round: 4,
      stageKind: "round_robin" as const,
      status: "pending" as const,
      ...partial,
    });
    const injury = (misses: ReturnType<typeof miss>[]) => ({
      playerId: 2,
      playerName: "李四",
      teamId: 1,
      teamName: "本队",
      severity: "minor" as const,
      injuryName: "膝伤",
      note: null,
      recoverPercent: 50,
      misses,
      injuredInLabel: "联赛 · 第 1 轮",
    });

    mount(
      <AbsencePanel
        status={status({ injuries: [injury([miss({ matchId: 7 })])] })}
        statusErr={null}
        nextMatchId={7}
        nextTournamentId={1}
      />,
    );
    expect(text()).toContain("下一场不可用");

    mount(
      <AbsencePanel
        status={status({ injuries: [injury([miss({})])] })}
        statusErr={null}
        nextMatchId={7}
        nextTournamentId={1}
      />,
    );
    expect(text()).toContain("同赛事后续缺阵");

    mount(
      <AbsencePanel
        status={status({ injuries: [injury([miss({})])] })}
        statusErr={null}
        nextMatchId={7}
        nextTournamentId={2}
      />,
    );
    expect(text()).toContain("跨赛事伤停");
  });

  it("同人合并行：类型双图标、原因「；」连接、缺阵情况取更长", () => {
    mount(
      <AbsencePanel
        status={status({
          players: [{ playerId: 1, playerName: "张三", remaining: 2, yellows: 3 }],
          injuries: [
            {
              playerId: 1,
              playerName: "张三",
              teamId: 1,
              teamName: "本队",
              severity: "major",
              injuryName: "膝伤",
              note: null,
              recoverPercent: 40,
              misses: [],
              injuredInLabel: "联赛 · 第 1 轮",
            },
          ],
        })}
        statusErr={null}
        nextMatchId={null}
        nextTournamentId={null}
      />,
    );
    expect(host!.querySelectorAll(".mt-absence tbody tr")).toHaveLength(1);
    const row = host!.querySelector(".mt-absence tbody tr")!;
    expect(row.textContent).toContain("停赛+伤停");
    expect(row.textContent).toContain("累计黄牌；膝伤");
    expect(row.textContent).toContain("恢复中（40%）");
    expect(row.querySelectorAll(".mt-absence-icon")).toHaveLength(2);
  });
});

describe("NextMatchCard", () => {
  function renderCard(over: Partial<ComponentProps<typeof NextMatchCard>> = {}) {
    mount(
      <MemoryRouter>
        <NextMatchCard
          season={season()}
          seasonErr={null}
          status={status()}
          statusErr={null}
          h2h={null}
          {...over}
        />
      </MemoryRouter>,
    );
  }

  it("pending 有 0–0 也不显示比分，显示开球时间与可点的排阵容 CTA", () => {
    renderCard({
      season: season({
        nextMatch: match({ id: 7, scoreFor: 0, scoreAgainst: 0, kickoffTime: "17:30" }),
      }),
    });
    expect(host!.querySelector(".mt-next-kickoff")?.textContent).toContain("17:30");
    expect(host!.querySelector(".mt-next-vs")?.textContent).toBe("VS");
    expect(text()).not.toContain("0 – 0");
    const cta = [...host!.querySelectorAll("button")].find((b) => b.textContent === "排阵容")!;
    expect(cta.hasAttribute("disabled")).toBe(false);
  });

  it("无开球时间显示 VS 不显假比分", () => {
    renderCard({
      season: season({ nextMatch: match({ id: 7, kickoffTime: null, kickoffWeek: null, kickoffDay: null }) }),
    });
    expect(host!.querySelector(".mt-next-vs")?.textContent).toBe("VS");
    expect(text()).toContain("时间待定");
  });

  it("下一场头部/阵容状态/双方战绩/本队竖线", () => {
    renderCard({
      season: season({
        nextMatch: match({
          id: 7,
          lineupSubmitted: true,
          opponentRecord: { won: 7, drawn: 3, lost: 2 },
        }),
      }),
    });
    expect(text()).toContain("下一场 · S9 联赛");
    expect(text()).toContain("阵容已提交 11/11");
    expect(host!.querySelector(".mt-side.mt-me .mt-side-name")?.textContent).toBe("本队");
    expect(text()).toContain("7 胜 3 平 2 负");
  });

  it("finished 显示比分+已结束，CTA 禁用；点球单独显示", () => {
    renderCard({
      season: season({
        nextMatch: match({
          id: 7,
          status: "finished",
          scoreFor: 2,
          scoreAgainst: 1,
          penFor: 4,
          penAgainst: 3,
          result: "W",
        }),
      }),
    });
    expect(host!.querySelector(".mt-next-score")?.textContent).toBe("2 – 1");
    expect(text()).toContain("已结束");
    expect(text()).toContain("(点球 4–3)");
    const cta = [...host!.querySelectorAll("button")].find((b) => b.textContent === "已结束")!;
    expect(cta.hasAttribute("disabled")).toBe(true);
  });

  it("数据滞后：下一场已 finished 但无比分时显示 — / 双弃权，不显 VS", () => {
    renderCard({
      season: season({
        nextMatch: match({
          id: 7,
          status: "finished",
          scoreFor: null,
          scoreAgainst: null,
          result: null,
          walkoverSide: "both",
        }),
      }),
    });
    expect(host!.querySelector(".mt-next-score")?.textContent).toBe("—");
    expect(text()).toContain("双弃权");
    expect(host!.querySelector(".mt-next-vs")).toBeNull();
    expect([...host!.querySelectorAll("button")].some((b) => b.textContent === "已结束")).toBe(true);
  });

  it("proxyGranted / 已开赛分别禁用 CTA；已提交阵容文案为修改阵容", () => {
    renderCard({
      season: season({ nextMatch: match({ id: 7, proxyGranted: true, lineupSubmitted: true }) }),
    });
    expect([...host!.querySelectorAll("button")].some((b) => b.textContent === "已授权代打")).toBe(true);

    renderCard({
      season: season({ nextMatch: match({ id: 7, status: "live", scoreFor: 1, scoreAgainst: 0 }) }),
    });
    expect([...host!.querySelectorAll("button")].some((b) => b.textContent === "已开赛")).toBe(true);
    expect(text()).toContain("进行中");
  });

  it("chips 只显示 >0，交手次数 ≥2 才出现；H2H 失败/空时整块隐藏", () => {
    const h2h: H2HDTO = {
      home: { teamId: 1, teamName: "本队", logoUrl: null },
      away: { teamId: 10, teamName: "红队", logoUrl: null },
      overall: { played: 1, winsHome: 1, draws: 0, winsAway: 0, avgGoals: 2 },
      meetings: [
        {
          matchId: 3,
          tournamentId: 1,
          tournamentName: "联赛",
          stageName: "小组赛",
          round: 2,
          leg: 1,
          dateLabel: "第 2 周",
          homeTeamId: 1,
          awayTeamId: 10,
          homeTeamName: "本队",
          awayTeamName: "红队",
          homeLogoUrl: null,
          awayLogoUrl: null,
          scoreHome: 2,
          scoreAway: 1,
          penHome: null,
          penAway: null,
          walkoverSide: null,
          winnerTeamId: 1,
          isThisTournament: true,
        },
      ],
      storylines: [],
      homeForm: [],
      awayForm: [],
      ranks: null,
    };
    renderCard({
      season: season({
        nextMatch: match({ id: 7 }),
        matches: [match({ id: 3, status: "finished", result: "W", scoreFor: 2, scoreAgainst: 1 })],
      }),
      status: status({
        players: [{ playerId: 1, playerName: "张三", remaining: 1, yellows: 1 }],
        injuries: [
          {
            playerId: 2,
            playerName: "李四",
            teamId: 1,
            teamName: "本队",
            severity: "minor",
            injuryName: "膝伤",
            note: null,
            recoverPercent: 50,
            misses: [],
            injuredInLabel: "联赛 · 第 1 轮",
          },
        ],
      }),
      h2h,
    });
    expect(text()).toContain("伤停 1");
    expect(text()).toContain("停赛 1");
    expect(text()).toContain("本赛季第 2 次交手");
    expect(text()).toContain("最近交手");
    expect(host!.querySelectorAll(".mt-h2h li")).toHaveLength(1);
    expect(host!.querySelector(".mt-h2h-side")?.textContent).toBe("主");
    expect(host!.querySelector(".mt-h2h .team-logo")).toBeNull();

    renderCard({ season: season({ nextMatch: match({ id: 7 }) }), h2h: { ...h2h, meetings: [] } });
    expect(host!.querySelector(".mt-h2h")).toBeNull();
  });

  it("点伤停/停赛 chip：缺阵表滚入视口并聚焦标题", () => {
    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollSpy,
    });

    mount(
      <MemoryRouter>
        <NextMatchCard
          season={season({ nextMatch: match({ id: 7 }) })}
          seasonErr={null}
          status={status({
            players: [{ playerId: 1, playerName: "张三", remaining: 1, yellows: 1 }],
            injuries: [
              {
                playerId: 2,
                playerName: "李四",
                teamId: 1,
                teamName: "本队",
                severity: "minor",
                injuryName: "膝伤",
                note: null,
                recoverPercent: 50,
                misses: [],
                injuredInLabel: "联赛 · 第 1 轮",
              },
            ],
          })}
          statusErr={null}
          h2h={null}
        />
        <AbsencePanel
          status={status({
            players: [{ playerId: 1, playerName: "张三", remaining: 1, yellows: 1 }],
            injuries: [],
          })}
          statusErr={null}
          nextMatchId={7}
          nextTournamentId={1}
        />
      </MemoryRouter>,
    );

    const chip = [...host!.querySelectorAll("button.mt-chip")].find((b) =>
      b.getAttribute("aria-label")?.startsWith("伤停 1 人"),
    )!;
    expect(chip).toBeTruthy();
    act(() => chip.dispatchEvent(new MouseEvent("click", { bubbles: true })));

    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.id).toBe("absence-panel-title");
  });


  it("无下一场显示「赛程未定」与完整赛程入口，不显 VS", () => {
    renderCard({ season: season({ nextMatch: null }) });
    expect(text()).toContain("赛程未定");
    expect(text()).toContain("查看完整赛程");
    expect(host!.querySelector(".mt-next-teams")).toBeNull();
  });

  it("season 失败显示赛程不可用；加载中显示加载态", () => {
    renderCard({ seasonErr: "boom" });
    expect(text()).toContain("赛程暂时不可用");
    renderCard({ season: undefined, seasonErr: null });
    expect(text()).toContain("加载中");
  });
});

describe("SeasonRail", () => {
  it("排名大数字+sup、四格固定顺序、en dash 战绩", () => {
    mountWithRouter(<SeasonRail season={season()} seasonErr={null} onSchedule={() => {}} />);
    expect(host!.querySelector(".mt-rank-num")?.textContent).toBe("3");
    expect(host!.querySelector(".mt-rank-sup")?.textContent).toBe("rd");
    expect(text()).toContain("24 分");
    const labels = [...host!.querySelectorAll(".mt-stat-label")].map((el) => el.textContent);
    expect(labels).toEqual(["战绩", "净胜球", "进球", "失球"]);
    const values = [...host!.querySelectorAll(".mt-stat-value")].map((el) => el.textContent);
    expect(values).toEqual(["7–3–2", "+13", "24", "11"]);
  });

  it("赛季状态卡提供积分榜入口", () => {
    mountWithRouter(<SeasonRail season={season()} seasonErr={null} onSchedule={() => {}} />);
    const link = host!.querySelector(".mt-standings-link") as HTMLAnchorElement;
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("/t/1?tab=standings");
    expect(link.getAttribute("aria-label")).toContain("S9 联赛");
  });

  it("淘汰赛无名次显示 — 与说明；无赛事显示空态", () => {
    mountWithRouter(
      <SeasonRail
        season={season({
          summary: { ...season().summary, rank: null, rankLabel: null, points: null },
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    expect(host!.querySelector(".mt-rank-none")?.textContent).toBe("—");
    expect(text()).toContain("淘汰赛无阶段排名");
    expect(host!.querySelector(".mt-rank-pts")?.textContent).toBe("—");

    mountWithRouter(<SeasonRail season={null} seasonErr={null} onSchedule={() => {}} />);
    expect(text()).toContain("还没有赛季数据");
  });

  it("完整赛程按钮在卡片头右侧并触发回调；最近/接下来切换与空态", () => {
    const onSchedule = vi.fn();
    mountWithRouter(<SeasonRail season={season()} seasonErr={null} onSchedule={onSchedule} />);
    const btn = [...host!.querySelectorAll("button")].find((b) => b.textContent === "完整赛程")!;
    act(() => btn.click());
    expect(onSchedule).toHaveBeenCalledTimes(1);
    expect(text()).toContain("还没有已完赛");

    const nextTab = [...host!.querySelectorAll("button")].find((b) => b.textContent === "接下来五场")!;
    act(() => nextTab.click());
    expect(nextTab.getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain("没有待开比赛");
  });

  it("最近五场双弃权：结果徽标隐藏，比分后显示双弃权", () => {
    mountWithRouter(
      <SeasonRail
        season={season({
          recentMatches: [
            match({
              id: 9,
              status: "finished",
              result: null,
              scoreFor: null,
              scoreAgainst: null,
              walkoverSide: "both",
            }),
          ],
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    expect(host!.querySelector(".mt-res")).toBeNull();
    expect(text()).toContain("双弃权");
  });

  it("最近五场行显示 W/D/L 徽标、本队比分、点球与弃权", () => {
    mountWithRouter(
      <SeasonRail
        season={season({
          recentMatches: [
            match({
              id: 1,
              status: "finished",
              result: "W",
              scoreFor: 3,
              scoreAgainst: 2,
              penFor: 4,
              penAgainst: 3,
            }),
          ],
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    expect(host!.querySelector(".mt-res-w")?.textContent).toBe("W");
    expect(text()).toContain("3–2");
    expect(text()).toContain("(点球 4–3)");
    expect(text()).toContain("vs 红队 · S9 联赛 · 小组赛");
  });

  it("最近/接下来五场取全赛事，并逐行显示各自赛事名", () => {
    mountWithRouter(
      <SeasonRail
        season={season({
          allRecentMatches: [
            match({
              id: 21,
              tournamentName: "冠军杯",
              status: "finished",
              result: "W",
              scoreFor: 1,
              scoreAgainst: 0,
            }),
          ],
          allNextMatches: [
            match({ id: 22, tournamentName: "联赛", status: "pending" }),
          ],
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    expect(text()).toContain("vs 红队 · 冠军杯 · 小组赛 · 第 1 轮");
    const nextTab = [...host!.querySelectorAll("button")].find((b) => b.textContent === "接下来五场")!;
    act(() => nextTab.click());
    expect(text()).toContain("vs 红队 · 联赛 · 小组赛 · 第 1 轮");
  });

  it("右栏排名走势：单队模式无下拉，隐藏表含本队与各轮名次", async () => {
    const rankTrend = [
      { round: 1, displayRound: 16, rank: 2, played: 1, pts: 3, goalDiff: 1 },
      { round: 2, displayRound: 17, rank: 1, played: 2, pts: 4, goalDiff: 2 },
    ];
    mountWithRouter(
      <SeasonRail
        season={season({ summary: { ...season().summary, rankTrend } })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    await waitFor(() =>
      expect(host!.querySelector(".rank-trend-table tbody tr")).toBeTruthy(),
    );
    expect(text()).toContain("排名走势");
    expect(host!.querySelector(".rank-trend-card--single")).toBeTruthy();
    expect(host!.querySelector('select[aria-label="查看球队排名走势"]')).toBeNull();
    expect(host!.querySelector('select[aria-label="选择阶段或小组"]')).toBeNull();
    expect(host!.querySelector(".rank-trend-plot")).toBeTruthy();
    const rows = [...host!.querySelectorAll(".rank-trend-table tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent),
    );
    expect(rows).toEqual([
      ["本队", "第 16 轮", "2", "3", "+1", "1"],
      ["本队", "第 17 轮", "1", "4", "+2", "2"],
    ]);
    // 旧夹具没有域/总名次字段：传 undefined，图表走旧回退逻辑。
    const latestProps = chartProps[chartProps.length - 1];
    expect(latestProps.rankDomainMax).toBeUndefined();
    expect(latestProps.rankTrendOverall).toBeUndefined();
  });

  it("右栏排名走势透传 season.summary 的 rankDomainMax / rankTrendOverall", async () => {
    const rankTrend = [
      { round: 1, displayRound: 16, rank: 2, played: 1, pts: 3, goalDiff: 1 },
      { round: 2, displayRound: 17, rank: 1, played: 2, pts: 4, goalDiff: 2 },
    ];
    mountWithRouter(
      <SeasonRail
        season={season({
          summary: {
            ...season().summary,
            rankTrend,
            rankDomainMax: 12,
            rankTrendOverall: true,
          },
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    await waitFor(() =>
      expect(host!.querySelector(".rank-trend-table tbody tr")).toBeTruthy(),
    );
    const latestProps = chartProps[chartProps.length - 1];
    expect(latestProps.rankDomainMax).toBe(12);
    expect(latestProps.rankTrendOverall).toBe(true);
    expect(host!.querySelector(".rank-trend-overall-note")?.textContent).toBe("按联赛总名次");
  });

  it("rankTrend 为空或缺失仍显示走势卡空态；淘汰赛/赛季失败不显示走势卡", async () => {
    mountWithRouter(
      <SeasonRail
        season={season({ summary: { ...season().summary, rankTrend: [] } })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    await waitFor(() => {
      expect(text()).toContain("暂无排名走势（首轮全部结束后生成）");
      expect(host!.querySelector(".rank-trend-lazy")).toBeNull();
    });
    expect(text()).toContain("排名走势");
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();
    expect(host!.querySelector(".rank-trend-table")).toBeNull();
    expect(host!.querySelector('select[aria-label="查看球队排名走势"]')).toBeNull();

    mountWithRouter(
      <SeasonRail
        season={season({
          summary: { ...season().summary, rankTrend: undefined as unknown as Season["summary"]["rankTrend"] },
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    await waitFor(() => {
      expect(text()).toContain("暂无排名走势（首轮全部结束后生成）");
    });
    expect(host!.querySelector(".rank-trend-plot")).toBeNull();

    const rankTrend = [
      { round: 1, displayRound: 16, rank: 2, played: 1, pts: 3, goalDiff: 1 },
    ];
    mountWithRouter(
      <SeasonRail
        season={season({
          summary: {
            ...season().summary,
            rank: null,
            rankLabel: null,
            points: null,
            rankTrend,
          },
        })}
        seasonErr={null}
        onSchedule={() => {}}
      />,
    );
    expect(text()).not.toContain("排名走势");
    expect(host!.querySelector(".rank-trend-card")).toBeNull();

    mountWithRouter(
      <SeasonRail
        season={season({ summary: { ...season().summary, rankTrend } })}
        seasonErr="boom"
        onSchedule={() => {}}
      />,
    );
    expect(text()).not.toContain("排名走势");
    expect(host!.querySelector(".rank-trend-card")).toBeNull();
  });
});

describe("ScheduleView", () => {
  const matches = [
    match({ id: 1, status: "finished", side: "home", result: "W", scoreFor: 2, scoreAgainst: 1, kickoffWeek: 1 }),
    match({ id: 2, status: "pending", side: "away", kickoffWeek: null, kickoffDay: null, kickoffTime: null }),
    match({ id: 3, status: "pending", side: "home", isBye: true, kickoffWeek: 3, opponent: null }),
    match({ id: 4, status: "live", side: "away", scoreFor: 1, scoreAgainst: 1, kickoffWeek: 4 }),
  ];
  const base = season({ matches, nextMatch: matches[1] });

  it("摘要四格顺序固定，进入时下一场卡 aria-current 高亮", () => {
    mountWithRouter(<ScheduleView season={base} seasonErr={null} teamErr={null} onBack={() => {}} />);
    const labels = [...host!.querySelectorAll(".mt-sum-label")].map((el) => el.textContent);
    expect(labels).toEqual(["战绩", "阶段排名", "进球", "失球"]);
    expect([...host!.querySelectorAll(".mt-sum-value")].map((el) => el.textContent)).toEqual([
      "7–3–2",
      "3rd",
      "24",
      "11",
    ]);
    const current = host!.querySelector('a.mt-sched-link[aria-current="page"]') as HTMLAnchorElement;
    expect(current.getAttribute("href")).toBe("/t/1/match/2");
    expect(current.querySelector(".mt-current")).toBeTruthy();
  });

  it("筛选 全部/主场/客场/未踢：本地切换、aria-pressed、不重新请求", () => {
    mountWithRouter(<ScheduleView season={base} seasonErr={null} teamErr={null} onBack={() => {}} />);
    const cards = () => host!.querySelectorAll(".mt-sched-card");
    expect(cards()).toHaveLength(4);
    const filterBtn = (label: string) =>
      [...host!.querySelectorAll(".mt-filter")].find((b) => b.textContent === label) as HTMLButtonElement;
    expect(filterBtn("全部").getAttribute("aria-pressed")).toBe("true");
    act(() => filterBtn("主场").click());
    expect(filterBtn("主场").getAttribute("aria-pressed")).toBe("true");
    expect(filterBtn("全部").getAttribute("aria-pressed")).toBe("false");
    expect(cards()).toHaveLength(2);
    act(() => filterBtn("未踢").click());
    expect(cards()).toHaveLength(1);
    act(() => filterBtn("客场").click());
    expect(cards()).toHaveLength(2);
  });

  it("C 赛程取全赛事，每张卡显示自己的赛事名；标题不写跨赛事", () => {
    const cross = season({
      allMatches: [
        match({ id: 31, tournamentName: "联赛", kickoffWeek: 2 }),
        match({ id: 32, tournamentName: "冠军杯", kickoffWeek: 3 }),
      ],
      nextMatch: null,
    });
    mountWithRouter(<ScheduleView season={cross} seasonErr={null} teamErr={null} onBack={() => {}} />);
    expect(text()).toContain("本队赛程");
    expect(text()).not.toContain("跨赛事");
    expect(host!.querySelector("#mt-match-31")?.textContent).toContain("联赛");
    expect(host!.querySelector("#mt-match-32")?.textContent).toContain("冠军杯");
    const links = [...host!.querySelectorAll(".mt-sched-link")] as HTMLAnchorElement[];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "/t/1/match/31",
      "/t/1/match/32",
    ]);
  });

  it("淘汰赛只显示阶段与回合，不拼第 N 轮", () => {
    const cup = season({
      allMatches: [
        match({
          id: 41,
          tournamentName: "冠军杯",
          stageName: "半决赛",
          stageKind: "elim",
          round: 1,
          leg: 1,
        }),
      ],
      nextMatch: null,
    });
    mountWithRouter(<ScheduleView season={cup} seasonErr={null} teamErr={null} onBack={() => {}} />);
    const card = host!.querySelector("#mt-match-41")?.textContent ?? "";
    expect(card).toContain("半决赛 · 首回合");
    expect(card).not.toContain("第 1 轮");
  });

  it("轮空卡只显示轮空不显对手比分；pending 显示未踢/时间待定；finished 显示结果徽标", () => {
    mountWithRouter(<ScheduleView season={base} seasonErr={null} teamErr={null} onBack={() => {}} />);
    const byId = (id: number) => host!.querySelector(`#mt-match-${id}`) as HTMLElement;
    expect(byId(3).textContent).toContain("轮空");
    expect(byId(3).querySelector(".mt-sched-mid")).toBeNull();
    expect(byId(2).textContent).toContain("时间待定");
    expect(byId(4).textContent).toContain("进行中");
    expect(byId(4).querySelector(".mt-sched-score")?.textContent).toBe("1 – 1");
    expect(byId(1).querySelector(".mt-res-w")?.textContent).toBe("W");
    expect(byId(1).querySelector(".mt-sched-score")?.textContent).toBe("2 – 1");
  });

  it("双弃权：比分 —、显示双弃权、隐藏 W/D/L 结果徽标", () => {
    const both = match({
      id: 5,
      status: "finished",
      scoreFor: null,
      scoreAgainst: null,
      penFor: null,
      penAgainst: null,
      result: "D",
      walkoverSide: "both",
      kickoffWeek: 2,
    });
    mountWithRouter(
      <ScheduleView
        season={season({ matches: [both], nextMatch: null })}
        seasonErr={null}
        teamErr={null}
        onBack={() => {}}
      />,
    );
    expect(text()).toContain("双弃权");
    expect(host!.querySelector("#mt-match-5 .mt-sched-score")?.textContent).toBe("—");
    expect(host!.querySelector("#mt-match-5 .mt-res")).toBeNull();
  });

  it("淘汰赛 rank null 摘要显示 — 与说明；无比赛/错误/加载态", () => {
    mountWithRouter(
      <ScheduleView
        season={season({
          matches,
          nextMatch: null,
          summary: { ...season().summary, rank: null, rankLabel: null },
        })}
        seasonErr={null}
        teamErr={null}
        onBack={() => {}}
      />,
    );
    expect([...host!.querySelectorAll(".mt-sum-value")][1].textContent).toBe("—");
    expect(text()).toContain("淘汰赛无阶段排名");

    mountWithRouter(<ScheduleView season={season({ matches: [] })} seasonErr={null} teamErr={null} onBack={() => {}} />);
    expect(text()).toContain("赛程还没生成");

    mountWithRouter(<ScheduleView season={base} seasonErr={null} teamErr="球队炸了" onBack={() => {}} />);
    expect(text()).toContain("赛程暂时不可用");
    expect(text()).toContain("球队炸了");

    mountWithRouter(<ScheduleView season={undefined} seasonErr={null} teamErr={null} onBack={() => {}} />);
    expect(text()).toContain("加载中");
  });

  it("返回按钮触发 onBack", () => {
    const onBack = vi.fn();
    mountWithRouter(<ScheduleView season={base} seasonErr={null} teamErr={null} onBack={onBack} />);
    const back = [...host!.querySelectorAll("button")].find((b) => b.textContent === "返回我的球队")!;
    act(() => back.click());
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
