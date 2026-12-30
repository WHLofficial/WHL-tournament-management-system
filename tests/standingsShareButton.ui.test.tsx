// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StandingsShareButton,
  computeMenuLayout,
} from "../src/components/StandingsShareButton";
import type { TableCardData } from "../src/lib/share";
import {
  PERSONAL_PRESETS_KEY,
  SYSTEM_PRESETS,
  buildStandingsTableCardData,
  loadPersonalPresets,
  type StandingsShareInput,
} from "../src/lib/standingsSharePresets";
import type { StandingRowDTO } from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { drawTableCardMock } = vi.hoisted(() => ({
  drawTableCardMock: vi.fn(),
}));

vi.mock("../src/lib/share", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/share")>();
  return { ...actual, drawTableCard: drawTableCardMock };
});

const TITLE = "分享「A组积分榜」";

function teamLogo(teamName: string): string {
  return `https://cdn.test/${encodeURIComponent(teamName)}.svg`;
}

function row(
  teamName: string,
  nextTeamName: string | null,
  over: Partial<StandingRowDTO> = {},
): StandingRowDTO {
  return {
    entryId: 1,
    teamId: 1,
    teamName,
    teamLogoUrl: teamLogo(teamName),
    seed: 1,
    played: 3,
    won: 2,
    drawn: 1,
    lost: 0,
    goalsFor: 5,
    goalsAgainst: 1,
    penWon: 0,
    penLost: 0,
    pts: 7,
    pointsDeducted: 0,
    carriedPts: 0,
    form: ["W", "D", "W"],
    nextOpponent: nextTeamName
      ? { teamId: 9, teamName: nextTeamName, teamLogoUrl: teamLogo(nextTeamName) }
      : null,
    rank: 1,
    ...over,
  };
}

function makeData(showNext = true): StandingsShareInput {
  return {
    tournamentName: "2026 WHL 秋季联赛",
    stageName: "A组",
    url: "https://whl.test/t/1?tab=standings",
    coverUrl: null,
    showNext,
    groups: [
      {
        groupId: 1,
        name: "A",
        rows: [
          row("甲队", "乙队"),
          row("乙队", null, {
            entryId: 2,
            teamId: 2,
            seed: 2,
            rank: 2,
            won: 1,
            drawn: 1,
            lost: 1,
            goalsFor: 3,
            goalsAgainst: 2,
            pts: 4,
            form: ["L", "W", "D"],
          }),
        ],
      },
    ],
    zones: undefined,
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const cleanups: Array<() => void> = [];

function unmountCurrent() {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (host) {
    host.remove();
    host = null;
  }
}

function mount(ui: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const mountRoot = createRoot(host);
  root = mountRoot;
  act(() => mountRoot.render(ui));
  return { host, root: mountRoot, unmount: unmountCurrent };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function click(el: Element | null) {
  if (!el) throw new Error("click target missing");
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function q<T extends Element = HTMLElement>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`missing selector: ${selector}`);
  return node;
}

function qa<T extends Element = HTMLElement>(selector: string): T[] {
  return [...document.querySelectorAll<T>(selector)];
}

function maybe<T extends Element = HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

function shareButton(): HTMLButtonElement {
  return q<HTMLButtonElement>("button.share-btn");
}

function menuItems(): HTMLButtonElement[] {
  return qa<HTMLButtonElement>('[role="menuitem"]');
}

function menuItem(name: string): HTMLButtonElement {
  const item = menuItems().find((b) => b.textContent?.trim() === name);
  if (!item) throw new Error(`missing menuitem: ${name}`);
  return item;
}

async function openMenu() {
  await click(shareButton());
}

function columnsToggle(): HTMLButtonElement {
  return q<HTMLButtonElement>(".share-columns-toggle");
}

function panel(): HTMLElement | null {
  return maybe<HTMLElement>(".share-columns-panel");
}

function presetButton(name: string): HTMLButtonElement {
  const btn = qa<HTMLButtonElement>(".share-columns-preset").find(
    (b) => b.textContent?.trim() === name,
  );
  if (!btn) throw new Error(`missing preset button: ${name}`);
  return btn;
}

function checkbox(label: string): HTMLInputElement {
  const item = qa<HTMLLabelElement>(".share-columns-item").find(
    (l) => l.textContent?.trim() === label,
  );
  if (!item) throw new Error(`missing column checkbox: ${label}`);
  const input = item.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`missing checkbox input: ${label}`);
  return input;
}

function nameInput(): HTMLInputElement {
  return q<HTMLInputElement>('input[aria-label="预设名称"]');
}

function feedbackText(): string {
  return q(".share-columns-feedback").textContent?.trim() ?? "";
}

function buttonByText(text: string): HTMLButtonElement {
  const btn = qa<HTMLButtonElement>("button").find((b) => b.textContent?.trim() === text);
  if (!btn) throw new Error(`missing button: ${text}`);
  return btn;
}

function lastDraw(): TableCardData {
  const calls = drawTableCardMock.mock.calls;
  if (calls.length === 0) throw new Error("drawTableCard was not called");
  return calls[calls.length - 1][1] as TableCardData;
}

function storedPresets(): Array<{ id: string; name: string; columns: string[] }> {
  const raw = localStorage.getItem(PERSONAL_PRESETS_KEY);
  return raw ? (JSON.parse(raw) as Array<{ id: string; name: string; columns: string[] }>) : [];
}

function expectColumnChecks(checkedLabels: string[], uncheckedLabels: string[]) {
  for (const label of checkedLabels) {
    expect(checkbox(label).checked, `${label} 应已勾选`).toBe(true);
  }
  for (const label of uncheckedLabels) {
    expect(checkbox(label).checked, `${label} 应未勾选`).toBe(false);
  }
}

beforeAll(() => {
  HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,preview";
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback) {
    cb(new Blob(["preview"], { type: "image/png" }));
  };
});

beforeEach(() => {
  localStorage.clear();
  drawTableCardMock.mockReset();
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
  for (const fn of cleanups.splice(0)) fn();
  drawTableCardMock.mockReset();
});

describe("StandingsShareButton 分享菜单", () => {
  it("点击「分享」展开预设菜单，再次点击/点外部/按 Escape 关闭", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    const btn = shareButton();
    expect(btn.textContent?.trim()).toBe("分享");
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(maybe(".share-menu")).toBeNull();

    await openMenu();
    const menu = q(".share-menu");
    expect(menu.getAttribute("role")).toBe("menu");
    expect(menuItems().map((b) => b.textContent?.trim())).toEqual([
      "完整",
      "标准",
      "极简",
      "自定义列…",
    ]);
    expect(shareButton().getAttribute("aria-expanded")).toBe("true");
    expect(host!.textContent).not.toContain("我的预设");
    expect(maybe(".share-menu-title")).toBeNull();

    await openMenu();
    expect(maybe(".share-menu")).toBeNull();
    expect(shareButton().getAttribute("aria-expanded")).toBe("false");

    await openMenu();
    expect(maybe(".share-menu")).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(maybe(".share-menu")).toBeNull();
    expect(shareButton().getAttribute("aria-expanded")).toBe("false");

    await openMenu();
    expect(maybe(".share-menu")).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(maybe(".share-menu")).toBeNull();
  });

  it("打开菜单时刷新本地个人预设", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    localStorage.setItem(
      PERSONAL_PRESETS_KEY,
      JSON.stringify([
        { id: "p-1", name: "我的卡", columns: ["rank", "team", "played", "pts"] },
      ]),
    );
    await openMenu();
    expect(q(".share-menu-title").textContent?.trim()).toBe("我的预设");
    expect(menuItem("我的卡")).not.toBeNull();
  });
});

describe("computeMenuLayout 分享菜单视口布局", () => {
  it("下方空间充裕时保持向下展开并封顶 420", () => {
    expect(computeMenuLayout({ top: 100, bottom: 136 }, 800)).toEqual({
      up: false,
      maxHeight: 420,
    });
  });

  it("靠近视口底部时上翻且最大高度贴合上方可用空间", () => {
    expect(computeMenuLayout({ top: 400, bottom: 436 }, 667)).toEqual({
      up: true,
      maxHeight: 388,
    });
  });

  it("极端空间下最大高度被夹在 120 到 420 之间", () => {
    expect(computeMenuLayout({ top: 50, bottom: 80 }, 100)).toEqual({
      up: true,
      maxHeight: 120,
    });
    expect(computeMenuLayout({ top: 20, bottom: 60 }, 2000)).toEqual({
      up: false,
      maxHeight: 420,
    });
  });

  it("靠近视口底部打开菜单时应用上翻类并按可用高度限制", async () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 667 });
    cleanups.push(() => {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    });

    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    const wrap = q(".share-menu-wrap");
    const rectSpy = vi.spyOn(wrap, "getBoundingClientRect").mockReturnValue({
      top: 400,
      bottom: 436,
      left: 0,
      right: 0,
      width: 0,
      height: 36,
      x: 0,
      y: 400,
      toJSON: () => ({}),
    } as DOMRect);
    cleanups.push(() => rectSpy.mockRestore());

    await openMenu();
    const menu = q(".share-menu");
    expect(menu.classList.contains("share-menu--up")).toBe(true);
    expect(menu.style.maxHeight).toBe("388px");
  });
});

describe("StandingsShareButton 系统预设与弹窗", () => {
  it("点击「完整」打开分享弹窗并把完整列数据交给 drawTableCard", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("完整"));

    expect(maybe(".share-menu")).toBeNull();
    expect(q(".share-dialog")).not.toBeNull();
    expect(q(".share-dialog-head h3").textContent).toBe(TITLE);

    const expected = buildStandingsTableCardData(data, SYSTEM_PRESETS[0].columns);
    const card = lastDraw();
    expect(card).toEqual(expected);
    expect(card.width).toBe(954);
    expect(card.columns).toHaveLength(12);
    expect(card.badgeCol).toBe(11);
    expect(card.badges).toEqual([{ name: "乙队", logoUrl: teamLogo("乙队") }, null]);
    expect(card.forms).toEqual([
      ["W", "D", "W"],
      ["L", "W", "D"],
    ]);
    expect(columnsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
  });

  it("点击「极简」输出最小列集且列设置默认收起", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("极简"));

    const card = lastDraw();
    expect(card).toEqual(buildStandingsTableCardData(data, SYSTEM_PRESETS[2].columns));
    expect(card.width).toBe(697);
    expect(card.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(card.formCol).toBeUndefined();
    expect(card.badgeCol).toBeUndefined();
    expect(card.forms).toBeUndefined();
    expect(card.badges).toBeUndefined();
    expect(columnsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
  });

  it("点击「自定义列…」默认只勾选锁定列并展开列设置面板", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("自定义列…"));

    expect(q(".share-dialog")).not.toBeNull();
    expect(panel()).not.toBeNull();
    expect(columnsToggle().getAttribute("aria-expanded")).toBe("true");

    expectColumnChecks(["#", "球队", "赛", "积分"], ["胜", "平", "负", "进", "失", "净", "近 5 场", "下轮"]);
    for (const label of ["#", "球队", "赛", "积分"]) {
      expect(checkbox(label).disabled, `${label} 应锁定`).toBe(true);
    }
    for (const label of ["胜", "平", "负", "进", "失", "净", "近 5 场", "下轮"]) {
      expect(checkbox(label).disabled, `${label} 应可选`).toBe(false);
    }

    const card = lastDraw();
    expect(card.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(card.width).toBe(697);

    const input = nameInput();
    expect(input.getAttribute("maxlength")).toBe("12");
    expect(q(".share-columns-feedback").getAttribute("role")).toBe("status");
  });
});

describe("StandingsShareButton 列设置操作", () => {
  it("勾选/取消可选列实时重绘，清空可选列只保留锁定列", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("自定义列…"));

    for (const label of ["胜", "平", "负", "进", "失", "净", "近 5 场"]) {
      await click(checkbox(label));
    }
    const fullOptionalKeys = [
      "rank",
      "team",
      "played",
      "won",
      "drawn",
      "lost",
      "gf",
      "ga",
      "gd",
      "pts",
      "form",
    ];
    const card = lastDraw();
    expect(card).toEqual(buildStandingsTableCardData(data, fullOptionalKeys));
    expect(card.width).toBe(890);
    expect(card.columns).toEqual([
      "#",
      "球队",
      "赛",
      "胜",
      "平",
      "负",
      "进",
      "失",
      "净",
      "积分",
      "近 5 场",
    ]);
    expect(card.colWidths).toEqual([40, 230, 54.5, 54.5, 54.5, 54.5, 54.5, 54.5, 52, 61, 84]);
    expect(card.strongCol).toBe(9);
    expect(card.formCol).toBe(10);
    expect(card.badgeCol).toBeUndefined();
    expect(card.badges).toBeUndefined();
    expect(card.forms).toEqual([
      ["W", "D", "W"],
      ["L", "W", "D"],
    ]);
    expect(card.rows).toEqual([
      ["1", "甲队", "3", "2", "1", "0", "5", "1", "4", "7", ""],
      ["2", "乙队", "3", "1", "1", "1", "3", "2", "1", "4", ""],
    ]);

    await click(checkbox("胜"));
    const afterUncheckKeys = [
      "rank",
      "team",
      "played",
      "drawn",
      "lost",
      "gf",
      "ga",
      "gd",
      "pts",
      "form",
    ];
    const afterUncheck = lastDraw();
    expect(afterUncheck).toEqual(buildStandingsTableCardData(data, afterUncheckKeys));
    expect(afterUncheck.columns).not.toContain("胜");
    expect(afterUncheck.width).toBe(836);
    expect(afterUncheck.strongCol).toBe(8);
    expect(afterUncheck.formCol).toBe(9);

    await click(buttonByText("清空可选列"));
    expect(panel()).not.toBeNull();
    expect(columnsToggle().getAttribute("aria-expanded")).toBe("true");
    expectColumnChecks(["#", "球队", "赛", "积分"], ["胜", "平", "负", "进", "失", "净", "近 5 场", "下轮"]);
    const cleared = lastDraw();
    expect(cleared.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(cleared.width).toBe(697);
  });

  it("阶段已结束时隐藏下轮但保留勾选意图并显示停用说明", async () => {
    const data = makeData(false);
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("完整"));

    const fullCard = lastDraw();
    expect(fullCard).toEqual(buildStandingsTableCardData(data, SYSTEM_PRESETS[0].columns));
    expect(fullCard.columns).toHaveLength(11);
    expect(fullCard.columns).not.toContain("下轮");
    expect(fullCard.width).toBe(890);
    expect(fullCard.badgeCol).toBeUndefined();
    expect(fullCard.badges).toBeUndefined();

    await click(columnsToggle());
    expect(panel()).not.toBeNull();
    expect(checkbox("下轮").disabled).toBe(true);
    expect(checkbox("下轮").checked).toBe(true);
    expect(q(".share-columns-note").textContent?.trim()).toBe("阶段已结束，下轮暂不显示");
    expect(checkbox("胜").checked).toBe(true);

    await click(q(".share-close"));
    expect(maybe(".share-dialog")).toBeNull();
    await openMenu();
    await click(menuItem("极简"));
    await click(columnsToggle());
    expect(panel()).not.toBeNull();
    expect(checkbox("下轮").disabled).toBe(true);
    expect(checkbox("下轮").checked).toBe(false);
    expect(q(".share-columns-note").textContent?.trim()).toBe("阶段已结束，下轮暂不显示");
    const minimalCard = lastDraw();
    expect(minimalCard.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(minimalCard.width).toBe(697);
  });
});

describe("StandingsShareButton 个人预设保存与删除", () => {
  it("阶段已结束时保存预设仍保留下轮意图", async () => {
    const data = makeData(false);
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("完整"));
    await click(columnsToggle());
    setInputValue(nameInput(), "我的卡");
    await click(buttonByText("保存预设"));

    const first = storedPresets();
    expect(first).toHaveLength(1);
    expect(first[0].name).toBe("我的卡");
    expect(first[0].columns).toContain("next");
    expect(first[0].columns).toHaveLength(12);
    expect(feedbackText()).toBe("已保存预设");
    expect(buttonByText("保存修改")).not.toBeNull();

    await click(checkbox("胜"));
    expect(checkbox("胜").checked).toBe(false);
    expect(checkbox("下轮").checked).toBe(true);
    await click(buttonByText("保存修改"));

    const second = storedPresets();
    expect(second).toHaveLength(1);
    expect(second[0].name).toBe("我的卡");
    expect(second[0].columns).toContain("next");
    expect(second[0].columns).not.toContain("won");
    expect(feedbackText()).toBe("已保存修改");
  });

  it("保存后菜单出现个人预设并能载入回弹窗", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    await click(checkbox("胜"));
    await click(checkbox("近 5 场"));
    setInputValue(nameInput(), "我的卡");
    await click(buttonByText("保存预设"));

    const saved = storedPresets();
    expect(saved).toHaveLength(1);
    expect(saved[0].columns).toEqual(["rank", "team", "played", "won", "pts", "form"]);

    await click(q(".share-close"));
    expect(maybe(".share-dialog")).toBeNull();
    await openMenu();
    expect(q(".share-menu-title").textContent?.trim()).toBe("我的预设");
    expect(menuItem("我的卡")).not.toBeNull();
    await click(menuItem("我的卡"));

    expect(maybe(".share-menu")).toBeNull();
    expect(q(".share-dialog")).not.toBeNull();
    expect(lastDraw()).toEqual(buildStandingsTableCardData(data, saved[0].columns));
    expect(columnsToggle().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();

    await click(columnsToggle());
    expect(panel()).not.toBeNull();
    const activeBtn = presetButton("我的卡");
    expect(activeBtn.classList.contains("active")).toBe(true);
    expect(activeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(presetButton("完整").classList.contains("active")).toBe(false);
    expect(presetButton("完整").getAttribute("aria-pressed")).toBe("false");
    expect(nameInput().value).toBe("我的卡");
  });

  it("改名保留 id，非法名称显示错误且不改动存储", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    setInputValue(nameInput(), "我的卡");
    await click(buttonByText("保存预设"));
    const saved = storedPresets();
    expect(saved).toHaveLength(1);
    const originalId = saved[0].id;

    setInputValue(nameInput(), "新名字");
    await click(buttonByText("保存修改"));
    const renamed = storedPresets();
    expect(renamed).toHaveLength(1);
    expect(renamed[0].name).toBe("新名字");
    expect(renamed[0].id).toBe(originalId);
    expect(feedbackText()).toBe("已保存修改");

    const beforeInvalid = localStorage.getItem(PERSONAL_PRESETS_KEY);
    setInputValue(nameInput(), "完整");
    await click(buttonByText("保存修改"));
    expect(feedbackText()).toBe("「完整」「标准」「极简」是系统预设名，请换一个");
    expect(localStorage.getItem(PERSONAL_PRESETS_KEY)).toBe(beforeInvalid);

    setInputValue(nameInput(), "   ");
    await click(buttonByText("保存修改"));
    expect(feedbackText()).toBe("请输入预设名称");
    expect(localStorage.getItem(PERSONAL_PRESETS_KEY)).toBe(beforeInvalid);
  });

  it("删除个人预设需二次确认，取消可退回，删除后菜单不再残留", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    setInputValue(nameInput(), "我的卡");
    await click(buttonByText("保存预设"));

    await click(buttonByText("删除预设"));
    expect(qa("button").some((b) => b.textContent?.trim() === "删除预设")).toBe(false);
    expect(buttonByText("确认删除")).not.toBeNull();
    expect(buttonByText("取消")).not.toBeNull();
    expect(storedPresets()).toHaveLength(1);

    await click(buttonByText("取消"));
    expect(buttonByText("删除预设")).not.toBeNull();
    expect(qa("button").some((b) => b.textContent?.trim() === "确认删除")).toBe(false);
    expect(storedPresets()).toHaveLength(1);

    await click(buttonByText("删除预设"));
    await click(buttonByText("确认删除"));
    expect(feedbackText()).toBe("已删除预设");
    expect(storedPresets()).toEqual([]);
    expect(loadPersonalPresets(localStorage)).toEqual([]);
    expect(qa("button").some((b) => b.textContent?.trim() === "删除预设")).toBe(false);
    expect(qa("button").some((b) => b.textContent?.trim() === "确认删除")).toBe(false);
    expect(nameInput().value).toBe("");

    await click(q(".share-close"));
    await openMenu();
    expect(maybe(".share-menu-title")).toBeNull();
    expect(menuItems().map((b) => b.textContent?.trim())).toEqual([
      "完整",
      "标准",
      "极简",
      "自定义列…",
    ]);
  });
});

describe("StandingsShareButton 多预设与编辑态", () => {
  it("首次保存后点新建预设可再存第二条且互不覆盖", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    await click(checkbox("胜"));
    setInputValue(nameInput(), "甲");
    await click(buttonByText("保存预设"));

    expect(buttonByText("保存修改")).not.toBeNull();
    expect(buttonByText("另存为新预设")).not.toBeNull();
    expect(buttonByText("新建预设")).not.toBeNull();
    expect(q(".share-columns-editing").textContent).toContain("正在编辑：甲");

    await click(buttonByText("新建预设"));
    expect(feedbackText()).toBe("");
    expect(nameInput().value).toBe("");
    expect(maybe(".share-columns-editing")).toBeNull();
    expectColumnChecks(
      ["#", "球队", "赛", "积分"],
      ["胜", "平", "负", "进", "失", "净", "近 5 场", "下轮"],
    );
    for (const label of ["#", "球队", "赛", "积分"]) {
      expect(checkbox(label).checked, `${label} 应已勾选`).toBe(true);
      expect(checkbox(label).disabled, `${label} 应锁定`).toBe(true);
    }
    expect(buttonByText("保存预设")).not.toBeNull();
    expect(qa("button").some((b) => b.textContent?.trim() === "保存修改")).toBe(false);
    expect(qa("button").some((b) => b.textContent?.trim() === "另存为新预设")).toBe(false);
    expect(qa("button").some((b) => b.textContent?.trim() === "新建预设")).toBe(false);
    expect(qa("button").some((b) => b.textContent?.trim() === "删除预设")).toBe(false);

    await click(checkbox("平"));
    setInputValue(nameInput(), "乙");
    await click(buttonByText("保存预设"));

    const saved = storedPresets();
    expect(saved).toHaveLength(2);
    expect(saved.map((p) => p.name)).toEqual(["甲", "乙"]);
    expect(saved[0].id).not.toBe(saved[1].id);
    expect(saved[0].columns).toContain("won");
    expect(saved[0].columns).not.toContain("drawn");
    expect(saved[1].columns).toContain("drawn");
    expect(saved[1].columns).not.toContain("won");

    await click(q(".share-close"));
    await openMenu();
    expect(menuItem("甲")).not.toBeNull();
    expect(menuItem("乙")).not.toBeNull();
  });

  it("从菜单载入个人预设后可保存修改并重绘", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    setInputValue(nameInput(), "甲");
    await click(checkbox("胜"));
    await click(buttonByText("保存预设"));
    const original = storedPresets();
    expect(original).toHaveLength(1);
    const originalId = original[0].id;

    await click(q(".share-close"));
    await openMenu();
    await click(menuItem("甲"));
    await click(columnsToggle());
    expect(q(".share-columns-editing").textContent).toContain("正在编辑：甲");

    await click(checkbox("胜"));
    await click(checkbox("负"));
    await click(buttonByText("保存修改"));
    expect(feedbackText()).toBe("已保存修改");

    const updated = storedPresets();
    expect(updated).toHaveLength(1);
    expect(updated[0].id).toBe(originalId);
    expect(updated[0].columns).toContain("lost");
    expect(updated[0].columns).not.toContain("won");
    expect(lastDraw()).toEqual(buildStandingsTableCardData(makeData(), updated[0].columns));
  });

  it("另存为新预设保留原条并切换为新预设编辑", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    setInputValue(nameInput(), "甲");
    await click(checkbox("胜"));
    await click(buttonByText("保存预设"));
    const original = storedPresets()[0];

    setInputValue(nameInput(), "甲副本");
    await click(checkbox("平"));
    await click(buttonByText("另存为新预设"));
    expect(feedbackText()).toBe("已另存为新预设");

    const saved = storedPresets();
    expect(saved).toHaveLength(2);
    const originalAfter = saved.find((p) => p.name === "甲");
    const copy = saved.find((p) => p.name === "甲副本");
    if (!originalAfter || !copy) throw new Error("missing saved presets");
    expect(originalAfter.id).toBe(original.id);
    expect(originalAfter.columns).toContain("won");
    expect(originalAfter.columns).not.toContain("drawn");
    expect(copy.columns).toContain("drawn");
    expect(copy.id).not.toBe(original.id);
    expect(nameInput().value).toBe("甲副本");
    expect(q(".share-columns-editing").textContent).toContain("正在编辑：甲副本");

    await click(buttonByText("另存为新预设"));
    expect(feedbackText()).toBe("已有同名个人预设");
    expect(storedPresets()).toHaveLength(2);
  });

  it("新建预设后同名保存被拒绝且不覆盖原预设", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    await click(menuItem("自定义列…"));
    setInputValue(nameInput(), "甲");
    await click(buttonByText("保存预设"));
    const original = storedPresets()[0];
    expect(original.name).toBe("甲");

    await click(buttonByText("新建预设"));
    setInputValue(nameInput(), "甲");
    await click(buttonByText("保存预设"));
    expect(feedbackText()).toBe("已有同名个人预设");

    const saved = storedPresets();
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe("甲");
    expect(saved[0].columns).toEqual(original.columns);
  });
});

describe("StandingsShareButton 面板预设与重绘", () => {
  it("面板预设按钮可载入系统预设并按有效列高亮", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("自定义列…"));

    expect(qa(".share-columns-preset").map((b) => b.textContent?.trim())).toEqual([
      "完整",
      "标准",
      "极简",
    ]);
    expect(presetButton("极简").classList.contains("active")).toBe(true);
    expect(presetButton("极简").getAttribute("aria-pressed")).toBe("true");
    expect(presetButton("完整").classList.contains("active")).toBe(false);

    await click(presetButton("标准"));
    expectColumnChecks(
      ["#", "球队", "赛", "胜", "平", "负", "净", "积分"],
      ["进", "失", "近 5 场", "下轮"],
    );
    const standardCard = lastDraw();
    expect(standardCard).toEqual(buildStandingsTableCardData(data, SYSTEM_PRESETS[1].columns));
    expect(standardCard.columns).toEqual(["#", "球队", "赛", "胜", "平", "负", "净", "积分"]);
    expect(standardCard.width).toBe(697);
    expect(panel()).not.toBeNull();
    expect(presetButton("标准").classList.contains("active")).toBe(true);
    expect(presetButton("标准").getAttribute("aria-pressed")).toBe("true");
    expect(presetButton("极简").classList.contains("active")).toBe(false);
    expect(presetButton("完整").classList.contains("active")).toBe(false);

    await click(presetButton("极简"));
    expectColumnChecks(["#", "球队", "赛", "积分"], ["胜", "平", "负", "进", "失", "净", "近 5 场", "下轮"]);
    const minimalCard = lastDraw();
    expect(minimalCard.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(minimalCard.width).toBe(697);
    expect(presetButton("极简").classList.contains("active")).toBe(true);
    expect(presetButton("标准").classList.contains("active")).toBe(false);
  });

  it("每次列变化都通过 redrawKey 重绘，关闭后重开不残留旧选择", async () => {
    const data = makeData();
    mount(<StandingsShareButton title={TITLE} data={data} />);
    await openMenu();
    await click(menuItem("自定义列…"));

    const checks: Array<{ label: string; keys: string[] }> = [
      { label: "胜", keys: ["rank", "team", "played", "won", "pts"] },
      { label: "平", keys: ["rank", "team", "played", "won", "drawn", "pts"] },
      { label: "胜", keys: ["rank", "team", "played", "drawn", "pts"] },
    ];
    for (const step of checks) {
      const before = drawTableCardMock.mock.calls.length;
      await click(checkbox(step.label));
      expect(drawTableCardMock.mock.calls.length).toBeGreaterThan(before);
      const card = lastDraw();
      expect(card).toEqual(buildStandingsTableCardData(data, step.keys));
    }
    expect(lastDraw().columns).toEqual(["#", "球队", "赛", "平", "积分"]);

    await click(q(".share-close"));
    expect(maybe(".share-dialog")).toBeNull();
    const beforeReopen = drawTableCardMock.mock.calls.length;
    await openMenu();
    await click(menuItem("极简"));
    expect(drawTableCardMock.mock.calls.length).toBeGreaterThan(beforeReopen);
    const reopened = lastDraw();
    expect(reopened).toEqual(buildStandingsTableCardData(data, SYSTEM_PRESETS[2].columns));
    expect(reopened.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(reopened.width).toBe(697);
  });

  it("浏览器存储写入失败时不崩溃并显示错误", async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    cleanups.push(() => getItemSpy.mockRestore());
    cleanups.push(() => setItemSpy.mockRestore());

    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    expect(menuItems().map((b) => b.textContent?.trim())).toEqual([
      "完整",
      "标准",
      "极简",
      "自定义列…",
    ]);
    expect(maybe(".share-menu-title")).toBeNull();
    await click(menuItem("自定义列…"));
    expect(panel()).not.toBeNull();
    setInputValue(nameInput(), "我的卡");
    await click(buttonByText("保存预设"));

    expect(feedbackText()).toBe("保存失败，请检查浏览器存储权限");
    expect(maybe(".share-dialog")).not.toBeNull();
    expect(panel()).not.toBeNull();
    expect(getItemSpy).toHaveBeenCalled();
    expect(setItemSpy).toHaveBeenCalled();
  });

  it("浏览器拒绝访问 localStorage 时不崩溃并提示不支持保存", async () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("denied");
      },
    });
    cleanups.push(() => {
      if (original) Object.defineProperty(window, "localStorage", original);
      else delete (window as unknown as { localStorage?: Storage }).localStorage;
    });

    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    expect(menuItems().map((b) => b.textContent?.trim())).toEqual([
      "完整",
      "标准",
      "极简",
      "自定义列…",
    ]);
    await click(menuItem("自定义列…"));
    expect(panel()).not.toBeNull();
    setInputValue(nameInput(), "我的卡");
    await click(buttonByText("保存预设"));

    expect(feedbackText()).toBe("当前浏览器不支持保存预设");
    expect(maybe(".share-dialog")).not.toBeNull();
  });
});

describe("StandingsShareButton 移动端 375×667 可用性约束", () => {
  it("列设置控件位于预览图与操作按钮之间，弹窗启用控件区滚动类", async () => {
    mount(<StandingsShareButton title={TITLE} data={makeData()} />);
    await openMenu();
    await click(menuItem("自定义列…"));

    const dialog = q(".share-dialog");
    expect(dialog.classList.contains("share-dialog--controls")).toBe(true);
    const children = [...dialog.children];
    const canvasIndex = children.findIndex((el) => el.classList.contains("share-canvas"));
    const controlsIndex = children.findIndex((el) => el.classList.contains("share-columns"));
    const actionsIndex = children.findIndex((el) => el.classList.contains("share-actions"));
    expect(canvasIndex).toBeGreaterThanOrEqual(0);
    expect(controlsIndex).toBeGreaterThan(canvasIndex);
    expect(actionsIndex).toBeGreaterThan(controlsIndex);
  });

  it("样式表为窄屏提供预览限高、面板内部滚动与防溢出约束", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
    expect(css).toMatch(/\.share-dialog--controls\s*\{[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.share-dialog--controls\s+\.share-canvas\s*\{[^}]*max-height:\s*46vh/);
    expect(css).toMatch(/\.share-columns-panel\s*\{[^}]*max-height:\s*38vh[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(
      /\.share-columns-list\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );
    expect(css).toMatch(/\.share-columns-save\s+\.input\s*\{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.share-menu\s*\{[^}]*max-height:\s*min\(60vh,\s*420px\)[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.share-menu--up\s*\{[^}]*top:\s*auto[^}]*bottom:\s*calc\(100% \+ 6px\)/);
    expect(css).toMatch(
      /\.share-columns-editing\s*\{[^}]*margin:\s*0[^}]*flex-basis:\s*100%/,
    );
  });
});
