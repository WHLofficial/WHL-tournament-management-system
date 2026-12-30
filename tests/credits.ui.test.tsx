// @vitest-environment jsdom
// 鸣谢弹层迁入统一 Modal：role/aria、初始焦点、卡片/遮罩/Esc 关闭语义、关闭后焦点归还。
// 沿用仓库手搓根节点范式（未装 @testing-library）。
import { afterEach, describe, expect, it } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { CreditsButton } from "../src/components/Credits";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
});

function openFromTrigger(): { opener: HTMLButtonElement; card: HTMLElement } {
  mount(<CreditsButton />);
  const opener = document.querySelector<HTMLButtonElement>(".btn-credit")!;
  expect(opener).not.toBeNull();
  opener.focus();
  act(() => opener.click());
  const card = document.querySelector<HTMLElement>(".credit-card")!;
  expect(card).not.toBeNull();
  return { opener, card };
}

describe("鸣谢弹层迁移统一 Modal", () => {
  it("打开后卡片是 dialog，aria 完整且初始焦点在卡片；关闭按钮关闭并把焦点还给触发按钮", () => {
    const { opener, card } = openFromTrigger();
    const layer = document.querySelector<HTMLElement>(".credit")!;
    expect(layer.contains(card)).toBe(true);
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe("鸣谢");
    expect(document.activeElement).toBe(card);

    // 原有内容完整保留
    expect(card.querySelector(".credit-title")?.textContent).toBe("🏅 鸣谢");
    expect(card.querySelector(".credit-main")?.textContent).toContain("琛止");
    expect(card.querySelector(".credit-quote span")?.textContent?.length).toBeGreaterThan(0);

    const closeBtn = card.querySelector<HTMLButtonElement>(".credit-close")!;
    expect(closeBtn.getAttribute("aria-label")).toBe("关闭鸣谢");
    act(() => closeBtn.click());
    expect(document.querySelector(".credit-card")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("点击卡片内部不关；遮罩 mousedown 主键关闭并把焦点还给触发按钮", () => {
    const { opener, card } = openFromTrigger();
    const layer = document.querySelector<HTMLElement>(".credit")!;

    act(() => {
      card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(document.querySelector(".credit-card")).not.toBeNull();
    act(() => {
      card
        .querySelector(".credit-title")!
        .dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(document.querySelector(".credit-card")).not.toBeNull();

    act(() => {
      layer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 2 }));
    });
    expect(document.querySelector(".credit-card")).not.toBeNull();
    act(() => {
      layer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    expect(document.querySelector(".credit-card")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("Esc 从 document 关闭弹层；别的键不关；关闭后焦点归还触发按钮", () => {
    const { opener } = openFromTrigger();

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".credit-card")).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".credit-card")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
