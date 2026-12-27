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
import { MemoryRouter, Route, Routes, useLocation, useSearchParams } from "react-router";
import { SeasonScheduleEntry, SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
import { boardMinWidth, BOARD_COL, BOARD_LANE_COL, BoardView } from "../src/pages/season/BoardView";
import { displayRoundOf, roundDisplayOf, segmentRoundDisplay, type OverviewDto } from "../src/pages/season/data";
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
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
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
  return host?.textContent ?? "";
}

function buttons(): HTMLButtonElement[] {
  return [...(host?.querySelectorAll("button") ?? [])] as HTMLButtonElement[];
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

function SearchProbe() {
  const [sp] = useSearchParams();
  lastSearch = sp.toString();
  return null;
}

function mountPage(initial = "/admin/seasons/1/schedule") {
  lastSearch = "";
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
  vi.restoreAllMocks();
});

/** W 卡里的某个段块（按 gridColumn 定位） */
function calBlock(week: number, gridColumn: string): HTMLElement {
  const card = host!.querySelector(`#cal-week-${week}`)!;
  const found = [...card.querySelectorAll<HTMLElement>(".cal-block")].find(
    (b) => b.style.gridColumn === gridColumn,
  );
  if (!found) throw new Error(`W${week} 里找不到 gridColumn=${gridColumn} 的块`);
  return found;
}

describe("赛季排期页 · 赛历视图（默认工作台）", () => {
  it("默认渲染赛历视图：31 张周卡按 4 周一行（8 个行末分隔）、D1-D7 表头、块按 fixture 落周/日列/lane", async () => {
    mountPage();
    await flush();
    await flush();

    const cards = [...host!.querySelectorAll<HTMLElement>(".cal-week")];
    expect(cards).toHaveLength(31);
    expect(cards.filter((c) => c.className.includes("row-end"))).toHaveLength(8); // 31 周 = 8 行 × 4
    const days = cards[0]!.querySelectorAll(".cal-week-days span");
    expect([...days].map((s) => s.textContent)).toEqual(["D1", "D2", "D3", "D4", "D5", "D6", "D7"]);
    // 周卡顺序 W1..W31
    expect(cards[0].id).toBe("cal-week-1");
    expect(cards[30].id).toBe("cal-week-31");

    // lane：杯赛（14）第一 lane，联赛（13）第二 lane
    const b201 = calBlock(1, "6 / 8"); // 201 W1 D6-D7，top lane2
    expect(b201.style.gridRow).toBe("2");
    expect(b201.className).toContain("top");
    expect(b201.className).toContain("is-draft");
    const b211 = calBlock(2, "2 / 4"); // 211 W2 D2-D3，cup lane1
    expect(b211.style.gridRow).toBe("1");
    expect(b211.className).toContain("cup");
    // 211 有硬冲突（141）：hard 数字角标优先
    expect(b211.querySelector(".cal-flag.hard")?.textContent).toBe("1");
    // 202 只有 report（105）：report 角标；savedSegmentIds 命中，显示已保存而非草稿
    const b202 = calBlock(2, "6 / 8");
    expect(b202.querySelector(".cal-flag.report")?.textContent).toBe("1");
    expect(b202.className).toContain("is-saved");
    expect(b202.className).not.toContain("is-draft");
    // 214 已公布锁定：is-locked，不再虚线
    const b214 = calBlock(8, "2 / 4");
    expect(b214.className).toContain("is-locked");
    expect(b214.className).not.toContain("is-draft");
  });

  it("移动端只读说明常驻 DOM（P0-5：jsdom 不求值媒体查询，≤900px 的显隐由 styles.css 静态锁守）", async () => {
    mountPage();
    await flush();
    await flush();
    const note = host!.querySelector(".cal-mobile-note");
    expect(note).toBeTruthy();
    expect(note!.textContent).toBe("移动端仅查看，编辑请用桌面端");
    // 点开详情：说明不是写操作入口，详情表保持 主队/客队/开球档位/状态 四列，无内部编号列
    await click(calBlock(2, "2 / 4")); // 211 无已排时刻 → 空表提示
    const head = host!.querySelector(".cal-match-table thead")!;
    expect([...head.querySelectorAll("th")].map((th) => th.textContent)).toEqual([
      "主队",
      "客队",
      "开球档位",
      "状态",
    ]);
  });

  it("块标签：跨日块 = 别名 + 轮号（顶级/冠军杯），单日块只显示轮号、无别名，页面上没有孤立的「轮」", async () => {
    mountPage();
    await flush();
    await flush();

    // 跨日块：别名（空间不够时省略号让位）+ 轮号（mono 记号，不收缩）分 span（textContent 无空格，间距是 CSS gap）
    const b201 = calBlock(1, "6 / 8");
    expect(b201.querySelector(".cal-label")?.textContent).toBe("顶级1");
    expect(b201.querySelector(".cal-alias")?.textContent).toBe("顶级");
    expect(b201.querySelector(".cal-round")?.textContent).toBe("1");
    expect(calBlock(2, "2 / 4").querySelector(".cal-label")?.textContent).toBe("冠军杯1");
    expect(calBlock(2, "6 / 8").querySelector(".cal-label")?.textContent).toBe("顶级2");
    // 带体检角标的块挂 has-flag（带角标的块不显示场次数的 CSS 挂钩）
    expect(calBlock(2, "2 / 4").className).toContain("has-flag");

    // 单日块（230 W11 D6-D6）：只放轮号，没有别名 span
    const single = calBlock(11, "6 / 7");
    expect(single.querySelector(".cal-label")?.textContent).toBe("5");
    expect(single.querySelector(".cal-alias")).toBeNull();

    // 全页没有任何标签文本是孤立的「轮」（旧 split(" ").pop() 规则的残留）
    const labels = [...host!.querySelectorAll(".cal-label")].map((l) => l.textContent);
    expect(labels.length).toBeGreaterThan(0);
    for (const text of labels) expect(text).not.toBe("轮");
  });

  it("块结构：.cal-head 把标签与角标绑成一组，场次数是它的兄弟（放不下时整段折行隐藏，不再半截）", async () => {
    mountPage();
    await flush();
    await flush();

    // 带角标的跨日块（211：hard 角标 1）：标签与角标都在 .cal-head 里，场次数是块的直接子元素
    const flagged = calBlock(2, "2 / 4");
    const head = flagged.querySelector(":scope > .cal-head");
    expect(head).toBeTruthy();
    expect(head!.querySelector(":scope > .cal-label > .cal-alias")?.textContent).toBe("冠军杯");
    expect(head!.querySelector(":scope > .cal-label > .cal-round")?.textContent).toBe("1");
    expect(head!.querySelector(":scope > .cal-flag.hard")?.textContent).toBe("1");
    const meta = flagged.querySelector(":scope > .cal-meta");
    expect(meta?.textContent).toBe("4/4");
    expect(head!.contains(meta)).toBe(false);

    // 没有角标的块结构一致：.cal-head 里只有标签
    const plain = calBlock(1, "6 / 8"); // 201：无违规
    expect(plain.querySelector(":scope > .cal-head > .cal-label > .cal-alias")?.textContent).toBe("顶级");
    expect(plain.querySelector(".cal-flag")).toBeNull();
    expect(plain.querySelector(":scope > .cal-meta")?.textContent).toBe("4/4");

    // 单日块：.cal-head 里只有轮号
    expect(calBlock(11, "6 / 7").querySelector(":scope > .cal-head")?.textContent).toBe("5");
  });

  it("详情栏场次表：表头 主队/客队/开球档位/状态，行内出队名（不展示内部编号）", async () => {
    mountPage();
    await flush();
    await flush();
    await click(calBlock(1, "6 / 8"));
    const table = host!.querySelector(".cal-match-table")!;
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "主队",
      "客队",
      "开球档位",
      "状态",
    ]);
    const row = table.querySelector("tbody tr")!;
    expect(row.getAttribute("data-match-id")).toBe("101");
    expect(row.textContent).not.toContain("#101");
    expect(row.textContent).toContain("红一");
    expect(row.textContent).toContain("蓝二");
    expect(row.textContent).toContain("第 1 周 · 周六 17:30");
  });

  it("详情栏空表：colSpan 为 4（列数对齐主客队补列）", async () => {
    mountPage();
    await flush();
    await flush();
    await click(calBlock(2, "2 / 4")); // 211 无已排时刻 → 空表提示
    const tip = host!.querySelector(".cal-match-table tbody td")!;
    expect(tip.getAttribute("colSpan")).toBe("4");
  });

  it("空队名兜底：placements 的 homeTeamName/awayTeamName 为 null 时补「主队」「客队」（旧后端 / entry 悬空口径，P0 回归）", async () => {
    // 本用例单独覆写 apiMock：给段 201 追加一场两队名都缺失的场次（不污染其他用例的夹具）
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") {
        const base = overviewFixture();
        return {
          ...base,
          placements: [
            ...base.placements,
            {
              matchId: 102,
              segmentId: 201,
              week: 1,
              day: 7,
              time: "18:00",
              override: false,
              reason: null,
              homeTeamName: null,
              awayTeamName: null,
            },
          ],
        };
      }
      if (path === "/api/admin/seasons/1/schedule/preview") return previewFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    await click(calBlock(1, "6 / 8")); // 段 201：#101 有队名，#102 队名缺失
    const row = host!.querySelector('.cal-match-table tbody tr[data-match-id="102"]')!;
    expect(row).toBeTruthy();
    const cells = [...row.querySelectorAll("td")].map((td) => td.textContent);
    expect(cells[0]).toBe("主队");
    expect(cells[1]).toBe("客队");
    // 有队名的行不受兜底影响（同一张表两种口径并存）
    const okRow = host!.querySelector('.cal-match-table tbody tr[data-match-id="101"]')!;
    expect(okRow.querySelectorAll("td")[0].textContent).toBe("红一");
    expect(okRow.querySelectorAll("td")[1].textContent).toBe("蓝二");
  });

  it("/admin/seasons 重定向：SeasonScheduleEntry 读当前赛季后 replace 到 /admin/seasons/:id/schedule（P0 回归）", async () => {
    // 本用例单独覆写 apiMock：重定向入口调 /api/admin/seasons/current（不进共享夹具，保持意外调用绊线）
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/current") return { id: 1, name: "S9" };
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    let path = "";
    function PathProbe() {
      const loc = useLocation();
      path = loc.pathname;
      return null;
    }
    mount(
      <MemoryRouter initialEntries={["/admin/seasons"]}>
        <Routes>
          <Route path="/admin/seasons" element={<><SeasonScheduleEntry /><PathProbe /></>} />
          <Route
            path="/admin/seasons/:seasonId/schedule"
            element={<><SeasonSchedulePage /><PathProbe /></>}
          />
        </Routes>
      </MemoryRouter>,
    );
    await flush();
    await flush();
    expect(path).toBe("/admin/seasons/1/schedule");
    // 落地页就是赛季排期工作台（赛历视图渲染出来），不再是「正在进入当前赛季排期…」的过渡态
    expect(host!.querySelector(".cal-view")).toBeTruthy();
    expect(host!.textContent).not.toContain("正在进入当前赛季排期");
  });

  it("点块出 inline 详情（场次/已定/没排时间 + violation reason），插在所在 4 周行末尾，再点收起", async () => {
    mountPage();
    await flush();
    await flush();

    // 201（W1）：有已排场次 #101，无冲突
    await click(calBlock(1, "6 / 8"));
    expect(host!.querySelector(".cal-detail-row")).toBeTruthy();
    expect(host!.querySelector(".cal-detail-row")!.previousElementSibling!.id).toBe("cal-week-4");
    const ins = host!.querySelector(".cal-detail-row")!;
    const stats = [...ins.querySelectorAll(".cal-stat")].map((s) => s.textContent);
    expect(stats).toEqual(["4场次", "4已定", "0没排时间", "0要看的冲突"]);
    expect(ins.querySelector("tbody tr")?.getAttribute("data-match-id")).toBe("101");
    expect(ins.querySelector("tbody tr")?.textContent).toContain("红一");
    expect(ins.querySelector("tbody tr")?.textContent).toContain("第 1 周 · 周六 17:30");
    expect(ins.querySelector(".cal-tag.ok")?.textContent).toBe("已定");
    expect(ins.querySelector(".cal-conflict-box")).toBeFalsy();

    // 收起（再点同一块）
    await click(calBlock(1, "6 / 8"));
    expect(host!.querySelector(".cal-detail-row")).toBeFalsy();

    // 211（W2）：硬冲突 141 → conflict-box hard + reason；无已排时刻 → 空表提示
    await click(calBlock(2, "2 / 4"));
    const box = host!.querySelector(".cal-detail-row .cal-conflict")!;
    expect(box.className).toContain("hard");
    expect(box.textContent).toContain("必须解决的时间冲突 1 处");
    expect(box.textContent).toContain("队伍 1 间隔 40.0h < 48h");
    expect(host!.querySelector(".cal-detail-row tbody")?.textContent).toContain("还没有已定的开球档位");
    await click(calBlock(2, "2 / 4"));
    expect(host!.querySelector(".cal-detail-row")).toBeFalsy();
  });

  it("Esc 清掉选中（详情收起）", async () => {
    mountPage();
    await flush();
    await flush();
    await click(calBlock(1, "6 / 8"));
    expect(host!.querySelector(".cal-detail-row")).toBeTruthy();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect(host!.querySelector(".cal-detail-row")).toBeFalsy();
  });

  it("视图切换改写 view 查询参数（calendar ↔ board），board 渲染矩阵", async () => {
    mountPage();
    await flush();
    await flush();
    expect(host!.querySelector(".cal-view")).toBeTruthy();

    await click(button("宽屏总览"));
    expect(lastSearch).toBe("view=board");
    expect(host!.querySelector(".season-board")).toBeTruthy();
    expect(host!.querySelector(".cal-view")).toBeFalsy();

    await click(button("赛历视图"));
    expect(lastSearch).toBe("view=calendar");
    expect(host!.querySelector(".cal-view")).toBeTruthy();
  });

  it("空 segments：空态文案 + 去赛事列表链接，不渲染周卡墙", async () => {
    apiMock.mockImplementation(async (path: string) => {
      apiCalls.push({ path, method: "GET" });
      if (path === "/api/admin/seasons/1/schedule")
        return { ...overviewFixture(), segments: [], placements: [], counts: { segments: 0, matches: 0, scheduled: 0, unscheduled: 0, unmatched: 0 } };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    expect(text()).toContain("本赛季还没有轮次安排");
    expect(text()).toContain("去赛事列表");
    expect(host!.querySelector(".cal-week")).toBeFalsy();
  });

  it("错误态：总览拉失败显示错误与重试，恢复后重新渲染", async () => {
    let failing = true;
    apiMock.mockImplementation(async (path: string) => {
      apiCalls.push({ path, method: "GET" });
      if (failing) throw new Error("D1 炸了");
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage();
    await flush();
    await flush();
    expect(text()).toContain("赛季总览加载失败");
    expect(text()).toContain("D1 炸了");
    expect(host!.querySelector(".cal-week")).toBeFalsy();

    failing = false;
    await click(button("重试"));
    expect(host!.querySelector(".cal-week")).toBeTruthy();
    expect(apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule").length).toBeGreaterThanOrEqual(2);
  });

  it("加载骨架：保留周卡结构（8 张骨架卡），不用居中 spinner", async () => {
    let resolveOverview: (v: unknown) => void = () => {};
    apiMock.mockImplementation(
      (path: string) =>
        new Promise((resolve) => {
          if (path === "/api/admin/seasons/1/schedule") {
            resolveOverview = resolve;
            return new Promise(() => {});
          }
          resolve(undefined);
          throw new Error(`意外的 api 调用：${path}`);
        }),
    );
    mountPage();
    await flush();
    expect(host!.querySelectorAll(".sk-week-card")).toHaveLength(8);
    expect(host!.querySelector(".cal-view")).toBeFalsy();
    await act(async () => {
      resolveOverview(overviewFixture());
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(host!.querySelector(".cal-view")).toBeTruthy();
    expect(host!.querySelector(".sk-week-card")).toBeFalsy();
  });
});

describe("赛季排期页 · 宽屏总览", () => {
  it("31 列矩阵 + 全季尺 + inspector；tile 显示场次数/锁 SVG/hard 角标", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    expect(host!.querySelectorAll(".sb-week-head")).toHaveLength(31);
    expect(host!.querySelectorAll(".sb-ruler-week")).toHaveLength(31);
    expect(host!.querySelector(".sb-inspector")!.textContent).toContain("点一个格子看详情");

    // tile：201（4 场，全部已定）、202（2/4）、211 硬冲突角标、214 锁 SVG
    const t201 = host!.querySelector('[data-seg="201"]')!;
    expect(t201.querySelector(".sb-count")?.textContent).toBe("4场");
    expect(t201.title).toContain("4/4 已定");
    const t202 = host!.querySelector('[data-seg="202"]')!;
    expect(t202.title).toContain("2/4 已定");
    const t211 = host!.querySelector('[data-seg="211"]')!;
    expect(t211.className).toContain("hard");
    expect(t211.querySelector(".sb-warn")?.textContent).toBe("1 冲突");
    const t214 = host!.querySelector('[data-seg="214"]')!;
    expect(t214.className).toContain("locked");
    expect(t214.querySelector("svg.sb-lock")).toBeTruthy();

    // 全季尺：有 hard 的周（W2）带红线
    expect(host!.querySelectorAll(".sb-ruler-week")[1]!.className).toContain("hard");
  });

  it("入口与文案：sb-note 数字由 boardMinWidth 推导（2000/1800），不再出现 1600", async () => {
    // 几何常量单一来源（BoardView 导出）：31 周舒适 1952 / 紧凑 1704
    expect(BOARD_LANE_COL).toBe(216);
    expect(BOARD_COL.comfort).toBe(56);
    expect(BOARD_COL.compact).toBe(48);
    expect(boardMinWidth(31, "comfort")).toBe(1952);
    expect(boardMinWidth(31, "compact")).toBe(1704);

    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();
    const note = host!.querySelector(".sb-note")!.textContent!;
    // 1952 → ceil 到百位 2000；1704 → 1800（文案数字不手写，随周数/常量推导）
    expect(note).toContain("2000");
    expect(note).toContain("1800");
    expect(note).toContain("横向滚动");
    expect(note).not.toContain("1600");
  });

  it("移动端（matchMedia 命中 ≤768）：不渲染宽屏入口，?view=board 回退赛历视图", async () => {
    const original = window.matchMedia;
    try {
      window.matchMedia = ((query: string) => ({
        matches: query === "(max-width: 768px)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      mountPage();
      await flush();
      await flush();
      expect(buttons().some((b) => b.textContent === "宽屏总览")).toBe(false);
      expect(buttons().some((b) => b.textContent === "赛历视图")).toBe(true);
      expect(host!.querySelector(".cal-view")).toBeTruthy();
      expect(host!.querySelector(".season-board")).toBeNull();

      // 直接打开 ?view=board 也按赛历渲染（URL 参数不动）
      mountPage("/admin/seasons/1/schedule?view=board");
      await flush();
      await flush();
      expect(host!.querySelector(".cal-view")).toBeTruthy();
      expect(host!.querySelector(".season-board")).toBeNull();
      expect(host!.querySelector(".sb-note")).toBeNull();
      // 回退不改写 URL：?view=board 原样保留（P0 回归——移动端只回退渲染，不动地址栏）
      expect(lastSearch).toBe("view=board");
    } finally {
      window.matchMedia = original;
    }
  });

  it("矩阵点 tile → inspector 标题 + 三格 stat + 场次表（含 conflict-box）", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    await click(host!.querySelector('[data-seg="201"]')!);
    const ins = host!.querySelector(".sb-inspector")!;
    expect(ins.querySelector(".sb-ins-head h2")?.textContent).toBe("来自第 1 周 · 联赛第 1 轮");
    const stats = [...ins.querySelectorAll(".sb-ins-stat")].map((s) => s.textContent);
    expect(stats).toEqual(["4场次", "4已定", "0没排时间"]);
    expect(ins.querySelector("tbody tr")?.getAttribute("data-match-id")).toBe("101");
    expect(ins.querySelector("tbody tr")?.textContent).toContain("红一");
    expect(ins.querySelector("tbody tr")?.textContent).toContain("第 1 周 · 周六 17:30");

    await click(host!.querySelector('[data-seg="211"]')!);
    const box = host!.querySelector(".sb-inspector .sb-conflict-box")!;
    expect(box.className).toContain("hard");
    expect(box.textContent).toContain("队伍 1 间隔 40.0h < 48h");
  });

  it("inspector 场次表：表头 主队/客队/开球档位/状态，行内出队名（与赛历详情同口径，不展示内部编号）", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();
    await click(host!.querySelector('[data-seg="201"]')!);
    const table = host!.querySelector(".sb-inspector .sb-match-table")!;
    expect([...table.querySelectorAll("thead th")].map((th) => th.textContent)).toEqual([
      "主队",
      "客队",
      "开球档位",
      "状态",
    ]);
    const row = table.querySelector("tbody tr")!;
    expect(row.getAttribute("data-match-id")).toBe("101");
    expect(row.textContent).not.toContain("#101");
    expect(row.textContent).toContain("红一");
    expect(row.textContent).toContain("蓝二");
    expect(row.textContent).toContain("第 1 周 · 周六 17:30");
    await click(host!.querySelector('[data-seg="211"]')!);
    expect((host!.querySelector(".sb-match-table tbody td") as HTMLElement).getAttribute("colSpan")).toBe("4");
  });

  it("键盘：方向键在矩阵内移动选中（左右 = 段序，上下 = 同周换 lane），Esc 清选中", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    const key = (k: string) =>
      act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
      });
    const selected = () => host!.querySelectorAll(".sb-tile.selected").length;

    await key("ArrowRight"); // 无选中 → 第一段（cup lane 优先 = 211）
    await flush();
    expect(host!.querySelector(".sb-tile.selected")?.getAttribute("data-seg")).toBe("211");
    await key("ArrowDown"); // 同周换 lane：211 → 202（top）
    await flush();
    expect(host!.querySelector(".sb-tile.selected")?.getAttribute("data-seg")).toBe("202");
    await key("ArrowLeft"); // 段序后退：202 → 201（cup lane 的 W1 无段，序列里 201 在 202 前面）
    await flush();
    expect(host!.querySelector(".sb-tile.selected")?.getAttribute("data-seg")).toBe("201");
    await key("ArrowRight"); // 段序前进：201 → 202
    await flush();
    expect(host!.querySelector(".sb-tile.selected")?.getAttribute("data-seg")).toBe("202");
    await key("Escape");
    await flush();
    expect(selected()).toBe(0);
    expect(host!.querySelector(".sb-inspector")!.textContent).toContain("点一个格子看详情");
  });

  it("看看三套排法弹层三栏 + 指标齐全 + 排法 C 硬冲突禁用「用这套」（沿用旧 403-429 口径）", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    await click(button("看看三套排法"));
    const sheets = [...host!.querySelectorAll(".sb-proposal")];
    expect(sheets).toHaveLength(3);
    const titles = sheets.map((c) => c.querySelector(".sb-proposal-top strong")?.textContent ?? "");
    expect(titles).toEqual(["排法 A", "排法 B", "排法 C"]);
    for (const card of sheets) {
      expect(card.textContent).toContain("必须解决");
      expect(card.textContent).toContain("最小间隔");
      expect(card.textContent).toContain("晚场占比");
      expect(card.textContent).toContain("最大连续负荷");
    }
    // 排法 C 有硬冲突：用这套禁用；A/B 可用
    const applyC = sheets[2].querySelector<HTMLButtonElement>(".sb-proposal > button.btn")!;
    expect(applyC.disabled).toBe(true);
    expect(sheets[0].querySelector<HTMLButtonElement>(".sb-proposal > button.btn")!.disabled).toBe(false);

    const previewCall = apiCalls.find((c) => c.path.endsWith("/preview"));
    expect(previewCall?.method).toBe("POST");
    expect(previewCall?.body).toEqual({});
  });

  it("「用这套」提交候选 key+hash 并刷新总览；toast 沿用 msg 文案", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();
    await click(button("看看三套排法"));

    const sheets = [...host!.querySelectorAll(".sb-proposal")];
    await click(sheets[0].querySelector("button.btn")!);

    const commitCall = apiCalls.find((c) => c.path.endsWith("/commit"));
    expect(commitCall?.body).toEqual({ key: "A", hash: HASH_A });
    // 提交后重新拉总览
    expect(apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule").length).toBeGreaterThanOrEqual(2);
    // toast（msg 范式）
    expect(host!.querySelector(".season-toast")?.textContent).toContain("已应用方案 A");
    expect(host!.querySelector(".season-toast")?.textContent).toContain("版本 r3");
  });

  it("公布在 hard>0 时 disabled（头部 + 版本卡都禁用并带 title）", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    const publish = button("公布");
    expect(publish.disabled).toBe(true);
    expect(publish.title).toContain("还有 1 处时间冲突没解决");
    // 版本卡：r2 已公布（变「补锁」）、r1 提交（公布）都因整季硬冲突禁用；恢复不受影响
    const revBtns = [...host!.querySelectorAll(".sb-rev-ops button")].map((b) => ({
      t: b.textContent,
      d: b.disabled,
      title: b.title,
    }));
    expect(revBtns[0].t).toBe("补锁");
    expect(revBtns[0].d).toBe(true);
    expect(revBtns[2].d).toBe(true);
    expect(revBtns[1].d).toBe(false);
    expect(revBtns[3].d).toBe(false);
    expect(revBtns[0].title).toContain("必须解决");
  });

  it("历史遗留（legacy）硬冲突不阻塞公布：按钮可用、提示里不算硬冲突", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      const legacy = {
        ...base,
        violations: base.violations.map((v) =>
          v.level === "hard" ? { ...v, legacy: true } : v
        ),
      };
      if (path === "/api/admin/seasons/1/schedule") return legacy;
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    const publish = button("公布");
    expect(publish.disabled).toBe(false);
    expect(publish.title).not.toContain("还有 1 处时间冲突没解决");
    expect(host!.querySelector(".season-conflict-pill")).toBeNull();
    expect(host!.textContent).not.toContain("处时间冲突必须先解决");
  });

  it("版本轨道：公布走 publish、恢复走 restore/1（confirm mock），成功后刷新并出 toast", async () => {
    // 整季无硬冲突时公布才可用：把 violations 换成只剩 report
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      const base = overviewFixture();
      const calm = { ...base, violations: base.violations.filter((v) => v.level === "report") };
      if (path === "/api/admin/seasons/1/schedule") return calm;
      if (path === "/api/admin/seasons/1/schedule/publish") return publishFixture();
      if (path === "/api/admin/seasons/1/schedule/restore/1") return restoreFixture();
      throw new Error(`意外的 api 调用：${path}`);
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    // 头部公布：POST publish body { revision: 2 }（最新版）
    await click(button("公布"));
    const publishCall = apiCalls.find((c) => c.path.endsWith("/publish"));
    expect(publishCall?.method).toBe("POST");
    expect(publishCall?.body).toEqual({ revision: 2 });
    expect(host!.querySelector(".season-toast")?.textContent).toContain("已公布 r2，锁定 2 段");

    // 版本卡恢复：POST restore/1（r1 卡的恢复按钮）
    const restoreBtn = [...host!.querySelectorAll(".sb-rev-item")][1]!.querySelector(".sb-rev-ops button:last-child")!;
    await click(restoreBtn);
    const restoreCall = apiCalls.find((c) => c.path.endsWith("/restore/1"));
    expect(restoreCall?.method).toBe("POST");
    expect(host!.querySelector(".season-toast")?.textContent).toContain("已回滚到 r1");
    expect(host!.querySelector(".season-toast")?.textContent).toContain("写回 2 场");
    expect(host!.querySelector(".season-toast")?.textContent).toContain("跳过 1 场");
  });

  it("冲突弹层「应用建议」：只对该段求解并提交最优候选（segmentId 211）", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    await click(host!.querySelector('[data-seg="211"]')!);
    await click([...host!.querySelectorAll(".sb-link-btn")].find((b) => b.textContent === "看全部冲突")!);
    expect(host!.querySelector(".season-modal-backdrop")).toBeTruthy();
    expect(host!.querySelector(".season-sheet-head h2")!.textContent).toContain("全季时间冲突 · 3 处");

    await click([...host!.querySelectorAll(".sb-conflict-row")][0].querySelector("button")!);
    const previewCall = apiCalls.find((c) => c.path.endsWith("/preview") && (c.body as { segmentIds?: number[] })?.segmentIds);
    expect(previewCall?.body).toEqual({ segmentIds: [211] });
    const commitCall = apiCalls.find((c) => c.path.endsWith("/commit"));
    // 三套候选里 A 最优（硬 0 软 1）
    expect(commitCall?.body).toEqual({ key: "A", hash: HASH_A, segmentIds: [211] });
    expect(host!.querySelector(".season-toast")?.textContent).toContain("已应用建议（方案 A）");
  });

  it("「打开开球时刻」跳转 /admin/t/14?tab=kickoff&segment=211：KickoffTab 选中 211（High-1 等价）", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
      if (path === "/api/admin/tournaments/14") return DETAIL14;
      if (path === "/api/admin/tournaments/14/standings-health")
        return { ok: true, healthy: true, pending: [], mismatches: [] };
      if (path === "/api/admin/tournaments/14/windows")
        return {
          windows: [
            {
              id: 211,
              seasonId: 1,
              stream: "group",
              round: 1,
              leg: null,
              week: 2,
              dayStart: 2,
              dayEnd: 3,
              lockedAt: null,
              matchCount: 4,
              scheduledCount: 4,
              playableCount: 4,
              hasOverride: false,
            },
            {
              id: 214,
              seasonId: 1,
              stream: "elim",
              round: 2,
              leg: 1,
              week: 8,
              dayStart: 2,
              dayEnd: 3,
              lockedAt: "2026-11-01T00:00:00Z",
              matchCount: 2,
              scheduledCount: 2,
              playableCount: 2,
              hasOverride: false,
            },
          ],
        };
      const m = path.match(/\/api\/admin\/tournaments\/(\d+)\/windows\/(\d+)\/schedule$/);
      if (m)
        return {
          window: {
            id: Number(m[2]),
            stream: "group",
            round: 1,
            leg: null,
            week: 2,
            dayStart: 2,
            dayEnd: 3,
            overridden: false,
            simultaneous: false,
            lockedAt: null,
          },
          matches: [],
          violations: [],
          blocked: null,
        };
      throw new Error(`意外的 api 调用：${path}`);
    });
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    await click(host!.querySelector('[data-seg="211"]')!);
    await click([...host!.querySelectorAll(".sb-ins-actions button")].find((b) => b.textContent === "打开开球时刻")!);
    await flush();
    await flush();

    // 路由真的跳过去了，且 KickoffTab 按段属赛事拉窗口并选中 211
    expect(lastSearch).toContain("tab=kickoff&segment=211");
    expect(lastSearch).toContain("tname=");
    expect(host!.querySelector("select")!.value).toBe("211");
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/14/windows")).toBe(true);
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/14/windows/211/schedule")).toBe(true);
  });
});

describe("TournamentManage 深链：?tab=kickoff&segment=…（等价旧 High-1）", () => {
  beforeEach(() => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/tournaments/14") return DETAIL14;
      if (path === "/api/admin/tournaments/14/standings-health")
        return { ok: true, healthy: true, pending: [], mismatches: [] };
      if (path === "/api/admin/tournaments/14/windows")
        return {
          windows: [
            {
              id: 211,
              seasonId: 1,
              stream: "group",
              round: 1,
              leg: null,
              week: 2,
              dayStart: 2,
              dayEnd: 3,
              lockedAt: null,
              matchCount: 4,
              scheduledCount: 4,
              playableCount: 4,
              hasOverride: false,
            },
            {
              id: 214,
              seasonId: 1,
              stream: "elim",
              round: 2,
              leg: 1,
              week: 8,
              dayStart: 2,
              dayEnd: 3,
              lockedAt: "2026-11-01T00:00:00Z",
              matchCount: 2,
              scheduledCount: 2,
              playableCount: 2,
              hasOverride: false,
            },
          ],
        };
      const m = path.match(/\/api\/admin\/tournaments\/(\d+)\/windows\/(\d+)\/schedule$/);
      if (m)
        return {
          window: {
            id: Number(m[2]),
            stream: "group",
            round: 1,
            leg: null,
            week: 2,
            dayStart: 2,
            dayEnd: 3,
            overridden: false,
            simultaneous: false,
            lockedAt: null,
          },
          matches: [],
          violations: [],
          blocked: null,
        };
      throw new Error(`意外的 api 调用：${path}`);
    });
  });

  it("mount 带 /admin/t/14?tab=kickoff&segment=211&tname=… → KickoffTab 选中 211 且拉 14/windows", async () => {
    mountPage("/admin/t/14?tab=kickoff&segment=211&tname=" + encodeURIComponent("S9 | 冠军杯"));
    await flush();
    await flush();

    expect(host!.querySelector("select")!.value).toBe("211");
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/14/windows")).toBe(true);
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/14/windows/211/schedule")).toBe(true);
    expect(text()).toContain("排期 · 单段下钻");
  });
});

describe("旧 KickoffTab：单段下钻入口（自 season.overview.ui.test.tsx 原样迁移）", () => {
  beforeEach(() => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/tournaments/13/windows")
        return {
          windows: [
            {
              id: 201,
              seasonId: 1,
              stream: "league",
              round: 1,
              leg: null,
              week: 1,
              dayStart: 6,
              dayEnd: 7,
              lockedAt: null,
              matchCount: 4,
              scheduledCount: 4,
              playableCount: 4,
              hasOverride: false,
            },
            {
              id: 202,
              seasonId: 1,
              stream: "league",
              round: 2,
              leg: null,
              week: 2,
              dayStart: 6,
              dayEnd: 7,
              lockedAt: null,
              matchCount: 4,
              scheduledCount: 2,
              playableCount: 4,
              hasOverride: false,
            },
          ],
        };
      // 14 号赛事（冠军杯）的窗口：跨赛事下钻（High-1）用的就是这份清单
      if (path === "/api/admin/tournaments/14/windows")
        return {
          windows: [
            {
              id: 211,
              seasonId: 1,
              stream: "group",
              round: 1,
              leg: null,
              week: 2,
              dayStart: 2,
              dayEnd: 3,
              lockedAt: null,
              matchCount: 4,
              scheduledCount: 4,
              playableCount: 4,
              hasOverride: false,
            },
            {
              id: 214,
              seasonId: 1,
              stream: "elim",
              round: 2,
              leg: 1,
              week: 8,
              dayStart: 2,
              dayEnd: 3,
              lockedAt: "2026-11-01T00:00:00Z",
              matchCount: 2,
              scheduledCount: 2,
              playableCount: 2,
              hasOverride: false,
            },
          ],
        };
      const m = path.match(/\/api\/admin\/tournaments\/(\d+)\/windows\/(\d+)\/schedule$/);
      if (m)
        return {
          window: {
            id: Number(m[2]),
            stream: "league",
            round: Number(m[2]) === 202 ? 2 : 1,
            leg: null,
            week: Number(m[2]) === 202 ? 2 : 1,
            dayStart: 6,
            dayEnd: 7,
            overridden: false,
            simultaneous: false,
            lockedAt: null,
          },
          matches: [],
          violations: [],
          blocked: null,
        };
      throw new Error(`意外的 api 调用：${path}`);
    });
  });

  it("传 drill 时直接选中该段（跳转参数改为 drill.segmentId）", async () => {
    mount(
      <KickoffTab
        detail={DETAIL}
        reload={() => {}}
        drill={{ segmentId: 202, tournamentId: 13, tournamentName: "S9 | 顶级联赛" }}
      />,
    );
    await flush();
    await flush();

    const select = host!.querySelector<HTMLSelectElement>("select")!;
    expect(select.value).toBe("202");
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/13/windows/202/schedule")).toBe(true);
    expect(text()).toContain("排期 · 单段下钻");
  });

  it("High-1：跨赛事段下钻 —— 窗口清单与下钻请求都切到段属赛事", async () => {
    mount(
      <KickoffTab
        detail={DETAIL}
        reload={() => {}}
        drill={{ segmentId: 211, tournamentId: 14, tournamentName: "S9 | 冠军杯" }}
      />,
    );
    await flush();
    await flush();

    // 窗口清单拉的是 14 号赛事（段属赛事），不再拿 13 的清单硬找 211
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/14/windows")).toBe(true);
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/13/windows")).toBe(false);
    const select = host!.querySelector<HTMLSelectElement>("select")!;
    expect(select.value).toBe("211");
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/14/windows/211/schedule")).toBe(true);
    // 页头点明自己在编辑谁的段
    expect(text()).toContain("从赛季总览下钻：【S9 | 冠军杯】");
  });

  it("不传 drill 时保持旧行为：默认挑第一个有场次的窗口", async () => {
    mount(<KickoffTab detail={DETAIL} reload={() => {}} />);
    await flush();
    await flush();

    const select = host!.querySelector<HTMLSelectElement>("select")!;
    expect(select.value).toBe("201");
    expect(apiCalls.some((c) => c.path === "/api/admin/tournaments/13/windows/201/schedule")).toBe(true);
  });
});

describe("旧 KickoffTab：整季体检可见 + 硬冲突放行通道（Medium-3 / Medium-2，自 season.overview.ui.test.tsx 原样迁移）", () => {
  const WINDOW_202 = {
    id: 202,
    seasonId: 1,
    stream: "league",
    round: 2,
    leg: null,
    week: 2,
    dayStart: 6,
    dayEnd: 7,
    lockedAt: null,
    matchCount: 4,
    scheduledCount: 2,
    playableCount: 4,
    hasOverride: false,
  };
  const PREVIEW_BODY = {
    proposalHash: "a".repeat(64),
    matches: [] as unknown[],
    conflicts: [] as unknown[],
    // 整季体检：141 是别的段的 override 场，与本窗口 202 无关却卡着 canCommit —— 页面必须能看见
    seasonViolations: [
      {
        matchId: 141,
        level: "hard",
        reason: "队伍 1 间隔 40.0h < 48h",
        teamId: 1,
        segmentId: 211,
        relatedMatchId: 101,
      },
    ],
    canCommit: false,
    unscheduled: [],
  };

  beforeEach(() => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      if (path === "/api/admin/tournaments/13/windows") return { windows: [WINDOW_202] };
      if (path === "/api/admin/tournaments/13/windows/202/schedule")
        return {
          window: {
            id: 202,
            stream: "league",
            round: 2,
            leg: null,
            week: 2,
            dayStart: 6,
            dayEnd: 7,
            overridden: false,
            simultaneous: false,
            lockedAt: null,
          },
          matches: [],
          violations: [],
          blocked: null,
        };
      if (path === "/api/admin/tournaments/13/windows/202/schedule/preview") return PREVIEW_BODY;
      if (path === "/api/admin/tournaments/13/windows/202/schedule/commit")
        return { ok: true, count: 4, conflicts: [], revision: 2 };
      throw new Error(`意外的 api 调用：${path}`);
    });
  });

  it("整季体检渲染出来，canCommit=false 时不再只剩「0 条硬冲突」", async () => {
    mount(<KickoffTab detail={DETAIL} reload={() => {}} />);
    await flush();
    await flush();
    await click(button("生成提案"));

    // 生成提案的回执带上整季体检计数
    expect(text()).toContain("整季体检 1 条（硬 1）");
    // 明细列表：场次 + 关联场 + 原因
    expect(text()).toContain("整季体检（提交门槛）：1 条");
    expect(text()).toContain("#141（与 #101 相邻）");
    expect(text()).toContain("间隔 40.0h < 48h");
    // 门槛提示指向整季口径，且给出放行通道
    expect(text()).toContain("整季体检有 1 条硬冲突，提交会被拒");
    expect(text()).toContain("填放行理由");
  });

  it("canCommit=false 时提交按钮仍可点：填放行理由 → commit 带 reason", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("141 是带理由改出去的补赛，历史冲突无解");

    mount(<KickoffTab detail={DETAIL} reload={() => {}} />);
    await flush();
    await flush();
    await click(button("生成提案"));
    await click(button("提交"));

    const commitCall = apiCalls.find((c) => c.path.endsWith("/schedule/commit"));
    expect(commitCall?.body).toEqual({
      proposalHash: "a".repeat(64),
      reason: "141 是带理由改出去的补赛，历史冲突无解",
    });
    expect(prompt).toHaveBeenCalled();
    expect(text()).toContain("已带放行理由提交到赛程");
  });

  it("放行理由留空/取消都不发请求", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(window, "prompt").mockReturnValue("");

    mount(<KickoffTab detail={DETAIL} reload={() => {}} />);
    await flush();
    await flush();
    await click(button("生成提案"));
    await click(button("提交"));

    expect(apiCalls.some((c) => c.path.endsWith("/schedule/commit"))).toBe(false);
    expect(text()).toContain("有整季硬冲突时必须填放行理由才能提交");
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

  it("赛历块标签与 title：决赛阶段 15–20 从映射取（39 号 display 20 而非 round+14=17）；没有映射行的段回落裸 round", async () => {
    mountPage();
    await flush();
    await flush();

    // 决赛阶段：块短记号 = displayRound，title 全称 = 决赛阶段第 N 轮，不再出现「季后赛第 1 轮」
    const b37 = calBlock(23, "5 / 8");
    expect(b37.querySelector(".cal-round")?.textContent).toBe("15");
    expect(b37.querySelector(".cal-label")?.textContent).toBe("次级15");
    expect(b37.getAttribute("title")).toContain("S9 | 次级联赛 · 决赛阶段第 15 轮");
    expect(b37.getAttribute("title")).not.toContain("季后赛");
    // 39 号窗口 displayRound=20：若组件自作聪明 round+14 会显示 17 —— 这里钉死 20
    const b39 = calBlock(25, "5 / 8");
    expect(b39.querySelector(".cal-round")?.textContent).toBe("20");
    expect(b39.getAttribute("title")).toContain("决赛阶段第 20 轮");

    // 升级附加赛：不出轮次数字，短记号「附加」
    const b43 = calBlock(30, "2 / 4");
    expect(b43.querySelector(".cal-round")?.textContent).toBe("附加");
    expect(b43.getAttribute("title")).toContain("升级附加赛 · 首回合");
    const b44 = calBlock(30, "6 / 8");
    expect(b44.querySelector(".cal-round")?.textContent).toBe("附加");
    expect(b44.getAttribute("title")).toContain("升级附加赛 · 次回合");

    // 冠军杯：小组赛第 1 轮 / 阶段名进 title 与详情，块短记号保持数字预算（「1/4 决赛」会挤爆单日块）
    expect(calBlock(8, "2 / 4").querySelector(".cal-round")?.textContent).toBe("1");
    expect(calBlock(8, "2 / 4").getAttribute("title")).toContain("小组赛第 1 轮");
    const b48 = calBlock(20, "2 / 4");
    expect(b48.querySelector(".cal-round")?.textContent).toBe("1");
    expect(b48.getAttribute("title")).toContain("1/4 决赛（第 1 回合）");
    expect(calBlock(24, "2 / 4").querySelector(".cal-round")?.textContent).toBe("2");
    expect(calBlock(24, "2 / 4").getAttribute("title")).toContain("半决赛（第 1 回合）");
    const b52 = calBlock(31, "6 / 7");
    expect(b52.querySelector(".cal-round")?.textContent).toBe("3");
    expect(b52.getAttribute("title")).toContain("S9 | 冠军杯 · 决赛 · ");
    expect(b52.getAttribute("title")).not.toContain("（第");

    // 顶级 22 号窗口照旧出 22；99 号段没有映射行 → 回落裸 round 5（旧后端口径回归锁）
    expect(calBlock(28, "6 / 8").querySelector(".cal-round")?.textContent).toBe("22");
    expect(calBlock(11, "6 / 7").querySelector(".cal-round")?.textContent).toBe("5");
  });

  it("赛历详情栏：h2 与 badge 走映射口径（决赛阶段 / 升级附加赛 · 首回合 / 1/4 决赛）", async () => {
    mountPage();
    await flush();
    await flush();

    await click(calBlock(23, "5 / 8")); // 37
    const badge37 = host!.querySelector(".cal-detail-row .cal-badge")!;
    expect(badge37.textContent).toBe("S9 | 次级联赛 · 决赛阶段");
    expect(host!.querySelector(".cal-detail-row h2")?.textContent).toBe("第 23 周 · 决赛阶段第 15 轮");

    await click(calBlock(30, "2 / 4")); // 43
    expect(host!.querySelector(".cal-detail-row h2")?.textContent).toBe("第 30 周 · 升级附加赛 · 首回合");
    expect(host!.querySelector(".cal-detail-row .cal-badge")!.textContent).toBe("S9 | 次级联赛 · 升级附加赛");

    await click(calBlock(20, "2 / 4")); // 48
    expect(host!.querySelector(".cal-detail-row h2")?.textContent).toBe("第 20 周 · 1/4 决赛（第 1 回合）");
    expect(host!.querySelector(".cal-detail-row .cal-badge")!.textContent).toBe("S9 | 冠军杯 · 淘汰赛");

    await click(calBlock(11, "6 / 7")); // 99：没有映射行 → 旧口径（流别 + 裸 round）
    expect(host!.querySelector(".cal-detail-row h2")?.textContent).toBe("第 11 周 · 联赛第 5 轮");
    expect(host!.querySelector(".cal-detail-row .cal-badge")!.textContent).toBe("S9 | 顶级联赛 · 联赛");
  });

  it("宽屏总览：tile meta / lane 汇总 / inspector 全走映射口径；冠军杯阶段名不是裸 round 数字", async () => {
    mountPage("/admin/seasons/1/schedule?view=board");
    await flush();
    await flush();

    // tile meta：流别改口「决赛阶段 / 升级附加赛」，无映射的 99 回落「联赛」
    expect(host!.querySelector('.sb-tile[data-seg="37"] .sb-meta')?.textContent).toBe("决赛阶段 · 0/2");
    expect(host!.querySelector('.sb-tile[data-seg="43"] .sb-meta')?.textContent).toBe("升级附加赛 · 0/2");
    expect(host!.querySelector('.sb-tile[data-seg="52"] .sb-meta')?.textContent).toBe("淘汰赛 · 0/2");
    expect(host!.querySelector('.sb-tile[data-seg="99"] .sb-meta')?.textContent).toBe("联赛 · 0/2");

    // tile title 的轮次全称（含 决赛阶段第 N 轮 / 阶段名（第 1 回合））
    expect(host!.querySelector('.sb-tile[data-seg="39"]')?.getAttribute("title")).toContain("决赛阶段第 20 轮");
    expect(host!.querySelector('.sb-tile[data-seg="48"]')?.getAttribute("title")).toContain("1/4 决赛（第 1 回合）");

    // lane 汇总：次级 6 段聚合出 联赛 / 决赛阶段 / 升级附加赛，不再有「季后赛」
    const subLane = [...host!.querySelectorAll(".sb-lane-label")].find((l) =>
      l.textContent?.includes("S9 | 次级联赛"),
    )!;
    expect(subLane.querySelector(".meta")?.textContent).toBe("6 轮 · 联赛 / 决赛阶段 / 升级附加赛");

    // inspector：badge 流别 + h2 轮次全称
    await click(host!.querySelector('.sb-tile[data-seg="48"]')!);
    expect(host!.querySelector(".sb-ins-head .sb-badge")?.textContent).toBe("S9 | 冠军杯 · 淘汰赛");
    expect(host!.querySelector(".sb-ins-head h2")?.textContent).toBe("来自第 20 周 · 1/4 决赛（第 1 回合）");

    await click(host!.querySelector('.sb-tile[data-seg="44"]')!);
    expect(host!.querySelector(".sb-ins-head h2")?.textContent).toBe("来自第 30 周 · 升级附加赛 · 次回合");
  });

  it("单段下钻页（KickoffTab）：窗口下拉按映射出「决赛阶段第 15 轮 / 升级附加赛 · 首回合 / 阶段名」，无映射行回落旧文案", async () => {
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
      // 次级联赛（tournament 2）的窗口清单：37=决赛阶段、43=升级附加赛、99=无映射行
      if (path === "/api/admin/tournaments/2/windows")
        return {
          windows: [
            { id: 23, seasonId: 1, stream: "league", round: 1, leg: null, week: 5, dayStart: 6, dayEnd: 7, lockedAt: null, matchCount: 4, scheduledCount: 0, playableCount: 4, hasOverride: false, stageRoundMapping: { displayRound: 1 } },
            { id: 37, seasonId: 1, stream: "playoff", round: 1, leg: null, week: 23, dayStart: 5, dayEnd: 7, lockedAt: null, matchCount: 2, scheduledCount: 0, playableCount: 2, hasOverride: false, stageRoundMapping: { displayRound: 15 } },
            { id: 43, seasonId: 1, stream: "playoff", round: 0, leg: 1, week: 30, dayStart: 2, dayEnd: 3, lockedAt: null, matchCount: 1, scheduledCount: 0, playableCount: 1, hasOverride: false, stageRoundMapping: { displayRound: null } },
            { id: 99, seasonId: 1, stream: "playoff", round: 6, leg: null, week: 28, dayStart: 6, dayEnd: 7, lockedAt: null, matchCount: 0, scheduledCount: 0, playableCount: 0, hasOverride: false },
          ],
        };
      // 冠军杯（tournament 3）的窗口清单：48=1/4 决赛、52=决赛
      if (path === "/api/admin/tournaments/3/windows")
        return {
          windows: [
            { id: 45, seasonId: 1, stream: "group", round: 1, leg: null, week: 8, dayStart: 2, dayEnd: 3, lockedAt: null, matchCount: 4, scheduledCount: 0, playableCount: 4, hasOverride: false, stageRoundMapping: { displayRound: 1 } },
            { id: 48, seasonId: 1, stream: "elim", round: 1, leg: 1, week: 20, dayStart: 2, dayEnd: 3, lockedAt: null, matchCount: 4, scheduledCount: 0, playableCount: 4, hasOverride: false, stageRoundMapping: { displayRound: 1 } },
            { id: 52, seasonId: 1, stream: "elim", round: 3, leg: null, week: 31, dayStart: 6, dayEnd: 6, lockedAt: null, matchCount: 1, scheduledCount: 0, playableCount: 1, hasOverride: false, stageRoundMapping: { displayRound: 3 } },
          ],
        };
      const m = path.match(/\/api\/admin\/tournaments\/(\d+)\/windows\/(\d+)\/schedule$/);
      if (m)
        return {
          window: { id: Number(m[2]), stream: "playoff", round: 1, leg: null, week: 23, dayStart: 5, dayEnd: 7, overridden: false, simultaneous: false, lockedAt: null },
          matches: [],
          violations: [],
          blocked: null,
        };
      throw new Error(`意外的 api 调用：${path}`);
    });

    mount(
      <KickoffTab
        detail={DETAIL}
        reload={() => {}}
        drill={{ segmentId: 37, tournamentId: 2, tournamentName: "S9 | 次级联赛" }}
      />,
    );
    await flush();
    await flush();
    let options = [...host!.querySelectorAll("select option")].map((o) => o.textContent);
    expect(options).toEqual([
      "第 5 周 · 联赛第 1 轮 · 4 场",
      "第 23 周 · 决赛阶段第 15 轮 · 2 场",
      "第 30 周 · 升级附加赛 · 首回合 · 1 场",
      // 无映射行 → 旧文案逐字节不变（页面不猜）
      "第 28 周 · 季后赛 第6轮（0 场）",
    ]);

    unmountCurrent();
    mount(
      <KickoffTab
        detail={DETAIL}
        reload={() => {}}
        drill={{ segmentId: 48, tournamentId: 3, tournamentName: "S9 | 冠军杯" }}
      />,
    );
    await flush();
    await flush();
    options = [...host!.querySelectorAll("select option")].map((o) => o.textContent);
    expect(options).toEqual([
      "第 8 周 · 小组赛第 1 轮 · 4 场",
      "第 20 周 · 1/4 决赛（第 1 回合） · 4 场",
      "第 31 周 · 决赛 · 1 场",
    ]);
  });
});
