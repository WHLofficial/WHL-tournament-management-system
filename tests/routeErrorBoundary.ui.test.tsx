// @vitest-environment jsdom
import { act, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RouteErrorBoundary } from "../src/components/RouteErrorBoundary";
import { CHUNK_RELOAD_KEY, lazyWithReload } from "../src/lib/lazyWithReload";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Boom(): never {
  throw new Error("render boom");
}

async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { container, root };
}

beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("RouteErrorBoundary", () => {
  it("shows fallback UI and reload clears the retry flag", async () => {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
    const onReload = vi.fn();
    const { container, root } = await mount(
      <RouteErrorBoundary onReload={onReload}>
        <Boom />
      </RouteErrorBoundary>,
    );
    expect(container.textContent).toContain("页面加载失败，请刷新重试");
    const button = container.querySelector("button");
    expect(button?.textContent).toBe("刷新");
    await act(async () => button!.click());
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
    expect(onReload).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("shows fallback on a second chunk failure without auto reloading", async () => {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
    const autoReload = vi.fn();
    const onReload = vi.fn();
    const factory = async (): Promise<{ default: () => null }> => {
      throw new TypeError("Failed to fetch dynamically imported module: http://x/chunk.js");
    };
    const Lazy = lazyWithReload(factory, autoReload);
    const { container, root } = await mount(
      <RouteErrorBoundary onReload={onReload}>
        <Suspense fallback={<span>loading…</span>}>
          <Lazy />
        </Suspense>
      </RouteErrorBoundary>,
    );
    expect(autoReload).not.toHaveBeenCalled();
    expect(container.textContent).toContain("页面加载失败，请刷新重试");
    expect(onReload).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("shows fallback without auto reload when sessionStorage is unavailable", async () => {
    const autoReload = vi.fn();
    const onReload = vi.fn();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage denied");
    });
    const factory = async (): Promise<{ default: () => null }> => {
      throw new TypeError("Failed to fetch dynamically imported module: http://x/chunk.js");
    };
    const Lazy = lazyWithReload(factory, autoReload);
    const { container, root } = await mount(
      <RouteErrorBoundary onReload={onReload}>
        <Suspense fallback={<span>loading…</span>}>
          <Lazy />
        </Suspense>
      </RouteErrorBoundary>,
    );
    expect(autoReload).not.toHaveBeenCalled();
    expect(container.textContent).toContain("页面加载失败，请刷新重试");
    act(() => root.unmount());
  });
});
