// @vitest-environment jsdom
// 全局反馈底座（M5）：Toast live region / 计时 / 暂停与关闭、Confirm 弹层 / 焦点 / 队列 / 卸载。
// 仓库未装 @testing-library，沿用 tests/modal.ui.test.tsx 的手搓根节点范式。
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import { Modal } from "../src/components/Modal";
import { confirmAction, toast } from "../src/lib/feedback";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let rootEl: HTMLDivElement | null = null;

function cleanupRoot() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  rootEl?.remove();
  rootEl = null;
}

function mount(node: ReactNode) {
  cleanupRoot();
  rootEl = document.createElement("div");
  rootEl.id = "root";
  document.body.appendChild(rootEl);
  root = createRoot(rootEl);
  act(() => root!.render(node));
}

afterEach(() => {
  cleanupRoot();
  vi.useRealTimers();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
});

interface Tracked {
  settled: boolean;
  value?: boolean;
}

function track(promise: Promise<boolean>): Tracked {
  const entry: Tracked = { settled: false };
  void promise.then((value) => {
    entry.settled = true;
    entry.value = value;
  });
  return entry;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mountWithOpener(request: () => Promise<boolean>) {
  let entry: Tracked | null = null;
  function Host() {
    return (
      <FeedbackProvider>
        <button
          id="opener"
          type="button"
          onClick={() => {
            entry = track(request());
          }}
        >
          打开确认
        </button>
      </FeedbackProvider>
    );
  }
  mount(<Host />);
  const opener = document.getElementById("opener") as HTMLButtonElement;
  opener.focus();
  act(() => {
    opener.click();
  });
  return {
    opener,
    pending: () => {
      if (!entry) throw new Error("confirmAction 尚未触发");
      return entry;
    },
  };
}

function confirmButtons(): [HTMLButtonElement, HTMLButtonElement] {
  const list = [...document.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button")];
  expect(list).toHaveLength(2);
  return [list[0], list[1]];
}

describe("Toast 全局提示", () => {
  it("info 进入 role=status，error 进入 role=alert；位于 #root 外且 #root inert 时仍可感知", () => {
    mount(
      <FeedbackProvider>
        <Modal dialogClassName="parent-modal" label="已打开的弹层">
          <p>弹层内容</p>
        </Modal>
      </FeedbackProvider>,
    );
    expect(rootEl!.hasAttribute("inert")).toBe(true);

    // 两个 live region 常驻，无内容时也在 DOM 中
    const status = document.querySelector<HTMLElement>('[role="status"][aria-live="polite"]')!;
    const alert = document.querySelector<HTMLElement>('[role="alert"][aria-live="assertive"]')!;
    expect(status).toBeTruthy();
    expect(alert).toBeTruthy();
    expect(status.classList.contains("toast-region")).toBe(true);
    expect(alert.classList.contains("toast-region")).toBe(true);
    expect(status.textContent).toBe("");
    expect(alert.textContent).toBe("");

    act(() => toast("已保存"));
    act(() => toast("保存失败", { tone: "error" }));

    const infoItem = status.querySelector<HTMLElement>(".toast-item.toast-item--info")!;
    const errorItem = alert.querySelector<HTMLElement>(".toast-item.toast-item--error")!;
    expect(infoItem).toBeTruthy();
    expect(errorItem).toBeTruthy();
    expect(infoItem.textContent).toContain("已保存");
    expect(errorItem.textContent).toContain("保存失败");
    expect(infoItem.querySelector(".toast-close")?.getAttribute("aria-label")).toBe("关闭提示");
    expect(errorItem.querySelector(".toast-close")?.getAttribute("aria-label")).toBe("关闭提示");

    const viewport = document.querySelector<HTMLElement>(".toast-viewport")!;
    const portal = viewport.closest<HTMLElement>("[data-whl-portal]")!;
    expect(portal).toBeTruthy();
    expect(portal.parentElement).toBe(document.body);
    expect(rootEl!.contains(viewport)).toBe(false);
    expect(portal.hasAttribute("inert")).toBe(false);
    expect(portal.hasAttribute("data-whl-modal-layer")).toBe(false);
  });

  it("点击 .toast-close 移除对应条目；最多显示 3 条，超出丢弃最旧", () => {
    mount(<FeedbackProvider />);

    act(() => {
      toast("第一条");
      toast("第二条");
      toast("第三条");
      toast("第四条");
    });

    const items = [...document.querySelectorAll<HTMLElement>(".toast-item")];
    expect(items).toHaveLength(3);
    const texts = items.map((el) => el.textContent ?? "");
    expect(texts.some((t) => t.includes("第一条"))).toBe(false);
    expect(texts.some((t) => t.includes("第二条"))).toBe(true);
    expect(texts.some((t) => t.includes("第三条"))).toBe(true);
    expect(texts.some((t) => t.includes("第四条"))).toBe(true);

    const firstClose = items[0].querySelector<HTMLButtonElement>(".toast-close")!;
    act(() => firstClose.click());
    const remaining = [...document.querySelectorAll<HTMLElement>(".toast-item")];
    expect(remaining).toHaveLength(2);
    expect(remaining.some((el) => (el.textContent ?? "").includes("第二条"))).toBe(false);
    expect(remaining.some((el) => (el.textContent ?? "").includes("第三条"))).toBe(true);
  });

  it("info 6s、error 8s 自动消失，显式 duration 可覆盖", () => {
    vi.useFakeTimers();
    mount(<FeedbackProvider />);

    act(() => toast("信息提示"));
    act(() => toast("错误提示", { tone: "error" }));
    expect(document.querySelectorAll(".toast-item")).toHaveLength(2);

    act(() => {
      vi.advanceTimersByTime(5999);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    let items = [...document.querySelectorAll<HTMLElement>(".toast-item")];
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain("错误提示");

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(0);

    act(() => toast("短提示", { duration: 1500 }));
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(0);
  });

  it("鼠标悬停暂停计时，移出后从剩余时间继续", () => {
    vi.useFakeTimers();
    mount(<FeedbackProvider />);

    act(() => toast("悬停暂停"));
    const item = document.querySelector<HTMLElement>(".toast-item")!;
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    act(() => {
      item.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
    });
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);

    act(() => {
      item.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    });
    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(0);
  });

  it("焦点进入 toast 内暂停计时，失焦后从剩余时间继续", () => {
    vi.useFakeTimers();
    mount(<FeedbackProvider />);

    act(() => toast("焦点暂停"));
    const closeBtn = document.querySelector<HTMLButtonElement>(".toast-item .toast-close")!;
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => {
      closeBtn.focus();
    });
    expect(document.activeElement).toBe(closeBtn);
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);

    act(() => {
      closeBtn.blur();
    });
    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelectorAll(".toast-item")).toHaveLength(0);
  });

  it("Provider 卸载时清理 toast timer 与 portal", () => {
    vi.useFakeTimers();
    mount(<FeedbackProvider />);
    act(() => toast("将要卸载"));
    expect(vi.getTimerCount()).toBe(1);
    cleanupRoot();
    expect(vi.getTimerCount()).toBe(0);
    expect(document.querySelector(".toast-viewport")).toBeNull();
  });
});

describe("无 Provider 时的降级", () => {
  it("toast 静默不抛错，confirmAction resolve false", async () => {
    expect(() => toast("无人接收")).not.toThrow();
    await expect(confirmAction("保存吗？")).resolves.toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });
});

describe("Confirm 全局确认框", () => {
  it("默认：alertdialog/标题/消息/按钮与 aria 关联正确，初始焦点在确认，确认 resolve true 并归还焦点", async () => {
    const { opener, pending } = mountWithOpener(() => confirmAction("保存吗？"));

    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.classList.contains("feedback-confirm-dialog")).toBe(true);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const layer = dialog.closest<HTMLElement>(".feedback-confirm-layer")!;
    expect(layer).toBeTruthy();
    const backdrop = layer.querySelector<HTMLElement>(".feedback-confirm-backdrop")!;
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    expect(backdrop.nextElementSibling).toBe(dialog);

    const title = document.querySelector<HTMLElement>(".feedback-confirm-title")!;
    const message = document.querySelector<HTMLElement>(".feedback-confirm-message")!;
    expect(title.textContent).toBe("确认操作");
    expect(message.textContent).toBe("保存吗？");
    expect(dialog.getAttribute("aria-labelledby")).toBe(title.id);
    expect(dialog.getAttribute("aria-describedby")).toBe(message.id);

    const [cancelBtn, confirmBtn] = confirmButtons();
    expect(cancelBtn.textContent).toBe("取消");
    expect(confirmBtn.textContent).toBe("确认");
    expect(cancelBtn.className).toBe("btn");
    expect(confirmBtn.classList.contains("btn")).toBe(true);
    expect(confirmBtn.classList.contains("btn-primary")).toBe(true);
    expect(document.activeElement).toBe(confirmBtn);

    act(() => confirmBtn.click());
    await flush();
    expect(pending().settled).toBe(true);
    expect(pending().value).toBe(true);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("danger：自定义标题/按钮、消息保留换行、危险按钮，初始焦点在取消，取消 resolve false", async () => {
    const { opener, pending } = mountWithOpener(() =>
      confirmAction({
        title: "删除球队",
        message: "确定删除？\n此操作不可恢复。",
        confirmLabel: "删除",
        cancelLabel: "保留",
        tone: "danger",
      }),
    );

    expect(document.querySelector<HTMLElement>(".feedback-confirm-title")!.textContent).toBe("删除球队");
    expect(document.querySelector<HTMLElement>(".feedback-confirm-message")!.textContent).toBe(
      "确定删除？\n此操作不可恢复。",
    );
    const [cancelBtn, confirmBtn] = confirmButtons();
    expect(cancelBtn.textContent).toBe("保留");
    expect(confirmBtn.textContent).toBe("删除");
    expect(confirmBtn.classList.contains("btn-danger")).toBe(true);
    expect(confirmBtn.classList.contains("btn-primary")).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);

    act(() => cancelBtn.click());
    await flush();
    expect(pending().settled).toBe(true);
    expect(pending().value).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("Esc 关闭 resolve false", async () => {
    const { pending } = mountWithOpener(() => confirmAction("要离开吗？"));
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(pending().settled).toBe(true);
    expect(pending().value).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("遮罩 mousedown 关闭 resolve false；面板内 mousedown 不关闭", async () => {
    const { pending } = mountWithOpener(() => confirmAction("保存吗？"));
    const dialog = document.querySelector<HTMLElement>(".feedback-confirm-dialog")!;
    const backdrop = document.querySelector<HTMLElement>(".feedback-confirm-backdrop")!;
    const message = document.querySelector<HTMLElement>(".feedback-confirm-message")!;

    act(() => {
      message.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(document.querySelector('[role="alertdialog"]')).toBeTruthy();
    expect(pending().settled).toBe(false);

    act(() => {
      dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(pending().settled).toBe(false);

    act(() => {
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    });
    await flush();
    expect(pending().settled).toBe(true);
    expect(pending().value).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("连续两次 confirmAction 按 FIFO 排队，逐个 resolve；焦点归还触发按钮", async () => {
    let first: Tracked | null = null;
    let second: Tracked | null = null;
    mount(
      <FeedbackProvider>
        <button id="opener" type="button">
          打开
        </button>
      </FeedbackProvider>,
    );
    const opener = document.getElementById("opener") as HTMLButtonElement;
    opener.focus();

    act(() => {
      first = track(confirmAction("第一条"));
      second = track(confirmAction("第二条"));
    });
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(document.querySelector<HTMLElement>(".feedback-confirm-message")!.textContent).toBe("第一条");
    expect(first!.settled).toBe(false);
    expect(second!.settled).toBe(false);

    const [, confirmBtn] = confirmButtons();
    act(() => confirmBtn.click());
    await flush();
    expect(first!.settled).toBe(true);
    expect(first!.value).toBe(true);
    expect(second!.settled).toBe(false);
    expect(document.querySelectorAll('[role="alertdialog"]')).toHaveLength(1);
    expect(document.querySelector<HTMLElement>(".feedback-confirm-message")!.textContent).toBe("第二条");

    const [cancelBtn] = confirmButtons();
    act(() => cancelBtn.click());
    await flush();
    expect(second!.settled).toBe(true);
    expect(second!.value).toBe(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("Provider 卸载时当前与队列中的 Promise 全部 resolve false，并移除弹层", async () => {
    let first: Tracked | null = null;
    let second: Tracked | null = null;
    mount(
      <FeedbackProvider>
        <p>宿主</p>
      </FeedbackProvider>,
    );

    act(() => {
      first = track(confirmAction("第一条"));
      second = track(confirmAction("第二条"));
    });
    expect(document.querySelector(".feedback-confirm-dialog")).toBeTruthy();
    expect(first!.settled).toBe(false);
    expect(second!.settled).toBe(false);

    cleanupRoot();
    await flush();
    expect(first!.settled).toBe(true);
    expect(first!.value).toBe(false);
    expect(second!.settled).toBe(true);
    expect(second!.value).toBe(false);
    expect(document.querySelector(".feedback-confirm-dialog")).toBeNull();
  });

  it("已有 Modal 打开时 confirm 叠在其上仍可操作，关闭后焦点回到 Modal 内触发按钮", async () => {
    let pending: Tracked | null = null;
    mount(
      <FeedbackProvider>
        <Modal dialogClassName="base-modal" label="赛历编辑器">
          <button
            id="modal-opener"
            type="button"
            onClick={() => {
              pending = track(confirmAction("删除窗口？"));
            }}
          >
            删除
          </button>
        </Modal>
      </FeedbackProvider>,
    );
    expect(rootEl!.hasAttribute("inert")).toBe(true);
    const opener = document.getElementById("modal-opener") as HTMLButtonElement;
    opener.focus();
    expect(document.activeElement).toBe(opener);

    act(() => opener.click());
    const confirmDialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const confirmLayer = confirmDialog.closest<HTMLElement>("[data-whl-modal-layer]")!;
    const baseLayer = document.querySelector<HTMLElement>(".base-modal")!.closest<HTMLElement>("[data-whl-modal-layer]")!;
    expect(confirmLayer.hasAttribute("inert")).toBe(false);
    expect(baseLayer.hasAttribute("inert")).toBe(true);
    expect(rootEl!.hasAttribute("inert")).toBe(true);
    const [, confirmBtn] = confirmButtons();
    expect(document.activeElement).toBe(confirmBtn);

    act(() => confirmBtn.click());
    await flush();
    expect(pending!.settled).toBe(true);
    expect(pending!.value).toBe(true);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector(".base-modal")).toBeTruthy();
    expect(rootEl!.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(opener);
  });
});
