import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/styles.css", "utf8");
const portal = readFileSync("src/pages/portal.css", "utf8");

describe("A1 表单焦点指示", () => {
  it("表单控件 focus-visible 规则给出实色 2px 焦点环、不再是 outline:none", () => {
    const m = css.match(/label\.field input:focus-visible,[\s\S]*?textarea:focus-visible\s*\{([^}]*)\}/);
    expect(m).toBeTruthy();
    const body = m![1];
    expect(body).not.toMatch(/outline:\s*none/);
    expect(body).toMatch(/outline:\s*2px solid var\(--pitch\)/);
    expect(body).toMatch(/outline-offset:\s*1px/);
  });
  it("局部 focus 覆盖规则不再用低透明度焦点环", () => {
    expect(css).not.toMatch(/outline:\s*2px solid rgba\(14,\s*122,\s*70,\s*0\.25\)/);
    expect(css).not.toMatch(/outline:\s*2px solid rgba\(15,\s*81,\s*50,\s*0\.25\)/);
    expect(css).toMatch(/\.season-rule-row input\[type="number"\]:focus\s*\{[^}]*outline:\s*2px solid var\(--pitch\)/);
    expect(css).toMatch(/\.injury-search:focus,[\s\S]*?\{[^}]*outline:\s*2px solid var\(--pitch\)/);
    expect(portal).toMatch(/\.field textarea:focus\s*\{[^}]*outline:\s*2px solid var\(--pitch\)/);
  });
});
