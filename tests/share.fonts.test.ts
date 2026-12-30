import { afterEach, describe, expect, it, vi } from "vitest";

type ShareMod = typeof import("../src/lib/share");

async function freshShare(): Promise<ShareMod> {
  vi.resetModules();
  return await import("../src/lib/share");
}
function stubFonts(load: (spec: string, text?: string) => Promise<unknown>) {
  vi.stubGlobal("document", { fonts: { load: vi.fn(load) } });
}

type FakeLink = {
  tagName: string;
  rel: string;
  href: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
};

/** fake document：head.appendChild 同步触发 onload/onerror，fonts.load 记录调用 */
function stubDomFonts(
  options: {
    css?: "load" | "error";
    load?: (spec: string, text?: string) => Promise<unknown>;
  } = {},
) {
  const load = vi.fn(options.load ?? (async () => [{}] as unknown[]));
  const appended: FakeLink[] = [];
  const createElement = vi.fn((tag: string): FakeLink => {
    const attrs: Record<string, string> = {};
    return {
      tagName: tag.toUpperCase(),
      rel: "",
      href: "",
      dataset: {},
      attrs,
      setAttribute(name, value) {
        attrs[name] = value;
        if (name === "data-whl-share-sans") this.dataset.whlShareSans = value;
      },
      getAttribute(name) {
        return attrs[name] ?? null;
      },
      onload: null,
      onerror: null,
    };
  });
  const appendChild = vi.fn((el: FakeLink) => {
    appended.push(el);
    if (options.css === "error") el.onerror?.();
    else el.onload?.();
    return el;
  });
  const querySelector = vi.fn(() => null);
  vi.stubGlobal("document", {
    fonts: { load },
    head: { appendChild },
    createElement,
    querySelector,
  });
  return { load, appended, createElement, appendChild, querySelector };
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
    await expect(share.ensureShareSansCss()).resolves.toBe(false);
    await expect(share.warmShareFonts()).resolves.toBe(true);
    await expect(share.ensureShareFonts()).resolves.toBeUndefined();
    expect(share.shareFontsTimeoutVersion()).toBe(0);
  });

  it("三族加载成功：缓存同一 promise，load 只调 3 次，ready 为 true", async () => {
    const load = vi.fn(async () => [{}]);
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
    stubFonts((spec) => (spec.includes("JetBrains") ? Promise.reject(new Error("boom")) : Promise.resolve([{}])) as never);
    const share = await freshShare();
    await expect(share.warmShareFonts()).resolves.toBe(false);
    expect(share.shareFontsReady()).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("JetBrains Mono"), expect.anything());
  });

  it("空数组视为未加载：warm 与文本分片加载都返回 false", async () => {
    stubFonts((async () => []) as never);
    let share = await freshShare();
    await expect(share.warmShareFonts()).resolves.toBe(false);
    expect(share.shareFontsReady()).toBe(false);

    const env = stubDomFonts({ load: async () => [] });
    share = await freshShare();
    await expect(share.loadShareSansText("中文")).resolves.toBe(false);
    expect(env.load).toHaveBeenCalledWith('700 28px "WHL Share Sans"', "中文");

    // 基础三族也全部返回空数组时，ensureShareFonts 不能把 ready 置真
    await expect(share.ensureShareFonts("中文")).resolves.toBeUndefined();
    expect(share.shareFontsReady()).toBe(false);
  });

  it("ensureShareFonts 等满 8000ms 才超时，版本号 +1 并 warn；字体后到可 warm=true", async () => {
    vi.useFakeTimers();
    const gates: Array<() => void> = [];
    stubFonts((() => new Promise((r) => gates.push(() => r([{}])))) as never);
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
    stubFonts((async () => [{}]) as never);
    const share = await freshShare();
    await share.ensureShareFonts();
    expect(share.shareFontsTimeoutVersion()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ensureShareFonts(text)：注入中文字体 CSS，并按去重后的卡片字符加载分片", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = stubDomFonts();
    const share = await freshShare();

    await share.ensureShareFonts("中文字卡中A1");

    expect(env.createElement).toHaveBeenCalledWith("link");
    expect(env.appended).toHaveLength(1);
    const link = env.appended[0];
    expect(link.rel).toBe("stylesheet");
    expect(link.href).toBe("/fonts/noto-sans-sc.css");
    expect(link.getAttribute("data-whl-share-sans")).toBe("1");
    expect(env.appendChild).toHaveBeenCalledWith(link);
    expect(env.load).toHaveBeenCalledWith('700 28px "WHL Share Sans"', "中文字卡A1");
    expect(share.shareFontsReady()).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    // 再次绘制不同文本：复用已注入 CSS，只为新文本触发分片加载
    await share.ensureShareFonts("新字");
    expect(env.createElement).toHaveBeenCalledTimes(1);
    expect(env.appendChild).toHaveBeenCalledTimes(1);
    expect(env.load).toHaveBeenCalledWith('700 28px "WHL Share Sans"', "新字");
    expect(warn).not.toHaveBeenCalled();
  });

  it("文本分片超时：warmShareFonts 等待进行中的文本加载，解决后 warm/ready 为 true、版本为 1", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gates: Array<() => void> = [];
    const env = stubDomFonts({
      load: () => new Promise<unknown[]>((resolve) => gates.push(() => resolve([{}]))),
    });
    const share = await freshShare();

    let ensureSettled = false;
    const ensureP = share.ensureShareFonts("卡片中文").then(() => { ensureSettled = true; });
    await vi.advanceTimersByTimeAsync(7999);
    expect(ensureSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await ensureP;
    expect(ensureSettled).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("字体加载超时"));
    expect(share.shareFontsReady()).toBe(false);

    // 超时后自动重绘等待的 warmShareFonts 必须拿到仍在进行的文本加载 promise
    let warmSettled = false;
    const warmP = share.warmShareFonts().then((ok) => {
      warmSettled = true;
      return { ok, ready: share.shareFontsReady() };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(warmSettled).toBe(false);

    // 先放行基础三族 + 预热分片，文本加载随后发起
    gates.splice(0).forEach((resolve) => resolve());
    await vi.advanceTimersByTimeAsync(0);
    expect(env.load).toHaveBeenCalledWith('700 28px "WHL Share Sans"', "卡片中文");
    expect(warmSettled).toBe(false);
    gates.splice(0).forEach((resolve) => resolve());

    await expect(warmP).resolves.toEqual({ ok: true, ready: true });
    expect(warmSettled).toBe(true);
    expect(share.shareFontsReady()).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(1);
  });

  it("中文字体 CSS 加载失败：快速回退 false 并 warn，不挂死 ensure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = stubDomFonts({ css: "error" });
    const share = await freshShare();

    await expect(share.loadShareSansText("中文")).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith("[share] 分享卡中文字体样式加载失败，回退系统字体");

    await expect(share.ensureShareFonts("中文")).resolves.toBeUndefined();
    // 失败的 CSS promise 被缓存复用，不重复注入 link
    expect(env.createElement).toHaveBeenCalledTimes(1);
    expect(env.appendChild).toHaveBeenCalledTimes(1);
    // 中文分片失败不影响基础字体的 ready 语义
    expect(share.shareFontsReady()).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(0);
  });

  it("超时后基础字体到齐但中文分片 CSS 失败：warmShareFonts 仍为 true 且 ready 为 true（允许自动重绘）", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const gates: Array<() => void> = [];
    const env = stubDomFonts({
      css: "error",
      load: () => new Promise<unknown[]>((resolve) => gates.push(() => resolve([{}]))),
    });
    const share = await freshShare();

    const ensureP = share.ensureShareFonts("卡片中文");
    await vi.advanceTimersByTimeAsync(8000);
    await ensureP;
    expect(share.shareFontsTimeoutVersion()).toBe(1);
    expect(share.shareFontsReady()).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("字体加载超时"));

    // 超时后自动重绘：等待仍在进行的文本加载 promise
    let warmSettled = false;
    const warmP = share.warmShareFonts().then((ok) => {
      warmSettled = true;
      return { ok, ready: share.shareFontsReady() };
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(warmSettled).toBe(false);

    // 基础三族随后全部成功；中文分片 CSS 失败不阻断基础字体重绘
    gates.splice(0).forEach((resolve) => resolve());
    await expect(warmP).resolves.toEqual({ ok: true, ready: true });
    expect(share.shareFontsReady()).toBe(true);
    expect(share.shareFontsTimeoutVersion()).toBe(1);
    expect(warn).toHaveBeenCalledWith("[share] 分享卡中文字体样式加载失败，回退系统字体");
    expect(env.createElement).toHaveBeenCalledTimes(1);
    expect(env.appendChild).toHaveBeenCalledTimes(1);
  });

  it("collectShareText 递归收集字符串与数字、跳过 null/布尔并防环", async () => {
    const share = await freshShare();
    const node: { name: string; next?: unknown } = { name: "A" };
    node.next = node;

    expect(
      share.collectShareText({
        name: "WHL 联赛",
        rows: [["曼城", 3], null],
        ok: true,
        nope: false,
        ref: undefined,
      }),
    ).toBe("WHL 联赛曼城3");
    expect(share.collectShareText(node)).toBe("A");
    expect(share.collectShareText("纯字符串")).toBe("纯字符串");
    expect(share.collectShareText(null)).toBe("");
  });
});
