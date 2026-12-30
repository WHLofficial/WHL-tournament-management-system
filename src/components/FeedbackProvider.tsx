import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { Modal, ModalPortal } from "./Modal";
import {
  registerFeedbackHost,
  type FeedbackHost,
  type NormalizedConfirmOptions,
  type ToastTone,
} from "../lib/feedback";

const MAX_TOASTS = 3;

interface ToastRecord {
  id: number;
  message: string;
  tone: ToastTone;
  duration: number;
}

interface ConfirmRequest {
  id: number;
  options: NormalizedConfirmOptions;
  resolve: (value: boolean) => void;
  settled: boolean;
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: ToastRecord;
  onDismiss: (id: number) => void;
}) {
  const { id, message, tone, duration } = toast;
  const timerRef = useRef<number | null>(null);
  const remainingRef = useRef(duration);
  const startedAtRef = useRef(0);
  const pausedRef = useRef(false);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const startTimer = () => {
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      onDismissRef.current(id);
    }, remainingRef.current);
  };

  const pause = () => {
    if (pausedRef.current) return;
    pausedRef.current = true;
    clearTimer();
    remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
  };

  const resume = () => {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    if (remainingRef.current <= 0) {
      onDismissRef.current(id);
      return;
    }
    startTimer();
  };

  const syncPaused = () => {
    if (hoveredRef.current || focusedRef.current) pause();
    else resume();
  };

  useEffect(() => {
    startTimer();
    return clearTimer;
    // 计时只在挂载时启动一次；暂停/继续由 hover/focus 事件驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleMouseOver = (e: ReactMouseEvent<HTMLDivElement>) => {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    hoveredRef.current = true;
    syncPaused();
  };

  const handleMouseOut = (e: ReactMouseEvent<HTMLDivElement>) => {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    hoveredRef.current = false;
    syncPaused();
  };

  const handleFocus = () => {
    focusedRef.current = true;
    syncPaused();
  };

  const handleBlur = (e: ReactFocusEvent<HTMLDivElement>) => {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    focusedRef.current = false;
    syncPaused();
  };

  return (
    <div
      className={`toast-item toast-item--${tone}`}
      onMouseOver={handleMouseOver}
      onMouseOut={handleMouseOut}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      <span className="toast-message">{message}</span>
      <button
        type="button"
        className="toast-close"
        aria-label="关闭提示"
        onClick={() => onDismiss(id)}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

export function FeedbackProvider({ children }: { children?: ReactNode }) {
  const nextToastIdRef = useRef(1);
  const nextConfirmIdRef = useRef(1);
  const [toasts, setToasts] = useState<ToastRecord[]>([]);
  const [activeConfirm, setActiveConfirm] = useState<ConfirmRequest | null>(null);
  const activeConfirmRef = useRef<ConfirmRequest | null>(null);
  const confirmQueueRef = useRef<ConfirmRequest[]>([]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback((message: string, tone: ToastTone, duration: number) => {
    const id = nextToastIdRef.current++;
    setToasts((prev) => [...prev, { id, message, tone, duration }].slice(-MAX_TOASTS));
  }, []);

  const finishConfirm = useCallback((requestId: number, ok: boolean) => {
    const current = activeConfirmRef.current;
    if (!current || current.id !== requestId) return;
    activeConfirmRef.current = null;
    if (!current.settled) {
      current.settled = true;
      current.resolve(ok);
    }
    const next = confirmQueueRef.current.shift() ?? null;
    activeConfirmRef.current = next;
    setActiveConfirm(next);
  }, []);

  useLayoutEffect(() => {
    const host: FeedbackHost = {
      pushToast,
      openConfirm: (options) =>
        new Promise<boolean>((resolve) => {
          const request: ConfirmRequest = {
            id: nextConfirmIdRef.current++,
            options,
            resolve,
            settled: false,
          };
          if (activeConfirmRef.current === null) {
            activeConfirmRef.current = request;
            setActiveConfirm(request);
          } else {
            confirmQueueRef.current.push(request);
          }
        }),
    };
    const unregister = registerFeedbackHost(host);
    return () => {
      unregister();
      const pending: ConfirmRequest[] = [];
      if (activeConfirmRef.current) pending.push(activeConfirmRef.current);
      pending.push(...confirmQueueRef.current);
      activeConfirmRef.current = null;
      confirmQueueRef.current = [];
      for (const request of pending) {
        if (!request.settled) {
          request.settled = true;
          request.resolve(false);
        }
      }
    };
  }, [pushToast]);

  const infoToasts = toasts.filter((item) => item.tone === "info");
  const errorToasts = toasts.filter((item) => item.tone === "error");
  const confirmOptions = activeConfirm?.options;
  const confirmTitleId = activeConfirm ? `feedback-confirm-title-${activeConfirm.id}` : "";
  const confirmMessageId = activeConfirm ? `feedback-confirm-message-${activeConfirm.id}` : "";
  const danger = confirmOptions?.tone === "danger";

  return (
    <>
      {children}
      <ModalPortal>
        <div className="toast-viewport">
          <div className="toast-region" role="status" aria-live="polite">
            {infoToasts.map((item) => (
              <ToastItem key={item.id} toast={item} onDismiss={dismissToast} />
            ))}
          </div>
          <div className="toast-region" role="alert" aria-live="assertive">
            {errorToasts.map((item) => (
              <ToastItem key={item.id} toast={item} onDismiss={dismissToast} />
            ))}
          </div>
        </div>
      </ModalPortal>
      {activeConfirm && confirmOptions && (
        <Modal
          key={activeConfirm.id}
          role="alertdialog"
          labelledBy={confirmTitleId}
          describedBy={confirmMessageId}
          layerClassName="feedback-confirm-layer"
          backdropClassName="feedback-confirm-backdrop"
          dialogClassName="feedback-confirm-dialog"
          closeOnEsc
          closeOnBackdrop
          onRequestClose={() => finishConfirm(activeConfirm.id, false)}
          initialFocusRef={danger ? cancelRef : confirmRef}
        >
          <h2 id={confirmTitleId} className="feedback-confirm-title">
            {confirmOptions.title}
          </h2>
          <p id={confirmMessageId} className="feedback-confirm-message">
            {confirmOptions.message}
          </p>
          <div className="feedback-confirm-actions">
            <button
              ref={cancelRef}
              type="button"
              className="btn"
              onClick={() => finishConfirm(activeConfirm.id, false)}
            >
              {confirmOptions.cancelLabel}
            </button>
            <button
              ref={confirmRef}
              type="button"
              className={danger ? "btn btn-danger" : "btn btn-primary"}
              onClick={() => finishConfirm(activeConfirm.id, true)}
            >
              {confirmOptions.confirmLabel}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
