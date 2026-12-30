// @vitest-environment jsdom
// 顶栏右上角 ≡ 菜单：平铺的「显示时区三档」与「登出」收进同一展开面板（对照 club v6.41.0
// TC-MENU-01…06 骨架，按本仓形态调整）。仓库未装 @testing-library，
// 沿用 tests/public.schedule.ui.test.tsx 的 createRoot + act 手搓范式。
// M8/M9：普通展开面板（无 menu 角色）、时区 aria-pressed 按钮组、登出确认 live region 播报。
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

const ME = { id: 7, name: "测试号", role: "admin", teamId: null, locked: false, mustChangePassword: false };
const SUPER = { id: 7, name: "超管", role: "superadmin", teamId: null, locked: false, mustChangePassword: false };

beforeEach(() => {
  // 时区偏好落在 localStorage（键 whl.tz），用例间必须清干净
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

function mountTopBar() {
  mount(
    <MemoryRouter initialEntries={["/"]}>
      <TopBar />
    </MemoryRouter>,
  );
}

function menuBtn(): HTMLButtonElement {
  return host!.querySelector("button.user-menu-btn") as HTMLButtonElement;
}
function openMenu() {
  act(() => {
    menuBtn().click();
  });
}
function popup(): HTMLElement | null {
  return host!.querySelector(".user-menu");
}
function tzItems(): HTMLButtonElement[] {
  return [...host!.querySelectorAll('.user-menu [role="group"] button')] as HTMLButtonElement[];
}
function logoutItem(): HTMLButtonElement | null {
  return host!.querySelector(".user-menu .menu-logout");
}
function statusRegion(): HTMLElement {
  return host!.querySelector('[role="status"]') as HTMLElement;
}

describe("顶栏 ≡ 菜单（时区 + 登出收纳，M8/M9 展开面板）", () => {
  it("未登录也渲染 ≡ 按钮，弹层是普通展开面板、只有时区组与标题、无登出项", () => {
    mountTopBar();
    const btn = menuBtn();
    expect(btn).toBeTruthy();
    expect(btn.getAttribute("aria-label")).toBe("菜单");
    expect(btn.getAttribute("aria-controls")).toBe("user-menu-panel");
    expect(btn.getAttribute("aria-haspopup")).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    openMenu();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    const pop = popup();
    expect(pop).toBeTruthy();
    expect(pop!.id).toBe("user-menu-panel");
    expect(pop!.getAttribute("role")).toBeNull();
    expect(pop!.getAttribute("aria-label")).toBeNull();
    expect(pop!.querySelector('[role="none"], [role="presentation"], [role="menu"], [role="menuitem"], [role="menuitemradio"]')).toBeNull();

    const group = pop!.querySelector('[role="group"]') as HTMLElement;
    expect(group).toBeTruthy();
    expect(group.getAttribute("aria-labelledby")).toBe("user-menu-tz-label");
    expect(group.querySelector("#user-menu-tz-label")?.textContent).toBe("显示时区：北京时间");
    expect(tzItems().map((b) => b.textContent)).toEqual(["✓ 北京时间", "UTC", "跟随浏览器"]);
    expect(tzItems().map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
    expect(tzItems()[0].querySelector('[aria-hidden="true"]')?.textContent).toBe("✓ ");
    expect(tzItems()[1].querySelector('[aria-hidden="true"]')).toBeNull();
    // 全 DOM 无 menu / menuitemradio / aria-checked 残留
    expect(host!.querySelector('[role="menu"], [role="menuitem"], [role="menuitemradio"], [aria-checked]')).toBeNull();
    // 未登录没有登出项，也没有分隔线；常驻状态节点为空
    expect(logoutItem()).toBeNull();
    expect(host!.querySelector(".user-menu-sep")).toBeNull();
    expect(statusRegion().textContent).toBe("");
  });

  it("已登录（oidc）：登出在菜单内且两段式——第一击进入确认态并播报，第二击才 logout", () => {
    const logout = vi.fn(async () => {});
    authMock.mockReturnValue(authState({ user: ME, authMode: "oidc", authHome: "https://auth.example", logout }));
    mountTopBar();

    openMenu();
    const item = logoutItem();
    expect(item?.textContent).toBe("登出");
    expect(item?.getAttribute("role")).toBeNull();
    // 弹层里不应再有旧平铺的 btn-danger 登出按钮
    expect(host!.querySelector(".userbox button")).toBeNull();

    act(() => {
      item!.click();
    });
    expect(item!.textContent).toBe("再点一次确认退出");
    expect(item!.className).toContain("confirming");
    expect(statusRegion().textContent).toBe("再点一次确认退出，5 秒内自动取消");
    expect(logout).not.toHaveBeenCalled();

    act(() => {
      item!.click();
    });
    expect(logout).toHaveBeenCalledTimes(1);
    // 二击后菜单收起，不留停在匿名态；一击后（确认文案可见时）必须保持展开
    expect(host!.querySelector(".user-menu")).toBeNull();
    expect(statusRegion().textContent).toBe("");
  });

  it("已登录（shared）：登出同样收在菜单内", () => {
    authMock.mockReturnValue(authState({ user: ME, authMode: "shared" }));
    mountTopBar();
    openMenu();
    expect(logoutItem()?.textContent).toBe("登出");
    expect(logoutItem()?.getAttribute("role")).toBeNull();
    expect(host!.querySelector(".user-menu-sep")).toBeTruthy();
  });

  it("loading 中间态：≡ 仍在但用户区不渲染，菜单内只有时区三档", () => {
    authMock.mockReturnValue(authState({ loading: true }));
    mountTopBar();
    expect(menuBtn()).toBeTruthy();
    expect(host!.querySelector(".userbox")).toBeNull();
    openMenu();
    expect(tzItems()).toHaveLength(3);
    expect(logoutItem()).toBeNull();
  });

  it("点 UTC 档：写 whl.tz 偏好、派发 whl:tz-change、弹层收起、aria-pressed 与按钮 title 跟着变", () => {
    const events: string[] = [];
    const onTz = () => events.push("tz-change");
    window.addEventListener("whl:tz-change", onTz);
    try {
      mountTopBar();
      expect(menuBtn().title).toBe("菜单（显示时区：北京时间）");

      openMenu();
      expect(tzItems().map((b) => b.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
      act(() => {
        tzItems()[1].click();
      });
      expect(localStorage.getItem("whl.tz")).toBe("utc");
      expect(events).toEqual(["tz-change"]);
      // 选完即收，按钮 title 反映新档
      expect(popup()).toBeNull();
      expect(menuBtn().getAttribute("aria-expanded")).toBe("false");
      expect(menuBtn().title).toBe("菜单（显示时区：UTC）");

      openMenu();
      expect(tzItems().map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
      expect(tzItems().map((b) => b.textContent)).toEqual(["北京时间", "✓ UTC", "跟随浏览器"]);
      expect(tzItems()[1].querySelector('[aria-hidden="true"]')?.textContent).toBe("✓ ");
    } finally {
      window.removeEventListener("whl:tz-change", onTz);
    }
  });

  it("Esc 关闭并把焦点还给触发按钮；点外部关闭不抢焦点；点菜单内部不关", () => {
    mountTopBar();
    const btn = menuBtn();

    openMenu();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    tzItems()[0].focus();
    expect(document.activeElement).toBe(tzItems()[0]);
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(popup()).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(btn);

    openMenu();
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);
    act(() => {
      outside.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(popup()).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(outside);
    outside.remove();

    openMenu();
    act(() => {
      menuBtn().dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(popup()).toBeTruthy();
    // 再点触发按钮收起（普通 disclosure 切换）
    act(() => {
      menuBtn().click();
    });
    expect(popup()).toBeNull();
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("登出进入确认态后 5 秒不点自动还原回「登出」，live region 播报超时且菜单保持展开", () => {
    vi.useFakeTimers();
    try {
      const state = authState({ user: ME });
      authMock.mockReturnValue(state);
      mountTopBar();
      openMenu();
      const item = logoutItem()!;
      act(() => {
        item.click();
      });
      expect(item.textContent).toBe("再点一次确认退出");
      expect(statusRegion().textContent).toBe("再点一次确认退出，5 秒内自动取消");

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(logoutItem()?.textContent).toBe("登出");
      expect(statusRegion().textContent).toBe("退出确认已超时，已取消");
      // 菜单仍展开，超时播报不能被关闭态 effect 立刻清掉
      expect(popup()).toBeTruthy();
      expect(state.logout).not.toHaveBeenCalled();

      // 还原后再点两下仍能走完两段式
      act(() => {
        logoutItem()!.click();
      });
      expect(logoutItem()?.textContent).toBe("再点一次确认退出");
      expect(statusRegion().textContent).toBe("再点一次确认退出，5 秒内自动取消");
      act(() => {
        logoutItem()!.click();
      });
      expect(state.logout).toHaveBeenCalledTimes(1);
      expect(statusRegion().textContent).toBe("");
      expect(popup()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("确认态下关闭菜单会重置确认与 timer：重新打开显示「登出」，不残留播报", () => {
    vi.useFakeTimers();
    try {
      const state = authState({ user: ME });
      authMock.mockReturnValue(state);
      mountTopBar();
      openMenu();
      act(() => {
        logoutItem()!.click();
      });
      expect(logoutItem()?.textContent).toBe("再点一次确认退出");
      expect(statusRegion().textContent).toBe("再点一次确认退出，5 秒内自动取消");

      // Esc 关闭：复位 + 清 timer + 清播报（不播报取消）
      act(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      });
      expect(popup()).toBeNull();
      expect(statusRegion().textContent).toBe("");
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(statusRegion().textContent).toBe("");
      expect(state.logout).not.toHaveBeenCalled();

      openMenu();
      expect(logoutItem()?.textContent).toBe("登出");
      expect(logoutItem()?.className).not.toContain("confirming");

      // 点外部关闭同理，不保留确认态
      act(() => {
        logoutItem()!.click();
      });
      expect(logoutItem()?.textContent).toBe("再点一次确认退出");
      act(() => {
        document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      });
      expect(popup()).toBeNull();
      expect(statusRegion().textContent).toBe("");
      openMenu();
      expect(logoutItem()?.textContent).toBe("登出");
    } finally {
      vi.useRealTimers();
    }
  });

  it("面板内 Tab 顺序：导航链接 → 时区组三个按钮 → 登出", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    openMenu();
    const focusables = [...popup()!.querySelectorAll<HTMLElement>("a[href], button:not([disabled])")];
    expect(focusables.map((el) => el.textContent?.trim())).toEqual([
      "战术板",
      "我的球队",
      "赛事管理",
      "赛季排期",
      "球队库",
      "伤停管理",
      "注册码",
      "账号管理",
      "审计日志",
      "✓ 北京时间",
      "UTC",
      "跟随浏览器",
      "登出",
    ]);
    focusables[9].focus();
    expect(document.activeElement).toBe(focusables[9]);
  });

  it("superadmin：两个展开面板互斥，打开账号面板会复位 ≡ 的登出确认态", () => {
    const state = authState({ user: SUPER });
    authMock.mockReturnValue(state);
    mountTopBar();
    const accountBtn = host!.querySelector("button.nav-menu-btn") as HTMLButtonElement;
    expect(accountBtn).toBeTruthy();
    expect(accountBtn.getAttribute("aria-controls")).toBe("nav-account-menu");

    openMenu();
    expect(popup()).toBeTruthy();
    act(() => {
      logoutItem()!.click();
    });
    expect(statusRegion().textContent).toBe("再点一次确认退出，5 秒内自动取消");

    // 打开账号与审计：≡ 面板收起、确认态复位、通知清空
    act(() => {
      accountBtn.click();
    });
    expect(popup()).toBeNull();
    expect(host!.querySelector("#nav-account-menu")).toBeTruthy();
    expect(menuBtn().getAttribute("aria-expanded")).toBe("false");
    expect(accountBtn.getAttribute("aria-expanded")).toBe("true");
    expect(statusRegion().textContent).toBe("");
    expect(state.logout).not.toHaveBeenCalled();

    // 再打开 ≡：账号面板收起，登出已复位为「登出」
    act(() => {
      menuBtn().click();
    });
    expect(host!.querySelector("#nav-account-menu")).toBeNull();
    expect(accountBtn.getAttribute("aria-expanded")).toBe("false");
    expect(popup()).toBeTruthy();
    expect(menuBtn().getAttribute("aria-expanded")).toBe("true");
    expect(logoutItem()?.textContent).toBe("登出");
    expect(logoutItem()?.className).not.toContain("confirming");
  });

  it("DOM 中不再出现 menu / menuitem / menuitemradio / aria-haspopup / aria-checked", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    openMenu();
    expect(
      host!.querySelector('[role="menu"], [role="menuitem"], [role="menuitemradio"], [aria-haspopup], [aria-checked]'),
    ).toBeNull();
    expect(host!.querySelector("#user-menu-panel")?.getAttribute("role")).toBeNull();
  });

  it("≡ 菜单是右侧集群最后一格，用户区不再有平铺按钮", () => {
    authMock.mockReturnValue(authState({ user: ME, authMode: "oidc", authHome: "https://auth.example" }));
    mountTopBar();
    const right = host!.querySelector(".topbar-right") as HTMLElement;
    expect(right.lastElementChild?.classList.contains("user-menu-wrap")).toBe(true);
    // 用户区只剩用户名 / 徽章 / 改密码链接
    expect(host!.querySelector(".userbox button")).toBeNull();
    expect(host!.querySelector('.userbox a[href$="/password"]')).toBeTruthy();
  });
});
