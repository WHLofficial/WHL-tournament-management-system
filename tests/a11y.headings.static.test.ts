import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type PageCase = {
  route: string;
  file: string;
  h1: RegExp;
  oldH2: RegExp;
};

// 设计 §3.1：逐页改动后每个路由页面都要有页面级 h1，且旧 h2 标题不再保留。
// Login/Register 共用 AuthForm（ui.tsx），单独在下方断言。
const PAGES: PageCase[] = [
  {
    route: "/t/:id/match/:mid",
    file: "src/pages/PublicMatchDetail.tsx",
    h1: /<h1 className="md-title">/,
    oldH2: /<h2 className="md-title">/,
  },
  {
    route: "/news",
    file: "src/pages/NewsPage.tsx",
    h1: /<h1>快讯档案<\/h1>/,
    oldH2: /<h2>\s*快讯档案\s*<\/h2>/,
  },
  {
    route: "/weekly",
    file: "src/pages/WeeklyPage.tsx",
    h1: /<h1>WHL 周报<\/h1>/,
    oldH2: /<h2>\s*WHL 周报\s*<\/h2>/,
  },
  {
    route: "/password",
    file: "src/pages/ChangePassword.tsx",
    h1: /<h1>改密码<\/h1>/,
    oldH2: /<h2>\s*改密码\s*<\/h2>/,
  },
  {
    route: "/admin",
    file: "src/pages/AdminTournaments.tsx",
    h1: /<h1>赛事管理<\/h1>/,
    oldH2: /<h2>\s*赛事管理\s*<\/h2>/,
  },
  {
    route: "/admin/t/:id",
    file: "src/pages/TournamentManage.tsx",
    h1: /<h1>\s*\{t\.name\} <span className=\{`status-badge/,
    oldH2: /<h2>\s*\{t\.name\} <span className=\{`status-badge/,
  },
  {
    route: "/admin/teams",
    file: "src/pages/AdminTeams.tsx",
    h1: /<h1>球队库<\/h1>/,
    oldH2: /<h2>\s*球队库\s*<\/h2>/,
  },
  {
    route: "/admin/teams/:id",
    file: "src/pages/TeamDetail.tsx",
    h1: /<h1>\{data\.team\.name\}<\/h1>/,
    oldH2: /<h2>\s*\{data\.team\.name\}\s*<\/h2>/,
  },
  {
    route: "/admin/codes",
    file: "src/pages/AdminCodes.tsx",
    h1: /<h1>注册码<\/h1>/,
    oldH2: /<h2>\s*注册码\s*<\/h2>/,
  },
  {
    route: "/admin/accounts",
    file: "src/pages/Accounts.tsx",
    h1: /<h1>账号管理<\/h1>/,
    oldH2: /<h2>\s*账号管理\s*<\/h2>/,
  },
  {
    route: "/admin/audit",
    file: "src/pages/AuditLog.tsx",
    h1: /<h1>审计日志<\/h1>/,
    oldH2: /<h2>\s*审计日志\s*<\/h2>/,
  },
];

describe("M3 标题层级：页面主标题", () => {
  it.each(PAGES.map((p) => [p.route, p.file, p.h1, p.oldH2] as const))(
    "%s（%s）有页面级 h1 且旧 h2 已移除",
    (_route, file, h1, oldH2) => {
      const src = readFileSync(file, "utf8");
      expect(src, file).toMatch(h1);
      expect(src, file).not.toMatch(oldH2);
    },
  );

  it("ChangePassword 的两个分支都把标题改为 h1", () => {
    const src = readFileSync("src/pages/ChangePassword.tsx", "utf8");
    expect(src.match(/<h1>改密码<\/h1>/g)).toHaveLength(2);
  });

  it("Login/Register 通过 AuthForm 渲染 h1 标题", () => {
    const ui = readFileSync("src/components/ui.tsx", "utf8");
    expect(ui).toContain("<h1>{title}</h1>");
    expect(ui).not.toContain("<h2>{title}</h2>");
    const login = readFileSync("src/pages/Login.tsx", "utf8");
    expect(login).toContain("<AuthForm");
    expect(login).toContain('title="登录"');
    const register = readFileSync("src/pages/Register.tsx", "utf8");
    expect(register).toContain("<AuthForm");
    expect(register).toContain('title="注册"');
  });

  it("/admin/seasons 入口 SeasonScheduleEntry 有 <h1>赛季排期</h1> 且在加载/错误提示之前", () => {
    const src = readFileSync("src/pages/season/SeasonSchedulePage.tsx", "utf8");
    const start = src.indexOf("export function SeasonScheduleEntry()");
    const end = src.indexOf("export function SeasonSchedulePage()");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const entry = src.slice(start, end);
    const h1At = entry.indexOf("<h1>赛季排期</h1>");
    const statusAt = entry.indexOf('<p className="muted">');
    expect(h1At).toBeGreaterThan(-1);
    expect(statusAt).toBeGreaterThan(h1At);
  });
});

describe("M3 标题层级：MyTeam 子树 h3→h2", () => {
  const MYTEAM_FILES = [
    "src/pages/MyTeam.tsx",
    "src/pages/myteam/NextMatchCard.tsx",
    "src/pages/myteam/AbsencePanel.tsx",
    "src/pages/myteam/RosterTable.tsx",
    "src/pages/myteam/SeasonRail.tsx",
  ];

  it.each(MYTEAM_FILES)("%s 不再用 h3 作章节标题", (file) => {
    const src = readFileSync(file, "utf8");
    expect(src, file).not.toMatch(/<h3\b/);
  });

  it("MyTeam 观众账号 / 绑定球队提示仍保留文案并改用 h2", () => {
    const src = readFileSync("src/pages/MyTeam.tsx", "utf8");
    expect(src).toMatch(/<h2[^>]*>观众账号<\/h2>/);
    expect(src).toMatch(/<h2[^>]*>绑定球队<\/h2>/);
  });

  it.each([
    ["src/pages/myteam/NextMatchCard.tsx", "mt-next-title"],
    ["src/pages/myteam/AbsencePanel.tsx", "absence-panel-title"],
    ["src/pages/myteam/RosterTable.tsx", "mt-roster-title"],
    ["src/pages/myteam/SeasonRail.tsx", "mt-season-title"],
    ["src/pages/myteam/SeasonRail.tsx", "mt-form-title"],
  ] as const)("%s 区块标题为 h2 且 %s 的 aria-labelledby 引用仍有效", (file, id) => {
    const src = readFileSync(file, "utf8");
    expect(src, file).toContain(`<h2 id="${id}"`);
    expect(src, file).toContain(`aria-labelledby="${id}"`);
  });
});

describe("M3 标题层级：CSS 保持原视觉", () => {
  const css = readFileSync("src/styles.css", "utf8");
  const scheduleCss = readFileSync("src/pages/season/scheduleRedesign.css", "utf8");

  it(".page-head h1 沿用原 h2 的字号与间距，用 :where() 保持零额外优先级且不覆盖 .mt-h1", () => {
    expect(css).toMatch(/\.page-head h1:not\(:where\(\.mt-h1\)\),\s*\.page-head h2\s*\{[^}]*margin:\s*4px 0/);
    expect(css).toMatch(/\.page-head h1:not\(:where\(\.mt-h1\)\)\s*\{[^}]*font-size:\s*1\.5em/);
    expect(css).not.toMatch(/\.page-head h1:not\(\.mt-h1\)/);
    expect(css).toMatch(/\.mt-h1\s*\{[^}]*font-size:\s*32px/);
    expect(css).toMatch(/\.mt-h1\s*\{[^}]*margin:\s*6px 0 4px/);
  });

  it("赛季排期页 .sp-page h1 规则同时覆盖 .page-head h1，避免被页面 h1 规则按加载顺序压过", () => {
    expect(scheduleCss).toMatch(/\.sp-page h1,\s*\.sp-page \.page-head h1\s*\{[^}]*font-size:\s*34px/);
    expect(scheduleCss).toMatch(/\.sp-page h1,\s*\.sp-page \.page-head h1\s*\{[^}]*margin:\s*0 0 8px/);
    expect(scheduleCss).toMatch(/@media \(max-width:640px\)\s*\{[^}]*\.sp-page h1,\s*\.sp-page \.page-head h1\s*\{[^}]*font-size:\s*28px/);
  });

  it(".auth-card h1 沿用原 h2 的字体、字号、字重与边距", () => {
    expect(css).toMatch(/\.auth-card h1\s*\{[^}]*font-family:\s*var\(--font-sans\)/);
    expect(css).toMatch(/\.auth-card h1\s*\{[^}]*font-size:\s*1\.5em/);
    expect(css).toMatch(/\.auth-card h1\s*\{[^}]*font-weight:\s*700/);
    expect(css).toMatch(/\.auth-card h1\s*\{[^}]*margin:\s*0\.83em 0/);
  });

  it(".whl-masthead h1 沿用 portal.css 报头 h2 的报头样式与窄屏字号", () => {
    expect(css).toMatch(/\.whl-masthead h1\s*\{[^}]*font-size:\s*24px/);
    expect(css).toMatch(/\.whl-masthead h1\s*\{[^}]*letter-spacing:\s*6px/);
    expect(css).toMatch(/\.whl-masthead h1\s*\{[^}]*margin:\s*0/);
    expect(css).toMatch(/\.whl-masthead h1\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/@media \(max-width: 640px\)\s*\{[^}]*\.whl-masthead h1\s*\{[^}]*font-size:\s*19px/);
  });

  it(".md-title 改 h1 后仍用正文字体", () => {
    expect(css).toMatch(/\.md-title\s*\{[^}]*font-family:\s*var\(--font-sans\)/);
  });

  it("MyTeam 卡片标题选择器与未绑定提示标题保留原 h3 视觉", () => {
    expect(css).toMatch(/\.mt-card-head h2\s*\{[^}]*font-size:\s*16px/);
    expect(css).toMatch(/\.mt-state-title\s*\{[^}]*font-size:\s*1\.17em/);
    expect(css).toMatch(/\.mt-state-title\s*\{[^}]*margin:\s*1em 0/);
  });
});
