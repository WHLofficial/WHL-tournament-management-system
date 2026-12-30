// @vitest-environment jsdom
// ShareDialog 字体加载态、超时自动重绘与挂载预热。
// 仓库未装 @testing-library，沿用 tests/shareDialog.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const fontMocks = vi.hoisted(() => ({
  warmShareFonts: vi.fn(),
  shareFontsReady: vi.fn(),
  shareFontsTimeoutVersion: vi.fn(),
}));
vi.mock("../src/lib/share", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/share")>();
  return {
    ...actual,
    warmShareFonts: fontMocks.warmShareFonts,
    shareFontsReady: fontMocks.shareFontsReady,
    shareFontsTimeoutVersion: fontMocks.shareFontsTimeoutVersion,
  };
});
import { ShareDialog } from "../src/components/ShareDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let dataUrlSeq = 0;

beforeAll(() => {
  // 分享弹窗会把 canvas 转 dataURL（jsdom 未实现）与探测 canShare；stub 掉避免噪音。
  HTMLCanvasElement.prototype.toDataURL = vi.fn(
    () => `data:image/png;base64,${++dataUrlSeq}`,
  );
  HTMLCanvasElement.prototype.toBlob = function (cb) {
    cb(new Blob([this.dataset.draw ?? "x"], { type: "image/png" }));
  };
});

beforeEach(() => {
  dataUrlSeq = 0;
  vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockClear();
  fontMocks.warmShareFonts.mockReset();
  fontMocks.shareFontsReady.mockReset();
  fontMocks.shareFontsTimeoutVersion.mockReset();
  fontMocks.warmShareFonts.mockResolvedValue(true);
  fontMocks.shareFontsReady.mockReturnValue(true);
  fontMocks.shareFontsTimeoutVersion.mockReturnValue(0);
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function unmountCurrent() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
}

/** 复用同一个 root：同一测试内再次调用即 rerender（用于切换 open/redrawKey） */
function mount(node: ReactNode) {
  if (!root) {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const restorers: Array<() => void> = [];

afterEach(() => {
  unmountCurrent();
  for (const restore of restorers.splice(0).reverse()) restore();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
  vi.useRealTimers();
});

const baseProps = {
  onClose: () => {},
  title: "积分榜",
  url: "https://example.com/t/1?tab=standings",
};

function buttonByText(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === label,
  );
}

function previewSrc(): string | null {
  return document.querySelector<HTMLImageElement>("img.share-canvas")?.getAttribute("src") ?? null;
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

describe("ShareDialog 字体加载态、超时重绘与预热", () => {
  it("绘制未完成时显示加载态并禁用保存；完成后加载态消失、显示预览且可保存", async () => {
    const gate = deferred<void>();
    const draw = vi.fn(() => gate.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} />);

    const loading = document.querySelector(".share-loading");
    expect(loading).not.toBeNull();
    expect(loading!.getAttribute("role")).toBe("status");
    expect(loading!.textContent).toContain("正在生成分享图");
    expect(buttonByText("保存图片")).toBeDefined();
    expect(buttonByText("保存图片")!.disabled).toBe(true);
    expect(document.querySelector("img.share-canvas")).toBeNull();

    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    await flush();

    expect(document.querySelector(".share-loading")).toBeNull();
    expect(document.querySelector("img.share-canvas")).not.toBeNull();
    expect(buttonByText("保存图片")!.disabled).toBe(false);
  });

  it("字体超时后才到达且加载成功：自动重绘并替换为新预览", async () => {
    const gates = [deferred<void>(), deferred<void>()];
    const warmGate = deferred<boolean>();
    let timeoutVersion = 0;
    let calls = 0;
    const draw = vi.fn(() => {
      calls++;
      if (calls === 1) timeoutVersion = 1;
      return gates[calls - 1].promise;
    });
    fontMocks.shareFontsTimeoutVersion.mockImplementation(() => timeoutVersion);
    fontMocks.warmShareFonts.mockReturnValue(warmGate.promise);
    fontMocks.shareFontsReady.mockReturnValue(false);

    mount(<ShareDialog open {...baseProps} draw={draw} />);
    expect(draw).toHaveBeenCalledTimes(1);

    // 首次绘制完成：此时字体尚未到达（曾超时），先展示回退字体图
    await act(async () => {
      gates[0].resolve();
      await gates[0].promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(previewSrc()).toBe("data:image/png;base64,1");
    expect(fontMocks.warmShareFonts).toHaveBeenCalled();

    // 字体加载成功并已就绪：自动触发第二次绘制
    fontMocks.shareFontsReady.mockReturnValue(true);
    await act(async () => {
      warmGate.resolve(true);
      await warmGate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(2);
    // 重绘尚未完成：旧预览仍在
    expect(previewSrc()).toBe("data:image/png;base64,1");

    await act(async () => {
      gates[1].resolve();
      await gates[1].promise;
    });
    await flush();
    expect(previewSrc()).toBe("data:image/png;base64,2");
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it("字体加载失败：不触发重绘，保留原预览", async () => {
    const gate = deferred<void>();
    const warmGate = deferred<boolean>();
    let timeoutVersion = 0;
    let calls = 0;
    const draw = vi.fn(() => {
      calls++;
      if (calls === 1) timeoutVersion = 1;
      return gate.promise;
    });
    fontMocks.shareFontsTimeoutVersion.mockImplementation(() => timeoutVersion);
    fontMocks.warmShareFonts.mockReturnValue(warmGate.promise);
    fontMocks.shareFontsReady.mockReturnValue(true);

    mount(<ShareDialog open {...baseProps} draw={draw} />);
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(previewSrc()).toBe("data:image/png;base64,1");

    await act(async () => {
      warmGate.resolve(false);
      await warmGate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(previewSrc()).toBe("data:image/png;base64,1");
  });

  it("字体未超时（timeoutVersion 未增长）：字体就绪也不重绘", async () => {
    const gate = deferred<void>();
    const warmGate = deferred<boolean>();
    fontMocks.shareFontsTimeoutVersion.mockReturnValue(0);
    fontMocks.warmShareFonts.mockReturnValue(warmGate.promise);
    fontMocks.shareFontsReady.mockReturnValue(false);
    const draw = vi.fn(() => gate.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} />);
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(previewSrc()).toBe("data:image/png;base64,1");

    fontMocks.shareFontsReady.mockReturnValue(true);
    await act(async () => {
      warmGate.resolve(true);
      await warmGate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(previewSrc()).toBe("data:image/png;base64,1");
  });

  it("关闭弹窗后旧字体回执不触发重绘", async () => {
    const gate = deferred<void>();
    const warmGate = deferred<boolean>();
    let timeoutVersion = 0;
    let calls = 0;
    const draw = vi.fn(() => {
      calls++;
      if (calls === 1) timeoutVersion = 1;
      return gate.promise;
    });
    fontMocks.shareFontsTimeoutVersion.mockImplementation(() => timeoutVersion);
    fontMocks.warmShareFonts.mockReturnValue(warmGate.promise);
    fontMocks.shareFontsReady.mockReturnValue(true);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    await flush();
    expect(previewSrc()).toBe("data:image/png;base64,1");

    mount(<ShareDialog open={false} {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      warmGate.resolve(true);
      await warmGate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(document.querySelector("img.share-canvas")).toBeNull();
  });

  it("切换 redrawKey 后旧字体回执不触发额外重绘（只保留 redrawKey 的一次）", async () => {
    const gates = [deferred<void>(), deferred<void>()];
    const warmGate = deferred<boolean>();
    let timeoutVersion = 0;
    let calls = 0;
    const draw = vi.fn(() => {
      calls++;
      if (calls === 1) timeoutVersion = 1;
      return gates[calls - 1].promise;
    });
    fontMocks.shareFontsTimeoutVersion.mockImplementation(() => timeoutVersion);
    fontMocks.warmShareFonts.mockReturnValue(warmGate.promise);
    fontMocks.shareFontsReady.mockReturnValue(true);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      gates[0].resolve();
      await gates[0].promise;
    });
    await flush();
    expect(previewSrc()).toBe("data:image/png;base64,1");

    // redrawKey 切换触发一次新绘制
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(draw).toHaveBeenCalledTimes(2);

    // 旧回执到达：不得再触发第三次绘制
    await act(async () => {
      warmGate.resolve(true);
      await warmGate.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(2);
    expect(previewSrc()).toBe("data:image/png;base64,1");

    await act(async () => {
      gates[1].resolve();
      await gates[1].promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(2);
    expect(previewSrc()).toBe("data:image/png;base64,2");
  });

  it("挂载即预热：无 requestIdleCallback 时 300ms 定时器触发一次 warmShareFonts", async () => {
    vi.useFakeTimers();
    fontMocks.warmShareFonts.mockResolvedValue(true);
    const draw = vi.fn(() => {});

    mount(<ShareDialog open={false} {...baseProps} draw={draw} />);

    await vi.advanceTimersByTimeAsync(299);
    expect(fontMocks.warmShareFonts).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(fontMocks.warmShareFonts).toHaveBeenCalledTimes(1);
    expect(draw).not.toHaveBeenCalled();
  });

  it("挂载预热：存在 requestIdleCallback 时以 { timeout: 1500 } 调度，卸载时取消", () => {
    const w = window as IdleWindow;
    const origIdle = w.requestIdleCallback;
    const origCancel = w.cancelIdleCallback;
    const idle = vi.fn((_cb: () => void, _opts?: { timeout: number }) => 42);
    const cancel = vi.fn();
    w.requestIdleCallback = idle;
    w.cancelIdleCallback = cancel;
    restorers.push(() => {
      if (origIdle) w.requestIdleCallback = origIdle;
      else delete w.requestIdleCallback;
      if (origCancel) w.cancelIdleCallback = origCancel;
      else delete w.cancelIdleCallback;
    });
    fontMocks.warmShareFonts.mockResolvedValue(true);

    mount(<ShareDialog open={false} {...baseProps} draw={() => {}} />);

    expect(idle).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledWith(expect.any(Function), { timeout: 1500 });
    expect(fontMocks.warmShareFonts).not.toHaveBeenCalled();

    const cb = idle.mock.calls[0][0];
    act(() => cb());
    expect(fontMocks.warmShareFonts).toHaveBeenCalledTimes(1);

    unmountCurrent();
    expect(cancel).toHaveBeenCalledWith(42);
  });
});
