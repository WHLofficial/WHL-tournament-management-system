// @vitest-environment jsdom
// 管理赛事页 tab 与 URL 同步：
//   1) 打开 /admin/t/7 时默认 tab=entries 也补进 URL；
//   2) ?tab=settings 直接落在设置面板，search 不被改写；
//   3) ?tab=kickoff&segment=&tname= 深链保留三参数，不把 tab 改回 entries；
//   4) 从 kickoff 深链点「设置」：tab=settings，segment/tname 一并清掉；
//   5) 点 tab 走 push —— 后退回到上一个 tab（replace 会让后退成为空操作）；
//   6) 只有 ?segment= 没有 tab：强制落 kickoff，补齐 tab 且保留 segment/tname；
//   7) ?segment= 落在别的 tab：就地纠正为 kickoff，保留 segment/tname；
//   8) 其余合法 tab 深链直接落地，search 原样不动；
//   9) 默认补齐不清掉无关参数（?foo=1）。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的 react-dom/client + act 手搓根节点范式。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { TournamentManage } from "../src/pages/TournamentManage";
import type { TournamentDetailDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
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
      <button id="to-segment-deeplink" onClick={() => navigate("/admin/t/7?segment=8&tname=X")}>
        段深链
      </button>
    </>
  );
}

function searchText(): string {
  return host!.querySelector("[data-search]")?.getAttribute("data-search") ?? "";
}

function activeTabText(): string {
  return host!.querySelector(".tab-active")?.textContent?.trim() ?? "";
}

afterEach(() => {
  unmountCurrent();
  apiMock.mockReset();
});

const detail: TournamentDetailDTO = {
  tournament: {
    id: 7,
    name: "测试杯",
    description: null,
    format: "round_robin",
    status: "registering",
    createdAt: "2026-10-01T00:00:00.000Z",
    entryCount: 0,
    coverUrl: null,
  },
  stages: [],
  groups: [],
  entries: [],
};

function mockApi() {
  apiMock.mockImplementation(async (path: string) => {
    if (path === "/api/admin/tournaments/7") return detail;
    if (path === "/api/admin/tournaments/7/standings-health") return { healthy: true };
    // 报名 tab 会拉球队库补下拉；空列表即可
    if (path === "/api/admin/teams") return { teams: [] };
    // 设置 tab 的停赛卡：给一份完整配置，免得只渲染加载失败提示
    if (path === "/api/admin/tournaments/7/suspensions")
      return {
        config: { redBan: 2, red2yBan: 1, yellowThreshold: 3, yellowResetAt: null },
        players: [],
      };
    // kickoff 深链会拉窗口清单；空清单只触发「段已不存在」提示，不影响 tab/URL
    if (path === "/api/admin/tournaments/7/windows") return { windows: [] };
    // 编排 / 比赛 tab 都先拉赛程清单；空清单渲染空态
    if (path === "/api/admin/tournaments/7/matches") return { matches: [] };
    // 比赛 tab 进页会恢复结算横幅并拉参赛队名单
    if (path === "/api/admin/tournaments/7/finish-jobs") return { jobs: [] };
    if (path === "/api/admin/tournaments/7/team-players") return { playersByTeam: {} };
    // 积分榜 tab：空榜渲染「还没有积分榜」
    if (path === "/api/admin/tournaments/7/standings")
      return { standings: [], rankZones: null, tiebreakers: [] };
    // 榜单 tab：八个榜单都空
    if (path === "/api/admin/tournaments/7/toplists")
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
    if (path === "/api/admin/tournaments/7/injuries") return { groups: [] };
    // 数据 tab：progress.total=0 走「还没有排比赛」空态
    if (path === "/api/admin/tournaments/7/stats")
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
    return {};
  });
}

function mountPage(initialPath = "/admin/t/7") {
  mount(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route
          path="/admin/t/:id"
          element={
            <>
              <TournamentManage />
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

async function clickToSegmentDeepLink() {
  const btn = host!.querySelector<HTMLButtonElement>("#to-segment-deeplink");
  expect(btn).toBeTruthy();
  await act(async () => {
    btn!.click();
  });
  await flush();
  await flush();
}

describe("管理赛事页 tab 与 URL 同步", () => {
  it("打开 /admin/t/7 时把默认 tab=entries 补进 URL", async () => {
    mockApi();
    mountPage();
    await flush();
    expect(activeTabText()).toBe("报名 (0)");
    expect(searchText()).toBe("?tab=entries");
  });

  it("带 ?tab=settings 打开直接落在设置面板，search 保持不变", async () => {
    mockApi();
    mountPage("/admin/t/7?tab=settings");
    await flush();
    expect(activeTabText()).toBe("设置");
    expect(host!.textContent).toContain("基本信息");
    expect(searchText()).toBe("?tab=settings");
  });

  it("?tab=kickoff&segment=8&tname=X 深链保留三参数，不把 tab 改成 entries", async () => {
    mockApi();
    mountPage("/admin/t/7?tab=kickoff&segment=8&tname=X");
    await flush();
    await flush();
    expect(activeTabText()).toBe("排期");
    const sp = new URLSearchParams(searchText());
    expect(sp.get("tab")).toBe("kickoff");
    expect(sp.get("segment")).toBe("8");
    expect(sp.get("tname")).toBe("X");
  });

  it("从 kickoff 深链点「设置」：写 tab=settings 并清掉 segment/tname", async () => {
    mockApi();
    mountPage("/admin/t/7?tab=kickoff&segment=8&tname=X");
    await flush();
    await flush();
    await clickTab("设置");
    const sp = new URLSearchParams(searchText());
    expect(sp.get("tab")).toBe("settings");
    expect(sp.has("segment")).toBe(false);
    expect(sp.has("tname")).toBe(false);
    expect(host!.textContent).toContain("基本信息");
  });

  it("点 tab 走 push：后退可回到上一个 tab", async () => {
    mockApi();
    mountPage();
    await flush();
    // 默认补齐走 replace，历史里只有 /admin/t/7?tab=entries 这一条
    expect(searchText()).toBe("?tab=entries");
    await clickTab("设置");
    expect(searchText()).toBe("?tab=settings");
    await goBack();
    // 点击若用 replace，后退是空操作：仍停在设置，两条断言都会挂
    expect(activeTabText()).toBe("报名 (0)");
    expect(searchText()).toBe("?tab=entries");
  });

  // segment 只属于 kickoff：分享链接可能只带 segment 不带 tab（或带着旧 tab），
  // 都必须强制落 kickoff，同时保留 segment/tname 供 KickoffTab 重建 drill。
  it("只有 ?segment= 没有 tab：强制 kickoff，补齐的 tab 与 segment/tname 并存", async () => {
    mockApi();
    mountPage("/admin/t/7?segment=8&tname=X");
    await flush();
    await flush();
    expect(activeTabText()).toBe("排期");
    expect(searchText()).toBe("?segment=8&tname=X&tab=kickoff");
  });

  // 页内跳深链（detail 已就绪）才能区分「fallback 直接是 kickoff」和「先落 entries 再纠正」：
  // 后者会让报名 tab 先挂载一次并拉球队库，哪怕随后被纠正回 kickoff。
  it("页内跳到 ?segment= 深链：初值即 kickoff，不先挂载报名 tab", async () => {
    mockApi();
    mountPage("/admin/t/7?tab=settings");
    await flush();
    expect(activeTabText()).toBe("设置");
    await clickToSegmentDeepLink();
    expect(activeTabText()).toBe("排期");
    expect(searchText()).toBe("?segment=8&tname=X&tab=kickoff");
    expect(apiMock.mock.calls.map((call) => call[0])).not.toContain("/api/admin/teams");
  });

  it("?segment= 落在非 kickoff tab：就地纠正为 kickoff，不动 segment/tname", async () => {
    mockApi();
    mountPage("/admin/t/7?tab=settings&segment=8&tname=X");
    await flush();
    await flush();
    expect(activeTabText()).toBe("排期");
    expect(searchText()).toBe("?tab=kickoff&segment=8&tname=X");
    expect(host!.textContent).not.toContain("基本信息");
  });

  // 其余合法 tab 深链都要直接落地且不被 hook 改写，避免 TAB_KEYS 缩水后静默回退 entries。
  it.each([
    ["schedule", "编排"],
    ["matches", "比赛"],
    ["standings", "积分榜"],
    ["toplists", "榜单"],
    ["stats", "数据"],
  ])("?tab=%s 深链直接落地，search 原样不动", async (key, label) => {
    mockApi();
    mountPage(`/admin/t/7?tab=${key}`);
    await flush();
    await flush();
    expect(activeTabText()).toBe(label);
    expect(searchText()).toBe(`?tab=${key}`);
  });

  it("默认补齐 tab=entries 时保留无关参数（?foo=1）", async () => {
    mockApi();
    mountPage("/admin/t/7?foo=1");
    await flush();
    expect(activeTabText()).toBe("报名 (0)");
    expect(searchText()).toBe("?foo=1&tab=entries");
  });
});
