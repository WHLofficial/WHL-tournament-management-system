// @vitest-environment jsdom
// 顶栏折叠导航：开关 aria 契约、面板与平铺导航同源、Esc / 点外部 / 点链接收起，以及折叠断点 / 面板定位的静态锁。
// 断点按身份分档（TopBar 按 role 挂档位类）：普通用户 .nav-compact ≤900、admin .nav-mid ≤1100、
// superadmin .nav-wide ≤1253；匿名（1 链接）与强制改密（0 链接）不挂档位类，任何宽度都平铺、绝不折叠。
// 桌面平铺导航里账号组（注册码/账号管理/审计日志）收进「账号与审计」下拉，不逐项平铺；折叠面板仍列全量。
// 显隐只靠 CSS 断点（jsdom 无 matchMedia，组件不做视口判断），这里只测开合逻辑与渲染 + CSS 静态锁。
// 仓库未装 @testing-library，沿用 tests/topbar.userMenu.ui.test.tsx 的 createRoot + act 手搓范式。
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

// superadmin：账号组三项（注册码 / 账号管理 / 审计日志）全平铺可见，管理组六项齐全
const SUPER = { id: 7, name: "超管", role: "superadmin", teamId: null, locked: false, mustChangePassword: false };
// admin：账号组只有注册码一项，平铺共 7 链接
const ADMIN = { id: 9, name: "测试号", role: "admin", teamId: null, locked: false, mustChangePassword: false };
// 普通用户：无管理组，面板只有战术板 + 我的球队
const USER = { id: 8, name: "测试号", role: "user", teamId: 3, locked: false, mustChangePassword: false };
// 强制改密：导航全隐藏（与平铺导航同一份 show 判定）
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

function toggleBtn(): HTMLButtonElement {
  return host!.querySelector("button.nav-toggle-btn") as HTMLButtonElement;
}
function panel(): HTMLElement | null {
  return host!.querySelector(".nav-panel");
}
function panelLabels(): string[] {
  return [...panel()!.querySelectorAll("a")].map((a) => a.textContent);
}
function openNav() {
  act(() => {
    toggleBtn().click();
  });
}

describe("顶栏折叠导航（按身份分档：≤900 / ≤1100 / ≤1253，匿名不折叠）", () => {
  it("开关 aria 契约：aria-label=导航菜单 / aria-expanded / aria-controls，且不占 .topbar-right", () => {
    mountTopBar();
    const btn = toggleBtn();
    expect(btn).toBeTruthy();
    expect(btn.getAttribute("aria-label")).toBe("导航菜单");
    expect(btn.getAttribute("aria-controls")).toBe("nav-panel");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    // 开关不在右侧集群里（≡ 是 .topbar-right 最后一格，导航开关在其之前的兄弟节点）
    expect(host!.querySelector(".topbar-right")?.contains(btn)).toBe(false);
    // 三条线图标（与右侧 ≡ 同款 path）
    expect(btn.querySelector('path[d="M4 7h16M4 12h16M4 17h16"]')).toBeTruthy();
  });

  it("点开：面板列出全部导航项（superadmin 含账号组三项）且 aria-expanded=true，与平铺导航同源", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    openNav();
    const labels = panelLabels();
    expect(labels).toEqual([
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
    expect(toggleBtn().getAttribute("aria-expanded")).toBe("true");
    // 桌面平铺导航：账号组三项收进「账号与审计」下拉，不逐项平铺——平铺链接只剩 6 个
    const flat = [...host!.querySelectorAll(".nav-links a")].map((a) => a.textContent);
    expect(flat).toEqual(["战术板", "我的球队", "赛事管理", "赛季排期", "球队库", "伤停管理"]);
    // 面板是 role=menu，各项 role=menuitem
    expect(panel()!.getAttribute("role")).toBe("menu");
    expect(panel()!.querySelectorAll('[role="menuitem"]')).toHaveLength(9);
  });

  it("普通用户：面板无管理组，只有战术板 + 我的球队；未登录只有战术板", () => {
    authMock.mockReturnValue(authState({ user: USER }));
    mountTopBar();
    openNav();
    expect(panelLabels()).toEqual(["战术板", "我的球队"]);

    unmountCurrent();
    authMock.mockReturnValue(authState());
    mountTopBar();
    openNav();
    expect(panelLabels()).toEqual(["战术板"]);
  });

  it("强制改密：导航全隐藏，面板为空列表", () => {
    authMock.mockReturnValue(authState({ user: FORCED }));
    mountTopBar();
    openNav();
    expect(panelLabels()).toEqual([]);
    expect(host!.querySelectorAll(".nav-links a")).toHaveLength(0);
  });

  it("Esc 关闭：面板消失、aria-expanded=false", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    openNav();
    expect(panel()).toBeTruthy();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(panel()).toBeNull();
    expect(toggleBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("点外部关闭；点开关自身不关（可再点收起）", () => {
    mountTopBar();
    openNav();
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(panel()).toBeNull();
    expect(toggleBtn().getAttribute("aria-expanded")).toBe("false");

    openNav();
    act(() => {
      toggleBtn().dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(panel()).toBeTruthy();
  });

  it("点面板任一链接：导航并收起面板", () => {
    mountTopBar();
    openNav();
    const item = panel()!.querySelector("a") as HTMLAnchorElement;
    act(() => {
      item.click();
    });
    expect(panel()).toBeNull();
    expect(toggleBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("换页自动收起面板", () => {
    mountTopBar();
    openNav();
    expect(panel()).toBeTruthy();
    act(() => {
      (panel()!.querySelector('a[href="/tactics"]') as HTMLAnchorElement).click();
    });
    expect(panel()).toBeNull();
    expect(toggleBtn().getAttribute("aria-expanded")).toBe("false");
  });

  it("当前页沿用 .on：面板与平铺导航同一项高亮", () => {
    mountTopBar("/tactics");
    openNav();
    expect(panel()!.querySelector("a.on")?.textContent).toBe("战术板");
    expect(host!.querySelector(".nav-links a.on")?.textContent).toBe("战术板");
  });

  it("面板每项 min-height ≥44px 由 CSS 保证（.nav-panel a 规则在场）", () => {
    // jsdom 不算样式，这里静态锁 CSS 规则，防止触达高度被改丢
    const css = readStyles();
    const idx = css.indexOf(".nav-panel a {");
    expect(idx).toBeGreaterThan(0);
    const block = css.slice(idx, css.indexOf("}", idx));
    expect(block).toContain("min-height: 44px");
  });

  it("档位类按身份挂：superadmin nav-wide、admin nav-mid、普通用户 nav-compact；匿名与强制改密不挂档位", () => {
    const cases: [Record<string, unknown>, string | null, number][] = [
      [{ user: SUPER }, "nav-wide", 6], // 平铺 6 链接 + 账号与审计下拉（3 项收进组内）
      [{ user: ADMIN }, "nav-mid", 7], // 注册码平铺（组里只剩一项直接当普通链接）
      [{ user: USER }, "nav-compact", 2],
      [{}, null, 1], // 匿名只有战术板：任何宽度都放得下，绝不折叠
      [{ user: FORCED }, null, 0], // 强制改密导航全隐藏：没东西可折，也不挂档位
    ];
    for (const [over, tier, links] of cases) {
      unmountCurrent();
      authMock.mockReturnValue(authState(over));
      mountTopBar();
      const header = host!.querySelector("header.topbar");
      expect(header).toBeTruthy();
      for (const t of ["nav-wide", "nav-mid", "nav-compact"]) {
        expect(header!.classList.contains(t), `${JSON.stringify(over)} 不应挂 ${t}`).toBe(t === tier);
      }
      expect(host!.querySelectorAll(".nav-links a")).toHaveLength(links);
    }
  });

  it("折叠断点静态锁：三档各自折叠、互不波及；没有身份无关的全量折叠块（旧的 ≤1119 一律折叠已废）", () => {
    const css = readStyles();
    // ≤900 只折普通用户档
    const compact = mediaBody(css, "(max-width: 900px)");
    expect(ruleBodies(compact, ".topbar.nav-compact .nav-links")[0]).toContain("display: none");
    expect(ruleBodies(compact, ".topbar.nav-compact .nav-toggle-wrap")[0]).toContain("display: inline-flex");
    // ≤1100 只折 admin 档
    const mid = mediaBody(css, "(max-width: 1100px)");
    expect(ruleBodies(mid, ".topbar.nav-mid .nav-links")[0]).toContain("display: none");
    expect(ruleBodies(mid, ".topbar.nav-mid .nav-toggle-wrap")[0]).toContain("display: inline-flex");
    // ≤1253 只折 superadmin 档
    const wide = mediaBody(css, "(max-width: 1253px)");
    expect(ruleBodies(wide, ".topbar.nav-wide .nav-links")[0]).toContain("display: none");
    expect(ruleBodies(wide, ".topbar.nav-wide .nav-toggle-wrap")[0]).toContain("display: inline-flex");
    // 每一档的选择器都带本档前缀：档位互不波及（901–1100 admin 折、普通用户平铺；1120–1253 只折 superadmin）
    for (const block of [compact, mid, wide]) {
      const selectors = [...block.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());
      expect(selectors.length).toBeGreaterThan(0);
      for (const s of selectors) expect(s.startsWith(".topbar.nav-")).toBe(true);
    }
    // 没有「所有身份一律折叠」的媒体块：显隐只由身份档位决定
    expect(css).not.toContain("@media (max-width: 1119px)");
    // ≥档位上限回到平铺：基础规则里平铺导航是 flex、开关隐藏
    expect(ruleBodies(css, ".nav-links")[0]).toContain("display: flex");
    expect(ruleBodies(css, ".nav-toggle-wrap")[0]).toContain("display: none");
  });

  it("匿名 1119 不出现汉堡：不挂档位类，媒体块全都带档位前缀，基础规则开关隐藏、平铺导航可见", () => {
    // DOM：匿名（1 链接）不挂任何档位类 → 三个档位媒体块都命中不了它，1119 也保持平铺
    mountTopBar();
    expect(host!.querySelector("header.topbar")!.className).toBe("topbar");
    // CSS：基础规则汉堡隐藏、平铺导航可见；只有带 .topbar.nav-* 前缀的媒体块会翻转显隐
    const css = readStyles();
    expect(ruleBodies(css, ".nav-toggle-wrap")[0]).toContain("display: none");
    expect(ruleBodies(css, ".nav-links")[0]).toContain("display: flex");
    // 全文件扫一遍：任何 display: inline-flex 的 .nav-toggle-wrap 规则都必须带档位前缀（无身份无关折叠）
    for (const m of css.matchAll(/\.nav-toggle-wrap \{[^}]*display: inline-flex/g)) {
      const lineStart = css.lastIndexOf("\n", m.index) + 1;
      const selector = css.slice(lineStart, m.index).trim();
      expect(selector.startsWith(".topbar.nav-"), `无档位前缀的折叠规则：${selector}`).toBe(true);
    }
  });

  it("superadmin 1254 平铺、1253 折叠；admin 1120 平铺、1100 折叠：档位只在自己 ≤上限的媒体块里折叠", () => {
    const css = readStyles();
    // superadmin：nav-wide 只出现在 ≤1253 块；≤1100 / ≤900 块都不含 nav-wide 规则（1254 及以上平铺）
    expect(css.indexOf("@media (max-width: 1253px)")).toBeGreaterThan(0);
    const mid = mediaBody(css, "(max-width: 1100px)");
    expect(mid).not.toContain(".nav-wide");
    const compact = mediaBody(css, "(max-width: 900px)");
    expect(compact).not.toContain(".nav-wide");
    // admin：nav-mid 只出现在 ≤1100 块；≤1253 块不含 nav-mid（1120–1253 admin 保持平铺）、≤900 块也不含
    expect(mid).toContain(".topbar.nav-mid .nav-links");
    const wide = mediaBody(css, "(max-width: 1253px)");
    expect(wide).not.toContain(".nav-mid");
    expect(compact).not.toContain(".nav-mid");
  });

  it("768 折叠且无竖排：普通用户 ≤900 折叠（768 命中），中文标签 nowrap / 导航不收缩的锁在场，汉堡可开合", () => {
    // DOM：普通用户挂 nav-compact，768 ≤ 900 命中折叠档；汉堡开合可用
    authMock.mockReturnValue(authState({ user: USER }));
    mountTopBar();
    expect(host!.querySelector("header.topbar.nav-compact")).toBeTruthy();
    openNav();
    expect(panelLabels()).toEqual(["战术板", "我的球队"]);
    act(() => {
      toggleBtn().click();
    });
    expect(panel()).toBeNull();
    // CSS：中文标签不得逐字竖排的锁——导航整条不收缩、标签 nowrap、品牌 nowrap（宽度不够由右侧集群换行吸收）
    const css = readStyles();
    expect(ruleBodies(css, ".nav-links").some((b) => b.includes("flex-shrink: 0"))).toBe(true);
    expect(ruleBodies(css, ".nav-links a")[0]).toContain("white-space: nowrap");
    expect(ruleBodies(css, ".topbar .brand")[0]).toContain("white-space: nowrap");
  });

  it("桌面端「账号与审计」下拉恢复：superadmin 点开列三项、aria-expanded 同步、Esc / 点外部 / 点链接收起；admin 注册码平铺无下拉", () => {
    authMock.mockReturnValue(authState({ user: SUPER }));
    mountTopBar();
    const btn = () => host!.querySelector("button.nav-menu-btn") as HTMLButtonElement;
    expect(btn()).toBeTruthy();
    expect(btn().textContent).toContain("账号与审计");
    expect(btn().getAttribute("aria-haspopup")).toBe("menu");
    expect(btn().getAttribute("aria-expanded")).toBe("false");
    expect(host!.querySelector(".nav-menu-list")).toBeNull();

    act(() => {
      btn().click();
    });
    const list = host!.querySelector(".nav-menu-list")!;
    expect(list).toBeTruthy();
    expect(list.getAttribute("role")).toBe("menu");
    expect([...list.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "注册码",
      "账号管理",
      "审计日志",
    ]);
    expect(btn().getAttribute("aria-expanded")).toBe("true");

    // Esc 关闭
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(host!.querySelector(".nav-menu-list")).toBeNull();
    expect(btn().getAttribute("aria-expanded")).toBe("false");

    // 点外部关闭；点按钮自身不关（可再点收起）
    act(() => {
      btn().click();
    });
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(host!.querySelector(".nav-menu-list")).toBeNull();
    act(() => {
      btn().click();
    });
    act(() => {
      btn().dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(host!.querySelector(".nav-menu-list")).toBeTruthy();

    // 点下拉里任一链接：收起（点当前页链接不换页也要收，onClick 显式关）；重开后的列表是新节点，重新查询
    const listAgain = host!.querySelector(".nav-menu-list")!;
    act(() => {
      (listAgain.querySelector('a[href="/admin/codes"]') as HTMLAnchorElement).click();
    });
    expect(host!.querySelector(".nav-menu-list")).toBeNull();

    // admin：组里只剩注册码一项 → 直接当普通链接平铺，没有下拉
    unmountCurrent();
    authMock.mockReturnValue(authState({ user: ADMIN }));
    mountTopBar();
    expect(host!.querySelector(".nav-menu-btn")).toBeNull();
    const adminFlat = [...host!.querySelectorAll(".nav-links a")].map((a) => a.textContent);
    expect(adminFlat).toContain("注册码");
    expect(adminFlat).not.toContain("账号管理");
    expect(adminFlat).not.toContain("审计日志");
  });

  it("品牌不参与收缩、不许断行；平铺导航同款兜底在场（宽度不够时由右侧集群换行吸收）", () => {
    const css = readStyles();
    const brand = ruleBodies(css, ".topbar .brand")[0];
    expect(brand).toContain("flex-shrink: 0");
    expect(brand).toContain("white-space: nowrap");
    expect(ruleBodies(css, ".nav-links").some((b) => b.includes("flex-shrink: 0"))).toBe(true);
    expect(ruleBodies(css, ".nav-links a")[0]).toContain("white-space: nowrap");
    // 右侧集群是唯一的泄压阀：必须允许换行
    expect(ruleBodies(css, ".topbar-right")[0]).toContain("flex-wrap: wrap");
  });

  it("≤640 面板以顶栏为定位基准铺满顶栏（顶栏换行后开关在最右，左锚在开关上会伸出屏幕）", () => {
    const css = readStyles();
    const anchor = css.indexOf(".topbar { flex-wrap: wrap;");
    expect(anchor, "锚点缺失：≤640 的 .topbar 换行规则").toBeGreaterThan(0);
    const block = mediaBodyContaining(css, anchor);
    expect(ruleBodies(block, ".topbar")[0]).toContain("position: relative");
    expect(ruleBodies(block, ".nav-toggle-wrap")[0]).toContain("position: static");
    const panel = ruleBodies(block, ".nav-panel")[0];
    expect(panel).toContain("top: 100%");
    expect(panel).toContain("left: 0");
    expect(panel).toContain("right: 0");
    // 基础定位仍是绝对定位（铺满靠左右 inset，不改成文档流）
    expect(ruleBodies(css, ".nav-panel")[0]).toContain("position: absolute");
  });
});

function readStyles(): string {
  return readFileSync("src/styles.css", "utf8");
}

/** 行首选择器对应的全部规则块正文（同一选择器可能在基础规则与多个媒体块里各出现一次） */
function ruleBodies(css: string, selector: string): string[] {
  const out: string[] = [];
  const needle = `${selector} {`;
  for (let i = css.indexOf(needle); i !== -1; i = css.indexOf(needle, i + needle.length)) {
    // 只认行首的选择器（前面至多空白），排除 ".topbar.nav-wide .nav-links {" 这类后代选择器
    if (css.slice(css.lastIndexOf("\n", i) + 1, i).trim() !== "") continue;
    out.push(css.slice(i + needle.length, css.indexOf("}", i)));
  }
  return out;
}

/** 从 openIdx（一个 "{"）起按花括号配对截到闭合处，返回块正文 */
function braceBody(css: string, openIdx: number): string {
  let depth = 0;
  for (let i = openIdx; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(openIdx + 1, i);
  }
  throw new Error(`css 位置 ${openIdx} 起的块未闭合`);
}

/** 第一个 @media <query> { 媒体块的正文 */
function mediaBody(css: string, query: string): string {
  const head = css.indexOf(`@media ${query} {`);
  expect(head, `锚点缺失：@media ${query}`).toBeGreaterThan(0);
  return braceBody(css, css.indexOf("{", head));
}

/** 包含 innerIdx 的那个 @media 块正文（往前找最近的 @media；同名媒体块在文件里可能有多处） */
function mediaBodyContaining(css: string, innerIdx: number): string {
  const head = css.lastIndexOf("@media", innerIdx);
  expect(head, "锚点缺失：@media").toBeGreaterThan(0);
  return braceBody(css, css.indexOf("{", head));
}
