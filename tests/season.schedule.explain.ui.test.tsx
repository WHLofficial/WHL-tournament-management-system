// @vitest-environment jsdom
// 赛季排期 · 解释（P2）：inspector 状态列行内「解释」，弹层列出 blockers（完整文案 + 级别）
// 和 alternatives（第 X 天 HH:MM（硬 N / 软 N / 报告 N））；已公布段只给「已公布，不能挪」；
// 点替代时刻只展示该时刻 counts（R62：不改排期）；请求失败面板保持打开显示服务端文案（R61）。
// 夹具：301 = 未公布段（两场），302 = 已公布段（一场）；另用 9199 的 null 落点验证置灰（R59）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import { BoardInspector } from "../src/pages/season/BoardView";
import { SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
import {
  explainSubject,
  type OverviewDto,
  type SeasonExplainDto,
  type SegmentDto,
} from "../src/pages/season/data";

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
/** POST /explain 的响应；用例按需改写 */
let explainResponse: SeasonExplainDto = { locked: false, blockers: [], alternatives: [] };
/** 模拟后端 400：POST /explain 直接抛服务端文案 */
let explainFails: string | null = null;

function segment301(): SegmentDto {
  return {
    id: 301,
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
    pool: { 2: [{ time: "18:00" }, { time: "21:00" }], 3: [{ time: "18:00" }] },
  };
}

function segment302(): SegmentDto {
  return {
    id: 302,
    tournamentId: 14,
    tournamentName: "S9 | 冠军杯",
    competition: "cup",
    stream: "group",
    round: 2,
    leg: null,
    week: 2,
    dayStart: 2,
    dayEnd: 3,
    lockedAt: "2026-11-01T00:00:00Z",
    hasOverride: false,
    matchCount: 1,
    scheduledCount: 1,
    playableCount: 1,
  };
}

function overviewFixture(): OverviewDto {
  return {
    season: { id: 1, name: "S9", weeks: 31 },
    counts: { segments: 2, matches: 3, scheduled: 3, unscheduled: 0, unmatched: 0, unplayable: 0 },
    segments: [segment301(), segment302()],
    placements: [
      { matchId: 9101, segmentId: 301, week: 1, day: 2, time: "18:00", override: false, reason: null, homeTeamName: "红一", awayTeamName: "蓝二" },
      { matchId: 9102, segmentId: 301, week: 1, day: 2, time: "21:00", override: false, reason: null, homeTeamName: "红三", awayTeamName: "蓝四" },
      { matchId: 9103, segmentId: 302, week: 2, day: 2, time: "19:00", override: false, reason: null, homeTeamName: "红五", awayTeamName: "蓝六" },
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
    pins: [],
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

async function mountInspector(placements: OverviewDto["placements"]): Promise<void> {
  unmountCurrent();
  host = document.createElement("div");
  host.id = "root";
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <BoardInspector
        seg={segment301()}
        status="saved"
        roundDisplay={{ stream: "联赛", round: "小组赛第 1 轮" }}
        violations={[]}
        placements={placements}
        pins={[]}
        lockedSegmentIds={new Set<number>()}
        busy={false}
        onJumpWeek={() => {}}
        onOpenKickoff={() => {}}
        onOpenConflicts={() => {}}
        onPin={() => {}}
        onUnpin={() => {}}
        onExplain={() => {}}
      />,
    );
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

/** inspector 里某个场次的行（按 #matchId 定位） */
function rowOf(matchId: number): HTMLElement {
  const rows = [...host!.querySelectorAll<HTMLElement>(".match-row[data-match-id], .sb-match-table tbody tr")];
  const found = rows.find(
    (r) => r.dataset.matchId === String(matchId) || (r.textContent ?? "").includes(`#${matchId}`),
  );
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

beforeEach(() => {
  apiCalls = [];
  explainFails = null;
  explainResponse = { locked: false, blockers: [], alternatives: [] };
  apiMock.mockImplementation(async (path: string, opts?: ApiOpts) => {
    apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
    if (path === "/api/admin/seasons/1/schedule") return overviewFixture();
    if (path === "/api/admin/seasons/1/schedule/explain") {
      if (explainFails) throw new Error(explainFails);
      return explainResponse;
    }
    throw new Error(`意外的 api 调用：${path}`);
  });
});

afterEach(() => {
  unmountCurrent();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("赛季排期 · 解释（宽屏总览 inspector）", () => {
  it("点「解释」：按当前落位发请求，面板显示完整 blockers（含级别）与替代时刻 counts；点替代只展示该时刻", async () => {
    explainResponse = {
      locked: false,
      blockers: [
        {
          matchId: 9101,
          level: "hard",
          reason: "队伍 1 间隔 24.0h < 48h（#9102）",
          teamId: 1,
          segmentId: 301,
          relatedMatchId: 9102,
          day: 2,
          time: "18:00",
        },
      ],
      alternatives: [
        { segmentId: 301, day: 3, time: "18:00", counts: { hard: 0, soft: 1, report: 2 } },
        { segmentId: 301, day: 3, time: "21:00", counts: { hard: 2, soft: 0, report: 0 } },
      ],
    };
    await mountPage();
    await click(host!.querySelector('[data-seg="301"]')!);
    const explain = rowButton(9101, "解释");
    expect(explain.disabled).toBe(false);
    await click(explain);

    // 请求体：segmentId/day/time 来自当前落位，不是页面别处的状态
    expect(apiCalls.find((c) => c.path.endsWith("/schedule/explain"))).toEqual({
      path: "/api/admin/seasons/1/schedule/explain",
      method: "POST",
      body: { matchId: 9101, segmentId: 301, day: 2, time: "18:00" },
    });

    const sheet = dialog()!;
    expect(sheet).not.toBeNull();
    expect(sheet.textContent).toContain("解释 #9101");
    // 完整违规文案 + 级别都要出现（R58：DTD 保留 level，不只 reason）
    expect(sheet.textContent).toContain("队伍 1 间隔 24.0h < 48h（#9102）");
    expect(sheet.textContent).toContain("必须解决");
    expect(sheet.textContent).toContain("第3天 18:00（硬 0 / 软 1 / 报告 2）");
    expect(sheet.textContent).toContain("第3天 21:00（硬 2 / 软 0 / 报告 0）");

    // 点替代时刻只展示该时刻 counts（R62），不发任何写请求
    const alt = [...sheet.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "第3天 18:00（硬 0 / 软 1 / 报告 2）",
    )!;
    await click(alt);
    expect(dialog()!.textContent).toContain("已选第3天 18:00");
    expect(dialog()!.textContent).toContain("不会自动改排期");
    expect(apiCalls.filter((c) => c.method !== "GET" && !c.path.endsWith("/schedule/explain"))).toEqual([]);
  });

  it("已公布段：面板显示 blockers，替代区只给「已公布，不能挪」（locked 不列 alternatives）", async () => {
    explainResponse = {
      locked: true,
      blockers: [
        {
          matchId: 9103,
          level: "soft",
          reason: "队伍 5 间隔 60.0h < 64h",
          teamId: 5,
          segmentId: 302,
          day: 2,
          time: "19:00",
        },
      ],
      alternatives: [],
    };
    await mountPage();
    await click(host!.querySelector('[data-seg="302"]')!);
    await click(rowButton(9103, "解释"));

    const sheet = dialog()!;
    expect(sheet.textContent).toContain("队伍 5 间隔 60.0h < 64h");
    expect(sheet.textContent).toContain("建议调整");
    expect(sheet.textContent).toContain("已公布，不能挪");
    expect(sheet.querySelectorAll(".sb-explain-alt").length).toBe(0);
  });

  it("请求失败：面板保持打开，显示服务端文案（R61）", async () => {
    explainFails = "时刻不合法：time 必须是 HH:MM";
    await mountPage();
    await click(host!.querySelector('[data-seg="301"]')!);
    await click(rowButton(9101, "解释"));

    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("解释 #9101");
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain("时刻不合法：time 必须是 HH:MM");
  });

  it("没有有效落点：解释入口置灰，hook 也不发请求（R59/R61）", async () => {
    const fixture = overviewFixture();
    fixture.placements.push({
      matchId: 9199,
      segmentId: null,
      week: 1,
      day: 3,
      time: "12:00",
      override: false,
      reason: null,
      homeTeamName: "红七",
      awayTeamName: "蓝八",
    });
    // 纯函数准入：无 placement / segmentId null 都返回 null（按钮据此禁用）
    expect(explainSubject(fixture, 9999)).toBeNull();
    expect(explainSubject(fixture, 9199)).toBeNull();
    expect(explainSubject(fixture, 9101)).toEqual({ segmentId: 301, day: 2, time: "18:00" });

    // 行级 UI：段未知的落点行按钮 disabled（正常行不 disabled）
    await mountInspector([
      fixture.placements[0],
      fixture.placements[3],
    ]);
    const stale = rowButton(9199, "解释");
    expect(stale.disabled).toBe(true);
    expect(stale.getAttribute("title")).toContain("没有有效落点");
    expect(rowButton(9101, "解释").disabled).toBe(false);
  });

  it("解释弹层迁入统一 Modal：Portal/sp-page、aria-modal、遮罩不关闭、Esc 关闭并归还焦点", async () => {
    await mountPage();
    await click(host!.querySelector('[data-seg="301"]')!);
    const trigger = rowButton(9101, "解释");
    trigger.focus();
    await click(trigger);

    const sheet = document.querySelector<HTMLElement>(".explain-sheet")!;
    expect(sheet).toBeTruthy();
    expect(sheet.getAttribute("role")).toBe("dialog");
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(sheet.getAttribute("aria-label")).toBe("解释 #9101");
    expect(sheet.classList.contains("season-sheet")).toBe(true);
    const layer = sheet.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(layer).toBeTruthy();
    expect(layer.classList.contains("sp-page")).toBe(true);
    expect(sheet.parentElement?.classList.contains("season-modal-backdrop")).toBe(true);
    expect(layer.parentElement).toBe(document.body);
    expect(sheet.closest("#root")).toBeNull();
    expect(host!.querySelector(".explain-sheet")).toBeNull();
    expect(document.activeElement).toBe(sheet);

    // closeOnBackdrop 默认 false：遮罩 mousedown 不关闭
    await backdropMouseDown(sheet.parentElement!);
    expect(document.querySelector(".explain-sheet")).toBeTruthy();

    // Esc 关闭，焦点归还「解释」触发按钮
    await pressEscape();
    expect(document.querySelector(".explain-sheet")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("窄屏抽屉里打开解释：解释层叠在抽屉 Modal 之上，Esc 只关解释层、抽屉保持打开", async () => {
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
    await click([...host!.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "开局 1–10")!);
    const triggerTile = host!.querySelector<HTMLElement>('[data-seg="301"]')!;
    triggerTile.focus();
    await click(triggerTile);

    const drawer = document.querySelector<HTMLElement>(".seg-drawer")!;
    expect(drawer).toBeTruthy();
    expect(drawer.getAttribute("role")).toBe("dialog");
    const row = [...drawer.querySelectorAll<HTMLElement>(".match-row[data-match-id]")].find(
      (r) => r.dataset.matchId === "9101",
    )!;
    const explainBtn = [...row.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "解释")!;
    explainBtn.focus();
    await click(explainBtn);

    const sheet = document.querySelector<HTMLElement>(".explain-sheet")!;
    expect(sheet).toBeTruthy();
    expect(sheet.getAttribute("aria-modal")).toBe("true");
    expect(sheet.getAttribute("aria-label")).toBe("解释 #9101");
    expect(sheet.closest("#root")).toBeNull();
    const layers = [...document.querySelectorAll<HTMLElement>("[data-whl-modal-layer]")];
    expect(layers).toHaveLength(2);
    const explainLayer = sheet.closest<HTMLElement>("[data-whl-modal-layer]")!;
    const drawerLayer = drawer.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(explainLayer).not.toBe(drawerLayer);
    expect(layers[layers.length - 1]).toBe(explainLayer);
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(true);
    expect(drawerLayer.hasAttribute("inert")).toBe(true);
    expect(explainLayer.hasAttribute("inert")).toBe(false);

    // Esc 只关解释层，抽屉保持打开，焦点回到抽屉里的「解释」触发按钮
    await pressEscape();
    expect(document.querySelector(".explain-sheet")).toBeNull();
    const stillOpen = document.querySelector<HTMLElement>(".seg-drawer");
    expect(stillOpen).toBeTruthy();
    expect(stillOpen!.getAttribute("role")).toBe("dialog");
    expect(drawerLayer.hasAttribute("inert")).toBe(false);
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(explainBtn);

    // 再按 Esc 关闭抽屉，焦点归还打开抽屉的段块触发按钮
    await pressEscape();
    expect(document.querySelector(".seg-drawer")).toBeNull();
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);
    expect(document.getElementById("root")!.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(triggerTile);
  });
});
