// 排名走势懒加载静态锁：Recharts 不能被静态打进主入口 chunk。
// StatsDashboard / SeasonRail 只能通过 React.lazy(() => import(...)) 动态加载 RankTrendChart，
// 并用 Suspense fallback 占位（预留图表高度防布局跳动）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const statsDashboard = readFileSync("src/components/StatsDashboard.tsx", "utf8");
const seasonRail = readFileSync("src/pages/myteam/SeasonRail.tsx", "utf8");
const chart = readFileSync("src/components/RankTrendChart.tsx", "utf8");
const styles = readFileSync("src/styles.css", "utf8");

function expectLazyRankTrendImport(src: string, importPath: string) {
  // 不允许静态默认导入把 RankTrendChart -> recharts 拖进主入口
  expect(src).not.toMatch(
    new RegExp(`^import\\s+RankTrendChart\\s+from\\s+["']${importPath}["']`, "m"),
  );
  // 必须用 React.lazy 动态 import，并引入 lazy/Suspense
  const escaped = importPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(src).toMatch(
    new RegExp(`lazy\\(\\s*\\(\\)\\s*=>\\s*import\\(\\s*["']${escaped}["']\\s*\\)\\s*\\)`),
  );
  expect(src).toMatch(/import\s*\{[^}]*\blazy\b[^}]*\}\s*from\s*["']react["']/);
  expect(src).toMatch(/import\s*\{[^}]*\bSuspense\b[^}]*\}\s*from\s*["']react["']/);
  expect(src).toContain("<Suspense");
  expect(src).toContain("fallback=");
  expect(src).toContain("rank-trend-lazy");
}

describe("排名走势懒加载静态锁", () => {
  it("StatsDashboard 动态加载 RankTrendChart，fallback 预留多队图高度 236px", () => {
    expectLazyRankTrendImport(statsDashboard, "./RankTrendChart");
    expect(statsDashboard).toContain("rank-trend-lazy-plot");
    expect(statsDashboard).toContain("style={{ height: 236 }}");
    // 高度与 RankTrendChart 多队默认绘图高度一致，替换时不跳动
    expect(chart).toContain("height ?? (mode === \"single\" ? 180 : 236)");
  });

  it("SeasonRail 动态加载 RankTrendChart，fallback 预留单队图高度 176px", () => {
    expectLazyRankTrendImport(seasonRail, "../../components/RankTrendChart");
    expect(seasonRail).toContain("rank-trend-lazy-plot");
    expect(seasonRail).toContain("style={{ height: 176 }}");
    // 与 SeasonRail 传给 RankTrendChart 的 height 一致，替换时不跳动
    expect(seasonRail).toContain("height={176}");
  });

  it("占位样式预留绘图区并尊重减少动画偏好", () => {
    expect(styles).toContain(".rank-trend-lazy-plot {");
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });
});
