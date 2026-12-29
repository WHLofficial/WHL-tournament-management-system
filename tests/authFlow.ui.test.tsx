// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Login } from "../src/pages/Login";
import { Register } from "../src/pages/Register";

const { authMock, apiMock } = vi.hoisted(() => ({ authMock: vi.fn(), apiMock: vi.fn() }));
vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return { ...actual, useAuth: () => authMock() };
});
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

const COACH = { id: 5, name: "李教练", role: "coach", teamId: 1, locked: false, mustChangePassword: false };
function authState(over: Record<string, unknown> = {}) {
  return {
    user: null,
    loading: false,
    authMode: "shared",
    authHome: null,
    refresh: async () => {},
    applyUser: () => {},
    logout: async () => {},
    ...over,
  };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement | null = null;
function mount(node: ReactNode) {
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
function stateProbe() {
  return host!.querySelector("[data-path]") as HTMLElement | null;
}
function LocationProbe() {
  const loc = useLocation();
  return (
    <output
      data-path={loc.pathname}
      data-search={loc.search}
      data-from={String((loc.state as { from?: string } | null)?.from ?? "")}
    />
  );
}

beforeEach(() => {
  authMock.mockReturnValue(authState());
  apiMock.mockReset();
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
});

describe("F5 已登录访问登录/注册页直接回跳", () => {
  it.each(["shared", "oidc"])("%s 模式下 /login 直接 Navigate 回 from，不渲染表单", async (authMode) => {
    authMock.mockReturnValue(authState({ user: COACH, authMode }));
    mount(
      <MemoryRouter initialEntries={[{ pathname: "/login", state: { from: "/my-team?view=schedule" } }]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    await flush();
    expect(stateProbe()?.getAttribute("data-path")).toBe("/my-team");
    expect(stateProbe()?.getAttribute("data-search")).toBe("?view=schedule");
    expect(host!.querySelector("form")).toBeNull();
  });
});

describe("F3 登录/注册互相跳转保留 state", () => {
  it("登录页注册链接点击后 /register 仍带原 from", async () => {
    mount(
      <MemoryRouter initialEntries={[{ pathname: "/login", state: { from: "/my-team?view=schedule" } }]}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    const link = host!.querySelector('a[href="/register"]') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    await act(async () => {
      link.click();
    });
    expect(stateProbe()?.getAttribute("data-from")).toBe("/my-team?view=schedule");
  });

  it("注册页登录链接点击后 /login 仍带原 from", async () => {
    mount(
      <MemoryRouter initialEntries={[{ pathname: "/register", state: { from: "/my-team?view=schedule" } }]}>
        <Routes>
          <Route path="/register" element={<Register />} />
          <Route path="/login" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    const link = host!.querySelector('a[href="/login"]') as HTMLAnchorElement;
    expect(link).toBeTruthy();
    await act(async () => {
      link.click();
    });
    expect(stateProbe()?.getAttribute("data-from")).toBe("/my-team?view=schedule");
  });
});

describe("F3 注册成功回跳 from", () => {
  function typeValue(el: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  it("提交注册后 navigate 到 from 完整路径（含 query）", async () => {
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/auth/register") return { ok: true } as never;
      throw new Error("unexpected " + path);
    });
    authMock.mockReturnValue(authState({ refresh: vi.fn(async () => {}) }));
    mount(
      <MemoryRouter initialEntries={[{ pathname: "/register", state: { from: "/my-team?view=schedule" } }]}>
        <Routes>
          <Route path="/register" element={<Register />} />
          <Route path="/my-team" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    const inputs = [...host!.querySelectorAll("form input")] as HTMLInputElement[];
    typeValue(inputs[0], "新用户");
    typeValue(inputs[1], "abc12345");
    typeValue(inputs[2], "abc12345");
    const form = host!.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(apiMock).toHaveBeenCalledWith("/api/auth/register", expect.objectContaining({ method: "POST" }));
    expect(stateProbe()?.getAttribute("data-path")).toBe("/my-team");
    expect(stateProbe()?.getAttribute("data-search")).toBe("?view=schedule");
  });
});

describe("F4 战报页登录链接带 from", () => {
  it("ReportPage 的登录链接带当前路径 state", () => {
    const src = readFileSync("src/pages/ReportPage.tsx", "utf8");
    expect(src).toContain("const location = useLocation();");
    expect(src).toContain('<Link to="/login" state={{ from: location.pathname + location.search }}>登录</Link>');
  });
});
