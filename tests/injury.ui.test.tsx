// @vitest-environment jsdom
// 管理端伤停页：Copy Deck、单一筛选、待建清单、抽屉（roll / 手动 / 校验 / 只读）、响应式结构。
// 仓库未装 @testing-library，沿用 tests/assignSheet.ui.test.tsx 的手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { AdminInjuries } from "../src/pages/AdminInjuries";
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
let rollFailure: Response | null = null;

function json(data: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => data } as unknown as Response;
}

function standardHandler(call: Call): Response | Promise<Response> {
  if (call.url.includes("/candidates")) return json({ candidates });
  if (call.url.endsWith("/events")) return json({ events });
  if (call.url.endsWith("/config")) return json(config);
  if (call.url.endsWith("/roll")) {
    if (rollFailure) return rollFailure;
    if (deferRoll) {
      return new Promise<Response>((resolve) => {
        resolveRoll = resolve;
      });
    }
    return json(rollResponse);
  }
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
  rollFailure = null;
  vi.spyOn(window, "confirm").mockReturnValue(true);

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const config: InjuryConfigResp = {
  maxOutDays: 53,
  hardMaxOutDays: 84,
  durationPolicy: "two_stage_53",
  catalogVersion: 4,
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
    autoExpand: true,
    randomSource: "crypto",
    draw: null,
    ...over,
  };
}

function activeInjury(): InjuryStatusDTO {
  return injury({
    id: 1,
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
    playerId: 200,
    playerName: "周野",
    injuryName: "膝盖挫伤",
    outDays: 7,
    returnDay: 8,
    autoExpand: false,
    randomSource: null,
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

async function mountPage() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<AdminInjuries /> as ReactNode);
  });
  await flush();
}

function $(selector: string): HTMLElement {
  const node = host!.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`missing selector: ${selector}`);
  return node;
}

function $$(selector: string): HTMLElement[] {
  return [...host!.querySelectorAll<HTMLElement>(selector)];
}

function has(selector: string): boolean {
  return host!.querySelector(selector) != null;
}

function text(selector: string): string {
  return ($(selector).textContent ?? "").replace(/\s+/g, " ").trim();
}

function bodyText(): string {
  return (host!.textContent ?? "").replace(/\s+/g, " ");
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
    expect(text(".injury-event-line")).toContain("城市联赛 · 第 3 轮 vs 南港FC");
    expect(text(".injury-event-line")).toContain("第 67 分钟");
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
    expect($(".injury-toast").textContent).toContain("当前没有待建登记的伤病事件");
    expect(has(".injury-picker")).toBe(false);
    expect(has(".injury-drawer")).toBe(false);
  });

  it("编辑抽屉回填字段与 footer 摘要，只读抽屉只留关闭", async () => {
    await mountPage();

    click(buttonByText("编辑登记"));
    await flush();
    expect($(".injury-event-line").textContent).toContain("vs 南港FC");
    expect($(".injury-event-line").textContent).toContain("第 67 分钟");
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
    expect(bodyText()).not.toContain("撤销");
    expect(bodyText()).not.toContain("抽取伤病");
    expect(buttonByText("关闭")).toBeTruthy();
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

    expect($(".injury-event-line").textContent).toContain("vs 南港FC");
    expect($(".injury-event-line").textContent).toContain("第 67 分钟");
    expect(($("#injury-days") as HTMLInputElement).value).toBe("14");
    expect(($("#injury-name") as HTMLSelectElement).value).toBe("腿筋拉伤");
    expect(text(".injury-roll-meta")).toMatch(/预计第 \d+ 周 周[一二三四五六日]复出/);
    expect($(".injury-seg .active").textContent).toBe("自动展开");
    expect($(".injury-foot-note").textContent).toBe("自动展开 · 14 天 · 2 场");
    expect(bodyText()).toContain("已按 14 天自动勾选");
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

    expect($(".injury-event-line").textContent).toContain("vs 南港FC");
    expect($(".injury-event-line").textContent).toContain("第 67 分钟");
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
    expect($(".injury-toast").textContent).toBe("已创建伤停登记");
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
    expect($(".injury-modal").textContent).toContain("只替换缺阵场次，不改伤停天数。");
    const row = $(".injury-diff-row");
    expect(row.children[0].tagName).toBe("SPAN");
    expect(row.children[1].textContent).toBe("新增");

    click(buttonByText("确认重算"));
    await flush();
    expect(calls.some((call) => call.method === "POST" && /\/injuries\/1\/recalc$/.test(call.url))).toBe(true);
    expect($(".injury-toast").textContent).toBe("已按当前赛历重算");
  });

  it("撤销走确认，成功后 DELETE 并 toast", async () => {
    await mountPage();
    click(buttonByText("编辑登记"));
    await flush();

    click(buttonByText("撤销"));
    await flush();
    expect(window.confirm).toHaveBeenCalledWith("撤销后不再计入伤停统计，确定撤销这条登记？");
    expect(calls.some((call) => call.method === "DELETE" && /\/api\/admin\/injuries\/1$/.test(call.url))).toBe(true);
    expect(has(".injury-drawer")).toBe(false);
    expect($(".injury-toast").textContent).toBe("已撤销伤停登记");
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
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    click(buttonByText("取消"));
    await flush();
    expect(confirmSpy).toHaveBeenCalledWith("有未保存的修改，确定关闭吗？");
    expect(has(".injury-drawer")).toBe(true);

    confirmSpy.mockReturnValue(true);
    click(buttonByText("取消"));
    await flush();
    expect(has(".injury-drawer")).toBe(false);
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
});
