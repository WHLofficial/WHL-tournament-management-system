// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Login } from "../src/pages/Login";
import { Register } from "../src/pages/Register";
import { ChangePassword } from "../src/pages/ChangePassword";

const { authMock, apiMock } = vi.hoisted(() => ({ authMock: vi.fn(), apiMock: vi.fn() }));
vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return { ...actual, useAuth: () => authMock() };
});
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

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

function h1Texts(): string[] {
  return [...(host?.querySelectorAll("h1") ?? [])].map((el) => (el.textContent ?? "").trim());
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

describe("M3 页面主标题 h1（UI）", () => {
  it("Login 渲染唯一 h1「登录」", () => {
    mount(
      <MemoryRouter initialEntries={["/login"]}>
        <Login />
      </MemoryRouter>,
    );
    expect(h1Texts()).toEqual(["登录"]);
  });

  it("Register 渲染唯一 h1「注册」", () => {
    mount(
      <MemoryRouter initialEntries={["/register"]}>
        <Register />
      </MemoryRouter>,
    );
    expect(h1Texts()).toEqual(["注册"]);
  });

  it("ChangePassword 共享模式渲染唯一 h1「改密码」", () => {
    mount(
      <MemoryRouter initialEntries={["/password"]}>
        <ChangePassword />
      </MemoryRouter>,
    );
    expect(h1Texts()).toEqual(["改密码"]);
  });

  it("ChangePassword OIDC 模式同样渲染唯一 h1「改密码」", () => {
    authMock.mockReturnValue(authState({ authMode: "oidc", authHome: "https://auth.example" }));
    mount(
      <MemoryRouter initialEntries={["/password"]}>
        <ChangePassword />
      </MemoryRouter>,
    );
    expect(h1Texts()).toEqual(["改密码"]);
  });
});
