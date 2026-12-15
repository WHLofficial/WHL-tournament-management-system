// @vitest-environment jsdom
// 公开单场页：次回合副注（首回合比分 / 实时总比分）与两回合取数（资格赛按树隔离）。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的 react-dom/client + act 范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import PublicMatchDetail, { tieLegsFor } from "../src/pages/PublicMatchDetail";
import type { MatchDTO, TeamLineupDTO } from "../shared/types";

const { apiMock, authMock } = vi.hoisted(() => ({ apiMock: vi.fn(), authMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});
// 赛前 tab 的默认值取决于本队是否已提交阵容：默认未登录（既有用例不受影响），用例内按需改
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

function activeTabText(): string {
  return host!.querySelector("button.pmt-tab[aria-selected='true']")?.textContent?.trim() ?? "";
}

async function clickTab(label: string) {
  const btn = [...host!.querySelectorAll("button.pmt-tab")].find(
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

function m(over: Partial<MatchDTO> = {}): MatchDTO {
  return {
    id: 2,
    stageId: 7,
    round: 2,
    slot: 3,
    treeNo: null,
    leg: 2,
    homeEntryId: null,
    awayEntryId: null,
    homeTeamName: "甲",
    awayTeamName: "乙",
    scoreHome: null,
    scoreAway: null,
    penHome: null,
    penAway: null,
    status: "pending",
    winnerEntryId: null,
    note: null,
    stageKind: "elim",
    events: [],
    ...over,
  };
}

async function renderAt(
  path: string,
  detail: MatchDTO,
  roundMatches: MatchDTO[],
  override?: (url: string) => unknown,
) {
  apiMock.mockImplementation((url: string) => {
    const custom = override?.(url);
    if (custom !== undefined) return Promise.resolve(custom);
    if (/\/matches\/\d+$/.test(url)) {
      return Promise.resolve({ match: detail, absences: { home: [], away: [] } });
    }
    if (url.includes("/matches?")) return Promise.resolve({ matches: roundMatches });
    if (url.includes("/lineup-stats")) return Promise.resolve({});
    if (url.includes("/lineup")) return Promise.resolve({ lineup: null });
    if (url.includes("/h2h")) return Promise.resolve({ home: null, away: null });
    return Promise.resolve({ tournament: { name: "杯", coverUrl: null } });
  });
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/t/:id/match/:mid"
            element={
              <>
                <PublicMatchDetail />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await flush();
  await flush();
}

afterEach(() => {
  unmountCurrent();
  apiMock.mockReset();
});

describe("PublicMatchDetail 次回合副注", () => {
  it("淘汰赛次回合未开赛显示首回合比分（次回合主队视角）", async () => {
    const leg1 = m({ id: 3, leg: 1, status: "finished", scoreHome: 2, scoreAway: 1 });
    const leg2 = m({ id: 2 });
    await renderAt("/t/1/match/2", leg2, [leg1, leg2]);
    expect(host?.textContent).toContain("首回合 1:2");
    expect(host?.querySelector(".mr-scorebox")?.textContent).not.toContain("首回合");
    expect(host?.querySelector(".md-tie-line")?.textContent).toContain("首回合 1:2");
  });

  it("次回合赛中显示实时总比分", async () => {
    const leg1 = m({ id: 3, leg: 1, status: "finished", scoreHome: 2, scoreAway: 1 });
    const leg2 = m({ id: 2, status: "live", scoreHome: 1, scoreAway: 1 });
    await renderAt("/t/1/match/2", leg2, [leg1, leg2]);
    expect(host?.textContent).toContain("总比分 2:3");
    expect(host?.textContent).not.toContain("首回合");
    expect(host?.querySelector(".mr-scorebox")?.textContent).not.toContain("总比分");
    expect(host?.querySelector(".md-tie-line")?.textContent).toContain("总比分 2:3");
  });

  it("首回合页不显示对阵另一回合的副注", async () => {
    const leg1 = m({ id: 3, leg: 1, status: "live", scoreHome: 1, scoreAway: 0 });
    const leg2 = m({ id: 2 });
    await renderAt("/t/1/match/3", leg1, [leg1, leg2]);
    expect(host?.textContent).not.toContain("首回合");
    expect(host?.textContent).not.toContain("总比分");
  });

  it("另一回合拉取失败时页面照常渲染", async () => {
    const leg2 = m({ id: 2 });
    apiMock.mockImplementation((url: string) => {
      if (/\/matches\/\d+$/.test(url)) {
        return Promise.resolve({ match: leg2, absences: { home: [], away: [] } });
      }
      if (url.includes("/matches?")) return Promise.reject(new Error("boom"));
      return Promise.resolve({ tournament: { name: "杯", coverUrl: null } });
    });
    unmountCurrent();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root!.render(
        <MemoryRouter initialEntries={["/t/1/match/2"]}>
          <Routes>
            <Route path="/t/:id/match/:mid" element={<PublicMatchDetail />} />
          </Routes>
        </MemoryRouter>,
      ),
    );
    await flush();
    await flush();
    expect(host?.textContent).toContain("甲");
    expect(host?.textContent).not.toContain("首回合");
  });
});

describe("PreMatchTabs tab 与 URL 同步", () => {
  const pm = (over: Partial<MatchDTO> = {}) =>
    m({ id: 2, homeEntryId: 1, awayEntryId: 2, leg: 2, ...over });
  const myLineup: TeamLineupDTO = {
    teamId: 101,
    teamName: "甲",
    form: "3142",
    submittedAt: "2026-10-01T00:00:00.000Z",
    submittedBy: "教练",
    viaProxy: false,
    starters: [],
    bench: [],
    assign: [],
  };
  const toplists = {
    scorers: [{ playerId: 1, playerName: "射手甲", teamName: "甲", count: 2 }],
    assists: [],
    cardsTeams: [],
    cardsPlayers: [],
  };

  it("带 ?tab=players 打开直接落在球员面板，search 保持不变", async () => {
    await renderAt("/t/1/match/2?tab=players", pm(), [], (url) =>
      url.includes("/toplists") ? toplists : undefined,
    );
    expect(activeTabText()).toBe("球员");
    expect(host?.textContent).toContain("头号射手");
    expect(searchText()).toBe("?tab=players");
  });

  it("无 tab 且无本队阵容时补齐 tab=h2h", async () => {
    await renderAt("/t/1/match/2", pm(), []);
    expect(activeTabText()).toBe("交锋");
    expect(searchText()).toBe("?tab=h2h");
  });

  it("无 tab 且本队已提交阵容：等阵容请求结束再补 tab=mine", async () => {
    authMock.mockReturnValue({
      ...ANON_AUTH,
      user: {
        id: 9,
        name: "教练",
        role: "coach",
        teamId: 101,
        locked: false,
        mustChangePassword: false,
      },
    });
    let resolveLineup: (value: unknown) => void = () => {};
    await renderAt("/t/1/match/2", pm(), [], (url) => {
      if (url === "/api/coach/matches/2/lineup") {
        return new Promise((r) => {
          resolveLineup = r;
        });
      }
      return undefined;
    });
    // 阵容请求还没回来：ready=false，不能提前把 fallback（此时还看不到 mine）写成 h2h
    expect(searchText()).toBe("");
    await act(async () => {
      resolveLineup({ lineup: myLineup });
    });
    await flush();
    await flush();
    expect(activeTabText()).toBe("已提交阵容");
    expect(searchText()).toBe("?tab=mine");
  });

  it("点击「阵容」把 tab=lineup 写进 URL", async () => {
    await renderAt("/t/1/match/2", pm(), []);
    expect(searchText()).toBe("?tab=h2h");
    await clickTab("阵容");
    expect(activeTabText()).toBe("阵容");
    expect(searchText()).toBe("?tab=lineup");
  });

  it("点 tab 走 push：默认补齐后点「阵容」再后退回到 tab=h2h", async () => {
    await renderAt("/t/1/match/2", pm(), []);
    // 默认补齐走 replace，历史里只有 /t/1/match/2?tab=h2h 这一条
    expect(searchText()).toBe("?tab=h2h");
    await clickTab("阵容");
    expect(searchText()).toBe("?tab=lineup");
    await goBack();
    // 点击若用 replace，后退是空操作：仍停在阵容，两条断言都会挂
    expect(activeTabText()).toBe("交锋");
    expect(searchText()).toBe("?tab=h2h");
  });
});

describe("tieLegsFor", () => {
  it("只取本树同 slot 两回合并按 leg 升序", () => {
    const leg1 = m({ id: 3, leg: 1 });
    const leg2 = m({ id: 2 });
    const otherTree = m({ id: 9, treeNo: 2, leg: 1 });
    const otherSlot = m({ id: 8, slot: 4, leg: 1 });
    expect(tieLegsFor(leg2, [otherTree, leg2, leg1, otherSlot]).map((x) => x.id)).toEqual([3, 2]);
  });

  it("非两回合行返回空", () => {
    expect(tieLegsFor(m({ leg: null }), [m({ leg: 1 }), m({ leg: null })])).toEqual([]);
  });
});
