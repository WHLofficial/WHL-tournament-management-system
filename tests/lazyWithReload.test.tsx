// @vitest-environment jsdom
import { act, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  CHUNK_RELOAD_KEY,
  isChunkLoadError,
  lazyWithReload,
} from "../src/lib/lazyWithReload";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Suspense fallback={<span>loading…</span>}>{node}</Suspense>);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return { container, root };
}

describe("isChunkLoadError", () => {
  it("recognizes chunk load failures and rejects ordinary errors", () => {
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: http://x/a.js"))).toBe(true);
    expect(isChunkLoadError(new Error("error loading dynamically imported module"))).toBe(true);
    expect(isChunkLoadError(new Error("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Loading chunk 42 failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/x.css"))).toBe(true);
    const named = new Error("x");
    named.name = "ChunkLoadError";
    expect(isChunkLoadError(named)).toBe(true);
    expect(isChunkLoadError(new Error("boom"))).toBe(false);
    expect(isChunkLoadError("Failed to fetch dynamically imported module")).toBe(false);
  });
});

describe("lazyWithReload", () => {
  it("renders on success and clears the reload flag", async () => {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
    const reload = vi.fn();
    const Lazy = lazyWithReload(async () => ({ default: () => <div>ready</div> }), reload);
    const { container, root } = await mount(<Lazy />);
    expect(container.textContent).toContain("ready");
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("reloads once on a chunk error and keeps the loading fallback", async () => {
    sessionStorage.clear();
    const reload = vi.fn();
    const factory = async (): Promise<{ default: () => null }> => {
      throw new TypeError("Failed to fetch dynamically imported module: http://x/chunk.js");
    };
    const Lazy = lazyWithReload(factory, reload);
    const { container, root } = await mount(<Lazy />);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBe("1");
    expect(container.textContent).toContain("loading…");
    act(() => root.unmount());
  });
});
