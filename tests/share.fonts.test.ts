import { afterEach, describe, expect, it, vi } from "vitest";

type ShareMod = typeof import("../src/lib/share");

async function freshShare(): Promise<ShareMod> {
  vi.resetModules();
  return await import("../src/lib/share");
}
function stubFonts(load: (spec: string, text?: string) => Promise<unknown>) {
  vi.stubGlobal("document", { fonts: { load: vi.fn(load) } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("share.ts 字体协调", () => {
  it("无 document.fonts：warm 返回 true、ready 为 true、ensure 立即返回、版本为 0", async () => {
    vi.stubGlobal("document", undefined);
    const share = await freshShare();
    expect(share.shareFontsReady()).toBe(true);
    await expect(share.warmShareFonts()).resolves.toBe(true);
    await expect(share.ensureShareFonts()).resolves.toBeUndefined();
    expect(share.shareFontsTimeoutVersion()).toBe(0);
  });

  it("三族加载成功：缓存同一 promise，load 只调 3 次，ready 为 true", async () => {
    const load = vi.fn(async () => []);
    stubFonts(load as never);
    const share = await freshShare();
    expect(share.shareFontsReady()).toBe(false);
    const [a, b] = await Promise.all([share.warmShareFonts(), share.warmShareFonts()]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
    expect(load).toHaveBeenCalledWith('600 44px "Noto Serif SC"', "赛事总览战报");
    expect(load).toHaveBeenCalledWith('700 24px "JetBrains Mono"', "0123456789 :");
    expect(load).toHaveBeenCalledWith('400 24px "Inter"', "WHL abc 0123");
    expect(share.shareFontsReady()).toBe(true);
  });

  it("任一族失败：warm 返回 false、ready 为 false、不抛出", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFonts((spec) => (spec.includes("JetBrains") ? Promise.reject(new Error("boom")) : Promise.resolve([])) as never);
    const share = await freshShare();
    await expect(share.warmShareFonts()).resolves.toBe(false);
    expect(share.shareFontsReady()).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("JetBrains Mono"), expect.anything());
  });

  it("ensureShareFonts 等满 8000ms 才超时，版本号 +1 并 warn；字体后到可 warm=true", async () => {
    vi.useFakeTimers();
    const gates: Array<() => void> = [];
    stubFonts((() => new Promise((r) => gates.push(() => r([])))) as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const share = await freshShare();

    let settled = false;
    const p = share.ensureShareFonts().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(7999);
    expect(settled).toBe(false);
    expect(share.shareFontsTimeoutVersion()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("字体加载超时"));
    expect(share.shareFontsReady()).toBe(false);

    gates.forEach((resolve) => resolve());
    await expect(share.warmShareFonts()).resolves.toBe(true);
    expect(share.shareFontsReady()).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(1);
  });

  it("字体在超时前完成：不增加超时版本、不 warn", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFonts((async () => []) as never);
    const share = await freshShare();
    await share.ensureShareFonts();
    expect(share.shareFontsTimeoutVersion()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });
});
