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

// 仅匹配 JSX 开标签 <Modal ...> / <Modal> / <Modal/>，避免泛型里的 <ModalCallbacks> 之类误命中。
const MODAL_TAG = /<Modal(?=[\s/>])/;
const MODAL_TAG_GLOBAL = /<Modal(?=[\s/>])/g;

// 只统计属性声明位置的 role="dialog" / role={'dialog'}（排除 BoardView 里
// `document.querySelector('[role="dialog"]')` 这类只读选择器，也排除 FeedbackProvider 的 alertdialog）。
const ROLE_DIALOG_DECLS = [
  /(?<![\[\w-])role\s*=\s*"dialog"/g,
  /(?<![\[\w-])role\s*=\s*'dialog'/g,
  /(?<![\[\w-])role\s*=\s*\{\s*["'`]dialog["'`]\s*\}/g,
];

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
  // 4 个信息弹层（issues/legacy/versions/plans）+ 窄屏 seg-drawer；confirm 已迁入 FeedbackProvider
  "src/pages/season/SeasonSchedulePage.tsx": 5,
  "src/pages/season/BoardView.tsx": 4,
  // 反馈底座确认框（alertdialog）
  "src/components/FeedbackProvider.tsx": 1,
};

describe("Modal 唯一入口静态守卫", () => {
  it("role=dialog 声明、aria-modal、createPortal 只出现在 src/components/Modal.tsx（FeedbackProvider 的 alertdialog 除外）", () => {
    const offenders: string[] = [];
    for (const file of TSX_FILES) {
      if (file === MODAL_FILE) continue;
      const src = read(file);
      const roleDialogHits = ROLE_DIALOG_DECLS.reduce((sum, pattern) => sum + count(src, pattern), 0);
      const hits =
        roleDialogHits + count(src, /\baria-modal\b/g) + count(src, /\bcreatePortal\b/g);
      if (hits > 0) offenders.push(`${file}:${hits}`);
    }
    expect(offenders).toEqual([]);
    expect(TSX_FILES).toContain(MODAL_FILE);

    const modal = read(MODAL_FILE);
    // 必要结构断言：Portal、aria-modal、role 透传到面板（不再钉死无关格式/默认值写法）
    expect(modal).toMatch(/createPortal\s*\(/);
    expect(modal).toMatch(/aria-modal="true"/);
    expect(modal).toMatch(/role=\{role\}/);
  });

  it("FeedbackProvider 通过 Modal 声明 alertdialog，而不是自建 dialog", () => {
    const feedback = read("src/components/FeedbackProvider.tsx");
    expect(feedback).toMatch(MODAL_TAG);
    expect(feedback).toMatch(/(?<![\[\w-])role\s*=\s*"alertdialog"/);
    expect(feedback).not.toMatch(/(?<![\[\w-])role\s*=\s*(?:"dialog"|'dialog')/);
  });

  it("12 个迁移文件仍经统一 Modal 渲染，共 19 处（含 FeedbackProvider 的 alertdialog）", () => {
    let total = 0;
    for (const [file, expected] of Object.entries(MODAL_USE_COUNTS)) {
      const actual = count(read(file), MODAL_TAG_GLOBAL);
      expect(actual, file).toBe(expected);
      total += actual;
    }
    expect(total).toBe(19);
    const modalFiles = TSX_FILES.filter((file) => file !== MODAL_FILE && MODAL_TAG.test(read(file))).sort();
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
