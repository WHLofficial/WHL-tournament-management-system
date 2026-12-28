import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith(".tsx") ? [full] : [];
  });
}

describe("A8 跳转主内容", () => {
  it("src 下每个 <main> 都有 id=main-content 与 tabIndex=-1", () => {
    const tags = walk("src").flatMap((f) =>
      [...readFileSync(f, "utf8").matchAll(/<main\b[^>]*>/g)].map((m) => ({ f, tag: m[0] })),
    );
    expect(tags.length).toBeGreaterThan(20);
    for (const { f, tag } of tags) {
      expect(tag, f).toContain('id="main-content"');
      expect(tag, f).toContain("tabIndex={-1}");
    }
  });
  it("skip-link 样式离屏、聚焦时可见", () => {
    const css = readFileSync("src/styles.css", "utf8");
    expect(css).toMatch(/\.skip-link\s*\{[\s\S]*?transform:\s*translateY\(-200%\)/);
    expect(css).toMatch(/\.skip-link:focus\s*\{[^}]*transform:\s*none/);
  });
});
