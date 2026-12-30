// @vitest-environment jsdom
// 赛季工作台 + 赛历编辑器（任务 7）：
//   1) 状态条展示「赛季 · 状态 · 最后同步」，未结算赛季给「编辑赛历」入口；
//      空赛季的编辑器不出空表，给「从 S9 复制上一赛季窗口 / 批量生成窗口」两个大按钮；
//      立即同步走 POST /api/admin/seasons/sync，未配置 Club 时提示后端文案。
//   2) 已锁定 / 已有排期的窗口禁用行内编辑与删除并说明原因；普通行改周次保存走 PATCH；
//      删除先经统一确认弹层再 DELETE（FeedbackProvider 全局 confirmAction）。
//   3) 克隆先本地展示赛事类型映射与缺失，409 显示后端缺失清单，成功后提示创建条数。
//   4) 批量生成先预览条数，确认后按表单 POST。
//   5) 已结算赛季只读：不出现「编辑赛历」。
// 仓库未装 @testing-library，沿用 tests/tournamentMetadata.ui.test.tsx 的 createRoot + act 手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { ApiError } from "../src/api";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import { SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
import type {
  OverviewDto,
  SeasonAdminDto,
  SeasonWindowsDto,
  SeasonWindowDto,
} from "../src/pages/season/data";
import type { TournamentDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------- fixtures ----------

function season(over: Partial<SeasonAdminDto> & { id: number; name: string }): SeasonAdminDto {
  return {
    weeks: 31,
    status: "preparing",
    clubSeason: null,
    clubSyncedAt: null,
    tournamentCount: 0,
    ...over,
  };
}

function tournament(over: Partial<TournamentDTO> & { id: number; name: string }): TournamentDTO {
  return {
    description: null,
    format: "round_robin",
    status: "running",
    createdAt: "2026-11-01T00:00:00.000Z",
    entryCount: 8,
    coverUrl: null,
    seasonId: null,
    competitionType: null,
    ...over,
  };
}

function overview(seasonId: number, name: string): OverviewDto {
  return {
    season: { id: seasonId, name, weeks: 31 },
    counts: { segments: 0, matches: 0, scheduled: 0, unscheduled: 0, unmatched: 0, unplayable: 0 },
    segments: [],
    placements: [],
    unmatchedMatchIds: [],
    savedSegmentIds: [],
    violations: [],
    revisions: [],
    rules: [],
    pins: [],
  };
}

function win(over: Partial<SeasonWindowDto> & { id: number; round: number }): SeasonWindowDto {
  return {
    tournamentId: 21,
    tournamentName: "S10 | 顶级联赛",
    competitionType: "league_premier",
    stream: "league",
    leg: null,
    week: 3,
    dayStart: 6,
    dayEnd: 7,
    slotOverride: null,
    lockedAt: null,
    used: false,
    matchCount: 2,
    scheduledCount: 0,
    assignmentCount: 0,
    stageCount: 1,
    ...over,
  };
}

function emptyWindows(seasonId: number, name: string, status: SeasonAdminDto["status"] = "preparing"): SeasonWindowsDto {
  return { season: { id: seasonId, name, weeks: 31, status }, tournaments: [] };
}

const SEASONS = [
  season({ id: 9, name: "S9", status: "settled", clubSeason: 9, tournamentCount: 2 }),
  season({
    id: 10,
    name: "S10",
    clubSeason: 10,
    clubSyncedAt: "2026-12-12T15:00:00",
    tournamentCount: 1,
  }),
];

const TOURNAMENTS = [
  tournament({ id: 21, name: "S10 | 顶级联赛", seasonId: 10, competitionType: "league_premier" }),
  tournament({ id: 31, name: "S10 | 次级联赛", seasonId: 10, competitionType: "league_second" }),
  tournament({ id: 13, name: "S9 | 顶级联赛", seasonId: 9, competitionType: "league_premier" }),
];

// ---------- mock 服务 ----------

type Call = { path: string; method: string; body?: unknown };

type Server = {
  seasons: SeasonAdminDto[];
  tournaments: TournamentDTO[];
  overviews: Record<number, OverviewDto>;
  windows: Record<number, SeasonWindowsDto>;
  cloneError: Error | null;
  cloneResult: unknown;
  generateResult: unknown;
  syncError: Error | null;
};

let server: Server;

function prime(over: Partial<Server> = {}) {
  server = {
    seasons: SEASONS,
    tournaments: TOURNAMENTS,
    overviews: { 9: overview(9, "S9"), 10: overview(10, "S10") },
    windows: {
      9: {
        season: { id: 9, name: "S9", weeks: 31, status: "settled" },
        tournaments: [
          {
            tournamentId: 13,
            tournamentName: "S9 | 顶级联赛",
            competitionType: "league_premier",
            windows: [win({ id: 101, round: 1, tournamentId: 13, tournamentName: "S9 | 顶级联赛", week: 2 })],
          },
          {
            tournamentId: 14,
            tournamentName: "S9 | 次级联赛",
            competitionType: "league_second",
            windows: [win({ id: 102, round: 1, tournamentId: 14, tournamentName: "S9 | 次级联赛", week: 2 })],
          },
        ],
      },
      10: emptyWindows(10, "S10"),
    },
    cloneError: null,
    cloneResult: { ok: true, created: 2, skipped: 0, missing: [] },
    generateResult: { ok: true, created: 3, skipped: 0 },
    syncError: null,
    ...over,
  };
}

let calls: Call[] = [];

function installMock() {
  calls = [];
  apiMock.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
    const method = init?.method ?? "GET";
    calls.push({ path, method, body: init?.body });
    if (path === "/api/admin/seasons") return { seasons: server.seasons };
    if (path === "/api/admin/seasons/sync") {
      if (server.syncError) throw server.syncError;
      return { skipped: "no-club", updatedSeasons: 0, adoptedTournamentIds: [], issues: [], message: "未配置 CLUB_API_BASE" };
    }
    if (path === "/api/admin/tournaments") return { tournaments: server.tournaments };

    let m = path.match(/^\/api\/admin\/seasons\/(\d+)\/schedule$/);
    if (m && method === "GET") {
      const data = server.overviews[Number(m[1])];
      if (!data) throw new Error(`未 mock 的赛季总览：${path}`);
      return data;
    }
    m = path.match(/^\/api\/admin\/seasons\/(\d+)\/windows$/);
    if (m && method === "GET") {
      return server.windows[Number(m[1])] ?? emptyWindows(Number(m[1]), `S${m[1]}`);
    }
    if (m && method === "POST") return { ok: true, window: { id: 99 } };
    m = path.match(/^\/api\/admin\/seasons\/(\d+)\/windows\/clone$/);
    if (m && method === "POST") {
      if (server.cloneError) throw server.cloneError;
      return server.cloneResult;
    }
    m = path.match(/^\/api\/admin\/seasons\/(\d+)\/windows\/generate$/);
    if (m && method === "POST") return server.generateResult;
    m = path.match(/^\/api\/admin\/seasons\/(\d+)\/windows\/(\d+)$/);
    if (m && method === "PATCH") return { ok: true, window: { id: Number(m[2]) } };
    if (m && method === "DELETE") return { ok: true, deleted: Number(m[2]) };
    throw new Error(`未 mock 的接口：${method} ${path}`);
  });
}

// ---------- 手搓渲染根 ----------

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mountPage(seasonId: number) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <FeedbackProvider>
        <MemoryRouter initialEntries={[`/admin/seasons/${seasonId}/schedule`]}>
          <Routes>
            <Route path="/admin/seasons/:seasonId/schedule" element={<SeasonSchedulePage />} />
          </Routes>
        </MemoryRouter>
      </FeedbackProvider>,
    ),
  );
  await flush();
  await flush();
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

// 编辑器迁入统一 Modal 后 Portal 到 body（不在 host 内），所有查询统一走 document。
function text(): string {
  return document.body.textContent ?? "";
}

/** 按选择器找节点；找不到时带当前文本报错 */
function q<T extends HTMLElement = HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`找不到 ${selector}，当前文本：${text()}`);
  return el;
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!found) throw new Error(`页面上找不到按钮「${label}」，当前文本：${text()}`);
  return found;
}

async function click(target: HTMLElement | string) {
  const el = typeof target === "string" ? button(target) : target;
  await act(async () => {
    el.click();
  });
  await flush();
}

/** Modal 的遮罩只认主键 mousedown（click 不触发关闭） */
async function backdropMouseDown() {
  const backdrop = q(".calendar-editor-backdrop");
  await act(async () => {
    backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  });
  await flush();
}

/** Modal 在 document 捕获阶段监听 Escape */
async function pressEscape() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await flush();
}

/** 按字段文案找它包裹的 input/select（编辑器表单用 <label><span>文案</span><input/></label>） */
function field(label: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLLabelElement>("label")].find((l) =>
    (l.textContent ?? "").trim().startsWith(label),
  );
  if (!found) throw new Error(`找不到字段「${label}」，当前文本：${text()}`);
  return found;
}

async function setInputEl(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

async function setInput(label: string, value: string) {
  const el = field(label).querySelector("input");
  if (!el) throw new Error(`字段「${label}」里没有输入框`);
  await setInputEl(el as HTMLInputElement, value);
}

async function selectValue(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

async function openEditor() {
  await click("编辑赛历");
  await flush();
}

function row(windowId: number): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-window-id="${windowId}"]`);
  if (!found) throw new Error(`找不到窗口行 ${windowId}，当前文本：${text()}`);
  return found;
}

beforeEach(() => {
  prime();
  installMock();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  // 兜底清掉测试中断时残留的 Portal 层与滚动锁
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
  vi.restoreAllMocks();
});

describe("赛季工作台与赛历编辑器", () => {
  it("状态条展示赛季/状态/最后同步；空赛季编辑器给复制与批量生成入口", async () => {
    await mountPage(10);

    expect(text()).toContain("S10");
    expect(text()).toContain("备赛期");
    expect(text()).toContain("最后同步 15:00");

    await click("立即同步");
    const sync = calls.find((c) => c.path === "/api/admin/seasons/sync");
    expect(sync?.method).toBe("POST");
    expect(text()).toContain("未配置 CLUB_API_BASE");

    await openEditor();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
    expect(text()).toContain("本赛季还没有窗口");
    // 空态不出空表，只给两个大按钮
    expect(document.querySelector(".cal-editor-table")).toBeFalsy();
    expect(button("从 S9 复制上一赛季窗口")).toBeTruthy();
    expect(button("批量生成窗口")).toBeTruthy();
    expect(calls.some((c) => c.path === "/api/admin/seasons/10/windows")).toBe(true);
    expect(calls.some((c) => c.path === "/api/admin/tournaments")).toBe(true);
  });

  it("已锁定/已有排期的窗口禁止编辑与删除；行内改周次走 PATCH，删除先确认", async () => {
    server.windows[10] = {
      season: { id: 10, name: "S10", weeks: 31, status: "preparing" },
      tournaments: [
        {
          tournamentId: 21,
          tournamentName: "S10 | 顶级联赛",
          competitionType: "league_premier",
          windows: [
            win({ id: 1, round: 1 }),
            win({ id: 2, round: 2, lockedAt: "2026-12-10T00:00:00.000Z" }),
            win({ id: 3, round: 3, used: true, assignmentCount: 2, scheduledCount: 4 }),
          ],
        },
      ],
    };
    await mountPage(10);
    await openEditor();

    expect(document.querySelectorAll(".cal-editor-row")).toHaveLength(3);

    const lockedWeek = row(2).querySelector<HTMLInputElement>(".cal-editor-week")!;
    expect(lockedWeek.disabled).toBe(true);
    expect(lockedWeek.title).toBe("已锁定");
    expect(row(2).querySelector<HTMLButtonElement>(".cal-editor-delete")!.disabled).toBe(true);

    const usedWeek = row(3).querySelector<HTMLInputElement>(".cal-editor-week")!;
    expect(usedWeek.disabled).toBe(true);
    expect(usedWeek.title).toBe("已有排期");
    expect(row(3).querySelector<HTMLButtonElement>(".cal-editor-delete")!.disabled).toBe(true);
    expect(row(3).querySelector<HTMLButtonElement>(".cal-editor-save")!.disabled).toBe(true);

    // 普通行：删除先经应用内二次确认
    await click(row(1).querySelector<HTMLButtonElement>(".cal-editor-delete")!);
    await flush();
    const delModal = document.querySelector<HTMLElement>(".feedback-confirm-dialog");
    expect(delModal).toBeTruthy();
    expect(delModal!.getAttribute("role")).toBe("alertdialog");
    expect(delModal!.textContent).toContain("删除「联赛 第 1 轮」的窗口？窗口上的阶段映射会一并删除。");
    // 旧页面自定义 .modal.confirm 已移除，统一走全局确认框
    expect(document.querySelector(".modal.confirm")).toBeNull();
    expect(calls.some((c) => c.path === "/api/admin/seasons/10/windows/1" && c.method === "DELETE")).toBe(false);
    await click([...delModal!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认")!);
    await flush();
    const del = calls.find((c) => c.path === "/api/admin/seasons/10/windows/1" && c.method === "DELETE");
    expect(del).toBeTruthy();

    // 行内改周次 → PATCH 只带改动字段
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");
    const save = row(1).querySelector<HTMLButtonElement>(".cal-editor-save")!;
    expect(save.disabled).toBe(false);
    await click(save);
    const patch = calls.find((c) => c.path === "/api/admin/seasons/10/windows/1" && c.method === "PATCH");
    expect(patch?.body).toEqual({ week: 5 });
    expect(text()).toContain("已保存");
  });

  it("从上一赛季复制：先展示赛事类型映射与缺失，409 显示清单，成功后提示创建条数", async () => {
    // 目标赛季只有顶级联赛；源赛季多出次级联赛 → 本地预览就能看出缺失
    server.tournaments = TOURNAMENTS.filter((t) => t.id === 21 || t.id === 13);
    await mountPage(10);
    await openEditor();

    await click("从上一赛季复制");
    const source = field("来源赛季").querySelector("select")!;
    await selectValue(source, "9");

    expect(text()).toContain("顶级联赛 → S10 | 顶级联赛");
    expect(text()).toContain("次级联赛 → 缺少目标赛事");
    expect(text()).toContain("将复制 1 条 / 跳过 0 条");

    server.cloneError = new ApiError("缺少目标赛事：次级联赛", 409, "missing_competition_type");
    await click("确认复制");
    expect(text()).toContain("缺少目标赛事：次级联赛");

    server.cloneError = null;
    await click("确认复制");
    const clone = calls.find((c) => c.path === "/api/admin/seasons/10/windows/clone");
    expect(clone?.method).toBe("POST");
    expect(clone?.body).toEqual({ fromSeasonId: 9 });
    expect(text()).toContain("已复制 2 条窗口");
  });

  it("批量生成：先预览将生成的条数，确认后按表单 POST", async () => {
    await mountPage(10);
    await openEditor();
    await click("批量生成");

    await selectValue(field("赛事").querySelector("select")!, "21");
    await selectValue(field("阶段").querySelector("select")!, "league");
    await setInput("起始轮", "1");
    await setInput("结束轮", "3");
    await setInput("起始周", "2");
    await setInput("每周步长", "1");
    await setInput("起始天", "6");
    await setInput("结束天", "7");

    expect(text()).toContain("将生成 3 条窗口");

    await click("确认生成");
    const gen = calls.find((c) => c.path === "/api/admin/seasons/10/windows/generate");
    expect(gen?.method).toBe("POST");
    expect(gen?.body).toEqual({
      tournamentId: 21,
      stream: "league",
      roundFrom: 1,
      roundTo: 3,
      leg: null,
      startWeek: 2,
      weekStep: 1,
      dayStart: 6,
      dayEnd: 7,
    });
    expect(text()).toContain("已生成 3 条窗口");
  });

  it("已结算赛季只读：状态条提示且不出现编辑赛历入口", async () => {
    await mountPage(9);
    expect(text()).toContain("已结算");
    expect(text()).toContain("本赛季已结算，赛历只读");
    expect(() => button("编辑赛历")).toThrow();
  });

  it("未保存草稿：规则/切赛季/遮罩/关页都拦；改回原值不算脏", async () => {
    server.windows[10] = {
      season: { id: 10, name: "S10", weeks: 31, status: "preparing" },
      tournaments: [
        {
          tournamentId: 21,
          tournamentName: "S10 | 顶级联赛",
          competitionType: "league_premier",
          windows: [win({ id: 1, round: 1 })],
        },
      ],
    };
    await mountPage(10);
    await openEditor();

    // 行内改周次 → dirty：beforeunload 被拦
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    const cancelAppConfirm = async () => {
      const modal = document.querySelector<HTMLElement>(".feedback-confirm-dialog");
      expect(modal).toBeTruthy();
      expect(modal!.textContent).toContain("赛历有未保存修改，确定离开？");
      const cancel = [...modal!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消")!;
      await click(cancel);
      await flush();
    };

    // 规则：应用内确认取消 → 留在编辑器，不开规则抽屉
    await click("规则与约束");
    await flush();
    await cancelAppConfirm();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
    expect(document.querySelector(".season-rule-drawer")).toBeFalsy();

    // 切赛季：应用内确认取消 → 不导航
    const seasonSelect = document.querySelector<HTMLSelectElement>(".season-status-select")!;
    await selectValue(seasonSelect, "9");
    await flush();
    await cancelAppConfirm();
    expect(text()).toContain("S10 · 共 31 周");

    // 遮罩：应用内确认取消 → 不关；确认 → 关
    await backdropMouseDown();
    await flush();
    let closeModal = document.querySelector<HTMLElement>(".feedback-confirm-dialog");
    expect(closeModal).toBeTruthy();
    expect(closeModal!.textContent).toContain("有未保存的窗口改动，确定关闭？");
    await click([...closeModal!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消")!);
    await flush();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
    await backdropMouseDown();
    await flush();
    closeModal = document.querySelector<HTMLElement>(".feedback-confirm-dialog");
    expect(closeModal).toBeTruthy();
    await click([...closeModal!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认")!);
    await flush();
    expect(document.querySelector(".calendar-editor")).toBeFalsy();

    // 重新打开：改到 5 再改回 3（原值）→ 不脏，遮罩直接关且不弹确认
    await openEditor();
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "3");
    await backdropMouseDown();
    await flush();
    expect(document.querySelector(".feedback-confirm-dialog")).toBeFalsy();
    expect(document.querySelector(".calendar-editor")).toBeFalsy();
  });

  it("未保存草稿确认离开：确认后关闭编辑器并打开规则抽屉", async () => {
    server.windows[10] = {
      season: { id: 10, name: "S10", weeks: 31, status: "preparing" },
      tournaments: [
        {
          tournamentId: 21,
          tournamentName: "S10 | 顶级联赛",
          competitionType: "league_premier",
          windows: [win({ id: 1, round: 1 })],
        },
      ],
    };
    await mountPage(10);
    await openEditor();
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");

    await click("规则与约束");
    await flush();
    const dialog = q(".feedback-confirm-dialog");
    expect(dialog.textContent).toContain("赛历有未保存修改，确定离开？");
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
    await click([...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认")!);
    await flush();
    expect(document.querySelector(".calendar-editor")).toBeNull();
    expect(document.querySelector(".season-rule-drawer")).toBeTruthy();
  });

  it("迁入统一 Modal：Portal 到 body 且带 sp-page，aria 指向标题 h2，初始焦点在面板", async () => {
    await mountPage(10);
    await openEditor();

    const layer = q("[data-whl-modal-layer]");
    expect(layer.classList.contains("sp-page")).toBe(true);
    const dialog = q(".calendar-editor");
    expect(layer.contains(dialog)).toBe(true);
    expect(dialog.parentElement).toBe(layer);
    // Portal：页面根容器内不残留编辑器与遮罩
    expect(host!.querySelector(".calendar-editor")).toBeNull();
    expect(host!.querySelector(".calendar-editor-backdrop")).toBeNull();

    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("calendar-editor-title");
    expect(dialog.getAttribute("aria-label")).toBeNull();
    const title = document.getElementById("calendar-editor-title");
    expect(title?.tagName).toBe("H2");
    expect(title?.textContent).toBe("编辑赛历");
    expect(dialog.contains(title!)).toBe(true);
    // 初始焦点落在面板本身（tabIndex=-1 由 Modal 设置）
    expect(document.activeElement).toBe(dialog);

    // 独立遮罩仍是原 class，由 Modal 以 mousedown 判定
    const backdrop = q(".calendar-editor-backdrop");
    expect(layer.contains(backdrop)).toBe(true);
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
  });

  it("Esc 经 Modal 触发 requestClose：dirty 时走统一确认弹层；关闭后焦点归还 opener", async () => {
    server.windows[10] = {
      season: { id: 10, name: "S10", weeks: 31, status: "preparing" },
      tournaments: [
        {
          tournamentId: 21,
          tournamentName: "S10 | 顶级联赛",
          competitionType: "league_premier",
          windows: [win({ id: 1, round: 1 })],
        },
      ],
    };
    await mountPage(10);
    const opener = button("编辑赛历");
    opener.focus();
    await click(opener);
    await flush();
    expect(document.activeElement).toBe(q(".calendar-editor"));

    // 未 dirty：Esc 直接关闭，焦点归还 opener
    await pressEscape();
    expect(document.querySelector(".calendar-editor")).toBeNull();
    expect(document.activeElement).toBe(opener);

    // 重新打开并改脏：Esc 走 requestClose → 统一确认弹层
    opener.focus();
    await click(opener);
    await flush();
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");
    await pressEscape();
    const firstConfirm = q(".feedback-confirm-dialog");
    expect(firstConfirm.getAttribute("role")).toBe("alertdialog");
    expect(firstConfirm.textContent).toContain("有未保存的窗口改动，确定关闭？");
    expect(document.querySelector(".calendar-editor")).toBeTruthy();

    // 取消（false）→ 留在编辑器
    await click([...firstConfirm.querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消")!);
    expect(document.querySelector(".calendar-editor")).toBeTruthy();

    // 再按 Esc，确认关闭 → 卸载；焦点归还 opener
    await pressEscape();
    const secondConfirm = q(".feedback-confirm-dialog");
    await click([...secondConfirm.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认")!);
    await flush();
    expect(document.querySelector(".calendar-editor")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("集成：赛历编辑器未保存时，确认弹层开着按 Esc 只关确认框（resolve false），编辑器保持打开", async () => {
    server.windows[10] = {
      season: { id: 10, name: "S10", weeks: 31, status: "preparing" },
      tournaments: [
        {
          tournamentId: 21,
          tournamentName: "S10 | 顶级联赛",
          competitionType: "league_premier",
          windows: [win({ id: 1, round: 1 })],
        },
      ],
    };
    await mountPage(10);
    await openEditor();
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");

    // 遮罩触发统一确认层（全局 FeedbackProvider，无 sp-page 作用域），编辑器仍在
    await backdropMouseDown();
    const confirm = q(".feedback-confirm-dialog");
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(confirm.textContent).toContain("有未保存的窗口改动，确定关闭？");
    expect(confirm.closest("[data-whl-modal-layer]")?.classList.contains("sp-page")).toBe(false);
    expect(document.querySelector(".modal.confirm")).toBeNull();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
    // danger 确认初始焦点在「取消」，避免误触关闭
    const cancelBtn = [...confirm.querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消")!;
    expect(document.activeElement).toBe(cancelBtn);

    // 确认框开着按 Esc：Modal 捕获阶段只关最上层确认框（resolve false），编辑器保持打开
    await pressEscape();
    expect(document.querySelector(".feedback-confirm-dialog")).toBeNull();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();

    // 再按 Esc：此时最上层是编辑器，重新弹出确认框
    await pressEscape();
    expect(document.querySelector(".feedback-confirm-dialog")).toBeTruthy();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
    // 取消确认 → 仍在编辑器
    await click([...q(".feedback-confirm-dialog").querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消")!);
    expect(document.querySelector(".feedback-confirm-dialog")).toBeNull();
    expect(document.querySelector(".calendar-editor")).toBeTruthy();
  });

  it("克隆预览取同类型最小 id（不是最新），并给出复制/跳过条数", async () => {
    server.tournaments = [
      tournament({
        id: 21,
        name: "S10 | 顶级联赛（旧）",
        seasonId: 10,
        competitionType: "league_premier",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      tournament({
        id: 22,
        name: "S10 | 顶级联赛（新）",
        seasonId: 10,
        competitionType: "league_premier",
        createdAt: "2026-12-01T00:00:00.000Z",
      }),
      tournament({ id: 13, name: "S9 | 顶级联赛", seasonId: 9, competitionType: "league_premier" }),
    ];
    // 当前赛季已有一条同键窗口：复制时应计入「跳过」
    server.windows[10] = {
      season: { id: 10, name: "S10", weeks: 31, status: "preparing" },
      tournaments: [
        {
          tournamentId: 21,
          tournamentName: "S10 | 顶级联赛（旧）",
          competitionType: "league_premier",
          windows: [
            win({ id: 500, round: 1, tournamentId: 21, tournamentName: "S10 | 顶级联赛（旧）", week: 2 }),
          ],
        },
      ],
    };
    await mountPage(10);
    await openEditor();
    await click("从上一赛季复制");
    await selectValue(field("来源赛季").querySelector("select")!, "9");

    expect(text()).toContain("顶级联赛 → S10 | 顶级联赛（旧）");
    expect(text()).not.toContain("顶级联赛 → S10 | 顶级联赛（新）");
    expect(text()).toContain("将复制 0 条 / 跳过 1 条");
  });

  it("克隆预览不按名称猜类型：源窗口缺 competition_type 记 missing", async () => {
    server.windows[9] = {
      season: { id: 9, name: "S9", weeks: 31, status: "settled" },
      tournaments: [
        {
          tournamentId: 14,
          tournamentName: "S9 | 顶级联赛",
          competitionType: null,
          windows: [win({ id: 101, round: 1, tournamentId: 14, tournamentName: "S9 | 顶级联赛", week: 2 })],
        },
      ],
    };
    await mountPage(10);
    await openEditor();
    await click("从上一赛季复制");
    await selectValue(field("来源赛季").querySelector("select")!, "9");

    expect(text()).toContain("类型未标注 → 缺少目标赛事");
    expect(text()).toContain("将复制 0 条 / 跳过 0 条");
    expect(text()).not.toContain("顶级联赛 → S10");
  });

  it("批量生成：末周超出赛季先在前端拒绝；单条不显示「分别落在」", async () => {
    await mountPage(10);
    await openEditor();
    await click("批量生成");

    await selectValue(field("赛事").querySelector("select")!, "21");
    await selectValue(field("阶段").querySelector("select")!, "league");
    await setInput("起始轮", "1");
    await setInput("结束轮", "1");
    await setInput("起始周", "2");
    await setInput("每周步长", "3");
    await setInput("起始天", "6");
    await setInput("结束天", "7");

    expect(text()).toContain("将生成 1 条窗口");
    expect(text()).not.toContain("分别落在");

    await setInput("结束轮", "3");
    await setInput("起始周", "30");
    await setInput("每周步长", "1");
    expect(text()).toContain("最后一条落在第 32 周，超出本赛季 31 周");

    await click("确认生成");
    expect(calls.some((c) => c.path === "/api/admin/seasons/10/windows/generate")).toBe(false);
  });

  it("同步失败：状态条展示后端错误文案", async () => {
    server.syncError = new ApiError("俱乐部平台暂不可用", 502);
    await mountPage(10);
    await click("立即同步");
    expect(text()).toContain("俱乐部平台暂不可用");
    expect(document.querySelector(".season-status-error")).toBeTruthy();
  });

  it("没有任何赛季时状态条给等待说明和同步按钮", async () => {
    server.seasons = [];
    await mountPage(10);
    expect(text()).toContain("还没有赛季，等待 Club 创建或点立即同步");
    expect(button("立即同步")).toBeTruthy();
  });

  it("编辑器打开时同步成功会重拉窗口", async () => {
    await mountPage(10);
    await openEditor();
    const windowGets = () =>
      calls.filter((c) => c.path === "/api/admin/seasons/10/windows" && c.method === "GET").length;
    const before = windowGets();
    await click("立即同步");
    expect(windowGets()).toBeGreaterThan(before);
  });
});
