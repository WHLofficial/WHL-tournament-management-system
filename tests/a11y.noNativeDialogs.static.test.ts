import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// 静态守卫：全站业务代码不得再直接调用浏览器原生 alert/confirm/prompt，
// 统一走 src/lib/feedback.ts（Toast / Confirm）。反馈桥本身也不能退回原生弹窗。

function collectSource(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectSource(full));
    else if (/\.(?:ts|tsx)$/.test(entry)) out.push(full.split(path.sep).join("/"));
  }
  return out.sort();
}

/** 去掉 // 行注释与 /* *\/ 块注释，同时跳过字符串字面量，避免注释/字符串里的 // 被误剥离。 */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const NATIVE_DIALOG_PATTERNS: RegExp[] = [
  /\bwindow\s*\.\s*(?:alert|confirm|prompt)\s*\(/g,
  /\bglobalThis\s*\.\s*(?:alert|confirm|prompt)\s*\(/g,
  // 裸全局调用（排除对象方法调用，如 foo.confirm(）
  /(?<![\w$.])(?:alert|confirm|prompt)\s*\(/g,
];

function findNativeDialogCalls(source: string): string[] {
  const code = stripComments(source);
  const hits: string[] = [];
  for (const pattern of NATIVE_DIALOG_PATTERNS) {
    hits.push(...(code.match(pattern) ?? []));
  }
  return hits;
}

const SOURCE_FILES = collectSource("src");

describe("无原生弹窗静态守卫", () => {
  it("src 下不再有 window.alert( / window.confirm(（及裸 alert/confirm/prompt）调用", () => {
    const offenders: string[] = [];
    for (const file of SOURCE_FILES) {
      const hits = findNativeDialogCalls(readFileSync(file, "utf8"));
      if (hits.length > 0) offenders.push(`${file}: ${hits.join(", ")}`);
    }
    expect(offenders).toEqual([]);
    // 确认扫描确实覆盖了反馈桥与页面代码
    expect(SOURCE_FILES).toContain("src/lib/feedback.ts");
    expect(SOURCE_FILES).toContain("src/components/FeedbackProvider.tsx");
  });

  it("src/lib/feedback.ts 不含 window.confirm / window.alert（无宿主时静默降级）", () => {
    const source = stripComments(readFileSync("src/lib/feedback.ts", "utf8"));
    expect(source).not.toMatch(/\bwindow\s*\.\s*(?:alert|confirm)\b/);
    expect(findNativeDialogCalls(source)).toEqual([]);
    expect(source).toMatch(/registerFeedbackHost/);
    expect(source).toMatch(/openConfirm/);
  });

  it("扫描器忽略注释中的字样，且能识别真实调用（自检）", () => {
    expect(findNativeDialogCalls('// window.confirm("x")\nexport const a = 1;')).toEqual([]);
    expect(findNativeDialogCalls('/* window.alert("x") */\nexport const a = 1;')).toEqual([]);
    expect(findNativeDialogCalls('export const url = "https://example.com"; // window.alert("x")')).toEqual([]);
    expect(findNativeDialogCalls('export function f() { return window.confirm("继续？"); }')).toHaveLength(1);
    expect(findNativeDialogCalls('export function g() { window.alert("完成"); }')).toHaveLength(1);
    expect(findNativeDialogCalls('export function h() { confirm("裸调用"); }')).toHaveLength(1);
    expect(findNativeDialogCalls("export const obj = { confirm: () => true }; obj.confirm('方法调用不算');")).toEqual([]);
  });
});
