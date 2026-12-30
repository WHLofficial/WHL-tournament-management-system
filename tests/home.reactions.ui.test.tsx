// @vitest-environment jsdom
// M6 表态按钮：中文可访问名称与计数、aria-pressed/aria-disabled（无原生 disabled）、
// 已表态不重复触发 onReact、父级移除 mine 后恢复可点；容器 role=group。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReactionBar, type ReactionCounts } from "../src/pages/Home";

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

afterEach(unmountCurrent);

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

function rerender(node: ReactNode) {
  act(() => root!.render(node));
}

function buttons(): HTMLButtonElement[] {
  return [...host!.querySelectorAll<HTMLButtonElement>("button.react-btn")];
}

const COUNTS: ReactionCounts = { fire: 3, thumb: 1, mind: 0, cry: 12 };

describe("M6 ReactionBar 表态可访问语义", () => {
  it("容器 role=group 名称「表态」；4 个按钮有中文可访问名与计数，未表态 aria-pressed=false 且无原生 disabled", () => {
    mount(<ReactionBar itemId="feed:1" counts={COUNTS} mine={new Set()} onReact={() => {}} />);

    const group = host!.querySelector(".reaction-bar") as HTMLElement;
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("表态");

    const btns = buttons();
    expect(btns).toHaveLength(4);
    const expected = [
      { emoji: "🔥", name: "火", count: 3 },
      { emoji: "👍", name: "赞", count: 1 },
      { emoji: "🤯", name: "惊", count: 0 },
      { emoji: "😢", name: "哭", count: 12 },
    ];
    btns.forEach((btn, i) => {
      const { emoji, name, count } = expected[i];
      expect(btn.getAttribute("type")).toBe("button");
      expect(btn.getAttribute("aria-label")).toBe(`${name}：${count} 人表态`);
      expect(btn.textContent).toBe(count > 0 ? `${emoji} ${count}` : emoji);
      expect(btn.getAttribute("aria-pressed")).toBe("false");
      expect(btn.getAttribute("aria-disabled")).toBeNull();
      expect(btn.hasAttribute("disabled")).toBe(false);
      expect(btn.disabled).toBe(false);
      expect(btn.classList.contains("on")).toBe(false);
      expect(btn.tabIndex).toBeGreaterThanOrEqual(0);
      const emojiSpan = btn.querySelector("span");
      expect(emojiSpan?.getAttribute("aria-hidden")).toBe("true");
      expect(emojiSpan?.textContent).toBe(emoji);
      // 可见计数若存在也隐藏，避免与 aria-label 重复播报
      for (const child of [...btn.children]) {
        expect(child.getAttribute("aria-hidden")).toBe("true");
      }
    });
  });

  it("点击回调 (itemId, key)；父级置 mine 后 aria-pressed/aria-disabled=true、无 disabled、仍可聚焦且重复点击不再回调；移除 mine 恢复可点", () => {
    const onReact = vi.fn();
    const itemId = "match:9";
    mount(<ReactionBar itemId={itemId} counts={COUNTS} mine={new Set()} onReact={onReact} />);

    act(() => buttons()[0].click());
    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith(itemId, "fire");

    act(() => buttons()[1].click());
    expect(onReact).toHaveBeenLastCalledWith(itemId, "thumb");
    expect(onReact).toHaveBeenCalledTimes(2);
    onReact.mockClear();

    // 模拟父级乐观更新 mine + count 后受控重渲
    rerender(
      <ReactionBar
        itemId={itemId}
        counts={{ ...COUNTS, fire: 4 }}
        mine={new Set(["fire"])}
        onReact={onReact}
      />,
    );
    const pressed = buttons()[0];
    expect(pressed.classList.contains("on")).toBe(true);
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(pressed.hasAttribute("disabled")).toBe(false);
    expect(pressed.disabled).toBe(false);
    expect(pressed.getAttribute("aria-label")).toBe("火：4 人表态，已表态");
    expect(pressed.tabIndex).toBeGreaterThanOrEqual(0);
    pressed.focus();
    expect(document.activeElement).toBe(pressed);

    act(() => pressed.click());
    expect(onReact).not.toHaveBeenCalled();

    // 失败回滚 / 移除 mine 后恢复可点
    rerender(<ReactionBar itemId={itemId} counts={COUNTS} mine={new Set()} onReact={onReact} />);
    const restored = buttons()[0];
    expect(restored.getAttribute("aria-pressed")).toBe("false");
    expect(restored.getAttribute("aria-disabled")).toBeNull();
    expect(restored.hasAttribute("disabled")).toBe(false);
    expect(restored.classList.contains("on")).toBe(false);
    act(() => restored.click());
    expect(onReact).toHaveBeenCalledTimes(1);
    expect(onReact).toHaveBeenCalledWith(itemId, "fire");
  });
});
