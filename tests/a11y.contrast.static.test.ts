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

// 从规则体读取某个声明值（避免在测试里重复 CSS 魔法值）
function propValue(body: string, prop: string, label: string): string {
  const m = body.match(new RegExp(`(?<![-\\w])${prop}\\s*:\\s*([^;]+)`));
  expect(m, `missing ${prop} in ${label}`).toBeTruthy();
  return m![1].trim();
}

function hexIn(value: string, label: string): string {
  const m = value.match(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/);
  expect(m, `missing hex in ${label}: ${value}`).toBeTruthy();
  return m![0].toLowerCase();
}

function ruleColor(source: string, selector: string): string {
  return hexIn(propValue(rule(source, selector), "color", selector), `${selector} color`);
}

function ruleBackground(source: string, selector: string): string {
  return hexIn(propValue(rule(source, selector), "background", selector), `${selector} background`);
}

describe("§4 对比度静态检查", () => {
  it("live 文本用 --live-text 且对 live-bg/白/纸灰 ≥4.5，边界色未误改", () => {
    const liveText = cssVar(css, "--live-text");
    expect(liveText).toBe("#9c3a06");
    expect(contrastRatio(liveText, cssVar(css, "--live-bg"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(liveText, cssVar(css, "--card"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(liveText, cssVar(css, "--chalk"))).toBeGreaterThanOrEqual(4.5);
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
    const activeRowBg = ruleBackground(css, ".injury-table tbody tr.injury-row-active");
    expect(rule(css, ".injury-table tbody tr.injury-row-healed td")).toMatch(/color:\s*var\(--muted\)/);
    expect(rule(css, ".injury-table tbody tr.injury-row-healed .injury-sub")).toMatch(/color:\s*var\(--muted\)/);
    expect(contrastRatio(muted, cssVar(css, "--card"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, activeRowBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ruleColor(css, ".injury-badge-minor"), ruleBackground(css, ".injury-badge-minor"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ruleColor(css, ".injury-badge-healed"), ruleBackground(css, ".injury-badge-healed"))).toBeGreaterThanOrEqual(4.5);
  });

  it("战术板标题/防守板/em/tab 状态文字对比度 ≥4.5", () => {
    const muted = cssVar(css, "--muted");
    const boardBg = ruleBackground(css, ".asg-board");
    const defenseBg = ruleBackground(css, ".asg-board-defense");
    expect(contrastRatio(ruleColor(css, ".asg-board-cap"), boardBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ruleColor(css, ".asg-board-defense .asg-board-cap"), defenseBg)).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".asg-board-cap em")).toMatch(/color:\s*var\(--muted\)/);
    expect(contrastRatio(muted, boardBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(muted, defenseBg)).toBeGreaterThanOrEqual(4.5);
    expect(rule(css, ".asg-tab.on em")).toMatch(/color:\s*var\(--pitch-deep\)/);
    // 合成色：.asg-tab.on 背景为 --pitch-soft（10% --pitch）叠在 --chalk 上 => #ddeae2
    const tabOnBg = "#ddeae2";
    expect(rule(css, ".asg-tab.on")).toMatch(/background:\s*var\(--pitch-soft\)/);
    expect(contrastRatio(cssVar(css, "--pitch-deep"), tabOnBg)).toBeGreaterThanOrEqual(4.5);
    const asgBad = css.match(/\.asg-tab\.bad,\s*\.asg-tab\.bad em\s*\{([^}]*)\}/);
    expect(asgBad, "missing .asg-tab.bad rule").toBeTruthy();
    const badColor = hexIn(propValue(asgBad![1], "color", ".asg-tab.bad"), ".asg-tab.bad color");
    expect(contrastRatio(badColor, tabOnBg)).toBeGreaterThanOrEqual(4.5);
  });

  it("...cap 白字对比度", () => {
    for (const sel of [".tac-cap", ".lu-cap"]) {
      expect(rule(css, sel), sel).toMatch(/background:\s*var\(--live-text\)/);
      expect(rule(css, sel), sel).not.toMatch(/background:\s*var\(--live\)/);
    }
    expect(contrastRatio(cssVar(css, "--live-text"), cssVar(css, "--card"))).toBeGreaterThanOrEqual(4.5);
  });

  it("危险按钮（含 hover 合成底）与 error-text 对比度 ≥4.5", () => {
    const dangerColor = ruleColor(css, ".btn-danger-ghost");
    expect(propValue(rule(css, ".btn-danger-ghost"), "color", ".btn-danger-ghost")).toMatch(/!important/);
    expect(contrastRatio(dangerColor, cssVar(css, "--chalk"))).toBeGreaterThanOrEqual(4.5);
    // 合成色：hover 的 rgba(224,49,49,.12) 叠在 chalk 上 => #f2dedc
    expect(rule(css, ".btn-danger-ghost:hover:not(:disabled)")).toMatch(/rgba\(224,\s*49,\s*49,\s*0\.12\)/);
    expect(contrastRatio(dangerColor, "#f2dedc")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(ruleColor(css, ".error-text"), cssVar(css, "--paper"))).toBeGreaterThanOrEqual(4.5);
  });
});
