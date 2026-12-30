import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function collectTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectTsx(full));
    else if (entry.endsWith(".tsx")) out.push(full.split(path.sep).join("/"));
  }
  return out;
}

function read(file: string): string {
  return readFileSync(file, "utf8");
}

function count(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}

const TSX_FILES = collectTsx("src");
const MODAL_FILE = "src/components/Modal.tsx";

// 只统计属性声明位置的 role="dialog"（排除 BoardView 里只读的
// `document.querySelector('[role="dialog"]')` 选择器字符串）。
const ROLE_DIALOG_DECL = /(?<![\[\w-])role\s*=\s*\{?\s*["']dialog["']/g;

const MODAL_USE_COUNTS: Record<string, number> = {
  "src/components/ShareDialog.tsx": 1,
  "src/components/Credits.tsx": 1,
  "src/components/AssignSheet.tsx": 1,
  "src/components/QualifierPlacementDialog.tsx": 1,
  "src/components/injury/InjuryEventPicker.tsx": 1,
  "src/components/injury/InjuryRecalcDialog.tsx": 1,
  "src/components/injury/InjuryDrawer.tsx": 1,
  "src/pages/season/CalendarEditor.tsx": 1,
  "src/pages/season/SeasonRulesDrawer.tsx": 1,
  // 5 个条件弹层（confirm/issues/legacy/versions/plans）+ 窄屏 seg-drawer
  "src/pages/season/SeasonSchedulePage.tsx": 6,
  "src/pages/season/BoardView.tsx": 4,
  // 反馈底座确认框（alertdialog）；Task 6 移除 SeasonSchedulePage 自定义 confirm 后总数回到 19
  "src/components/FeedbackProvider.tsx": 1,
};

describe("Modal 唯一入口静态守卫", () => {
  it("role=dialog、aria-modal、createPortal 只出现在 src/components/Modal.tsx", () => {
    const offenders: string[] = [];
    for (const file of TSX_FILES) {
      if (file === MODAL_FILE) continue;
      const src = read(file);
      const hits =
        count(src, ROLE_DIALOG_DECL) +
        count(src, /\baria-modal\b/g) +
        count(src, /\bcreatePortal\b/g);
      if (hits > 0) offenders.push(`${file}:${hits}`);
    }
    expect(offenders).toEqual([]);
    expect(TSX_FILES).toContain(MODAL_FILE);
    const modal = read(MODAL_FILE);
    expect(modal).toMatch(/createPortal\s*\(/);
    expect(modal).toMatch(/aria-modal="true"/);
    expect(modal).toMatch(/role\s*=\s*"dialog",/);
    expect(modal).toMatch(/role=\{role\}/);
  });

  it("12 个迁移文件仍经统一 Modal 渲染，共 20 处（含 FeedbackProvider 的 alertdialog）", () => {
    let total = 0;
    for (const [file, expected] of Object.entries(MODAL_USE_COUNTS)) {
      const actual = count(read(file), /<Modal\b/g);
      expect(actual, file).toBe(expected);
      total += actual;
    }
    expect(total).toBe(20);
    const modalFiles = TSX_FILES.filter((file) => file !== MODAL_FILE && /<Modal\b/.test(read(file))).sort();
    expect(modalFiles).toEqual(Object.keys(MODAL_USE_COUNTS).sort());
  });

  it("队徽/分享卡/排名标签复用统一取色与可读文字色", () => {
    const logo = read("src/components/TeamLogo.tsx");
    expect(logo).not.toMatch(/const\s+PALETTE\b/);
    expect(logo).not.toMatch(/function\s+colorOf\b/);
    expect(logo).toMatch(/import\s*\{[^}]*\bteamLogoColorOf\b[^}]*\}\s*from\s*"\.\.\/lib\/teamLogoColors"/);

    const share = read("src/lib/share.ts");
    expect(share).not.toMatch(/const\s+PALETTE\b/);
    expect(share).not.toMatch(/function\s+colorOf\b/);
    expect(share).toMatch(/\bteamLogoColorOf\b/);
    expect(share).toMatch(/\breadableTextOn\b/);

    const standings = read("src/pages/StandingsTab.tsx");
    expect(standings).toMatch(/\breadableTextOn\b/);
  });

  it("styles.css 的 .standings-divider-label 不再有病死 fallback 文字色", () => {
    const css = read("src/styles.css");
    const m = css.match(/\.standings-divider-label\s*\{([^}]*)\}/);
    expect(m, "missing .standings-divider-label rule").toBeTruthy();
    expect(m![1]).not.toMatch(/(?<![-\w])color\s*:/);
  });
});
