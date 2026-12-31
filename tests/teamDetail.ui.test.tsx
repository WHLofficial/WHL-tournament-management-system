// @vitest-environment jsdom
// 管理端球队详情：解绑教练走危险确认框（取消不发 DELETE、确认才发并刷新）；
// 生成认证码/解绑/上传队徽/删除队徽失败各自以 error toast 呈现（保留服务端消息与原文兜底）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { TeamDetailPage } from "../src/pages/TeamDetail";
import { FeedbackProvider } from "../src/components/FeedbackProvider";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MemberRow {
  userId: number;
  name: string;
  joinedAt: string;
}

interface ApiCall {
  path: string;
  method: string;
  body?: unknown;
  contentType?: string;
}

let calls: ApiCall[] = [];
let members: MemberRow[] = [];
let logoUrl: string | null = null;
let fail: { match: (path: string, method: string) => boolean; error: unknown } | null = null;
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
  act(() =>
    root!.render(
      <FeedbackProvider>
        <MemoryRouter initialEntries={["/admin/teams/10"]}>
          <Routes>
            <Route path="/admin/teams/:id" element={node} />
          </Routes>
        </MemoryRouter>
      </FeedbackProvider>,
    ),
  );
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
    (b) => (b.textContent ?? "").replace(/\s+/g, "").trim() === label,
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

function errorToasts(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '.toast-region[role="alert"] .toast-item--error .toast-message',
    ),
  ].map((el) => el.textContent ?? "");
}

function callsTo(method: string, suffix: string) {
  return calls.filter((c) => c.method === method && c.path.endsWith(suffix));
}

async function uploadLogoFile(file: File) {
  const input = host!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  calls = [];
  members = [];
  logoUrl = null;
  fail = null;
  apiMock.mockReset();
  apiMock.mockImplementation(
    async (
      path: string,
      o?: { method?: string; body?: unknown; contentType?: string },
    ) => {
      const method = o?.method ?? "GET";
      calls.push({ path, method, body: o?.body, contentType: o?.contentType });
      if (fail && fail.match(path, method)) throw fail.error;
      if (path.endsWith("/context") && method === "GET") {
        return {
          team: { id: 10, name: "东城联", logoUrl },
          players: [],
          codes: [],
          members,
          injuries: [],
        };
      }
      if (path.endsWith("/auth-codes") && method === "POST") return { code: "CODE1234" };
      if (path.includes("/members/") && method === "DELETE") {
        const uid = Number(path.split("/").pop());
        members = members.filter((m) => m.userId !== uid);
        return { ok: true };
      }
      if (path.endsWith("/logo") && method === "PUT") return { ok: true };
      if (path.endsWith("/logo") && method === "DELETE") {
        logoUrl = null;
        return { ok: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  );
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
});

describe("TeamDetailPage 解绑教练", () => {
  it("危险确认框显示教练名；取消不发 DELETE，确认后发 DELETE 并刷新", async () => {
    members = [{ userId: 5, name: "王教练", joinedAt: "2026-10-01T00:00:00.000Z" }];
    mount(<TeamDetailPage />);
    await flush();
    expect(text()).toContain("王教练");

    await click(buttonByText("解绑"));
    const dlg = dialog();
    expect(dlg).not.toBeNull();
    expect(dlg!.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "将「王教练」移出球队？",
    );
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(callsTo("DELETE", "/members/5")).toHaveLength(0);
    expect(text()).toContain("王教练");

    await click(buttonByText("解绑"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    expect(callsTo("DELETE", "/members/5")).toHaveLength(1);
    expect(text()).not.toContain("王教练");
  });

  it("解绑失败：以 error toast 展示服务端消息，非 Error 回退「解绑失败」", async () => {
    members = [{ userId: 5, name: "王教练", joinedAt: "2026-10-01T00:00:00.000Z" }];
    fail = {
      match: (path, method) => path.includes("/members/5") && method === "DELETE",
      error: new Error("该教练仍有未完成操作"),
    };
    mount(<TeamDetailPage />);
    await flush();

    await click(buttonByText("解绑"));
    await click(dialogButton("确认"));
    expect(errorToasts()).toEqual(["该教练仍有未完成操作"]);
    expect(text()).toContain("王教练");

    fail = {
      match: (path, method) => path.includes("/members/5") && method === "DELETE",
      error: "boom",
    };
    await click(buttonByText("解绑"));
    await click(dialogButton("确认"));
    expect(errorToasts()).toEqual(["该教练仍有未完成操作", "解绑失败"]);
  });
});

describe("TeamDetailPage 生成认证码与队徽失败提示", () => {
  it("生成认证码失败：error toast 展示服务端消息，非 Error 回退「生成失败」", async () => {
    fail = {
      match: (path, method) => path.endsWith("/auth-codes") && method === "POST",
      error: new Error("认证码生成超时"),
    };
    mount(<TeamDetailPage />);
    await flush();

    await click(buttonByText("生成认证码"));
    expect(callsTo("POST", "/auth-codes")).toHaveLength(1);
    expect(errorToasts()).toEqual(["认证码生成超时"]);
    expect(text()).not.toContain("新认证码");

    fail = {
      match: (path, method) => path.endsWith("/auth-codes") && method === "POST",
      error: "boom",
    };
    await click(buttonByText("生成认证码"));
    expect(errorToasts()).toEqual(["认证码生成超时", "生成失败"]);
  });

  it("上传队徽失败：error toast 展示服务端消息，非 Error 回退「上传失败」", async () => {
    fail = {
      match: (path, method) => path.endsWith("/logo") && method === "PUT",
      error: new Error("队徽超过 1MB"),
    };
    mount(<TeamDetailPage />);
    await flush();

    await uploadLogoFile(new File(["x"], "logo.png", { type: "image/png" }));
    const puts = callsTo("PUT", "/logo");
    expect(puts).toHaveLength(1);
    expect(puts[0].contentType).toBe("image/png");
    expect(errorToasts()).toEqual(["队徽超过 1MB"]);

    fail = {
      match: (path, method) => path.endsWith("/logo") && method === "PUT",
      error: "boom",
    };
    await uploadLogoFile(new File(["x"], "logo.png", { type: "image/png" }));
    expect(errorToasts()).toEqual(["队徽超过 1MB", "上传失败"]);
  });

  it("删除队徽失败：error toast 展示服务端消息，非 Error 回退「删除失败」", async () => {
    logoUrl = "https://cdn.example.com/logo.png";
    fail = {
      match: (path, method) => path.endsWith("/logo") && method === "DELETE",
      error: new Error("队徽文件删除失败"),
    };
    mount(<TeamDetailPage />);
    await flush();

    await click(buttonByText("删除"));
    expect(callsTo("DELETE", "/logo")).toHaveLength(1);
    expect(errorToasts()).toEqual(["队徽文件删除失败"]);

    fail = {
      match: (path, method) => path.endsWith("/logo") && method === "DELETE",
      error: "boom",
    };
    await click(buttonByText("删除"));
    expect(errorToasts()).toEqual(["队徽文件删除失败", "删除失败"]);
  });
});
