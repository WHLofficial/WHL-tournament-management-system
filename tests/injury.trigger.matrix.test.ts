// §9.1 触发矩阵（18 条写路径）：运行时接线测试覆盖关键入口，本文件逐条钉住
// 每个入口仍以对应 trigger 入队伤停 scan（赛程写路径经 enqueueInjuryScanAfterWrite；
// 开球/归档经 enqueueMatchesInjuryScans / enqueueSeasonInjuryScans / enqueueTournamentInjuryScan），
// 防止后续重构把调用删成“看起来还在”的注释。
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
  { row: "#3 生成阶段", file: "schedule", trigger: "schedule_generate", service: "enqueueInjuryScanAfterWrite" },
  { row: "#4 单场新增", file: "schedule", trigger: "schedule_add", service: "enqueueInjuryScanAfterWrite" },
  { row: "#5 批量新增", file: "schedule", trigger: "schedule_bulk", service: "enqueueInjuryScanAfterWrite" },
  { row: "#6 批量增删", file: "schedule", trigger: "schedule_bulk", service: "enqueueInjuryScanAfterWrite" },
  { row: "#7 单场删除", file: "schedule", trigger: "schedule_delete", service: "enqueueInjuryScanAfterWrite" },
  { row: "#8 清空阶段", file: "schedule", trigger: "schedule_clear", service: "enqueueInjuryScanAfterWrite" },
  { row: "#8b 删除阶段", file: "schedule", trigger: "stage_delete", service: "enqueueInjuryScanAfterWrite" },
  { row: "#9 complete-double", file: "schedule", trigger: "complete_double", service: "enqueueInjuryScanAfterWrite" },
  { row: "#10 首轮 slots", file: "schedule", trigger: "bracket_change", service: "enqueueInjuryScanAfterWrite" },
  { row: "#11 挪组", file: "schedule", trigger: "group_move", service: "enqueueInjuryScanAfterWrite" },
  { row: "#12 清空窗口时刻", file: "kickoff", trigger: "kickoff_clear", service: "enqueueMatchesInjuryScans" },
  { row: "#13 窗口排期提交", file: "kickoff", trigger: "kickoff_commit", service: "enqueueMatchesInjuryScans" },
  { row: "#14 单场改期", file: "kickoff", trigger: "kickoff_patch", service: "enqueueMatchesInjuryScans" },
  { row: "#15 窗口回滚", file: "kickoff", trigger: "kickoff_restore", service: "enqueueMatchesInjuryScans" },
  { row: "#16 赛季排期提交", file: "kickoffSeason", trigger: "season_commit", service: "enqueueSeasonInjuryScans" },
  { row: "#17 赛季版本恢复", file: "kickoffSeason", trigger: "restore", service: "enqueueSeasonInjuryScans" },
  { row: "#18 赛事归档", file: "tournaments", trigger: "tournament_archive", service: "enqueueTournamentInjuryScan" },
];

describe("伤停触发矩阵 §9.1", () => {
  it.each(MATRIX)("$row 调用 $service(..., '$trigger')", ({ file, trigger, service }) => {
    const source = ROUTES[file];
    expect(source).toMatch(new RegExp(`${service}\\([\\s\\S]{0,240}["']${trigger}["']`));
  });

  it("publish 与赛程 revision archive 保持空转", () => {
    expect(ROUTES.kickoff).not.toMatch(/enqueueMatchesInjuryScans[\s\S]{0,160}["']publish["']/);
    expect(ROUTES.kickoffSeason).not.toMatch(/enqueue(?:Matches|Season)InjuryScans[\s\S]{0,160}["']publish["']/);
    expect(ROUTES.kickoffSeason).not.toMatch(/enqueue(?:Matches|Season)InjuryScans[\s\S]{0,160}["']archive["']/);
  });

  it("改造过的生产文件不再内联 recalcInjuriesFor*", () => {
    for (const path of [
      "worker/routes/admin/kickoff.ts",
      "worker/routes/admin/kickoffSeason.ts",
      "worker/routes/admin/tournaments.ts",
      "worker/lib/rebuild-guard.ts",
    ]) {
      expect(read(path)).not.toMatch(/recalcInjuriesFor(?:Matches|Stage|Tournament)/);
    }
  });
});
