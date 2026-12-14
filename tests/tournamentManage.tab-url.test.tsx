// @vitest-environment jsdom
// 管理赛事页 tab 与 URL 同步：
//   1) 打开 /admin/t/7 时默认 tab=entries 也补进 URL；
//   2) ?tab=settings 直接落在设置面板，search 不被改写；
//   3) ?tab=kickoff&segment=&tname= 深链保留三参数，不把 tab 改回 entries；
//   4) 从 kickoff 深链点「设置」：tab=settings，segment/tname 一并清掉；
//   5) 点 tab 走 push —— 后退回到上一个 tab（replace 会让后退成为空操作）。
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
});
