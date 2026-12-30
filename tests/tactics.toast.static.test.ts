// 伤停页与战术页的页面级本地 toast 已收编进全局反馈层（src/lib/feedback）：
// 源码不再保留 .injury-toast / .tac-toast、本地 toast state / timer，统一走 toast()。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const tactics = readFileSync("src/pages/Tactics.tsx", "utf8");
const adminInjuries = readFileSync("src/pages/AdminInjuries.tsx", "utf8");
const styles = readFileSync("src/styles.css", "utf8");

describe("伤停与战术页 toast 收编入全局反馈层", () => {
  it("Tactics 删除本地 toast 状态 / timer / JSX，改用 feedback 的 toast()", () => {
    expect(tactics).toContain('import { toast } from "../lib/feedback";');
    expect(tactics).toMatch(/\btoast\(/);
    expect(tactics).not.toContain("tac-toast");
    expect(tactics).not.toContain("setToast");
    expect(tactics).not.toContain("toastTimer");
    expect(tactics).not.toContain("showToast");
  });

  it("AdminInjuries 删除本地 toast 状态 / timer / JSX，改用 feedback 的 toast()", () => {
    expect(adminInjuries).toContain('import { toast } from "../lib/feedback";');
    expect(adminInjuries).toMatch(/\btoast\(/);
    expect(adminInjuries).not.toContain("injury-toast");
    expect(adminInjuries).not.toContain("setToast");
  });

  it("样式表删除 .tac-toast 与 .injury-toast 规则（含窄屏覆盖）", () => {
    expect(styles).not.toMatch(/\.tac-toast\b/);
    expect(styles).not.toMatch(/\.injury-toast\b/);
  });
});
