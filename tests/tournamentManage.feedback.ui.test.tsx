// @vitest-environment jsdom
// 管理赛事页反馈层迁移：
//   - 状态切换/重算积分榜确认框为 default tone（取消不发请求、确认才 POST）
//   - 移出报名队/删除赛事确认框为 danger（初始焦点取消，取消不发 DELETE）
//   - 移除报名队/删除赛事/上传封面/删除封面失败均走 error toast（含服务端消息与非 Error 兜底）
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { TournamentManage } from "../src/pages/TournamentManage";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import type { EntryDTO, TournamentDetailDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return {
    ...actual,
    useAuth: () => ({
      user: null,
      loading: false,
      authMode: "shared" as const,
      authHome: null,
      refresh: async () => {},
      applyUser: () => {},
      logout: async () => {},
    }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ApiCall {
  path: string;
  method: string;
  body?: unknown;
  contentType?: string;
}

interface Failure {
  match: (path: string, method: string) => boolean;
  error: unknown;
}

type HealthFixture = {
  ok: boolean;
  healthy: boolean;
  pending: Array<{
    stageId: number;
    stageName: string | null;
    source: string;
    createdAt: string;
    attempts: number;
    lastError: string | null;
  }>;
  mismatches: Array<{
    stageId: number;
    stageName: string | null;
    entryId: number;
    teamName: string | null;
    played: number;
    expected: number;
    carriedPlayed: number;
  }>;
};

let apiCalls: ApiCall[] = [];
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let detailState: TournamentDetailDTO;
let healthState: HealthFixture;
let failure: Failure | null = null;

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

function callsTo(method: string, suffix: string): ApiCall[] {
  return apiCalls.filter((c) => c.method === method && c.path.endsWith(suffix));
}

function makeDetail(
  over: Partial<TournamentDetailDTO["tournament"]> = {},
): TournamentDetailDTO {
  const entries: EntryDTO[] = [
    {
      id: 11,
      teamId: 101,
      teamName: "甲队",
      seed: 1,
      groupId: null,
      playerCount: 5,
      pointsDeducted: 0,
      teamLogoUrl: null,
    },
  ];
  return {
    tournament: {
      id: 7,
      name: "测试杯",
      description: null,
      format: "round_robin",
      status: "registering",
      createdAt: "2026-10-01T00:00:00.000Z",
      entryCount: entries.length,
      coverUrl: null,
      ...over,
    },
    stages: [],
    groups: [],
    entries,
    fairPlay: { yellow: 1, red: 2 },
  };
}

function healthy(): HealthFixture {
  return { ok: true, healthy: true, pending: [], mismatches: [] };
}

function unhealthy(): HealthFixture {
  return {
    ok: false,
    healthy: false,
    pending: [
      {
        stageId: 3,
        stageName: "小组赛",
        source: "scoring",
        createdAt: "2026-10-01T00:00:00.000Z",
        attempts: 0,
        lastError: null,
      },
    ],
    mismatches: [],
  };
}

function mountPage(initialPath = "/admin/t/7") {
  mount(
    <MemoryRouter initialEntries={[initialPath]}>
      <FeedbackProvider>
        <Routes>
          <Route path="/admin/t/:id" element={<TournamentManage />} />
          <Route path="/admin" element={<span data-admin-home>赛事列表</span>} />
        </Routes>
      </FeedbackProvider>
    </MemoryRouter>,
  );
}

async function loadPage(initialPath = "/admin/t/7") {
  mountPage(initialPath);
  await flush();
  await flush();
}

async function uploadCoverFile(file: File) {
  const input = host!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  apiCalls = [];
  detailState = makeDetail();
  healthState = healthy();
  failure = null;
  vi.clearAllMocks();
  apiMock.mockImplementation(
    async (
      path: string,
      opts?: { method?: string; body?: unknown; contentType?: string },
    ) => {
      const method = opts?.method ?? "GET";
      apiCalls.push({ path, method, body: opts?.body, contentType: opts?.contentType });
      if (failure && failure.match(path, method)) throw failure.error;
      if (path === "/api/admin/tournaments/7" && method === "GET") return detailState;
      if (path === "/api/admin/tournaments/7/standings-health") return healthState;
      if (path === "/api/admin/teams") return { teams: [] };
      if (path === "/api/admin/tournaments/7/suspensions") {
        return {
          config: { redBan: 2, red2yBan: 1, yellowThreshold: 3, yellowResetAt: null },
          players: [],
        };
      }
      if (path === "/api/admin/tournaments/7/rebuild-standings" && method === "POST") {
        return { ok: true, statements: 4, cleared: 1 };
      }
      return {};
    },
  );
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
});

describe("TournamentManage 反馈层确认框", () => {
  it("状态切换确认框为 default tone：取消不发 transition，确认后才 POST", async () => {
    await loadPage();

    await click(button("开赛"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe("开赛后报名名单将锁定，确定开赛吗？");
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-primary")).toBe(true);
    expect(confirmBtn.classList.contains("btn-danger")).toBe(false);
    expect(document.activeElement).toBe(confirmBtn);

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(callsTo("POST", "/transition")).toHaveLength(0);

    await click(button("开赛"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    const posts = callsTo("POST", "/transition");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      path: "/api/admin/tournaments/7/transition",
      body: { to: "running" },
    });
  });

  it("重算积分榜确认框为 default tone：取消不发 POST，确认后才重算", async () => {
    healthState = unhealthy();
    await loadPage();

    await click(button("立即重算积分榜"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe(
      "重算本赛事积分榜？按现在的完赛结果与带入配置从头算一遍。",
    );
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-primary")).toBe(true);
    expect(confirmBtn.classList.contains("btn-danger")).toBe(false);
    expect(document.activeElement).toBe(confirmBtn);

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(callsTo("POST", "/rebuild-standings")).toHaveLength(0);

    await click(button("立即重算积分榜"));
    await click(dialogButton("确认"));
    await flush();
    expect(dialog()).toBeNull();
    const posts = callsTo("POST", "/rebuild-standings");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      path: "/api/admin/tournaments/7/rebuild-standings",
      body: {},
    });
    expect(text()).toContain("已重算：写回 4 条榜记录，清掉 1 条欠账。");
  });

  it("移出报名队走 danger 确认框：取消不发 DELETE，确认后才 DELETE", async () => {
    await loadPage();

    await click(button("移除"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe("把「甲队」移出本赛事？");
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(confirmBtn.classList.contains("btn-primary")).toBe(false);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    await click(button("移除"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    const deletes = apiCalls.filter((c) => c.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe("/api/admin/tournaments/7/entries/11");
  });

  it("删除赛事走 danger 确认框：取消不发 DELETE，确认后删除并回到赛事列表", async () => {
    await loadPage("/admin/t/7?tab=settings");
    expect(text()).toContain("危险操作");

    await click(button("删除赛事"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe("删除赛事「测试杯」？此操作不可恢复。");
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(confirmBtn.classList.contains("btn-primary")).toBe(false);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls.filter((c) => c.method === "DELETE")).toHaveLength(0);

    await click(button("删除赛事"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    const deletes = apiCalls.filter((c) => c.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].path).toBe("/api/admin/tournaments/7");
    expect(text()).toContain("赛事列表");
  });
});

describe("TournamentManage 失败路径 error toast", () => {
  it("移出报名队失败：服务端消息与非 Error 兜底都渲染为 error toast", async () => {
    failure = {
      match: (path, method) =>
        path === "/api/admin/tournaments/7/entries/11" && method === "DELETE",
      error: new Error("该队已有比赛，不能移除"),
    };
    await loadPage();

    await click(button("移除"));
    await click(dialogButton("确认"));
    await flush();
    expect(errorToasts()).toEqual(["该队已有比赛，不能移除"]);

    failure = {
      match: (path, method) =>
        path === "/api/admin/tournaments/7/entries/11" && method === "DELETE",
      error: "raw failure",
    };
    await click(button("移除"));
    await click(dialogButton("确认"));
    await flush();
    expect(errorToasts()).toEqual(["该队已有比赛，不能移除", "移除失败"]);
  });

  it("删除赛事失败：服务端消息与非 Error 兜底都渲染为 error toast", async () => {
    failure = {
      match: (path, method) => path === "/api/admin/tournaments/7" && method === "DELETE",
      error: new Error("赛事进行中，不能删除"),
    };
    await loadPage("/admin/t/7?tab=settings");

    await click(button("删除赛事"));
    await click(dialogButton("确认"));
    await flush();
    expect(errorToasts()).toEqual(["赛事进行中，不能删除"]);

    failure = {
      match: (path, method) => path === "/api/admin/tournaments/7" && method === "DELETE",
      error: "raw failure",
    };
    await click(button("删除赛事"));
    await click(dialogButton("确认"));
    await flush();
    expect(errorToasts()).toEqual(["赛事进行中，不能删除", "删除失败"]);
  });

  it("上传封面失败：服务端消息与非 Error 兜底都渲染为 error toast", async () => {
    failure = {
      match: (path, method) => path === "/api/admin/tournaments/7/cover" && method === "PUT",
      error: new Error("文件超过 1MB"),
    };
    await loadPage("/admin/t/7?tab=settings");

    await uploadCoverFile(new File(["x"], "cover.png", { type: "image/png" }));
    expect(errorToasts()).toEqual(["文件超过 1MB"]);
    const put = apiCalls.find((c) => c.method === "PUT" && c.path.endsWith("/cover"));
    expect(put).toMatchObject({
      path: "/api/admin/tournaments/7/cover",
      contentType: "image/png",
    });

    failure = {
      match: (path, method) => path === "/api/admin/tournaments/7/cover" && method === "PUT",
      error: "raw failure",
    };
    await uploadCoverFile(new File(["y"], "cover.jpg", { type: "image/jpeg" }));
    expect(errorToasts()).toEqual(["文件超过 1MB", "上传失败"]);
  });

  it("删除封面失败：服务端消息与非 Error 兜底都渲染为 error toast", async () => {
    detailState = makeDetail({ coverUrl: "/cover.png" });
    failure = {
      match: (path, method) => path === "/api/admin/tournaments/7/cover" && method === "DELETE",
      error: new Error("封面正在被引用"),
    };
    await loadPage("/admin/t/7?tab=settings");

    await click(button("恢复默认封面"));
    await flush();
    expect(errorToasts()).toEqual(["封面正在被引用"]);
    const del = callsTo("DELETE", "/cover");
    expect(del[0]).toMatchObject({ path: "/api/admin/tournaments/7/cover" });

    failure = {
      match: (path, method) => path === "/api/admin/tournaments/7/cover" && method === "DELETE",
      error: "raw failure",
    };
    await click(button("恢复默认封面"));
    await flush();
    expect(errorToasts()).toEqual(["封面正在被引用", "删除失败"]);
  });
});

describe("赛事设置：公平竞赛积分系数", () => {
  function field(label: string): HTMLLabelElement {
    const found = [...(host?.querySelectorAll<HTMLLabelElement>("label") ?? [])].find((l) =>
      (l.textContent ?? "").trim().startsWith(label),
    );
    if (!found) throw new Error(`找不到字段「${label}」，当前文本：${text()}`);
    return found;
  }

  function inputValue(label: string): string {
    const el = field(label).querySelector("input");
    if (!el) throw new Error(`字段「${label}」里没有输入框`);
    return (el as HTMLInputElement).value;
  }

  async function setInput(label: string, value: string) {
    const el = field(label).querySelector("input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  }

  async function selectField(label: string, value: string) {
    const el = field(label).querySelector("select") as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  }

  function alerts(): string[] {
    return [...(host?.querySelectorAll('[role="alert"]') ?? [])].map(
      (el) => (el.textContent ?? "").trim(),
    );
  }

  it("显示详情里的公平竞赛系数与说明，修改后保存 PATCH 同时提交同分规则与系数", async () => {
    await loadPage("/admin/t/7?tab=settings");

    expect(text()).toContain("公平竞赛积分系数");
    expect(text()).toContain(
      "黄牌 × 系数 + 红牌 × 系数（低者靠前）；同分时在原同分规则之后比较",
    );
    expect(text()).toContain(
      "以上都相同则比较公平竞赛积分（黄牌×系数 + 红牌×系数，低者靠前），最后按报名种子位。",
    );
    expect(text()).not.toContain("全都比不出来就按报名种子位");
    expect(inputValue("黄牌系数")).toBe("1");
    expect(inputValue("红牌系数")).toBe("2");

    await setInput("黄牌系数", "2");
    await setInput("红牌系数", "3");
    await click(button("保存同分规则"));
    await flush();

    const patches = callsTo("PATCH", "/api/admin/tournaments/7");
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({
      tiebreakers: ["gd", "gf", "h2h"],
      fairPlay: { yellow: 2, red: 3 },
    });
  });

  it.each([
    ["-1", "2"],
    ["1.5", "2"],
    ["", "2"],
    ["2", "100"],
    ["2", "x"],
  ])("非法系数（黄牌=%s，红牌=%s）阻止 PATCH 并显示错误", async (yellow, red) => {
    await loadPage("/admin/t/7?tab=settings");
    await setInput("黄牌系数", yellow);
    await setInput("红牌系数", red);
    await click(button("保存同分规则"));

    expect(callsTo("PATCH", "/api/admin/tournaments/7")).toHaveLength(0);
    expect(alerts()).toContain("公平竞赛系数须为 0–99 的整数");
  });

  it("同分规则链本身非法时优先报链错误，不校验系数也不发 PATCH", async () => {
    await loadPage("/admin/t/7?tab=settings");
    await selectField("第 1 优先级", "none");
    await setInput("黄牌系数", "1.5");
    await click(button("保存同分规则"));

    expect(callsTo("PATCH", "/api/admin/tournaments/7")).toHaveLength(0);
    expect(alerts()).toEqual(["某一级选了「不启用」，后面的优先级也必须选「不启用」"]);
  });
});
