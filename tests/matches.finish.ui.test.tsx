// @vitest-environment jsdom
// 终场异步化（T4c）：202 受理后不关表单；赛事级结算横幅 + 2s 轮询 + 失败重试 + 恢复。
// 沿用 tests/matches.defaultRound.ui.test.tsx 的手搓根节点范式，api 按 URL 路由。
// 用假定时器推进轮询，避免 30 分钟真实等待。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import MatchesTab, { phaseLabel } from "../src/pages/MatchesTab";
import { ApiError } from "../src/api";
import type { EntryDTO, MatchDTO, StageDTO, TournamentDetailDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type JobStatus = "pending" | "running" | "done" | "failed" | "conflict";
type JobDTO = {
  stageId: number;
  stageName?: string;
  generation: number;
  status: JobStatus;
  phase: string;
  attempts?: number;
  conflict?: string | null;
  injuriesDeferred?: boolean;
  readModelPending?: boolean;
  lastError?: string | null;
  updatedAt?: string;
};

const TID = 1;
const SID = 9;

const ENTRIES: EntryDTO[] = [
  { id: 11, teamId: 101, teamName: "甲队", seed: 1, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 12, teamId: 102, teamName: "乙队", seed: 2, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
];

const detail: TournamentDetailDTO = {
  tournament: {
    id: TID,
    name: "测试杯",
    description: null,
    format: "group_knockout",
    status: "running",
    createdAt: "2026-10-01T00:00:00.000Z",
    entryCount: 2,
    coverUrl: null,
  },
  stages: [{ id: SID, kind: "elim", sortOrder: 1, name: null, config: {} } as StageDTO],
  groups: [],
  entries: ENTRIES,
};

function match(over: Partial<MatchDTO> = {}): MatchDTO {
  return {
    id: 1,
    stageId: SID,
    round: 1,
    slot: 1,
    leg: 1,
    homeEntryId: 11,
    awayEntryId: 12,
    homeTeamName: "甲队",
    awayTeamName: "乙队",
    scoreHome: null,
    scoreAway: null,
    penHome: null,
    penAway: null,
    status: "pending",
    winnerEntryId: null,
    note: null,
    ...over,
  };
}

let matches: MatchDTO[];
let jobs: JobDTO[];
let statuses: JobDTO[];
let finish: () => unknown;
let calls: { method: string; path: string; body?: unknown }[];
let root: Root | null = null;
let host: HTMLDivElement | null = null;

const accepted = (generation = 1): unknown => ({
  ok: true,
  accepted: true,
  finish: { stageId: SID, generation, status: "pending", phase: "standings", winner: 11 },
});

function installApi() {
  apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
    calls.push({ method: opts?.method ?? "GET", path, body: opts?.body });
    if (path === `/api/admin/tournaments/${TID}/matches`) return { matches };
    if (path === `/api/admin/tournaments/${TID}/team-players`) return { playersByTeam: {} };
    if (path === `/api/admin/tournaments/${TID}/finish-jobs`) return { ok: true, jobs };
    if (path === "/api/admin/matches/1/finish" && opts?.method === "POST") return finish();
    if (path === "/api/admin/matches/1/finish-status") {
      if (statuses.length === 0) throw new Error("finish-status 未配置");
      const next = statuses.length > 1 ? statuses.shift()! : statuses[0];
      return {
        ok: true,
        stageId: SID,
        generation: 1,
        attempts: 0,
        conflict: null,
        injuriesDeferred: false,
        readModelPending: false,
        lastError: null,
        lastQueryCount: null,
        lastElapsedMs: null,
        updatedAt: "2026-12-11T00:00:00.000Z",
        ...next,
      };
    }
    if (path === `/api/admin/stages/${SID}/finish-job/retry` && opts?.method === "POST") {
      return { ok: true, finish: { stageId: SID, generation: 2, status: "pending", phase: "standings" } };
    }
    if (path === `/api/admin/stages/${SID}/finish-job/retry-injuries` && opts?.method === "POST") {
      return { ok: true, enqueued: true };
    }
    throw new Error(`unexpected api path: ${path}`);
  });
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mountTab(reload: () => void | Promise<void> = () => {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<MatchesTab detail={detail} reload={reload} />);
  });
}

function text(): string {
  return host?.textContent ?? "";
}

function buttons(): HTMLButtonElement[] {
  return [...(host?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
}

function button(label: string): HTMLButtonElement {
  const found = buttons().find((b) => (b.textContent ?? "").trim().startsWith(label));
  if (!found) throw new Error(`找不到按钮「${label}」，现有：${buttons().map((b) => (b.textContent ?? "").trim()).join("|")}`);
  return found;
}

function maybeButton(label: string): HTMLButtonElement | undefined {
  return buttons().find((b) => (b.textContent ?? "").trim().startsWith(label));
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function scoreInputs(): HTMLInputElement[] {
  return [...(host?.querySelectorAll<HTMLInputElement>(".score-form input[type='number']") ?? [])];
}

async function setScore(home: string, away: string) {
  const inputs = scoreInputs();
  expect(inputs.length).toBeGreaterThanOrEqual(2);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(inputs[0], home);
    inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
    setter.call(inputs[1], away);
    inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function openScoreForm() {
  await click(button("直接报分"));
  expect(host!.querySelector(".score-form")).not.toBeNull();
}

async function submitScore() {
  await click(button("记为完赛"));
  await click(button("再点一次确认"));
}

function statusCallCount(): number {
  return calls.filter((c) => c.path.endsWith("/finish-status")).length;
}

beforeEach(() => {
  vi.useFakeTimers();
  matches = [match()];
  jobs = [];
  statuses = [{ stageId: SID, generation: 1, status: "pending", phase: "standings" }];
  finish = () => accepted();
  calls = [];
  installApi();
});

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.useRealTimers();
  apiMock.mockReset();
});

describe("phaseLabel", () => {
  it("阶段文案与后端 phase 一一对应", () => {
    expect(phaseLabel("standings")).toBe("重算积分榜");
    expect(phaseLabel("advance")).toBe("晋级/淘汰");
    expect(phaseLabel("autofill")).toBe("自动填充下一阶段");
    expect(phaseLabel("restat")).toBe("重算下游积分榜");
    expect(phaseLabel("reports")).toBe("重建战报");
    expect(phaseLabel("cron")).toBe("排入伤停/读模型后台任务");
    expect(phaseLabel("whatever")).toBe("后台处理中");
    expect(phaseLabel(null)).toBe("后台处理中");
  });
});

describe("终场后台结算横幅", () => {
  it("202 受理：不关表单、不谎报积分榜完成，横幅进入后台结算", async () => {
    await mountTab();
    await flush();
    await openScoreForm();
    await setScore("2", "1");
    await submitScore();

    expect(text()).toContain("后台结算中：重算积分榜（第 1 次）");
    expect(host!.querySelector(".score-form")).not.toBeNull();
    const inputs = scoreInputs();
    expect(inputs[0].value).toBe("2");
    expect(inputs[1].value).toBe("1");
    expect(text()).not.toContain("积分榜已重算");
    expect(text()).not.toContain("积分榜正在补算");
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/admin/matches/1/finish")).toBe(true);
  });

  it("轮询展示阶段；done 刷新列表，横幅 5s 后收起且不再轮询", async () => {
    statuses = [
      { stageId: SID, generation: 1, status: "pending", phase: "advance" },
      { stageId: SID, generation: 1, status: "done", phase: "done" },
    ];
    const reload = vi.fn();
    await mountTab(reload);
    await flush();
    await openScoreForm();
    await setScore("2", "1");
    await submitScore();

    expect(text()).toContain("后台结算中：晋级/淘汰（第 1 次）");
    const reloadsBeforeDone = reload.mock.calls.length;

    await flush(2000);
    expect(reload.mock.calls.length).toBeGreaterThan(reloadsBeforeDone);
    expect(text()).toContain("结算完成");
    const polled = statusCallCount();
    await flush(2000);
    expect(statusCallCount()).toBe(polled);
    await flush(5000);
    expect(text()).not.toContain("结算完成");
  });

  it("conflict：展示冲突原因，不提供重试", async () => {
    statuses = [
      { stageId: SID, generation: 1, status: "pending", phase: "restat" },
      { stageId: SID, generation: 1, status: "conflict", phase: "restat", conflict: "积分榜版本冲突", lastError: "积分榜版本冲突" },
    ];
    await mountTab();
    await flush();
    await openScoreForm();
    await setScore("2", "1");
    await submitScore();

    await flush(2000);
    expect(text()).toContain("结算冲突");
    expect(text()).toContain("需要人工处理：积分榜版本冲突");
    expect(maybeButton("重试")).toBeUndefined();
  });

  it("failed：展示失败原因，重试按钮调用 retry 接口并恢复轮询", async () => {
    statuses = [
      { stageId: SID, generation: 1, status: "pending", phase: "reports" },
      { stageId: SID, generation: 1, status: "failed", phase: "reports", lastError: "下游晋级写入失败" },
      { stageId: SID, generation: 2, status: "pending", phase: "standings" },
    ];
    await mountTab();
    await flush();
    await openScoreForm();
    await setScore("2", "1");
    await submitScore();

    await flush(2000);
    expect(text()).toContain("结算失败：下游晋级写入失败");
    await click(button("重试"));
    expect(calls.some((c) => c.method === "POST" && c.path === `/api/admin/stages/${SID}/finish-job/retry`)).toBe(true);
    expect(text()).toContain("后台结算中：重算积分榜（第 2 次）");
  });

  it("409 stage_settling：保留表单值与输入，提示中文原因，不关表单也不刷新", async () => {
    finish = () => {
      throw new ApiError("请求失败（409）", 409, "stage_settling");
    };
    const reload = vi.fn();
    await mountTab(reload);
    await flush();
    await openScoreForm();
    await setScore("3", "0");
    await submitScore();

    expect(text()).toContain("结算进行中，暂时不能修改赛程/报名");
    expect(text()).not.toContain("请求失败（409）");
    expect(host!.querySelector(".score-form")).not.toBeNull();
    const inputs = scoreInputs();
    expect(inputs[0].value).toBe("3");
    expect(inputs[1].value).toBe("0");
    expect(reload).not.toHaveBeenCalled();
    expect(text()).not.toContain("后台结算中");
  });

  it("injuriesDeferred：提供重算伤停按钮，点击调用 retry-injuries 并置灰", async () => {
    statuses = [
      { stageId: SID, generation: 1, status: "pending", phase: "standings", injuriesDeferred: true },
    ];
    await mountTab();
    await flush();
    await openScoreForm();
    await setScore("2", "1");
    await submitScore();

    expect(text()).toContain("伤停补算已排队");
    await click(button("重算伤停"));
    expect(
      calls.some((c) => c.method === "POST" && c.path === `/api/admin/stages/${SID}/finish-job/retry-injuries`),
    ).toBe(true);
    expect(button("伤停重算已排队").disabled).toBe(true);
  });

  it("30 分钟仍未结束：提示仍在后台并停止轮询", async () => {
    statuses = [{ stageId: SID, generation: 1, status: "pending", phase: "cron" }];
    await mountTab();
    await flush();
    await openScoreForm();
    await setScore("1", "0");
    await submitScore();

    expect(text()).toContain("后台结算中：排入伤停/读模型后台任务（第 1 次）");
    await flush(30 * 60 * 1000);
    expect(text()).toContain("已超过 30 分钟，仍在后台运行");
    const polled = statusCallCount();
    await flush(10000);
    expect(statusCallCount()).toBe(polled);
  });

  it("挂载时恢复未完成的结算任务并轮询赛事级任务列表（无需刷新页面找回横幅）", async () => {
    jobs = [{ stageId: SID, stageName: null, generation: 1, status: "pending", phase: "standings", injuriesDeferred: false }];
    const listCalls = () => calls.filter((c) => c.path === `/api/admin/tournaments/${TID}/finish-jobs`).length;

    await mountTab();
    await flush();
    expect(text()).toContain("后台结算中：重算积分榜（第 1 次）");
    const before = listCalls();
    await flush(2000);
    expect(listCalls()).toBeGreaterThan(before);

    // 任务从列表消失 → 视为完成，刷新列表并收起
    jobs = [];
    await flush(2000);
    expect(text()).toContain("结算完成");
    expect(calls.some((c) => c.path === "/api/admin/matches/1/finish-status")).toBe(false);
  });
});
