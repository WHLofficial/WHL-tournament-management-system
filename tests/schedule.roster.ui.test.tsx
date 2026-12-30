// @vitest-environment jsdom
// 阶段名册面板：三态/来源标签、单队勾选 POST/DELETE、409 原文、批量加入/清空、计数刷新、加载失败提示。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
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
let roster: StageEntryDTO[] = [];
let failEntryId: number | null = null;
let failLoad = false;
let nextRowId = 100;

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
  await flush();
}

function text(): string {
  return host?.textContent ?? "";
}

function buttonStartingWith(prefix: string): HTMLButtonElement {
  const found = ([...(host?.querySelectorAll("button") ?? [])] as HTMLButtonElement[]).find((b) =>
    (b.textContent ?? "").trim().startsWith(prefix),
  );
  if (!found) {
    const all = [...(host?.querySelectorAll("button") ?? [])].map((b) =>
      (b.textContent ?? "").trim(),
    );
    throw new Error(`找不到按钮「${prefix}」，当前有：${all.join(" / ")}`);
  }
  return found;
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".feedback-confirm-dialog");
}

function dialogButton(label: string): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button"),
  ].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`确认框里找不到按钮「${label}」`);
  return found;
}

function row(team: string): HTMLLIElement {
  const found = ([...(host?.querySelectorAll(".stage-roster-row") ?? [])] as HTMLLIElement[]).find(
    (li) => (li.textContent ?? "").includes(team),
  );
  if (!found) throw new Error(`找不到名册行「${team}」`);
  return found;
}

function checkbox(team: string): HTMLInputElement {
  const input = row(team).querySelector("input[type=checkbox]") as HTMLInputElement | null;
  if (!input) throw new Error(`名册行「${team}」没有 checkbox`);
  return input;
}

// ---------- fixtures ----------

const ENTRIES: EntryDTO[] = [
  { id: 11, teamId: 101, teamName: "甲队", seed: 1, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 12, teamId: 102, teamName: "乙队", seed: 2, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 13, teamId: 103, teamName: "丙队", seed: 3, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
  { id: 14, teamId: 104, teamName: "丁队", seed: 4, groupId: null, playerCount: 5, pointsDeducted: 0, teamLogoUrl: null },
];

const STAGE: StageDTO = {
  id: 7,
  kind: "round_robin",
  sortOrder: 1,
  name: null,
  config: { loops: 1 },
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
    groups: [],
    entries: ENTRIES,
  };
}

function resetRoster() {
  nextRowId = 100;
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
}

function prime() {
  apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
    const method = opts?.method ?? "GET";
    apiCalls.push({ path, method, body: opts?.body });
    if (path.endsWith("/matches")) return { matches: [], qualifiers: {} };
    if (path.endsWith("/entries") && method === "GET") {
      if (failLoad) throw new Error("名册加载失败（测试）");
      return { entries: roster.map((r) => ({ ...r })), rosterState: "ok" };
    }
    if (path.endsWith("/entries") && method === "POST") {
      const ids = (opts?.body as { entryIds?: number[] } | undefined)?.entryIds ?? [];
      if (failEntryId != null && ids.includes(failEntryId)) {
        throw new Error("该队在本阶段已有场次，不能移除");
      }
      for (const id of ids) {
        const existing = roster.find((r) => r.entryId === id);
        if (existing) {
          existing.status = "active";
          continue;
        }
        const entry = ENTRIES.find((e) => e.id === id)!;
        roster.push({
          entryId: id,
          teamId: entry.teamId,
          teamName: entry.teamName,
          seed: nextRowId++,
          entrySource: "manual",
          status: "active",
          groupId: null,
          fromStageId: null,
        });
      }
      return {};
    }
    if (path.includes("/entries/") && method === "DELETE") {
      const id = Number(path.split("/").pop());
      if (failEntryId === id) throw new Error("该队在本阶段已有场次，不能移除");
      const existing = roster.find((r) => r.entryId === id);
      if (!existing || existing.status !== "active") throw new Error("名册行不存在");
      existing.status = "withdrawn";
      return {};
    }
    return {};
  });
}

function renderTab() {
  prime();
  mount(<ScheduleTab detail={detail()} reload={vi.fn()} />);
  return flush();
}

beforeEach(() => {
  apiCalls = [];
  resetRoster();
  failEntryId = null;
  failLoad = false;
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
  vi.restoreAllMocks();
});

describe("ScheduleTab 阶段名册面板", () => {
  it("展示三态与来源标签，单队勾选发 POST / DELETE 并刷新计数", async () => {
    await renderTab();
    await click(buttonStartingWith("名册"));

    expect(text()).toContain("阶段名册");
    expect(text()).toContain("已加入 1 / 4");
    expect(text()).toContain("报名默认");
    expect(text()).toContain("手动");
    expect(text()).toContain("已移除");
    expect(text()).toContain("未加入");

    expect(checkbox("甲队").checked).toBe(true);
    expect(checkbox("乙队").checked).toBe(false);
    expect(checkbox("丙队").checked).toBe(false);

    await click(checkbox("丙队"));
    const post = apiCalls.find((c) => c.method === "POST");
    expect(post).toMatchObject({
      path: "/api/admin/tournaments/1/stages/7/entries",
      body: { entryIds: [13] },
    });
    expect(checkbox("丙队").checked).toBe(true);
    expect(text()).toContain("已加入 2 / 4");

    await click(checkbox("甲队"));
    const del = apiCalls.find((c) => c.method === "DELETE");
    expect(del?.path).toBe("/api/admin/tournaments/1/stages/7/entries/11");
    expect(checkbox("甲队").checked).toBe(false);
    expect(text()).toContain("已加入 1 / 4");
  });

  it("DELETE 409 原文显示在行内，失败不改 checkbox", async () => {
    await renderTab();
    await click(buttonStartingWith("名册"));
    failEntryId = 11;

    await click(checkbox("甲队"));

    expect(text()).toContain("该队在本阶段已有场次，不能移除");
    expect(checkbox("甲队").checked).toBe(true);
  });

  it("批量加入全部报名队、清空名册，计数跟随刷新", async () => {
    await renderTab();
    await click(buttonStartingWith("名册"));

    await click(buttonStartingWith("加入全部报名队"));
    const bulkPost = apiCalls.find(
      (c) =>
        c.method === "POST" &&
        ((c.body as { entryIds?: number[] } | undefined)?.entryIds?.length ?? 0) === 3,
    );
    expect(bulkPost).toBeTruthy();
    expect(checkbox("乙队").checked).toBe(true);
    expect(checkbox("丙队").checked).toBe(true);
    expect(checkbox("丁队").checked).toBe(true);
    expect(text()).toContain("已加入 4 / 4");

    await click(buttonStartingWith("清空名册"));
    const dlg = dialog();
    expect(dlg).not.toBeNull();
    expect(dlg!.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "确定清空本阶段名册？manual/backfill 行会直接删除，其余来源会保留撤销记录。",
    );
    expect(dialogButton("确认").classList.contains("btn-danger")).toBe(true);
    await click(dialogButton("确认"));
    expect(apiCalls.filter((c) => c.method === "DELETE")).toHaveLength(4);
    expect(text()).toContain("已加入 0 / 4");
    expect(checkbox("甲队").checked).toBe(false);
  });

  it("清空名册取消确认时不发 DELETE", async () => {
    await renderTab();
    await click(buttonStartingWith("名册"));

    await click(buttonStartingWith("清空名册"));
    const dlg = dialog();
    expect(dlg).not.toBeNull();
    expect(dlg!.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "确定清空本阶段名册？manual/backfill 行会直接删除，其余来源会保留撤销记录。",
    );
    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(text()).toContain("已加入 1 / 4");
  });

  it("单队写入进行中时批量按钮禁用", async () => {
    await renderTab();
    await click(buttonStartingWith("名册"));

    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const base = apiMock.getMockImplementation()!;
    apiMock.mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
      if (path.endsWith("/entries") && opts?.method === "POST") await gate;
      return base(path, opts);
    });

    await act(async () => {
      checkbox("丙队").click();
    });
    expect(buttonStartingWith("加入全部报名队").disabled).toBe(true);
    expect(buttonStartingWith("清空名册").disabled).toBe(true);

    release();
    await flush();
    await flush();
    expect(buttonStartingWith("加入全部报名队").disabled).toBe(false);
    expect(buttonStartingWith("清空名册").disabled).toBe(false);
  });

  it("名册 seed 为 0 时不显示「种子 0」", async () => {
    const d = detail();
    d.stages = [
      {
        ...STAGE,
        rosterState: "ok",
        entries: [
          {
            entryId: 11,
            teamId: 101,
            teamName: "甲队",
            seed: 0,
            entrySource: "backfill",
            status: "active",
            groupId: null,
            fromStageId: null,
          },
        ],
      },
    ];
    prime();
    mount(<ScheduleTab detail={d} reload={vi.fn()} />);
    await flush();
    await click(buttonStartingWith("名册"));

    expect(text()).toContain("甲队");
    expect(text()).not.toContain("种子 0");
  });

  it("详情已带 entries/rosterState 时首屏不再 GET 名册（无 N+1），计数与状态直接可用", async () => {
    const preloaded: StageEntryDTO[] = [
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
    const d = detail();
    d.stages = [{ ...STAGE, entries: preloaded, rosterState: "ok" }];
    prime();
    mount(<ScheduleTab detail={d} reload={vi.fn()} />);
    await flush();

    expect(apiCalls.filter((c) => c.path.endsWith("/entries") && c.method === "GET")).toHaveLength(0);
    expect((buttonStartingWith("名册").textContent ?? "").trim()).toBe("名册 1");

    await click(buttonStartingWith("名册"));
    expect(text()).toContain("阶段名册");
    expect(text()).toContain("已加入 1 / 4");
    expect(text()).toContain("名册正常");
  });

  it("挂载加载失败时按钮提示，打开面板显示错误", async () => {
    failLoad = true;
    await renderTab();

    const btn = buttonStartingWith("名册");
    expect((btn.textContent ?? "").trim()).toContain("⚠");
    expect(btn.title).toContain("名册加载失败");

    await click(btn);
    expect(text()).toContain("名册加载失败（测试）");
  });
});
