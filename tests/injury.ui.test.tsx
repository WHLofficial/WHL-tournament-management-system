// @vitest-environment jsdom
// 管理端伤停页：Copy Deck、单一筛选、待建清单、抽屉（roll / 手动 / 校验 / 只读）、响应式结构。
// 仓库未装 @testing-library，沿用 tests/assignSheet.ui.test.tsx 的手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { readFileSync } from "node:fs";
import { AdminInjuries } from "../src/pages/AdminInjuries";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import type {
  AdminInjuryMissDTO,
  InjuryCalendarDTO,
  InjuryConfigResp,
  InjuryEventCandidateDTO,
  InjuryMissCandidateDTO,
  InjuryRollResp,
  InjuryStatusDTO,
} from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[] = [];
let list: InjuryStatusDTO[] = [];
let events: InjuryEventCandidateDTO[] = [];
let candidates: InjuryMissCandidateDTO[] = [];
let rollResponse: InjuryRollResp;
let deferRoll: boolean = false;
let resolveRoll: ((response: Response) => void) | null = null;
let deferWrite: boolean = false;
let resolveWrite: ((response: Response) => void) | null = null;
let rollFailure: Response | null = null;
let recalcFailure: Response | null = null;
let configOverride: InjuryConfigResp | null = null;

function json(data: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => data } as unknown as Response;
}

function standardHandler(call: Call): Response | Promise<Response> {
  if (deferWrite && (call.method === "PUT" || call.method === "POST" || call.method === "DELETE")) {
    return new Promise<Response>((resolve) => {
      resolveWrite = resolve;
    });
  }
  if (call.url.includes("/candidates")) return json({ candidates });
  if (call.url.endsWith("/events")) return json({ events });
  if (call.url.endsWith("/config")) return json(configOverride ?? config);
  if (call.url.endsWith("/roll")) {
    if (rollFailure) return rollFailure;
    if (deferRoll) {
      return new Promise<Response>((resolve) => {
        resolveRoll = resolve;
      });
    }
    return json(rollResponse);
  }
  if (/\/injuries\/\d+\/recalc$/.test(call.url)) {
    if (recalcFailure) return recalcFailure;
    const dryRun = (call.body as { dryRun?: boolean } | undefined)?.dryRun === true;
    return json({
      ok: true,
      added: dryRun ? [902, 903] : [903],
      removed: [902],
      skipped: [900],
      misses: [
        miss({ matchId: 902, status: "pending", kickoffWeek: 3, kickoffDay: 2 }),
        miss({ matchId: 903, status: "pending", kickoffWeek: 3, kickoffDay: 6 }),
      ],
      returnDay: 24,
      state: "active",
      dryRun,
      windowBacklog: { liveMatchIds: [901], finishedMatchIds: [900] },
    });
  }
  if (/\/injuries\/\d+\/heal$/.test(call.url)) {
    return json({
      ok: true,
      id: 1,
      state: "healed",
      stateReason: "healed_manual",
      healedAt: "2026-12-05T08:00:00.000Z",
      healedSource: "manual",
      healConflict: { pendingMatchIds: [], voidMatchIds: [] },
      voidedMatchIds: [902],
      voidedCount: 1,
      windowBacklog: { liveMatchIds: [], finishedMatchIds: [] },
      currentDay: 15,
    });
  }
  if (/\/injuries\/\d+\/unheal$/.test(call.url)) {
    return json({
      ok: true,
      id: 1,
      state: "active",
      stateReason: "before_return",
      healedAt: null,
      healedSource: null,
      autoHealPaused: true,
      restoredMatchIds: [902],
      restoredCount: 1,
      restoredSkippedMatchIds: [],
      windowBacklog: { liveMatchIds: [], finishedMatchIds: [] },
      currentDay: 15,
    });
  }
  if (/\/injuries\/\d+\/backfill$/.test(call.url)) return json({ ok: true });
  if (call.method === "PUT" || call.method === "DELETE") return json({ ok: true });
  if (call.method === "POST" && /\/api\/admin\/injuries$/.test(call.url)) {
    return json({ ok: true, id: 99, misses: [] });
  }
  return json({ injuries: list });
}

beforeEach(() => {
  calls = [];
  deferRoll = false;
  resolveRoll = null;
  deferWrite = false;
  resolveWrite = null;
  rollFailure = null;
  recalcFailure = null;
  configOverride = null;

  list = [activeInjury(), healedInjury()];
  events = [eventFixture()];
  candidates = [
    candidate({ matchId: 900, dayIndex: 1, kickoffWeek: 1, kickoffDay: 1, status: "finished" }),
    candidate({ matchId: 901, dayIndex: 5, kickoffWeek: 1, kickoffDay: 5, status: "finished" }),
    candidate({ matchId: 902, dayIndex: 9, kickoffWeek: 2, kickoffDay: 2, status: "pending" }),
    candidate({ matchId: 903, dayIndex: 20, kickoffWeek: 3, kickoffDay: 6, status: "pending" }),
  ];
  rollResponse = {
    eventId: 900,
    severity: "minor",
    maxOutDays: 53,
    durationPolicy: "two_stage_53",
    injuryName: "腿筋拉伤",
    outDays: 14,
    source: "crypto",
    fallback: false,
    draw: {
      v: 2,
      catalogVersion: 4,
      maxOutDays: 53,
      durationPolicy: "two_stage_53",
      nameTicket: 1,
      nameTotal: 10,
      namePoolCount: 10,
    },
    calendar: calendarFixture(),
    autoEligible: true,
    reason: null,
    misses: [miss({ matchId: 901, source: "auto" }), miss({ matchId: 902, source: "auto" })],
  };

  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const call: Call = { url, method, body };
    calls.push(call);
    return Promise.resolve(standardHandler(call));
  });
});

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const config: InjuryConfigResp = {
  maxOutDays: 53,
  hardMaxOutDays: 84,
  durationPolicy: "two_stage_53",
  catalogVersion: 4,
  windowVersion: 2,
};

function miss(over: Partial<AdminInjuryMissDTO> & { matchId: number }): AdminInjuryMissDTO {
  return {
    tournamentId: 11,
    tournamentName: "城市联赛",
    round: 3,
    stageKind: "round_robin",
    status: "finished",
    kickoffWeek: 1,
    kickoffDay: 5,
    kickoffTime: "19:30",
    dayIndex: 5,
    source: "manual",
    ...over,
  };
}

function injury(over: Partial<InjuryStatusDTO> & { id: number }): InjuryStatusDTO {
  return {
    teamId: 10,
    teamName: "东城联",
    teamLogoUrl: "/api/media/team/10.png",
    displayTeamId: 10,
    displayTeamName: "东城联",
    displayTeamLogoUrl: "/api/media/team/10.png",
    playerId: 100,
    playerName: "林晓",
    position: "前锋",
    eventId: 900,
    severity: "minor",
    injuryName: "脚踝扭伤",
    note: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    fromMatchId: 900,
    fromLabel: "城市联赛 · 第 3 轮",
    fromOpponentName: "南港FC",
    fromMinute: 67,
    misses: [],
    recoverPercent: 0,
    outDays: 14,
    returnDay: 15,
    calendarSeasonId: 7,
    currentDay: 15,
    autoExpand: true,
    randomSource: "crypto",
    draw: null,
    ...over,
  };
}

function activeInjury(): InjuryStatusDTO {
  return injury({
    id: 1,
    state: "active",
    stateReason: "before_return",
    misses: [
      miss({ matchId: 901, status: "finished", kickoffWeek: 2, kickoffDay: 2 }),
      miss({ matchId: 902, status: "pending", kickoffWeek: 3, kickoffDay: 2 }),
    ],
    recoverPercent: 50,
  });
}

function healedInjury(): InjuryStatusDTO {
  return injury({
    id: 2,
    teamId: 20,
    teamName: "北城队",
    displayTeamId: 20,
    displayTeamName: "北城队",
    displayTeamLogoUrl: "/api/media/team/20.png",
    playerId: 200,
    playerName: "周野",
    injuryName: "膝盖挫伤",
    outDays: 7,
    returnDay: 8,
    autoExpand: false,
    randomSource: null,
    state: "healed",
    stateReason: "healed_auto",
    healedAt: "2026-12-04T03:20:00.000Z",
    healedSource: "auto",
    misses: [miss({ matchId: 903, status: "finished", kickoffWeek: 1, kickoffDay: 1 })],
  });
}

function eventFixture(): InjuryEventCandidateDTO {
  return {
    eventId: 900,
    matchId: 900,
    tournamentId: 11,
    tournamentName: "城市联赛",
    round: 3,
    stageKind: "round_robin",
    matchStatus: "finished",
    teamId: 10,
    teamName: "东城联",
    playerId: 100,
    playerName: "林晓",
    severity: "minor",
    minute: 67,
    opponentName: "南港FC",
    finishedAt: "2026-01-01T12:00:00.000Z",
  };
}

function candidate(over: Partial<InjuryMissCandidateDTO> & { matchId: number }): InjuryMissCandidateDTO {
  return {
    tournamentId: 11,
    tournamentName: "城市联赛",
    round: 4,
    stageKind: "round_robin",
    status: "pending",
    kickoffWeek: 2,
    kickoffDay: 3,
    kickoffTime: "19:30",
    dayIndex: 10,
    source: "manual",
    homeTeamId: 10,
    awayTeamId: 20,
    homeTeamName: "东城联",
    awayTeamName: "北城队",
    ...over,
  };
}

function calendarFixture(): InjuryCalendarDTO {
  return {
    seasonId: 7,
    injuryDay: 10,
    injuryWeek: 2,
    injuryDayOfWeek: 4,
    returnDay: 24,
    returnWeek: 4,
    returnDayOfWeek: 4,
    seasonEndsAfterReturn: false,
  };
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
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

async function mountPage(initialPath = "/admin/injuries") {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <FeedbackProvider>
          <AdminInjuries />
          <LocationProbe />
        </FeedbackProvider>
      </MemoryRouter> as ReactNode,
    );
  });
  await flush();
}

async function clickAndFlush(node: Element) {
  click(node);
  await flush();
}

async function goBack() {
  await clickAndFlush($("#back"));
}

// 抽屉与重算确认框已经统一 Modal Portal 到 body（不在 host 内），
// 查询统一走 document；host 只用来验证「根容器无残留」。
function $(selector: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`missing selector: ${selector}`);
  return node;
}

function $$(selector: string): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(selector)];
}

function has(selector: string): boolean {
  return document.querySelector(selector) != null;
}

function text(selector: string): string {
  return ($(selector).textContent ?? "").replace(/\s+/g, " ").trim();
}

function bodyText(): string {
  return (document.body.textContent ?? "").replace(/\s+/g, " ");
}

function buttonByText(label: string): HTMLButtonElement {
  const node = $$("button").find((item) => (item.textContent ?? "").replace(/\s+/g, "").trim() === label);
  if (!node) throw new Error(`missing button: ${label}`);
  return node as HTMLButtonElement;
}

function click(node: Element) {
  act(() => {
    node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function infoToastTexts(): string[] {
  return $$('.toast-region[role="status"] .toast-item--info .toast-message').map(
    (el) => el.textContent ?? "",
  );
}

function errorToastTexts(): string[] {
  return $$('.toast-region[role="alert"] .toast-item--error .toast-message').map(
    (el) => el.textContent ?? "",
  );
}

function latestInfoToast(): string {
  const texts = infoToastTexts();
  return texts[texts.length - 1] ?? "";
}

function confirmDialog(): HTMLElement {
  const node = document.querySelector<HTMLElement>(".feedback-confirm-dialog");
  if (!node) throw new Error("missing confirm dialog");
  return node;
}

function confirmMessage(): string {
  return (confirmDialog().querySelector(".feedback-confirm-message")?.textContent ?? "").trim();
}

function dialogButton(label: string): HTMLButtonElement {
  const node = [...confirmDialog().querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button")].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!node) throw new Error(`missing confirm button: ${label}`);
  return node;
}

async function clickDialogButton(label: string) {
  await clickAndFlush(dialogButton(label));
}

function setValue(node: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype =
    node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  act(() => {
    setter?.call(node, value);
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? "change" : "input", {
      bubbles: true,
    }));
  });
}

describe("管理端伤停页", () => {
  it("按 Copy Deck 渲染标题、KPI、面板、Tabs 与筛选控件", async () => {
    await mountPage();

    expect(text("h1")).toBe("伤停管理");
    expect(text(".injury-primary")).toContain("新建伤停登记");

    const kpis = $$(".injury-kpi");
    expect(kpis).toHaveLength(4);
    expect(kpis[0].textContent).toContain("伤停中");
    expect(kpis[0].textContent).toContain("名球员");
    expect(kpis[1].textContent).toContain("待建登记");
    expect(kpis[1].textContent).toContain("条伤病事件");
    expect(kpis[1].getAttribute("aria-label")).toBe("查看 1 条待建伤病登记");
    expect(kpis[2].textContent).toContain("本周复出");
    expect(kpis[2].textContent).toContain("人 · 第 3 周");
    expect(kpis[3].textContent).toContain("自动展开");
    expect(kpis[3].textContent).toContain("条登记");

    const panels = $$(".injury-panel-title");
    expect(panels[0].textContent).toContain("伤停登记");
    expect(panels[1].textContent).toContain("待建登记");

    expect($$(".injury-tab").map((tab) => tab.textContent)).toEqual([
      "伤停中",
      "全部",
      "已伤愈",
    ]);
    expect($(".injury-search").getAttribute("placeholder")).toBe("搜球员 / 球队 / 伤名");
    expect($$(".injury-select").map((select) => (select as HTMLSelectElement).value)).toEqual([
      "",
      "",
      "all",
    ]);
    expect(bodyText()).toContain("全部赛事");
    expect(bodyText()).toContain("全部球队");
    expect(bodyText()).toContain("全部方式");
    expect(buttonByText("重置")).toBeTruthy();

    expect($$(".injury-table th").map((th) => (th.textContent ?? "").trim())).toEqual([
      "球员 / 球队",
      "伤情",
      "伤停",
      "缺阵进度",
      "方式",
      "操作",
    ]);
  });

  it("表格按登记数据渲染天数、复出、进度与方式，Tab 是单一筛选", async () => {
    await mountPage();

    let rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("林晓");
    expect(rows[0].textContent).toContain("东城联");
    expect(rows[0].querySelector("img.team-logo")?.getAttribute("src")).toBe("/api/media/team/10.png");
    expect(rows[0].textContent).toContain("脚踝扭伤");
    expect(rows[0].textContent).toContain("轻伤");
    expect(rows[0].textContent).toContain("城市联赛 · 第 3 轮");
    expect(rows[0].textContent).toContain("14天");
    expect(rows[0].textContent).toContain("预计第 3 周 周二复出");
    expect(rows[0].textContent).toContain("1/2 场");
    expect(rows[0].textContent).toContain("自动展开");
    expect(rows[0].textContent).toContain("编辑登记");
    expect($(".injury-progress").getAttribute("aria-valuenow")).toBe("1");
    expect($(".injury-progress").getAttribute("aria-valuemax")).toBe("2");

    click(buttonByText("全部"));
    await flush();
    rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(2);

    click(buttonByText("已伤愈"));
    await flush();
    rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].classList.contains("injury-row-healed")).toBe(true);
    expect(rows[0].textContent).toContain("已伤愈");
    expect(rows[0].textContent).toContain("查看登记");
  });

  it("搜索去掉首尾空格后匹配球员/球队/伤名，无结果给空态并能清除筛选", async () => {
    await mountPage();
    const search = $(".injury-search") as HTMLInputElement;

    setValue(search, "  东城  ");
    await flush();
    expect($$(".injury-table tbody tr")).toHaveLength(1);

    setValue(search, "不存在的球员");
    await flush();
    expect($(".injury-empty").textContent).toContain("没有符合条件的伤停记录");
    expect($(".injury-empty").textContent).toContain("换个筛选条件，或直接新建一条伤停登记。");
    expect($$(".injury-table")).toHaveLength(0);

    click(buttonByText("清除筛选"));
    await flush();
    expect(($(".injury-search") as HTMLInputElement).value).toBe("");
    expect($$(".injury-table tbody tr")).toHaveLength(1);
    expect($(".injury-tab.active").textContent).toBe("伤停中");

    setValue($(".injury-search") as HTMLInputElement, "脚踝");
    await flush();
    expect($$(".injury-table tbody tr")).toHaveLength(1);
  });

  it("展示队：表格/球队筛选按 displayTeam*，受伤时旧队名仍可搜索", async () => {
    list = [
      injury({
        id: 1,
        state: "active",
        stateReason: "before_return",
        teamId: 10,
        teamName: "东城联",
        teamLogoUrl: "/api/media/team/10.png",
        displayTeamId: 11,
        displayTeamName: "南港FC",
        displayTeamLogoUrl: "/api/media/team/11.png",
        misses: [miss({ matchId: 902, status: "pending" })],
      }),
      injury({
        id: 2,
        state: "active",
        stateReason: "before_return",
        playerId: 200,
        playerName: "周野",
        teamId: 20,
        teamName: "北城队",
        teamLogoUrl: "/api/media/team/20.png",
        displayTeamId: 20,
        displayTeamName: "北城队",
        displayTeamLogoUrl: "/api/media/team/20.png",
        misses: [miss({ matchId: 903, status: "pending" })],
      }),
    ];
    await mountPage();

    const first = $$(".injury-table tbody tr")[0];
    expect(first.textContent).toContain("南港FC");
    expect(first.textContent).not.toContain("东城联");
    expect(first.querySelector("img.team-logo")?.getAttribute("src")).toBe("/api/media/team/11.png");

    // 球队下拉按展示队去重，受伤时旧队名不再作为筛选项
    const teamSelect = $$(".injury-select")[1] as HTMLSelectElement;
    expect([...teamSelect.options].map((o) => o.textContent)).toEqual([
      "全部球队",
      "南港FC",
      "北城队",
    ]);

    // 搜索仍认受伤时队名（转会后旧名也能找到人）
    setValue($(".injury-search") as HTMLInputElement, "东城联");
    await flush();
    let rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("林晓");

    setValue($(".injury-search") as HTMLInputElement, "");
    setValue(teamSelect, "11");
    await flush();
    rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("林晓");

    setValue(teamSelect, "20");
    await flush();
    rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("周野");
  });

  it("待建面板列出事件并可建立登记；没有待建事件时给空态", async () => {
    await mountPage();

    const pending = $(".injury-pending-item");
    expect(pending.textContent).toContain("林晓");
    expect(pending.textContent).toContain("东城联");
    expect(pending.textContent).toContain("城市联赛 · 第 3 轮 vs 南港FC · 第 67 分钟");

    click(buttonByText("建立登记"));
    await flush();
    expect($(".injury-drawer").getAttribute("role")).toBe("dialog");
    expect($(".injury-drawer").getAttribute("aria-modal")).toBe("true");
    expect(text(".injury-drawer-title")).toContain("林晓");
    expect(text(".injury-drawer-title")).toContain("· 东城联");
    expect(text(".injury-drawer .injury-event-line")).toContain("城市联赛 · 第 3 轮 vs 南港FC");
    expect(text(".injury-drawer .injury-event-line")).toContain("第 67 分钟");
    expect(bodyText()).toContain("抽取伤病");
    expect(bodyText()).toContain("手动填写");
    expect(bodyText()).toContain("伤停天数");
    expect(bodyText()).toContain("伤名");
    expect(bodyText()).toContain("备注");
    expect(bodyText()).toContain("缺阵场次");
    expect(text(".injury-mode-summary")).toBe("已选 0 场 · 0 未开打");
    expect(text(".injury-unit")).toBe("/ 53");
  });

  it("没有待建事件时：待建区给空态，新建只 toast 不打开空选择器", async () => {
    events = [];
    await mountPage();

    expect($(".injury-empty-pending").textContent).toContain("当前没有待建登记");
    expect($(".injury-empty-pending").textContent).toContain(
      "新的伤病事件出现后，会在这里等待建立伤停登记。",
    );

    click($(".injury-primary"));
    await flush();
    expect(latestInfoToast()).toContain("当前没有待建登记的伤病事件");
    expect(has(".injury-picker")).toBe(false);
    expect(has(".injury-drawer")).toBe(false);
  });

  it("编辑抽屉回填字段与 footer 摘要，只读抽屉只留关闭", async () => {
    await mountPage();

    click(buttonByText("编辑登记"));
    await flush();
    expect($(".injury-drawer .injury-event-line").textContent).toContain("vs 南港FC");
    expect($(".injury-drawer .injury-event-line").textContent).toContain("第 67 分钟");
    expect(($("#injury-days") as HTMLInputElement).value).toBe("14");
    expect(($("#injury-name") as HTMLSelectElement).value).toBe("脚踝扭伤");
    expect($(".injury-foot-note").textContent).toBe("自动展开 · 14 天 · 2 场");
    expect(buttonByText("撤销")).toBeTruthy();
    expect(buttonByText("保存登记")).toBeTruthy();
    expect($$(".injury-row-active")).toHaveLength(1);

    click(buttonByText("取消"));
    await flush();
    expect(has(".injury-drawer")).toBe(false);

    click(buttonByText("已伤愈"));
    await flush();
    click(buttonByText("查看登记"));
    await flush();
    expect(($("#injury-days") as HTMLInputElement).disabled).toBe(true);
    expect(bodyText()).not.toContain("保存登记");
    expect(bodyText()).not.toContain("抽取伤病");
    expect(bodyText()).toContain("自动伤愈 ·");
    expect(buttonByText("撤销伤愈")).toBeTruthy();
    expect(buttonByText("关闭")).toBeTruthy();
  });

  it("转会后的登记：候选走 injuryId、头部保留受伤队快照、主客按展示队", async () => {
    // 已转会：受伤队仍是东城联，展示队是南港FC
    const moved = injury({
      id: 1,
      state: "active",
      stateReason: "before_return",
      displayTeamId: 11,
      displayTeamName: "南港FC",
      displayTeamLogoUrl: "/api/media/team/11.png",
      misses: [
        miss({ matchId: 902, status: "pending", kickoffWeek: 3, kickoffDay: 2 }),
        miss({ matchId: 810, status: "pending", round: 1, kickoffWeek: 1, kickoffDay: 1 }),
      ],
    });
    list = [moved];
    // 候选按展示队（11）返回：新队主场，旧队比赛不在候选里
    candidates = [
      candidate({
        matchId: 902,
        homeTeamId: 11,
        awayTeamId: 20,
        homeTeamName: "南港FC",
        awayTeamName: "北城队",
      }),
    ];

    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    // 已有登记按登记取候选（injuryId），不再用事件球队
    expect(calls.some((c) => c.url.includes("/candidates?injuryId=1"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/candidates?eventId="))).toBe(false);

    expect(text(".injury-drawer-title")).toContain("林晓");
    expect(text(".injury-drawer-title")).toContain("东城联");
    expect(text(".injury-drawer-title")).not.toContain("南港FC");
    expect(text(".injury-current-team")).toContain("现队：南港FC");

    // 主客与对手按展示队判定：902 是南港FC主场
    const candidateRow = $$(".injury-match-row").find((row) =>
      (row.textContent ?? "").includes("第 4 轮"),
    );
    expect(candidateRow?.textContent).toContain("主场");
    expect(candidateRow?.textContent).toContain("北城队");

    // 不在候选里的旧缺阵行编辑态也渲染、默认勾选，可手动取消
    const extraRow = () =>
      $$(".injury-match-row").find((row) => (row.textContent ?? "").includes("第 1 轮"));
    expect(extraRow()?.textContent).toContain("未开打");
    const extraBox = extraRow()!.querySelector("input") as HTMLInputElement;
    expect(extraBox.checked).toBe(true);
    click(extraBox);
    await flush();
    expect((extraRow()!.querySelector("input") as HTMLInputElement).checked).toBe(false);

    // 改成该天数池内的伤名，避免被「伤名不在池里」拦下（旧伤名只作为回填项保留）
    const nameSelect = $("#injury-name") as HTMLSelectElement;
    const option = [...nameSelect.options].find((item) => item.value === "脑震荡");
    expect(option).toBeTruthy();
    setValue(nameSelect, option!.value);
    await flush();

    click(buttonByText("保存登记"));
    await flush();
    const put = calls.find((c) => c.method === "PUT" && c.url.endsWith("/api/admin/injuries/1"));
    expect(((put?.body ?? {}) as { missMatchIds?: number[] }).missMatchIds).toEqual([902]);
  });

  it("改名未转会：抽屉头部保留受伤时快照，不出现现队提示", async () => {
    // 展示队 id 与受伤队 id 相同，只是球队改名；不是转会，不能提示「现队」。
    const renamed = injury({
      id: 1,
      state: "active",
      stateReason: "before_return",
      displayTeamId: 10,
      displayTeamName: "东城联新名",
      displayTeamLogoUrl: "/api/media/team/10.png",
      misses: [miss({ matchId: 902, status: "pending", kickoffWeek: 3, kickoffDay: 2 })],
    });
    list = [renamed];

    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    expect(text(".injury-drawer-title")).toContain("东城联");
    expect(text(".injury-drawer-title")).not.toContain("东城联新名");
    expect(has(".injury-current-team")).toBe(false);
  });

  it("手动登记转会后：候选来自受伤队，主客/对手也按受伤队判定", async () => {
    // 手动登记的候选来源是受伤队（东城联），不会随转会切到展示队（南港FC）
    const manualMoved = injury({
      id: 3,
      state: "active",
      stateReason: "before_return",
      autoExpand: false,
      displayTeamId: 11,
      displayTeamName: "南港FC",
      displayTeamLogoUrl: "/api/media/team/11.png",
      misses: [],
    });
    list = [manualMoved];
    candidates = [
      candidate({
        matchId: 800,
        round: 2,
        homeTeamId: 10,
        awayTeamId: 12,
        homeTeamName: "东城联",
        awayTeamName: "西城队",
      }),
    ];

    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    expect(calls.some((c) => c.url.includes("/candidates?injuryId=3"))).toBe(true);
    expect(text(".injury-drawer-title")).toContain("东城联");
    expect(text(".injury-current-team")).toContain("现队：南港FC");

    // 800 是东城联主场：按受伤队判定才不会全判成客场/vs 本队
    const row = $$(".injury-match-row").find((item) =>
      (item.textContent ?? "").includes("第 2 轮"),
    );
    expect(row?.textContent).toContain("主场");
    expect(row?.textContent).toContain("西城队");
    expect(row?.textContent).not.toContain("东城联");
  });

  it("只读抽屉也展示不在候选里的缺阵行，勾选禁用不参与自动勾选", async () => {
    list = [
      injury({
        id: 1,
        state: "healed",
        stateReason: "healed_manual",
        healedAt: "2026-12-04T03:20:00.000Z",
        healedSource: "manual",
        displayTeamId: 11,
        displayTeamName: "南港FC",
        displayTeamLogoUrl: "/api/media/team/11.png",
        misses: [
          miss({ matchId: 810, status: "finished", round: 1, kickoffWeek: 1, kickoffDay: 1 }),
        ],
      }),
    ];
    candidates = [];

    await mountPage();
    click(buttonByText("已伤愈"));
    await flush();
    click(buttonByText("查看登记"));
    await flush();

    expect(text(".injury-drawer-title")).toContain("东城联");
    expect(text(".injury-drawer-title")).not.toContain("南港FC");
    expect(text(".injury-current-team")).toContain("现队：南港FC");
    const row = $$(".injury-match-row").find((item) => (item.textContent ?? "").includes("第 1 轮"));
    expect(row?.textContent).toContain("已完赛");
    const box = row!.querySelector("input") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
  });

  it("复出日按 R = D + N + 1 现算；旧服务端按 windowVersion 反推 D", async () => {
    // 候选里没有受伤场，也没有 roll 日历 → 走 return_day 反推分支
    candidates = [candidate({ matchId: 901, dayIndex: 5, kickoffWeek: 1, kickoffDay: 5 })];
    list = [healedInjury()];
    await mountPage();
    click(buttonByText("已伤愈"));
    await flush();
    click(buttonByText("查看登记"));
    await flush();
    // windowVersion=2：D = 8 - 7 - 1 = 0，R = 0 + 7 + 1 = 8 → 第 2 周 周二
    expect(text(".injury-roll-meta")).toContain("预计第 2 周 周二复出");
  });

  it("服务端给了 injuryDay 时优先用它，不被旧窗口口径反推覆盖", async () => {
    configOverride = { ...config, windowVersion: 1 };
    candidates = [candidate({ matchId: 901, dayIndex: 5, kickoffWeek: 1, kickoffDay: 5 })];
    // 旧服务端 returnDay=8 会反推 D=1（R=9 周三），但 injuryDay=0 必须胜出（R=8 周二）
    list = [injury({ id: 2, teamId: 20, outDays: 7, returnDay: 8, injuryDay: 0, misses: [miss({ matchId: 903, status: "finished", kickoffWeek: 1, kickoffDay: 1 })] })];
    await mountPage();
    click(buttonByText("已伤愈"));
    await flush();
    click(buttonByText("查看登记"));
    await flush();
    expect(text(".injury-roll-meta")).toContain("预计第 2 周 周二复出");
  });

  it("抽取伤病：请求中显示抽取中…，成功后回填天数/伤名/复出与自动勾选", async () => {
    deferRoll = true;
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();

    click(buttonByText("抽取伤病"));
    const rolling = buttonByText("抽取中…");
    expect(rolling.disabled).toBe(true);

    await act(async () => {
      resolveRoll?.(json(rollResponse));
    });
    await flush();

    expect($(".injury-drawer .injury-event-line").textContent).toContain("vs 南港FC");
    expect($(".injury-drawer .injury-event-line").textContent).toContain("第 67 分钟");
    expect(($("#injury-days") as HTMLInputElement).value).toBe("14");
    expect(($("#injury-name") as HTMLSelectElement).value).toBe("腿筋拉伤");
    expect(text(".injury-roll-meta")).toMatch(/预计第 \d+ 周 周[一二三四五六日]复出/);
    expect($(".injury-seg .active").textContent).toBe("自动展开");
    expect($(".injury-foot-note").textContent).toBe("自动展开 · 14 天 · 2 场");
    expect(bodyText()).toContain("已按 14 天自动勾选");
    // mockup:854 口径：未开打只数 pending，已完赛单独成段
    expect(text(".injury-mode-summary")).toBe("已选 2 场 · 1 未开打 · 1 已完赛");
  });

  it("抽取降级且无法自动展开：保留天数伤名，提示 fallback，切手动且不勾选", async () => {
    rollResponse = {
      ...rollResponse,
      fallback: true,
      calendar: null,
      autoEligible: false,
      reason: "kickoff_missing",
      misses: [],
    };
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();
    click(buttonByText("抽取伤病"));
    await flush();

    expect($(".injury-drawer .injury-event-line").textContent).toContain("vs 南港FC");
    expect($(".injury-drawer .injury-event-line").textContent).toContain("第 67 分钟");
    expect(($("#injury-days") as HTMLInputElement).value).toBe("14");
    expect(($("#injury-name") as HTMLSelectElement).value).toBe("腿筋拉伤");
    expect(bodyText()).toContain("random.org 不可用，已用本地随机。");
    expect(bodyText()).toContain("该事件比赛缺少开球时间，无法自动展开；请手动勾选。");
    expect($(".injury-seg .active").textContent).toBe("手动勾选");
    expect($$(".injury-match-row input[type=checkbox]:checked").length).toBe(0);
  });

  it("切换到手动后逐场勾选并标出手动勾选，保存只传手动场次", async () => {
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();

    click(buttonByText("手动填写"));
    await flush();
    expect(bodyText()).toContain("已改手动；保存后不再随赛历重算。");
    expect($(".injury-seg .active").textContent).toBe("手动勾选");
    expect($(".injury-foot-note").textContent).toBe("手动勾选 · — 天 · 0 场");

    const boxes = $$(".injury-match-row input[type=checkbox]");
    expect(boxes.length).toBeGreaterThan(0);
    click(boxes[0]);
    await flush();
    expect($(".injury-match-source").textContent).toBe("手动勾选");
    expect($(".injury-foot-note").textContent).toBe("手动勾选 · — 天 · 1 场");
  });

  it("切回自动需确认：取消保持手动，确认后切回自动", async () => {
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();
    click(buttonByText("手动填写"));
    await flush();
    expect($(".injury-seg .active").textContent).toBe("手动勾选");

    click(buttonByText("自动展开"));
    await flush();
    expect(confirmMessage()).toBe("切回自动会按当前天数重算缺阵场次，替换现有勾选。继续？");
    expect(dialogButton("确认").className).not.toContain("btn-danger");
    expect(dialogButton("确认").className).toContain("btn-primary");
    await clickDialogButton("取消");
    expect(has(".feedback-confirm-dialog")).toBe(false);
    expect($(".injury-seg .active").textContent).toBe("手动勾选");

    click(buttonByText("自动展开"));
    await flush();
    await clickDialogButton("确认");
    expect($(".injury-seg .active").textContent).toBe("自动展开");
  });

  it("保存校验：天数为空禁用保存，未选伤名报错，成功后 POST 自动模式不带 missMatchIds", async () => {
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();

    expect(buttonByText("保存登记").disabled).toBe(true);
    expect(bodyText()).toContain("先填伤停天数，再选伤名。");

    setValue($("#injury-days") as HTMLInputElement, "14");
    await flush();
    expect(buttonByText("保存登记").disabled).toBe(false);
    expect(bodyText()).not.toContain("先填伤停天数，再选伤名。");

    click(buttonByText("保存登记"));
    await flush();
    expect(bodyText()).toContain("请选择伤名后再保存。");

    const nameSelect = $("#injury-name") as HTMLSelectElement;
    const option = [...nameSelect.options].find((item) => item.value !== "");
    expect(option).toBeTruthy();
    setValue(nameSelect, option!.value);
    await flush();

    click(buttonByText("保存登记"));
    await flush();

    const post = calls.find(
      (call) => call.method === "POST" && /\/api\/admin\/injuries$/.test(call.url),
    );
    expect(post).toBeTruthy();
    const body = post!.body as Record<string, unknown>;
    expect(body.eventId).toBe(900);
    expect(body.playerId).toBe(100);
    expect(body.outDays).toBe(14);
    expect(body.injuryName).toBe(option!.value);
    expect(body.autoExpand).toBe(true);
    expect("missMatchIds" in body).toBe(false);

    expect(has(".injury-drawer")).toBe(false);
    expect(latestInfoToast()).toBe("已创建伤停登记");
  });

  it("天数输入按 /config 上限 clamp，手动提示用琥珀 alert 而非 info", async () => {
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();

    setValue($("#injury-days") as HTMLInputElement, "84");
    await flush();
    expect(($("#injury-days") as HTMLInputElement).value).toBe("53");

    click(buttonByText("手动填写"));
    await flush();
    const hint = $$(".injury-alert").find((node) => (node.textContent ?? "").includes("已改手动"));
    expect(hint).toBeTruthy();
    expect(hint!.classList.contains("injury-alert-info")).toBe(false);
  });

  it("抽取失败保留已填天数并显示错误", async () => {
    rollFailure = json({ message: "random.org 请求失败", code: "random_source_unavailable" }, false, 503);
    await mountPage();
    click(buttonByText("建立登记"));
    await flush();
    setValue($("#injury-days") as HTMLInputElement, "10");
    await flush();

    click(buttonByText("抽取伤病"));
    await flush();
    expect(($("#injury-days") as HTMLInputElement).value).toBe("10");
    expect($(".injury-field-error").textContent).toContain("random.org 请求失败");
  });

  it("重算先弹 diff（标签在左），确认后 POST 成功并 toast", async () => {
    list = [
      injury({
        id: 1,
        misses: [
          miss({ matchId: 901, status: "finished", kickoffWeek: 2, kickoffDay: 2 }),
          miss({ matchId: 903, status: "pending", kickoffWeek: 3, kickoffDay: 6 }),
        ],
        recoverPercent: 0,
      }),
    ];
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    click(buttonByText("按当前赛历重算"));
    await flush();
    // 重算确认框已迁入统一 Modal（Portal 到 body），用 document 查询
    const modal = document.querySelector<HTMLElement>(".injury-modal")!;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain(
      "只替换未开打/进行中的自动场次；自动伤愈可能被撤销或写入，不改伤停天数。",
    );
    expect(modal.textContent).toContain("新增 2 场，移除 1 场");
    expect(modal.textContent).toContain("已开打的场次会保留，不参与增删。");
    expect(modal.textContent).toContain("1 场已开打/已完赛，未按计划写入。");
    const row = modal.querySelector<HTMLElement>(".injury-diff-row")!;
    expect(row.children[0].tagName).toBe("SPAN");
    expect(row.children[1].textContent).toBe("新增");
    const dry = calls.find((call) => /\/injuries\/1\/recalc$/.test(call.url));
    expect(dry?.body).toEqual({ dryRun: true });

    const confirmBtn = [...modal.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => (b.textContent ?? "").trim() === "确认重算",
    )!;
    click(confirmBtn);
    await flush();
    const posts = calls.filter((call) => call.method === "POST" && /\/injuries\/1\/recalc$/.test(call.url));
    expect(posts).toHaveLength(2);
    expect(posts[1].body).toEqual({});
    expect(document.querySelector<HTMLElement>(".injury-modal")!.textContent).toContain(
      "新增 1 场，移除 1 场",
    );
    expect(latestInfoToast()).toBe("已按当前赛历重算：新增 1 场，移除 1 场");
  });

  it("重算请求失败以错误 toast 呈现，不打开 diff 弹层", async () => {
    recalcFailure = json({ message: "自动登记状态异常" }, false, 400);
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    click(buttonByText("按当前赛历重算"));
    await flush();
    expect(has(".injury-modal")).toBe(false);
    expect(errorToastTexts()).toContain("自动登记状态异常");
    expect(infoToastTexts()).toEqual([]);
  });

  it("撤销走危险确认：取消不发 DELETE，确认后 DELETE、关闭并 toast", async () => {
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    click(buttonByText("撤销"));
    await flush();
    expect(confirmMessage()).toBe("撤销后不再计入伤停统计，确定撤销这条登记？");
    expect(dialogButton("确认").className).toContain("btn-danger");
    await clickDialogButton("取消");
    expect(has(".feedback-confirm-dialog")).toBe(false);
    expect(has(".injury-drawer")).toBe(true);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);

    click(buttonByText("撤销"));
    await flush();
    await clickDialogButton("确认");
    expect(calls.some((call) => call.method === "DELETE" && /\/api\/admin\/injuries\/1$/.test(call.url))).toBe(true);
    expect(has(".injury-drawer")).toBe(false);
    expect(latestInfoToast()).toBe("已撤销伤停登记");
  });

  it("关闭抽屉后焦点回到触发按钮", async () => {
    await mountPage();
    const trigger = buttonByText("编辑登记");
    trigger.focus();
    click(trigger);
    await flush();
    click(buttonByText("取消"));
    await flush();
    expect(document.activeElement).toBe(trigger);
  });

  it("选择事件打开抽屉（选择器关闭与抽屉打开同一次提交）：关闭抽屉后焦点回到「新建伤停登记」", async () => {
    await mountPage();
    const opener = $(".injury-primary") as HTMLButtonElement;
    opener.focus();
    click(opener);
    await flush();
    expect(has(".injury-picker")).toBe(true);
    expect(document.activeElement).toBe(document.querySelector(".injury-picker"));

    const pickerItem = $(".injury-picker-item") as HTMLButtonElement;
    expect(pickerItem).toBeTruthy();
    click(pickerItem);
    await flush();
    expect(has(".injury-picker")).toBe(false);
    expect(has(".injury-drawer")).toBe(true);
    expect(document.activeElement).toBe(document.querySelector(".injury-drawer-title"));

    click(buttonByText("取消"));
    await flush();
    expect(has(".injury-drawer")).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it("抽屉迁入统一 Modal：Portal 渲染、dialog 语义指向标题 h2，初始焦点在标题，host 无残留", async () => {
    await mountPage();
    const trigger = buttonByText("编辑登记");
    trigger.focus();
    click(trigger);
    await flush();

    const dialog = document.querySelector<HTMLElement>(".injury-drawer");
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    const titleId = dialog!.getAttribute("aria-labelledby");
    expect(titleId).toBeTruthy();
    const title = document.getElementById(titleId!);
    expect(title?.tagName).toBe("H2");
    expect(title?.classList.contains("injury-drawer-title")).toBe(true);
    expect(dialog!.contains(title!)).toBe(true);
    // 初始焦点落在标题 h2（tabIndex=-1），而不是面板或首个按钮
    expect(document.activeElement).toBe(title);

    const wrap = document.querySelector<HTMLElement>(".injury-drawer-wrap");
    expect(wrap).not.toBeNull();
    expect(wrap!.contains(dialog!)).toBe(true);
    expect(wrap!.contains(document.querySelector(".injury-overlay")!)).toBe(true);
    expect(document.body.contains(wrap!)).toBe(true);
    // Portal 到 body：根容器 / host 内不残留抽屉层
    expect(host!.querySelector(".injury-drawer-wrap")).toBeNull();
    expect(host!.querySelector(".injury-drawer")).toBeNull();
  });

  it("Esc 与遮罩 mousedown 经 Modal 触发 requestClose；dirty 时按 confirm 决定去留", async () => {
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    const dialog = document.querySelector<HTMLElement>(".injury-drawer")!;
    // 面板内 mousedown 不关闭
    act(() => {
      dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(has(".injury-drawer")).toBe(true);

    // Esc 关闭（未 dirty）
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(has(".injury-drawer")).toBe(false);
    expect(document.querySelector(".injury-drawer-wrap")).toBeNull();
    expect(document.querySelector(".injury-overlay")).toBeNull();

    // 遮罩 mousedown 关闭
    click(buttonByText("编辑登记"));
    await flush();
    const overlay = document.querySelector<HTMLElement>(".injury-overlay")!;
    act(() => {
      overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    });
    await flush();
    expect(has(".injury-drawer")).toBe(false);

    // dirty：确认框取消留在抽屉，确认才关闭（danger 确认按钮）
    click(buttonByText("编辑登记"));
    await flush();
    setValue($("#injury-note") as HTMLInputElement, "训练中受伤");
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await flush();
    expect(confirmMessage()).toBe("有未保存的修改，确定关闭吗？");
    expect(dialogButton("确认").className).toContain("btn-danger");
    await clickDialogButton("取消");
    expect(has(".feedback-confirm-dialog")).toBe(false);
    expect(has(".injury-drawer")).toBe(true);

    const overlayDirty = document.querySelector<HTMLElement>(".injury-overlay")!;
    act(() => {
      overlayDirty.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    await flush();
    expect(confirmMessage()).toBe("有未保存的修改，确定关闭吗？");
    await clickDialogButton("确认");
    expect(has(".injury-drawer")).toBe(false);
  });

  it("Tab 焦点环保持：末元素 Tab 回首个可聚焦，Shift+Tab 反向回绕", async () => {
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    const dialog = document.querySelector<HTMLElement>(".injury-drawer")!;
    const focusables = [
      ...dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ];
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    expect(first.getAttribute("aria-label")).toBe("关闭");
    expect((last.textContent ?? "").trim()).toBe("保存登记");

    last.focus();
    const forward = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => {
      last.dispatchEvent(forward);
    });
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    const backward = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
      shiftKey: true,
    });
    act(() => {
      first.dispatchEvent(backward);
    });
    expect(backward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    // 焦点在标题 h2（tabIndex=-1，不在环内）时 Tab 回落到首个可聚焦
    const title = document.getElementById(dialog.getAttribute("aria-labelledby")!)!;
    title.focus();
    const fromTitle = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    act(() => {
      title.dispatchEvent(fromTitle);
    });
    expect(fromTitle.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it("保存中（busy）Esc、遮罩与取消都不关闭；请求完成后按结果关闭", async () => {
    deferWrite = true;
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    // 旧伤名「脚踝扭伤」不在当前池里，先换成池内伤名，确保保存请求真正发出
    const nameSelect = $("#injury-name") as HTMLSelectElement;
    const option = [...nameSelect.options].find((item) => item.value === "脑震荡");
    expect(option).toBeTruthy();
    setValue(nameSelect, option!.value);
    await flush();

    click(buttonByText("保存登记"));
    await flush();

    expect(buttonByText("保存中…").disabled).toBe(true);
    expect(buttonByText("取消").disabled).toBe(true);
    expect(buttonByText("撤销").disabled).toBe(true);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    const overlay = document.querySelector<HTMLElement>(".injury-overlay")!;
    act(() => {
      overlay.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    });
    click(buttonByText("取消"));
    await flush();
    expect(has(".injury-drawer")).toBe(true);

    await act(async () => {
      resolveWrite?.(json({ ok: true }));
    });
    await flush();
    expect(has(".injury-drawer")).toBe(false);
    expect(latestInfoToast()).toBe("已保存伤停登记");
  });

  it("KPI 待建点击闪一下面板并把焦点送到建立登记", async () => {
    await mountPage();
    click($(".injury-kpi-action"));
    const panel = $$(".injury-panel")[1];
    expect(panel.classList.contains("flash")).toBe(true);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    expect((document.activeElement?.textContent ?? "").replace(/\s+/g, "")).toContain("建立登记");
  });

  it("未保存时关闭要走确认，取消确认则留在抽屉", async () => {
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    setValue($("#injury-note") as HTMLInputElement, "训练中受伤");
    click(buttonByText("取消"));
    await flush();
    expect(confirmMessage()).toBe("有未保存的修改，确定关闭吗？");
    expect(dialogButton("确认").className).toContain("btn-danger");
    await clickDialogButton("取消");
    expect(has(".injury-drawer")).toBe(true);

    click(buttonByText("取消"));
    await flush();
    await clickDialogButton("确认");
    expect(has(".injury-drawer")).toBe(false);
  });

  it("awaiting_schedule 不计入伤停中 KPI，列表保留方式徽标并给出待排期原因", async () => {
    list = [
      injury({
        id: 1,
        state: "awaiting_schedule",
        stateReason: "awaiting_paused",
        autoHealPaused: true,
        misses: [miss({ matchId: 902, status: "pending", kickoffWeek: 3, kickoffDay: 2 })],
        windowBacklog: { liveMatchIds: [], finishedMatchIds: [] },
      }),
    ];
    await mountPage();

    expect(text(".injury-kpi")).toContain("伤停中0");
    expect(text(".injury-state-note")).toBe("待排期（已暂停）");
    expect($(".injury-state-note").title).toBe("已暂停自动伤愈；重算或保存自动模式后恢复。");
    expect(text(".injury-cell-mode")).toContain("自动展开");
    expect(text(".injury-cell-mode")).not.toContain("已伤愈");
    expect(buttonByText("编辑登记")).toBeTruthy();
  });

  it("awaiting_live + windowBacklog：方式列给未记录徽标、进行中用警示色，0 场进度显示 —", async () => {
    list = [
      injury({
        id: 1,
        state: "awaiting_schedule",
        stateReason: "awaiting_live",
        outDays: null,
        returnDay: null,
        misses: [],
        windowBacklog: { liveMatchIds: [901], finishedMatchIds: [900, 903] },
      }),
    ];
    await mountPage();

    expect(text(".injury-cell-mode")).toContain("待补行（有进行中）");
    expect(text(".injury-cell-mode")).toContain("3 场未记录");
    expect($(".injury-backlog-badge").className).toContain("injury-backlog-live");
    expect($(".injury-backlog-badge").title).toBe("进行中 1 场 / 已完赛 2 场");
    expect(text(".injury-cell-progress")).toBe("—");
    expect(has(".injury-cell-progress .injury-progress")).toBe(false);
  });

  it("active 的遗留状态在方式列追加原因", async () => {
    list = [
      injury({
        id: 1,
        state: "active",
        stateReason: "legacy_no_return",
        outDays: null,
        returnDay: null,
        autoExpand: false,
      }),
    ];
    await mountPage();

    expect(text(".injury-state-note")).toBe("存量待回填");
  });

  it("manual_no_return 在抽屉提示可手动标记伤愈", async () => {
    list = [
      injury({
        id: 1,
        state: "active",
        stateReason: "manual_no_return",
        outDays: null,
        returnDay: null,
        autoExpand: false,
      }),
    ];
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    expect(bodyText()).toContain("无复出日，可手动标记伤愈。");
  });

  it("窗口外手工勾选写进进度 tooltip", async () => {
    list = [
      injury({
        id: 1,
        state: "active",
        stateReason: "before_return",
        injuryDay: 0,
        returnDay: 8,
        autoExpand: false,
        misses: [
          miss({
            matchId: 901,
            status: "finished",
            source: "manual",
            dayIndex: 20,
            kickoffWeek: 3,
            kickoffDay: 6,
          }),
        ],
      }),
    ];
    await mountPage();

    expect($(".injury-cell-progress").title).toBe("含 1 场窗口外手工勾选");
  });

  it("缺少 currentDay 的旧 DTO：本周复出退化为 0 人 · —，不猜周号", async () => {
    list = [injury({ id: 1, currentDay: undefined })];
    await mountPage();

    expect($$(".injury-kpi")[2].textContent).toContain("本周复出");
    expect($$(".injury-kpi")[2].textContent).toContain("0人 · —");
  });

  it("标记伤愈：先确认作废未开打缺阵（取消不请求），确认后 POST 空 body，toast 用响应 voidedCount", async () => {
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    click(buttonByText("标记伤愈"));
    await flush();
    expect(confirmMessage()).toBe("将作废 1 场未开打的缺阵记录（保留已开赛/已完赛）。继续？");
    expect(dialogButton("确认").className).not.toContain("btn-danger");
    await clickDialogButton("取消");
    expect(has(".injury-drawer")).toBe(true);
    expect(calls.some((call) => /\/heal$/.test(call.url))).toBe(false);

    click(buttonByText("标记伤愈"));
    await flush();
    await clickDialogButton("确认");
    await flush();

    const heal = calls.find((call) => /\/api\/admin\/injuries\/1\/heal$/.test(call.url));
    expect(heal?.method).toBe("POST");
    expect(heal?.body).toEqual({});
    expect(has(".injury-drawer")).toBe(false);
    expect(latestInfoToast()).toBe("已作废 1 场未开打的缺阵记录。");
  });

  it("只读已伤愈抽屉：展示伤愈摘要与冲突提示，撤销伤愈后 POST 并关闭", async () => {
    list = [
      injury({
        id: 2,
        teamId: 20,
        teamName: "北城队",
        playerId: 200,
        playerName: "周野",
        state: "healed",
        stateReason: "healed_manual",
        healedAt: "2026-12-05T08:00:00.000Z",
        healedSource: "manual",
        healConflict: { pendingMatchIds: [901], voidMatchIds: [902] },
        misses: [miss({ matchId: 903, status: "finished", kickoffWeek: 1, kickoffDay: 1 })],
      }),
    ];
    await mountPage();
    click(buttonByText("已伤愈"));
    await flush();
    click(buttonByText("查看登记"));
    await flush();

    expect($(".injury-healed-summary").textContent).toContain("手动伤愈 ·");
    expect(bodyText()).toContain(
      "窗口内仍有 1 场未开打/进行中且没有缺阵记录；已伤愈记录不会自动撤销，也不会自动补行。",
    );
    expect(bodyText()).toContain("还有 1 场未开打的缺阵记录未作废，请再次标记伤愈。");
    expect(has(".injury-recalc-trigger")).toBe(false);

    click(buttonByText("撤销伤愈"));
    await flush();
    expect(confirmMessage()).toBe("撤销伤愈后会重新按赛历显示伤停状态。继续？");
    expect(dialogButton("确认").className).not.toContain("btn-danger");
    await clickDialogButton("取消");
    expect(calls.some((call) => /\/unheal$/.test(call.url))).toBe(false);
    expect(has(".injury-drawer")).toBe(true);

    click(buttonByText("撤销伤愈"));
    await flush();
    await clickDialogButton("确认");
    await flush();
    const unheal = calls.find((call) => /\/api\/admin\/injuries\/2\/unheal$/.test(call.url));
    expect(unheal?.method).toBe("POST");
    expect(unheal?.body).toEqual({});
    expect(latestInfoToast()).toBe("已撤销伤愈");
    expect(has(".injury-drawer")).toBe(false);
  });

  it("补录已完赛场次：窗口提示 + 确认后 POST confirm:true", async () => {
    list = [
      injury({
        id: 1,
        state: "active",
        stateReason: "before_return",
        windowBacklog: { liveMatchIds: [], finishedMatchIds: [900] },
      }),
    ];
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    expect(bodyText()).toContain("窗口内还有 0 场进行中、1 场已完赛没有缺阵记录。");
    click(buttonByText("补录已完赛场次"));
    await flush();
    expect(confirmMessage()).toBe("只补窗口内还没有缺阵行的已完赛比赛，不改已冻结记录。继续？");
    expect(dialogButton("确认").className).not.toContain("btn-danger");
    await clickDialogButton("取消");
    expect(has(".injury-drawer")).toBe(true);
    expect(calls.some((call) => /\/backfill$/.test(call.url))).toBe(false);

    click(buttonByText("补录已完赛场次"));
    await flush();
    await clickDialogButton("确认");
    await flush();

    const backfill = calls.find((call) => /\/api\/admin\/injuries\/1\/backfill$/.test(call.url));
    expect(backfill?.method).toBe("POST");
    expect(backfill?.body).toEqual({ confirm: true });
    expect(latestInfoToast()).toBe("已补录已完赛场次");
  });

  it("有进行中未记录时重算入口改为立即重算，dryRun 弹窗含 backlog 说明", async () => {
    list = [
      injury({
        id: 1,
        state: "active",
        stateReason: "before_return",
        windowBacklog: { liveMatchIds: [902], finishedMatchIds: [] },
      }),
    ];
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    click(buttonByText("立即重算"));
    await flush();
    const modal = document.querySelector<HTMLElement>(".injury-modal")!;
    expect(modal).not.toBeNull();
    expect(modal.textContent).toContain("1 场进行中还没有缺阵记录，重算会补行并冻结。");
    const dry = calls.find((call) => /\/injuries\/1\/recalc$/.test(call.url));
    expect(dry?.body).toEqual({ dryRun: true });
  });

  it("旧 DTO 全完赛但无 state/healedAt：只读抽屉按存量结案，不给撤销伤愈", async () => {
    list = [
      injury({
        id: 3,
        state: undefined,
        stateReason: undefined,
        healedAt: null,
        healedSource: null,
        misses: [miss({ matchId: 903, status: "finished", kickoffWeek: 1, kickoffDay: 1 })],
      }),
    ];
    await mountPage();
    click(buttonByText("已伤愈"));
    await flush();
    click(buttonByText("查看登记"));
    await flush();

    expect($(".injury-healed-summary").textContent).toContain("存量结案");
    const legacy = buttonByText("存量结案");
    expect(legacy.disabled).toBe(true);
    expect(has(".injury-drawer-foot .injury-btn-danger")).toBe(false);
  });

  it("表格提供 ≤900 卡片化所需的 data-label 与单元格 class，样式含断点", async () => {
    await mountPage();

    const cells = $$(".injury-table tbody tr:first-child td");
    expect(cells.map((cell) => cell.className)).toEqual([
      "injury-cell-player",
      "injury-cell-injury",
      "injury-cell-out",
      "injury-cell-progress",
      "injury-cell-mode",
      "injury-cell-action",
    ]);
    expect(cells.slice(0, 5).map((cell) => cell.getAttribute("data-label"))).toEqual([
      "球员 / 球队",
      "伤情",
      "伤停",
      "缺阵进度",
      "方式",
    ]);

    const css = readFileSync("src/styles.css", "utf8");
    expect(css).toContain(".injury-table thead { display: none; }");
    expect(css).toContain(".injury-cell-action { grid-row: 4; grid-column: 1 / -1; }");
    expect(css).toContain(".injury-cell-mode { grid-row: 1; grid-column: 2;");
    expect(css).toContain(".injury-cell-injury { grid-row: 2; grid-column: 1; }");
    expect(css).toContain('.injury-table td[data-label="伤停"]::before { display: none; }');
    expect(css).toContain(".injury-cell-out { grid-row: 2; grid-column: 2;");
    expect(css).toContain(".injury-cell-progress { grid-row: 3; grid-column: 1 / -1; }");
    expect(css).toContain(".injury-drawer { width: 100%; }");
    expect(css).toContain(".injury-foot-actions");
  });

  it("抽屉滚动容器的直接子项不被 flex 压缩，长比赛列表可滚动", () => {
    const css = readFileSync("src/styles.css", "utf8");
    expect(css).toMatch(/\.injury-drawer-body\s*>\s*\*\s*\{[^}]*flex-shrink:\s*0;/);
    expect(css).toMatch(/\.injury-drawer-body\s*\{[^}]*overscroll-behavior:\s*contain;/);
  });
});

describe("伤停页 tab 与 URL 同步", () => {
  it("打开 /admin/injuries 时把默认 tab=active 补进 URL", async () => {
    await mountPage();
    expect(searchText()).toBe("?tab=active");
    expect($(".injury-tab.active").textContent).toBe("伤停中");
  });

  it("点击「全部」时把 tab=all 写进 URL", async () => {
    await mountPage();
    await clickAndFlush(buttonByText("全部"));
    expect(searchText()).toBe("?tab=all");
    expect($(".injury-tab.active").textContent).toBe("全部");
    expect($$(".injury-table tbody tr")).toHaveLength(2);
  });

  it("直接打开 /admin/injuries?tab=healed 落在已伤愈筛选", async () => {
    await mountPage("/admin/injuries?tab=healed");
    expect(searchText()).toBe("?tab=healed");
    expect($(".injury-tab.active").textContent).toBe("已伤愈");
    const rows = $$(".injury-table tbody tr");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("周野");
    expect(rows[0].classList.contains("injury-row-healed")).toBe(true);
  });

  it("点「重置」把筛选和 URL tab 一起恢复为 active", async () => {
    await mountPage("/admin/injuries?tab=healed");
    await clickAndFlush(buttonByText("重置"));
    expect(searchText()).toBe("?tab=active");
    expect($(".injury-tab.active").textContent).toBe("伤停中");
  });

  it("点 tab 走 push：默认补齐后点「全部」再后退回到 tab=active", async () => {
    await mountPage();
    expect(searchText()).toBe("?tab=active");
    await clickAndFlush(buttonByText("全部"));
    expect(searchText()).toBe("?tab=all");
    await goBack();
    // 点击若用 replace，后退是空操作：仍停在「全部」，两条断言都会挂
    expect($(".injury-tab.active").textContent).toBe("伤停中");
    expect(searchText()).toBe("?tab=active");
  });

  it("非法 tab 回退 active 并静默纠正 URL", async () => {
    await mountPage("/admin/injuries?tab=bogus");
    expect(searchText()).toBe("?tab=active");
    expect($(".injury-tab.active").textContent).toBe("伤停中");
  });
});
