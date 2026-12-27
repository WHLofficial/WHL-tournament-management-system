// @vitest-environment jsdom
// 赛季工作台 + 赛历编辑器（任务 7）：
//   1) 状态条展示「赛季 · 状态 · 最后同步」，未结算赛季给「编辑赛历」入口；
//      空赛季的编辑器不出空表，给「从 S9 复制上一赛季窗口 / 批量生成窗口」两个大按钮；
//      立即同步走 POST /api/admin/seasons/sync，未配置 Club 时提示后端文案。
//   2) 已锁定 / 已有排期的窗口禁用行内编辑与删除并说明原因；普通行改周次保存走 PATCH；
//      删除先 window.confirm 再 DELETE。
//   3) 克隆先本地展示赛事类型映射与缺失，409 显示后端缺失清单，成功后提示创建条数。
//   4) 批量生成先预览条数，确认后按表单 POST。
//   5) 已结算赛季只读：不出现「编辑赛历」。
// 仓库未装 @testing-library，沿用 tests/tournamentMetadata.ui.test.tsx 的 createRoot + act 手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { ApiError } from "../src/api";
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
      <MemoryRouter initialEntries={[`/admin/seasons/${seasonId}/schedule`]}>
        <Routes>
          <Route path="/admin/seasons/:seasonId/schedule" element={<SeasonSchedulePage />} />
        </Routes>
      </MemoryRouter>,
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

function text(): string {
  return host?.textContent ?? "";
}

function button(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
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

/** 按字段文案找它包裹的 input/select（编辑器表单用 <label><span>文案</span><input/></label>） */
function field(label: string): HTMLElement {
  const found = [...(host?.querySelectorAll<HTMLLabelElement>("label") ?? [])].find((l) =>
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
  const found = host?.querySelector<HTMLElement>(`[data-window-id="${windowId}"]`);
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
    expect(host!.querySelector(".calendar-editor")).toBeTruthy();
    expect(text()).toContain("本赛季还没有窗口");
    // 空态不出空表，只给两个大按钮
    expect(host!.querySelector(".cal-editor-table")).toBeFalsy();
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

    expect(host!.querySelectorAll(".cal-editor-row")).toHaveLength(3);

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
    const delModal = host!.querySelector<HTMLElement>(".modal.confirm");
    expect(delModal).toBeTruthy();
    expect(delModal!.textContent).toContain("窗口上的阶段映射会一并删除");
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
      const modal = host!.querySelector<HTMLElement>(".modal.confirm");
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
    expect(host!.querySelector(".calendar-editor")).toBeTruthy();
    expect(host!.querySelector(".season-rule-drawer")).toBeFalsy();

    // 切赛季：应用内确认取消 → 不导航
    const seasonSelect = host!.querySelector<HTMLSelectElement>(".season-status-select")!;
    await selectValue(seasonSelect, "9");
    await flush();
    await cancelAppConfirm();
    expect(text()).toContain("S10 · 共 31 周");

    // 遮罩：应用内确认取消 → 不关；确认 → 关
    await click(host!.querySelector<HTMLElement>(".calendar-editor-backdrop")!);
    await flush();
    let closeModal = host!.querySelector<HTMLElement>(".modal.confirm");
    expect(closeModal).toBeTruthy();
    expect(closeModal!.textContent).toContain("有未保存的窗口改动，确定关闭？");
    await click([...closeModal!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消")!);
    await flush();
    expect(host!.querySelector(".calendar-editor")).toBeTruthy();
    await click(host!.querySelector<HTMLElement>(".calendar-editor-backdrop")!);
    await flush();
    closeModal = host!.querySelector<HTMLElement>(".modal.confirm");
    expect(closeModal).toBeTruthy();
    await click([...closeModal!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认")!);
    await flush();
    expect(host!.querySelector(".calendar-editor")).toBeFalsy();

    // 重新打开：改到 5 再改回 3（原值）→ 不脏，遮罩直接关且不弹确认
    await openEditor();
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "5");
    await setInputEl(row(1).querySelector<HTMLInputElement>(".cal-editor-week")!, "3");
    await click(host!.querySelector<HTMLElement>(".calendar-editor-backdrop")!);
    await flush();
    expect(host!.querySelector(".modal.confirm")).toBeFalsy();
    expect(host!.querySelector(".calendar-editor")).toBeFalsy();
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
    expect(host!.querySelector(".season-status-error")).toBeTruthy();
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
