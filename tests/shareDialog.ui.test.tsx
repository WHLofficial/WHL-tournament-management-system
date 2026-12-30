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
  // 分享弹窗会把 canvas 转 dataURL（jsdom 未实现）与探测 canShare；stub 掉避免噪音。
  // toBlob 输出携带 canvas.dataset.draw：测试借此确认保存/导出实际使用的是哪张快照画布。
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

/** 拦截下载链路（URL.createObjectURL + <a>.click），返回实际导出的 blob 与文件名 */
function stubDownload() {
  const blobs: Blob[] = [];
  const downloads: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:mock";
    }),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  const clickSpy = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
  return {
    blobs,
    downloads,
    restore() {
      clickSpy.mockRestore();
      if (origCreate) {
        Object.defineProperty(URL, "createObjectURL", {
          configurable: true,
          writable: true,
          value: origCreate,
        });
      } else {
        delete (URL as { createObjectURL?: unknown }).createObjectURL;
      }
      if (origRevoke) {
        Object.defineProperty(URL, "revokeObjectURL", {
          configurable: true,
          writable: true,
          value: origRevoke,
        });
      } else {
        delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
      }
    },
  };
}

afterEach(() => {
  unmountCurrent();
  for (const restore of restorers.splice(0).reverse()) restore();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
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
    const img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(document.querySelector(".share-dialog--controls")).toBeNull();
    expect(document.querySelector(".share-columns")).toBeNull();

    // 关闭后不渲染弹窗
    mount(<ShareDialog open={false} {...baseProps} draw={draw} />);
    await flush();
    expect(document.querySelector(".share-dialog")).toBeNull();

    // 重新打开再次绘制并展示新图
    mount(<ShareDialog open {...baseProps} draw={draw} />);
    await flush();
    expect(draw).toHaveBeenCalledTimes(2);
    const reopened = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(reopened).not.toBeNull();
    expect(reopened!.getAttribute("src")).toBe("data:image/png;base64,2");
    expect(document.querySelector(".share-dialog--controls")).toBeNull();
  });

  it("传入 controls：根节点带 share-dialog--controls，控件区在 .share-dialog 内、.share-actions 之前，按钮仍可见可点", async () => {
    const draw = vi.fn(() => {});
    let ctrlClicks = 0;
    const writeText = vi.fn(async () => {});
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    restorers.push(() => {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else delete (navigator as { clipboard?: unknown }).clipboard;
    });
    const copyTimers: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timerSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
        const id = realSetTimeout.call(globalThis, fn, ms, ...args);
        if (ms === 2000) copyTimers.push(id);
        return id;
      }) as typeof setTimeout);
    restorers.push(() => {
      for (const id of copyTimers) clearTimeout(id);
      timerSpy.mockRestore();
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

    const dialog = document.querySelector(".share-dialog")!;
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
    let img = document.querySelector<HTMLImageElement>("img.share-canvas");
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
    img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(document.querySelector(".error-msg")).toBeNull();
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
    const errEl = document.querySelector(".error-msg");
    expect(errEl?.textContent).toBe("生成分享图失败");
    expect(errEl?.getAttribute("role")).toBe("alert");
    expect(document.querySelector("img.share-canvas")).toBeNull();

    // redrawKey 再变且成功：清除错误并显示新图
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="2" />);
    expect(draw).toHaveBeenCalledTimes(3);
    await act(async () => {
      third.resolve();
      await third.promise;
    });
    await flush();
    expect(document.querySelector(".error-msg")).toBeNull();
    let img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);

    // 旧请求（第一次）此时才 reject：不覆盖图片、不显示错误
    await act(async () => {
      first.reject(new Error("stale failure"));
      await first.promise.catch(() => {});
    });
    await flush();
    expect(document.querySelector(".error-msg")).toBeNull();
    img = document.querySelector<HTMLImageElement>("img.share-canvas");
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
    let img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");

    // 第二轮绘制尚未完成：旧图仍在
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(draw).toHaveBeenCalledTimes(2);
    await flush();
    img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(document.querySelector(".error-msg")).toBeNull();

    // 新图成功后才替换
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,2");
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(2);
  });

  it("旧请求在最新请求仍挂起时成功或失败：不显示旧图或错误，最新请求完成后正常出图", async () => {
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

    // 旧请求 1 在更新的请求 2 仍挂起时完成：不能提前展示旧图
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    expect(document.querySelector("img.share-canvas")).toBeNull();
    expect(document.querySelector(".error-msg")).toBeNull();
    expect(HTMLCanvasElement.prototype.toDataURL).not.toHaveBeenCalled();

    // 再发起最新请求 3；请求 2 在 3 仍挂起时失败：不能显示错误
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="2" />);
    await act(async () => {
      second.reject(new Error("stale failure"));
      await second.promise.catch(() => {});
    });
    await flush();
    expect(document.querySelector("img.share-canvas")).toBeNull();
    expect(document.querySelector(".error-msg")).toBeNull();

    // 最新请求 3 成功后才正常出图
    await act(async () => {
      third.resolve();
      await third.promise;
    });
    await flush();
    const img = document.querySelector<HTMLImageElement>("img.share-canvas");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,1");
    expect(document.querySelector(".error-msg")).toBeNull();
    expect(HTMLCanvasElement.prototype.toDataURL).toHaveBeenCalledTimes(1);
  });

  it("旧请求晚完成不能污染导出：保存使用最新成功快照", async () => {
    const outlets = stubDownload();
    restorers.push(outlets.restore);
    const gates = [deferred<void>(), deferred<void>()];
    const canvases: HTMLCanvasElement[] = [];
    const draw = vi.fn((canvas: HTMLCanvasElement) => {
      const index = canvases.length + 1;
      canvases.push(canvas);
      canvas.dataset.draw = String(index);
      return gates[index - 1].promise.then(() => {
        // 模拟真实 draw 在 await 字体/图片之后才落笔：旧请求晚完成会重绘它自己的画布
        canvas.dataset.draw = String(index);
      });
    });

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(canvases).toHaveLength(2);
    expect(canvases[0]).not.toBe(canvases[1]);

    // 新请求先完成并发布
    await act(async () => {
      gates[1].resolve();
      await gates[1].promise;
    });
    await flush();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,1");

    // 旧请求后完成（重绘了它自己的旧画布）：不影响预览，也不能影响导出
    await act(async () => {
      gates[0].resolve();
      await gates[0].promise;
    });
    await flush();
    expect(document.querySelector(".error-msg")).toBeNull();

    const saveBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "保存图片",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flush();

    expect(outlets.blobs).toHaveLength(1);
    expect(await outlets.blobs[0].text()).toBe("2");
    expect(outlets.downloads).toEqual(["积分榜.png"]);
  });

  it("重绘进行中点击保存：导出上一张成功快照而不是绘制中的新画布", async () => {
    const outlets = stubDownload();
    restorers.push(outlets.restore);
    const first = deferred<void>();
    const second = deferred<void>();
    const canvases: HTMLCanvasElement[] = [];
    const draw = vi.fn((canvas: HTMLCanvasElement) => {
      const index = canvases.length + 1;
      canvases.push(canvas);
      canvas.dataset.draw = String(index);
      return index === 1 ? first.promise : second.promise;
    });

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,1");

    // 开始重绘但尚未完成：新画布已标记为 2，预览仍是 1
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    await flush();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,1");

    const saveBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "保存图片",
    )!;
    await act(async () => {
      saveBtn.click();
    });
    await flush();

    expect(outlets.blobs).toHaveLength(1);
    expect(await outlets.blobs[0].text()).toBe("1");
    expect(outlets.downloads).toEqual(["积分榜.png"]);

    // 之后再完成重绘，预览才切到新快照
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,2");
  });

  it("toDataURL 抛错时显示生成失败且不崩溃，后续重绘成功恢复", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const draw = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    vi.mocked(HTMLCanvasElement.prototype.toDataURL).mockImplementationOnce(() => {
      throw new Error("tainted canvas");
    });
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    const errEl = document.querySelector(".error-msg");
    expect(errEl?.textContent).toBe("生成分享图失败");
    expect(errEl?.getAttribute("role")).toBe("alert");
    expect(document.querySelector("img.share-canvas")).toBeNull();

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    expect(document.querySelector(".error-msg")).toBeNull();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,1");
  });

  it("关闭或卸载时在途绘制失效：完成后不产生错误，重新打开正常绘制", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const draw = vi
      .fn<() => Promise<void> | void>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    expect(draw).toHaveBeenCalledTimes(1);

    // 关窗后在途绘制才完成：不产生错误或残留状态
    mount(<ShareDialog open={false} {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    expect(document.querySelector(".share-dialog")).toBeNull();

    // 重新打开：重新绘制并正常出图
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="1" />);
    expect(draw).toHaveBeenCalledTimes(2);
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,1");

    // 卸载时在途绘制同样失效
    const pending = deferred<void>();
    const draw2 = vi.fn<() => Promise<void> | void>().mockReturnValueOnce(pending.promise);
    mount(<ShareDialog open {...baseProps} draw={draw2} redrawKey="0" />);
    unmountCurrent();
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    await flush();
    expect(document.querySelector(".share-dialog")).toBeNull();
  });

  it("关闭后重新打开且新绘制未完成：不可导出上一轮快照，最新绘制成功后才可保存/转发", async () => {
    const outlets = stubDownload();
    restorers.push(outlets.restore);
    const canShare = vi.fn((_data?: ShareData) => true);
    const share = vi.fn(async (_data: ShareData) => {});
    const originalCanShare = Object.getOwnPropertyDescriptor(navigator, "canShare");
    const originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
    Object.defineProperty(navigator, "canShare", { value: canShare, configurable: true });
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    restorers.push(() => {
      if (originalCanShare) Object.defineProperty(navigator, "canShare", originalCanShare);
      else delete (navigator as { canShare?: unknown }).canShare;
      if (originalShare) Object.defineProperty(navigator, "share", originalShare);
      else delete (navigator as { share?: unknown }).share;
    });

    const first = deferred<void>();
    const second = deferred<void>();
    const canvases: HTMLCanvasElement[] = [];
    const draw = vi.fn((canvas: HTMLCanvasElement) => {
      const index = canvases.length + 1;
      canvases.push(canvas);
      canvas.dataset.draw = String(index);
      return index === 1 ? first.promise : second.promise;
    });

    const saveBtn = () =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent === "转发 / 保存",
      )!;

    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    await flush();
    expect(
      document.querySelector<HTMLImageElement>("img.share-canvas")!.getAttribute("src"),
    ).toBe("data:image/png;base64,1");
    expect(saveBtn()).not.toBeNull();
    expect(canShare).toHaveBeenCalledTimes(1);

    // 关闭后重新打开：新绘制仍未完成，预览为空
    mount(<ShareDialog open={false} {...baseProps} draw={draw} redrawKey="0" />);
    mount(<ShareDialog open {...baseProps} draw={draw} redrawKey="0" />);
    expect(draw).toHaveBeenCalledTimes(2);
    await flush();
    expect(document.querySelector("img.share-canvas")).toBeNull();
    expect(canShare).toHaveBeenCalledTimes(1);

    // 新绘制挂起期间点击保存/转发：快照为空，不得导出上一轮的图
    await act(async () => {
      saveBtn().click();
    });
    await flush();
    expect(share).not.toHaveBeenCalled();
    expect(outlets.blobs).toEqual([]);
    expect(outlets.downloads).toEqual([]);
    expect(canShare).toHaveBeenCalledTimes(1);

    // 新绘制成功后才可保存/转发新快照
    await act(async () => {
      second.resolve();
      await second.promise;
    });
    await flush();
    expect(canShare).toHaveBeenCalledTimes(2);
    await act(async () => {
      saveBtn().click();
    });
    await flush();
    expect(share).toHaveBeenCalledTimes(1);
    const shared = share.mock.calls[0][0] as { files: File[] };
    expect(await shared.files[0].text()).toBe("2");
    expect(outlets.blobs).toEqual([]);
    expect(outlets.downloads).toEqual([]);
  });
});

describe("ShareDialog 迁移统一 Modal 的焦点与关闭语义", () => {
  it("打开后焦点落在面板、标题由 aria-labelledby 关联；Esc 请求关闭，关闭后焦点归还触发按钮", async () => {
    const onClose = vi.fn();
    const opener = document.createElement("button");
    opener.type = "button";
    opener.textContent = "打开分享";
    document.body.appendChild(opener);
    restorers.push(() => opener.remove());
    opener.focus();
    expect(document.activeElement).toBe(opener);

    mount(<ShareDialog open {...baseProps} onClose={onClose} draw={() => {}} />);
    await flush();

    const dialog = document.querySelector<HTMLElement>(".share-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("share-dialog-title");
    expect(document.querySelector("#share-dialog-title")?.textContent).toBe(baseProps.title);
    expect(document.activeElement).toBe(dialog);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 父级关闭后卸载 Modal：焦点回到打开前的按钮
    mount(<ShareDialog open={false} {...baseProps} onClose={onClose} draw={() => {}} />);
    await flush();
    expect(document.querySelector(".share-dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("遮罩 mousedown 主键请求关闭，面板内 mousedown 不关闭；关闭按钮仍关闭", async () => {
    const onClose = vi.fn();
    mount(<ShareDialog open {...baseProps} onClose={onClose} draw={() => {}} />);
    await flush();

    const mask = document.querySelector<HTMLElement>(".share-dialog-mask")!;
    const dialog = document.querySelector<HTMLElement>(".share-dialog")!;
    expect(mask.contains(dialog)).toBe(true);

    // 面板自身与内部元素上的 mousedown 不触发关闭
    act(() => {
      dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      dialog
        .querySelector(".share-dialog-head")!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // 遮罩空白处 mousedown 主键触发关闭（非主键不触发）
    act(() => {
      mask.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      mask.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    const closeBtn = dialog.querySelector<HTMLButtonElement>("button.share-close")!;
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
