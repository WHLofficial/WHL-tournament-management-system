// @vitest-environment jsdom
// 窄屏导航并入右上角 ≡：只保留一个菜单按钮，导航项排在其上方，
// 桌面端仍保持平铺导航，`.user-menu-nav` 由 CSS 断点隐藏。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { TopBar } from "../src/components/TopBar";

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return { ...actual, useAuth: () => authMock() };
});

function authState(over: Record<string, unknown> = {}) {
  return {
    user: null,
    loading: false,
    authMode: "shared",
    authHome: null,
    refresh: async () => {},
    applyUser: () => {},
    logout: vi.fn(async () => {}),
    ...over,
  };
}

const SUPER = { id: 7, name: "超管", role: "superadmin", teamId: null, locked: false, mustChangePassword: false };
const ADMIN = { id: 9, name: "测试号", role: "admin", teamId: null, locked: false, mustChangePassword: false };
const USER = { id: 8, name: "测试号", role: "user", teamId: 3, locked: false, mustChangePassword: false };
const FORCED = { ...SUPER, mustChangePassword: true };

beforeEach(() => {
  localStorage.clear();
  authMock.mockReturnValue(authState());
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

afterEach(() => {
  unmountCurrent();
  authMock.mockReset();
});

function mountTopBar(initial = "/") {
  mount(
    <MemoryRouter initialEntries={[initial]}>
      <TopBar />
    </MemoryRouter>,
  );
}

function menuBtn(): HTMLButtonElement {
  return host!.querySelector("button.user-menu-btn") as HTMLButtonElement;
}
function menuPanel(): HTMLElement | null {
  return host!.querySelector(".user-menu");
}
function openMenu() {
  act(() => {
    menuBtn().click();
  });
}
function navLabels(): string[] {
  return [...host!.querySelectorAll(".user-menu-nav a")].map((a) => a.textContent ?? "");
}

describe("顶栏单一 ≡ 菜单（窄屏导航并入用户菜单）", () => {
  it("只渲染一个 ≡；旧的 nav-toggle / nav-panel 不存在", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    expect(host!.querySelector("button.user-menu-btn")).toBeTruthy();
    expect(menuBtn().getAttribute("aria-controls")).toBe("user-menu-panel");
    expect(menuBtn().getAttribute("aria-haspopup")).toBeNull();
    expect(host!.querySelector("button.nav-toggle-btn")).toBeNull();
    expect(host!.querySelector(".nav-toggle-wrap")).toBeNull();
    expect(host!.querySelector(".nav-panel")).toBeNull();
    // 页面上只有一个三条线图标，不再出现两个 ≡
    expect(host!.querySelectorAll('path[d="M4 7h16M4 12h16M4 17h16"]')).toHaveLength(1);
  });

  it("superadmin 菜单：导航项在上、时区在下；当前页高亮；点导航项收起", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar("/tactics");
    openMenu();
    expect(menuPanel()?.id).toBe("user-menu-panel");
    expect(menuPanel()?.getAttribute("role")).toBeNull();
    expect(host!.querySelector('[role="menu"], [role="menuitem"], [role="menuitemradio"], [aria-checked]')).toBeNull();
    expect(navLabels()).toEqual([
      "战术板",
      "我的球队",
      "赛事管理",
      "赛季排期",
      "球队库",
      "伤停管理",
      "注册码",
      "账号管理",
      "审计日志",
    ]);
    expect(host!.querySelector(".user-menu-nav a.on")?.textContent).toBe("战术板");
    expect(host!.querySelector(".user-menu-head")?.textContent).toBe("显示时区：北京时间");

    const first = host!.querySelector('.user-menu-nav a[href="/tactics"]') as HTMLAnchorElement;
    act(() => {
      first.click();
    });
    expect(menuPanel()).toBeNull();
    expect(menuBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("admin / 普通用户 / 匿名 / 强制改密 的导航项都来自同一份 shownNav", () => {
    const cases: [Record<string, unknown>, string[]][] = [
      [{ user: ADMIN }, ["战术板", "我的球队", "赛事管理", "赛季排期", "球队库", "伤停管理", "注册码"]],
      [{ user: USER }, ["战术板", "我的球队"]],
      [{}, ["战术板"]],
      [{ user: FORCED }, []],
    ];
    for (const [over, expected] of cases) {
      unmountCurrent();
      authMock.mockReturnValue(authState(over));
      mountTopBar();
      openMenu();
      expect(navLabels()).toEqual(expected);
    }
  });

  it("桌面平铺导航仍在；菜单导航不替代它，也不影响时区/登出", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    const flat = [...host!.querySelectorAll(".nav-links a")].map((a) => a.textContent);
    expect(flat).toEqual(["战术板", "我的球队", "赛事管理", "赛季排期", "球队库", "伤停管理"]);
    openMenu();
    expect(host!.querySelectorAll(".user-menu button[aria-pressed]")).toHaveLength(3);
    expect(host!.querySelectorAll('.user-menu [role="group"] button')).toHaveLength(3);
    expect(host!.querySelector('.user-menu [role="group"]')?.getAttribute("aria-labelledby")).toBe("user-menu-tz-label");
    expect(host!.querySelector(".user-menu-nav")).toBeTruthy();
    expect(host!.querySelector('.user-menu [role="menuitemradio"], .user-menu [aria-checked]')).toBeNull();
  });

  it("superadmin 账号与审计展开面板：aria-controls/id、无 menu 角色、Esc 关闭归还焦点、点外部关闭", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    const accountBtn = host!.querySelector("button.nav-menu-btn") as HTMLButtonElement;
    expect(accountBtn).toBeTruthy();
    expect(accountBtn.getAttribute("aria-expanded")).toBe("false");
    expect(accountBtn.getAttribute("aria-controls")).toBe("nav-account-menu");
    expect(accountBtn.getAttribute("aria-haspopup")).toBeNull();

    act(() => {
      accountBtn.click();
    });
    expect(accountBtn.getAttribute("aria-expanded")).toBe("true");
    const panel = host!.querySelector("#nav-account-menu") as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.getAttribute("role")).toBeNull();
    expect(panel.querySelector('[role="menu"], [role="menuitem"], [role="menuitemradio"]')).toBeNull();
    expect([...panel.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "注册码",
      "账号管理",
      "审计日志",
    ]);

    // 焦点在面板内时 Esc：关闭并归还触发按钮
    const link = panel.querySelector("a") as HTMLAnchorElement;
    link.focus();
    expect(document.activeElement).toBe(link);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(host!.querySelector("#nav-account-menu")).toBeNull();
    expect(accountBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(accountBtn);

    // 点外部关闭且不抢焦点
    act(() => {
      accountBtn.click();
    });
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    act(() => {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(host!.querySelector("#nav-account-menu")).toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("CSS：.user-menu-nav 默认隐藏，三档媒体块各自显示；旧折叠导航样式已移除", () => {
    const css = readStyles();
    expect(ruleBodies(css, ".user-menu-nav")[0]).toContain("display: none");
    for (const [query, tier] of [
      ["(max-width: 900px)", "nav-compact"],
      ["(max-width: 1100px)", "nav-mid"],
      ["(max-width: 1253px)", "nav-wide"],
    ] as const) {
      expect(ruleBodies(mediaBody(css, query), `.topbar.${tier} .user-menu-nav`)[0]).toContain("display: flex");
      expect(ruleBodies(mediaBody(css, query), `.topbar.${tier} .nav-links`)[0]).toContain("display: none");
    }
    expect(css).not.toContain(".nav-toggle-wrap");
    expect(css).not.toContain(".nav-toggle-btn");
    expect(css).not.toContain(".nav-panel");
    expect(ruleBodies(css, ".user-menu-nav a")[0]).toContain("min-height: 44px");
    expect(ruleBodies(css, ".nav-links")[0]).toContain("display: flex");
  });

  it("档位类仍按身份挂：superadmin nav-wide、admin nav-mid、普通用户 nav-compact；匿名/强制改密不挂档位", () => {
    const cases: [Record<string, unknown>, string | null][] = [
      [{ user: SUPER }, "nav-wide"],
      [{ user: ADMIN }, "nav-mid"],
      [{ user: USER }, "nav-compact"],
      [{}, null],
      [{ user: FORCED }, null],
    ];
    for (const [over, tier] of cases) {
      unmountCurrent();
      authMock.mockReturnValue(authState(over));
      mountTopBar();
      const header = host!.querySelector("header.topbar")!;
      for (const t of ["nav-wide", "nav-mid", "nav-compact"]) {
        expect(header.classList.contains(t), `${JSON.stringify(over)} 不应挂 ${t}`).toBe(t === tier);
      }
    }
  });
});

function readStyles(): string {
  return readFileSync("src/styles.css", "utf8");
}

/** 行首选择器对应的全部规则块正文 */
function ruleBodies(css: string, selector: string): string[] {
  const out: string[] = [];
  const needle = `${selector} {`;
  for (let i = css.indexOf(needle); i !== -1; i = css.indexOf(needle, i + needle.length)) {
    if (css.slice(css.lastIndexOf("\n", i) + 1, i).trim() !== "") continue;
    out.push(css.slice(i + needle.length, css.indexOf("}", i)));
  }
  return out;
}

function braceBody(css: string, openIdx: number): string {
  let depth = 0;
  for (let i = openIdx; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(openIdx + 1, i);
  }
  throw new Error(`css 位置 ${openIdx} 起的块未闭合`);
}

function mediaBody(css: string, query: string): string {
  const head = css.indexOf(`@media ${query} {`);
  expect(head, `锚点缺失：@media ${query}`).toBeGreaterThan(0);
  return braceBody(css, css.indexOf("{", head));
}

describe("顶栏当前页 aria-current", () => {
  it("平铺导航当前页链接带 aria-current=page", () => {
    authMock.mockReturnValue(authState({ user: ADMIN }));
    mountTopBar("/admin/teams");
    expect(
      host!.querySelector('.nav-links a[href="/admin/teams"]')?.getAttribute("aria-current"),
    ).toBe("page");
    expect(
      host!.querySelector('.nav-links a[href="/admin"]')?.getAttribute("aria-current"),
    ).toBeNull();
  });

  it("≡ 菜单里的当前项也带 aria-current=page", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar("/tactics");
    openMenu();
    expect(
      host!.querySelector('.user-menu-nav a[href="/tactics"]')?.getAttribute("aria-current"),
    ).toBe("page");
  });
});
