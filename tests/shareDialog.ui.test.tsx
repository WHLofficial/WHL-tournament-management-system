// @vitest-environment jsdom
// ShareDialog 向后兼容扩展：可选 controls 控件区与 redrawKey 防竞态重绘。
// 仓库未装 @testing-library，沿用 tests/standings.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ShareDialog } from "../src/components/ShareDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let dataUrlSeq = 0;

beforeAll(() => {
  // 分享弹窗会把 canvas 转 dataURL（jsdom 未实现）与探测 canShare；stub 掉避免噪音
  HTMLCanvasElement.prototype.toDataURL = vi.fn(
    () => `data:image/png;base64,${++dataUrlSeq}`,
  );
  HTMLCanvasElement.prototype.toBlob = function (cb) {
    cb(new Blob(["x"], { type: "image/png" }));
  };
});

beforeEach(() => {
  dataUrlSeq = 0;
  vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockClear();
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

afterEach(() => {
  unmountCurrent();
});

const baseProps = {
  onClose: () => {},
  title: "积分榜",
  url: "https://example.com/t/1?tab=standings",
};

describe("ShareDialog 可选 controls 与 redrawKey", () => {
  it("旧调用方式：open 时绘制一次并显示 dataURL，关闭不渲染，重开再次绘制，且无新类名/控件区", async () => {
    const draw = vi.fn(() => {});
    mount(<ShareDialog open {...baseProps} draw={draw} />);
    await flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledWith("image/png");
    const img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(host!.querySelector(".share-dialog--controls")).toBeNull();
    expect(host!.querySelector(".share-columns")).toBeNull();

    // 关闭后不渲染弹窗
    mount(<ShareDialog open={false} {...baseProps} draw={draw} />);
    await flush();
    expect(host!.querySelector(".share-dialog")).toBeNull();

    // 重新打开再次绘制并展示新图
    mount(<ShareDialog open {...baseProps} draw={draw} />);
    await flush();
    expect(draw).toHaveBeenCalledTimes(2);
    const reopened = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(reopened).not.toBeNull();
    expect(reopened!.getAttribute("src")).toBe("data:image/png;base64,2");
    expect(host!.querySelector(".share-dialog--controls")).toBeNull();
  });

  it("传入 controls：根节点带 share-dialog--controls，控件区在 .share-dialog 内、.share-actions 之前，按钮仍可见可点", async () => {
    const draw = vi.fn(() => {});
    let ctrlClicks = 0;
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    mount(
      <ShareDialog
        open
        {...baseProps}
        draw={draw}
        controls={
          <div className="share-columns">
            <button
              type="button"
              id="ctrl-btn"
              onClick={() => {
                ctrlClicks++;
              }}
            >
              列设置
            </button>
          </div>
        }
      />,
    );
    await flush();

    const dialog = host!.querySelector(".share-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.classList.contains("share-dialog--controls")).toBe(true);

    const controls = dialog.querySelector(".share-columns")!;
    expect(controls).not.toBeNull();
    expect(controls.textContent).toContain("列设置");
    const actions = dialog.querySelector(".share-actions")!;
    expect(actions).not.toBeNull();
    // controls 在 .share-actions 之前
    expect(
      controls.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // controls 内按钮可点
    await act(async () => {
      controls.querySelector<HTMLButtonElement>("#ctrl-btn")!.click();
    });
    expect(ctrlClicks).toBe(1);

    // 动作按钮仍可见可点（保存图片 / 复制链接），复制链接仍工作
    const actionButtons = [...actions.querySelectorAll<HTMLButtonElement>("button")];
    expect(actionButtons.map((b) => b.textContent)).toEqual(["保存图片", "复制链接"]);
    for (const b of actionButtons) expect(b.disabled).toBe(false);
    const copyBtn = actionButtons[1];
    await act(async () => {
      copyBtn.click();
    });
    await flush();
    expect(writeText).toHaveBeenCalledWith(baseProps.url);
    expect(copyBtn.textContent).toBe("已复制");
    const img = dialog.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,1");
  });

  it("redrawKey 变化触发重绘；旧请求晚于新请求完成时不覆盖新图、不重复调用 toDataURL", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const draw = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    expect(draw).toHaveBeenCalledTimes(1);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(draw).toHaveBeenCalledTimes(2);

    // 第二次先完成：生成新图
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    let img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);

    // 第一次后完成：被丢弃，不覆盖图片、不再转 dataURL
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    expect(draw).toHaveBeenCalledTimes(2);
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);
    img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(host!.querySelector(".error-msg")).toBeNull();
  });

  it("最新绘制失败显示错误，后续 redrawKey 成功清除错误；旧请求在较新成功后失败不覆盖图也不显示错误", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const third = deferred<void>();
    const draw = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(draw).toHaveBeenCalledTimes(2);

    // 最新请求失败：显示中文错误
    await act(async () => {
      second.reject(new Error("draw failed"));
      await second.promise.catch(() => {});
    });
    await flush();
    expect(host!.querySelector(".error-msg")?.textContent).toBe("生成分享图失败");
    expect(host!.querySelector("img.share-canvas")).toBeNull();

    // redrawKey 再变且成功：清除错误并显示新图
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="2" />);
    expect(draw).toHaveBeenCalledTimes(3);
    await act(async () => {
      third.resolve();
      await third.promise;
    });
    await flush();
    expect(host!.querySelector(".error-msg")).toBeNull();
    let img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);

    // 旧请求（第一次）此时才 reject：不覆盖图片、不显示错误
    await act(async () => {
      first.reject(new Error("stale failure"));
      await first.promise.catch(() => {});
    });
    await flush();
    expect(host!.querySelector(".error-msg")).toBeNull();
    img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);
  });

  it("重绘期间保留旧预览图，直到新图绘制成功才替换", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const draw = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    let img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");

    // 第二轮绘制尚未完成：旧图仍在
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(draw).toHaveBeenCalledTimes(2);
    await flush();
    img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(host!.querySelector(".error-msg")).toBeNull();

    // 新图成功后才替换
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    img = host!.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,2");
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(2);
  });
});
