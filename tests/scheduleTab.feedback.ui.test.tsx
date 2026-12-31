// @vitest-environment jsdom
// 赛程页反馈层迁移：清空名册 danger 确认、改组数 danger 确认、阶段创建 warnings info toast、
// 带入设置保存失败 error toast；同时守卫 .toast-message 保留换行（white-space: pre-line）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import ScheduleTab from "../src/pages/ScheduleTab";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import type {
  EntryDTO,
  StageDTO,
  StageEntryDTO,
  TournamentDetailDTO,
} from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let apiCalls: { path: string; method: string; body?: unknown }[] = [];
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let reload: ReturnType<typeof vi.fn>;
let roster: StageEntryDTO[] = [];
let stageResult: { stageId: number; warnings?: string[] } = { stageId: 20 };
let failCarry: unknown = null;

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

function mountPage(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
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
  return host?.textContent ?? "";
}

function button(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll("button") ?? [])].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!found) {
    const all = [...(host?.querySelectorAll("button") ?? [])].map((b) =>
      (b.textContent ?? "").trim(),
    );
    throw new Error(`找不到按钮「${label}」，当前有：${all.join(" / ")}`);
  }
  return found as HTMLButtonElement;
}

function buttonStartingWith(prefix: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll("button") ?? [])].find((b) =>
    (b.textContent ?? "").trim().startsWith(prefix),
  );
  if (!found) throw new Error(`找不到按钮「${prefix}」`);
  return found as HTMLButtonElement;
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".feedback-confirm-dialog");
}

function dialogMessage(): string | null {
  return dialog()?.querySelector(".feedback-confirm-message")?.textContent ?? null;
}

function dialogButton(label: string): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button"),
  ].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`确认框里找不到按钮「${label}」`);
  return found;
}

function infoToasts(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '.toast-region[role="status"] .toast-item--info .toast-message',
    ),
  ].map((el) => el.textContent ?? "");
}

function errorToasts(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '.toast-region[role="alert"] .toast-item--error .toast-message',
    ),
  ].map((el) => el.textContent ?? "");
}

function groupCountInput(): HTMLInputElement {
  const label = [...(host?.querySelectorAll("label") ?? [])].find((l) =>
    (l.textContent ?? "").trim().startsWith("组数"),
  );
  const input = label?.querySelector("input");
  if (!input) throw new Error("找不到组数输入框");
  return input as HTMLInputElement;
}

async function blurWithValue(input: HTMLInputElement, value: string) {
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await flush();
}

// ---------- fixtures ----------

const ENTRIES: EntryDTO[] = [
  { id: 11, teamId: 101, teamName: "甲队", seed: 1, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 12, teamId: 102, teamName: "乙队", seed: 2, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 13, teamId: 103, teamName: "丙队", seed: 3, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 14, teamId: 104, teamName: "丁队", seed: 4, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
];

const ROUND_ROBIN_STAGE: StageDTO = {
  id: 7,
  kind: "round_robin",
  sortOrder: 1,
  name: null,
  config: { loops: 1 },
};

const GROUP_STAGE: StageDTO = {
  id: 8,
  kind: "group",
  sortOrder: 1,
  name: null,
  config: { group_count: 2, group_size: 2, loops: 1 },
};

function detail(stages: StageDTO[], status: "draft" | "registering" = "draft"): TournamentDetailDTO {
  return {
    tournament: {
      id: 1,
      name: "测试杯",
      description: null,
      format: "custom",
      status,
      createdAt: "2026-10-01T00:00:00Z",
      entryCount: ENTRIES.length,
      coverUrl: null,
    },
    stages,
    groups: [],
    entries: ENTRIES,
  };
}

function prime() {
  apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
    const method = opts?.method ?? "GET";
    apiCalls.push({ path, method, body: opts?.body });
    if (path.endsWith("/matches")) return { matches: [], qualifiers: {} };
    if (path.endsWith("/entries") && method === "GET") {
      return { entries: roster.map((r) => ({ ...r })), rosterState: "ok" };
    }
    if (path.includes("/entries/") && method === "DELETE") {
      const id = Number(path.split("/").pop());
      const existing = roster.find((r) => r.entryId === id);
      if (existing) existing.status = "withdrawn";
      return {};
    }
    if (path.endsWith("/stages") && method === "POST") return stageResult;
    if (path.endsWith("/carry") && method === "PUT") {
      if (failCarry !== null) throw failCarry;
      return {};
    }
    return {};
  });
}

beforeEach(() => {
  apiCalls = [];
  roster = [];
  stageResult = { stageId: 20 };
  failCarry = null;
  vi.clearAllMocks();
  prime();
});

afterEach(() => {
  unmountCurrent();
  window.sessionStorage.clear();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
  vi.restoreAllMocks();
});

describe("ScheduleTab 反馈层确认与提示", () => {
  it("清空名册走 danger 确认框：取消不发 DELETE，确认后才逐队 DELETE", async () => {
    roster = [
      {
        entryId: 11,
        teamId: 101,
        teamName: "甲队",
        seed: 1,
        entrySource: "initial",
        status: "active",
        groupId: null,
        fromStageId: null,
      },
      {
        entryId: 12,
        teamId: 102,
        teamName: "乙队",
        seed: 2,
        entrySource: "manual",
        status: "withdrawn",
        groupId: null,
        fromStageId: null,
      },
    ];
    reload = vi.fn();
    mountPage(<ScheduleTab detail={detail([ROUND_ROBIN_STAGE])} reload={reload} />);
    await flush();

    await click(buttonStartingWith("名册"));
    await click(buttonStartingWith("清空名册"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe(
      "确定清空本阶段名册？manual/backfill 行会直接删除，其余来源会保留撤销记录。",
    );
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(confirmBtn.classList.contains("btn-primary")).toBe(false);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(text()).toContain("已加入 1 / 4");

    await click(buttonStartingWith("清空名册"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    const deletes = apiCalls.filter((c) => c.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe("/api/admin/tournaments/1/stages/7/entries/11");
    expect(text()).toContain("已加入 0 / 4");
  });

  it("改组数走 danger 确认框：取消恢复原值不发 PATCH，确认后才 PATCH group_count", async () => {
    reload = vi.fn();
    mountPage(<ScheduleTab detail={detail([GROUP_STAGE])} reload={reload} />);
    await flush();

    const input = groupCountInput();
    await blurWithValue(input, "3");
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe(
      "改动组数将清空分组（未开打的场次一并清除）并需要重新抽签，确认改成 3 组？",
    );
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(input.value).toBe("2");
    expect(apiCalls.filter((c) => c.method === "PATCH")).toHaveLength(0);

    await blurWithValue(input, "3");
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    const patch = apiCalls.find((c) => c.method === "PATCH");
    expect(patch).toMatchObject({
      path: "/api/admin/tournaments/1",
      body: { config_json: { group_count: 3 } },
    });
  });

  it("阶段创建 warnings 以 info toast 展示并保留换行", async () => {
    stageResult = {
      stageId: 20,
      warnings: ["第 2 名没有匹配到球队", "第 4 名没有匹配到球队"],
    };
    reload = vi.fn();
    mountPage(<ScheduleTab detail={detail([])} reload={reload} />);
    await flush();

    await click(button("＋ 添加阶段"));
    await click(button("添加"));
    await flush();

    expect(infoToasts()).toEqual(["第 2 名没有匹配到球队\n第 4 名没有匹配到球队"]);
    expect(errorToasts()).toEqual([]);
    expect(host?.querySelector(".add-stage-form")).toBeNull();
    expect(reload).toHaveBeenCalled();
  });

  it("阶段已建好但带入设置保存失败时以 error toast 展示并收起表单", async () => {
    failCarry = new Error("带入接口 500");
    reload = vi.fn();
    mountPage(<ScheduleTab detail={detail([ROUND_ROBIN_STAGE])} reload={reload} />);
    await flush();

    await click(button("＋ 添加阶段"));
    const kindSelect = host!.querySelector<HTMLSelectElement>('select[aria-label="赛制"]')!;
    act(() => {
      kindSelect.value = "round_robin";
      kindSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    await click(button("添加"));
    await flush();

    expect(errorToasts()).toEqual(["阶段已建好，但带入设置没保存：带入接口 500"]);
    expect(infoToasts()).toEqual([]);
    expect(host?.querySelector(".add-stage-form")).toBeNull();
    expect(reload).toHaveBeenCalled();
    const carryPut = apiCalls.find((c) => c.method === "PUT" && c.path.endsWith("/carry"));
    expect(carryPut).toMatchObject({
      path: "/api/admin/tournaments/1/stages/20/carry",
      body: { carry: { mode: "record", multiplier: 1 } },
    });
  });

  it("带入设置失败且非 Error 异常时回退到「请到阶段上重新设置」", async () => {
    failCarry = "原始异常";
    reload = vi.fn();
    mountPage(<ScheduleTab detail={detail([ROUND_ROBIN_STAGE])} reload={reload} />);
    await flush();

    await click(button("＋ 添加阶段"));
    const kindSelect = host!.querySelector<HTMLSelectElement>('select[aria-label="赛制"]')!;
    act(() => {
      kindSelect.value = "round_robin";
      kindSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    await click(button("添加"));
    await flush();

    expect(errorToasts()).toEqual([
      "阶段已建好，但带入设置没保存：请到阶段上重新设置",
    ]);
  });

  it(".toast-message 保留换行（white-space: pre-line）", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const rule = css.match(/\.toast-message\s*\{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule![0]).toContain("white-space: pre-line");
  });
});
