// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";

type TestUser = {
  id: number;
  name: string;
  role: string;
  teamId: number | null;
  locked: boolean;
  mustChangePassword: boolean;
};

const { authUser, apiMock } = vi.hoisted(() => ({
  authUser: { current: null as TestUser | null },
  apiMock: vi.fn(),
}));

vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return {
    ...actual,
    AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useAuth: () => ({
      user: authUser.current,
      loading: false,
      authMode: "shared",
      authHome: null,
      refresh: async () => {},
      applyUser: () => {},
      logout: async () => {},
    }),
  };
});

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  authUser.current = null;
  apiMock.mockReset();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  authUser.current = null;
  apiMock.mockReset();
});

function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

/** 等懒加载路由解析并渲染出 main#main-content；predicate 可进一步等目标分支内容出现。 */
async function waitForMain(predicate: (main: Element) => boolean = () => true): Promise<Element> {
  const deadline = Date.now() + 2000;
  let found: Element | null = null;
  // 懒加载路由的 import() 与页内 effect 需要跨多个 act 循环才会提交；同一次 act 里等会一直停在 fallback。
  while (Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const main = host?.querySelector("main#main-content") ?? null;
    if (main && predicate(main)) {
      found = main;
      break;
    }
  }
  if (!found) throw new Error("main#main-content 尚未渲染到预期分支");
  return found;
}

describe("404 与跳转主内容", () => {
  it("未知路径渲染 404 页、设置标题并带 skip link", () => {
    mount(
      <MemoryRouter initialEntries={["/no-such-page-xyz"]}>
        <App />
      </MemoryRouter>,
    );
    expect(host!.querySelector("h1")?.textContent).toBe("页面不存在");
    expect(host!.querySelector("main a")?.textContent).toContain("回到首页");
    expect(host!.querySelector("main a")?.getAttribute("href")).toBe("/");
    expect(document.title).toBe("页面不存在 · WHL 赛事系统");
    const skip = host!.querySelector("a.skip-link");
    expect(skip?.getAttribute("href")).toBe("#main-content");
    const main = host!.querySelector("main");
    expect(main?.id).toBe("main-content");
    expect(main?.getAttribute("tabindex")).toBe("-1");
  });

  it("无顶栏的 bare 路由不渲染 skip link", () => {
    mount(
      <MemoryRouter initialEntries={["/login"]}>
        <App />
      </MemoryRouter>,
    );
    expect(host!.querySelector("a.skip-link")).toBeNull();
  });
});

const ADMIN: TestUser = {
  id: 2,
  name: "管理员",
  role: "admin",
  teamId: null,
  locked: false,
  mustChangePassword: false,
};

const tournamentDetail = {
  tournament: {
    id: 1,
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

const emptyOverview = {
  season: { id: 1, name: "S9", weeks: 31 },
  counts: { segments: 0, matches: 0, scheduled: 0, unscheduled: 0, unmatched: 0, unplayable: 0 },
  segments: [],
  placements: [],
  unmatchedMatchIds: [],
  savedSegmentIds: [],
  violations: [],
  revisions: [],
  rules: [],
};

function expectMainLandmark(main: Element, className: string) {
  expect(main.tagName).toBe("MAIN");
  expect(main.id).toBe("main-content");
  expect(main.getAttribute("tabindex")).toBe("-1");
  expect(main.className).toBe(className);
  expect(host!.querySelectorAll("main")).toHaveLength(1);
  expect(host!.querySelector("a.skip-link")?.getAttribute("href")).toBe("#main-content");
}

describe("A8 管理端路由主内容地标", () => {
  it("/admin/t/:id 加载分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation(() => new Promise(() => {}));
    mount(
      <MemoryRouter initialEntries={["/admin/t/1"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("加载中") ?? false);
    expectMainLandmark(main, "container");
    expect(main.textContent).toContain("加载中…");
  });

  it("/admin/t/:id 赛事不存在分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation(() => Promise.reject(new Error("不存在")));
    mount(
      <MemoryRouter initialEntries={["/admin/t/1"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("赛事不存在") ?? false);
    expectMainLandmark(main, "container");
    expect(main.querySelector('[role="alert"]')?.textContent).toBe("赛事不存在。");
    expect(main.querySelector('a[href="/admin"]')?.textContent).toBe("返回赛事列表");
  });

  it("/admin/t/:id 正常分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/admin/tournaments/1") return tournamentDetail;
      if (path === "/api/admin/tournaments/1/standings-health") return { healthy: true };
      if (path === "/api/admin/teams") return { teams: [] };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mount(
      <MemoryRouter initialEntries={["/admin/t/1"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("测试杯") ?? false);
    expectMainLandmark(main, "container");
    expect(main.querySelector("h2")?.textContent).toContain("测试杯");
  });

  it("/admin/seasons/:id/schedule 加载分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation((path: string) => {
      if (path === "/api/admin/seasons") return Promise.resolve({ seasons: [] });
      if (path === "/api/admin/seasons/1/schedule") return new Promise(() => {});
      return Promise.reject(new Error(`意外的 api 调用：${path}`));
    });
    mount(
      <MemoryRouter initialEntries={["/admin/seasons/1/schedule"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("正在加载赛季排期") ?? false);
    expectMainLandmark(main, "sp-page");
  });

  it("/admin/seasons/:id/schedule 加载失败分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/admin/seasons") return { seasons: [] };
      if (path === "/api/admin/seasons/1/schedule") throw new Error("网络异常");
      throw new Error(`意外的 api 调用：${path}`);
    });
    mount(
      <MemoryRouter initialEntries={["/admin/seasons/1/schedule"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("赛季总览加载失败") ?? false);
    expectMainLandmark(main, "sp-page");
    expect(main.textContent).toContain("网络异常");
  });

  it("/admin/seasons/:id/schedule 正常分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/admin/seasons") return { seasons: [] };
      if (path === "/api/admin/seasons/1/schedule") return emptyOverview;
      throw new Error(`意外的 api 调用：${path}`);
    });
    mount(
      <MemoryRouter initialEntries={["/admin/seasons/1/schedule"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("本赛季还没有轮次安排") ?? false);
    expectMainLandmark(main, "sp-page");
    expect(main.querySelector("h1")?.textContent).toBe("赛季排期");
  });

  it("/admin/seasons 入口加载失败分支渲染 main#main-content", async () => {
    authUser.current = ADMIN;
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/admin/seasons/current") throw new Error("赛季列表加载失败");
      throw new Error(`意外的 api 调用：${path}`);
    });
    mount(
      <MemoryRouter initialEntries={["/admin/seasons"]}>
        <App />
      </MemoryRouter>,
    );
    const main = await waitForMain((m) => m.textContent?.includes("读取当前赛季失败") ?? false);
    expectMainLandmark(main, "container");
    expect(main.textContent).toContain("赛季列表加载失败");
  });
});
