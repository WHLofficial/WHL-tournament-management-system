// @vitest-environment jsdom
// T7 公开端资格赛：阶段标题、按树分块、轮空与「已晋级」；赛历 stream 标签。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import PublicTournament, { groupQualifierTrees } from "../src/pages/PublicTournament";
import { STREAM_LABEL, roundDisplayOf } from "../src/pages/season/data";
import type {
  MatchDTO,
  RoundMetaDTO,
  StageConfig,
  StageDTO,
  StageEntryDTO,
  TournamentDetailDTO,
} from "../shared/types";

const { apiMock, authMock } = vi.hoisted(() => ({ apiMock: vi.fn(), authMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});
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

function mount(node: React.ReactNode) {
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
  apiMock.mockReset();
});

function match(over: Partial<MatchDTO> = {}): MatchDTO {
  return {
    id: 1,
    stageId: 30,
    round: 1,
    slot: 1,
    treeNo: null,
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

function entry(entryId: number, teamName: string, seed: number): StageEntryDTO {
  return {
    entryId,
    teamId: 100 + entryId,
    teamName,
    seed,
    entrySource: "initial",
    status: "active",
    groupId: null,
    fromStageId: null,
  };
}

const ROSTER = [
  entry(1, "北京", 1),
  entry(2, "上海", 2),
  entry(3, "广州", 3),
  entry(4, "深圳", 4),
  entry(5, "天津", 5),
  entry(6, "沈阳", 6),
];

const STAGE: StageDTO = {
  id: 30,
  kind: "qualifier",
  sortOrder: 1,
  name: null,
  config: { legs: 1, qualifyCount: 2 } as StageConfig,
  entries: ROSTER,
};

const DETAIL: TournamentDetailDTO = {
  tournament: {
    id: 1,
    name: "资格赛杯",
    description: null,
    format: "group_knockout",
    status: "running",
    createdAt: "2026-10-01T00:00:00.000Z",
    entryCount: 6,
    coverUrl: null,
  },
  stages: [STAGE],
  groups: [],
  entries: [],
};

// 6 进 2：两棵 3 队小树，每树首轮 1 场真打 + 1 个轮空，第 2 轮树内决赛。
const QUALIFIER_MATCHES: MatchDTO[] = [
  // 第 1 棵树
  match({ id: 101, treeNo: 1, round: 1, slot: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 0, status: "finished", winnerEntryId: 1 }),
  match({ id: 102, treeNo: 1, round: 1, slot: 2, homeEntryId: 3, homeTeamName: "广州", note: "轮空", winnerEntryId: 3 }),
  match({ id: 103, treeNo: 1, round: 2, slot: 1, homeEntryId: 1, awayEntryId: 3, homeTeamName: "北京", awayTeamName: "广州", scoreHome: 1, scoreAway: 0, status: "finished", winnerEntryId: 1 }),
  // 第 2 棵树
  match({ id: 104, treeNo: 2, round: 1, slot: 1, homeEntryId: 4, awayEntryId: 5, homeTeamName: "深圳", awayTeamName: "天津", scoreHome: 0, scoreAway: 2, status: "finished", winnerEntryId: 5 }),
  match({ id: 105, treeNo: 2, round: 1, slot: 2, homeEntryId: 6, homeTeamName: "沈阳", note: "轮空", winnerEntryId: 6 }),
  match({ id: 106, treeNo: 2, round: 2, slot: 1, homeEntryId: 5, awayEntryId: 6, homeTeamName: "天津", awayTeamName: "沈阳", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 5 }),
];

function mockApi(
  stage: StageDTO = STAGE,
  matches: MatchDTO[] = QUALIFIER_MATCHES,
  rounds: RoundMetaDTO[] = [
    { round: 1, count: 4, live: 0, finished: 3, pending: 0 },
    { round: 2, count: 2, live: 0, finished: 2, pending: 0 },
  ],
) {
  apiMock.mockImplementation(async (path: string) => {
    if (path === "/api/public/announcement") return { announcement: null };
    if (path === "/api/public/tournaments/1") return { ...DETAIL, stages: [stage] };
    if (path === "/api/public/tournaments/1/matches/summary") return { recent: [], upcoming: [] };
    if (path === "/api/public/tournaments/1/matches/rounds")
      return {
        stages: [
          {
            stageId: stage.id,
            name: stage.name,
            kind: stage.kind,
            sortOrder: stage.sortOrder,
            rounds,
          },
        ],
      };
    // 资格赛整阶段一次拉全（树内要跨轮展示）
    if (path === `/api/public/tournaments/1/matches?stageId=${stage.id}`)
      return { matches };
    throw new Error(`unexpected api path: ${path}`);
  });
}

function mountPage() {
  mount(
    <MemoryRouter initialEntries={["/t/1"]}>
      <Routes>
        <Route path="/t/:id" element={<PublicTournament />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("groupQualifierTrees（按树分组）", () => {
  it("按 treeNo 升序分树、树内按轮次升序，树内决赛胜者作为晋级方", () => {
    const groups = groupQualifierTrees([...QUALIFIER_MATCHES].reverse());
    expect(groups.map((g) => g.tree)).toEqual([1, 2]);
    expect(groups[0].rounds.map((r) => r.round)).toEqual([1, 2]);
    expect(groups[0].rounds[0].rows.map((m) => m.id)).toEqual([101, 102]);
    expect(groups[0].winnerId).toBe(1);
    expect(groups[1].winnerId).toBe(5);
  });

  it("没有 treeNo 的行不渲染，未落位的树不出现", () => {
    const groups = groupQualifierTrees([
      ...QUALIFIER_MATCHES,
      match({ id: 999, stageId: 30, round: 1, slot: 1 }), // 非资格赛口径的空行
    ]);
    expect(groups.map((g) => g.tree)).toEqual([1, 2]);
  });
});

describe("公开端资格赛页", () => {
  it("按树分块展示：阶段标题、两棵树、轮空与已晋级", async () => {
    mockApi();
    mountPage();
    await flush();

    expect(host!.textContent).toContain("资格赛 · 6 队 → 2 名额");
    const trees = [...host!.querySelectorAll(".qualifier-tree")] as HTMLElement[];
    expect(trees).toHaveLength(2);
    expect(trees[0].querySelector(".tree-head")?.textContent).toBe("第 1 棵树");
    expect(trees[1].querySelector(".tree-head")?.textContent).toBe("第 2 棵树");

    // 树内跨轮：首轮（含轮空）与树内决赛都在同一棵树里，按轮次升序
    const roundHeads = [...trees[0].querySelectorAll(".round-title")].map((el) => el.textContent);
    expect(roundHeads).toContain("资格赛 第 1 轮");
    expect(roundHeads).toContain("资格赛 第 2 轮");
    expect(trees[0].textContent).toContain("北京");
    expect(trees[0].textContent).toContain("轮空");
    expect(trees[0].textContent).not.toContain("深圳");

    // 每棵树决赛胜者各一个「已晋级」徽标
    const advanced = [...host!.querySelectorAll(".ms-advanced")].map((el) => el.textContent);
    expect(advanced).toEqual(["已晋级", "已晋级"]);
  });

  it("名额数多于实际建出的树时，没场次的树不渲染", async () => {
    mockApi({ ...STAGE, config: { legs: 1, qualifyCount: 3 } as StageConfig });
    mountPage();
    await flush();

    expect(host!.textContent).toContain("资格赛 · 6 队 → 3 名额");
    expect(host!.querySelectorAll(".qualifier-tree")).toHaveLength(2);
    expect(host!.textContent).not.toContain("第 3 棵树");
  });
});

// 两棵树进度不同：第 1 轮（树 2）与第 2 轮（树 1）各有一场 live。
const LIVE_QUALIFIER_MATCHES: MatchDTO[] = [
  match({ id: 301, treeNo: 1, round: 1, slot: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 0, status: "finished", winnerEntryId: 1 }),
  match({ id: 302, treeNo: 1, round: 1, slot: 2, homeEntryId: 3, homeTeamName: "广州", note: "轮空" }),
  match({ id: 303, treeNo: 1, round: 2, slot: 1, homeEntryId: 1, awayEntryId: 3, homeTeamName: "北京", awayTeamName: "广州", scoreHome: 1, scoreAway: 0, status: "live" }),
  match({ id: 304, treeNo: 2, round: 1, slot: 1, homeEntryId: 4, awayEntryId: 5, homeTeamName: "深圳", awayTeamName: "天津", scoreHome: 0, scoreAway: 0, status: "live" }),
  match({ id: 305, treeNo: 2, round: 1, slot: 2, homeEntryId: 6, homeTeamName: "沈阳", note: "轮空" }),
  match({ id: 306, treeNo: 2, round: 2, slot: 1 }),
];
const LIVE_QUALIFIER_ROUNDS: RoundMetaDTO[] = [
  { round: 1, count: 4, live: 1, finished: 2, pending: 0 },
  { round: 2, count: 2, live: 1, finished: 0, pending: 1 },
];

describe("资格赛 live 缓存与双回合晋级标记", () => {
  it("「进行中」区块从整阶段缓存读取资格赛其他轮次的 live 场次", async () => {
    mockApi(STAGE, LIVE_QUALIFIER_MATCHES, LIVE_QUALIFIER_ROUNDS);
    mountPage();
    await flush();

    const liveSection = host!.querySelector(".stage-head-live")?.closest("section");
    expect(liveSection).not.toBeNull();
    const liveRows = [...liveSection!.querySelectorAll(".match-row")];
    expect(liveRows).toHaveLength(1);
    expect(liveRows[0].textContent).toContain("北京");
    expect(liveRows[0].textContent).toContain("广州");
  });

  // 双回合树决赛：首回合 2:0，次回合主客互换、进行中 1:0（总比分北京 2:1 领先）。
  const TWO_LEG_STAGE: StageDTO = {
    ...STAGE,
    config: { legs: 2, qualifyCount: 1 } as StageConfig,
    entries: ROSTER.slice(0, 2),
  };
  const TWO_LEG_LIVE: MatchDTO[] = [
    match({ id: 401, treeNo: 1, round: 1, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 0, status: "finished", winnerEntryId: 1 }),
    match({ id: 402, treeNo: 1, round: 1, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1, homeTeamName: "上海", awayTeamName: "北京", scoreHome: 1, scoreAway: 0, status: "live" }),
  ];
  const TWO_LEG_FINISHED: MatchDTO[] = TWO_LEG_LIVE.map((m) =>
    m.id === 402 ? { ...m, status: "finished" as const } : m,
  );
  const TWO_LEG_LIVE_ROUNDS: RoundMetaDTO[] = [
    { round: 1, count: 2, live: 1, finished: 1, pending: 0 },
  ];
  const TWO_LEG_FINISHED_ROUNDS: RoundMetaDTO[] = [
    { round: 1, count: 2, live: 0, finished: 2, pending: 0 },
  ];

  it("双回合决赛次回合 live 时不提前标记已晋级，两回合完赛后才标记", async () => {
    mockApi(TWO_LEG_STAGE, TWO_LEG_LIVE, TWO_LEG_LIVE_ROUNDS);
    mountPage();
    await flush();

    expect(host!.querySelectorAll(".ms-advanced")).toHaveLength(0);
    expect(host!.querySelectorAll(".ms-live").length).toBeGreaterThan(0);

    mockApi(TWO_LEG_STAGE, TWO_LEG_FINISHED, TWO_LEG_FINISHED_ROUNDS);
    mountPage();
    await flush();

    const advanced = [...host!.querySelectorAll(".ms-advanced")];
    expect(advanced).toHaveLength(1);
    expect(advanced[0].textContent).toBe("已晋级");
    expect(advanced[0].closest(".match-row")?.textContent).toContain("上海");
  });
});

describe("赛历 stream 标签", () => {
  it("qualifier 显示「资格赛」，窗口轮次文案不回落原始 stream", () => {
    expect(STREAM_LABEL.qualifier).toBe("资格赛");
    expect(
      roundDisplayOf({
        competition: "top",
        stream: "qualifier",
        round: 2,
        leg: null,
        displayRound: undefined,
      }).round,
    ).toBe("资格赛第 2 轮");
    expect(
      roundDisplayOf({
        competition: "top",
        stream: "qualifier",
        round: 2,
        leg: null,
        displayRound: 2,
      }).round,
    ).toBe("资格赛第 2 轮");
  });
});
