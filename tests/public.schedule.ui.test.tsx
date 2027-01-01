// @vitest-environment jsdom
// T10 公开赛程页：淘汰赛两回合分块、空席位占位、零场次阶段提示。
// 仓库未装 @testing-library，沿用 tests/datetime.test.tsx 的 react-dom/client + act 手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import PublicTournament, {
  RoundMatches,
  emptyElimStages,
  groupElimRound,
  matchupWinnerId,
  seatLabel,
} from "../src/pages/PublicTournament";
import type {
  MatchDTO,
  StageDTO,
  StageEntryDTO,
  StageRoundsDTO,
  TournamentDetailDTO,
} from "../shared/types";

const { apiMock, authMock } = vi.hoisted(() => ({ apiMock: vi.fn(), authMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});
// 公开页头部「管理」入口靠 useAuth 判角色：默认未登录（既有用例不受影响），用例内按需改
vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return { ...actual, useAuth: () => authMock() };
});

const ANON_AUTH = {
  user: null,
  loading: false,
  authMode: "shared" as const,
  authHome: null,
  refresh: async () => {},
  applyUser: () => {},
  logout: async () => {},
};

beforeEach(() => {
  authMock.mockReturnValue({ ...ANON_AUTH });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

/**
 * 把当前地址栏 search 渲染到 data-search，供 tab 与 URL 同步的用例断言。
 * #back 用来验证「点击 tab 走 push」：replace 会让后退变成空操作。
 */
function LocationProbe() {
  const loc = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <span data-search={loc.search} />
      <button id="back" onClick={() => navigate(-1)}>
        后退
      </button>
    </>
  );
}

function searchText(): string {
  return host!.querySelector("[data-search]")?.getAttribute("data-search") ?? "";
}

afterEach(() => {
  unmountCurrent();
  apiMock.mockReset();
});

function match(over: Partial<MatchDTO> = {}): MatchDTO {
  return {
    id: 1,
    stageId: 9,
    round: 1,
    slot: 1,
    leg: null,
    homeEntryId: null,
    awayEntryId: null,
    homeTeamName: null,
    awayTeamName: null,
    scoreHome: null,
    scoreAway: null,
    penHome: null,
    penAway: null,
    status: "pending",
    winnerEntryId: null,
    note: null,
    ...over,
  };
}

/** 取当前挂载节点下的「区块标题 + 区块内行」序列（RoundMatches 直接渲染成片段） */
function blocks(): { title: string; rows: HTMLElement[] }[] {
  const out: { title: string; rows: HTMLElement[] }[] = [];
  for (const el of [...(host?.children ?? [])] as HTMLElement[]) {
    if (el.classList.contains("round-title")) out.push({ title: el.textContent ?? "", rows: [] });
    else if (el.classList.contains("match-row") && out.length > 0) out[out.length - 1].rows.push(el);
  }
  return out;
}

function renderRound(stageKind: StageRoundsDTO["kind"], rows: MatchDTO[]) {
  mount(
    <MemoryRouter>
      <RoundMatches tid={1} stageKind={stageKind} rows={rows} />
    </MemoryRouter>,
  );
}

function teamTexts(el: HTMLElement): string[] {
  return [...el.querySelectorAll(".mr-team")].map((t) => t.textContent ?? "");
}

describe("groupElimRound（回合分块）", () => {
  it("两回合制轮次按 slot 配对，leg1/leg2 各归其位且按 slot 排序", () => {
    const rows = [
      match({ id: 4, slot: 2, leg: 2 }),
      match({ id: 1, slot: 1, leg: 1 }),
      match({ id: 3, slot: 2, leg: 1 }),
      match({ id: 2, slot: 1, leg: 2 }),
    ];
    const l = groupElimRound(rows);
    expect(l.twoLeg).toBe(true);
    expect(l.pairs.map((p) => [p.slot, p.leg1?.id ?? null, p.leg2?.id ?? null])).toEqual([
      [1, 1, 2],
      [2, 3, 4],
    ]);
  });

  it("轮空单行（leg=null）只落 leg1 侧，不影响其他 slot 配对", () => {
    const rows = [
      match({ id: 9, slot: 2, leg: 2 }),
      match({ id: 8, slot: 2, leg: 1 }),
      match({ id: 7, slot: 1, note: "轮空", homeEntryId: 100, winnerEntryId: 100 }),
    ];
    const l = groupElimRound(rows);
    expect(l.twoLeg).toBe(true);
    expect(l.pairs.map((p) => [p.slot, p.leg1?.id ?? null, p.leg2?.id ?? null])).toEqual([
      [1, 7, null],
      [2, 8, 9],
    ]);
  });

  it("整轮 leg 全为 null（单场轮次）→ 不分块", () => {
    const l = groupElimRound([match({ id: 1 }), match({ id: 2, slot: 2 })]);
    expect(l.twoLeg).toBe(false);
    expect(l.pairs).toEqual([]);
  });
});

describe("matchupWinnerId（两回合晋级方）", () => {
  const leg1 = match({
    id: 1,
    slot: 1,
    leg: 1,
    homeEntryId: 1,
    awayEntryId: 2,
    homeTeamName: "北京",
    awayTeamName: "上海",
    scoreHome: 3,
    scoreAway: 1,
    status: "finished",
  });

  it("总比分高者晋级（不依赖 leg2 行的 winnerEntryId）", () => {
    const leg2 = match({
      id: 2,
      slot: 1,
      leg: 2,
      homeEntryId: 2,
      awayEntryId: 1,
      homeTeamName: "上海",
      awayTeamName: "北京",
      scoreHome: 0,
      scoreAway: 2,
      status: "finished",
      winnerEntryId: 1,
    });
    expect(matchupWinnerId(leg1, leg2)).toBe(1);
  });

  it("总比分打平看点球（点球在次回合）", () => {
    const l1 = match({ ...leg1, scoreHome: 2, scoreAway: 2 });
    const l2 = match({
      id: 2,
      slot: 1,
      leg: 2,
      homeEntryId: 2,
      awayEntryId: 1,
      scoreHome: 1,
      scoreAway: 1,
      penHome: 4,
      penAway: 3,
      status: "finished",
    });
    expect(matchupWinnerId(l1, l2)).toBe(2);
  });

  it("次回合未报分 / 单行轮空 → 按可用信息取或 null", () => {
    const pending = match({ id: 2, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1 });
    expect(matchupWinnerId(leg1, pending)).toBeNull();
    expect(matchupWinnerId(null, match({ id: 3, winnerEntryId: 7 }))).toBe(7);
  });
});

describe("seatLabel（空席位占位）", () => {
  it("队名优先，其次占位，缺省回退「待定」", () => {
    expect(seatLabel("北京", "1/2")).toBe("北京");
    expect(seatLabel(null, "1/2")).toBe("1/2");
    expect(seatLabel(null, "  ")).toBe("待定");
    expect(seatLabel(null, null)).toBe("待定");
    expect(seatLabel(null, undefined)).toBe("待定");
  });
});

describe("emptyElimStages（零场次淘汰阶段）", () => {
  const elim = (id: number, name = ""): StageDTO => ({
    id,
    kind: "elim",
    sortOrder: id,
    name,
    config: {},
  });
  const meta = (stageId: number): StageRoundsDTO => ({
    stageId,
    name: "",
    kind: "elim",
    sortOrder: stageId,
    rounds: [],
  });

  it("只在 rounds 元信息里缺席的 elim 阶段算零场次", () => {
    const stages = [elim(1, "复赛"), elim(2), { ...elim(3), kind: "group" as const }];
    const empty = emptyElimStages(stages, [meta(1)]);
    expect(empty.map((s) => s.id)).toEqual([2]);
  });
});

describe("RoundMatches（赛程行渲染）", () => {
  it("两回合轮次分「首回合」「次回合」两块：首回合只有本回合比分，次回合带总比分且晋级方高亮", () => {
    const leg1 = match({
      id: 11,
      slot: 1,
      leg: 1,
      homeEntryId: 1,
      awayEntryId: 2,
      homeTeamName: "北京",
      awayTeamName: "上海",
      scoreHome: 3,
      scoreAway: 1,
      status: "finished",
      winnerEntryId: 1,
    });
    const leg2 = match({
      id: 12,
      slot: 1,
      leg: 2,
      homeEntryId: 2,
      awayEntryId: 1,
      homeTeamName: "上海",
      awayTeamName: "北京",
      scoreHome: 0,
      scoreAway: 2,
      status: "finished",
      winnerEntryId: 1,
    });
    renderRound("elim", [leg2, leg1]);

    const bs = blocks();
    expect(bs.map((b) => b.title)).toEqual(["首回合", "次回合"]);
    expect(bs[0].rows).toHaveLength(1);
    expect(bs[1].rows).toHaveLength(1);

    const first = bs[0].rows[0];
    expect(first.textContent).toContain("3");
    expect(first.textContent).toContain("1");
    expect(first.textContent).not.toContain("总比分");
    expect(first.querySelector(".mr-win")).toBeNull();

    const second = bs[1].rows[0];
    expect(second.textContent).toContain("总比分");
    expect(second.textContent).toContain("1:5");
    // 队名旁有 TeamLogo 首字回退，textContent 会是「北北京」
    const winners = [...second.querySelectorAll(".mr-team.mr-win")];
    expect(winners).toHaveLength(1);
    expect(winners[0].textContent).toContain("北京");
  });

  it("轮空单行（无 leg2）保留本行 winner 高亮", () => {
    renderRound("elim", [
      match({
        id: 21,
        slot: 1,
        note: "轮空",
        homeEntryId: 5,
        awayEntryId: null,
        homeTeamName: "北京",
        status: "finished",
        winnerEntryId: 5,
      }),
      match({ id: 22, slot: 2, leg: 1, homeEntryId: 6, awayEntryId: 7 }),
      match({ id: 23, slot: 2, leg: 2, homeEntryId: 7, awayEntryId: 6 }),
    ]);
    const bs = blocks();
    expect(bs.map((b) => b.title)).toEqual(["首回合", "次回合"]);
    expect(bs[0].rows[0].querySelector(".mr-win")?.textContent).toContain("北京");
    expect(bs[0].rows[1].querySelector(".mr-win")).toBeNull();
  });

  it("单场轮次（leg 全为 null）不分块，整轮一行一场", () => {
    renderRound("elim", [
      match({
        id: 31,
        slot: 1,
        homeEntryId: 1,
        awayEntryId: 2,
        homeTeamName: "甲",
        awayTeamName: "乙",
        scoreHome: 2,
        scoreAway: 0,
        status: "finished",
        winnerEntryId: 1,
      }),
      match({ id: 32, slot: 2, homeEntryId: 3, awayEntryId: 4, homeTeamName: "丙", awayTeamName: "丁" }),
    ]);
    expect(host!.querySelectorAll(".round-title")).toHaveLength(0);
    expect(host!.querySelectorAll(".match-row")).toHaveLength(2);
    expect(host!.querySelector(".mr-win")?.textContent).toContain("甲");
  });

  it("非淘汰阶段即便有 leg 也不分块", () => {
    renderRound("group", [match({ id: 41, leg: 1 }), match({ id: 42, leg: 2 })]);
    expect(host!.querySelectorAll(".round-title")).toHaveLength(0);
    expect(host!.querySelectorAll(".match-row")).toHaveLength(2);
  });

  it("空席位显示候选占位「1/2 vs 3/4」，次回合沿用对调后的占位", () => {
    renderRound("elim", [
      match({ id: 51, slot: 1, leg: 1, homePlaceholder: "1/2", awayPlaceholder: "3/4" }),
      match({ id: 52, slot: 1, leg: 2, homePlaceholder: "3/4", awayPlaceholder: "1/2" }),
    ]);
    const bs = blocks();
    expect(teamTexts(bs[0].rows[0])).toEqual(["1/2", "3/4"]);
    expect(teamTexts(bs[1].rows[0])).toEqual(["3/4", "1/2"]);
  });

  it("次回合未开赛：副行显示首回合比分（次回合主队视角）", () => {
    renderRound("elim", [
      match({ id: 81, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
      match({ id: 82, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1, homeTeamName: "上海", awayTeamName: "北京" }),
    ]);
    const row = blocks()[1].rows[0];
    expect(row.textContent).toContain("首回合 1:2");
    expect(row.textContent).not.toContain("总比分");
    expect(row.querySelector(".mr-scorebox")?.textContent).not.toContain("首回合");
    expect(row.querySelector(".mr-meta .mr-tie-line")?.textContent).toContain("首回合 1:2");
  });

  it("次回合进行中：副行显示实时总比分", () => {
    renderRound("elim", [
      match({ id: 83, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
      match({ id: 84, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1, homeTeamName: "上海", awayTeamName: "北京", scoreHome: 1, scoreAway: 0, status: "live" }),
    ]);
    const row = blocks()[1].rows[0];
    expect(row.textContent).toContain("总比分 2:2");
    expect(row.textContent).not.toContain("首回合");
    expect(row.querySelector(".mr-scorebox")?.textContent).not.toContain("总比分");
    expect(row.querySelector(".mr-meta .mr-tie-line")?.textContent).toContain("总比分 2:2");
  });

  it("占位缺省/空白回退「待定」", () => {
    renderRound("elim", [
      match({ id: 61, slot: 1, homePlaceholder: undefined, awayPlaceholder: "" }),
      match({ id: 62, slot: 2, homePlaceholder: null, awayPlaceholder: "   " }),
    ]);
    expect(teamTexts(host!.querySelectorAll(".match-row")[0] as HTMLElement)).toEqual(["待定", "待定"]);
    expect(teamTexts(host!.querySelectorAll(".match-row")[1] as HTMLElement)).toEqual(["待定", "待定"]);
  });
});

describe("公开赛程页整页", () => {
  const detail: TournamentDetailDTO = {
    tournament: {
      id: 1,
      name: "测试杯",
      description: null,
      format: "group_knockout",
      status: "running",
      createdAt: "2026-10-01T00:00:00.000Z",
      entryCount: 8,
      coverUrl: null,
    },
    stages: [
      { id: 9, kind: "elim", sortOrder: 2, name: "复赛", config: { legs: 2 } },
      { id: 10, kind: "group", sortOrder: 1, name: "A 组", config: {} },
    ],
    groups: [],
    entries: [],
  };

  function mockApi(over: Record<string, unknown> = {}) {
    apiMock.mockImplementation(async (path: string) => {
      if (path in over) return over[path];
      if (path === "/api/public/announcement") return { announcement: null };
      if (path === "/api/public/tournaments/1") return detail;
      if (path === "/api/public/tournaments/1/matches/summary") return { recent: [], upcoming: [] };
      if (path === "/api/public/tournaments/1/matches/rounds") return { stages: [] };
      if (path === "/api/public/tournaments/1/standings") return { standings: [], rankZones: null };
      // 其余 tab（参赛球队/榜单/数据）直接落在对应 URL 时要能正常渲染：补齐这些 tab 的取数
      if (path === "/api/public/tournaments/1/toplists")
        return {
          scorers: [],
          assists: [],
          cardsPlayers: [],
          injuries: [],
          teamGoals: [],
          teamConceded: [],
          cleanSheets: [],
          cardsTeams: [],
        };
      if (path === "/api/public/tournaments/1/injuries") return { groups: [] };
      if (path === "/api/public/tournaments/1/stats")
        return {
          progress: { total: 0, finished: 0, live: 0, pending: 0 },
          goals: { total: 0, avg: 0, penScored: 0, penMissed: 0 },
          cards: { yellows: 0, reds: 0 },
          biggestMargin: null,
          injuryMatch: null,
          fun: { topTeam: null, bestDefense: null, maxMatchGoals: null, ownGoals: 0 },
          topMatches: [],
          roundTrend: [],
        };
      throw new Error(`unexpected api path: ${path}`);
    });
  }

  function mountPage(initialPath = "/t/1") {
    mount(
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route
            path="/t/:id"
            element={
              <>
                <PublicTournament />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
  }

  async function clickTab(label: string) {
    const btn = [...host!.querySelectorAll("button.tab")].find(
      (b) => b.textContent?.trim() === label,
    );
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    await flush();
  }

  async function goBack() {
    const btn = host!.querySelector<HTMLButtonElement>("#back");
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    await flush();
  }

  const TAB_LABEL: Record<string, string> = {
    schedule: "赛程",
    standings: "积分榜",
    teams: "参赛球队",
    toplists: "榜单",
    stats: "数据",
  };

  it("打开 /t/1 时把默认 tab=schedule 补进 URL", async () => {
    mockApi();
    mountPage();
    await flush();
    expect(searchText()).toContain("tab=schedule");
  });

  it("点「积分榜」时把 tab=standings 写进 URL", async () => {
    mockApi();
    mountPage();
    await flush();
    await clickTab("积分榜");
    expect(host!.querySelector(".tab-active")?.textContent).toBe("积分榜");
    expect(searchText()).toContain("tab=standings");
  });

  it("点 tab 走 push：后退可回到上一个 tab", async () => {
    mockApi();
    mountPage();
    await flush();
    // 默认补齐走 replace，历史里只有 /t/1?tab=schedule 这一条
    expect(searchText()).toBe("?tab=schedule");
    await clickTab("积分榜");
    expect(searchText()).toBe("?tab=standings");
    await goBack();
    // 点击若用 replace，后退是空操作：仍停在积分榜，两条断言都会挂
    expect(host!.querySelector(".tab-active")?.textContent).toBe("赛程");
    expect(searchText()).toBe("?tab=schedule");
  });

  it.each(["teams", "toplists", "stats"] as const)(
    "带 ?tab=%s 打开直接落在该 tab，search 不被改写",
    async (key) => {
      mockApi();
      mountPage(`/t/1?tab=${key}`);
      await flush();
      expect(host!.querySelector(".tab-active")?.textContent).toBe(TAB_LABEL[key]);
      expect(searchText()).toBe(`?tab=${key}`);
    },
  );

  it("带 ?tab=standings 打开直接落在积分榜，search 保持不变", async () => {
    mockApi();
    mountPage("/t/1?tab=standings");
    await flush();
    expect(host!.querySelector(".tab-active")?.textContent).toBe("积分榜");
    expect(host!.textContent).toContain("积分榜尚未产生");
    expect(searchText()).toBe("?tab=standings");
  });

  it("公开积分榜按 standings 响应里的 fairPlay 渲染同分说明", async () => {
    const standings = [
      {
        stageId: 10,
        kind: "group",
        name: "A 组",
        sortOrder: 1,
        groups: [
          {
            groupId: 1,
            name: "A",
            rows: [
              {
                entryId: 1,
                teamId: 101,
                teamName: "北京",
                teamLogoUrl: null,
                seed: 1,
                played: 1,
                won: 1,
                drawn: 0,
                lost: 0,
                goalsFor: 2,
                goalsAgainst: 0,
                penWon: 0,
                penLost: 0,
                pts: 3,
                pointsDeducted: 0,
                carriedPts: 0,
                fairPlay: 6,
                form: ["W"],
                nextOpponent: null,
                rank: 1,
              },
            ],
          },
        ],
        carry: null,
        finished: true,
      },
    ];
    mockApi({
      "/api/public/tournaments/1/standings": {
        standings,
        rankZones: null,
        tiebreakers: [],
        fairPlay: { yellow: 2, red: 3 },
      },
    });
    mountPage("/t/1?tab=standings");
    await flush();
    await flush();
    const note = host!.querySelector(".standings-note")?.textContent ?? "";
    expect(note).toContain("公平竞赛积分");
    expect(note).toContain("黄牌×2 + 红牌×3");
    expect(note).toContain("低者靠前");
    expect(note).toContain("当前未启用其他同分规则");
  });

  it("打开 /t/1?foo=1 补齐 tab=schedule 且保留 foo=1", async () => {
    mockApi();
    mountPage("/t/1?foo=1");
    await flush();
    const sp = new URLSearchParams(searchText());
    expect(sp.get("tab")).toBe("schedule");
    expect(sp.get("foo")).toBe("1");
  });

  it("点 tab 时保留未知参数（分享链接的 utm 等）", async () => {
    mockApi();
    mountPage("/t/1?foo=1");
    await flush();
    await clickTab("积分榜");
    const sp = new URLSearchParams(searchText());
    expect(sp.get("tab")).toBe("standings");
    expect(sp.get("foo")).toBe("1");
  });

  it("非法 tab 值被静默纠正为 tab=schedule", async () => {
    mockApi();
    mountPage("/t/1?tab=bogus");
    await flush();
    const sp = new URLSearchParams(searchText());
    expect(sp.get("tab")).toBe("schedule");
  });

  it("淘汰阶段零场次：显示「赛程待编排」而不是通用空文案", async () => {
    mockApi();
    mountPage();
    await flush();
    expect(host!.textContent).toContain("复赛");
    expect(host!.textContent).toContain("赛程待编排");
    expect(host!.textContent).not.toContain("赛程还没排出来");
  });

  it("零场次小组阶段也显示名册，且不显示「赛程待编排」", async () => {
    mockApi({
      "/api/public/tournaments/1": {
        ...detail,
        stages: detail.stages.map((s) =>
          s.id === 10
            ? {
                ...s,
                entries: [
                  { entryId: 1, teamId: 101, teamName: "北京", seed: 1, entrySource: "initial", status: "active", groupId: null, fromStageId: null },
                  { entryId: 2, teamId: 102, teamName: "上海", seed: 2, entrySource: "initial", status: "active", groupId: null, fromStageId: null },
                ],
              }
            : s,
        ),
      },
    });
    mountPage();
    await flush();

    const groupBlock = [...host!.querySelectorAll(".stage-block")].find((b) =>
      b.textContent?.includes("A 组"),
    );
    expect(groupBlock).toBeTruthy();
    const roster = groupBlock!.querySelector(".stage-roster-public") as HTMLDetailsElement | null;
    expect(roster).not.toBeNull();
    expect(roster!.querySelector("summary")?.textContent).toBe("参赛 2 队");
    expect(groupBlock!.textContent).toContain("北京");
    expect(groupBlock!.textContent).not.toContain("赛程待编排");
  });

  it("回填名册（seed=0）只显示队名，不显示 #0", async () => {
    mockApi({
      "/api/public/tournaments/1": {
        ...detail,
        stages: detail.stages.map((s) =>
          s.id === 10
            ? {
                ...s,
                entries: [
                  { entryId: 1, teamId: 101, teamName: "北京", seed: 0, entrySource: "backfill", status: "active", groupId: null, fromStageId: null },
                  { entryId: 2, teamId: 102, teamName: "上海", seed: 0, entrySource: "backfill", status: "active", groupId: null, fromStageId: null },
                ],
              }
            : s,
        ),
      },
    });
    mountPage();
    await flush();

    const groupBlock = [...host!.querySelectorAll(".stage-block")].find((b) =>
      b.textContent?.includes("A 组"),
    );
    expect(groupBlock).toBeTruthy();
    expect(groupBlock!.textContent).toContain("北京");
    expect(groupBlock!.textContent).toContain("上海");
    expect(groupBlock!.textContent).not.toContain("#0");
  });

  it("有轮次时按两回合分块渲染，并显示总比分", async () => {
    mockApi({
      "/api/public/tournaments/1/matches?stageId=9&round=1": {
        matches: [
          match({ id: 71, stageId: 9, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 3, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
          match({ id: 72, stageId: 9, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1, homeTeamName: "上海", awayTeamName: "北京", scoreHome: 0, scoreAway: 2, status: "finished", winnerEntryId: 1 }),
        ],
      },
      "/api/public/tournaments/1/matches/rounds": {
        stages: [
          { stageId: 9, name: "复赛", kind: "elim", sortOrder: 2, rounds: [{ round: 1, count: 2, live: 0, finished: 2, pending: 0 }] },
        ],
      },
    });
    mountPage();
    await flush();
    expect(host!.textContent).toContain("首回合");
    expect(host!.textContent).toContain("次回合");
    expect(host!.textContent).toContain("总比分");
    expect(host!.textContent).not.toContain("赛程待编排");
  });

  it("进行中区块的次回合行也带实时总比分（与赛程 tab 同口径）", async () => {
    mockApi({
      "/api/public/tournaments/1/matches/rounds": {
        stages: [
          {
            stageId: 9,
            name: "复赛",
            kind: "elim",
            sortOrder: 2,
            rounds: [
              { round: 1, count: 1, live: 1, finished: 0, pending: 0 },
              { round: 2, count: 1, live: 1, finished: 0, pending: 0 },
            ],
          },
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=1": {
        matches: [
          match({ id: 71, stageId: 9, round: 1, slot: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 1, scoreAway: 0, status: "live" }),
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=2": {
        matches: [
          match({ id: 72, stageId: 9, round: 2, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 3, homeTeamName: "北京", awayTeamName: "广州", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
          match({ id: 73, stageId: 9, round: 2, slot: 1, leg: 2, homeEntryId: 3, awayEntryId: 1, homeTeamName: "广州", awayTeamName: "北京", scoreHome: 1, scoreAway: 0, status: "live" }),
        ],
      },
    });
    mountPage();
    await flush();
    const liveBlock = [...host!.querySelectorAll(".stage-block")].find((b) =>
      b.querySelector(".stage-head-live"),
    );
    expect(liveBlock).toBeTruthy();
    expect(liveBlock!.textContent).toContain("广州");
    expect(liveBlock!.textContent).toContain("总比分 2:2");
    expect(liveBlock!.textContent).not.toContain("首回合");
  });

  it("全部完赛时默认停在最后一轮（与管理页「比赛」tab 同口径）", async () => {
    mockApi({
      "/api/public/tournaments/1/matches/rounds": {
        stages: [
          {
            stageId: 9,
            name: "复赛",
            kind: "elim",
            sortOrder: 2,
            rounds: [
              { round: 1, count: 1, live: 0, finished: 1, pending: 0 },
              { round: 2, count: 1, live: 0, finished: 1, pending: 0 },
            ],
          },
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=1": {
        matches: [
          match({ id: 71, stageId: 9, round: 1, slot: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 1, scoreAway: 0, status: "finished", winnerEntryId: 1 }),
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=2": {
        matches: [
          match({ id: 72, stageId: 9, round: 2, slot: 1, homeEntryId: 1, awayEntryId: 3, homeTeamName: "北京", awayTeamName: "广州", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
        ],
      },
    });
    mountPage();
    await flush();
    // 只拉选中轮：渲染的是第 2 轮（决赛）的内容，第 1 轮内容不出现
    expect(host!.querySelector(".rt-chip.rt-active")?.textContent).toContain("· 决赛");
    expect(host!.textContent).toContain("广州");
    expect(host!.textContent).not.toContain("上海");
  });

  it("首轮含轮空、真打已完赛时默认停在最早未开打的下一轮", async () => {
    mockApi({
      "/api/public/tournaments/1/matches/rounds": {
        stages: [
          {
            stageId: 9,
            name: "复赛",
            kind: "elim",
            sortOrder: 2,
            rounds: [
              // 6 队单淘汰首轮：2 场真打已完赛 + 2 场轮空。轮空 status 也是 pending，
              // 但服务端口径已剔除（worker/routes/public.ts 轮次端点），故首轮 pending 为 0
              { round: 1, count: 4, live: 0, finished: 2, pending: 0 },
              { round: 2, count: 2, live: 0, finished: 0, pending: 2 },
              { round: 3, count: 1, live: 0, finished: 0, pending: 1 },
            ],
          },
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=1": {
        matches: [
          match({ id: 70, stageId: 9, round: 1, slot: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 0, status: "finished", winnerEntryId: 1 }),
          match({ id: 71, stageId: 9, round: 1, slot: 2, homeEntryId: 3, awayEntryId: 4, homeTeamName: "广州", awayTeamName: "深圳", scoreHome: 3, scoreAway: 1, status: "finished", winnerEntryId: 3 }),
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=2": {
        matches: [
          match({ id: 72, stageId: 9, round: 2, slot: 1, homeEntryId: 5, awayEntryId: 1, homeTeamName: "天津", awayTeamName: "北京" }),
          match({ id: 73, stageId: 9, round: 2, slot: 2, homeEntryId: 6, awayEntryId: 3, homeTeamName: "沈阳", awayTeamName: "广州" }),
        ],
      },
    });
    mountPage();
    await flush();
    // 默认轮 = 最早未开打的第 2 轮（半决赛），而不是仍挂着轮空场次的第 1 轮
    expect(host!.querySelector(".rt-chip.rt-active")?.textContent).toContain("· 半决赛");
    expect(host!.textContent).toContain("天津");
    expect(host!.textContent).not.toContain("上海");
    // 页面只拉选中轮；逐轮拉取失败会被页面静默吞掉，故直接钉实拉路径
    const fetched = apiMock.mock.calls.map((c) => String(c[0]));
    expect(fetched.some((p) => p.includes("stageId=9&round=2"))).toBe(true);
    expect(fetched.some((p) => p.includes("stageId=9&round=1"))).toBe(false);
    expect(fetched.some((p) => p.includes("stageId=9&round=3"))).toBe(false);
  });

  function setRole(role: "coach" | "admin" | "superadmin" | null) {
    authMock.mockReturnValue({
      ...ANON_AUTH,
      user:
        role === null
          ? null
          : { id: 7, name: "测试号", role, teamId: null, locked: false, mustChangePassword: false },
    });
  }

  it("管理员与超管看得到头部「管理」入口，指向对应赛事的管理页", async () => {
    for (const role of ["admin", "superadmin"] as const) {
      setRole(role);
      mockApi();
      mountPage();
      await flush();
      const link = host!.querySelector("a.pub-manage-btn");
      expect(link?.getAttribute("href")).toBe("/admin/t/1");
      expect(link?.textContent).toBe("管理");
    }
  });

  it("教练与游客看不到「管理」入口", async () => {
    for (const role of ["coach", null] as const) {
      setRole(role);
      mockApi();
      mountPage();
      await flush();
      expect(host!.querySelector("a.pub-manage-btn")).toBeNull();
      expect(host!.querySelectorAll('.pub-head-side a[href^="/admin"]')).toHaveLength(0);
    }
  });

  it("阶段卡显示「参赛 N 队」：默认折叠、展开看队名，withdrawn 不露出", async () => {
    const roster: StageEntryDTO[] = [
      {
        entryId: 1,
        teamId: 101,
        teamName: "北京",
        seed: 1,
        entrySource: "initial",
        status: "active",
        groupId: null,
        fromStageId: null,
      },
      {
        entryId: 2,
        teamId: 102,
        teamName: "上海",
        seed: 2,
        entrySource: "initial",
        status: "active",
        groupId: null,
        fromStageId: null,
      },
      {
        entryId: 3,
        teamId: 103,
        teamName: "退赛队",
        seed: 3,
        entrySource: "manual",
        status: "withdrawn",
        groupId: null,
        fromStageId: null,
      },
    ];
    mockApi({
      "/api/public/tournaments/1": {
        ...detail,
        stages: detail.stages.map((s) => (s.id === 9 ? { ...s, entries: roster } : s)),
      },
    });
    mountPage();
    await flush();

    const box = host!.querySelector(".stage-roster-public") as HTMLDetailsElement | null;
    expect(box).not.toBeNull();
    expect(box!.open).toBe(false);
    expect(box!.querySelector("summary")?.textContent).toBe("参赛 2 队");
    expect(box!.textContent).toContain("北京");
    expect(box!.textContent).not.toContain("退赛队");

    await act(async () => {
      box!.querySelector("summary")!.click();
    });
    expect(box!.open).toBe(true);
  });

  it("默认轮选中后把轮次条横向滚到当前轮居中", async () => {
    mockApi({
      "/api/public/tournaments/1/matches/rounds": {
        stages: [
          {
            stageId: 9,
            name: "复赛",
            kind: "elim",
            sortOrder: 2,
            rounds: Array.from({ length: 8 }, (_, i) => ({
              round: i + 1,
              count: 1,
              live: 0,
              finished: 0,
              pending: 1,
            })),
          },
        ],
      },
      "/api/public/tournaments/1/matches?stageId=9&round=1": { matches: [] },
    });
    const mkRect = (left: number, width: number): DOMRect =>
      ({
        left,
        width,
        right: left + width,
        top: 0,
        bottom: 40,
        height: 40,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const clientSpy = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("round-tabs") ? 300 : 0;
      });
    const scrollSpy = vi
      .spyOn(HTMLElement.prototype, "scrollWidth", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.classList.contains("round-tabs") ? 1200 : 0;
      });
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("round-tabs")) return mkRect(0, 300);
        if (this.classList.contains("rt-active")) return mkRect(900, 100);
        return mkRect(0, 0);
      });
    try {
      mountPage();
      await flush();
      const tabs = host!.querySelector<HTMLElement>(".round-tabs");
      expect(tabs).not.toBeNull();
      expect(tabs!.querySelector(".rt-chip.rt-active")).not.toBeNull();
      // active 中心 950 - 半宽 150 = 800，落在 [0, 900] 内
      expect(tabs!.scrollLeft).toBe(800);
    } finally {
      clientSpy.mockRestore();
      scrollSpy.mockRestore();
      rectSpy.mockRestore();
    }
  });
});
