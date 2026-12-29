// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RequireRole } from "../src/components/ui";
import { roleHome } from "../src/auth";

const { authMock } = vi.hoisted(() => ({ authMock: vi.fn() }));
vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return { ...actual, useAuth: () => authMock() };
});

const COACH = { id: 5, name: "李教练", role: "coach", teamId: 1, locked: false, mustChangePassword: false };
const ADMIN = { id: 2, name: "管理员", role: "admin", teamId: null, locked: false, mustChangePassword: false };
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
beforeEach(() => authMock.mockReturnValue(authState()));
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  authMock.mockReset();
});

function LoginProbe() {
  const loc = useLocation();
  return <output data-from={String((loc.state as { from?: string } | null)?.from ?? "")} />;
}

describe("F1 越权页有出口", () => {
  it("角色不足：有标题、说明、首页与工作台链接，不渲染受保护内容", () => {
    authMock.mockReturnValue(authState({ user: COACH }));
    mount(
      <MemoryRouter initialEntries={["/admin"]}>
        <Routes>
          <Route
            path="/admin"
            element={
              <RequireRole roles={["admin", "superadmin"]}>
                <p>secret</p>
              </RequireRole>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(host!.querySelector("h1")?.textContent).toBe("没有权限");
    expect(host!.querySelector("main")?.textContent).toContain("需要 管理员 / 超管 权限");
    expect(host!.querySelector("main")?.textContent).not.toContain("secret");
    expect(host!.querySelector('main a[href="/"]')?.textContent).toBe("返回首页");
    expect(host!.querySelector('main a[href="/my-team"]')?.textContent).toBe("返回我的工作台");
  });

  it("roleHome 映射与角色匹配放行", () => {
    expect(roleHome("coach")).toBe("/my-team");
    expect(roleHome("admin")).toBe("/admin");
    expect(roleHome("superadmin")).toBe("/admin");
    expect(roleHome("other")).toBe("/");
    authMock.mockReturnValue(authState({ user: ADMIN }));
    mount(
      <MemoryRouter initialEntries={["/admin"]}>
        <Routes>
          <Route
            path="/admin"
            element={
              <RequireRole roles={["admin", "superadmin"]}>
                <p>secret</p>
              </RequireRole>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    // RequireRole 放行时直接渲染页面组件（各页面自带 <Page>），此用例子节点为裸 <p>，故断言 host 文本
    expect(host!.textContent).toContain("secret");
  });
});

describe("F3 未登录回跳保留 query", () => {
  it("RequireRole 重定向到 /login 时 state.from 含 pathname + search", () => {
    authMock.mockReturnValue(authState({ user: null }));
    mount(
      <MemoryRouter initialEntries={["/admin?tab=teams"]}>
        <Routes>
          <Route
            path="/admin"
            element={
              <RequireRole roles={["admin", "superadmin"]}>
                <p>secret</p>
              </RequireRole>
            }
          />
          <Route path="/login" element={<LoginProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(host!.querySelector("output")?.getAttribute("data-from")).toBe("/admin?tab=teams");
  });
});
