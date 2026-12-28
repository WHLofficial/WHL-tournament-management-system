import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const tab = readFileSync("src/pages/StandingsTab.tsx", "utf8");
const share = readFileSync("src/lib/share.ts", "utf8");

describe("排名区间文字色守卫", () => {
  it("网页分隔线标签使用 readableTextOn(z.color)", () => {
    expect(tab).toMatch(/import\s*\{[^}]*readableTextOn[^}]*\}\s*from\s*"\.\.\/lib\/contrast"/);
    expect(tab).toMatch(
      /<span\s+className="standings-divider-label"\s+style=\{\{\s*background:\s*z\.color,\s*color:\s*readableTextOn\(z\.color\)\s*\}\}>/,
    );
  });

  it("分享卡 divider 标签使用 readableTextOn(d.color)", () => {
    expect(share).toMatch(/import\s*\{[^}]*readableTextOn[^}]*\}\s*from\s*"\.\/contrast"/);
    expect(share).toMatch(/ctx\.fillStyle = readableTextOn\(d\.color\);/);
  });
});
