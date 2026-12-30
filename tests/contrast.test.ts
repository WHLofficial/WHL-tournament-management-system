import { describe, expect, it } from "vitest";
import { contrastRatio, readableTextOn } from "../src/lib/contrast";
import { TEAM_LOGO_COLORS, teamLogoColorOf } from "../src/lib/teamLogoColors";
import { ZONE_PRESET_COLORS } from "../shared/rankZones";

describe("contrast helper", () => {
  it("黑白端点为 21:1 且对称", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 1);
    expect(contrastRatio("#b91c1c", "#f4f6f3")).toBeGreaterThanOrEqual(4.5);
  });

  it("非法 hex 容错返回 1，3 位 hex 展开后同样计算且对称", () => {
    expect(contrastRatio("#xyz", "#fff")).toBe(1);
    expect(contrastRatio("#12", "#ffffff")).toBe(1);
    expect(contrastRatio("", "#fff")).toBe(1);
    expect(contrastRatio("#fff", "#000")).toBeCloseTo(21, 1);
    expect(contrastRatio("#fff", "#000")).toBeCloseTo(contrastRatio("#000", "#fff"), 5);
    expect(readableTextOn("#zzz")).toBe("#ffffff");
  });

  it("readableTextOn 在白/黑底与已知亮暗色上选可读文字色", () => {
    expect(readableTextOn("#ffffff")).toBe("#000000");
    expect(readableTextOn("#000000")).toBe("#ffffff");
    expect(readableTextOn("#16a34a")).toBe("#000000");
    expect(readableTextOn("#dc2626")).toBe("#ffffff");
    expect(readableTextOn("not-a-color")).toBe("#ffffff");
  });

  it("管理员 8 个预设区间色配 readableTextOn 后都 ≥4.5", () => {
    for (const c of ZONE_PRESET_COLORS) {
      expect(contrastRatio(readableTextOn(c), c), c).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("teamLogoColors", () => {
  it("6 个队徽色板槽位全部唯一且白字对比度 ≥4.5", () => {
    expect(new Set(TEAM_LOGO_COLORS).size).toBe(6);
    for (const c of TEAM_LOGO_COLORS) {
      expect(contrastRatio(c, "#ffffff"), c).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("teamLogoColorOf 保持确定性且落在色板内", () => {
    expect(teamLogoColorOf("甲队")).toBe(teamLogoColorOf("甲队"));
    expect(TEAM_LOGO_COLORS).toContain(teamLogoColorOf("甲队"));
    expect(TEAM_LOGO_COLORS).toContain(teamLogoColorOf("乙队"));
  });

  it("teamLogoColorOf 固定映射（hash 算法回归）", () => {
    expect(teamLogoColorOf("A")).toBe("#a84b00");
    expect(teamLogoColorOf("球队一")).toBe("#0e7a46");
    expect(teamLogoColorOf("WHL")).toBe("#b84306");
  });
});
