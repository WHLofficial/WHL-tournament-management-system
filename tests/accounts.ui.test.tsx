// @vitest-environment jsdom
// 账号管理：重置密码/解锁/停用/踢登录会话 4 类原生确认迁入统一反馈层：
// 弹层文案与 tone 保持原样，取消不发请求、确认才发对应请求，失败仍走页内 error-msg。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { Accounts } from "../src/pages/Accounts";
import { FeedbackProvider } from "../src/components/FeedbackProvider";

const { apiMock, authMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  authMock: vi.fn(),
}));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return { ...actual, useAuth: () => authMock() };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface ApiCall {
  path: string;
  method: string;
  body?: unknown;
}

const ADMIN_USER = {
  id: 1,
  name: "管理员",
  role: "admin" as const,
  teamId: null,
  locked: false,
  mustChangePassword: false,
};

function authState() {
  return {
    user: ADMIN_USER,
    loading: false,
    authMode: "shared" as const,
    authHome: null,
    refresh: async () => {},
    applyUser: () => {},
    logout: async () => {},
  };
}

function account(over: Record<string, unknown> = {}) {
  return {
    id: 5,
    name: "张三",
    email: "zhangsan@example.com",
    locked: false,
    mustChangePassword: false,
    disabled: false,
    isSuper: false,
    createdAt: "2026-01-02T03:04:05.000Z",
    roles: [],
    teamId: null,
    teamName: null,
    ...over,
  };
}

function session(hash: string, over: Record<string, unknown> = {}) {
  return {
    sessionHash: hash,
    createdAt: "2026-01-02T03:04:05.000Z",
    expiresAt: "2026-02-02T03:04:05.000Z",
    lastSeenAt: "2026-01-03T03:04:05.000Z",
    ip: "203.0.113.10",
    ...over,
  };
}

const CATALOG = { apps: [], roles: [], permissions: [], rolePermissions: [] };

function detailOf(acc: ReturnType<typeof account>, sessions: unknown[] = []) {
  return {
    account: acc,
    roles: [],
    grants: [],
    sessions,
    qq: null,
  };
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

function mountPage() {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter>
        <FeedbackProvider>
          <Accounts />
        </FeedbackProvider>
      </MemoryRouter>,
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

function buttonsByText(label: string): HTMLButtonElement[] {
  return [...(host?.querySelectorAll<HTMLButtonElement>("button") ?? [])].filter(
    (b) => (b.textContent ?? "").trim() === label,
  );
}

function buttonByText(label: string): HTMLButtonElement {
  const found = buttonsByText(label)[0];
  if (!found) throw new Error(`找不到按钮「${label}」`);
  return found;
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".feedback-confirm-dialog");
}

function dialogMessage(): string {
  return dialog()?.querySelector(".feedback-confirm-message")?.textContent ?? "";
}

function dialogButton(label: string): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button"),
  ].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`确认框里找不到按钮「${label}」`);
  return found;
}

function apiCalls(method: string, path: string): ApiCall[] {
  return calls.filter((c) => c.method === method && c.path === path);
}

function errorText(): string {
  return host?.querySelector(".error-msg[role='alert']")?.textContent ?? "";
}

function mockApi(opts: {
  accounts: ReturnType<typeof account>[];
  detail?: () => unknown;
  handle?: (method: string, path: string, body: unknown) => unknown;
}) {
  apiMock.mockImplementation(async (path: string, o?: { method?: string; body?: unknown }) => {
    const method = o?.method ?? "GET";
    const body = o?.body;
    calls.push({ path, method, body });
    if (method === "GET" && path === "/api/admin/accounts") {
      return { accounts: opts.accounts };
    }
    if (method === "GET" && path === "/api/admin/accounts/catalog") {
      return CATALOG;
    }
    if (method === "GET" && path.startsWith("/api/admin/accounts/") && opts.detail) {
      return opts.detail();
    }
    const handled = opts.handle?.(method, path, body);
    if (handled !== undefined) return handled;
    throw new Error(`unexpected ${method} ${path}`);
  });
}

beforeEach(() => {
  calls = [];
  apiMock.mockReset();
  authMock.mockReturnValue(authState());
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
  authMock.mockReset();
});

describe("Accounts 确认框迁移", () => {
  it("重置密码：danger 确认框保留原文与换行，初始焦点在取消；取消不发请求，确认后展示临时密码", async () => {
    const target = account();
    mockApi({
      accounts: [target],
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/5/reset-password") {
          return { tempPassword: "TMP-9F3K", sessionsRevoked: 2 };
        }
      },
    });
    mountPage();
    await flush();
    expect(text()).toContain("张三");

    await click(buttonByText("重置密码"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe(
      "重置「张三」的密码？\n会生成临时密码，旧密码立即失效，且该账号所有登录（含其他设备、各系统）立即被踢下线。",
    );
    expect(dialogButton("确认").classList.contains("btn-danger")).toBe(true);
    expect(dialogButton("取消").classList.contains("btn-danger")).toBe(false);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/reset-password")).toHaveLength(0);

    await click(buttonByText("重置密码"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/reset-password")).toEqual([
      { path: "/api/admin/accounts/5/reset-password", method: "POST", body: undefined },
    ]);
    expect(text()).toContain("TMP-9F3K");
    expect(text()).toContain("已顺带吊销 2 个会话");
    expect(apiCalls("GET", "/api/admin/accounts")).toHaveLength(2);
  });

  it("解锁：default 确认框原文，初始焦点在确认；取消不发请求，确认后 POST unlock", async () => {
    const target = account({ id: 6, name: "李四", locked: true });
    mockApi({
      accounts: [target],
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/6/unlock") return { ok: true };
      },
    });
    mountPage();
    await flush();

    await click(buttonByText("解锁"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe("解锁「李四」？解锁后就能凭认证码绑定球队。");
    const confirmBtn = dialogButton("确认");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(false);
    expect(confirmBtn.classList.contains("btn-primary")).toBe(true);
    expect(document.activeElement).toBe(confirmBtn);

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/6/unlock")).toHaveLength(0);

    await click(buttonByText("解锁"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/6/unlock")).toEqual([
      { path: "/api/admin/accounts/6/unlock", method: "POST", body: undefined },
    ]);
    expect(apiCalls("GET", "/api/admin/accounts")).toHaveLength(2);
  });

  it("停用账号：详情内 danger 确认框原文与初始焦点；取消不发请求，确认后 POST disable", async () => {
    const target = account();
    mockApi({
      accounts: [target],
      detail: () => detailOf(target),
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/5/disable") {
          return { changed: true, sessionsRevoked: 2 };
        }
      },
    });
    mountPage();
    await flush();

    await click(buttonByText("管理"));
    expect(text()).toContain("停用账号");

    await click(buttonByText("停用账号"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe(
      "停用「张三」？\n停用后对方无法登录，且所有会话（含各系统）立即失效。",
    );
    expect(dialogButton("确认").classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/disable")).toHaveLength(0);

    await click(buttonByText("停用账号"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/disable")).toEqual([
      { path: "/api/admin/accounts/5/disable", method: "POST", body: { disabled: true } },
    ]);
    expect(apiCalls("GET", "/api/admin/accounts")).toHaveLength(2);
    expect(apiCalls("GET", "/api/admin/accounts/5")).toHaveLength(2);
  });

  it("启用账号：无需确认框，直接 POST disable=false", async () => {
    const target = account({ disabled: true });
    mockApi({
      accounts: [target],
      detail: () => detailOf(target),
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/5/disable") {
          return { changed: true, sessionsRevoked: 0 };
        }
      },
    });
    mountPage();
    await flush();
    await click(buttonByText("管理"));

    await click(buttonByText("启用账号"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/disable")).toEqual([
      { path: "/api/admin/accounts/5/disable", method: "POST", body: { disabled: false } },
    ]);
  });

  it("单条会话强制下线：danger 确认框文案与初始焦点；取消不发请求，确认按 sessionHash 吊销", async () => {
    const target = account();
    const sessions = [session("hash-a"), session("hash-b")];
    mockApi({
      accounts: [target],
      detail: () => detailOf(target, sessions),
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/5/sessions/revoke") {
          return { revoked: 1 };
        }
      },
    });
    mountPage();
    await flush();
    await click(buttonByText("管理"));
    expect(buttonsByText("强制下线")).toHaveLength(2);

    await click(buttonsByText("强制下线")[0]);
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe("把这条登录踢下线？");
    expect(dialogButton("确认").classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/sessions/revoke")).toHaveLength(0);

    await click(buttonsByText("强制下线")[0]);
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/sessions/revoke")).toEqual([
      {
        path: "/api/admin/accounts/5/sessions/revoke",
        method: "POST",
        body: { sessionHash: "hash-a" },
      },
    ]);
    expect(apiCalls("GET", "/api/admin/accounts/5")).toHaveLength(2);
  });

  it("全部踢下线：danger 确认框文案；取消不发请求，确认发空 body", async () => {
    const target = account();
    mockApi({
      accounts: [target],
      detail: () => detailOf(target, [session("hash-a")]),
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/5/sessions/revoke") {
          return { revoked: 1 };
        }
      },
    });
    mountPage();
    await flush();
    await click(buttonByText("管理"));

    await click(buttonByText("全部踢下线"));
    expect(dialog()).not.toBeNull();
    expect(dialogMessage()).toBe("把「张三」的全部登录踢下线？");
    expect(dialogButton("确认").classList.contains("btn-danger")).toBe(true);
    expect(document.activeElement).toBe(dialogButton("取消"));

    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/sessions/revoke")).toHaveLength(0);

    await click(buttonByText("全部踢下线"));
    await click(dialogButton("确认"));
    expect(dialog()).toBeNull();
    expect(apiCalls("POST", "/api/admin/accounts/5/sessions/revoke")).toEqual([
      { path: "/api/admin/accounts/5/sessions/revoke", method: "POST", body: {} },
    ]);
    expect(apiCalls("GET", "/api/admin/accounts/5")).toHaveLength(2);
  });

  it("操作失败：页内 error-msg 展示服务端错误，非 Error 异常回退到「重置失败」", async () => {
    const target = account();
    let failure: unknown = new Error("认证中心超时");
    mockApi({
      accounts: [target],
      handle: (method, path) => {
        if (method === "POST" && path === "/api/admin/accounts/5/reset-password") {
          throw failure;
        }
      },
    });
    mountPage();
    await flush();

    await click(buttonByText("重置密码"));
    await click(dialogButton("确认"));
    expect(errorText()).toBe("认证中心超时");
    expect(host!.querySelector(".code-reveal")).toBeNull();

    failure = "boom";
    await click(buttonByText("重置密码"));
    await click(dialogButton("确认"));
    expect(errorText()).toBe("重置失败");
  });
});
