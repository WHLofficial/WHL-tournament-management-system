// 赛历块标签静态锁（T2 评审 medium：「两位轮号 + 两位角标」在单日块里被裁）。jsdom 不算布局，
// 「放不放得下」只能在真浏览器里量；这里锁住决定让位行为的那几条 CSS——折行让位的结构前提、
// 让位顺序（轮号不收缩 / 别名省略号 / 角标不收缩）、窄块紧凑排布及其在源码里的先后顺序（同优先级
// 靠源顺序取胜，写错位置等于没写）、周卡墙列数断点（1101–1279 的两列只限屏幕，不动打印）。
// 判据自检：锚点选不到时直接红，防止扫描在悄悄失焦（沿用 tests/topbar.userMenu.static.test.ts 口径）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync("src/styles.css", "utf8");

const escapeRe = (s: string) => s.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");

/** 行首选择器的全部规则块：正文与在文件里的起始位置（基础规则在前，@container / @media 里的覆盖在后） */
function rules(selector: string): Array<{ body: string; index: number }> {
  const re = new RegExp(`^[ \\t]*${escapeRe(selector)} \\{([^}]*)\\}`, "gm");
  return [...styles.matchAll(re)].map((m) => ({ body: m[1], index: m.index }));
}
/** 基础规则 = 源码里最先出现的那一条（所有 @container / @media 块都排在基础规则之后） */
function base(selector: string): { body: string; index: number } {
  const found = rules(selector);
  expect(found.length, `锚点缺失：${selector}`).toBeGreaterThan(0);
  return found[0];
}
/** from 之后第一个以 query 开头的 @media / @container 块：按花括号配对截到闭合处 */
function atRule(from: number, query: string): { body: string; index: number } {
  const head = styles.indexOf(query, from);
  expect(head, `锚点缺失：${query}`).toBeGreaterThan(0);
  const open = styles.indexOf("{", head);
  let depth = 0;
  for (let i = open; i < styles.length; i++) {
    if (styles[i] === "{") depth++;
    else if (styles[i] === "}" && --depth === 0) return { body: styles.slice(open + 1, i), index: head };
  }
  throw new Error(`${query} 块未闭合`);
}

describe("赛历块标签静态锁（两位轮号 + 两位角标不被裁）", () => {
  it("块是可折行的定高 flex：场次数放不下就整段折到第二行、落在块外被裁掉，不会半截", () => {
    const block = base(".cal-block");
    expect(block.body).toContain("flex-wrap: wrap");
    expect(block.body).toContain("overflow: hidden");
    // 行高 = 内容盒高度（22 − 上下边框 2）：单行正好填满，第二行整行在块外
    expect(block.body).toContain("line-height: 20px");
    // 块本身不留左右内边距（留白下放到 .cal-head / .cal-flag / .cal-meta），窄块才能按容器查询收紧
    expect(block.body).toMatch(/\r?\n\s*padding: 0;/);
    expect(block.body).toContain("container-type: inline-size");
  });

  it("让位顺序：轮号与角标不收缩，别名用省略号让位；左右留白 4px 挂在内容元素上", () => {
    expect(base(".cal-block .cal-round").body).toContain("flex: 0 0 auto");
    const alias = base(".cal-block .cal-alias").body;
    expect(alias).toContain("flex: 0 1 auto");
    expect(alias).toContain("text-overflow: ellipsis");
    const flag = base(".cal-block .cal-flag").body;
    expect(flag).toContain("flex: 0 0 auto");
    expect(flag).toContain("margin-right: 4px");
    expect(base(".cal-block .cal-head").body).toContain("padding-left: 4px");
    expect(base(".cal-block .cal-meta").body).toContain("padding-right: 4px");
    // 单日块兜底：轮号 + 角标仍放不下时轮号让位、角标保住
    const solo = rules(".cal-block .cal-label:not(:has(.cal-alias)) .cal-round");
    expect(solo).toHaveLength(1);
    expect(solo[0].body).toContain("flex: 0 1 auto");
    expect(solo[0].body).toContain("overflow: hidden");
  });

  it("窄块紧凑排布在场，且排在基础规则之后（同优先级靠源顺序取胜）", () => {
    const dense = atRule(0, "@container (max-width: 92px)");
    expect(dense.body).toContain(".cal-block .cal-head { padding-left: 2px; gap: 1px; }");
    expect(dense.body).toContain(".cal-block .cal-label { gap: 1px; }");
    expect(dense.body).toContain(".cal-block .cal-flag { margin-right: 2px; padding: 0 1px; }");
    expect(dense.body).toContain(".cal-block .cal-meta { padding-right: 2px; }");
    // 写在基础规则前面会被同优先级的后者覆盖——实测踩过
    for (const sel of [".cal-block .cal-head", ".cal-block .cal-label", ".cal-block .cal-flag", ".cal-block .cal-meta"]) {
      expect(dense.index, `${sel} 基础规则应在紧凑排布之前`).toBeGreaterThan(base(sel).index);
    }
    // 极窄块（320 宽手机与 A4 横向打印的单日块）：角标去掉内边距，轮号与角标降到 11px
    const tiny = atRule(dense.index, "@container (max-width: 35px)");
    expect(tiny.body).toContain(".cal-block .cal-flag { margin-right: 1px; padding: 0; }");
    expect(tiny.body).toMatch(/\.cal-block \.cal-round,\s*\.cal-block \.cal-flag \{ font-size: 11px; \}/);
    // 带角标的块不显示场次数
    expect(styles).toContain(".cal-block.has-flag .cal-meta { display: none; }");
    // 旧的固定阈值（内容盒 ≤77px 一刀切藏场次数，阈值以上硬挤把轮号挤掉）已废
    expect(styles).not.toContain("@container (max-width: 77px)");
  });

  it("周卡墙列数：≤1100 两周一行（屏幕与打印），1101–1279 仅屏幕两周一行，≥1280 四周一行，≤768 一周一行", () => {
    // 顶栏折叠档位（topbar.nav-mid）也用 (max-width: 1100px)，且排在赛历段之前；
    // 从赛历段起点（.cal-view）开始搜，锚到的是周卡墙自己的媒体块
    const narrow = atRule(styles.indexOf(".cal-view {"), "@media (max-width: 1100px)");
    expect(narrow.body).toContain(".cal-calendar { grid-template-columns: repeat(2, minmax(0, 1fr)); }");
    // 1101–1279 若仍排四列，日列只有 35–41px，两位轮号 + 两位角标物理放不下；只限屏幕——
    // 媒体查询在打印时按纸张宽度求值，不限的话 A4 横向（1046–1122px）导出会从四周一行变成两周一行
    const mid = atRule(narrow.index, "@media screen and (min-width: 1101px) and (max-width: 1279px)");
    expect(mid.body).toContain(".cal-calendar { grid-template-columns: repeat(2, minmax(0, 1fr)); }");
    const oneCol = atRule(mid.index, "@media (max-width: 768px)");
    expect(oneCol.body).toContain(".cal-calendar { grid-template-columns: 1fr; }");
    // 触控档块高 44px：行高同样 = 内容盒高度（44 − 边框 2）
    expect(oneCol.body).toContain(".cal-block { height: 44px; line-height: 42px; }");
  });
});

// —— P0 回归：版心与周导航的几何常量锁（design-season-scheduler-ui.md §10 P0-1/P0-3 实现备注）。
// 这些数字是布局的单一来源：改任何一处都要同步设计稿与实现备注，这里锁的是「在场 + 数值一致」。
describe("赛历版心与周导航静态锁（P0 回归）", () => {
  it("赛历版心 1360：默认容器上限 1360px，:not(.season-wide) 不把宽屏总览一起压小", () => {
    const narrow = base(".container.season-schedule:not(.season-wide)");
    expect(narrow.body).toContain("max-width: 1360px");
  });

  it("宽屏总览版心 1986 = 矩阵最小内容宽 1952（216 赛事列 + 56×31 周）+ 块外框 2 + 容器内边距 32", () => {
    const wide = base(".container.season-schedule.season-wide");
    expect(wide.body).toContain("max-width: 1986px");
  });

  it("31 格周导航没有 min-width：列模板只在 CalendarView.tsx 内联一处（repeat(weeks, minmax(30px,1fr))），宽屏不横滚、窄屏由 .cal-week-nav-scroll 横滚兜底", () => {
    const navs = rules(".cal-week-nav");
    expect(navs.length).toBeGreaterThan(0);
    for (const { body } of navs) {
      // 剥掉注释再断言：注释里留着「min-width: 760px 字面量已删」的历史说明，不能算数
      const noComment = body.replace(/\/\*[\s\S]*?\*\//g, "");
      expect(noComment).not.toContain("min-width");
    }
    // 正向锁：还是 grid + 2px 间隙（防止有人把固定宽度从别处塞回来）
    expect(navs[0].body).toContain("display: grid");
    expect(navs[0].body).toContain("gap: 2px");
    // 单一来源：周数列模板内联在 CalendarView.tsx（内联样式覆盖一切 CSS，写回 CSS 就是死代码）
    const view = readFileSync("src/pages/season/CalendarView.tsx", "utf8");
    expect(view).toContain("repeat(${weeks}, minmax(30px, 1fr))");
  });
});
