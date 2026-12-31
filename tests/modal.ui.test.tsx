// @vitest-environment jsdom
// 统一 Modal 组件：Portal、role/aria、初始焦点、Tab 焦点环、Esc/遮罩请求关闭、
// 背景 inert、滚动锁、嵌套栈、关闭归还焦点、StrictMode 与卸载清理。
// 仓库未装 @testing-library，沿用 tests/assignSheet.ui.test.tsx 的手搓根节点范式。
import { StrictMode, createRef, useState, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Modal, ModalPortal, type ModalDismissReason, type ModalProps } from "../src/components/Modal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let setChildOpenState: ((next: boolean) => void) | null = null;

function mount(node: ReactNode) {
  if (root) act(() => root!.unmount());
  host?.remove();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

function renderNode(node: ReactNode) {
  act(() => root!.render(node));
}

function unmountNode() {
  act(() => root!.render(null));
}

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
  setChildOpenState = null;
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.getElementById("root")?.remove();
  document.body.style.overflow = "";
  document.body.style.paddingRight = "";
  vi.restoreAllMocks();
});

function keydown(
  target: EventTarget,
  key: string,
  opts: { shiftKey?: boolean; repeat?: boolean; keyCode?: number } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: opts.shiftKey ?? false,
    repeat: opts.repeat ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  act(() => {
    target.dispatchEvent(ev);
  });
  return ev;
}

function mouseEvent(target: EventTarget, type: string, button = 0): MouseEvent {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button });
  act(() => {
    target.dispatchEvent(ev);
  });
  return ev;
}

function dialogOf(selector = '[role="dialog"], [role="alertdialog"]'): HTMLElement {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`找不到浮层面板: ${selector}`);
  return el;
}

function createRootHost(): HTMLDivElement {
  const rootEl = document.createElement("div");
  rootEl.id = "root";
  document.body.appendChild(rootEl);
  return rootEl;
}

// 用于滚动条补偿：分别覆盖 window.innerWidth 与 documentElement.clientWidth，返回还原函数。
function withViewportWidths(innerWidth: number, clientWidth: number): () => void {
  const prevWin = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const prevDoc = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: innerWidth });
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: clientWidth });
  return () => {
    if (prevWin) Object.defineProperty(window, "innerWidth", prevWin);
    else delete (window as unknown as { innerWidth?: number }).innerWidth;
    if (prevDoc) Object.defineProperty(document.documentElement, "clientWidth", prevDoc);
    else delete (document.documentElement as unknown as { clientWidth?: number }).clientWidth;
  };
}

// 父层 Modal 内嵌子层 Modal（确认框类场景）：子层在父层挂载后再打开，走同一模态栈。
function NestedModals({
  onParentClose,
  onChildClose,
  parentProps,
  childProps,
}: {
  onParentClose?: (reason: ModalDismissReason) => void;
  onChildClose?: (reason: ModalDismissReason) => void;
  parentProps?: Partial<ModalProps>;
  childProps?: Partial<ModalProps>;
}) {
  const [childOpen, setChildOpen] = useState(false);
  setChildOpenState = setChildOpen;
  return (
    <Modal
      dialogClassName="parent-panel"
      label="父弹层"
      onRequestClose={onParentClose}
      {...parentProps}
    >
      <button id="parent-btn" type="button">
        父按钮
      </button>
      {childOpen && (
        <Modal
          dialogClassName="child-panel"
          label="子弹层"
          onRequestClose={onChildClose}
          {...childProps}
        >
          <button id="child-btn" type="button">
            子按钮
          </button>
        </Modal>
      )}
    </Modal>
  );
}

function setChildOpen(open: boolean) {
  act(() => setChildOpenState!(open));
}

// 打开前聚焦触发按钮，关闭后焦点应回到它；showOpener=false 模拟触发按钮被移除。
function OpenerHost({
  open,
  returnFocus,
  showOpener = true,
}: {
  open: boolean;
  returnFocus?: boolean;
  showOpener?: boolean;
}) {
  return (
    <>
      {showOpener && (
        <button id="opener" type="button">
          打开弹层
        </button>
      )}
      {open && (
        <Modal dialogClassName="return-panel" label="焦点归还" returnFocus={returnFocus}>
          <button type="button" id="inside-btn">
            确定
          </button>
        </Modal>
      )}
    </>
  );
}

// 同一次提交里替换弹层（如事件选择器关闭的同时详情抽屉打开）：A 卸载、B 挂载。
function ReplacementHost({ panel }: { panel: "a" | "b" | null }) {
  return (
    <>
      <button id="replacement-opener" type="button">
        打开弹层
      </button>
      {panel === "a" && (
        <Modal dialogClassName="replacement-panel-a" label="弹层 A">
          <button type="button" id="replacement-a-btn">
            A
          </button>
        </Modal>
      )}
      {panel === "b" && (
        <Modal dialogClassName="replacement-panel-b" label="弹层 B">
          <button type="button" id="replacement-b-btn">
            B
          </button>
        </Modal>
      )}
    </>
  );
}

describe("Modal Portal 与 DOM 结构", () => {
  it("渲染到 document.body 的 [data-whl-modal-layer]，不在挂载宿主内；scopeClassName 落在 portal 容器", () => {
    mount(
      <Modal scopeClassName="sp-page" dialogClassName="dlg-panel" label="排期段详情">
        <p>内容</p>
      </Modal>,
    );
    const layer = document.querySelector<HTMLElement>("[data-whl-modal-layer]")!;
    expect(layer).toBeTruthy();
    expect(layer.parentElement).toBe(document.body);
    expect(layer.classList.contains("sp-page")).toBe(true);
    expect(host!.contains(layer)).toBe(false);
    expect(host!.querySelector('[role="dialog"]')).toBeNull();
    expect(host!.querySelector("[data-whl-modal-layer]")).toBeNull();
    expect(layer.querySelector(".dlg-panel")).toBeTruthy();
  });

  it("layerClassName 定位层包裹独立遮罩与面板：遮罩 aria-hidden 在面板之前，role/aria-* 透传", () => {
    mount(
      <Modal
        scopeClassName="sp-page"
        layerClassName="modal confirm"
        backdropClassName="modal-backdrop"
        dialogClassName="modal-dialog wide"
        role="alertdialog"
        label="确认操作"
        labelledBy="sp-confirm-title"
        describedBy="sp-confirm-desc"
      >
        <h2 id="sp-confirm-title">确认</h2>
      </Modal>,
    );
    const layer = document.querySelector<HTMLElement>("[data-whl-modal-layer]")!;
    const positioner = layer.querySelector<HTMLElement>(".modal.confirm")!;
    expect(positioner).toBeTruthy();
    expect(positioner.parentElement).toBe(layer);
    const backdrop = positioner.querySelector<HTMLElement>(".modal-backdrop")!;
    const dialog = positioner.querySelector<HTMLElement>(".modal-dialog.wide")!;
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    expect(backdrop.nextElementSibling).toBe(dialog);
    expect(dialog.getAttribute("role")).toBe("alertdialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe("确认操作");
    expect(dialog.getAttribute("aria-labelledby")).toBe("sp-confirm-title");
    expect(dialog.getAttribute("aria-describedby")).toBe("sp-confirm-desc");
    expect(dialog.tabIndex).toBe(-1);
  });

  it("不传 layerClassName 时遮罩与面板直接位于 portal 容器内（遮罩在前），默认 role=dialog", () => {
    mount(
      <Modal backdropClassName="injury-overlay" dialogClassName="injury-drawer" label="伤停登记">
        <p>内容</p>
      </Modal>,
    );
    const layer = document.querySelector<HTMLElement>("[data-whl-modal-layer]")!;
    const overlay = layer.querySelector<HTMLElement>(".injury-overlay")!;
    const dialog = layer.querySelector<HTMLElement>(".injury-drawer")!;
    expect(overlay.parentElement).toBe(layer);
    expect(dialog.parentElement).toBe(layer);
    expect(overlay.nextElementSibling).toBe(dialog);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe("伤停登记");
    expect(dialog.hasAttribute("aria-labelledby")).toBe(false);
    expect(dialog.hasAttribute("aria-describedby")).toBe(false);
  });

  it("layerStyle / dialogStyle 透传到定位层与面板", () => {
    mount(
      <Modal
        layerClassName="qualifier-layer"
        dialogClassName="qualifier-dialog"
        label="落位"
        layerStyle={{ zIndex: 200, top: "12px" }}
        dialogStyle={{ maxWidth: "520px", overflowY: "auto" }}
      >
        <p>内容</p>
      </Modal>,
    );
    const positioner = document.querySelector<HTMLElement>(".qualifier-layer")!;
    expect(positioner.style.zIndex).toBe("200");
    expect(positioner.style.top).toBe("12px");
    const dialog = document.querySelector<HTMLElement>(".qualifier-dialog")!;
    expect(dialog.style.maxWidth).toBe("520px");
    expect(dialog.style.overflowY).toBe("auto");
  });
});

describe("初始焦点", () => {
  it("默认落在 panel 本身（tabIndex=-1），即使面板内有可聚焦按钮", () => {
    mount(
      <Modal dialogClassName="focus-panel" label="默认焦点">
        <button type="button">确定</button>
      </Modal>,
    );
    expect(document.activeElement).toBe(dialogOf(".focus-panel"));
  });

  it('initialFocus="first" 聚焦首个可用按钮，跳过 disabled/hidden/aria-hidden/样式隐藏/type=hidden', () => {
    mount(
      <Modal dialogClassName="first-panel" label="首个可用" initialFocus="first">
        <button type="button" disabled>
          禁用
        </button>
        <button type="button" hidden>
          隐藏
        </button>
        <div aria-hidden="true">
          <button type="button">遮蔽</button>
        </div>
        <button type="button" style={{ display: "none" }}>
          样式隐藏
        </button>
        <button type="button" style={{ visibility: "hidden" }}>
          可见性隐藏
        </button>
        <input type="hidden" value="x" readOnly />
        <button type="button" id="first-ok">
          可用
        </button>
      </Modal>,
    );
    expect(document.activeElement).toBe(document.getElementById("first-ok"));
  });

  it("initialFocusRef 优先于 initialFocus=first 与面板", () => {
    const titleRef = createRef<HTMLHeadingElement>();
    mount(
      <Modal
        dialogClassName="ref-panel"
        label="引用焦点"
        initialFocus="first"
        initialFocusRef={titleRef}
      >
        <h2 ref={titleRef} tabIndex={-1}>
          标题
        </h2>
        <button type="button" id="first-button">
          按钮
        </button>
      </Modal>,
    );
    expect(document.activeElement).toBe(titleRef.current);
  });

  it("initialFocusRef 为空时回退到 initialFocus 规则（默认面板）", () => {
    const emptyRef = createRef<HTMLElement>();
    mount(
      <Modal dialogClassName="fallback-panel" label="回退" initialFocusRef={emptyRef}>
        <button type="button">按钮</button>
      </Modal>,
    );
    expect(document.activeElement).toBe(dialogOf(".fallback-panel"));
  });

  it('initialFocusRef 为空且 initialFocus="first" 时回退到首个可用元素', () => {
    const emptyRef = createRef<HTMLElement>();
    mount(
      <Modal
        dialogClassName="fallback-first-panel"
        label="回退首个"
        initialFocus="first"
        initialFocusRef={emptyRef}
      >
        <button type="button" id="fallback-first-button">
          按钮
        </button>
      </Modal>,
    );
    expect(document.activeElement).toBe(document.getElementById("fallback-first-button"));
  });

  it('initialFocusRef 指向 disabled 按钮时回退到 initialFocus="first" 首个可用元素', () => {
    const disabledRef = createRef<HTMLButtonElement>();
    mount(
      <Modal
        dialogClassName="ref-disabled-panel"
        label="引用禁用"
        initialFocus="first"
        initialFocusRef={disabledRef}
      >
        <button type="button" ref={disabledRef} disabled>
          禁用
        </button>
        <button type="button" id="ref-disabled-fallback">
          可用
        </button>
      </Modal>,
    );
    expect(document.activeElement).toBe(document.getElementById("ref-disabled-fallback"));
  });

  it('initialFocusRef 指向已断开连接的元素时回退到 initialFocus="first" 首个可用元素', () => {
    const detached = document.createElement("button");
    detached.textContent = "已卸载";
    const detachedRef = { current: detached } as { current: HTMLElement | null };
    mount(
      <Modal
        dialogClassName="ref-detached-panel"
        label="引用断开"
        initialFocus="first"
        initialFocusRef={detachedRef}
      >
        <button type="button" id="ref-detached-fallback">
          可用
        </button>
      </Modal>,
    );
    expect(document.activeElement).toBe(document.getElementById("ref-detached-fallback"));
  });

  it('initialFocusRef 指向 hidden / display:none / aria-hidden 元素时回退到 initialFocus="first"', () => {
    const variants: Array<{
      name: string;
      render: (ref: { current: HTMLButtonElement | null }) => ReactNode;
    }> = [
      {
        name: "hidden 属性",
        render: (ref) => (
          <button type="button" ref={ref} hidden>
            隐藏
          </button>
        ),
      },
      {
        name: "display:none",
        render: (ref) => (
          <button type="button" ref={ref} style={{ display: "none" }}>
            样式隐藏
          </button>
        ),
      },
      {
        name: "aria-hidden",
        render: (ref) => (
          <div aria-hidden="true">
            <button type="button" ref={ref}>
              遮蔽
            </button>
          </div>
        ),
      },
    ];
    for (const variant of variants) {
      const ref = createRef<HTMLButtonElement>();
      mount(
        <Modal
          dialogClassName="ref-hidden-panel"
          label="引用隐藏"
          initialFocus="first"
          initialFocusRef={ref}
        >
          {variant.render(ref as { current: HTMLButtonElement | null })}
          <button type="button" id="ref-hidden-fallback">
            可用
          </button>
        </Modal>,
      );
      expect(document.activeElement, variant.name).toBe(document.getElementById("ref-hidden-fallback"));
    }
  });
});

function RingModal() {
  return (
    <Modal dialogClassName="ring-panel" label="焦点环">
      <button type="button" id="ring-a">
        A
      </button>
      <button type="button" disabled>
        禁用
      </button>
      <button type="button" hidden id="ring-hidden">
        隐藏
      </button>
      <div aria-hidden="true">
        <button type="button" id="ring-aria">
          遮蔽
        </button>
      </div>
      <button type="button" id="ring-display-none" style={{ display: "none" }}>
        display
      </button>
      <button type="button" id="ring-vis-hidden" style={{ visibility: "hidden" }}>
        visibility
      </button>
      <input type="hidden" value="x" readOnly />
      <button type="button" id="ring-b">
        B
      </button>
      <button type="button" id="ring-c">
        C
      </button>
      <a id="ring-link" href="#ring">
        链接
      </a>
    </Modal>
  );
}

describe("Tab 焦点环", () => {
  it("首尾循环、中间不拦截；跳过禁用/隐藏/aria-hidden/样式隐藏/type=hidden 元素", () => {
    mount(<RingModal />);
    const dialog = dialogOf(".ring-panel");
    const a = document.getElementById("ring-a")!;
    const b = document.getElementById("ring-b")!;
    const link = document.getElementById("ring-link")!;

    // 面板自身按 Tab → 首个可聚焦
    const fromPanel = keydown(dialog, "Tab");
    expect(fromPanel.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(a);

    // 中间元素 Tab / Shift+Tab 不拦截（交给浏览器原生移动）
    b.focus();
    const middle = keydown(b, "Tab");
    expect(middle.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(b);
    const middleBack = keydown(b, "Tab", { shiftKey: true });
    expect(middleBack.defaultPrevented).toBe(false);

    // 末元素 Tab → 首元素
    link.focus();
    const wrap = keydown(link, "Tab");
    expect(wrap.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(a);

    // 首元素 Shift+Tab → 末元素
    a.focus();
    const wrapBack = keydown(a, "Tab", { shiftKey: true });
    expect(wrapBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(link);

    // 被排除的元素即便被程序聚焦，也不在环内：Tab 回落首元素
    for (const id of ["ring-hidden", "ring-display-none", "ring-vis-hidden"]) {
      const el = document.getElementById(id)!;
      el.focus();
      const ev = keydown(el, "Tab");
      expect(ev.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(a);
    }
  });

  it("焦点在面板自身或 aria-hidden 区域时：Shift+Tab→末元素，Tab→首元素", () => {
    mount(<RingModal />);
    const dialog = dialogOf(".ring-panel");
    const a = document.getElementById("ring-a")!;
    const link = document.getElementById("ring-link")!;
    const ariaBtn = document.getElementById("ring-aria")!;

    const fromPanelBack = keydown(dialog, "Tab", { shiftKey: true });
    expect(fromPanelBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(link);

    ariaBtn.focus();
    const fromHidden = keydown(ariaBtn, "Tab");
    expect(fromHidden.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(a);

    ariaBtn.focus();
    const fromHiddenBack = keydown(ariaBtn, "Tab", { shiftKey: true });
    expect(fromHiddenBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(link);
  });

  it("没有任何可用可聚焦元素时 Tab 被拦截并停在面板，不抛错", () => {
    mount(
      <Modal dialogClassName="empty-ring-panel" label="空环">
        <p>纯文本</p>
        <button type="button" disabled>
          禁用
        </button>
      </Modal>,
    );
    const dialog = dialogOf(".empty-ring-panel");
    expect(document.activeElement).toBe(dialog);
    const ev = keydown(dialog, "Tab");
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog);
    const back = keydown(dialog, "Tab", { shiftKey: true });
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog);
  });

  it("summary 可聚焦：initialFocus=first 首选 summary，Tab 环首尾包含；显式 tabIndex=-1 仍被排除", () => {
    mount(
      <Modal dialogClassName="summary-ring-panel" label="概要焦点" initialFocus="first">
        <details>
          <summary id="summary-first">概要</summary>
          <p>详情</p>
        </details>
        <button type="button" id="summary-last">
          末按钮
        </button>
      </Modal>,
    );
    const summary = document.getElementById("summary-first")!;
    const last = document.getElementById("summary-last")!;
    expect(document.activeElement).toBe(summary);

    last.focus();
    const wrap = keydown(last, "Tab");
    expect(wrap.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(summary);

    const back = keydown(summary, "Tab", { shiftKey: true });
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    unmountNode();
    mount(
      <Modal dialogClassName="summary-neg-panel" label="概要排除" initialFocus="first">
        <details>
          <summary id="summary-negative" tabIndex={-1}>
            概要
          </summary>
        </details>
        <button type="button" id="summary-fallback">
          按钮
        </button>
      </Modal>,
    );
    expect(document.activeElement).toBe(document.getElementById("summary-fallback"));
  });

  it("带 controls 的 audio/video 可聚焦（jsdom 下 tabIndex=-1 也纳入焦点环）；无 controls 的不纳入", () => {
    for (const kind of ["audio", "video"] as const) {
      mount(
        <Modal dialogClassName={`media-${kind}-panel`} label="媒体焦点" initialFocus="first">
          {kind === "audio" ? (
            <audio id="media-control" controls />
          ) : (
            <video id="media-control" controls />
          )}
          <button type="button" id="media-fallback">
            按钮
          </button>
        </Modal>,
      );
      const media = document.getElementById("media-control") as HTMLMediaElement;
      // jsdom 对带 controls 的媒体元素未实现默认可聚焦，tabIndex 报 -1；真实浏览器可 Tab。
      expect(media.tabIndex).toBe(-1);
      const focusSpy = vi.spyOn(media, "focus");
      const dialog = dialogOf(`.media-${kind}-panel`);
      const ev = keydown(dialog, "Tab");
      expect(ev.defaultPrevented).toBe(true);
      expect(focusSpy).toHaveBeenCalled();
      focusSpy.mockRestore();
    }

    mount(
      <Modal dialogClassName="media-no-controls-panel" label="无控件媒体" initialFocus="first">
        <audio id="media-no-controls" />
        <video id="media-no-controls-video" />
        <button type="button" id="media-only-button">
          唯一按钮
        </button>
      </Modal>,
    );
    const plainAudio = document.getElementById("media-no-controls") as HTMLMediaElement;
    const plainVideo = document.getElementById("media-no-controls-video") as HTMLMediaElement;
    expect(document.activeElement).toBe(document.getElementById("media-only-button"));
    const audioSpy = vi.spyOn(plainAudio, "focus");
    const videoSpy = vi.spyOn(plainVideo, "focus");
    const noControlsDialog = dialogOf(".media-no-controls-panel");
    const noControlsTab = keydown(noControlsDialog, "Tab");
    expect(noControlsTab.defaultPrevented).toBe(true);
    expect(audioSpy).not.toHaveBeenCalled();
    expect(videoSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.getElementById("media-only-button"));
    audioSpy.mockRestore();
    videoSpy.mockRestore();
  });
});

describe("Esc 关闭", () => {
  it('Escape 回调 onRequestClose("escape") 并 preventDefault/stopPropagation；非 Escape 不处理', () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal dialogClassName="esc-panel" label="Esc" onRequestClose={onRequestClose}>
        <button type="button" id="esc-inner">
          内容
        </button>
      </Modal>,
    );
    const inner = document.getElementById("esc-inner")!;
    inner.focus();

    const enter = keydown(inner, "Enter");
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);

    const ev = keydown(inner, "Escape");
    expect(ev.defaultPrevented).toBe(true);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith("escape");

    // 捕获阶段 stopPropagation：面板内部元素收不到这次 Escape
    let reachedInner = false;
    inner.addEventListener("keydown", () => {
      reachedInner = true;
    });
    keydown(inner, "Escape");
    expect(reachedInner).toBe(false);
  });

  it("输入法组合中的 Escape（isComposing）被忽略不关闭；普通 Escape 仍关闭", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal dialogClassName="ime-esc-panel" label="输入法" onRequestClose={onRequestClose}>
        <input id="ime-input" />
      </Modal>,
    );
    const input = document.getElementById("ime-input")!;
    input.focus();

    const composing = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    expect(composing.isComposing).toBe(true);
    act(() => {
      input.dispatchEvent(composing);
    });
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(composing.defaultPrevented).toBe(false);

    const normal = keydown(input, "Escape");
    expect(normal.defaultPrevented).toBe(true);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith("escape");
  });

  it("Safari 输入法 Esc（isComposing=false 但 keyCode=229）被忽略；普通 Escape 仍关闭", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal dialogClassName="ime-keycode-panel" label="Safari 输入法" onRequestClose={onRequestClose}>
        <input id="ime-keycode-input" />
      </Modal>,
    );
    const input = document.getElementById("ime-keycode-input")!;
    input.focus();

    const ime = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      isComposing: false,
    });
    Object.defineProperty(ime, "keyCode", { value: 229 });
    expect(ime.keyCode).toBe(229);
    act(() => {
      input.dispatchEvent(ime);
    });
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(ime.defaultPrevented).toBe(false);

    const normal = keydown(input, "Escape");
    expect(normal.defaultPrevented).toBe(true);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith("escape");
  });

  it("长按 Escape（repeat=true）被吞掉但不重复关闭；不误关父层、不泄漏给页面处理器", () => {
    const onParentClose = vi.fn();
    const onChildClose = vi.fn();
    mount(
      <NestedModals
        onParentClose={onParentClose}
        onChildClose={onChildClose}
        parentProps={{ layerClassName: "parent-layer" }}
        childProps={{ layerClassName: "child-layer" }}
      />,
    );
    setChildOpen(true);
    const pageKeydown = vi.fn();
    document.addEventListener("keydown", pageKeydown);
    try {
      const childBtn = document.getElementById("child-btn")!;
      childBtn.focus();

      const repeatedOnChild = keydown(childBtn, "Escape", { repeat: true });
      expect(repeatedOnChild.defaultPrevented).toBe(true);
      expect(pageKeydown).not.toHaveBeenCalled();
      expect(onChildClose).not.toHaveBeenCalled();
      expect(onParentClose).not.toHaveBeenCalled();

      // 连续重复事件仍不关闭任何一层
      const repeatedAgain = keydown(childBtn, "Escape", { repeat: true });
      expect(repeatedAgain.defaultPrevented).toBe(true);
      expect(pageKeydown).not.toHaveBeenCalled();
      expect(onChildClose).not.toHaveBeenCalled();

      const first = keydown(childBtn, "Escape");
      expect(first.defaultPrevented).toBe(true);
      expect(pageKeydown).not.toHaveBeenCalled();
      expect(onChildClose).toHaveBeenCalledTimes(1);
      expect(onChildClose).toHaveBeenCalledWith("escape");
      expect(onParentClose).not.toHaveBeenCalled();

      setChildOpen(false);
      const parentBtn = document.getElementById("parent-btn")!;
      parentBtn.focus();
      const repeatedOnParent = keydown(parentBtn, "Escape", { repeat: true });
      expect(repeatedOnParent.defaultPrevented).toBe(true);
      expect(pageKeydown).not.toHaveBeenCalled();
      expect(onParentClose).not.toHaveBeenCalled();

      const parentEsc = keydown(parentBtn, "Escape");
      expect(parentEsc.defaultPrevented).toBe(true);
      expect(pageKeydown).not.toHaveBeenCalled();
      expect(onParentClose).toHaveBeenCalledTimes(1);
      expect(onParentClose).toHaveBeenCalledWith("escape");
    } finally {
      document.removeEventListener("keydown", pageKeydown);
    }
  });

  it("Escape 事件已 defaultPrevented 时忽略（不回调）", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal dialogClassName="esc-prevented-panel" label="已阻止" onRequestClose={onRequestClose}>
        <p>内容</p>
      </Modal>,
    );
    const pre = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    pre.preventDefault();
    act(() => {
      document.dispatchEvent(pre);
    });
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it("closeOnEsc=false 时 Escape 仍被拦截但回调不触发；未传 onRequestClose 不抛错", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal
        dialogClassName="esc-off-panel"
        label="禁 Esc"
        closeOnEsc={false}
        onRequestClose={onRequestClose}
      >
        <p>内容</p>
      </Modal>,
    );
    const ev = keydown(document, "Escape");
    expect(ev.defaultPrevented).toBe(true);
    expect(onRequestClose).not.toHaveBeenCalled();

    unmountNode();
    mount(
      <Modal dialogClassName="esc-no-cb" label="无回调">
        <p>内容</p>
      </Modal>,
    );
    const ev2 = keydown(document, "Escape");
    expect(ev2.defaultPrevented).toBe(true);
  });

  it("propsRef 读取最新 props：挂载后 closeOnEsc 改 false，Escape 立即不回调", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal dialogClassName="live-esc-panel" label="实时" onRequestClose={onRequestClose}>
        <p>内容</p>
      </Modal>,
    );
    renderNode(
      <Modal
        dialogClassName="live-esc-panel"
        label="实时"
        closeOnEsc={false}
        onRequestClose={onRequestClose}
      >
        <p>内容</p>
      </Modal>,
    );
    keydown(document, "Escape");
    expect(onRequestClose).not.toHaveBeenCalled();
  });

  it("嵌套栈：Esc 与遮罩只回调顶层；子层关闭后父层恢复响应", () => {
    const onParentClose = vi.fn();
    const onChildClose = vi.fn();
    mount(
      <NestedModals
        onParentClose={onParentClose}
        onChildClose={onChildClose}
        parentProps={{
          layerClassName: "parent-layer",
          layerIsBackdrop: true,
          closeOnBackdrop: true,
        }}
        childProps={{
          layerClassName: "child-layer",
          layerIsBackdrop: true,
          closeOnBackdrop: true,
        }}
      />,
    );
    setChildOpen(true);

    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(esc);
    });
    expect(onChildClose).toHaveBeenCalledTimes(1);
    expect(onChildClose).toHaveBeenCalledWith("escape");
    expect(onParentClose).not.toHaveBeenCalled();

    // 父层遮罩 mousedown 不触发（父层不在栈顶）
    const parentLayer = document.querySelector<HTMLElement>(".parent-layer")!;
    mouseEvent(parentLayer, "mousedown");
    expect(onParentClose).not.toHaveBeenCalled();

    // 子层遮罩 mousedown 触发子层
    const childLayer = document.querySelector<HTMLElement>(".child-layer")!;
    mouseEvent(childLayer, "mousedown");
    expect(onChildClose).toHaveBeenCalledTimes(2);
    expect(onChildClose).toHaveBeenLastCalledWith("backdrop");

    // 子层关闭后父层回到栈顶
    setChildOpen(false);
    expect(document.querySelector(".child-layer")).toBeNull();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onParentClose).toHaveBeenCalledTimes(1);
    expect(onParentClose).toHaveBeenCalledWith("escape");
  });
});

describe("遮罩请求关闭", () => {
  it("layerIsBackdrop：主键 mousedown 命中遮罩空白才触发；面板内子元素/右键/click 不触发", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal
        layerClassName="share-dialog-mask"
        layerIsBackdrop
        closeOnBackdrop
        dialogClassName="share-dialog"
        label="分享"
        onRequestClose={onRequestClose}
      >
        <button type="button" id="share-inner">
          内层
        </button>
      </Modal>,
    );
    const mask = document.querySelector<HTMLElement>(".share-dialog-mask")!;
    const inner = document.getElementById("share-inner")!;
    const dialog = document.querySelector<HTMLElement>(".share-dialog")!;

    mouseEvent(inner, "mousedown");
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(dialog, "mousedown");
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(mask, "mousedown", 2);
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(mask, "click");
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(mask, "mousedown", 0);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith("backdrop");
  });

  it("closeOnBackdrop 默认 false：遮罩 mousedown 不回调；独立 backdropClassName 元素同样主键 mousedown 判定", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal
        layerClassName="no-close-mask"
        layerIsBackdrop
        dialogClassName="no-close-dialog"
        label="不关"
        onRequestClose={onRequestClose}
      >
        <button type="button">内容</button>
      </Modal>,
    );
    const mask = document.querySelector<HTMLElement>(".no-close-mask")!;
    mouseEvent(mask, "mousedown", 0);
    expect(onRequestClose).not.toHaveBeenCalled();

    unmountNode();
    mount(
      <Modal
        backdropClassName="injury-overlay"
        closeOnBackdrop
        dialogClassName="injury-drawer"
        label="抽屉"
        onRequestClose={onRequestClose}
      >
        <p>内容</p>
      </Modal>,
    );
    const overlay = document.querySelector<HTMLElement>(".injury-overlay")!;
    const drawer = document.querySelector<HTMLElement>(".injury-drawer")!;

    mouseEvent(drawer, "mousedown", 0);
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(overlay, "click");
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(overlay, "mousedown", 2);
    expect(onRequestClose).not.toHaveBeenCalled();

    mouseEvent(overlay, "mousedown", 0);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith("backdrop");
  });

  it("layerClassName 未标 layerIsBackdrop 时，点击定位层本身不触发遮罩关闭", () => {
    const onRequestClose = vi.fn();
    mount(
      <Modal
        layerClassName="plain-layer"
        closeOnBackdrop
        dialogClassName="plain-dialog"
        label="定位层"
        onRequestClose={onRequestClose}
      >
        <p>内容</p>
      </Modal>,
    );
    const layerEl = document.querySelector<HTMLElement>(".plain-layer")!;
    mouseEvent(layerEl, "mousedown", 0);
    expect(onRequestClose).not.toHaveBeenCalled();
  });
});

describe("ModalPortal 通用 Portal 容器", () => {
  it("渲染到 body 的 [data-whl-portal]：不在挂载宿主内、不参与模态栈/背景 inert，scopeClassName 落在容器", () => {
    const rootEl = createRootHost();
    mount(
      <>
        <ModalPortal scopeClassName="sp-page">
          <div id="portal-child" role="status" aria-live="polite">
            提示
          </div>
        </ModalPortal>
        <Modal dialogClassName="portal-modal-panel" label="弹层">
          <p>内容</p>
        </Modal>
      </>,
    );
    const portal = document.querySelector<HTMLElement>("[data-whl-portal]")!;
    expect(portal).toBeTruthy();
    expect(portal.parentElement).toBe(document.body);
    expect(portal.classList.contains("sp-page")).toBe(true);
    expect(host!.contains(portal)).toBe(false);
    expect(host!.querySelector("#portal-child")).toBeNull();
    expect(portal.querySelector("#portal-child")?.textContent).toBe("提示");
    // 不参与模态栈：不标 modal layer，也不被背景 inert 波及
    expect(portal.hasAttribute("data-whl-modal-layer")).toBe(false);
    expect(rootEl.hasAttribute("inert")).toBe(true);
    expect(portal.hasAttribute("inert")).toBe(false);
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(1);
  });
});

describe("背景 inert", () => {
  it("#root 与下层 portal 层设 inert，栈顶层不设；卸载后还原并保留原有 inert", () => {
    const rootEl = createRootHost();
    mount(<NestedModals parentProps={{ layerClassName: "parent-layer" }} childProps={{ layerClassName: "child-layer" }} />);
    expect(rootEl.hasAttribute("inert")).toBe(true);
    const parentLayer = document.querySelector<HTMLElement>(".parent-layer")!;
    const parentPortal = parentLayer.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(parentPortal.hasAttribute("inert")).toBe(false);

    setChildOpen(true);
    const childLayer = document.querySelector<HTMLElement>(".child-layer")!;
    const childPortal = childLayer.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(childPortal.hasAttribute("inert")).toBe(false);
    expect(parentPortal.hasAttribute("inert")).toBe(true);
    expect(rootEl.hasAttribute("inert")).toBe(true);

    setChildOpen(false);
    expect(document.querySelector(".child-layer")).toBeNull();
    expect(parentPortal.hasAttribute("inert")).toBe(false);
    expect(rootEl.hasAttribute("inert")).toBe(true);

    unmountNode();
    expect(rootEl.hasAttribute("inert")).toBe(false);
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);

    // 预先手动设置过 inert 的 #root 在卸载后保持 inert
    rootEl.setAttribute("inert", "");
    renderNode(
      <Modal dialogClassName="keep-inert-panel" label="保留">
        <button type="button">确定</button>
      </Modal>,
    );
    expect(rootEl.hasAttribute("inert")).toBe(true);
    unmountNode();
    expect(rootEl.hasAttribute("inert")).toBe(true);
  });
});

describe("滚动锁", () => {
  it("打开时 body overflow=hidden；嵌套计数正确；全部关闭后恢复原内联值", () => {
    document.body.style.overflow = "auto";
    mount(<NestedModals />);
    expect(document.body.style.overflow).toBe("hidden");
    setChildOpen(true);
    expect(document.body.style.overflow).toBe("hidden");
    setChildOpen(false);
    expect(document.body.style.overflow).toBe("hidden");
    unmountNode();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("lockScroll=false 不影响 body overflow", () => {
    document.body.style.overflow = "scroll";
    mount(
      <Modal dialogClassName="no-lock-panel" label="不锁滚" lockScroll={false}>
        <button type="button">确定</button>
      </Modal>,
    );
    expect(document.body.style.overflow).toBe("scroll");
    unmountNode();
    expect(document.body.style.overflow).toBe("scroll");
  });

  it("首次锁滚动按滚动条宽度补偿 body paddingRight（保留已有 padding）；嵌套不叠加；最后解锁精确恢复", () => {
    const restoreWidths = withViewportWidths(1017, 1000); // gap = 17
    try {
      document.body.style.paddingRight = "12px";
      mount(<NestedModals />);
      expect(document.body.style.paddingRight).toBe("29px");
      setChildOpen(true);
      expect(document.body.style.paddingRight).toBe("29px");
      setChildOpen(false);
      expect(document.body.style.paddingRight).toBe("29px");
      unmountNode();
      expect(document.body.style.paddingRight).toBe("12px");
    } finally {
      restoreWidths();
    }
  });

  it("无已有 padding 时从 0 叠加滚动条宽度并在解锁后恢复空值", () => {
    const restoreWidths = withViewportWidths(1024, 1009); // gap = 15
    try {
      document.body.style.paddingRight = "";
      mount(
        <Modal dialogClassName="padding-panel" label="滚动条补偿">
          <button type="button">确定</button>
        </Modal>,
      );
      expect(document.body.style.paddingRight).toBe("15px");
      unmountNode();
      expect(document.body.style.paddingRight).toBe("");
    } finally {
      restoreWidths();
    }
  });

  it("滚动条宽度在设置 overflow=hidden 前读取（顺序敏感）：隐藏后才铺满的 clientWidth 仍能算出 gap", () => {
    const prevWin = Object.getOwnPropertyDescriptor(window, "innerWidth");
    const prevDoc = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      get: () => (document.body.style.overflow === "hidden" ? 1000 : 983),
    });
    try {
      document.body.style.paddingRight = "";
      mount(
        <Modal dialogClassName="order-sensitive-panel" label="顺序敏感">
          <button type="button">确定</button>
        </Modal>,
      );
      expect(document.body.style.overflow).toBe("hidden");
      expect(document.body.style.paddingRight).toBe("17px");
      unmountNode();
      expect(document.body.style.paddingRight).toBe("");
    } finally {
      if (prevWin) Object.defineProperty(window, "innerWidth", prevWin);
      else delete (window as unknown as { innerWidth?: number }).innerWidth;
      if (prevDoc) Object.defineProperty(document.documentElement, "clientWidth", prevDoc);
      else delete (document.documentElement as unknown as { clientWidth?: number }).clientWidth;
    }
  });

  it("clientWidth<=0、innerWidth<=0 或 gap<=0 时不修改 paddingRight（兼容 jsdom 默认布局）", () => {
    const restoreWidths = withViewportWidths(1024, 0);
    try {
      document.body.style.paddingRight = "8px";
      mount(
        <Modal dialogClassName="no-compensate-panel" label="不补偿">
          <button type="button">确定</button>
        </Modal>,
      );
      expect(document.body.style.paddingRight).toBe("8px");
      unmountNode();
      expect(document.body.style.paddingRight).toBe("8px");
    } finally {
      restoreWidths();
    }
    const restoreGapZero = withViewportWidths(1000, 1000);
    try {
      document.body.style.paddingRight = "8px";
      mount(
        <Modal dialogClassName="gap-zero-panel" label="零间距">
          <button type="button">确定</button>
        </Modal>,
      );
      expect(document.body.style.paddingRight).toBe("8px");
      unmountNode();
      expect(document.body.style.paddingRight).toBe("8px");
    } finally {
      restoreGapZero();
    }
    const restoreInnerZero = withViewportWidths(0, 0);
    try {
      document.body.style.paddingRight = "6px";
      mount(
        <Modal dialogClassName="inner-zero-panel" label="零视口">
          <button type="button">确定</button>
        </Modal>,
      );
      expect(document.body.style.paddingRight).toBe("6px");
      unmountNode();
      expect(document.body.style.paddingRight).toBe("6px");
    } finally {
      restoreInnerZero();
    }
  });
});

describe("关闭后焦点归还", () => {
  it("关闭后焦点回到打开前的 activeElement（opener）", () => {
    mount(<OpenerHost open={false} />);
    const opener = document.getElementById("opener")!;
    opener.focus();
    expect(document.activeElement).toBe(opener);

    renderNode(<OpenerHost open />);
    expect(document.activeElement).toBe(dialogOf(".return-panel"));

    renderNode(<OpenerHost open={false} />);
    expect(document.activeElement).toBe(opener);
  });

  it("opener 被 disabled 或 remove() 时关闭不抛错、不聚焦它", () => {
    mount(<OpenerHost open={false} />);
    const opener = document.getElementById("opener")!;
    opener.focus();
    renderNode(<OpenerHost open />);
    opener.disabled = true;
    expect(() => renderNode(<OpenerHost open={false} />)).not.toThrow();
    expect(document.activeElement).not.toBe(opener);

    // 触发按钮被移除（如父级重渲染后消失）：modal 打开时 opener 断开连接
    unmountNode();
    mount(<OpenerHost open={false} />);
    const opener2 = document.getElementById("opener")!;
    opener2.focus();
    renderNode(<OpenerHost open showOpener={false} />);
    expect(opener2.isConnected).toBe(false);
    expect(() => renderNode(<OpenerHost open={false} showOpener={false} />)).not.toThrow();
    expect(document.activeElement).not.toBe(opener2);
  });

  it("returnFocus=false 不归还焦点", () => {
    mount(<OpenerHost open={false} />);
    const opener = document.getElementById("opener")!;
    opener.focus();
    renderNode(<OpenerHost open returnFocus={false} />);
    renderNode(<OpenerHost open={false} returnFocus={false} />);
    expect(document.activeElement).not.toBe(opener);
  });

  it("同一次提交里 Modal A 被 Modal B 替换：B 关闭后焦点回到打开 A 之前的触发按钮", () => {
    mount(<ReplacementHost panel={null} />);
    const opener = document.getElementById("replacement-opener")!;
    opener.focus();
    expect(document.activeElement).toBe(opener);

    renderNode(<ReplacementHost panel="a" />);
    expect(document.activeElement).toBe(dialogOf(".replacement-panel-a"));

    // A 卸载（清归还焦点到 opener）与 B 挂载（捕获 opener）发生在同一次提交
    renderNode(<ReplacementHost panel="b" />);
    expect(document.querySelector(".replacement-panel-a")).toBeNull();
    expect(document.activeElement).toBe(dialogOf(".replacement-panel-b"));

    renderNode(<ReplacementHost panel={null} />);
    expect(document.querySelector(".replacement-panel-b")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("嵌套子层关闭后焦点回到下层面板内的 opener，父层焦点环仍有效", () => {
    mount(<NestedModals />);
    const parentBtn = document.getElementById("parent-btn")!;
    parentBtn.focus();
    expect(document.activeElement).toBe(parentBtn);

    setChildOpen(true);
    expect(document.activeElement).toBe(dialogOf(".child-panel"));

    setChildOpen(false);
    expect(document.activeElement).toBe(parentBtn);
    // 父层焦点环仍工作：唯一可聚焦元素上 Tab 被拦截并停回自己
    const tab = keydown(parentBtn, "Tab");
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(parentBtn);
  });
});

describe("卸载清理与 StrictMode", () => {
  it("卸载后无 portal 残留、body overflow 复原、Esc 监听移除（再按不抛错不拦截）", () => {
    const onRequestClose = vi.fn();
    document.body.style.overflow = "clip";
    mount(
      <Modal dialogClassName="cleanup-panel" label="清理" onRequestClose={onRequestClose}>
        <button type="button">确定</button>
      </Modal>,
    );
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(1);
    unmountNode();
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);
    expect(document.body.style.overflow).toBe("clip");

    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(ev);
    });
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false);
  });

  it("父子嵌套 Modal 同一提交双卸载：portal/层/inert/滚动锁/Esc 监听全部清干净，后续可正常复用", () => {
    const rootEl = createRootHost();
    document.body.style.overflow = "auto";
    const onParentClose = vi.fn();
    const onChildClose = vi.fn();
    mount(
      <NestedModals
        onParentClose={onParentClose}
        onChildClose={onChildClose}
        parentProps={{ layerClassName: "parent-layer" }}
        childProps={{ layerClassName: "child-layer" }}
      />,
    );
    setChildOpen(true);
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(2);
    expect(document.body.style.overflow).toBe("hidden");
    expect(rootEl.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(dialogOf(".child-panel"));

    unmountNode(); // 父子在同一次渲染卸载
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);
    expect(document.querySelector(".parent-panel")).toBeNull();
    expect(document.querySelector(".child-panel")).toBeNull();
    expect(rootEl.hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("auto");

    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(false);
    expect(onParentClose).not.toHaveBeenCalled();
    expect(onChildClose).not.toHaveBeenCalled();

    // 复位后重新打开最外层：栈/滚动锁计数未被污染
    renderNode(
      <Modal dialogClassName="after-dual-panel" label="复用">
        <button type="button" id="after-dual-btn">
          确定
        </button>
      </Modal>,
    );
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(1);
    expect(document.body.style.overflow).toBe("hidden");
    expect(rootEl.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(dialogOf(".after-dual-panel"));
    unmountNode();
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);
    expect(document.body.style.overflow).toBe("auto");
    expect(rootEl.hasAttribute("inert")).toBe(false);
  });

  it("StrictMode 双挂载：只保留一个 portal 层，无重复栈/inert/滚动锁残留，焦点在面板", () => {
    const rootEl = createRootHost();
    const onRequestClose = vi.fn();
    mount(
      <StrictMode>
        <Modal dialogClassName="strict-panel" label="严格模式" onRequestClose={onRequestClose}>
          <button type="button" id="strict-inner">
            确定
          </button>
        </Modal>
      </StrictMode>,
    );
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(1);
    expect(rootEl.hasAttribute("inert")).toBe(true);
    expect(document.body.style.overflow).toBe("hidden");
    expect(document.activeElement).toBe(dialogOf(".strict-panel"));

    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    unmountNode();
    expect(document.querySelectorAll("[data-whl-modal-layer]")).toHaveLength(0);
    expect(rootEl.hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("");
  });
});
