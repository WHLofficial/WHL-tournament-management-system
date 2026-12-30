// @vitest-environment jsdom
// 赛季排期一级页（/admin/seasons/:seasonId/schedule）：
//   赛历视图（默认工作台）：31 周卡墙、inline 详情、Esc 清选中；
//   宽屏总览：31 列矩阵 + 全季尺 + inspector + 三套排法 + 版本轨道 + 冲突弹层；
//   三态（骨架/错误重试/空态）、视图互切、深链下钻（High-1：跨赛事 14 号）、
//   旧 KickoffTab 的单段下钻与放行通道用例原样保留。
// 工具与 fixtures 从 tests/season.overview.ui.test.tsx 原样迁移（手搓 createRoot，仓库未装 @testing-library）。
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useSearchParams } from "react-router";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import { SeasonScheduleEntry, SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
import { boardMinWidth, BOARD_COL, BOARD_LANE_COL, BoardView, ProposalSheet } from "../src/pages/season/BoardView";
import { displayRoundOf, roundDisplayOf, segmentRoundDisplay, type OverviewDto, type PreviewDto } from "../src/pages/season/data";
import { buildLanes } from "../src/pages/season/CalendarView";
import KickoffTab from "../src/pages/KickoffTab";
import { TournamentManage } from "../src/pages/TournamentManage";
import type { TournamentDetailDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// —— 夹具：两个赛事（联赛 2 段 + 杯赛 2 段），一段绿、一段黄（待排）、一段红（硬冲突）、一段灰（锁定） ——
const DETAIL = {
  tournament: {
    id: 13,
    name: "S9 | 顶级联赛",
    description: null,
    format: "round_robin",
    status: "running",
    createdAt: "2026-11-01T00:00:00Z",
    entryCount: 8,
    coverUrl: null,
  },
  stages: [],
  groups: [],
  entries: [],
} as unknown as TournamentDetailDTO;

// TournamentManage 深链用例：路由是 /admin/t/14，详情按 14 号赛事给
const DETAIL14 = {
  ...DETAIL,
  tournament: { ...DETAIL.tournament, id: 14, name: "S9 | 冠军杯" },
} as unknown as TournamentDetailDTO;

function overviewFixture() {
  return {
    season: { id: 1, name: "S9", weeks: 31 },
    counts: { segments: 4, matches: 12, scheduled: 10, unscheduled: 2, unmatched: 1 },
    segments: [
      {
        id: 201,
        tournamentId: 13,
        tournamentName: "S9 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 1,
        leg: null,
        week: 1,
        dayStart: 6,
        dayEnd: 7,
        lockedAt: null,
        hasOverride: false,
        matchCount: 4,
        scheduledCount: 4,
        playableCount: 4,
      },
      {
        id: 202,
        tournamentId: 13,
        tournamentName: "S9 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 2,
        leg: null,
        week: 2,
        dayStart: 6,
        dayEnd: 7,
        lockedAt: null,
        hasOverride: false,
        matchCount: 4,
        scheduledCount: 2,
        playableCount: 4,
      },
      {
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
        matchCount: 4,
        scheduledCount: 4,
        playableCount: 4,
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
        matchCount: 2,
        scheduledCount: 2,
        playableCount: 2,
      },
      {
        // 单日段：块标签只显示轮号（无别名），垫「单日块」标签断言
        id: 230,
        tournamentId: 13,
        tournamentName: "S9 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 5,
        leg: null,
        week: 11,
        dayStart: 6,
        dayEnd: 6,
        lockedAt: null,
        hasOverride: false,
        matchCount: 2,
        scheduledCount: 1,
        playableCount: 2,
      },
    ],
    placements: [
      {
        matchId: 101,
        segmentId: 201,
        week: 1,
        day: 6,
        time: "17:30",
        override: false,
        reason: null,
        homeTeamName: "红一",
        awayTeamName: "蓝二",
      },
    ],
    unmatchedMatchIds: [157],
    savedSegmentIds: [202],
    violations: [
      { matchId: 141, level: "hard", reason: "队伍 1 间隔 40.0h < 48h", teamId: 1, segmentId: 211 },
      { matchId: 142, level: "soft", reason: "队伍 2 间隔 60.0h < 64h（非两连主）", teamId: 2, segmentId: 211 },
      { matchId: 105, level: "report", reason: "队伍 3 间隔 68.0h < 72h（备用报告）", teamId: 3, segmentId: 202 },
    ],
    revisions: [
      {
        id: 2,
        seasonId: 1,
        revision: 2,
        hash: "c".repeat(64),
        status: "published",
        lockedAt: "2026-11-19T09:00:00Z",
        createdBy: "管理员",
        createdAt: "2026-11-19T09:00:00Z",
        metrics: { segments: 4, matches: 12, scheduled: 10, unmatchedMatchIds: [], hard: 0, soft: 1 },
        note: null,
        assignmentCount: 10,
      },
      {
        id: 1,
        seasonId: 1,
        revision: 1,
        hash: "a".repeat(64),
        status: "committed",
        lockedAt: null,
        createdBy: "管理员",
        createdAt: "2026-11-18T09:00:00Z",
        metrics: { segments: 4, matches: 12, scheduled: 8, unmatchedMatchIds: [157], hard: 1, soft: 0 },
        note: "整季提交",
        assignmentCount: 8,
      },
    ],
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
  };
}

const HASH_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const HASH_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

function previewFixture() {
  return {
    ok: true,
    seasonId: 1,
    segmentIds: [201, 202, 211, 214],
    totalSegments: 4,
    blockedSegmentIds: [],
    unplayableMatchIds: [157],
    unplacedMatchIds: [],
    fixed: [
      { matchId: 101, segmentId: 201, week: 1, day: 6, time: "17:30" },
      { matchId: 153, segmentId: 214, week: 8, day: 3, time: "21:00" },
    ],
    candidates: [
      {
        key: "A",
        seed: 42,
        steps: 2000,
        metrics: { hard: 0, soft: 1, report: 2, minGapHours: 66.5, lateRatio: 0.5, maxConsecutiveLoad: 3 },
        violations: [],
        unplacedMatchIds: [],
        hash: HASH_A,
      },
      {
        key: "B",
        seed: 7961,
        steps: 2000,
        metrics: { hard: 0, soft: 2, report: 3, minGapHours: 64.0, lateRatio: 0.57, maxConsecutiveLoad: 3 },
        violations: [],
        unplacedMatchIds: [],
        hash: HASH_B,
      },
      {
        key: "C",
        seed: 15880,
        steps: 2000,
        metrics: { hard: 1, soft: 0, report: 1, minGapHours: 40.0, lateRatio: 0.44, maxConsecutiveLoad: 4 },
        violations: [
          { matchId: 141, level: "hard", reason: "队伍 1 间隔 40.0h < 48h", teamId: 1, segmentId: 211 },
        ],
        unplacedMatchIds: [],
        hash: "f".repeat(64),
      },
    ],
  };
}

function commitFixture() {
  return {
    ok: true,
    revision: {
      id: 9,
      seasonId: 1,
      revision: 3,
      hash: HASH_A,
      status: "committed",
      lockedAt: null,
      createdBy: "管理员",
      createdAt: "2026-11-19T12:00:00Z",
      metrics: { segments: 4, matches: 12, scheduled: 11, unmatchedMatchIds: [], hard: 0, soft: 0 },
      note: null,
      assignmentCount: 11,
    },
    applied: 10,
    violations: [],
  };
}

function restoreFixture() {
  return {
    ok: true,
    revision: {
      id: 10,
      seasonId: 1,
      revision: 4,
      hash: "a".repeat(64),
      status: "restored",
      lockedAt: null,
      createdBy: "管理员",
      createdAt: "2026-11-19T12:30:00Z",
      metrics: { segments: 4, matches: 12, scheduled: 8, unmatchedMatchIds: [157], hard: 1, soft: 0 },
      note: "回滚自版本 r1",
      assignmentCount: 8,
    },
    restoredMatchIds: [105, 106],
    skippedMatchIds: [101],
    violations: [],
  };
}

function publishFixture() {
  return { lockedSegmentIds: [211, 214], alreadyPublished: false };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let apiCalls: { path: string; method: string; body?: unknown }[] = [];

function unmountCurrent() {
  const r = root;
  if (r)
    act(() => {
      r.unmount();
    });
  root = null;
  host?.remove();
  host = null;
  // 兜底清掉测试中断时残留的 Portal 层与滚动锁
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
}

/** 弹层迁入 Portal（document.body）后，用 document 查询 */
function docQ<T extends Element = HTMLElement>(sel: string): T | null {
  return document.querySelector<T>(sel);
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<FeedbackProvider>{node}</FeedbackProvider>);
  });
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function text(): string {
  return document.body.textContent ?? "";
}

/** 全局反馈 toast（FeedbackProvider 经 ModalPortal 渲染） */
function toastText(): string {
  return [...document.querySelectorAll<HTMLElement>(".toast-viewport .toast-item")]
    .map((el) => el.textContent ?? "")
    .join("\n");
}

function buttons(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>("button")];
}

function button(label: string): HTMLButtonElement {
  const found = buttons().find((b) => (b.textContent ?? "").trim() === label);
  if (!found)
    throw new Error(
      `找不到按钮「${label}」，当前有：${buttons().map((b) => (b.textContent ?? "").trim()).join(" / ")}`,
    );
  return found;
}

// —— 一级页渲染：MemoryRouter + Routes 包住 SeasonSchedulePage 与 TournamentManage（深链用） ——
let lastSearch = "";
let lastPath = "";

function SearchProbe() {
  const [sp] = useSearchParams();
  const loc = useLocation();
  lastSearch = sp.toString();
  lastPath = loc.pathname;
  return null;
}

function mountPage(initial = "/admin/seasons/1/schedule") {
  lastSearch = "";
  lastPath = "";
  mount(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route
          path="/admin/seasons/:seasonId/schedule"
          element={
            <>
              <SeasonSchedulePage />
              <SearchProbe />
            </>
          }
        />
        <Route
          path="/admin/t/:id"
          element={
            <>
              <TournamentManage />
              <SearchProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

// 跨赛季切换探针：只在本组回归用例使用，避免给其他用例增加额外按钮。
function SeasonNav() {
  const navigate = useNavigate();
  return (
    <>
      <button
        id="nav-season-2"
        type="button"
        onClick={() => navigate("/admin/seasons/2/schedule?segment=401")}
      >
        去 S10
      </button>
      <button
        id="nav-season-1"
        type="button"
        onClick={() => navigate("/admin/seasons/1/schedule?segment=201")}
      >
        回 S9
      </button>
    </>
  );
}

function mountSwitchable(initial: string) {
  lastSearch = "";
  lastPath = "";
  mount(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route
          path="/admin/seasons/:seasonId/schedule"
          element={
            <>
              <SeasonSchedulePage />
              <SearchProbe />
              <SeasonNav />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

function overviewFixtureSeason2() {
  return {
    season: { id: 2, name: "S10", weeks: 31 },
    counts: { segments: 2, matches: 2, scheduled: 0, unscheduled: 2, unmatched: 0, unplayable: 0 },
    segments: [
      {
        id: 401,
        tournamentId: 15,
        tournamentName: "S10 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 1,
        leg: null,
        week: 1,
        dayStart: 6,
        dayEnd: 7,
        lockedAt: null,
        hasOverride: false,
        matchCount: 1,
        scheduledCount: 0,
        playableCount: 1,
      },
      {
        id: 402,
        tournamentId: 15,
        tournamentName: "S10 | 顶级联赛",
        competition: "top",
        stream: "league",
        round: 2,
        leg: null,
        week: 13,
        dayStart: 6,
        dayEnd: 7,
        lockedAt: null,
        hasOverride: false,
        matchCount: 1,
        scheduledCount: 0,
        playableCount: 1,
      },
    ],
    placements: [],
    unmatchedMatchIds: [],
    savedSegmentIds: [],
    violations: [],
    revisions: [],
    rules: [],
  };
}

beforeEach(() => {
  apiCalls = [];
  // 新页面不再调 /tournaments/:tid/windows（seasonId 来自路由）；
  // apiMock 默认只答 /api/admin/seasons/1/schedule*。
  apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
    apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
    if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
    if (path === "/api/admin/seasons/1/schedule/preview") return previewFixture();
    if (path === "/api/admin/seasons/1/schedule/commit") return commitFixture();
    if (path === "/api/admin/seasons/1/schedule/restore/1") return restoreFixture();
    if (path === "/api/admin/seasons/1/schedule/publish") return publishFixture();
    throw new Error(`意外的 api 调用：${path}`);
  });
});

afterEach(() => {
  unmountCurrent();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Modal 在 document 捕获阶段监听 Escape */
async function pressEscape() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await flush();
}

/** Modal 的遮罩只认主键 mousedown（click 不触发关闭） */
async function backdropMouseDown(backdrop: Element | null = docQ(".modal-backdrop")) {
  if (!backdrop) throw new Error("找不到遮罩 .modal-backdrop");
  await act(async () => {
    backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
  });
  await flush();
}

/** W 卡里的某个段块（按 gridColumn 定位） */
function calBlock(week: number, gridColumn: string): HTMLElement {
  const card = host!.querySelector(`#cal-week-${week}`)!;
  const found = [...card.querySelectorAll<HTMLElement>(".cal-block")].find(
    (b) => b.style.gridColumn === gridColumn,
  );
  if (!found) throw new Error(`W${week} 里找不到 gridColumn=${gridColumn} 的块`);
  return found;
}

describe("赛季排期页 · 重做工作台", () => {
  function tile(id: number): HTMLElement | null {
    return host!.querySelector<HTMLElement>(`.seg-tile[data-seg="${id}"]`);
  }
  function drawer(): HTMLElement | null {
    return docQ<HTMLElement>(".seg-drawer");
  }
  async function selectValue(el: HTMLSelectElement, value: string) {
    await act(async () => {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  }
  function confirmDialog(): HTMLElement {
    const dialog = docQ<HTMLElement>(".feedback-confirm-dialog");
    if (!dialog) throw new Error("确认弹层没有打开");
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    return dialog;
  }
  function confirmButton(label: string): HTMLButtonElement {
    const dialog = confirmDialog();
    const found = [...dialog.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button")].find(
      (b) => (b.textContent ?? "").trim() === label,
    );
    if (!found) throw new Error(`确认弹层里没有按钮「${label}」：${dialog.textContent}`);
    return found;
  }
  async function confirmModal() {
    await click(confirmButton("确认"));
  }
  async function setTextInput(el: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("默认工作台：31 周尺 + 默认中段 10 周 + 选中首选段抽屉 + 体检四格", async () => {
    mountPage();
    await flush();
    await flush();
    expect(host!.querySelectorAll(".week-btn")).toHaveLength(31);
    const rows = [...host!.querySelectorAll<HTMLElement>(".week-row")];
    expect(rows).toHaveLength(10);
    expect(rows[0].dataset.week).toBe("11");
    expect(rows[9].dataset.week).toBe("20");
    expect(tile(230)?.getAttribute("aria-pressed")).toBe("true");
    const d = drawer()!;
    expect(d).toBeTruthy();
    expect(d.querySelector("h2")?.textContent).toBe("S9 | 顶级联赛 · 联赛第 5 轮");
    expect(text()).toContain("待解决硬冲突");
    expect(text()).toContain("历史遗留");
    expect(text()).toContain("待赛 · 草稿");
  });

  it("周尺/范围/赛事筛选/视图切换：点第 1 周切到开局并选中早期段，筛选只留对应赛事，view 参数同步", async () => {
    mountPage();
    await flush();
    await flush();
    await click(host!.querySelectorAll(".week-btn")[0]!);
    expect(host!.querySelector("[role='tab'][aria-selected='true']")?.textContent).toContain("开局 1–10");
    expect(host!.querySelectorAll(".week-row")).toHaveLength(10);
    expect(host!.querySelector<HTMLElement>(".week-row")?.dataset.week).toBe("1");
    expect(tile(201)?.getAttribute("aria-pressed")).toBe("true");
    expect(drawer()!.querySelector("h2")?.textContent).toBe("S9 | 顶级联赛 · 联赛第 1 轮");
    expect(lastSearch).toContain("segment=201");

    const filter = host!.querySelector<HTMLSelectElement>(".field-select select")!;
    await selectValue(filter, "cup");
    expect(tile(201)).toBeNull();
    expect(tile(211)).toBeTruthy();
    expect(tile(214)).toBeTruthy();
    await selectValue(filter, "top");
    expect(tile(201)).toBeTruthy();
    expect(tile(211)).toBeNull();

    await selectValue(filter, "all");
    await click(button("宽屏总览"));
    expect(host!.querySelector(".board-grid")).toBeTruthy();
    expect(lastSearch).toContain("view=board");
    expect(tile(211)).toBeTruthy();
    await click(button("赛历"));
    expect(host!.querySelector(".board-grid")).toBeNull();
    expect(lastSearch).not.toContain("view=board");
  });

  it("抽屉场次与可读告警：队名/时刻直出，按段归集告警，已公布段只读", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("开局 1–10"));
    await click(tile(201)!);
    const row = host!.querySelector<HTMLElement>('.match-row[data-match-id="101"]')!;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain("红一");
    expect(row.textContent).toContain("蓝二");
    expect(row.textContent).toContain("17:30");
    expect(row.textContent).toContain("改期");

    await click(tile(211)!);
    const d = drawer()!;
    expect(d.textContent).toContain("2 条");
    expect(d.textContent).toContain("队伍 1 间隔 40.0h < 48h");
    expect(d.textContent).toContain("队伍 2 间隔 60.0h < 64h");
    expect(d.textContent).not.toContain("队伍 3 间隔"); // 105 属 202，不串段

    await click(tile(214)!);
    expect(drawer()!.textContent).toContain("已公布 · 锁定");
    expect(drawer()!.textContent).toContain("不能直接重排");
  });

  it("行内改期：只列该日可用档位，保存 PATCH kickoff 并刷新出 toast", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") {
        const base = overviewFixture();
        base.segments[0].pool = { 6: [{ time: "17:30" }, { time: "20:00" }], 7: [{ time: "18:00" }] };
        return base;
      }
      if (path === "/api/admin/tournaments/13/matches/101/kickoff") return { warnings: null };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    await click(button("开局 1–10"));
    await click(tile(201)!);
    const editBtn = [...host!.querySelectorAll<HTMLButtonElement>(".match-row[data-match-id='101'] .link-btn")].find(
      (b) => b.textContent?.trim() === "改期",
    )!;
    await click(editBtn);
    const daySel = host!.querySelector<HTMLSelectElement>('.edit-panel select[aria-label="日期"]')!;
    const timeSel = host!.querySelector<HTMLSelectElement>('.edit-panel select[aria-label="时刻"]')!;
    expect(daySel.value).toBe("6");
    expect(timeSel.value).toBe("17:30");
    await selectValue(daySel, "7");
    expect([...timeSel.options].map((o) => o.value)).toEqual(["18:00"]);
    expect(timeSel.value).toBe("18:00");
    await click(button("保存"));
    const patch = apiCalls.find((c) => c.path === "/api/admin/tournaments/13/matches/101/kickoff");
    expect(patch?.method).toBe("PATCH");
    expect(patch?.body).toEqual({ week: 1, day: 7, time: "18:00" });
    expect(apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule").length).toBeGreaterThanOrEqual(2);
    expect(toastText()).toContain("已改期到 周日 18:00");
  });

  it("生成新排法：三套候选、指标与策略说明；用这套 → 统一确认 → commit key/hash 并刷新", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("生成新排法"));
    await flush();
    const previewCall = apiCalls.find((c) => c.path.endsWith("/preview"));
    expect(previewCall?.body).toEqual({});
    const cards = [...document.querySelectorAll<HTMLElement>(".cand")];
    expect(cards).toHaveLength(3);
    expect(cards[0].textContent).toContain("排法 A");
    expect(cards[2].textContent).toContain("早场偏好策略");
    expect(cards[0].textContent).toContain("最小间隔");
    const radioC = cards[2].querySelector<HTMLInputElement>('input[type="radio"]')!;
    expect(radioC.disabled).toBe(true); // C 硬冲突不可选
    expect(cards[2].title).toContain("必须解决");
    expect(cards[2].querySelector(".form-err")?.textContent).toContain("必须解决");
    await click(cards[0].querySelector<HTMLInputElement>('input[type="radio"]')!);
    expect(button("用这套排法").disabled).toBe(false);
    await click(button("用这套排法"));
    // 统一确认弹层（全局 FeedbackProvider）
    expect(confirmDialog().textContent).toContain("把方案 A 写进赛程？已开赛的场不动。");
    expect(docQ(".modal.confirm")).toBeNull();
    await confirmModal();
    const commitCall = apiCalls.find((c) => c.path.endsWith("/commit"));
    expect(commitCall?.body).toEqual({ key: "A", hash: HASH_A });
    expect(toastText()).toContain("已应用方案 A");
  });

  it("公布：整季硬冲突时禁用；无硬冲突经统一确认后 POST publish 并刷新", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      if (path === "/api/admin/seasons/1/schedule") {
        return {
          ...base,
          violations: base.violations.filter((v) => v.level === "report"),
          revisions: [{ ...base.revisions[0], status: "committed" }, base.revisions[1]],
        };
      }
      if (path === "/api/admin/seasons/1/schedule/publish") return publishFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    const publishBtn = button("公布第 2 版");
    expect(publishBtn.disabled).toBe(false);
    await click(publishBtn);
    expect(confirmDialog().textContent).toContain("公布版本 r2 并锁定它覆盖的段？");
    await confirmModal();
    const call = apiCalls.find((c) => c.path.endsWith("/publish"));
    expect(call?.body).toEqual({ revision: 2 });
    expect(toastText()).toContain("已公布 r2");
  });

  it("版本恢复：danger 确认初始焦点在取消，取消不提交，确认后 POST restore 并出 toast", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("版本记录 2"));
    const restoreBtn = [...document.querySelectorAll<HTMLButtonElement>(".rev-list button")].find(
      (b) => b.title === "回滚到版本 r1",
    )!;
    expect(restoreBtn).toBeTruthy();
    restoreBtn.focus();
    await click(restoreBtn);

    const dialog = confirmDialog();
    expect(dialog.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "回滚到版本 r1？已开赛的场不动，锁定段时刻不同会被拒绝。",
    );
    expect(confirmButton("确认").classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(confirmButton("取消"));
    await click(confirmButton("取消"));
    expect(docQ(".feedback-confirm-dialog")).toBeNull();
    expect(apiCalls.some((c) => c.path.endsWith("/schedule/restore/1"))).toBe(false);
    expect(docQ(".modal")).toBeTruthy(); // 版本记录弹层仍在

    await click(restoreBtn);
    await confirmModal();
    const call = apiCalls.find((c) => c.path.endsWith("/schedule/restore/1"));
    expect(call?.method).toBe("POST");
    expect(toastText()).toContain("已回滚到 r1");
  });

  it("toast 经 Provider Portal 渲染在 #root 之外：Modal 打开使 #root inert 时仍可读，live region 持续挂载", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      if (path === "/api/admin/seasons/1/schedule") {
        return {
          ...base,
          violations: base.violations.filter((v) => v.level === "report"),
          revisions: [{ ...base.revisions[0], status: "committed" }, base.revisions[1]],
        };
      }
      if (path === "/api/admin/seasons/1/schedule/publish") return publishFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();

    const viewport = () => document.querySelector<HTMLElement>(".toast-viewport");
    const polite = () => document.querySelector<HTMLElement>('.toast-region[role="status"]');
    const assertive = () => document.querySelector<HTMLElement>('.toast-region[role="alert"]');
    const initial = viewport()!;
    expect(initial).toBeTruthy();
    // 两个 live region 常驻：info→polite(status)，error→assertive(alert)
    expect(polite()!.getAttribute("aria-live")).toBe("polite");
    expect(assertive()!.getAttribute("aria-live")).toBe("assertive");
    expect(toastText()).toBe("");
    expect(host!.contains(initial)).toBe(false);
    expect(initial.closest("#root")).toBeNull();
    expect(initial.parentElement?.hasAttribute("data-whl-portal")).toBe(true);
    // 全局反馈不依赖 .sp-page 作用域
    expect(initial.parentElement?.classList.contains("sp-page")).toBe(false);

    await click(button("公布第 2 版"));
    expect(host!.hasAttribute("inert")).toBe(true);
    expect(viewport()).toBe(initial);
    expect(viewport()!.closest("[inert]")).toBeNull();
    expect(host!.contains(viewport()!)).toBe(false);

    await confirmModal();
    expect(host!.hasAttribute("inert")).toBe(false);
    expect(toastText()).toContain("已公布 r2");
    expect(document.querySelector(".toast-viewport .toast-item")).toBeTruthy();
    expect(host!.contains(viewport()!)).toBe(false);
  });

  it("公布禁用：整季硬冲突时 disabled 且 title 给出原因", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      if (path === "/api/admin/seasons/1/schedule") {
        return { ...base, revisions: [{ ...base.revisions[0], status: "committed" }, base.revisions[1]] };
      }
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    const publishBtn = button("公布第 2 版");
    expect(publishBtn.disabled).toBe(true);
    expect(publishBtn.title).toContain("还有 1 处时间冲突没解决");
  });

  it("历史遗留（legacy）只展示不阻塞：健康条单列、明细弹层可查、公布可按", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      if (path === "/api/admin/seasons/1/schedule") {
        return {
          ...base,
          violations: [{ ...base.violations[0], legacy: true }],
          revisions: [{ ...base.revisions[0], status: "committed" }, base.revisions[1]],
        };
      }
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    expect(text()).toContain("待解决硬冲突");
    const cells = [...host!.querySelectorAll<HTMLElement>(".health-cell")];
    const hardCell = cells.find((c) => c.textContent?.includes("待解决硬冲突"))!;
    expect(hardCell.querySelector(".health-val")?.textContent).toContain("0");
    const legacyCell = cells.find((c) => c.textContent?.includes("历史遗留"))!;
    expect(legacyCell.querySelector(".health-val")?.textContent).toContain("1");
    expect(button("公布第 2 版").disabled).toBe(false);
    await click([...legacyCell.querySelectorAll("button")].find((b) => b.textContent?.includes("查看明细"))!);
    const modal = docQ(".modal")!;
    expect(modal.textContent).toContain("历史遗留");
    expect(modal.textContent).toContain("遗留硬冲突");
  });

  it("深链 ?view=board&segment=211：进入宽屏矩阵并打开对应抽屉", async () => {
    mountPage("/admin/seasons/1/schedule?view=board&segment=211");
    await flush();
    await flush();
    expect(host!.querySelector(".board-grid")).toBeTruthy();
    expect(host!.querySelector<HTMLElement>('.seg-tile[data-seg="211"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(drawer()!.querySelector("h2")?.textContent).toBe("S9 | 冠军杯 · 小组赛第 1 轮");
    expect(lastSearch).toContain("segment=211");
  });

  it("应用内弹层：Esc 可关闭（版本记录），确认框层级最高（候选弹层之上）", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("版本记录 2"));
    expect(docQ(".modal")).toBeTruthy();
    await pressEscape();
    expect(docQ(".modal")).toBeNull();

    await click(button("生成新排法"));
    await flush();
    await flush();
    await click(button("用这套排法"));
    // 统一确认层（FeedbackProvider）叠在候选弹层之上，不再复用页内 .modal
    expect(docQ(".modal.confirm")).toBeNull();
    expect([...document.querySelectorAll<HTMLElement>(".modal")]).toHaveLength(1);
    expect(confirmDialog().textContent).toContain("把方案 A 写进赛程");
    // 确认层开着按 Esc：只关确认层（取消），候选弹层仍在
    await pressEscape();
    expect(docQ(".feedback-confirm-dialog")).toBeNull();
    expect(docQ(".modal")).toBeTruthy();
    // 再次打开确认层并取消：候选弹层仍在
    await click(button("用这套排法"));
    expect(confirmDialog().textContent).toContain("把方案 A 写进赛程");
    await click(confirmButton("取消"));
    expect(docQ(".feedback-confirm-dialog")).toBeNull();
    expect(docQ(".modal")).toBeTruthy(); // 候选弹层仍在
    await pressEscape();
    expect(docQ(".modal")).toBeNull();
  });

  it("迁入统一 Modal：5 个弹层 role 落在 .modal-dialog，Esc 与遮罩 mousedown 都能关闭", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      if (path === "/api/admin/seasons/1/schedule") {
        return {
          ...base,
          violations: [
            base.violations[0],
            { ...base.violations[1], legacy: true },
          ],
          revisions: [{ ...base.revisions[0], status: "committed" }, base.revisions[1]],
        };
      }
      if (path === "/api/admin/seasons/1/schedule/preview") return previewFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();

    const openByHealth = async (cellLabel: string) => {
      const cell = [...host!.querySelectorAll<HTMLElement>(".health-cell")].find((c) =>
        c.textContent?.includes(cellLabel),
      )!;
      await click([...cell.querySelectorAll("button")].find((b) => b.textContent?.includes("查看明细"))!);
    };
    const expectDialogShape = (dialogClass: string) => {
      const layer = docQ(".modal")!;
      expect(layer.getAttribute("role")).toBeNull();
      expect(layer.closest("[data-whl-modal-layer]")?.classList.contains("sp-page")).toBe(true);
      const dialog = layer.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.classList.contains("modal-dialog")).toBe(true);
      expect(dialog.classList.contains(dialogClass)).toBe(true);
      expect(dialog.getAttribute("aria-modal")).toBe("true");
      expect(dialog.parentElement).toBe(layer);
      expect(dialog.querySelector("h2[id]")?.id).toBe(dialog.getAttribute("aria-labelledby"));
      return dialog;
    };

    // 待解决告警（issues）：Esc 关，遮罩 mousedown 也关
    await openByHealth("待解决硬冲突");
    expectDialogShape("mid");
    expect(docQ(".modal")!.textContent).toContain("待解决告警");
    await pressEscape();
    expect(docQ(".modal")).toBeNull();
    await openByHealth("待解决硬冲突");
    expectDialogShape("mid");
    await backdropMouseDown();
    expect(docQ(".modal")).toBeNull();

    // 历史遗留（legacy）
    await openByHealth("历史遗留");
    expectDialogShape("mid");
    expect(docQ(".modal")!.textContent).toContain("历史遗留");
    await pressEscape();
    expect(docQ(".modal")).toBeNull();
    await openByHealth("历史遗留");
    await backdropMouseDown();
    expect(docQ(".modal")).toBeNull();

    // 版本记录（versions）
    await click(button("版本记录 2"));
    expectDialogShape("wide");
    expect(docQ(".modal")!.textContent).toContain("版本记录");
    await pressEscape();
    expect(docQ(".modal")).toBeNull();
    await click(button("版本记录 2"));
    await backdropMouseDown();
    expect(docQ(".modal")).toBeNull();

    // 生成新排法（plans）：候选弹层本身也可 Esc / 遮罩关闭
    await click(button("生成新排法"));
    await flush();
    await flush();
    expectDialogShape("wide");
    expect(docQ(".modal")!.textContent).toContain("生成新排法");
    await pressEscape();
    expect(docQ(".modal")).toBeNull();
    await click(button("生成新排法"));
    await flush();
    await flush();
    await backdropMouseDown();
    expect(docQ(".modal")).toBeNull();
  });

  it("confirm 弹层：全局 alertdialog 的 aria/初始焦点（danger 落取消）、Esc 与遮罩取消不提交、确认提交、焦点归还触发按钮", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      if (path === "/api/admin/tournaments/13/windows/201/schedule") return {};
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage("/admin/seasons/1/schedule?segment=201");
    await flush();
    await flush();
    const trigger = button("清空时刻");
    trigger.focus();
    await click(trigger);

    const dialog = confirmDialog();
    expect(dialog.classList.contains("feedback-confirm-dialog")).toBe(true);
    const layer = dialog.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(layer).toBeTruthy();
    // 全局确认层不套 .sp-page 作用域；旧自定义 .modal.confirm 不再出现
    expect(layer.classList.contains("sp-page")).toBe(false);
    expect(docQ(".modal.confirm")).toBeNull();
    const title = dialog.querySelector<HTMLElement>(".feedback-confirm-title")!;
    const message = dialog.querySelector<HTMLElement>(".feedback-confirm-message")!;
    expect(dialog.getAttribute("aria-labelledby")).toBe(title.id);
    expect(dialog.getAttribute("aria-describedby")).toBe(message.id);
    expect(title.textContent).toBe("确认操作");
    expect(message.textContent).toContain("里未开赛的时刻？已开赛的场次不受影响。");
    // danger：确认按钮 btn-danger，初始焦点落在取消
    expect(confirmButton("确认").classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(confirmButton("取消"));

    // Esc → 取消：不提交，焦点归还触发按钮
    await pressEscape();
    expect(docQ(".feedback-confirm-dialog")).toBeNull();
    expect(apiCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(document.activeElement).toBe(trigger);

    // 遮罩 mousedown → 取消：不提交，焦点归还触发按钮
    await click(trigger);
    expect(confirmDialog()).toBeTruthy();
    await backdropMouseDown(docQ(".feedback-confirm-backdrop"));
    expect(docQ(".feedback-confirm-dialog")).toBeNull();
    expect(apiCalls.some((c) => c.method === "DELETE")).toBe(false);
    expect(document.activeElement).toBe(trigger);

    // 确认按钮 → true：提交清空
    await click(trigger);
    await confirmModal();
    const call = apiCalls.find((c) => c.path === "/api/admin/tournaments/13/windows/201/schedule");
    expect(call?.method).toBe("DELETE");
  });

  it("宽屏 seg-drawer 保持页内 aside：不进 Portal、不带 role=dialog；关闭按钮点击可关闭", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("开局 1–10"));
    await click(tile(201)!);
    const d = drawer()!;
    expect(d).toBeTruthy();
    expect(d.closest("[data-whl-modal-layer]")).toBeNull();
    expect(d.getAttribute("role")).toBeNull();
    expect(d.getAttribute("aria-label")).toBe("排期段详情");
    expect(d.parentElement?.classList.contains("workspace")).toBe(true);
    expect(docQ(".modal")).toBeNull();
    expect(lastSearch).toContain("segment=201");

    const closeBtn = d.querySelector<HTMLButtonElement>('button[aria-label="关闭排期段详情"]');
    expect(closeBtn).toBeTruthy();
    await click(closeBtn!);
    expect(drawer()).toBeNull();
    expect(host!.querySelector(".seg-drawer")).toBeNull();
    expect(lastSearch).not.toContain("segment=201");
  });

  it("切换赛季后 ?segment 按新赛季重新同步，不沿用上一赛季的选中/消费状态", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      if (path === "/api/admin/seasons/2/schedule") return overviewFixtureSeason2();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountSwitchable("/admin/seasons/1/schedule?segment=201");
    await flush();
    await flush();
    expect(drawer()!.querySelector("h2")?.textContent).toBe("S9 | 顶级联赛 · 联赛第 1 轮");
    expect(tile(201)?.getAttribute("aria-pressed")).toBe("true");

    await click(document.getElementById("nav-season-2")!);
    await flush();
    await flush();
    expect(text()).toContain("S10");
    expect(lastSearch).toContain("segment=401");
    expect(drawer()!.querySelector("h2")?.textContent).toBe("S10 | 顶级联赛 · 联赛第 1 轮");
    expect(tile(401)?.getAttribute("aria-pressed")).toBe("true");

    await click(document.getElementById("nav-season-1")!);
    await flush();
    await flush();
    expect(lastSearch).toContain("segment=201");
    expect(drawer()!.querySelector("h2")?.textContent).toBe("S9 | 顶级联赛 · 联赛第 1 轮");
    expect(tile(201)?.getAttribute("aria-pressed")).toBe("true");
  });

  it("窄屏 seg-drawer 迁入统一 Modal：Portal/sp-page、role=dialog、Esc 与遮罩关闭并归还焦点", async () => {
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
    mountPage();
    await flush();
    await flush();
    await click(button("开局 1–10"));
    // 窄屏不自动选中，抽屉初始关闭
    expect(docQ(".seg-drawer")).toBeNull();
    const trigger = tile(201)!;
    trigger.focus();
    await click(trigger);

    const layer = docQ(".seg-drawer")!.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(layer).toBeTruthy();
    expect(layer.classList.contains("sp-page")).toBe(true);
    const dialog = docQ<HTMLElement>(".seg-drawer")!;
    expect(dialog.classList.contains("modal-open")).toBe(true);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe("排期段详情");
    expect(layer.contains(dialog)).toBe(true);
    // 工作区里不再渲染 aside
    expect(host!.querySelector(".seg-drawer")).toBeNull();
    const backdrop = docQ(".drawer-backdrop")!;
    expect(backdrop.classList.contains("show")).toBe(true);
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    expect(dialog.parentElement?.classList.contains("drawer-layer")).toBe(true);
    expect(dialog.querySelector(".drawer-head h2")?.textContent).toContain("S9");
    expect(document.activeElement).toBe(dialog);

    // Esc → closeDrawer，抽屉卸载，焦点归还触发 tile
    await pressEscape();
    expect(docQ(".seg-drawer")).toBeNull();
    expect(docQ(".drawer-backdrop")).toBeNull();
    expect(docQ(".modal")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 重新打开：遮罩 mousedown 也能关闭
    await click(tile(201)!);
    expect(docQ(".seg-drawer")).toBeTruthy();
    await backdropMouseDown(docQ(".drawer-backdrop"));
    expect(docQ(".seg-drawer")).toBeNull();
    expect(docQ(".drawer-backdrop")).toBeNull();
  });

  it("告警可读化与未挂段入口：matches 队名替换 id，无 legacy 标记不按已完赛放行，未挂段告警可从明细查看", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") {
        const base = overviewFixture();
        return {
          ...base,
          matches: [
            {
              matchId: 141,
              stageId: 1,
              segmentId: 211,
              round: 1,
              leg: null,
              slot: 1,
              status: "finished",
              scoreHome: 1,
              scoreAway: 0,
              homeTeamId: 1,
              awayTeamId: 9,
              homeTeamName: "红一",
              awayTeamName: "蓝九",
              kickoffWeek: 2,
              kickoffDay: 2,
              kickoffTime: "18:00",
              override: false,
              reason: null,
              playable: true,
            },
            {
              matchId: 158,
              stageId: 1,
              segmentId: null,
              round: 1,
              leg: null,
              slot: 2,
              status: "pending",
              scoreHome: null,
              scoreAway: null,
              homeTeamId: 7,
              awayTeamId: 8,
              homeTeamName: "绿七",
              awayTeamName: "黑八",
              kickoffWeek: null,
              kickoffDay: null,
              kickoffTime: null,
              override: false,
              reason: null,
              playable: true,
            },
          ],
          violations: [
            { matchId: 141, level: "hard", reason: "队伍 1 间隔 40.0h < 48h", teamId: 1, segmentId: 211 },
            { matchId: 158, level: "hard", reason: "队伍 7 间隔 30.0h < 48h", teamId: 7, segmentId: null },
          ],
          revisions: [{ ...base.revisions[0], status: "committed" }, base.revisions[1]],
        };
      }
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage("/admin/seasons/1/schedule?segment=211");
    await flush();
    await flush();
    // 没有 legacy 标记的已完赛 hard 仍是可操作 hard：不能在前端自行推断放行
    expect(button("公布第 2 版").disabled).toBe(true);
    const d = drawer()!;
    expect(d.textContent).toContain("红一 间隔 40.0h < 48h");
    expect(d.textContent).not.toContain("队伍 1 间隔");

    const hardCell = [...host!.querySelectorAll<HTMLElement>(".health-cell")].find((c) =>
      c.textContent?.includes("待解决硬冲突"),
    )!;
    await click([...hardCell.querySelectorAll("button")].find((b) => b.textContent?.includes("查看明细"))!);
    const modal = docQ<HTMLElement>(".modal")!;
    expect(modal.textContent).toContain("待解决告警 · 2 处");
    expect(modal.textContent).toContain("未挂到任何排期段");
    expect(modal.textContent).toContain("绿七 间隔 30.0h < 48h");
    expect(modal.textContent).not.toContain("队伍 7 间隔");
  });

  it("本段提案只看本段冲突：别段 hard 不阻塞；确认取消保留提案，确认后只提交本段", async () => {
    const segmentPreview = {
      ok: true,
      seasonId: 1,
      segmentIds: [211],
      totalSegments: 1,
      blockedSegmentIds: [],
      unplayableMatchIds: [],
      unplacedMatchIds: [],
      fixed: [],
      candidates: [
        {
          key: "A",
          seed: 42,
          steps: 2000,
          metrics: { hard: 1, soft: 0, report: 0, minGapHours: 50, lateRatio: 0.2, maxConsecutiveLoad: 1 },
          violations: [{ matchId: 148, level: "hard", reason: "队伍 4 间隔 40.0h < 48h", segmentId: 202 }],
          unplacedMatchIds: [],
          hash: HASH_A,
        },
      ],
    };
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      if (path === "/api/admin/seasons/1/schedule/preview") {
        expect(opts?.body).toEqual({ segmentIds: [211] });
        return segmentPreview;
      }
      if (path === "/api/admin/seasons/1/schedule/commit") return commitFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage("/admin/seasons/1/schedule?segment=211");
    await flush();
    await flush();
    await click(button("生成本段提案"));
    await flush();
    expect(drawer()!.textContent).toContain("本段硬 0 / 软 0");
    const apply = button("应用这套");
    expect(apply.disabled).toBe(false);

    await click(apply);
    const confirm = confirmDialog();
    expect(confirm.textContent).toContain("只重排选中的段");
    // default tone：初始焦点落在确认
    expect(document.activeElement).toBe(confirmButton("确认"));
    await click(confirmButton("取消"));
    await flush();
    expect(apiCalls.some((c) => c.path.endsWith("/commit"))).toBe(false);
    expect(button("应用这套")).toBeTruthy();

    await click(button("应用这套"));
    expect(confirmDialog().textContent).toContain("只重排选中的段");
    await confirmModal();
    const commit = apiCalls.find((c) => c.path.endsWith("/commit"));
    expect(commit?.body).toEqual({ key: "A", hash: HASH_A, segmentIds: [211] });
  });

  it("无池段改期：时刻用文本输入，手填理由随 PATCH 一起提交", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      if (path === "/api/admin/tournaments/13/matches/101/kickoff") return { warnings: ["越窗改期需要说明"] };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage("/admin/seasons/1/schedule?segment=201");
    await flush();
    await flush();
    const editBtn = [...host!.querySelectorAll<HTMLButtonElement>(".match-row[data-match-id='101'] .link-btn")].find(
      (b) => b.textContent?.trim() === "改期",
    )!;
    await click(editBtn);
    const timeInput = host!.querySelector<HTMLInputElement>('.edit-panel input[aria-label="时刻"]');
    expect(timeInput).toBeTruthy();
    expect(host!.querySelector('.edit-panel select[aria-label="时刻"]')).toBeNull();
    await setTextInput(timeInput!, "19:00");
    const reasonInput = host!.querySelector<HTMLInputElement>('.edit-panel input[aria-label="改期理由"]')!;
    await setTextInput(reasonInput, "场地检修");
    await click(button("保存"));
    const patch = apiCalls.find((c) => c.path === "/api/admin/tournaments/13/matches/101/kickoff");
    expect(patch?.method).toBe("PATCH");
    expect(patch?.body).toEqual({ week: 1, day: 6, time: "19:00", reason: "场地检修" });
  });

  it("宽屏总览收官区间 21–31：11 周列不会被写死的 10 列模板裁掉", async () => {
    mountPage("/admin/seasons/1/schedule?view=board&segment=211");
    await flush();
    await flush();
    await click(button("收官 21–31"));
    const grid = host!.querySelector<HTMLElement>(".board-grid")!;
    expect(grid.style.gridTemplateColumns).toContain("repeat(11, minmax(146px, 1fr))");
  });

  it("空赛季与加载失败：给出明确引导与重试入口", async () => {
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/admin/seasons/1/schedule")
        return {
          season: { id: 1, name: "S9", weeks: 31 },
          counts: { segments: 0, matches: 0, scheduled: 0, unscheduled: 0, unmatched: 0 },
          segments: [],
          placements: [],
          unmatchedMatchIds: [],
          savedSegmentIds: [],
          violations: [],
          revisions: [],
          rules: [],
        };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    expect(text()).toContain("本赛季还没有轮次安排");
    expect(host!.querySelector('a[href="/admin/seasons"]')).toBeTruthy();

    unmountCurrent();
    apiMock.mockRejectedValue(new Error("网络异常"));
    mountPage();
    await flush();
    await flush();
    expect(text()).toContain("赛季总览加载失败");
    expect(text()).toContain("网络异常");
    expect(button("重试")).toBeTruthy();
  });

  it("BoardView 冲突弹层迁入统一 Modal：Portal/sp-page、Esc 与遮罩 mousedown 都能关闭、Esc 不再清选中", async () => {
    const overview = overviewFixture() as unknown as OverviewDto;
    const violationsBySegment = new Map<number, OverviewDto["violations"]>();
    for (const v of overview.violations) {
      if (v.segmentId == null) continue;
      violationsBySegment.set(v.segmentId, [...(violationsBySegment.get(v.segmentId) ?? []), v]);
    }
    const noop = async () => {};
    mount(
      <MemoryRouter>
        <BoardView
          overview={overview}
          lanes={buildLanes(overview)}
          violationsBySegment={violationsBySegment}
          pins={[]}
          busy={false}
          ops={{
            genPreview: noop,
            commitCandidate: noop,
            applySuggestion: noop,
            publishRevision: noop,
            restoreRevision: noop,
          }}
          onPin={() => {}}
          onUnpin={() => {}}
          onExplain={() => {}}
        />
      </MemoryRouter>,
    );
    await flush();
    await click(host!.querySelector('.sb-tile[data-seg="211"]')!);
    expect(host!.querySelector(".sb-inspector")!.textContent).toContain("来自第 2 周");
    await click(button("看全部冲突"));

    const dialog = docQ<HTMLElement>(".season-sheet[role='dialog']")!;
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe("全季时间冲突");
    expect(dialog.textContent).toContain("全季时间冲突 · 3 处");
    const layer = docQ<HTMLElement>(".season-modal-backdrop")!;
    expect(layer).toBeTruthy();
    expect(layer.getAttribute("role")).toBeNull();
    expect(layer.closest("[data-whl-modal-layer]")?.classList.contains("sp-page")).toBe(true);
    expect(dialog.parentElement).toBe(layer);
    expect(layer.parentElement?.hasAttribute("data-whl-modal-layer")).toBe(true);
    expect(layer.closest("#root")).toBeNull();
    expect(host!.querySelector(".season-sheet")).toBeNull();
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(dialog);

    // Esc 关闭弹层，且不误清矩阵选中态（此前全局 keydown 早退，Esc 关不掉冲突弹层）
    await pressEscape();
    expect(docQ(".season-modal-backdrop")).toBeNull();
    expect(host!.querySelector(".sb-inspector")!.textContent).toContain("来自第 2 周");
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(false);

    // 遮罩 mousedown 也关闭
    await click(button("看全部冲突"));
    expect(docQ(".season-modal-backdrop")).toBeTruthy();
    await backdropMouseDown(docQ(".season-modal-backdrop"));
    expect(docQ(".season-modal-backdrop")).toBeNull();
    expect(host!.querySelector(".sb-inspector")!.textContent).toContain("来自第 2 周");

    // 没有弹层时 Esc 清选中
    await pressEscape();
    expect(host!.querySelector(".sb-inspector")!.textContent).toContain("点一个格子看详情");
  });

  it("ProposalSheet 迁入统一 Modal：Esc/遮罩关闭、busy 仍可关", async () => {
    const onClose = vi.fn();
    const preview = previewFixture() as unknown as PreviewDto;
    const renderSheet = (busy: boolean, close: () => void) => (
      <ProposalSheet
        preview={preview}
        mode="preview"
        busy={busy}
        onCommit={async () => {}}
        onClose={close}
      />
    );
    mount(renderSheet(false, onClose));
    await flush();

    const dialog = docQ<HTMLElement>(".season-sheet[role='dialog']")!;
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe("全季排法预览");
    expect(dialog.textContent).toContain("全季预览 · 三套排法");
    const layer = docQ<HTMLElement>(".season-modal-backdrop")!;
    expect(layer.closest("[data-whl-modal-layer]")?.classList.contains("sp-page")).toBe(true);
    expect(dialog.parentElement).toBe(layer);
    expect(layer.closest("#root")).toBeNull();
    expect(host!.querySelector(".season-sheet")).toBeNull();

    await pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose.mock.calls[0][0]).toBe("escape");

    await backdropMouseDown(layer);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onClose.mock.calls[1][0]).toBe("backdrop");

    // busy 时仍可关闭（只读预览，关闭无副作用）
    const onCloseBusy = vi.fn();
    mount(renderSheet(true, onCloseBusy));
    await flush();
    const busySheet = docQ<HTMLElement>(".season-sheet[role='dialog']")!;
    expect(busySheet.textContent).toContain("全季预览 · 三套排法");
    await pressEscape();
    expect(onCloseBusy).toHaveBeenCalledTimes(1);
    expect(onCloseBusy.mock.calls[0][0]).toBe("escape");
    await backdropMouseDown(docQ(".season-modal-backdrop")!);
    expect(onCloseBusy).toHaveBeenCalledTimes(2);
    expect(onCloseBusy.mock.calls[1][0]).toBe("backdrop");
  });
});

describe("旧入口重定向：/admin/t/:id?tab=kickoff&segment=… → 赛季排期页抽屉", () => {
  beforeEach(() => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/tournaments/14")
        return {
          ...DETAIL,
          tournament: { ...DETAIL.tournament, id: 14, name: "S9 | 冠军杯", seasonId: 5, seasonName: "S9" },
        };
      if (path === "/api/admin/tournaments/14/standings-health")
        return { ok: true, healthy: true, pending: [], mismatches: [] };
      throw new Error(`意外的 api 调用：${path}`);
    });
  });

  function mountLegacy(initial: string) {
    lastSearch = "";
    lastPath = "";
    mount(
      <MemoryRouter initialEntries={[initial]}>
        <Routes>
          <Route
            path="/admin/t/:id"
            element={
              <>
                <TournamentManage />
                <SearchProbe />
              </>
            }
          />
          <Route path="/admin/seasons/:seasonId/schedule" element={<SearchProbe />} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("带 segment 下钻：不再拉旧窗口接口，重定向到赛季排期页对应抽屉", async () => {
    mountLegacy("/admin/t/14?tab=kickoff&segment=211&tname=" + encodeURIComponent("S9 | 冠军杯"));
    await flush();
    await flush();
    expect(lastPath).toBe("/admin/seasons/5/schedule");
    expect(lastSearch).toBe("segment=211");
    expect(apiCalls.some((c) => c.path.includes("/windows"))).toBe(false);
  });

  it("不带 segment：重定向到赛季排期页首页（无 segment 参数）", async () => {
    mountLegacy("/admin/t/14?tab=kickoff");
    await flush();
    await flush();
    expect(lastPath).toBe("/admin/seasons/5/schedule");
    expect(lastSearch).toBe("");
  });

  it("赛事未关联赛季：停住并说明原因，不跳转", async () => {
    apiMock.mockImplementation(async (path: string) => {
      apiCalls.push({ path, method: "GET" });
      if (path === "/api/admin/tournaments/14") return DETAIL14;
      if (path === "/api/admin/tournaments/14/standings-health")
        return { ok: true, healthy: true, pending: [], mismatches: [] };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountLegacy("/admin/t/14?tab=kickoff&segment=211&tname=" + encodeURIComponent("S9 | 冠军杯"));
    await flush();
    await flush();
    expect(text()).toContain("该赛事还没有关联赛季");
    expect(text()).toContain("原下钻排期段 #211");
    expect(docQ(".seg-drawer")).toBeNull();
  });
});

// P0 回归锁：五列表在窄卡里放不下时由表格自身横滚兜底（.cal-detail-row 是 overflow:hidden，
// 不兜住状态列会被裁掉）。断点从 440 上移到 480，把 441–465 的窄卡一并纳入；≤480 同时在统计行
// 下方渲染「← 左右滑动查看全部场次 →」滚动提示——提示挂在滚动容器外（.cal-detail-stats::after），
// 横向滑动时不会滚出视野。
describe("赛历详情场次表：窄屏横滚兜底 + 滚动提示（P0 回归锁）", () => {
  const TABLE_QUERY = "@media (max-width: 480px) {";

  /** 文件里所有 @media <query> { ... } 块正文（同名查询可能多处出现） */
  function mediaBlocks(css: string, query: string): string[] {
    const out: string[] = [];
    for (let head = css.indexOf(query); head !== -1; head = css.indexOf(query, head + query.length)) {
      let depth = 0;
      let body = "";
      for (let i = css.indexOf("{", head); i < css.length; i++) {
        if (css[i] === "{") depth++;
        else if (css[i] === "}" && --depth === 0) break;
        body += css[i];
      }
      out.push(body);
    }
    return out;
  }

  it("≤480 断点内 .cal-match-table 转横向滚动容器（覆盖 441–465 的裁剪段）；基础规则仍是全宽表格", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const blocks = mediaBlocks(css, TABLE_QUERY);
    expect(blocks.length, "锚点缺失：≤480 的横滚兜底断点").toBeGreaterThan(0);
    const rule = blocks[0].indexOf(".cal-match-table {");
    expect(rule, "锚点缺失：≤480 内的 .cal-match-table 规则").toBeGreaterThan(0);
    const block = blocks[0].slice(rule, blocks[0].indexOf("}", rule));
    expect(block).toContain("display: block");
    expect(block).toContain("overflow-x: auto");
    // 基础规则不被误改：仍是全宽表格（width 100%，无 display: block）
    const base = css.indexOf(".cal-match-table {");
    const baseBlock = css.slice(base, css.indexOf("}", base));
    expect(baseBlock).toContain("width: 100%");
    expect(baseBlock).not.toContain("display: block");
    // 旧 440 断点已上移：文件里不再有 440 的表格横滚块
    expect(css).not.toContain("@media (max-width: 440px)");
  });

  it("横滚提示：≤480 在统计行下方渲染「← 左右滑动查看全部场次 →」，挂在滚动容器外不被滚走", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const blocks = mediaBlocks(css, TABLE_QUERY);
    const rule = blocks[0].indexOf(".cal-detail-stats::after");
    expect(rule, "锚点缺失：≤480 内的滚动提示伪元素").toBeGreaterThan(0);
    const hint = blocks[0].slice(rule, blocks[0].indexOf("}", rule));
    expect(hint).toContain('content: "← 左右滑动查看全部场次 →"');
    expect(hint).toContain("grid-column: 1 / -1");
    // 提示只存在于滚动断点内：断点出现位置之前（基础规则区）没有这个伪元素
    const first480 = css.indexOf(TABLE_QUERY);
    expect(css.indexOf(".cal-detail-stats::after")).toBeGreaterThan(first480);
  });

  it("加载骨架与周卡墙断点一致：1101–1279 两列（screen-only，与 .cal-calendar 同款查询）", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const SK_QUERY = "@media screen and (min-width: 1101px) and (max-width: 1279px) {";
    const blocks = mediaBlocks(css, SK_QUERY).filter((b) => b.includes(".sk-cal"));
    expect(blocks.length, "锚点缺失：1101–1279 的骨架两列规则").toBeGreaterThan(0);
    const rule = blocks[0].indexOf(".sk-cal {");
    const block = blocks[0].slice(rule, blocks[0].indexOf("}", rule));
    expect(block).toContain("grid-template-columns: repeat(2, minmax(0, 1fr))");
    // 基础骨架仍是 4 列（≥1280 与周卡墙四周一行同款）
    const base = css.indexOf(".sk-cal {");
    const baseBlock = css.slice(base, css.indexOf("}", base));
    expect(baseBlock).toContain("repeat(4, minmax(0, 1fr))");
  });
});

// —— 0039 §4.3–4.4：stage_round_window 映射驱动的轮次展示（displayRound） ——
// 覆盖：次级决赛阶段 15–20（displayRound 从映射取，不写死也不做 round+14 推算——
// 39 号窗口 displayRound=20 而 round=3，若组件自行 +14 会显示 17，测试钉死这一点）、
// 升级附加赛不出轮次数字、冠军杯淘汰赛出阶段名、旧后端（无 stageRoundWindows 字段）回落裸 round。
function seg(
  id: number,
  tournamentId: number,
  competition: "top" | "sub" | "cup",
  stream: "league" | "playoff" | "group" | "elim",
  round: number,
  leg: number | null,
  week: number,
  dayStart: number,
  dayEnd: number,
): OverviewDto["segments"][number] {
  return {
    id,
    tournamentId,
    tournamentName:
      tournamentId === 1 ? "S9 | 顶级联赛" : tournamentId === 2 ? "S9 | 次级联赛" : "S9 | 冠军杯",
    competition,
    stream,
    round,
    leg,
    week,
    dayStart,
    dayEnd,
    lockedAt: null,
    hasOverride: false,
    matchCount: 2,
    scheduledCount: 0,
    playableCount: 2,
  };
}

function overviewMappingFixture(): OverviewDto {
  return {
    season: { id: 1, name: "S9", weeks: 31 },
    counts: { segments: 12, matches: 24, scheduled: 0, unscheduled: 24, unmatched: 0 },
    segments: [
      seg(22, 1, "top", "league", 22, null, 28, 6, 7), // 顶级末轮，display 22
      seg(99, 1, "top", "league", 5, null, 11, 6, 6), // 故意不映射：旧后端回落口径
      seg(23, 2, "sub", "league", 1, null, 5, 6, 7), // 次级预赛第 1 轮，display 1
      seg(37, 2, "sub", "playoff", 1, null, 23, 5, 7), // 决赛阶段，display 15
      seg(38, 2, "sub", "playoff", 2, null, 24, 5, 7), // display 16
      seg(39, 2, "sub", "playoff", 3, null, 25, 5, 7), // display 20（≠ round+14=17，钉死「从映射取」）
      seg(43, 2, "sub", "playoff", 0, 1, 30, 2, 3), // 升级附加赛首回合，display null
      seg(44, 2, "sub", "playoff", 0, 2, 30, 6, 7), // 升级附加赛次回合，display null
      seg(45, 3, "cup", "group", 1, null, 8, 2, 3), // 冠军杯小组赛，display 1
      seg(48, 3, "cup", "elim", 1, 1, 20, 2, 3), // 1/4 决赛首回合，display 1
      seg(50, 3, "cup", "elim", 2, 1, 24, 2, 3), // 半决赛首回合，display 2
      seg(52, 3, "cup", "elim", 3, null, 31, 6, 6), // 决赛（单回合），display 3
    ],
    placements: [],
    unmatchedMatchIds: [],
    savedSegmentIds: [],
    violations: [],
    revisions: [],
    rules: [],
    stageRoundWindows: [
      { stageId: 1, stageRound: 22, leg: 0, windowId: 22, displayRound: 22 },
      { stageId: 2, stageRound: 1, leg: 0, windowId: 23, displayRound: 1 },
      // 决赛阶段两阶段共享同组窗口（stage3/4 各 6 行的 S9 形状，这里留一行示意即可）
      { stageId: 3, stageRound: 1, leg: 0, windowId: 37, displayRound: 15 },
      { stageId: 4, stageRound: 1, leg: 0, windowId: 37, displayRound: 15 },
      { stageId: 3, stageRound: 2, leg: 0, windowId: 38, displayRound: 16 },
      { stageId: 3, stageRound: 3, leg: 0, windowId: 39, displayRound: 20 },
      { stageId: 5, stageRound: 1, leg: 1, windowId: 43, displayRound: null },
      { stageId: 5, stageRound: 1, leg: 2, windowId: 44, displayRound: null },
      { stageId: 6, stageRound: 1, leg: 0, windowId: 45, displayRound: 1 },
      { stageId: 7, stageRound: 1, leg: 1, windowId: 48, displayRound: 1 },
      { stageId: 7, stageRound: 2, leg: 1, windowId: 50, displayRound: 2 },
      { stageId: 7, stageRound: 3, leg: 0, windowId: 52, displayRound: 3 },
    ],
  };
}

describe("0039 §4.4 · stage_round_window 映射驱动的轮次展示", () => {
  // 本组用带映射的总览夹具；内层 beforeEach 覆盖外层的默认 apiMock 实现
  beforeEach(() => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") return overviewMappingFixture();
      if (path === "/api/admin/seasons/1/schedule/preview") return previewFixture();
      if (path === "/api/admin/seasons/1/schedule/commit") return commitFixture();
      if (path === "/api/admin/seasons/1/schedule/restore/1") return restoreFixture();
      if (path === "/api/admin/seasons/1/schedule/publish") return publishFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
  });

  it("helper 三态：displayRoundOf 查得到出数字 / 附加赛出 null / 没有映射行出 undefined（leg 按 null→0 合并）", () => {
    const overview = overviewMappingFixture();
    expect(displayRoundOf(overview, 3, 1, null)).toBe(15); // 决赛阶段 stage3 r1
    expect(displayRoundOf(overview, 4, 1, 0)).toBe(15); // stage4 与 stage3 共享窗口 37
    expect(displayRoundOf(overview, 5, 1, 1)).toBeNull(); // 升级附加赛：映射明确不给数字
    expect(displayRoundOf(overview, 1, 22, null)).toBe(22);
    expect(displayRoundOf(overview, 99, 5, null)).toBeUndefined(); // 99 号段没有映射行
    expect(displayRoundOf(null, 1, 22, null)).toBeUndefined(); // 总览都还没拉到
  });

  it("冠军杯淘汰赛阶段名只对 3 轮形状启用；16 队不硬套 1/4 决赛", () => {
    expect(
      roundDisplayOf({
        competition: "cup",
        stream: "elim",
        round: 1,
        leg: 1,
        displayRound: 1,
        stageRoundCount: 3,
      }).round,
    ).toBe("1/4 决赛（第 1 回合）");
    expect(
      roundDisplayOf({
        competition: "cup",
        stream: "elim",
        round: 1,
        leg: null,
        displayRound: 1,
        stageRoundCount: 4,
      }).round,
    ).toBe("淘汰赛第 1 轮");
  });

  it("helper 回落：旧后端不返回 stageRoundWindows 字段 → 一律旧口径（裸 round），页面不猜", () => {
    const legacy = { ...overviewMappingFixture() };
    delete legacy.stageRoundWindows;
    const s37 = legacy.segments.find((s) => s.id === 37)!;
    expect(segmentRoundDisplay(legacy, s37)).toEqual({
      stream: "季后赛",
      round: "季后赛第 1 轮",
      short: "1",
    });
    const s43 = legacy.segments.find((s) => s.id === 43)!;
    expect(segmentRoundDisplay(legacy, s43)).toEqual({
      stream: "季后赛",
      round: "季后赛第 0 轮（第 1 回合）",
      short: "0",
    });
  });

  it("赛历块与抽屉：决赛阶段 15–20 从映射取（39 号 display 20 而非 round+14=17）；无映射行回落裸 round", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("收官 21–31"));
    const b37 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="37"]')!;
    expect(b37).toBeTruthy();
    expect(b37.querySelector(".t-name")?.textContent).toBe("15");
    expect(b37.querySelector(".t-top")?.textContent).toContain("次级");
    expect(b37.getAttribute("title")).toContain("S9 | 次级联赛 · 决赛阶段第 15 轮");
    expect(b37.getAttribute("title")).not.toContain("季后赛");
    const b39 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="39"]')!;
    expect(b39.querySelector(".t-name")?.textContent).toBe("20");
    expect(b39.getAttribute("title")).toContain("决赛阶段第 20 轮");
    const b43 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="43"]')!;
    expect(b43.querySelector(".t-name")?.textContent).toBe("附加");
    expect(b43.getAttribute("title")).toContain("升级附加赛 · 首回合");
    const b44 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="44"]')!;
    expect(b44.querySelector(".t-name")?.textContent).toBe("附加");
    expect(b44.getAttribute("title")).toContain("升级附加赛 · 次回合");
    const b50 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="50"]')!;
    expect(b50.getAttribute("title")).toContain("半决赛（第 1 回合）");
    const b52 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="52"]')!;
    expect(b52.querySelector(".t-name")?.textContent).toBe("3");
    expect(b52.getAttribute("title")).toContain("S9 | 冠军杯 · 决赛");
    expect(b52.getAttribute("title")).not.toContain("（第");

    await click(button("中段 11–20"));
    const b48 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="48"]')!;
    expect(b48.querySelector(".t-name")?.textContent).toBe("1");
    expect(b48.getAttribute("title")).toContain("1/4 决赛（第 1 回合）");
    const b99 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="99"]')!;
    expect(b99.querySelector(".t-name")?.textContent).toBe("5");
    expect(b99.getAttribute("title")).toContain("联赛第 5 轮");

    await click(button("开局 1–10"));
    const b45 = host!.querySelector<HTMLElement>('.seg-tile[data-seg="45"]')!;
    expect(b45.getAttribute("title")).toContain("小组赛第 1 轮");
  });

  it("抽屉标题：决赛阶段 / 升级附加赛 · 首回合 / 1/4 决赛（映射口径）", async () => {
    mountPage();
    await flush();
    await flush();
    await click(button("收官 21–31"));
    await click(host!.querySelector('.seg-tile[data-seg="37"]')!);
    expect(docQ(".seg-drawer h2")?.textContent).toBe("S9 | 次级联赛 · 决赛阶段第 15 轮");
    await click(host!.querySelector('.seg-tile[data-seg="43"]')!);
    expect(docQ(".seg-drawer h2")?.textContent).toBe("S9 | 次级联赛 · 升级附加赛 · 首回合");
    await click(button("中段 11–20"));
    await click(host!.querySelector('.seg-tile[data-seg="48"]')!);
    expect(docQ(".seg-drawer h2")?.textContent).toBe("S9 | 冠军杯 · 1/4 决赛（第 1 回合）");
    await click(host!.querySelector('.seg-tile[data-seg="99"]')!);
    expect(docQ(".seg-drawer h2")?.textContent).toBe("S9 | 顶级联赛 · 联赛第 5 轮");
  });

  it("宽屏总览 tile 与抽屉同走映射口径；无映射的 99 回落「联赛」", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();
    expect(host!.querySelector('.seg-tile[data-seg="99"]')?.getAttribute("title")).toContain("联赛第 5 轮");
    await click(host!.querySelector('.seg-tile[data-seg="48"]')!);
    expect(docQ(".seg-drawer h2")?.textContent).toBe("S9 | 冠军杯 · 1/4 决赛（第 1 回合）");
    await click(button("收官 21–31"));
    expect(host!.querySelector('.seg-tile[data-seg="37"]')?.getAttribute("title")).toContain("决赛阶段第 15 轮");
    expect(host!.querySelector('.seg-tile[data-seg="39"]')?.getAttribute("title")).toContain("决赛阶段第 20 轮");
    await click(host!.querySelector('.seg-tile[data-seg="44"]')!);
    expect(docQ(".seg-drawer h2")?.textContent).toBe("S9 | 次级联赛 · 升级附加赛 · 次回合");
  });

  it("旧 KickoffTab 映射套件入口：重定向到赛季排期页并保留 segment（轮次文案由新页映射口径覆盖）", async () => {
    lastSearch = "";
    lastPath = "";
    mount(
      <MemoryRouter initialEntries={["/admin/seasons/5/schedule?segment=37"]}>
        <Routes>
          <Route path="/admin/seasons/:seasonId/schedule" element={<SearchProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    await flush();
    expect(lastPath).toBe("/admin/seasons/5/schedule");
    expect(lastSearch).toBe("segment=37");
  });
});
