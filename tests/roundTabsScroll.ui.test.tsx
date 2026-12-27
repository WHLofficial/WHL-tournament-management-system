// @vitest-environment jsdom
// 轮次条自动居中 helper + 全站统一滚动条样式契约。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { centerActiveRoundChip } from "../src/lib/roundTabsScroll";

function rect(left: number, width: number): DOMRect {
  return {
    left,
    width,
    right: left + width,
    top: 0,
    bottom: 40,
    height: 40,
    x: left,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function fakeContainer(opts: {
  clientWidth: number;
  scrollWidth: number;
  scrollLeft?: number;
  activeRect?: DOMRect | null;
  tabRect?: DOMRect;
}) {
  const active = opts.activeRect ? ({ getBoundingClientRect: () => opts.activeRect! } as HTMLElement) : null;
  const container = {
    scrollLeft: opts.scrollLeft ?? 0,
    clientWidth: opts.clientWidth,
    scrollWidth: opts.scrollWidth,
    querySelector: (sel: string) => (sel === ".rt-chip.rt-active" ? active : null),
    getBoundingClientRect: () => opts.tabRect ?? rect(0, opts.clientWidth),
  };
  return container as unknown as HTMLElement;
}

describe("centerActiveRoundChip", () => {
  it("把 active 轮次卡滚到容器中央（按 scrollLeft 坐标并带 padding 偏移）", () => {
    const box = fakeContainer({ clientWidth: 300, scrollWidth: 1200, activeRect: rect(500, 100) });
    centerActiveRoundChip(box);
    // active 中心 550 - 容器半宽 150 = 400
    expect(box.scrollLeft).toBe(400);
  });

  it("容器左侧有 padding 时仍按实际坐标居中", () => {
    const box = fakeContainer({ clientWidth: 300, scrollWidth: 1200, activeRect: rect(500, 100), tabRect: rect(20, 300) });
    centerActiveRoundChip(box);
    // 容器坐标内 active 中心 = 500 - 20 + 50 = 530；目标 530 - 150 = 380
    expect(box.scrollLeft).toBe(380);
  });

  it("靠近两端时 clamp 到 [0, scrollWidth - clientWidth]", () => {
    const leftBox = fakeContainer({ clientWidth: 300, scrollWidth: 1200, activeRect: rect(10, 100) });
    centerActiveRoundChip(leftBox);
    expect(leftBox.scrollLeft).toBe(0);

    const rightBox = fakeContainer({ clientWidth: 300, scrollWidth: 500, activeRect: rect(600, 100) });
    centerActiveRoundChip(rightBox);
    expect(rightBox.scrollLeft).toBe(200);
  });

  it("没有溢出、没有 active 或容器为空时不改动 scrollLeft", () => {
    const noOverflow = fakeContainer({ clientWidth: 300, scrollWidth: 300, scrollLeft: 50, activeRect: rect(100, 100) });
    centerActiveRoundChip(noOverflow);
    expect(noOverflow.scrollLeft).toBe(50);

    const noActive = fakeContainer({ clientWidth: 300, scrollWidth: 1200, scrollLeft: 50 });
    centerActiveRoundChip(noActive);
    expect(noActive.scrollLeft).toBe(50);

    expect(() => centerActiveRoundChip(null)).not.toThrow();
  });
});

describe("全站统一滚动条样式（方案 A）", () => {
  const css = readFileSync("src/styles.css", "utf8");

  it("提供墨绿半透明滚动条 token 与 webkit 胶囊滑块", () => {
    expect(css).toContain("--scroll-thumb: rgba(10, 61, 36, 0.26)");
    expect(css).toContain("--scroll-thumb-hover: rgba(10, 61, 36, 0.42)");
    expect(css).toContain("--scroll-thumb-active: rgba(14, 122, 70, 0.55)");
    expect(css).toMatch(/::-webkit-scrollbar\s*\{[^}]*width:\s*10px[^}]*height:\s*10px/s);
    expect(css).toMatch(/::-webkit-scrollbar-thumb\s*\{[^}]*var\(--scroll-thumb\)[^}]*border:\s*2px solid transparent[^}]*border-radius:\s*999px[^}]*background-clip:\s*content-box/s);
    expect(css).toMatch(/::-webkit-scrollbar-thumb:hover\s*\{[^}]*var\(--scroll-thumb-hover\)/s);
    expect(css).toMatch(/::-webkit-scrollbar-button\s*\{[^}]*display:\s*none/s);
    expect(css).toMatch(/::-webkit-scrollbar-corner\s*\{[^}]*transparent/s);
  });

  it("Firefox 的 scrollbar-width/scrollbar-color 只在 Firefox 专属 @supports 内，避免 Chrome 弃用自绘", () => {
    const supports = css.match(/@supports\s*\(-moz-appearance:\s*none\)\s*\{[\s\S]*?\n\}/);
    expect(supports).toBeTruthy();
    expect(supports![0]).toContain("scrollbar-width: thin");
    expect(supports![0]).toContain("scrollbar-color: var(--scroll-thumb) transparent");
    const allWidthThin = css.match(/scrollbar-width:\s*thin/g) ?? [];
    expect(allWidthThin).toHaveLength(1);
    // 不再给 .round-tabs 单独设置（Chrome 121+ 会让 ::-webkit-scrollbar 失效）
    const roundTabsRule = css.match(/\.round-tabs\s*\{[^}]*\}/);
    expect(roundTabsRule?.[0] ?? "").not.toContain("scrollbar-width");
  });

  it("横向滚动容器锁 overflow-y: hidden，避免多出竖向滚动条", () => {
    const roundTabsRule = css.match(/\.round-tabs\s*\{[^}]*\}/)?.[0] ?? "";
    expect(roundTabsRule).toMatch(/overflow-x:\s*auto/);
    expect(roundTabsRule).toMatch(/overflow-y:\s*hidden/);
    const tabsRules = [...css.matchAll(/(?:^|\n)\.tabs\s*\{[^}]*\}/g)].map((m) => m[0]);
    expect(tabsRules.some((r) => /overflow-x:\s*auto/.test(r) && /overflow-y:\s*hidden/.test(r))).toBe(true);
  });
});
