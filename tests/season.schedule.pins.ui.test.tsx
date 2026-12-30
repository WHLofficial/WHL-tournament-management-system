// @vitest-environment jsdom
// 赛季排期 · 钉子（P2）：宽屏总览 inspector 每行「钉住 / 取消钉住」，
// 弹层改 day/time（候选档位从该段池子来，没池子时回落 <input type="time">）。
// 夹具刻意让 201 缺 pool 键（旧响应）、202 空池子、211 有池子、212 换日、
// 213 池子只覆盖 day3、214 已公布、215 已越窗改期（override）；分别对应
// 时间输入 / 按钮置灰 / 档位下拉 / 换日重选 / 换日清空 / 锁定置灰 /
// 不可钉且解释禁用。placement 9007 落在 215 上（override=true）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import { SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
import { PinDialog } from "../src/pages/season/BoardView";
import { ApiError } from "../src/api";
import type { OverviewDto } from "../src/pages/season/data";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ApiOpts = { method?: string; body?: unknown };
let apiCalls: { path: string; method: string; body?: unknown }[] = [];
let root: Root | null = null;
let host: HTMLDivElement | null = null;
/** 钉住状态：PUT 后置 true、DELETE 后置 false；GET 总览按它回 pins */
let hasPin = false;
/** 模拟后端拒绝：409 直接抛（带 conflicts 时走 ApiError） */
let putError: Error | null = null;
/** 当前钉子的落点（默认钉 9001/201；锁定段用例改钉 9004/214） */
let pinMatchId = 9001;
let pinSegmentId = 201;
let pinDay = 2;
let pinTime = "18:00";
let pinNote: string | null = null;

function overviewFixture(): OverviewDto {
  return {
    season: { id: 1, name: "S9", weeks: 31 },
    counts: { segments: 6, matches: 6, scheduled: 6, unscheduled: 0, unmatched: 0, unplayable: 0 },
    segments: [
      {
        // 缺 pool 键（旧响应）：弹层回落时间输入，按钮保持可点
        id: 201,
        tournamentId: 13,
        tournamentName: "S9 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 1,
        leg: null,
        week: 1,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: null,
        hasOverride: false,
        matchCount: 2,
        scheduledCount: 2,
        playableCount: 2,
      },
      {
        // 空池子：没有可开球档位，钉住按钮置灰
        id: 202,
        tournamentId: 13,
        tournamentName: "S9 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 2,
        leg: null,
        week: 2,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: null,
        hasOverride: false,
        matchCount: 2,
        scheduledCount: 2,
        playableCount: 2,
        pool: {},
      },
      {
        // 带池子：弹层用档位下拉，不出现时间输入
        id: 211,
        tournamentId: 14,
        tournamentName: "S9 | 冠军杯",
        competition: "cup",
        stream: "group",
        round: 1,
        leg: null,
        week: 2,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: null,
        hasOverride: false,
        matchCount: 2,
        scheduledCount: 2,
        playableCount: 2,
        pool: { 2: [{ time: "18:00" }, { time: "21:00" }], 3: [{ time: "21:00" }] },
      },
      {
        // 带池子且当前落点不是首档：弹层预选落点时刻，切日回落当天首档
        id: 212,
        tournamentId: 14,
        tournamentName: "S9 | 冠军杯",
        competition: "cup",
        stream: "group",
        round: 2,
        leg: null,
        week: 2,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: null,
        hasOverride: false,
        matchCount: 1,
        scheduledCount: 1,
        playableCount: 1,
        pool: { 2: [{ time: "18:00" }, { time: "21:00" }], 3: [{ time: "19:00" }, { time: "22:00" }] },
      },
      {
        // 池子只在周三有档位，落点在周二：当天无档位时不能沿用落点时刻
        id: 213,
        tournamentId: 14,
        tournamentName: "S9 | 冠军杯",
        competition: "cup",
        stream: "group",
        round: 3,
        leg: null,
        week: 3,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: null,
        hasOverride: false,
        matchCount: 1,
        scheduledCount: 1,
        playableCount: 1,
        pool: { 3: [{ time: "20:00" }] },
      },
      {
        id: 214,
        tournamentId: 14,
        tournamentName: "S9 | 冠军杯",
        competition: "cup",
        stream: "elim",
        round: 2,
        leg: 1,
        week: 8,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: "2026-11-01T00:00:00Z",
        hasOverride: false,
        matchCount: 1,
        scheduledCount: 1,
        playableCount: 1,
      },
      {
        // 改期落位（override=true）：不能钉住、解释也不支持
        id: 215,
        tournamentId: 14,
        tournamentName: "S9 | 冠军杯",
        competition: "cup",
        stream: "group",
        round: 4,
        leg: null,
        week: 9,
        dayStart: 2,
        dayEnd: 3,
        lockedAt: null,
        hasOverride: true,
        matchCount: 1,
        scheduledCount: 1,
        playableCount: 1,
      },
    ],
    placements: [
      { matchId: 9001, segmentId: 201, week: 1, day: 2, time: "18:00", override: false, reason: null, homeTeamName: "红一", awayTeamName: "蓝二" },
      { matchId: 9002, segmentId: 202, week: 2, day: 2, time: "17:00", override: false, reason: null, homeTeamName: "红三", awayTeamName: "蓝四" },
      { matchId: 9003, segmentId: 211, week: 2, day: 2, time: "18:00", override: false, reason: null, homeTeamName: "红五", awayTeamName: "蓝六" },
      { matchId: 9004, segmentId: 214, week: 8, day: 2, time: "18:00", override: false, reason: null, homeTeamName: "红七", awayTeamName: "蓝八" },
      { matchId: 9005, segmentId: 212, week: 2, day: 2, time: "21:00", override: false, reason: null, homeTeamName: "红九", awayTeamName: "蓝十" },
      { matchId: 9006, segmentId: 213, week: 3, day: 2, time: "18:00", override: false, reason: null, homeTeamName: "红甲", awayTeamName: "蓝乙" },
      { matchId: 9007, segmentId: 215, week: 9, day: 2, time: "18:00", override: true, reason: "国家队比赛日改期", homeTeamName: "红丙", awayTeamName: "蓝丁" },
    ],
    unmatchedMatchIds: [],
    savedSegmentIds: [],
    violations: [],
    revisions: [],
    rules: [
      {
        competition: "all",
        minGapHours: 48,
        softGapHours: 64,
        reportGapHours: 72,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ],
    pins: hasPin
      ? [
          {
            matchId: pinMatchId,
            segmentId: pinSegmentId,
            day: pinDay,
            time: pinTime,
            note: pinNote,
            createdBy: 1,
            createdAt: "2026-11-20T00:00:00Z",
          },
        ]
      : [],
  };
}

/** 排法预览：A 有钉子、B 空数组、C 缺键（旧连接器），只验证备注文案 */
function previewFixture() {
  const metrics = { hard: 0, soft: 0, report: 0, minGapHours: 48, lateRatio: 0.5, maxConsecutiveLoad: 2 };
  return {
    ok: true,
    seasonId: 1,
    segmentIds: [201, 202, 211, 214, 215],
    totalSegments: 7,
    blockedSegmentIds: [],
    unplayableMatchIds: [],
    unplacedMatchIds: [],
    fixed: [],
    candidates: [
      { key: "A", seed: 42, steps: 2000, metrics, violations: [], unplacedMatchIds: [], hash: "a".repeat(64), pinnedMatchIds: [9001, 9002] },
      { key: "B", seed: 7961, steps: 2000, metrics, violations: [], unplacedMatchIds: [], hash: "b".repeat(64), pinnedMatchIds: [] },
      { key: "C", seed: 15880, steps: 2000, metrics, violations: [], unplacedMatchIds: [], hash: "c".repeat(64) },
    ],
  };
}

function unmountCurrent(): void {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  // 兜底清掉测试中断时残留的 Portal 层与滚动锁
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

async function mountPage(): Promise<void> {
  unmountCurrent();
  host = document.createElement("div");
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <FeedbackProvider>
        <MemoryRouter initialEntries={["/admin/seasons/1/schedule?view=board"]}>
          <Routes>
            <Route path="/admin/seasons/:seasonId/schedule" element={<SeasonSchedulePage />} />
          </Routes>
        </MemoryRouter>
      </FeedbackProvider>,
    );
  });
  await flush();
  await flush();
}

async function mountNode(node: ReactNode): Promise<void> {
  unmountCurrent();
  host = document.createElement("div");
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(node);
  });
  await flush();
}

/** 弹层迁入 Portal（document.body）后，用 document 查询 */
const dialog = (): HTMLElement | null => document.querySelector('[role="dialog"]');

async function pressEscape(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await flush();
}

async function backdropMouseDown(backdrop: Element): Promise<void> {
  await act(async () => {
    backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  });
  await flush();
}

function saveButton(): HTMLButtonElement {
  const found = [...dialog()!.querySelectorAll("button")].find(
    (b) => (b.textContent ?? "").trim() === "保存钉子",
  );
  if (!found) throw new Error("弹层里找不到按钮「保存钉子」");
  return found;
}

/** inspector 里某个场次的行（按 #matchId 定位） */
function rowOf(matchId: number): HTMLElement {
  const rows = [...host!.querySelectorAll<HTMLElement>(".match-row[data-match-id]")];
  const found = rows.find((r) => r.dataset.matchId === String(matchId));
  if (!found) throw new Error(`找不到 #${matchId} 的行：${rows.map((r) => r.textContent).join(" | ")}`);
  return found;
}

function rowButton(matchId: number, label: string): HTMLButtonElement {
  const found = [...rowOf(matchId).querySelectorAll("button")].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!found)
    throw new Error(
      `#${matchId} 行里找不到按钮「${label}」，当前有：${[...rowOf(matchId).querySelectorAll("button")]
        .map((b) => (b.textContent ?? "").trim())
        .join(" / ")}`,
    );
  return found;
}

/** 页面级按钮（顶栏），按文案定位 */
function pageButton(label: string): HTMLButtonElement {
  const found = [...host!.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`页面上找不到按钮「${label}」`);
  return found as HTMLButtonElement;
}

/** React 受控 input：绕过 value 的 patched setter，再派发 input 事件 */
async function typeInput(el: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

/** React 受控 select：同样绕过 patched setter，再派发 change */
async function selectOption(el: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  apiCalls = [];
  hasPin = false;
  putError = null;
  pinMatchId = 9001;
  pinSegmentId = 201;
  pinDay = 2;
  pinTime = "18:00";
  pinNote = null;
  apiMock.mockImplementation(async (path: string, opts?: ApiOpts) => {
    apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
    if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
    if (path === "/api/admin/seasons/1/schedule/preview" && opts?.method === "POST") return previewFixture();
    if (path === "/api/admin/seasons/1/schedule/pins/9001") {
      if (opts?.method === "PUT") {
        if (putError) throw putError;
        hasPin = true;
        return {
          pin: { matchId: 9001, segmentId: 201, day: 3, time: "19:30", note: null, createdBy: 1, createdAt: "2026-11-20T00:00:00Z" },
        };
      }
      if (opts?.method === "DELETE") {
        hasPin = false;
        return { ok: true };
      }
    }
    throw new Error(`意外的 api 调用：${path}`);
  });
});

afterEach(() => {
  unmountCurrent();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("赛季排期 · 钉子（宽屏总览 inspector）", () => {
  it("钉住：弹层选 day/time → PUT {segmentId,day,time}（无备注不带 note）→ 刷新后行内出「已钉住」", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    await click(rowButton(9001, "钉住"));

    const sheet = dialog()!;
    expect(sheet).not.toBeNull();
    expect(sheet.textContent).toContain("钉住 #9001");

    // 无池子：回落时间输入；改到周三后时间清空，避免沿用周二的旧值
    const daySelect = sheet.querySelector<HTMLSelectElement>('select[aria-label="钉子日期"]')!;
    expect([...daySelect.options].map((o) => o.value)).toEqual(["2", "3"]);
    // 日期文案走 weekdayCn（周一…周日），不是 D2/D3
    expect([...daySelect.options].map((o) => o.textContent)).toEqual(["周二", "周三"]);
    expect(sheet.querySelector<HTMLInputElement>('input[type="time"]')!.value).toBe("18:00");
    await selectOption(daySelect, "3");
    const timeInput = sheet.querySelector<HTMLInputElement>('input[type="time"]')!;
    expect(timeInput.step).toBe("60");
    expect(timeInput.value).toBe("");
    await typeInput(timeInput, "19:30");
    await click([...sheet.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存钉子")!);

    const put = apiCalls.find((c) => c.path.endsWith("/pins/9001") && c.method === "PUT");
    expect(put).toEqual({
      path: "/api/admin/seasons/1/schedule/pins/9001",
      method: "PUT",
      body: { segmentId: 201, day: 3, time: "19:30" },
    });
    // PUT 之后必须重拉总览（R55：徽标只认 pins）
    const putAt = apiCalls.findIndex((c) => c.method === "PUT");
    expect(apiCalls.slice(putAt + 1).some((c) => c.path === "/api/admin/seasons/1/schedule" && c.method === "GET")).toBe(true);

    expect(dialog()).toBeNull();
    expect(rowOf(9001).textContent).toContain("已钉住");
    expect(rowButton(9001, "取消钉住")).toBeTruthy();
  });

  it("已公布段：钉住按钮 disabled，title 指向「不能钉住」", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="214"]')!);
    const pin = rowButton(9004, "钉住");
    expect(pin.disabled).toBe(true);
    expect(pin.getAttribute("title")).toContain("已公布，不能钉住");
  });

  it("取消钉住：DELETE 后重拉总览，徽标随 pins 消失", async () => {
    hasPin = true;
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    expect(rowOf(9001).textContent).toContain("已钉住");

    await click(rowButton(9001, "取消钉住"));
    expect(apiCalls.find((c) => c.path.endsWith("/pins/9001"))).toEqual({
      path: "/api/admin/seasons/1/schedule/pins/9001",
      method: "DELETE",
      body: undefined,
    });
    expect(rowOf(9001).textContent).not.toContain("已钉住");
    expect(rowButton(9001, "钉住")).toBeTruthy();
  });

  it("PUT 409：弹层保持打开，并在弹层内显示服务端文案", async () => {
    putError = new Error("该轮次安排已公布，不能钉住");
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    await click(rowButton(9001, "钉住"));

    const sheet = dialog()!;
    await click([...sheet.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存钉子")!);

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("该轮次安排已公布，不能钉住");
    expect(apiCalls.some((c) => c.path.endsWith("/pins/9001") && c.method === "PUT")).toBe(true);
  });

  it("有池子：弹层用档位下拉（去重升序），不出现时间输入", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="211"]')!);
    await click(rowButton(9003, "钉住"));

    const sheet = dialog()!;
    expect(sheet.querySelector('input[type="time"]')).toBeNull();
    const timeSelect = sheet.querySelector<HTMLSelectElement>('select[aria-label="开球档位"]')!;
    expect([...timeSelect.options].map((o) => o.value)).toEqual(["18:00", "21:00"]);
    expect(timeSelect.value).toBe("18:00");
  });

  it("空池子：钉住按钮 disabled，title「该阶段没有可开球档位」", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="202"]')!);
    const pin = rowButton(9002, "钉住");
    expect(pin.disabled).toBe(true);
    expect(pin.getAttribute("title")).toBe("该阶段没有可开球档位");
  });

  it("已公布段：已钉住的场次「取消钉住」也置灰，title 指向不能取消", async () => {
    hasPin = true;
    pinMatchId = 9004;
    pinSegmentId = 214;
    pinDay = 2;
    pinTime = "18:00";
    await mountPage();
    await click(host!.querySelector('[data-seg="214"]')!);
    expect(rowOf(9004).textContent).toContain("已钉住");
    const unpin = rowButton(9004, "取消钉住");
    expect(unpin.disabled).toBe(true);
    expect(unpin.getAttribute("title")).toContain("已公布，不能取消钉子");
  });

  it("已钉住徽标：title 带周次/周几/时刻与备注", async () => {
    hasPin = true;
    pinNote = "踩场确认";
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    const badge = rowOf(9001).querySelector(".tag.pin")!;
    expect(badge.getAttribute("title")).toBe("第 1 周 · 周二 18:00 · 备注：踩场确认");
    // 非锁定段的「取消钉住」也带同一份 title（备注在 focusable 按钮上也可见）
    expect(rowButton(9001, "取消钉住").getAttribute("title")).toBe("第 1 周 · 周二 18:00 · 备注：踩场确认");
  });

  it("备注：填写后随 PUT 提交 note 字段", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    await click(rowButton(9001, "钉住"));

    const sheet = dialog()!;
    await typeInput(sheet.querySelector<HTMLInputElement>('input[aria-label="备注"]')!, "赛程组确认");
    await click([...sheet.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存钉子")!);

    const put = apiCalls.find((c) => c.method === "PUT")!;
    expect(put.body).toMatchObject({ segmentId: 201, day: 2, time: "18:00", note: "赛程组确认" });
  });

  it("池子档位：按当前落点预选（非首档）；切日回落当天首档，切回落点日恢复", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="212"]')!);
    await click(rowButton(9005, "钉住"));

    const sheet = dialog()!;
    const daySelect = sheet.querySelector<HTMLSelectElement>('select[aria-label="钉子日期"]')!;
    expect([...daySelect.options].map((o) => o.textContent)).toEqual(["周二", "周三"]);
    const timeSelect = sheet.querySelector<HTMLSelectElement>('select[aria-label="开球档位"]')!;
    // 落点 21:00 在当天池子里：预选 21:00，而不是首档 18:00
    expect(timeSelect.value).toBe("21:00");
    expect(saveButton().disabled).toBe(false);

    await selectOption(daySelect, "3");
    expect([...timeSelect.options].map((o) => o.value)).toEqual(["19:00", "22:00"]);
    expect(timeSelect.value).toBe("19:00");
    expect(saveButton().disabled).toBe(false);

    await selectOption(daySelect, "2");
    expect(timeSelect.value).toBe("21:00");
    expect(saveButton().disabled).toBe(false);
  });

  it("池子当天没档位：不沿用落点时刻，保存置灰；切到有档位的日恢复", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="213"]')!);
    await click(rowButton(9006, "钉住"));

    const sheet = dialog()!;
    const daySelect = sheet.querySelector<HTMLSelectElement>('select[aria-label="钉子日期"]')!;
    const timeSelect = sheet.querySelector<HTMLSelectElement>('select[aria-label="开球档位"]')!;
    // 周二没有档位：即使落点是周二 18:00 也留空，下拉只剩占位项，保存置灰
    expect(timeSelect.value).toBe("");
    expect([...timeSelect.options].map((o) => o.value)).toEqual([""]);
    expect(saveButton().disabled).toBe(true);

    await selectOption(daySelect, "3");
    expect(timeSelect.value).toBe("20:00");
    expect(saveButton().disabled).toBe(false);

    await selectOption(daySelect, "2");
    expect(timeSelect.value).toBe("");
    expect(saveButton().disabled).toBe(true);
  });

  it("改期行：不出现「钉住」按钮，显示「改期不可钉」，解释按钮置灰并带说明", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="215"]')!);

    const row = rowOf(9007);
    expect(row.textContent).toContain("改期不可钉");
    expect(
      [...row.querySelectorAll("button")].some((b) => (b.textContent ?? "").trim() === "钉住"),
    ).toBe(false);
    const explain = rowButton(9007, "解释");
    expect(explain.disabled).toBe(true);
    expect(explain.getAttribute("title")).toBe("改期场次按窗口落位解释，暂不支持");
  });

  it("改期行已有钉子：徽标改成「钉子未生效」，「取消钉住」仍可点", async () => {
    hasPin = true;
    pinMatchId = 9007;
    pinSegmentId = 215;
    await mountPage();
    await click(host!.querySelector('[data-seg="215"]')!);

    const row = rowOf(9007);
    const badge = [...row.querySelectorAll(".tag")].find((b) => b.textContent === "钉子未生效")!;
    expect(badge).toBeTruthy();
    // 改期行的钉子不参与求解：用中性徽标 + 解释 title，不能伪装成已钉住
    expect(badge.className).not.toContain("pin");
    expect(badge.getAttribute("title")).toBe("该场次已越窗改期，钉子不参与求解");
    expect(row.querySelector(".tag.pin")).toBeNull();
    expect(row.textContent).not.toContain("已钉住");
    expect(rowButton(9007, "取消钉住").disabled).toBe(false);
  });

  it("PUT 409 带 conflicts：弹层与 toast 都追加第一条冲突原因", async () => {
    putError = new ApiError("钉子冲突", 409, "pin_conflict", [
      {
        aMatchId: 9001,
        bMatchId: 0,
        segmentId: 201,
        day: 2,
        time: "18:00",
        reason: "capacity",
        message: "第 2 天 18:00 档超出容量 2/1",
      },
    ]);
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    await click(rowButton(9001, "钉住"));
    await click([...dialog()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存钉子")!);

    expect(dialog()!.textContent).toContain("钉子冲突：第 2 天 18:00 档超出容量 2/1");
    expect(document.querySelector(".toast-viewport .toast-item")?.textContent).toContain(
      "钉子冲突：第 2 天 18:00 档超出容量 2/1",
    );
  });

  it("候选排法备注：「已钉 N 场」只出现在有钉子的候选上（缺键也当 0）", async () => {
    await mountPage();
    await click(pageButton("生成新排法"));

    const cards = [...document.querySelectorAll(".cand")];
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain("已钉 2 场");
    expect(cards[1].textContent).not.toContain("已钉");
    expect(cards[2].textContent).not.toContain("已钉");
  });

  it("钉住弹层迁入统一 Modal：Portal/sp-page、aria-modal、遮罩不关闭、Esc 关闭并归还焦点", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="201"]')!);
    const trigger = rowButton(9001, "钉住");
    trigger.focus();
    await click(trigger);

    const sheet = document.querySelector<HTMLElement>(".pin-sheet")!;
    expect(sheet).toBeTruthy();
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(sheet.getAttribute("aria-label")).toBe("钉住 #9001");
    expect(sheet.classList.contains("season-sheet")).toBe(true);
    const layer = sheet.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(layer).toBeTruthy();
    expect(layer.classList.contains("sp-page")).toBe(true);
    expect(sheet.parentElement?.classList.contains("season-modal-backdrop")).toBe(true);
    expect(layer.parentElement).toBe(document.body);
    expect(sheet.closest("#root")).toBeNull();
    expect(host!.querySelector(".pin-sheet")).toBeNull();
    expect(document.activeElement).toBe(sheet);

    // closeOnBackdrop 默认 false：遮罩 mousedown 不关闭
    await backdropMouseDown(sheet.parentElement!);
    expect(document.querySelector(".pin-sheet")).toBeTruthy();

    // Esc 关闭，焦点归还触发按钮
    await pressEscape();
    expect(document.querySelector(".pin-sheet")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("PinDialog busy：Esc 不关闭、关闭按钮 disabled；非 busy Esc 关闭", async () => {
    const seg = overviewFixture().segments[0];
    const placement = overviewFixture().placements[0];
    const onClose = vi.fn();
    await mountNode(
      <PinDialog
        matchId={9001}
        seg={seg}
        placement={placement}
        busy
        error={null}
        onConfirm={() => {}}
        onClose={onClose}
      />,
    );

    const sheet = document.querySelector<HTMLElement>(".pin-sheet")!;
    expect(sheet).toBeTruthy();
    const closeBtn = sheet.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!;
    expect(closeBtn.disabled).toBe(true);
    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector(".pin-sheet")).toBeTruthy();

    // 非 busy：Esc 触发 onClose
    const onCloseIdle = vi.fn();
    await mountNode(
      <PinDialog
        matchId={9001}
        seg={seg}
        placement={placement}
        busy={false}
        error={null}
        onConfirm={() => {}}
        onClose={onCloseIdle}
      />,
    );
    await pressEscape();
    expect(onCloseIdle).toHaveBeenCalledTimes(1);
  });

  it("窄屏抽屉里打开钉住：钉子弹层叠在抽屉 Modal 之上，Esc 只关钉子层、抽屉保持打开", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query.includes("max-width: 1080px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    );
    await mountPage();
    await click(pageButton("开局 1–10"));
    const triggerTile = host!.querySelector<HTMLElement>('[data-seg="201"]')!;
    triggerTile.focus();
    await click(triggerTile);

    const drawer = document.querySelector<HTMLElement>(".seg-drawer")!;
    expect(drawer).toBeTruthy();
    expect(drawer.getAttribute("role")).toBe("dialog");
    const row = [...drawer.querySelectorAll<HTMLElement>(".match-row[data-match-id]")].find(
      (r) => r.dataset.matchId === "9001",
    )!;
    const pinBtn = [...row.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "钉住")!;
    pinBtn.focus();
    await click(pinBtn);

    const sheet = document.querySelector<HTMLElement>(".pin-sheet")!;
    expect(sheet).toBeTruthy();
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(sheet.getAttribute("aria-label")).toBe("钉住 #9001");
    expect(sheet.closest("#root")).toBeNull();
    const layers = [...document.querySelectorAll<HTMLElement>("[data-whl-modal-layer]")];
    expect(layers).toHaveLength(2);
    const pinLayer = sheet.closest<HTMLElement>("[data-whl-modal-layer]")!;
    const drawerLayer = drawer.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(pinLayer).not.toBe(drawerLayer);
    expect(layers[layers.length - 1]).toBe(pinLayer);
    // 栈顶是钉子弹层：背景 #root 与下层抽屉层 inert，顶层不 inert
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(true);
    expect(drawerLayer.hasAttribute("inert")).toBe(true);
    expect(pinLayer.hasAttribute("inert")).toBe(false);

    // Esc 只关钉子层，抽屉保持打开，焦点回到抽屉里的「钉住」触发按钮
    await pressEscape();
    expect(document.querySelector(".pin-sheet")).toBeNull();
    const stillOpen = document.querySelector<HTMLElement>(".seg-drawer");
    expect(stillOpen).toBeTruthy();
    expect(stillOpen!.getAttribute("role")).toBe("dialog");
    expect(drawerLayer.hasAttribute("inert")).toBe(false);
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(pinBtn);

    // 再按 Esc 关闭抽屉，焦点归还打开抽屉的段块触发按钮
    await pressEscape();
    expect(document.querySelector(".seg-drawer")).toBeNull();
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(triggerTile);
  });
});
