// @vitest-environment jsdom
// 小组赛程改为后台任务后（POST 202 + 轮询 job）：
//   done —— 结果从 job.result 读 skippedGroups / balanced / warnings（不再读顶层同步字段）
//   failed —— 展示任务 error，旧赛程提示保留；不出现双循环专属的「换模式重试」
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import ScheduleTab from "../src/pages/ScheduleTab";
import type { EntryDTO, StageDTO, TournamentDetailDTO } from "../shared/types";

const { apiMock, confirmActionMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  confirmActionMock: vi.fn(async () => true),
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

// 本文件只验证生成任务结果，不验证确认框本身：用反馈层 mock 放行确认，不 stub 原生 confirm。
vi.mock("../src/lib/feedback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/feedback")>();
  return { ...actual, confirmAction: confirmActionMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let reload: ReturnType<typeof vi.fn>;

function unmountCurrent() {
  const r = root;
  if (r) {
    act(() => {
      r.unmount();
    });
  }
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
  if (!found) throw new Error(`找不到按钮「${label}」`);
  return found;
}

const ENTRIES: EntryDTO[] = [
  { id: 11, teamId: 101, teamName: "甲队", seed: 1, groupId: 900, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 12, teamId: 102, teamName: "乙队", seed: 2, groupId: 900, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 13, teamId: 103, teamName: "丙队", seed: 3, groupId: 901, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 14, teamId: 104, teamName: "丁队", seed: 4, groupId: 901, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
];

const STAGE: StageDTO = {
  id: 7,
  kind: "group",
  sortOrder: 1,
  name: null,
  config: { group_count: 2, group_size: 2, loops: 2, qualify_per_group: 2 },
};

function detail(): TournamentDetailDTO {
  return {
    tournament: {
      id: 1,
      name: "测试杯",
      description: null,
      format: "league",
      status: "running",
      createdAt: "2026-10-01T00:00:00Z",
      entryCount: ENTRIES.length,
      coverUrl: null,
    },
    stages: [STAGE],
    groups: [
      { id: 900, stageId: 7, name: "A", sortOrder: 1 },
      { id: 901, stageId: 7, name: "B", sortOrder: 2 },
    ],
    entries: ENTRIES,
  };
}

function prime(job: unknown) {
  apiMock.mockImplementation(async (path: string) => {
    if (path.endsWith("/entries")) return { entries: [], rosterState: "empty" };
    if (path.endsWith("/generate")) return { jobId: 55, status: "pending" };
    if (path.includes("/schedule-jobs/55")) return job;
    return { matches: [], qualifiers: {} };
  });
}

async function startGenerate() {
  prime({}); // 占位，具体 job 由各用例覆盖
  reload = vi.fn();
  mount(<ScheduleTab detail={detail()} reload={reload} />);
  await flush();
}

// 轮询里的 1.5s sleep 用假时钟推进；每次推进都包在 act 里，避免异步 setState 落在 act 外。
async function runPolling() {
  vi.useFakeTimers();
  try {
    await act(async () => {
      button("自动生成赛程").click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0); // POST 解析 + 登记 sleep 定时器
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500); // 首次轮询 GET
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0); // act 收尾的 refetch/reload
    });
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  confirmActionMock.mockClear();
  confirmActionMock.mockResolvedValue(true);
});

afterEach(() => {
  unmountCurrent();
  vi.restoreAllMocks();
});

describe("ScheduleTab 小组赛异步任务结果", () => {
  it("done：从 job.result 取 warnings / balanced / skippedGroups，balanced=false 加前缀", async () => {
    await startGenerate();
    prime({
      id: 55,
      kind: "generate_group",
      mode: "asymmetric",
      status: "done",
      result: {
        created: 6,
        rounds: 3,
        skippedGroups: ["C"],
        balanced: false,
        warnings: ["A 组：甲队 三连主", "B 组：丙队 两客开始"],
      },
      error: null,
    });
    await runPolling();

    expect(text()).toContain(
      "赛程已生成，但部分组未满足硬约束：A 组：甲队 三连主；B 组：丙队 两客开始。"
    );
    expect(text()).toContain("未生成：C（不足 2 队）");
    expect(text()).not.toContain("改用");
    expect(reload).toHaveBeenCalled();
    expect(confirmActionMock).toHaveBeenCalledWith(
      "将清空该阶段全部未开打的场次并重新生成，确认？",
    );
  });

  it("done（loops=1 结果无 balanced）：不显示硬约束告警", async () => {
    await startGenerate();
    prime({
      id: 55,
      kind: "generate_group",
      mode: "asymmetric",
      status: "done",
      // 旧 runner 对 loops=1 也会写 balanced:false（无违例）；UI 不能仅凭它弹告警
      result: { created: 6, rounds: 3, skippedGroups: [], warnings: [], balanced: false },
      error: null,
    });
    await runPolling();

    expect(text()).not.toContain("未满足硬约束");
    expect(reload).toHaveBeenCalled();
  });

  it("failed：展示任务 error + 旧赛程提示，不给双循环换模式重试", async () => {
    await startGenerate();
    prime({
      id: 55,
      kind: "generate_group",
      mode: "asymmetric",
      status: "failed",
      result: null,
      error: "该阶段已有开打或完赛的场次，不能重新生成",
    });
    await runPolling();

    expect(text()).toContain(
      "赛程未生成：该阶段已有开打或完赛的场次，不能重新生成。旧赛程保持不变。"
    );
    expect(text()).not.toContain("改用");
    expect(text()).not.toContain("仍有硬约束违例");
  });
});
