import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../src/lib/contrast";

const css = readFileSync("src/styles.css", "utf8");
const portal = readFileSync("src/pages/portal.css", "utf8");

function cssVar(source: string, name: string): string {
  const m = source.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})`));
  expect(m, `missing ${name}`).toBeTruthy();
  return m![1].toLowerCase();
}

function rule(source: string, selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = source.match(new RegExp(`${esc}\\s*\\{([^}]*)\\}`));
  expect(m, `missing rule ${selector}`).toBeTruthy();
  return m![1];
}

describe("§4 对比度静态检查", () => {
  it("live 文本用 --live-text 且对 live-bg/白/纸灰 ≥4.5，边界色未误改", () => {
    const liveText = cssVar(css, "--live-text");
    expect(liveText).toBe("#9c3a06");
    expect(contrastRatio(liveText, cssVar(css, "--live-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(liveText, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(liveText, "#f4f6f3")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".m-badge.ms-live")).toMatch(/color:\s*var\(--live-text\)/);
    expect(rule(portal, ".news-kind.k-hot")).toMatch(/color:\s*var\(--live-text\)/);
    expect(rule(portal, ".badge-warn")).toMatch(/color:\s*var\(--live-text\)/);
    for (const sel of [".up-score-live", ".mt-next-state.live", ".mt-live-note"]) {
      expect(rule(css, sel), sel).toMatch(/color:\s*var\(--live-text\)/);
    }
    // 仅匹配 color 属性本身，避免误伤 brief 明令保留的 border-color / accent-color: var(--live)
    expect(css).not.toMatch(/(?<![-\w])color:\s*var\(--live\)/);
    expect(portal).not.toMatch(/(?<![-\w])color:\s*var\(--live\)/);
  });

  it("赛季 phase/soft 变量调整后文本对比度 ≥4.5", () => {
    const soft = cssVar(css, "--soft");
    const softSoft = cssVar(css, "--soft-soft");
    const summer = cssVar(css, "--phase-summer");
    const summerSoft = cssVar(css, "--phase-summer-soft");
    const autumn = cssVar(css, "--phase-autumn");
    const autumnSoft = cssVar(css, "--phase-autumn-soft");
    expect(soft).toBe("#8a5a0e");
    expect(summer).toBe("#256247");
    expect(autumn).toBe("#8a611c");
    expect(contrastRatio(soft, softSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(summer, summerSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(autumn, autumnSoft)).toBeGreaterThanOrEqual(4.5);
  });

  it("已痊愈行/伤停徽标改用达标色且 ≥4.5", () => {
    const muted = cssVar(css, "--muted");
    expect(rule(css, ".injury-table tbody tr.injury-row-healed td")).toMatch(/color:\s*var\(--muted\)/);
    expect(rule(css, ".injury-table tbody tr.injury-row-healed .injury-sub")).toMatch(/color:\s*var\(--muted\)/);
    expect(contrastRatio(muted, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, "#f4faf6")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".injury-badge-minor")).toMatch(/color:\s*#925a06/i);
    expect(contrastRatio("#925a06", "#fef3c7")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".injury-badge-healed")).toMatch(/color:\s*#556070/i);
    expect(contrastRatio("#556070", "#f1f5f9")).toBeGreaterThanOrEqual(4.5);
  });

  it("战术板标题/防守板/em/tab 状态文字对比度 ≥4.5", () => {
    const muted = cssVar(css, "--muted");
    expect(rule(css, ".asg-board-cap")).toMatch(/color:\s*#3d6b3d/i);
    expect(contrastRatio("#3d6b3d", "#e7efe2")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".asg-board-defense .asg-board-cap")).toMatch(/color:\s*#8a4e2c/i);
    expect(contrastRatio("#8a4e2c", "#efe7e2")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".asg-board-cap em")).toMatch(/color:\s*var\(--muted\)/);
    expect(contrastRatio(muted, "#e7efe2")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, "#efe7e2")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".asg-tab.on em")).toMatch(/color:\s*var\(--pitch-deep\)/);
    expect(contrastRatio("#0a3d24", "#ddeae2")).toBeGreaterThanOrEqual(4.5);
    const asgBad = css.match(/\.asg-tab\.bad,\s*\.asg-tab\.bad em\s*\{([^}]*)\}/);
    expect(asgBad, "missing .asg-tab.bad rule").toBeTruthy();
    expect(asgBad![1]).toMatch(/color:\s*#b91c1c/i);
    expect(contrastRatio("#b91c1c", "#ddeae2")).toBeGreaterThanOrEqual(4.5);
  });

  it("...cap 白字对比度", () => {
    for (const sel of [".tac-cap", ".lu-cap"]) {
      expect(rule(css, sel), sel).toMatch(/background:\s*var\(--live-text\)/);
      expect(rule(css, sel), sel).not.toMatch(/background:\s*var\(--live\)/);
    }
    expect(contrastRatio(cssVar(css, "--live-text"), "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("危险按钮（含 hover 合成底）与 error-text 对比度 ≥4.5", () => {
    expect(rule(css, ".btn-danger-ghost")).toMatch(/color:\s*#b91c1c\s*!important/i);
    expect(contrastRatio("#b91c1c", "#f4f6f3")).toBeGreaterThanOrEqual(4.5);
    // hover: rgba(224,49,49,.12) 叠在 chalk #f4f6f3 上 => #f2dedc
    expect(rule(css, ".btn-danger-ghost:hover:not(:disabled)")).toMatch(/rgba\(224,\s*49,\s*49,\s*0\.12\)/);
    expect(contrastRatio("#b91c1c", "#f2dedc")).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".error-text")).toMatch(/color:\s*#b91c1c/i);
    expect(contrastRatio("#b91c1c", "#fbfcf9")).toBeGreaterThanOrEqual(4.5);
  });
});
