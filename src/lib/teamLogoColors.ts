// 无队徽兜底色板（球场记分牌色系）：按队名 hash 稳定取色，白字对比度全部 ≥4.5。
// 原来的 #e8590c / #e64980 / #f08c00 白字不达标，替换为同色相更暗的 #b84306 / #b82f62 / #a84b00。
export const TEAM_LOGO_COLORS = [
  "#0e7a46",
  "#b84306",
  "#1971c2",
  "#9c36b5",
  "#b82f62",
  "#a84b00",
] as const;

export function teamLogoColorOf(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) | 0;
  return TEAM_LOGO_COLORS[Math.abs(h) % TEAM_LOGO_COLORS.length];
}
