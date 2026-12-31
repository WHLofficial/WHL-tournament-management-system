// 全局反馈桥（无 React）：业务代码只依赖本模块，由 FeedbackProvider 注册唯一宿主。
// 没有宿主时静默降级，不调用任何浏览器原生弹窗。

export type ToastTone = "info" | "error";

export interface ToastOptions {
  tone?: ToastTone; // 默认 "info"
  duration?: number; // 默认 info 6000ms / error 8000ms
}

export interface ConfirmOptions {
  title?: string; // 默认 "确认操作"
  message: string; // 可含 \n
  confirmLabel?: string; // 默认 "确认"
  cancelLabel?: string; // 默认 "取消"
  tone?: "default" | "danger"; // 默认 "default"
}

export interface NormalizedConfirmOptions {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  tone: "default" | "danger";
}

export interface FeedbackHost {
  pushToast(message: string, tone: ToastTone, duration: number): void;
  openConfirm(options: NormalizedConfirmOptions): Promise<boolean>;
}

const DEFAULT_TOAST_DURATION: Record<ToastTone, number> = {
  info: 6000,
  error: 8000,
};

let host: FeedbackHost | null = null;

// 仅 FeedbackProvider 使用；返回注销函数，卸载时只清理自己注册的宿主。
export function registerFeedbackHost(next: FeedbackHost): () => void {
  host = next;
  return () => {
    if (host === next) host = null;
  };
}

function normalizeConfirmOptions(input: string | ConfirmOptions): NormalizedConfirmOptions {
  if (typeof input === "string") {
    return {
      title: "确认操作",
      message: input,
      confirmLabel: "确认",
      cancelLabel: "取消",
      tone: "default",
    };
  }
  return {
    title: input.title ?? "确认操作",
    message: input.message,
    confirmLabel: input.confirmLabel ?? "确认",
    cancelLabel: input.cancelLabel ?? "取消",
    tone: input.tone ?? "default",
  };
}

export function toast(message: string, options?: ToastOptions): void {
  if (!host) return;
  const tone = options?.tone ?? "info";
  const duration = options?.duration ?? DEFAULT_TOAST_DURATION[tone];
  host.pushToast(message, tone, duration);
}

export function confirmAction(input: string | ConfirmOptions): Promise<boolean> {
  if (!host) return Promise.resolve(false);
  return host.openConfirm(normalizeConfirmOptions(input));
}
