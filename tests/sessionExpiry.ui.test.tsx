// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "../src/auth";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

const SUPER = { id: 7, name: "超管", role: "superadmin", teamId: null, locked: false, mustChangePassword: false };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  apiMock.mockReset();
});

function Probe() {
  const { user } = useAuth();
  const loc = useLocation();
  return (
    <div
      data-user={user?.name ?? "none"}
      data-path={loc.pathname}
      data-from={String((loc.state as { from?: string } | null)?.from ?? "")}
    />
  );
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe("F2 会话过期处理", () => {
  it("收到 401 事件后清空用户并跳到 /login，from 保留原 pathname+search", async () => {
    apiMock.mockImplementation(async (path: string) => {
      if (path === "/api/auth/me") {
        return { user: SUPER, authMode: "shared", authHome: null, syncProbe: false };
      }
      throw new Error("unexpected " + path);
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <MemoryRouter initialEntries={["/admin/teams?x=1"]}>
          <AuthProvider>
            <Routes>
              <Route path="*" element={<Probe />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>,
      );
    });
    await flush();
    expect(host.querySelector("[data-user]")?.getAttribute("data-user")).toBe("超管");
    act(() => {
      window.dispatchEvent(new Event("whl:unauthorized"));
    });
    expect(host.querySelector("[data-user]")?.getAttribute("data-user")).toBe("none");
    expect(host.querySelector("[data-path]")?.getAttribute("data-path")).toBe("/login");
    expect(host.querySelector("[data-from]")?.getAttribute("data-from")).toBe("/admin/teams?x=1");
  });
});
