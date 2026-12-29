// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { NewsTicker } from "../src/components/NewsTicker";
import type { FeedItemDTO } from "../shared/news";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  host?.remove();
  host = null;
});

function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

const items = [{ id: 1, at: "2026-01-01T00:00:00Z", title: "测试快讯" }] as unknown as FeedItemDTO[];

describe("首页快讯跑马灯", () => {
  it("有暂停/继续按钮，点击切换 paused 类与可访问名称", () => {
    mount(
      <MemoryRouter>
        <NewsTicker items={items} hrefOf={(i) => `/news/${i.id}`} timeOf={() => "12:00"} />
      </MemoryRouter>,
    );
    expect(host!.querySelectorAll(".whl-ticker-item")).toHaveLength(2);
    const btn = host!.querySelector("button.whl-ticker-toggle") as HTMLButtonElement;
    expect(btn.getAttribute("aria-label")).toBe("暂停快讯滚动");
    act(() => btn.click());
    expect(host!.querySelector(".whl-ticker")?.classList.contains("paused")).toBe(true);
    expect(btn.getAttribute("aria-label")).toBe("继续快讯滚动");
    expect(btn.textContent).toBe("继续");
    act(() => btn.click());
    expect(host!.querySelector(".whl-ticker")?.classList.contains("paused")).toBe(false);
    expect(btn.getAttribute("aria-label")).toBe("暂停快讯滚动");
  });

  it("空列表不渲染", () => {
    mount(
      <MemoryRouter>
        <NewsTicker items={[]} hrefOf={() => "/"} timeOf={() => ""} />
      </MemoryRouter>,
    );
    expect(host!.querySelector(".whl-ticker")).toBeNull();
  });

  it("CSS 提供 focus-within 暂停与 reduced-motion 停走/隐藏副本", () => {
    const portal = readFileSync("src/pages/portal.css", "utf8");
    const css = readFileSync("src/styles.css", "utf8");
    expect(portal).toMatch(/\.whl-ticker\.paused \.whl-ticker-inner\s*\{[^}]*animation-play-state:\s*paused/);
    expect(portal).toMatch(/\.whl-ticker-inner:focus-within\s*\{[^}]*animation-play-state:\s*paused/);
    expect(portal).not.toMatch(/\.whl-ticker:focus-within/);
    expect(portal).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.whl-ticker-inner\s*\{[^}]*animation:\s*none/);
    expect(portal).toMatch(/\.whl-ticker-inner \[aria-hidden="true"\]\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.injury-skeleton span\s*\{[^}]*animation:\s*none/);
    expect(css).toMatch(/\.injury-drawer\s*\{[^}]*animation:\s*none/);
    // 同权重覆盖必须声明在基础动画之后，否则被源码顺序反超
    expect(css.indexOf(".injury-skeleton span { animation: none; }")).toBeGreaterThan(
      css.indexOf("animation: injury-pulse"),
    );
    expect(css.indexOf(".injury-drawer { animation: none; }")).toBeGreaterThan(
      css.indexOf("animation: injury-slide-in"),
    );
  });
});
