// @vitest-environment jsdom
// 赛季排期 · 解释（P2）：inspector 状态列行内「解释」，弹层列出 blockers（完整文案 + 级别）
// 和 alternatives（第 X 天 HH:MM（硬 N / 软 N / 报告 N））；已公布段只给「已公布，不能挪」；
// 点替代时刻只展示该时刻 counts（R62：不改排期）；请求失败面板保持打开显示服务端文案（R61）。
// 夹具：301 = 未公布段（两场），302 = 已公布段（一场）；另用 9199 的 null 落点验证置灰（R59）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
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
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/admin/seasons/1/schedule?view=board"]}>
        <Routes>
          <Route path="/admin/seasons/:seasonId/schedule" element={<SeasonSchedulePage />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await flush();
  await flush();
}

async function mountInspector(placements: OverviewDto["placements"]): Promise<void> {
  unmountCurrent();
  host = document.createElement("div");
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

const dialog = (): HTMLElement | null => host!.querySelector('[role="dialog"]');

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
});
