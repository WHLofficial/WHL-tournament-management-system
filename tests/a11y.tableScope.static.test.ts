import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith(".tsx") ? [full] : [];
  });
}

const TSX_FILES = walk("src");

// M4 表头语义：<th> 开标签（可能跨多行）必须带合法 scope。
// 采用 HTML 允许的四种取值：col/row/colgroup/rowgroup（分组头 RosterTable 已用 colgroup）。
const TH_TAGS = TSX_FILES.flatMap((file) => {
  const src = readFileSync(file, "utf8");
  return [...src.matchAll(/<th\b[^>]*>/gs)].map((m) => ({ file, tag: m[0] }));
});

describe("M4 表头语义（静态扫描）", () => {
  it("src 下所有 <th> 开标签均带 scope", () => {
    expect(TH_TAGS.length).toBeGreaterThan(100);
    for (const { file, tag } of TH_TAGS) {
      expect(tag, file).toMatch(/\bscope="(col|row|colgroup|rowgroup)"/);
    }
  });

  it("所有 <thead> 内的列头都是 scope=\"col\"", () => {
    const headerTags = TSX_FILES.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/<thead\b[^>]*>[\s\S]*?<\/thead>/g)].flatMap((block) =>
        [...block[0].matchAll(/<th\b[^>]*>/gs)].map((m) => ({ file, tag: m[0] })),
      ),
    );
    expect(headerTags.length).toBeGreaterThan(80);
    for (const { file, tag } of headerTags) {
      expect(tag, file).toContain('scope="col"');
    }
  });

  it("积分榜队名单元格是行头 th[scope=row]，不再使用 td.team-col", () => {
    const tab = readFileSync("src/pages/StandingsTab.tsx", "utf8");
    expect(tab).not.toMatch(/<td\b[^>]*className="team-col"/);
    const rowHeads = tab.match(/<th\b[^>]*scope="row"[^>]*className="team-col"[^>]*>/g) ?? [];
    expect(rowHeads).toHaveLength(2);
    const cells = [...tab.matchAll(/<th\b[^>]*scope="row"[^>]*className="team-col"[^>]*>([\s\S]*?)<\/th>/g)];
    expect(cells).toHaveLength(2);
    for (const [, inner] of cells) {
      expect(inner).toContain("<TeamLogo");
      expect(inner).toContain("r.teamName");
    }
  });

  it("积分榜行头重置 th 默认样式，视觉与旧 td.team-col 一致", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const rule = css.match(/\.standings-table\s+tbody\s+th\.team-col\s*\{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule![0]).toMatch(/\bcolor:\s*inherit/);
    expect(rule![0]).toMatch(/\bfont-weight:\s*inherit/);
    expect(rule![0]).toMatch(/\bbackground:\s*transparent/);
  });
});
