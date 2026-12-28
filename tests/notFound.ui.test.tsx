// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";

vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return {
    ...actual,
    AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    useAuth: () => ({
      user: null,
      loading: false,
      authMode: "shared",
      authHome: null,
      refresh: async () => {},
      applyUser: () => {},
      logout: async () => {},
    }),
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
});

function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

describe("404 与跳转主内容", () => {
  it("未知路径渲染 404 页、设置标题并带 skip link", () => {
    mount(
      <MemoryRouter initialEntries={["/no-such-page-xyz"]}>
        <App />
      </MemoryRouter>,
    );
    expect(host!.querySelector("h1")?.textContent).toBe("页面不存在");
    expect(host!.querySelector("main a")?.textContent).toContain("回到首页");
    expect(host!.querySelector("main a")?.getAttribute("href")).toBe("/");
    expect(document.title).toBe("页面不存在 · WHL 赛事系统");
    const skip = host!.querySelector("a.skip-link");
    expect(skip?.getAttribute("href")).toBe("#main-content");
    const main = host!.querySelector("main");
    expect(main?.id).toBe("main-content");
    expect(main?.getAttribute("tabindex")).toBe("-1");
  });

  it("无顶栏的 bare 路由不渲染 skip link", () => {
    mount(
      <MemoryRouter initialEntries={["/login"]}>
        <App />
      </MemoryRouter>,
    );
    expect(host!.querySelector("a.skip-link")).toBeNull();
  });
});
