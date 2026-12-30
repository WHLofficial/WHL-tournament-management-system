// @vitest-environment jsdom
// 未保存草稿栏：「放弃」改走全局确认弹层（danger），取消不丢弃、确认才丢弃。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import DraftSaveBar from "../src/components/DraftSaveBar";
import { FeedbackProvider } from "../src/components/FeedbackProvider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function unmountCurrent() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".feedback-confirm-dialog");
}

function dialogButton(label: string): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button"),
  ].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`确认框里找不到按钮「${label}」`);
  return found;
}

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
});

describe("DraftSaveBar 放弃确认", () => {
  it("点放弃弹出 danger 确认框；取消不调 onDiscard，确认后调一次", async () => {
    const onSave = vi.fn();
    const onDiscard = vi.fn();
    mount(
      <FeedbackProvider>
        <DraftSaveBar
          label="有未保存的更改"
          saving={false}
          error={null}
          onSave={onSave}
          onDiscard={onDiscard}
        />
      </FeedbackProvider>,
    );

    const discardButton = [...host!.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => (b.textContent ?? "").trim() === "放弃",
    );
    expect(discardButton).toBeTruthy();

    await click(discardButton!);
    const dlg = dialog();
    expect(dlg).not.toBeNull();
    expect(dlg!.classList.contains("feedback-confirm-dialog")).toBe(true);
    expect(dlg!.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "放弃这些未保存的更改？",
    );
    const confirmButton = dialogButton("确认");
    const cancelButton = dialogButton("取消");
    expect(confirmButton.classList.contains("btn-danger")).toBe(true);
    expect(confirmButton.classList.contains("btn-primary")).toBe(false);
    expect(cancelButton.classList.contains("btn-danger")).toBe(false);

    await click(cancelButton);
    expect(onDiscard).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();

    await click(discardButton!);
    await click(dialogButton("确认"));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });
});
