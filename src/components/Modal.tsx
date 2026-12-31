import {
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

// 全站唯一浮层基础组件：Portal、role/aria、初始焦点、Tab 焦点环、背景 inert、
// 滚动锁、最顶层 Esc / 遮罩按键分发、关闭后焦点归还、模态栈。
// 不负责业务关闭语义（dirty/busy/确认等由调用方在 onRequestClose 中决定）。

export type ModalDismissReason = "escape" | "backdrop";

export interface ModalProps {
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  role?: "dialog" | "alertdialog"; // 默认 "dialog"
  scopeClassName?: string; // Portal 外层 [data-whl-modal-layer] 上，如 "sp-page"
  layerClassName?: string; // 定位/铺满层，如 "modal confirm"/"share-dialog-mask"
  backdropClassName?: string; // 独立遮罩层，如 "modal-backdrop"/"injury-overlay"
  layerIsBackdrop?: boolean; // layerClassName 自身是遮罩（点击空白=backdrop）
  dialogClassName: string; // role="dialog" 面板元素 class
  closeOnEsc?: boolean; // 默认 true
  closeOnBackdrop?: boolean; // 默认 false
  onRequestClose?: (reason: ModalDismissReason) => void;
  initialFocus?: "panel" | "first"; // 默认 "panel"
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocus?: boolean; // 默认 true
  lockScroll?: boolean; // 默认 true
  layerStyle?: CSSProperties;
  dialogStyle?: CSSProperties;
  children: ReactNode;
}

interface ModalCallbacks {
  closeOnEsc: boolean;
  closeOnBackdrop: boolean;
  onRequestClose?: (reason: ModalDismissReason) => void;
}

interface ModalStackEntry {
  id: number;
  layer: HTMLElement;
  propsRef: RefObject<ModalCallbacks>;
}

const modalStack: ModalStackEntry[] = [];
let nextModalId = 1;

// 背景 inert：保存每个被设为 inert 的元素原有 inert 值，栈空时还原。
let inertSnapshots: Map<HTMLElement, boolean> | null = null;

// 滚动锁：按需锁滚动的弹层计数。
let scrollLockCount = 0;
let savedBodyOverflow: string | null = null;
let savedBodyPaddingRight: string | null = null;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "button:not([disabled])",
  "iframe",
  "object",
  "embed",
  "summary",
  "audio[controls]",
  "video[controls]",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(", ");

function setInert(el: HTMLElement, inert: boolean) {
  el.toggleAttribute("inert", inert);
  if ("inert" in el) (el as HTMLElement & { inert: boolean }).inert = inert;
}

function syncInert() {
  const top = modalStack[modalStack.length - 1];
  if (!top) {
    if (inertSnapshots) {
      for (const [el, wasInert] of inertSnapshots) setInert(el, wasInert);
      inertSnapshots = null;
    }
    return;
  }
  if (!inertSnapshots) inertSnapshots = new Map();
  const targets: HTMLElement[] = [];
  const rootEl = document.getElementById("root");
  if (rootEl) targets.push(rootEl);
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-whl-modal-layer]"))) {
    if (el !== top.layer) targets.push(el);
  }
  for (const el of targets) {
    if (!inertSnapshots.has(el)) inertSnapshots.set(el, el.hasAttribute("inert"));
    setInert(el, true);
  }
  // 不再属于「需要 inert」集合的元素（如顶层切换后恢复的下层）还原原值
  for (const [el, wasInert] of Array.from(inertSnapshots)) {
    if (!targets.includes(el)) {
      setInert(el, wasInert);
      inertSnapshots.delete(el);
    }
  }
}

function lockBodyScroll() {
  if (scrollLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    savedBodyPaddingRight = document.body.style.paddingRight;
    // 必须在 overflow=hidden 之前读取：隐藏后滚动条已消失，clientWidth 会等于 innerWidth，gap 恒为 0。
    // 仅在真实布局有可用宽度且确有滚动条 gap 时补偿，并保留 body 原有 paddingRight；
    // jsdom 默认 clientWidth=0 时保持原样。
    const clientWidth = document.documentElement.clientWidth;
    const gap = window.innerWidth - clientWidth;
    document.body.style.overflow = "hidden";
    if (clientWidth > 0 && window.innerWidth > 0 && gap > 0) {
      const current = parseFloat(savedBodyPaddingRight) || 0;
      document.body.style.paddingRight = `${current + gap}px`;
    }
  }
  scrollLockCount++;
}

function unlockBodyScroll() {
  if (scrollLockCount === 0) return;
  scrollLockCount--;
  if (scrollLockCount === 0) {
    document.body.style.overflow = savedBodyOverflow ?? "";
    savedBodyOverflow = null;
    document.body.style.paddingRight = savedBodyPaddingRight ?? "";
    savedBodyPaddingRight = null;
  }
}

function onDocumentKeyDown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  if (e.isComposing || e.keyCode === 229) return; // 输入法组合中的 Esc（含 Safari keyCode 229）只用于取消候选，不关闭弹层
  if (e.defaultPrevented) return;
  const top = modalStack[modalStack.length - 1];
  if (!top) return;
  e.preventDefault();
  e.stopPropagation();
  // 长按 Esc 的重复事件在有弹层时也要被吞掉，避免泄漏到页面级 Esc 处理器；但不重复触发关闭。
  if (e.repeat) return;
  const props = top.propsRef.current;
  if (props.closeOnEsc && props.onRequestClose) props.onRequestClose("escape");
}

function isHiddenOrNotVisible(el: HTMLElement): boolean {
  if (el.closest("[hidden]")) return true;
  if (el.closest('[aria-hidden="true"]')) return true;
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    const style = window.getComputedStyle(cur);
    if (style.display === "none" || style.visibility === "hidden") return true;
  }
  return false;
}

function isFocusable(el: HTMLElement): boolean {
  if (isHiddenOrNotVisible(el)) return false;
  if (el instanceof HTMLInputElement && el.type === "hidden") return false;
  if (el.tabIndex < 0) {
    // 真实浏览器里带 controls 的 audio/video 可 Tab 聚焦（默认 tabIndex 为 0）；jsdom 未实现，
    // 仍报 -1。仅当没有显式 tabindex 时才按原生媒体控件放行，显式负值仍排除。
    const nativeMediaWithControls =
      (el instanceof HTMLAudioElement || el instanceof HTMLVideoElement) && el.hasAttribute("controls");
    if (!nativeMediaWithControls || el.hasAttribute("tabindex")) return false;
  }
  return true;
}

// initialFocusRef 目标只需可程序聚焦（允许 tabIndex=-1，如标题），但必须仍连接、启用且可见。
function isUsableFocusTarget(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (typeof el.focus !== "function") return false;
  if ((el as HTMLButtonElement).disabled) return false;
  if (isHiddenOrNotVisible(el)) return false;
  return true;
}

function focusablesIn(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isFocusable);
}

// 轻量 Portal 容器：把常驻 live region / toast 挂到 #root 之外，
// 避免 Modal 打开时 #root 被 inert 连带移出无障碍树。
// 刻意不使用 data-whl-modal-layer：不参与模态栈、不作为背景 inert 目标。
export function ModalPortal({
  scopeClassName,
  children,
}: {
  scopeClassName?: string;
  children: ReactNode;
}) {
  return createPortal(
    <div data-whl-portal="" className={scopeClassName}>
      {children}
    </div>,
    document.body,
  );
}

export function Modal(props: ModalProps) {
  const {
    label,
    labelledBy,
    describedBy,
    role = "dialog",
    scopeClassName,
    layerClassName,
    backdropClassName,
    layerIsBackdrop,
    dialogClassName,
    closeOnEsc = true,
    closeOnBackdrop = false,
    onRequestClose,
    initialFocus = "panel",
    initialFocusRef,
    returnFocus = true,
    lockScroll = true,
    layerStyle,
    dialogStyle,
    children,
  } = props;

  const layerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<Element | null>(null);
  const capturedRef = useRef(false);
  const propsRef = useRef<ModalCallbacks>({ closeOnEsc, closeOnBackdrop, onRequestClose });
  propsRef.current = { closeOnEsc, closeOnBackdrop, onRequestClose };

  useLayoutEffect(() => {
    const layer = layerRef.current;
    const dialog = dialogRef.current;
    if (!layer || !dialog) return;

    // opener 在首次布局阶段捕获（此时 Modal 尚未影响焦点）：同一次提交里替换兄弟 Modal 时，
    // 旧 Modal 的卸载清理已先归还焦点，这里读到的才是真正的打开前元素；render 阶段读到
    // 的可能仍是将被卸载弹层内的节点，随后会因断开连接而无法归还焦点。
    if (!capturedRef.current) {
      capturedRef.current = true;
      const active = document.activeElement;
      openerRef.current = active && active !== document.body ? active : null;
    }

    const entry: ModalStackEntry = { id: nextModalId++, layer, propsRef };
    modalStack.push(entry);
    if (modalStack.length === 1) document.addEventListener("keydown", onDocumentKeyDown, true);
    syncInert();
    if (lockScroll) lockBodyScroll();

    // 初始焦点：可用的 initialFocusRef → initialFocus="first" 首个可用 → 面板本身
    const refTarget = initialFocusRef?.current;
    if (isUsableFocusTarget(refTarget)) {
      refTarget.focus({ preventScroll: true });
    } else if (initialFocus === "first") {
      const first = focusablesIn(dialog)[0];
      (first ?? dialog).focus({ preventScroll: true });
    } else {
      dialog.focus({ preventScroll: true });
    }

    return () => {
      const index = modalStack.findIndex((item) => item.id === entry.id);
      if (index !== -1) modalStack.splice(index, 1);
      if (modalStack.length === 0) document.removeEventListener("keydown", onDocumentKeyDown, true);
      syncInert();
      if (lockScroll) unlockBodyScroll();
      if (returnFocus) {
        const opener = openerRef.current as HTMLElement | null;
        if (
          opener &&
          opener.isConnected &&
          !(opener as HTMLButtonElement).disabled &&
          typeof opener.focus === "function"
        ) {
          opener.focus({ preventScroll: true });
        }
      }
    };
    // 挂载/卸载一次：初始焦点与归还语义绑定首次 props
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleBackdropMouseDown = (e: ReactMouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    if (e.target !== e.currentTarget) return;
    const top = modalStack[modalStack.length - 1];
    if (!top || top.layer !== layerRef.current) return;
    const current = propsRef.current;
    if (current.closeOnBackdrop && current.onRequestClose) current.onRequestClose("backdrop");
  };

  const handleDialogKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const dialog = e.currentTarget;
    // React 合成事件会跨 Portal 冒泡：忽略来自嵌套 Modal 的事件
    if (!dialog.contains(e.target as Node)) return;
    const list = focusablesIn(dialog);
    if (list.length === 0) {
      e.preventDefault();
      dialog.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const index = active ? list.indexOf(active) : -1;
    if (index === -1) {
      e.preventDefault();
      (e.shiftKey ? list[list.length - 1] : list[0]).focus({ preventScroll: true });
      return;
    }
    if (e.shiftKey && index === 0) {
      e.preventDefault();
      list[list.length - 1].focus({ preventScroll: true });
    } else if (!e.shiftKey && index === list.length - 1) {
      e.preventDefault();
      list[0].focus({ preventScroll: true });
    }
  };

  const backdrop = backdropClassName ? (
    <div className={backdropClassName} aria-hidden="true" onMouseDown={handleBackdropMouseDown} />
  ) : null;

  const dialog = (
    <div
      ref={dialogRef}
      role={role}
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-label={label}
      aria-describedby={describedBy}
      tabIndex={-1}
      className={dialogClassName}
      style={dialogStyle}
      onKeyDown={handleDialogKeyDown}
    >
      {children}
    </div>
  );

  return createPortal(
    <div ref={layerRef} data-whl-modal-layer="" className={scopeClassName}>
      {layerClassName ? (
        <div
          className={layerClassName}
          style={layerStyle}
          onMouseDown={layerIsBackdrop ? handleBackdropMouseDown : undefined}
        >
          {backdrop}
          {dialog}
        </div>
      ) : (
        <>
          {backdrop}
          {dialog}
        </>
      )}
    </div>,
    document.body,
  );
}
