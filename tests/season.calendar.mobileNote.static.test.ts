// 赛历移动端只读说明 + 球场口径静态锁（P0-5）。jsdom 不求值媒体查询，「≤900px 才显示」
// 只能在真浏览器里量；这里锁住决定行为的源码事实：说明元素常驻 DOM、display 默认 none、
// ≤900px media query 里打开、打印（按纸张宽度求值媒体查询，A4 竖版 ≈794px 会命中 ≤900px）
// 隐藏；顺带锁两个 mockup 的球场口径——平台没有球场数据源（tour 无 stadium 表、team 表无
// stadium 列、无 fixtures 端点），不写死假球场名、详情表 = 场次/主队/客队/开球档位/状态 五列。
// 判据自检：锚点选不到时直接红（沿用 tests/season.calendar.blockLabel.static.test.ts 口径）。
// mockup 文件被 .gitignore 排除（docs/ 整目录），新 worktree 里可能不存在：
// 缺文件时整组跳过，文件在时断言照旧，不让环境差异把套件打红。
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const MOCKUP_FILES = ["docs/mockups/season-calendar.html", "docs/mockups/season-scheduler.html"];
const hasMockups = MOCKUP_FILES.every((file) => existsSync(file));

const styles = readFileSync("src/styles.css", "utf8");
const view = readFileSync("src/pages/season/CalendarView.tsx", "utf8");
const mocks: Array<[string, string]> = hasMockups
  ? MOCKUP_FILES.map((file) => [file, readFileSync(file, "utf8")])
  : [];

describe.skipIf(!hasMockups)("赛历移动端只读说明 + 球场口径（P0-5）", () => {
  it("说明元素常驻 DOM、文案固定；显隐只由 CSS 控制，不放 matchMedia 开关", () => {
    expect(view).toContain('className="cal-mobile-note"');
    expect(view).toContain("移动端仅查看，编辑请用桌面端");
    expect(styles).toContain(".cal-mobile-note {");
  });

  it("≤900px 才显示：基础规则 display:none，其后第一个 900px media query 里 display:block", () => {
    const note = styles.indexOf(".cal-mobile-note {");
    expect(note).toBeGreaterThan(0);
    const base = styles.slice(note, styles.indexOf("}", note));
    expect(base).toContain("display: none");
    const media = styles.indexOf("@media (max-width: 900px)", note);
    expect(media).toBeGreaterThan(note);
    const open = styles.indexOf("{", media);
    const close = styles.indexOf("}", open);
    // close 是内层规则的闭合括号（slice 排除它），断言到 display: block 即可
    expect(styles.slice(open + 1, close).trim()).toMatch(/^\.cal-mobile-note \{ display: block;$/);
  });

  it("打印隐藏：导出赛历图不出现只读说明（A4 竖版会命中 ≤900px 媒体查询）", () => {
    const print = styles.indexOf("@media print");
    expect(print).toBeGreaterThan(0);
    expect(styles.slice(print)).toContain("body:has(.cal-view) .cal-mobile-note,");
  });

  it("mockup 球场口径：不写死假球场名、无 venue 渲染、详情表头 = 场次/主队/客队/开球档位/状态", () => {
    const fakes = [
      "老特拉福德", "安菲尔德", "酋长球场", "伊蒂哈德", "斯坦福桥", "热刺球场",
      "托特纳姆热刺球场", "温布利", "埃兰路", "圣玛丽球场", "王权球场", "波特曼路",
    ];
    for (const [name, html] of mocks) {
      for (const fake of fakes) {
        expect(html, `${name} 不应再写死球场名：${fake}`).not.toContain(fake);
      }
      expect(html, `${name} 不应再有 venue 渲染`).not.toContain('class="venue"');
      expect(html, `${name} 详情表头应是五列口径`).toContain(
        "<th>场次</th><th>主队</th><th>客队</th><th>开球档位</th><th>状态</th>",
      );
    }
  });
});
