export const APP_TITLE = "WHL 赛事系统";

// 精确路径 -> 页面中文标题；动态段（带 :id 等）在下方用正则匹配
const EXACT_LABELS: ReadonlyMap<string, string> = new Map([
  ["/", "首页"],
  ["/tactics", "战术板"],
  ["/tactics/assignments", "定位球编排"],
  ["/weekly", "周报"],
  ["/news", "新闻"],
  ["/my-team", "我的球队"],
  ["/login", "登录"],
  ["/register", "注册"],
  ["/admin", "赛事管理"],
  ["/admin/teams", "球队库"],
  ["/admin/codes", "注册码"],
  ["/admin/injuries", "伤停管理"],
  ["/admin/seasons", "赛季排期"],
  ["/admin/accounts", "账号管理"],
  ["/admin/audit", "审计日志"],
  ["/password", "修改密码"],
]);

// 动态段正则：顺序上具体路径优先，避免 /t/12/match/34 被 /t/:id 先截走
const PATTERN_LABELS: readonly [RegExp, string][] = [
  [/^\/t\/[^/]+\/match\/[^/]+$/, "比赛详情"],
  [/^\/t\/[^/]+$/, "赛事详情"],
  [/^\/report\/[^/]+$/, "比赛战报"],
  [/^\/recap\/[^/]+\/[^/]+\/[^/]+$/, "赛季回顾"],
  [/^\/admin\/teams\/[^/]+$/, "球队详情"],
  [/^\/admin\/seasons\/[^/]+\/schedule$/, "赛季排期"],
  [/^\/admin\/t\/[^/]+$/, "赛事管理"],
];

export function titleForPath(pathname: string): string {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const label =
    EXACT_LABELS.get(p) ?? PATTERN_LABELS.find(([re]) => re.test(p))?.[1] ?? "页面不存在";
  return `${label} · ${APP_TITLE}`;
}
