import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Target = { file: string; tag: "input" | "select" | "textarea"; label: string };

const TARGETS: Target[] = [
  { file: "src/pages/MyTeam.tsx", tag: "input", label: "球队认证码" },
  { file: "src/pages/Accounts.tsx", tag: "input", label: "按昵称或邮箱搜索账号" },
  { file: "src/pages/AuditLog.tsx", tag: "input", label: "账号 ID" },
  { file: "src/pages/AuditLog.tsx", tag: "input", label: "事件类型" },
  { file: "src/pages/AdminTeams.tsx", tag: "input", label: "游戏球队 ID" },
  { file: "src/pages/AdminTeams.tsx", tag: "input", label: "球队名" },
  { file: "src/pages/AdminTeams.tsx", tag: "textarea", label: "批量建队名单" },
  { file: "src/pages/TeamDetail.tsx", tag: "input", label: "队名" },
  { file: "src/components/InjuryRegPanel.tsx", tag: "select", label: "具体伤名" },
  { file: "src/components/InjuryRegPanel.tsx", tag: "input", label: "备注" },
  { file: "src/pages/TournamentManage.tsx", tag: "textarea", label: "批量报名名单" },
  { file: "src/pages/TournamentManage.tsx", tag: "select", label: "从球队库选择球队" },
  { file: "src/pages/MatchesTab.tsx", tag: "input", label: "弃权备注" },
  { file: "src/pages/MatchesTab.tsx", tag: "select", label: "事件类型" },
  { file: "src/pages/MatchesTab.tsx", tag: "select", label: "球员" },
  { file: "src/pages/MatchesTab.tsx", tag: "select", label: "助攻球员" },
  { file: "src/pages/MatchesTab.tsx", tag: "select", label: "助攻方式" },
  { file: "src/pages/MatchesTab.tsx", tag: "select", label: "进球方式" },
  { file: "src/pages/MatchesTab.tsx", tag: "input", label: "事件分钟" },
  { file: "src/pages/ScheduleTab.tsx", tag: "input", label: "阶段名称" },
  { file: "src/pages/ScheduleTab.tsx", tag: "input", label: "跨阶段对阵模板" },
];

// TournamentManage 列表行内的动态 aria-label（模板字符串原文，每项在源文件中精确出现 1 次）
const DYNAMIC_TARGETS: { file: string; needle: string }[] = [
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 个排名段名称`}" },
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 个排名段起始名次`}" },
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 个排名段结束名次`}" },
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 个排名段颜色`}" },
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 个排名段适用范围`}" },
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 条扣分分数`}" },
  { file: "src/pages/TournamentManage.tsx", needle: "aria-label={`第 ${i + 1} 条扣分适用阶段`}" },
];

describe("A7 表单控件程序化标签", () => {
  it("28 个无标签控件（21 固定 + 7 动态）都以 aria-label 标注", () => {
    expect(TARGETS).toHaveLength(21);
    for (const { file, tag, label } of TARGETS) {
      const src = readFileSync(file, "utf8");
      const needle = `<${tag} aria-label="${label}"`;
      expect(src.split(needle).length - 1, `${file}: ${label}`).toBe(1);
    }
    expect(DYNAMIC_TARGETS).toHaveLength(7);
    for (const { file, needle } of DYNAMIC_TARGETS) {
      const src = readFileSync(file, "utf8");
      expect(src.split(needle).length - 1, `${file}: ${needle}`).toBe(1);
    }
  });
});
