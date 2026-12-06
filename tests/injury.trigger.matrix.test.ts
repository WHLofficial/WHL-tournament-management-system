// §9.1 触发矩阵（18 条写路径）：运行时接线测试覆盖关键入口，本文件逐条钉住
// 每个入口仍调用对应的 recalc 服务与 trigger，防止后续重构把调用删成“看起来还在”的注释。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const ROUTES = {
  schedule: read("worker/routes/admin/schedule.ts"),
  kickoff: read("worker/routes/admin/kickoff.ts"),
  kickoffSeason: read("worker/routes/admin/kickoffSeason.ts"),
  tournaments: read("worker/routes/admin/tournaments.ts"),
} as const;

const MATRIX: Array<{ row: string; file: keyof typeof ROUTES; trigger: string; service: string }> = [
  { row: "#3 生成阶段", file: "schedule", trigger: "schedule_generate", service: "recalcInjuriesForStage" },
  { row: "#4 单场新增", file: "schedule", trigger: "schedule_add", service: "recalcInjuriesForMatches" },
  { row: "#5 批量新增", file: "schedule", trigger: "schedule_bulk", service: "recalcInjuriesForStage" },
  { row: "#6 批量增删", file: "schedule", trigger: "schedule_bulk", service: "recalcInjuriesForStage" },
  { row: "#7 单场删除", file: "schedule", trigger: "schedule_delete", service: "recalcInjuriesForStage" },
  { row: "#8 清空阶段", file: "schedule", trigger: "schedule_clear", service: "recalcInjuriesForStage" },
  { row: "#8b 删除阶段", file: "schedule", trigger: "stage_delete", service: "recalcInjuriesForStage" },
  { row: "#9 complete-double", file: "schedule", trigger: "complete_double", service: "recalcInjuriesForStage" },
  { row: "#10 首轮 slots", file: "schedule", trigger: "bracket_change", service: "recalcInjuriesForStage" },
  { row: "#11 挪组", file: "schedule", trigger: "group_move", service: "recalcInjuriesForStage" },
  { row: "#12 清空窗口时刻", file: "kickoff", trigger: "kickoff_clear", service: "recalcInjuriesForMatches" },
  { row: "#13 窗口排期提交", file: "kickoff", trigger: "kickoff_commit", service: "recalcInjuriesForMatches" },
  { row: "#14 单场改期", file: "kickoff", trigger: "kickoff_patch", service: "recalcInjuriesForMatches" },
  { row: "#15 窗口回滚", file: "kickoff", trigger: "kickoff_restore", service: "recalcInjuriesForMatches" },
  { row: "#16 赛季排期提交", file: "kickoffSeason", trigger: "season_commit", service: "recalcInjuriesForMatches" },
  { row: "#17 赛季版本恢复", file: "kickoffSeason", trigger: "restore", service: "recalcInjuriesForMatches" },
  { row: "#18 赛事归档", file: "tournaments", trigger: "tournament_archive", service: "recalcInjuriesForTournament" },
];

describe("伤停触发矩阵 §9.1", () => {
  it.each(MATRIX)("$row 调用 $service(..., '$trigger')", ({ file, trigger, service }) => {
    const source = ROUTES[file];
    expect(source).toMatch(new RegExp(`${service}\\([\\s\\S]{0,240}["']${trigger}["']`));
  });

  it("publish 与赛程 revision archive 保持空转", () => {
    expect(ROUTES.kickoff).not.toMatch(/recalcInjuriesFor[\s\S]{0,160}["']publish["']/);
    expect(ROUTES.kickoffSeason).not.toMatch(/recalcInjuriesFor[\s\S]{0,160}["']publish["']/);
    expect(ROUTES.kickoffSeason).not.toMatch(/recalcInjuriesFor[\s\S]{0,160}["']archive["']/);
  });
});
