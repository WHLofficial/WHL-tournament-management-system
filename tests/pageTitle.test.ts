import { describe, expect, it } from "vitest";
import { APP_TITLE, titleForPath } from "../src/lib/pageTitle";

const cases: [string, string][] = [
  ["/", "首页"],
  ["/t/12", "赛事详情"],
  ["/t/12/match/34", "比赛详情"],
  ["/tactics", "战术板"],
  ["/tactics/assignments", "定位球编排"],
  ["/report/9", "比赛战报"],
  ["/weekly", "周报"],
  ["/recap/1/2/3", "赛季回顾"],
  ["/news", "新闻"],
  ["/my-team", "我的球队"],
  ["/login", "登录"],
  ["/register", "注册"],
  ["/admin", "赛事管理"],
  ["/admin/t/7", "赛事管理"],
  ["/admin/teams", "球队库"],
  ["/admin/teams/5", "球队详情"],
  ["/admin/codes", "注册码"],
  ["/admin/injuries", "伤停管理"],
  ["/admin/seasons", "赛季排期"],
  ["/admin/seasons/3/schedule", "赛季排期"],
  ["/admin/accounts", "账号管理"],
  ["/admin/audit", "审计日志"],
  ["/password", "修改密码"],
];

describe("titleForPath", () => {
  it("所有路由都有可辨识的中文标题", () => {
    expect(APP_TITLE).toBe("WHL 赛事系统");
    for (const [path, label] of cases) {
      expect(titleForPath(path)).toBe(`${label} · ${APP_TITLE}`);
    }
  });
  it("未知路径给 404 标题，尾部斜杠归一", () => {
    expect(titleForPath("/no-such-page-xyz")).toBe(`页面不存在 · ${APP_TITLE}`);
    expect(titleForPath("/my-team/")).toBe(`我的球队 · ${APP_TITLE}`);
  });
});
