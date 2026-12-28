import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith(".tsx") ? [full] : [];
  });
}

describe("A9 异步错误播报", () => {
  it("全站 error-msg 段落都有 role=alert", () => {
    const tags = walk("src").flatMap((f) =>
      [...readFileSync(f, "utf8").matchAll(/<p\b[^>]*className="[^"]*error-msg[^"]*"[^>]*>/g)].map(
        (m) => ({ f, tag: m[0] }),
      ),
    );
    expect(tags.length).toBeGreaterThan(40);
    for (const { f, tag } of tags) {
      expect(tag, f).toMatch(/role="alert"/);
      expect(tag.match(/role="alert"/g), f).toHaveLength(1);
    }
  });
});
