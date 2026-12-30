// @vitest-environment jsdom
// 管理端球队库：批量建队结果走全局 info toast；删除球队走危险确认框（取消不发 DELETE、
// 确认才发）；删除失败以 error toast 呈现（保留服务端错误消息与「删除失败」兜底）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { AdminTeams } from "../src/pages/AdminTeams";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import type { TeamDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ApiCall {
  path: string;
  method: string;
  body?: unknown;
}

let calls: ApiCall[] = [];
let root: Root | null = null;
let host: HTMLDivElement | null = null;

function unmountCurrent() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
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

function buttonByText(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!found) throw new Error(`找不到按钮「${label}」`);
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

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function mountPage() {
  mount(
    <MemoryRouter>
      <FeedbackProvider>
        <AdminTeams />
      </FeedbackProvider>
    </MemoryRouter>,
  );
}

function team(over: Partial<TeamDTO> = {}): TeamDTO {
  return {
    id: 3,
    name: "东城联",
    playerCount: 5,
    entryCount: 0,
    logoUrl: null,
    ...over,
  };
}

function deleteCalls() {
  return calls.filter((c) => c.method === "DELETE");
}

beforeEach(() => {
  calls = [];
  apiMock.mockReset();
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
});

describe("AdminTeams 批量建队与删除球队", () => {
  it("批量建队结果以 info toast 展示（含跳过行与同步失败明细）", async () => {
    apiMock.mockImplementation(async (path: string, o?: { method?: string }) => {
      const method = o?.method ?? "GET";
      calls.push({ path, method, body: o?.body });
      if (path === "/api/admin/teams" && method === "GET") return { teams: [] };
      if (path === "/api/admin/teams/bulk" && method === "POST") {
        return {
          created: 2,
          skipped: [{ line: 3, reason: "ID 已占用" }],
          clubSyncFailed: [{ id: 7, message: "俱乐部平台超时" }],
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    mountPage();
    await flush();

    const textarea = host!.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="批量建队名单"]',
    )!;
    setTextarea(textarea, "1 Arsenal\n2 Aston Villa\n3 Arsenal");
    const form = textarea.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(calls.some((c) => c.method === "POST" && c.path === "/api/admin/teams/bulk")).toBe(true);
    expect(infoToasts()).toHaveLength(1);
    const msg = infoToasts()[0];
    expect(msg).toContain("新建 2 支球队");
    expect(msg).toContain("跳过 1 行");
    expect(msg).toContain("第 3 行：ID 已占用");
    expect(msg).toContain("同步俱乐部平台失败 1 支：#7（俱乐部平台超时）");
    expect(errorToasts()).toHaveLength(0);
  });

  it("删除球队：危险确认框显示队名；取消不发 DELETE", async () => {
    apiMock.mockImplementation(async (path: string, o?: { method?: string }) => {
      const method = o?.method ?? "GET";
      calls.push({ path, method, body: o?.body });
      if (path === "/api/admin/teams" && method === "GET") return { teams: [team()] };
      throw new Error(`unexpected ${method} ${path}`);
    });
    mountPage();
    await flush();
    expect(text()).toContain("东城联");

    await click(buttonByText("删除"));
    const dlg = dialog();
    expect(dlg).not.toBeNull();
    expect(dlg!.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "删除球队「东城联」？",
    );
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(deleteCalls()).toHaveLength(0);
    expect(text()).toContain("东城联");
  });

  it("删除球队：确认后发 DELETE 并重新加载列表", async () => {
    let teams = [team()];
    apiMock.mockImplementation(async (path: string, o?: { method?: string }) => {
      const method = o?.method ?? "GET";
      calls.push({ path, method, body: o?.body });
      if (path === "/api/admin/teams" && method === "GET") return { teams };
      if (path === "/api/admin/teams/3" && method === "DELETE") {
        teams = [];
        return { ok: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    mountPage();
    await flush();

    await click(buttonByText("删除"));
    await click(dialogButton("确认"));

    expect(dialog()).toBeNull();
    expect(deleteCalls()).toEqual([{ path: "/api/admin/teams/3", method: "DELETE", body: undefined }]);
    expect(calls.filter((c) => c.method === "GET" && c.path === "/api/admin/teams")).toHaveLength(2);
    expect(text()).not.toContain("东城联");
    expect(text()).toContain("球队库是空的");
  });

  it("删除球队失败：服务端错误消息以 error toast 展示", async () => {
    apiMock.mockImplementation(async (path: string, o?: { method?: string }) => {
      const method = o?.method ?? "GET";
      calls.push({ path, method, body: o?.body });
      if (path === "/api/admin/teams" && method === "GET") return { teams: [team()] };
      if (path === "/api/admin/teams/3" && method === "DELETE") {
        throw new Error("该球队仍有关联报名，无法删除");
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    mountPage();
    await flush();

    await click(buttonByText("删除"));
    await click(dialogButton("确认"));

    expect(deleteCalls()).toHaveLength(1);
    expect(errorToasts()).toEqual(["该球队仍有关联报名，无法删除"]);
    expect(infoToasts()).toHaveLength(0);
    expect(text()).toContain("东城联");
  });

  it("删除球队失败：非 Error 异常回退到「删除失败」error toast", async () => {
    apiMock.mockImplementation(async (path: string, o?: { method?: string }) => {
      const method = o?.method ?? "GET";
      calls.push({ path, method, body: o?.body });
      if (path === "/api/admin/teams" && method === "GET") return { teams: [team()] };
      if (path === "/api/admin/teams/3" && method === "DELETE") {
        throw "boom";
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    mountPage();
    await flush();

    await click(buttonByText("删除"));
    await click(dialogButton("确认"));

    expect(errorToasts()).toEqual(["删除失败"]);
  });
});
