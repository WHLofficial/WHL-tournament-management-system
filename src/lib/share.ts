import whlLogoUrl from "../assets/whl-logo.png";
import { kickoffShort } from "./kickoff";
import { readableTextOn } from "./contrast";
import { teamLogoColorOf } from "./teamLogoColors";
import type { FormLetter } from "../../shared/types";

// 分享卡片绘制库：800×N 竖版 canvas，V7 定稿浅色纸面风（样式以 style-v7-full.png A'' 列为准）。
// 数据契约不动：drawXxxCard 签名、调用方传参、字段集合全不变（coverUrl 保留字段但头部不再用封面）。
// 队徽缺失时按队名 hash 取色画色块+首字（与 TeamLogo 组件同款色板）。

// 画布宽度：分享面板按定宽展示（max-width: 100%），卡越宽内容被等比缩得越小，
// 所以宽度不随列内容涨，要加宽列就从别列挪（见 StandingsTab 的 colWidths）。
// 890 是按列内容反推出来的落点：数字列一律按「24px 字号下 3 位数也放得下」定宽（≈54px，
// 两位数时相邻数字之间有 ~25px 空档，不再密密麻麻），球队列同时留够 6 个汉字满字号的宽度。
export const CARD_W = 890;

// V7 色板：纸底 + 墨字 + 橙强调
const INK = "#22211d";
const KICKER = "#c2410c";
const ACCENT = "#e8590c";
const BORDER = "#e0dccf";
const BG = "#faf8f2";
const ink = (a: number): string => `rgba(34,33,29,${a})`;

// 与站点同一套字体角色：正文 Inter、标题宋体、榜单数字 JetBrains（v5.8.2；比分仍走正文栈，v5.8.3）
// 中文正文用自托管 Noto Sans SC 分片（family 'WHL Share Sans'，仅分享卡 Canvas 使用），
// 不再依赖部分 Android 主题字体映射；canvas 只能用「已加载」的字体，画之前必须 ensureShareFonts(...)
const FONT = '"Inter", "WHL Share Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif';
const FONT_DISPLAY = '"Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", "SimSun", serif';
// 只用于积分榜数字列：列对齐靠等宽；比分行用比例字，胶囊里不会左右发空
const FONT_NUM = '"JetBrains Mono", ui-monospace, "Cascadia Mono", Consolas, "Microsoft YaHei", monospace';

// 近 5 场圆点配色（与网页端 .fdot-W/D/L 同色）
const FORM_DOT_COLORS: Record<FormLetter, string> = { W: "#0e7a46", D: "#b7c2ba", L: "#b05a3a" };

export interface ShareTeam {
  name: string;
  logoUrl?: string | null;
}

export interface ShareEvent {
  type: string;
  side: "home" | "away";
  playerName: string | null;
}

export interface ShareMatch {
  home: ShareTeam;
  away: ShareTeam;
  scoreHome: number | null;
  scoreAway: number | null;
  penHome?: number | null;
  penAway?: number | null;
  status: "pending" | "live" | "finished";
  note?: string | null;
  events?: ShareEvent[];
  /** 待开赛场的开球时刻（「W5 周六 17:30」），已开赛的场不画 */
  kickoff?: string | null;
  /** 两回合淘汰赛的回合号（1/2）；非两回合为 null */
  leg?: number | null;
  /** 淘汰赛对阵槽位：同 slot 的两场是同一组两回合对阵 */
  slot?: number | null;
}

// MatchDTO 等兼容结构 → ShareMatch（待定队占位名）
export interface ShareMatchInput {
  homeTeamName: string | null;
  awayTeamName: string | null;
  homeLogoUrl?: string | null;
  awayLogoUrl?: string | null;
  scoreHome: number | null;
  scoreAway: number | null;
  penHome: number | null;
  penAway: number | null;
  status: "pending" | "live" | "finished";
  note?: string | null;
  events?: { type: string; side: "home" | "away"; playerName: string | null }[];
  kickoffWeek?: number | null;
  kickoffDay?: number | null;
  kickoffTime?: string | null;
  leg?: number | null;
  slot?: number | null;
}

export function matchToShare(m: ShareMatchInput): ShareMatch {
  return {
    home: { name: m.homeTeamName ?? "待定", logoUrl: m.homeLogoUrl ?? null },
    away: { name: m.awayTeamName ?? "待定", logoUrl: m.awayLogoUrl ?? null },
    scoreHome: m.scoreHome,
    scoreAway: m.scoreAway,
    penHome: m.penHome,
    penAway: m.penAway,
    status: m.status,
    note: m.note ?? null,
    events: m.events ?? [],
    kickoff: kickoffShort(m.kickoffWeek, m.kickoffDay, m.kickoffTime),
    leg: m.leg ?? null,
    slot: m.slot ?? null,
  };
}

/** 两回合总比分文案：首回合 x:y · 次回合 y:x · 总比分 A:B（默认首回合主队视角；perspective=2 时全部按次回合主队视角）。 */
export function tieScoreLabel(legs: ShareMatch[], perspective: 1 | 2 = 1): string | null {
  const leg1 = legs.find((l) => l.leg === 1);
  const leg2 = legs.find((l) => l.leg === 2);
  if (!leg1 || !leg2) return null;
  const scoreText = (home: number | null, away: number | null): string =>
    home == null && away == null ? "未开打" : `${home == null ? "-" : home}:${away == null ? "-" : away}`;
  const parts = [
    perspective === 2
      ? `首回合 ${scoreText(leg1.scoreAway, leg1.scoreHome)}`
      : `首回合 ${scoreText(leg1.scoreHome, leg1.scoreAway)}`,
    `次回合 ${scoreText(leg2.scoreHome, leg2.scoreAway)}`,
  ];
  if (
    leg2.status !== "pending" &&
    leg1.scoreHome != null &&
    leg1.scoreAway != null &&
    leg2.scoreHome != null &&
    leg2.scoreAway != null
  ) {
    const total =
      perspective === 2
        ? `${leg2.scoreHome + leg1.scoreAway}:${leg2.scoreAway + leg1.scoreHome}`
        : `${leg1.scoreHome + leg2.scoreAway}:${leg1.scoreAway + leg2.scoreHome}`;
    parts.push(`总比分 ${total}`);
  }
  const pen =
    perspective === 2
      ? leg2.penHome != null && leg2.penAway != null
        ? ` · 点球 ${leg2.penHome}:${leg2.penAway}`
        : leg1.penHome != null && leg1.penAway != null
          ? ` · 点球 ${leg1.penAway}:${leg1.penHome}`
          : ""
      : leg1.penHome != null && leg1.penAway != null
        ? ` · 点球 ${leg1.penHome}:${leg1.penAway}`
        : leg2.penHome != null && leg2.penAway != null
          ? ` · 点球 ${leg2.penHome}:${leg2.penAway}`
          : "";
  return parts.join(" · ") + pen;
}

/** 轮次卡分组：首回合、次回合、非两回合（循环赛/单场）。 */
export interface RoundCardSections {
  first: ShareMatch[];
  second: ShareMatch[];
  rest: ShareMatch[];
  /** 首、次回合都至少有一场，才按两段展示 */
  twoLeg: boolean;
}

export function roundCardSections(matches: ShareMatch[]): RoundCardSections {
  const first = matches.filter((m) => m.leg === 1);
  const second = matches.filter((m) => m.leg === 2);
  const rest = matches.filter((m) => m.leg !== 1 && m.leg !== 2);
  return { first, second, rest, twoLeg: first.length > 0 && second.length > 0 };
}

/** 两回合总比分（次回合主队视角）；次回合未开打才返回 null，次回合 live 按实时比分汇总。 */
export function tieAggregate(legs: ShareMatch[]): { home: number; away: number } | null {
  const leg1 = legs.find((l) => l.leg === 1);
  const leg2 = legs.find((l) => l.leg === 2);
  if (!leg1 || !leg2) return null;
  if (leg2.status === "pending") return null;
  if (
    leg1.scoreHome == null ||
    leg1.scoreAway == null ||
    leg2.scoreHome == null ||
    leg2.scoreAway == null
  ) {
    return null;
  }
  // 次回合主队 = leg2.home：总比分按次回合行的主客顺序汇总，避免读者把 leg1 视角看反
  return {
    home: leg2.scoreHome + leg1.scoreAway,
    away: leg2.scoreAway + leg1.scoreHome,
  };
}

/**
 * 轮次卡「次回合」段的副注（同 slot 的两回合为一组）。
 * 已开打给总比分，未开赛给首回合（均为次回合主队视角）；已开打却缺比分时不退回「首回合」。
 */
export function tieSubNote(legs: ShareMatch[]): string | null {
  const leg1 = legs.find((l) => l.leg === 1);
  const leg2 = legs.find((l) => l.leg === 2);
  if (!leg1 || !leg2) return null;
  const agg = tieAggregate(legs);
  if (agg) return `总比分 ${agg.home}:${agg.away}`;
  if (leg2.status !== "pending") return null;
  if (leg1.scoreHome == null || leg1.scoreAway == null) return null;
  return `首回合 ${leg1.scoreAway}:${leg1.scoreHome}`;
}

/**
 * 轮次卡某一段的副注。整轮模式的首回合段就在上一段，次回合段未开赛时不再重复首回合比分；
 * 仅次回合卡没有上一段，仍按 tieSubNote 露首回合。
 */
export function sectionTieNote(
  mode: "full" | "first" | "second",
  leg: number | null,
  status: ShareMatch["status"],
  legs: ShareMatch[],
): string | null {
  if (leg !== 2) return null;
  if (mode === "full" && status === "pending") return null;
  return tieSubNote(legs);
}

// 对阵行事件摘要 token：⚽进球（点球不特殊标注，乌龙归受益侧标 OG）+ 🟥红牌（含两黄变一红）。
// 同一人多球聚合 ×n。返回主/客两侧的按人 token，供贪心换行（放不下才按人断行）。
function eventSummaryTokens(m: ShareMatch): { home: string[]; away: string[] } {
  const goals: Record<"home" | "away", Map<string, number>> = { home: new Map(), away: new Map() };
  const reds: Record<"home" | "away", string[]> = { home: [], away: [] };
  for (const e of m.events ?? []) {
    const name = e.playerName || "球员";
    if (e.type === "goal" || e.type === "pen_goal") {
      goals[e.side].set(name, (goals[e.side].get(name) ?? 0) + 1);
    } else if (e.type === "own_goal") {
      const s = e.side === "home" ? "away" : "home";
      const key = `${name}(OG)`;
      goals[s].set(key, (goals[s].get(key) ?? 0) + 1);
    } else if (e.type === "red" || e.type === "red_2y") {
      reds[e.side].push(name);
    }
  }
  const fmt = (side: "home" | "away"): string[] => {
    const tokens: string[] = [];
    const names = [...goals[side].entries()].map(([n, c]) => (c >= 2 ? `${n} ×${c}` : n));
    if (names.length > 0) tokens.push(`⚽ ${names[0]}`, ...names.slice(1));
    if (reds[side].length > 0) tokens.push(`🟥 ${reds[side][0]}`, ...reds[side].slice(1));
    return tokens;
  };
  return { home: fmt("home"), away: fmt("away") };
}

// 对阵行摘要几何常量：drawMatchLine 与卡片高度预测量共用，两侧对称
const LINE_PILL = 96;
const LINE_PILL_H = 48;
const LINE_GAP_PILL = 12;
const SUM_LINE_H = 34; // 摘要折行行距（23px 字号）
const META_LINE_H = 30; // 次回合附注/开球/总比分等信息行行距（只加留白，不缩字号）
const MATCH_LINE_BASE = 104; // 单行摘要时对阵块占高
// 摘要从胶囊锚点向画布边距方向展开，两侧可用宽度相同
const MATCHLINE_SUM_W = CARD_W / 2 - LINE_PILL / 2 - LINE_GAP_PILL - 48;

// 摘要按人贪心换行：一行尽量多放（", " 连接），放不下才换行；
// 最多 maxLines 行，仍有装不下的人时末行加省略号。返回绘制用行数组。
function summaryLines(
  ctx: CanvasRenderingContext2D,
  tokens: string[],
  maxWidth: number,
  maxLines = 3,
): string[] {
  if (tokens.length === 0) return [];
  font(ctx, 400, 23);
  const lines: string[] = [];
  let i = 0;
  while (i < tokens.length && lines.length < maxLines) {
    let cur = tokens[i++];
    while (i < tokens.length && ctx.measureText(`${cur}, ${tokens[i]}`).width <= maxWidth) {
      cur = `${cur}, ${tokens[i++]}`;
    }
    if (ctx.measureText(cur).width > maxWidth) cur = fitText(ctx, cur, maxWidth);
    lines.push(cur);
  }
  if (i < tokens.length) lines[lines.length - 1] = fitText(ctx, `${lines[lines.length - 1]}…`, maxWidth);
  return lines;
}

// 摘要换行的统一入口：drawMatchLine 绘制与轮次/赛事卡高度预测量共用同一结果
function matchSummaryLines(
  ctx: CanvasRenderingContext2D,
  m: ShareMatch,
  maxWHome = MATCHLINE_SUM_W,
  maxWAway = MATCHLINE_SUM_W,
): { home: string[]; away: string[] } {
  const t = eventSummaryTokens(m);
  return { home: summaryLines(ctx, t.home, maxWHome), away: summaryLines(ctx, t.away, maxWAway) };
}

// 对阵块占高：核心行 + 摘要折行加高（drawMatchLine 与轮次/赛事卡共用同一公式）
function matchLineAdvance(s: { home: string[]; away: string[] }): number {
  return MATCH_LINE_BASE + Math.max(0, Math.max(s.home.length, s.away.length) - 1) * SUM_LINE_H;
}

export interface TournamentCardData {
  name: string;
  subtitle: string;
  coverUrl?: string | null;
  resultLabel: string;
  matches: ShareMatch[];
  url: string;
}

export interface ShareEventRow {
  side: "home" | "away";
  icon: string;
  /** 牌类事件：canvas 直接画纯色矩形（与页面 CSS 牌同款），不走 emoji 字体 */
  card?: "red" | "yellow" | "red_2y";
  tag?: string | null;
  minute: number | null;
  playerName: string | null;
  assistName?: string | null;
}

// canvas 小牌：与页面 CSS 牌同配色；红牌带深底描边（叠在黄牌上时分层）。返回占用宽度。
function drawCardMark(
  ctx: CanvasRenderingContext2D,
  kind: "red" | "yellow" | "red_2y",
  x: number,
  cy: number
): number {
  const w = 11;
  const h = 15;
  const top = cy - h / 2 - 1;
  const rect = (px: number, py: number, color: string, outline: boolean) => {
    if (outline) {
      ctx.fillStyle = "#0e5030";
      roundRectPath(ctx, px - 1.5, py - 1.5, w + 3, h + 3, 3.5);
      ctx.fill();
    }
    ctx.fillStyle = color;
    roundRectPath(ctx, px, py, w, h, 2.5);
    ctx.fill();
  };
  if (kind === "red") rect(x, top, "#e53935", false);
  else if (kind === "yellow") rect(x, top, "#ffd60a", false);
  else {
    rect(x, top + 3, "#ffd60a", false);
    rect(x + 7, top, "#e53935", true);
  }
  return kind === "red_2y" ? w + 7 : w;
}

export interface MatchCardData {
  tournamentName: string;
  subtitle: string;
  coverUrl?: string | null;
  match: ShareMatch;
  eventRows?: ShareEventRow[];
  /** 两回合淘汰赛的两条 leg（含本场，按 leg 排序）；有值时主比分下展示首/次回合与总比分 */
  tieLegs?: ShareMatch[];
  url: string;
}

export interface RoundCardData {
  tournamentName: string;
  title: string;
  coverUrl?: string | null;
  matches: ShareMatch[];
  url: string;
  /** 整轮 = 首/次回合两段；仅首/仅次 = 只画对应段；非两回合忽略 */
  mode?: "full" | "first" | "second";
}

export interface TableCardData {
  tournamentName: string;
  title: string;
  coverUrl?: string | null;
  columns: string[];
  /** 单表行（循环赛/榜单用）；分组榜传 groups 时不传 */
  rows?: string[][];
  url: string;
  /** 每列相对宽度权重（如队名列加宽），不传则均分 */
  colWidths?: number[];
  /** 左对齐的名称列序号（默认第 1 列；可传多个，如榜单的球员+球队列） */
  nameCol?: number | number[];
  /** 排名段标记（积分榜）：跟随赛事展示样式设置；rowColors 与全部组的行扁平拼接同序 */
  zones?: {
    style: "strip" | "divider";
    rowColors: (string | null)[];
    legend: { color: string; name: string; range: string }[];
    dividers: { afterRow: number; color: string; name: string }[];
  };
  /** 多组分组榜：每组独立小节（橙 kicker 组标 + 自带表头），组内名次独立 */
  groups?: { label: string; rows: string[][] }[];
  /** 近 5 场圆点列序号：该列的 rows 文本留空，改由这里画圆点（不足 5 场画实际场次，空则画「—」） */
  formCol?: number;
  /** 近 5 场数据，与 rows / 分组扁平拼接同序（左边最早、最近一场在最右） */
  forms?: FormLetter[][];
  /** 加粗强调列序号（默认最后一列，如积分；若默认末列是队徽列则回退前一列，队徽列在末位时请显式传入） */
  strongCol?: number;
  /** 队徽列序号（默认第一个对齐名称列，如积分榜的「球队」列）：该列文本左侧先画队徽 */
  logoCol?: number;
  /** 队徽 URL，与 rows / 分组扁平拼接同序；缺项按队名 hash 画色块 + 首字 */
  logos?: (string | null)[];
  /** 画布宽度（默认 CARD_W=890）；内容区宽 = width − 96，头部/行/底栏/二维码随宽度对齐 */
  width?: number;
  /** 队徽专用列序号：该列格子居中画 32px 队徽或灰色「—」，不画文本、row[badgeCol] 文本被忽略（按 32px 徽标盒参与邻列避让，不参与 logoCol 左内边距逻辑）；队徽列在末位时请显式传 strongCol */
  badgeCol?: number;
  /** 队徽列数据，与 rows / 分组扁平拼接同序（同 forms/logos）；null/缺项画居中灰色「—」 */
  badges?: (ShareTeam | null)[];
}

// 单场卡事件链条几何常量（样稿 ×~2.1）：事件行 63、助攻行 42、节点间 29
const EV_LINE_H = 63;
const EV_ASSIST_H = 42;
const NODE_GAP = 29;

function hexToRgba(hex: string, a: number): string {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  const n = parseInt(h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// 移动网络下字体/图片请求可能长时间挂起：超时按降级资源继续出图，宁可字体退化也不能让分享图卡死
const FONT_LOAD_TIMEOUT = 8000;
const IMG_LOAD_TIMEOUT = 4000;

function loadImg(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    let done = false;
    const finish = (v: HTMLImageElement | null) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), IMG_LOAD_TIMEOUT);
    img.onload = () => {
      clearTimeout(timer);
      finish(img);
    };
    img.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    img.src = src;
  });
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** 名称列自适应：优先整名放下（字号从 size 级进缩到 min），缩到底仍放不下才退回省略号 */
function fitNameCell(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, weight: number | string, size: number, min = 16): string {
  for (let s = size; s >= min; s -= 2) {
    font(ctx, weight, s);
    if (ctx.measureText(text).width <= maxWidth) return text;
  }
  font(ctx, weight, min);
  return fitText(ctx, text, maxWidth);
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

function font(ctx: CanvasRenderingContext2D, weight: number | string, size: number, family = FONT): void {
  ctx.font = `${weight} ${size}px ${family}`;
}

// 分享卡中文字体：自托管 Noto Sans SC 分片（family 'WHL Share Sans'，样式见 /fonts/noto-sans-sc.css）。
// 仅 Canvas 分享卡使用，不参与网页正文 --font-sans；按卡片实际文本触发对应 unicode-range 分片按需加载。
const SHARE_SANS_CSS_HREF = "/fonts/noto-sans-sc.css";
const SHARE_SANS_FAMILY = '"WHL Share Sans"';
const SHARE_SANS_SPEC = `700 28px ${SHARE_SANS_FAMILY}`;
// share.ts 内所有绘制静态文案与常用标点/数字（按文本加载时一并带上，避免固定文案缺字）
const SHARE_SANS_STATIC_TEXT =
  "WHL 联赛 ● 进行中 待定 未开打 本轮还没有安排比赛 首回合 次回合 点球 比赛事件 比赛安排即将公布 球员 赛事总览战报 总比分 仅展示前 项，扫码看完整榜单 还有 场未展示 WHL 头版 — · … × （） : vs 0123456789";
// 挂载空闲预热用常用文案：覆盖常见卡片字符，后续绘制再按卡片文本补齐其余分片
const SHARE_SANS_WARM_TEXT =
  "WHL 联赛 ● 进行中 待定 未开打 本轮还没有安排比赛 首回合 次回合 点球 比赛事件 比赛安排即将公布 球员 赛事总览战报 总比分 仅展示前 项，扫码看完整榜单 还有 场未展示 WHL 头版 — · … × （） : vs 0123456789";

// 生成分享卡前先把三族字体拉进 FontFaceSet：canvas 不会替你触发 @font-face 下载，
// 没加载好时会用回退字体量宽、画出来与站点不一致（宋体标题尤其明显）
const SHARE_FONT_SPECS: ReadonlyArray<readonly [string, string]> = [
  ['600 44px "Noto Serif SC"', "赛事总览战报"],
  ['700 24px "JetBrains Mono"', "0123456789 :"],
  ['400 24px "Inter"', "WHL abc 0123"],
];

let fontsWarmPromise: Promise<boolean> | null = null;
let fontsAllReady = false;
let fontsTimeoutVersion = 0;
let shareSansCssPromise: Promise<boolean> | null = null;
let shareSansWarmPromise: Promise<boolean> | null = null;
let lastTextLoad: Promise<boolean> | null = null;

function hasShareFontsApi(): boolean {
  return typeof document !== "undefined" && !!document.fonts;
}

// 按卡片数据递归收集文本（字符串/数字；跳过 null/布尔；WeakSet 防环），用于触发对应分片加载
export function collectShareText(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): string => {
    if (typeof v === "string") return v;
    if (typeof v === "number") return String(v);
    if (v == null || typeof v !== "object" || seen.has(v)) return "";
    seen.add(v);
    if (Array.isArray(v)) return v.map(walk).join("");
    return Object.values(v as Record<string, unknown>).map(walk).join("");
  };
  return walk(value);
}

// 动态注入中文分片 CSS：模块级缓存同一 promise；无 DOM 能力直接 false 且不缓存
export function ensureShareSansCss(): Promise<boolean> {
  if (
    typeof document === "undefined" ||
    !document.head ||
    typeof document.createElement !== "function" ||
    typeof document.querySelector !== "function"
  ) {
    return Promise.resolve(false);
  }
  if (shareSansCssPromise) return shareSansCssPromise;
  shareSansCssPromise = new Promise<boolean>((resolve) => {
    const fail = () => {
      console.warn("[share] 分享卡中文字体样式加载失败，回退系统字体");
      resolve(false);
    };
    const watch = (el: HTMLLinkElement) => {
      el.onload = () => {
        if (el.dataset) el.dataset.loaded = "1";
        resolve(true);
      };
      el.onerror = fail;
    };
    const existing = document.querySelector<HTMLLinkElement>("link[data-whl-share-sans]");
    if (existing) {
      if (existing.dataset?.loaded === "1" || existing.sheet) resolve(true);
      else watch(existing);
      return;
    }
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = SHARE_SANS_CSS_HREF;
    link.setAttribute("data-whl-share-sans", "1");
    watch(link);
    document.head.appendChild(link);
  });
  return shareSansCssPromise;
}

// 单族加载：document.fonts.load 返回空数组表示字体未注册/未匹配到文本，视为未成功（原先误判为成功）
function loadOne(spec: string, text: string): Promise<boolean> {
  return Promise.resolve()
    .then(() => document.fonts.load(spec, text))
    .then((faces) => Array.isArray(faces) && faces.length > 0)
    .catch((err) => {
      console.warn(`[share] 字体加载失败，回退系统字体：${spec}`, err);
      return false;
    });
}

// 只按卡片实际文本加载中文分片：去重字符后交给 document.fonts.load 触发对应 unicode-range 分片
export async function loadShareSansText(text: string): Promise<boolean> {
  const uniqueChars = Array.from(new Set(Array.from(text))).join("");
  if (!uniqueChars) return true;
  const cssOk = await ensureShareSansCss();
  if (!cssOk) return false;
  return loadOne(SHARE_SANS_SPEC, uniqueChars);
}

// 预热常用中文分片：仅挂载空闲时提前拉 CSS + 常用字分片，不阻塞也不影响基础三族 warm 结果
function warmShareSansCommon(): Promise<boolean> {
  if (!shareSansWarmPromise) {
    shareSansWarmPromise = ensureShareSansCss().then((ok) =>
      ok ? loadShareSansText(SHARE_SANS_WARM_TEXT) : false,
    );
  }
  return shareSansWarmPromise;
}

function warmBaseFonts(): Promise<boolean> {
  if (!hasShareFontsApi()) {
    fontsAllReady = true;
    return Promise.resolve(true);
  }
  if (fontsWarmPromise) return fontsWarmPromise;
  fontsWarmPromise = Promise.all(
    SHARE_FONT_SPECS.map(([spec, text]) => loadOne(spec, text)),
  ).then((results) => {
    fontsAllReady = results.every(Boolean);
    return fontsAllReady;
  });
  void warmShareSansCommon();
  return fontsWarmPromise;
}

// 字体预热：同一轮只发一次基础三族加载请求，后续调用复用同一个 promise；
// 若有进行中的卡片文本分片加载则返回同一个 promise，让超时后的自动重绘仍能等到文本字体；
// 字体只是观感增强，任何一族失败都只 warn 并降级，绝不抛出。
export function warmShareFonts(): Promise<boolean> {
  return lastTextLoad ?? warmBaseFonts();
}

export function shareFontsReady(): boolean {
  if (!hasShareFontsApi()) return true;
  return fontsAllReady;
}

export function shareFontsTimeoutVersion(): number {
  return fontsTimeoutVersion;
}

// 生成分享卡前等待字体预热（基础三族 + 卡片文本分片），最多等 FONT_LOAD_TIMEOUT：
// 超时先放行用回退字体绘制，后续字体到了仍可复用本次文本加载结果（版本号让调用方感知回退）
export async function ensureShareFonts(text = ""): Promise<void> {
  if (!hasShareFontsApi()) return;
  const load = (async (): Promise<boolean> => {
    const baseOk = await warmBaseFonts();
    if (!text) {
      fontsAllReady = baseOk;
      return baseOk;
    }
    const sansOk = await loadShareSansText(text);
    fontsAllReady = baseOk && sansOk;
    return fontsAllReady;
  })();
  lastTextLoad = load;
  void load.finally(() => {
    if (lastTextLoad === load) lastTextLoad = null;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      fontsTimeoutVersion++;
      console.warn(`[share] 字体加载超时（${FONT_LOAD_TIMEOUT / 1000}s），先使用回退字体绘制`);
      resolve();
    }, FONT_LOAD_TIMEOUT);
  });
  try {
    await Promise.race([load, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// 字距：Chrome/canvas 支持 letterSpacing；不支持时静默退化（仅少字距，不影响布局）
function setLetterSpacing(ctx: CanvasRenderingContext2D, px: string): void {
  const c = ctx as CanvasRenderingContext2D & { letterSpacing?: string };
  if ("letterSpacing" in c) c.letterSpacing = px;
}

async function drawTeamBadge(
  ctx: CanvasRenderingContext2D,
  team: ShareTeam,
  x: number,
  y: number,
  size: number,
  // 表格卡一次要画几十行队徽，图片由调用方并发预载后传进来（不传则自己按 URL 加载）
  preloaded?: HTMLImageElement | null,
): Promise<void> {
  const img = preloaded !== undefined ? preloaded : team.logoUrl ? await loadImg(team.logoUrl) : null;
  roundRectPath(ctx, x, y, size, size, Math.round(size * 0.22));
  ctx.save();
  ctx.clip();
  if (img) {
    const s = Math.max(size / img.width, size / img.height);
    const dw = img.width * s;
    const dh = img.height * s;
    ctx.drawImage(img, x + (size - dw) / 2, y + (size - dh) / 2, dw, dh);
  } else {
    ctx.fillStyle = teamLogoColorOf(team.name);
    ctx.fillRect(x, y, size, size);
    ctx.fillStyle = "#fff";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    font(ctx, 700, Math.round(size * 0.5));
    ctx.fillText(team.name.slice(0, 1), x + size / 2, y + size / 2 + 1);
  }
  ctx.restore();
}

// 画卡底：纸色素底 + 圆角 14 裁切（PNG 四角透明）+ 1px 卡边
function drawBaseBg(ctx: CanvasRenderingContext2D, h: number, width = CARD_W): void {
  ctx.save();
  roundRectPath(ctx, 0, 0, width, h, 14);
  ctx.clip();
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, width, h);
  ctx.restore();
  ctx.strokeStyle = BORDER;
  ctx.lineWidth = 1;
  roundRectPath(ctx, 0.5, 0.5, width - 1, h - 1, 14);
  ctx.stroke();
}

// ---------- V7 头部（无封面）：品牌行 + 标题/副题 + 全宽橙条 ----------
const HEAD_X = 48;
const HEAD_TOP = 44;
const HEAD_BRAND_H = 40; // 徽标 40px
// 内容区最大宽：两侧各留 HEAD_X(48)；随画布宽（表卡加宽）变化
const headMaxW = (width: number): number => width - HEAD_X * 2;

// 头部布局测量：仅由 title/subtitle 文本决定，供高度预算与绘制共用
function headerMetrics(ctx: CanvasRenderingContext2D, title: string, subtitle: string, width = CARD_W): number {
  const maxW = headMaxW(width);
  font(ctx, 600, 44, FONT_DISPLAY);
  const t = fitText(ctx, title, maxW);
  const tw = ctx.measureText(t).width;
  font(ctx, 400, 28);
  const sw = subtitle ? ctx.measureText(`· ${subtitle}`).width : 0;
  const subOwnLine = subtitle !== "" && tw + 16 + sw > maxW;
  const titleBaseline = HEAD_TOP + HEAD_BRAND_H + 16 + 36;
  const barY = subOwnLine ? titleBaseline + 48 + 28 + 26 : titleBaseline + 30;
  return barY + 4 + 40; // 内容区起始 y（橙条下留 40 呼吸）
}

// 头部绘制：品牌行（徽标 40px + WHL 联赛 700/22 字距 4，加载失败只出文字）
// + 标题 INK 700/44 + 副题 400/28（放得下同行，放不下换行）+ 全宽 4px 橙条。返回内容区起始 y。
async function drawHeader(
  ctx: CanvasRenderingContext2D,
  title: string,
  subtitle: string,
  width = CARD_W,
): Promise<number> {
  const maxW = headMaxW(width);
  let y = HEAD_TOP;
  const logo = await loadImg(whlLogoUrl);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  let tx = HEAD_X;
  if (logo) {
    const s = 40 / Math.max(logo.width, logo.height);
    const dw = logo.width * s;
    const dh = logo.height * s;
    ctx.drawImage(logo, HEAD_X, y + (40 - dh) / 2, dw, dh);
    tx = HEAD_X + 40 + 12;
  }
  ctx.fillStyle = KICKER;
  font(ctx, 700, 22);
  setLetterSpacing(ctx, "4px");
  ctx.fillText("WHL 联赛", tx, y + 21);
  setLetterSpacing(ctx, "0px");

  const titleBaseline = y + HEAD_BRAND_H + 16 + 36;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = INK;
  font(ctx, 600, 44, FONT_DISPLAY);
  const shown = fitText(ctx, title, maxW);
  const titleW = ctx.measureText(shown).width;
  ctx.fillText(shown, HEAD_X, titleBaseline);
  let subOwnLine = false;
  if (subtitle) {
    font(ctx, 400, 28);
    const sub = `· ${subtitle}`;
    if (titleW + 16 + ctx.measureText(sub).width <= maxW) {
      ctx.fillStyle = ink(0.6);
      ctx.fillText(sub, HEAD_X + titleW + 16, titleBaseline);
    } else {
      subOwnLine = true;
      const subBaseline = titleBaseline + 48 + 28;
      ctx.fillStyle = ink(0.6);
      ctx.fillText(fitText(ctx, subtitle, maxW), HEAD_X, subBaseline);
    }
  }
  const barY = titleBaseline + (subOwnLine ? 102 : 30);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(0, barY, width, 4);
  return barY + 4 + 40;
}

// QR：白板 168px + 1px 边框（可扫性优先）；码色深绿 #12241b
// 页脚（V7 口径）：左一行小字（图例或「{tournamentName} · WHL」）+ 右 84px 棕橙真码 chip
const CHIP = 84;
const FOOT_GAP = 40; // 内容末行与页脚行间隙
const FOOT_BOTTOM = 27;
const FOOT_H = FOOT_GAP + CHIP + FOOT_BOTTOM;
const CHIP_BG = "#9a3412";
const CHIP_FG = "#faf8f2";
const MIN_H = 760;

function chipX(width = CARD_W): number {
  return width - CHIP - 34;
}

function drawFootText(ctx: CanvasRenderingContext2D, text: string, h: number, width = CARD_W): void {
  font(ctx, 500, 22);
  ctx.fillStyle = "#8a877c";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(fitText(ctx, text, chipX(width) - HEAD_X - 24), HEAD_X, h - FOOT_BOTTOM - CHIP / 2);
}

function drawFootLegend(
  ctx: CanvasRenderingContext2D,
  legend: { color: string; name: string; range: string }[],
  h: number,
  width = CARD_W,
): void {
  const cy = h - FOOT_BOTTOM - CHIP / 2;
  const maxRight = chipX(width) - 24;
  font(ctx, 500, 20);
  ctx.textBaseline = "middle";
  let lx = HEAD_X;
  for (const item of legend) {
    const label = `${item.name}（${item.range}）`;
    const adv = 26 + ctx.measureText(label).width + 18;
    if (lx + adv > maxRight && lx > HEAD_X) break;
    ctx.fillStyle = item.color;
    roundRectPath(ctx, lx, cy - 9, 18, 18, 5);
    ctx.fill();
    ctx.fillStyle = ink(0.6);
    ctx.textAlign = "left";
    ctx.fillText(label, lx + 26, cy + 1);
    lx += adv;
  }
}

async function drawQrChip(
  ctx: CanvasRenderingContext2D,
  url: string,
  h: number,
  width = CARD_W,
): Promise<void> {
  const x = chipX(width);
  const y = h - FOOT_BOTTOM - CHIP;
  ctx.fillStyle = CHIP_BG;
  roundRectPath(ctx, x, y, CHIP, CHIP, 15);
  ctx.fill();
  // 真码：浅米色模块画在棕底上，chip 自身边缘充当静区
  const off = document.createElement("canvas");
  const QRCode = (await import("qrcode")).default;
  await QRCode.toCanvas(off, url, {
    width: CHIP - 18,
    margin: 0,
    color: { dark: CHIP_FG, light: CHIP_BG },
  });
  ctx.drawImage(off, x + 9, y + 9);
}

function sectionLabel(ctx: CanvasRenderingContext2D, text: string, y: number): void {
  font(ctx, 600, 22);
  ctx.fillStyle = KICKER;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  setLetterSpacing(ctx, "2px");
  ctx.fillText(text, HEAD_X, y);
  setLetterSpacing(ctx, "0px");
}

// 浅虚线分隔（对阵块之间）
function dashedSeparator(ctx: CanvasRenderingContext2D, y: number): void {
  ctx.save();
  ctx.strokeStyle = ink(0.16);
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 8]);
  ctx.beginPath();
  ctx.moveTo(HEAD_X, y);
  ctx.lineTo(CARD_W - HEAD_X, y);
  ctx.stroke();
  ctx.restore();
}

// 一行对阵：队名 700/28+徽标、中央胶囊、比分/点球/事件摘要（主右客左、各队事件在自己队名下方）
async function drawMatchLine(
  ctx: CanvasRenderingContext2D,
  m: ShareMatch,
  y: number,
  lines: { home: string[]; away: string[] },
  tieNote?: string,
): Promise<void> {
  const cx = CARD_W / 2;
  const badge = 36;
  const pill = LINE_PILL;
  const pillH = LINE_PILL_H;
  const gapPill = LINE_GAP_PILL; // 文字与胶囊的间隙
  const gapBadge = 8; // 文字与徽标的间隙
  font(ctx, 700, 28);

  // 文字锚点在胶囊外侧，徽标再往外；保证最长文字（fitText 截断后）也不碰胶囊、不越边距
  const anchorH = cx - pill / 2 - gapPill;
  const anchorA = cx + pill / 2 + gapPill;
  const textMax = anchorH - HEAD_X - badge - gapBadge;

  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const homeName = fitText(ctx, m.home.name, textMax);
  ctx.fillStyle = INK;
  ctx.fillText(homeName, anchorH, y);
  const hw = ctx.measureText(homeName).width;
  await drawTeamBadge(ctx, m.home, anchorH - hw - gapBadge - badge, y - badge / 2, badge);

  ctx.textAlign = "left";
  const awayName = fitText(ctx, m.away.name, textMax);
  ctx.fillStyle = INK;
  ctx.fillText(awayName, anchorA, y);
  const aw = ctx.measureText(awayName).width;
  await drawTeamBadge(ctx, m.away, anchorA + aw + gapBadge, y - badge / 2, badge);

  // 中央胶囊
  ctx.fillStyle = ink(0.08);
  roundRectPath(ctx, cx - pill / 2, y - pillH / 2, pill, pillH, pillH / 2);
  ctx.fill();
  ctx.textAlign = "center";
  if (m.status === "finished" || m.status === "live") {
    // 比分走正文栈（v5.8.3：等宽数字在胶囊里左右留白过大）；胶囊宽度是常量，两位数比分先缩号再画，避免顶到胶囊边
    const scoreText = `${m.scoreHome ?? 0} : ${m.scoreAway ?? 0}`;
    font(ctx, 700, 22);
    const sw = ctx.measureText(scoreText).width;
    if (sw > pill - 14) font(ctx, 700, Math.max(14, Math.floor((22 * (pill - 14)) / sw)));
    ctx.fillStyle = m.status === "live" ? ACCENT : INK;
    ctx.fillText(scoreText, cx, y + 1);
  } else {
    font(ctx, 600, 18);
    ctx.fillStyle = ink(0.45);
    ctx.fillText("vs", cx, y + 1);
  }
  const subY = y + pillH / 2 + 20; // 胶囊下方副注/摘要首行
  // 待开赛的场：胶囊下画一行开球时刻（已开赛的场这行留给点球/事件摘要）
  if (m.status === "pending" && m.kickoff) {
    font(ctx, 400, 23);
    ctx.fillStyle = ink(0.6);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(m.kickoff, cx, subY + (tieNote ? META_LINE_H : 0));
  }
  const hasPen = m.status === "finished" && (m.penHome != null || m.penAway != null);
  if (tieNote) {
    // 次回合副注：未开赛为首回合比分，已开打为总比分；点球有值再下移一行
    font(ctx, 600, 20);
    ctx.fillStyle = ink(0.65);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(tieNote, cx, subY);
    if (hasPen) {
      font(ctx, 400, 19);
      ctx.fillStyle = ink(0.6);
      ctx.fillText(`点球 ${m.penHome} : ${m.penAway}`, cx, subY + META_LINE_H);
    }
  } else if (hasPen) {
    font(ctx, 400, 23);
    ctx.fillStyle = ink(0.6);
    ctx.textBaseline = "middle";
    ctx.fillText(`点球 ${m.penHome} : ${m.penAway}`, cx, subY);
  }
  // 事件摘要：主侧贴胶囊左侧右对齐、客侧贴胶囊右侧左对齐，与点球括注同排（水平错开）；
  // 有总比分时整排下移一行，避免压住「总比分 X:Y」。
  if (lines.home.length > 0 || lines.away.length > 0) {
    font(ctx, 400, 23);
    ctx.fillStyle = ink(0.72);
    ctx.textBaseline = "middle";
    const sumY = subY + (tieNote ? META_LINE_H : 0);
    if (lines.home.length > 0) {
      ctx.textAlign = "right";
      lines.home.forEach((ln, li) => ctx.fillText(ln, anchorH, sumY + li * SUM_LINE_H));
    }
    if (lines.away.length > 0) {
      ctx.textAlign = "left";
      lines.away.forEach((ln, li) => ctx.fillText(ln, anchorA, sumY + li * SUM_LINE_H));
    }
  }
  if (m.status === "live") {
    ctx.fillStyle = ACCENT;
    ctx.beginPath();
    ctx.arc(cx + pill / 2 + 12, y - 14, 4, 0, Math.PI * 2);
    ctx.fill();
  }
}

// 赛事总览卡：区标 + 近期赛果/对阵预告（最多 6 场）
export async function drawTournamentCard(canvas: HTMLCanvasElement, data: TournamentCardData): Promise<void> {
  canvas.width = CARD_W;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  await ensureShareFonts(SHARE_SANS_STATIC_TEXT + collectShareText(data));

  // 高度自适应：先算内容总高，再定画布，QR/脚注锚底
  const rowsStart = headerMetrics(ctx, data.name, data.subtitle) + 46;
  const list = data.matches.slice(0, 6);
  const sums = list.map((m) => matchSummaryLines(ctx, m));
  const contentEnd =
    list.length > 0
      ? rowsStart + sums.reduce((a, s) => a + matchLineAdvance(s), 0) - 56
      : rowsStart + 8;
  const H = Math.max(MIN_H, contentEnd + FOOT_H); // 页脚 = 间隙 40 + chip 84 + 底边 27
  canvas.height = H;
  drawBaseBg(ctx, H);

  const cs = await drawHeader(ctx, data.name, data.subtitle);
  sectionLabel(ctx, data.resultLabel, cs + 14);
  let my = rowsStart;
  for (let i = 0; i < list.length; i++) {
    if (i > 0) dashedSeparator(ctx, my - 36);
    await drawMatchLine(ctx, list[i], my, sums[i]);
    my += matchLineAdvance(sums[i]);
  }
  if (list.length === 0) {
    font(ctx, 400, 24);
    ctx.fillStyle = ink(0.5);
    ctx.fillText("比赛安排即将公布", HEAD_X, my + 10);
  }
  drawFootText(ctx, `${data.name} · WHL`, H);
  await drawQrChip(ctx, data.url, H);
}

// 单场卡：大比分区 + 「比赛事件」链条
export async function drawMatchCard(canvas: HTMLCanvasElement, data: MatchCardData): Promise<void> {
  canvas.width = CARD_W;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  await ensureShareFonts(SHARE_SANS_STATIC_TEXT + collectShareText(data));

  // 同分钟同侧的相邻事件合并为一个节点（分钟只标一次，节点内各事件保序）；取前 10 个节点
  const groups: ShareEventRow[][] = [];
  for (const ev of data.eventRows ?? []) {
    const g = groups[groups.length - 1];
    if (g && g[0].minute === ev.minute && g[0].side === ev.side) g.push(ev);
    else groups.push([ev]);
  }
  const nodes = groups.slice(0, 10);
  const nodeHeights = nodes.map((g) =>
    g.reduce((h, ev) => h + EV_LINE_H + (ev.assistName ? EV_ASSIST_H : 0), 0),
  );
  const totalH = nodeHeights.reduce((a, b) => a + b, 0) + Math.max(0, nodes.length - 1) * NODE_GAP;

  const m = data.match;
  const cs0 = headerMetrics(ctx, data.tournamentName, data.subtitle);
  const cy = cs0 + 120; // 大比分行中轴
  const tie = data.tieLegs && data.tieLegs.length >= 2 ? tieScoreLabel(data.tieLegs, m.leg === 2 ? 2 : 1) : null;
  const showPen = (m.penHome != null || m.penAway != null) && !tie;
  const hasSub = m.status === "live" || showPen || (m.status === "pending" && !tie);
  const rowsStart = cy + (tie && hasSub ? 170 : 140); // 事件链条起始
  const contentEnd = nodes.length > 0 ? rowsStart + totalH : cy + 110;
  const H = Math.max(MIN_H, contentEnd + FOOT_H);
  canvas.height = H;
  drawBaseBg(ctx, H);
  const cs = await drawHeader(ctx, data.tournamentName, data.subtitle);

  const badge = 72;
  const cx = CARD_W / 2;
  // 比分与队名共用中轴两侧：按比分实测宽度让出中轴（两位数比分时比固定 104 更宽松）
  const scoreText = `${m.scoreHome ?? 0} : ${m.scoreAway ?? 0}`;
  font(ctx, 700, 72);
  const scoreW = ctx.measureText(scoreText).width;
  const sideGap = Math.max(104, Math.min(scoreW, 520) / 2 + 16);

  ctx.textBaseline = "middle";
  // 长队名先缩号（最低 17px），缩到下限仍放不下才截断
  const nameMax = cx - sideGap - badge - 8 - 32;
  const drawCardName = (name: string, x: number, align: CanvasTextAlign): number => {
    font(ctx, 700, 32);
    const w = ctx.measureText(name).width;
    if (w > nameMax) font(ctx, 700, Math.max(16, Math.floor((32 * nameMax) / w)));
    const shown = ctx.measureText(name).width > nameMax ? fitText(ctx, name, nameMax) : name;
    ctx.fillStyle = INK;
    ctx.textAlign = align;
    ctx.fillText(shown, x, cy);
    return ctx.measureText(shown).width;
  };

  const hw = drawCardName(m.home.name, cx - sideGap, "right");
  await drawTeamBadge(ctx, m.home, cx - sideGap - hw - 8 - badge, cy - badge / 2, badge);

  const aw = drawCardName(m.away.name, cx + sideGap, "left");
  await drawTeamBadge(ctx, m.away, cx + sideGap + aw + 8, cy - badge / 2, badge);

  ctx.textAlign = "center";
  if (m.status === "pending") {
    font(ctx, 700, 64);
    ctx.fillStyle = ink(0.35);
    ctx.fillText("vs", cx, cy);
    if (!tie) {
      font(ctx, 400, 22);
      ctx.fillStyle = ink(0.5);
      ctx.fillText("未开打", cx, cy + 58);
    }
  } else {
    font(ctx, 700, 72);
    const sw = ctx.measureText(scoreText).width;
    if (sw > 520) font(ctx, 700, Math.max(44, Math.floor((72 * 520) / sw)));
    ctx.fillStyle = m.status === "live" ? ACCENT : INK;
    ctx.fillText(scoreText, cx, cy);
    const subY = tie ? cy + 88 : cy + 58;
    if (showPen) {
      font(ctx, 400, 23);
      ctx.fillStyle = ink(0.6);
      ctx.fillText(`点球 ${m.penHome} : ${m.penAway}`, cx, subY);
    }
    if (m.status === "live") {
      font(ctx, 600, 22);
      ctx.fillStyle = ACCENT;
      ctx.fillText("● 进行中", cx, subY);
    }
  }
  if (tie) {
    font(ctx, 500, 21);
    ctx.fillStyle = ink(0.62);
    ctx.fillText(fitText(ctx, tie, CARD_W - 96), cx, cy + 58);
  }
  if (m.note) {
    font(ctx, 400, 20);
    ctx.fillStyle = ink(0.5);
    ctx.fillText(fitText(ctx, m.note, CARD_W - 96), cx, cs + 22);
  }

  if (nodes.length > 0) {
    sectionLabel(ctx, "比赛事件", cy + (tie && hasSub ? 134 : 104));
    // 与页面 EventTimeline 同款链条式：中轴细线，主队信息向左、客队信息向右；
    // 合并节点分钟胶囊贴中轴、只标一次（对齐节点首行），助攻行向外侧缩进 50px
    ctx.fillStyle = ink(0.15);
    ctx.fillRect(cx - 1, rowsStart - 12, 2, totalH + 24);
    ctx.textBaseline = "middle";
    let ny = rowsStart;
    for (let gi = 0; gi < nodes.length; gi++) {
      const firstMin = nodes[gi][0].minute;
      if (firstMin != null) {
        const label = `${firstMin}′`;
        font(ctx, 600, 20);
        const pw = ctx.measureText(label).width + 28;
        ctx.fillStyle = ink(0.08);
        roundRectPath(ctx, cx - pw / 2, ny + EV_LINE_H / 2 - 18, pw, 36, 18);
        ctx.fill();
        ctx.fillStyle = INK;
        ctx.textAlign = "center";
        ctx.fillText(label, cx, ny + EV_LINE_H / 2 + 1);
      }
      let ly = ny + EV_LINE_H / 2;
      nodes[gi].forEach((ev) => {
        // 分钟只在轴上胶囊出现一次（样稿口径），事件行文本不再重复分钟
        const who = ev.playerName ?? "";
        const tag = ev.tag ? `（${ev.tag}）` : "";
        const cardW = ev.card ? (ev.card === "red_2y" ? 18 : 11) + 6 : 0;
        const text = ev.card ? `${who}${tag}` : `${ev.icon} ${who}${tag}`;
        font(ctx, 400, 26);
        const maxW = cx - 88 - cardW;
        if (ev.side === "home") {
          ctx.textAlign = "right";
          const shown = fitText(ctx, text, maxW);
          const tw = ctx.measureText(shown).width;
          ctx.fillStyle = INK;
          ctx.fillText(shown, cx - 56, ly);
          if (ev.card) drawCardMark(ctx, ev.card, cx - 56 - tw - cardW, ly);
        } else {
          ctx.textAlign = "left";
          const shown = fitText(ctx, text, maxW);
          ctx.fillStyle = INK;
          ctx.fillText(shown, cx + 56 + cardW, ly);
          if (ev.card) drawCardMark(ctx, ev.card, cx + 56, ly);
        }
        ly += EV_LINE_H;
        if (ev.assistName) {
          font(ctx, 400, 23);
          ctx.fillStyle = ink(0.6);
          if (ev.side === "home") {
            ctx.textAlign = "right";
            ctx.fillText(`👟 ${ev.assistName}`, cx - 106, ly);
          } else {
            ctx.textAlign = "left";
            ctx.fillText(`👟 ${ev.assistName}`, cx + 106, ly);
          }
          ly += EV_ASSIST_H;
        }
      });
      ny = ny + nodeHeights[gi] + NODE_GAP;
    }
  }
  drawFootText(ctx, `${data.tournamentName} · WHL`, H);
  await drawQrChip(ctx, data.url, H);
}

// 轮次卡：该轮全部对阵（最多 12 场）+ 块间浅虚线 + 溢出提示
export async function drawRoundCard(canvas: HTMLCanvasElement, data: RoundCardData): Promise<void> {
  canvas.width = CARD_W;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  await ensureShareFonts(SHARE_SANS_STATIC_TEXT + collectShareText(data));

  const sections = roundCardSections(data.matches);
  const mode = data.mode ?? "full";
  const cardTitle =
    sections.twoLeg && mode === "first"
      ? `${data.title} · 首回合`
      : sections.twoLeg && mode === "second"
        ? `${data.title} · 次回合`
        : data.title;
  const rowsStart = headerMetrics(ctx, data.tournamentName, cardTitle) + 16;

  // 两回合轮次按段展示；非两回合（或只拿到一种 leg）退回平铺列表，mode 忽略
  const wanted: { label?: string; matches: ShareMatch[] }[] = sections.twoLeg
    ? mode === "first"
      ? [{ label: "首回合", matches: sections.first }]
      : mode === "second"
        ? [{ label: "次回合", matches: sections.second }]
        : [
            { label: "首回合", matches: sections.first },
            { label: "次回合", matches: sections.second },
            ...(sections.rest.length > 0 ? [{ matches: sections.rest }] : []),
          ]
    : [{ matches: data.matches }];

  // 每段最多 12 场：两回合轮次两段各 12 场，避免次回合被首回合挤掉
  const display = wanted
    .filter((s) => s.matches.length > 0)
    .map((s) => ({ label: s.label, matches: s.matches.slice(0, 12) }));
  const wantedCount = wanted.reduce((a, s) => a + s.matches.length, 0);
  const shownCount = display.reduce((a, s) => a + s.matches.length, 0);
  const overflow = shownCount < wantedCount;

  // 同 slot 的两场归组，次回合行在比分下方显示总比分（次回合主队视角）
  const legsBySlot = new Map<number, ShareMatch[]>();
  for (const m of data.matches) {
    if (m.slot == null || m.leg == null) continue;
    const arr = legsBySlot.get(m.slot) ?? [];
    arr.push(m);
    legsBySlot.set(m.slot, arr);
  }
  const sectionsToDraw = display.map((sec) => ({
    label: sec.label,
    rows: sec.matches.map((m) => {
      const sums = matchSummaryLines(ctx, m);
      let tieNote: string | undefined;
      if (sec.label === "次回合" && m.slot != null) {
        tieNote =
          sectionTieNote(mode, m.leg ?? null, m.status, legsBySlot.get(m.slot) ?? []) ?? undefined;
      }
      return { m, sums, tieNote, advance: matchLineAdvance(sums) + (tieNote ? META_LINE_H : 0) };
    }),
  }));

  // 高度：段标题 56、段间 28、行高按摘要折行/总比分加高；末行下留 44
  let total = 0;
  sectionsToDraw.forEach((sec, si) => {
    if (sec.label) total += 56;
    total += sec.rows.reduce((a, r) => a + r.advance, 0);
    if (si > 0) total += 28;
  });
  const contentEnd =
    sectionsToDraw.length > 0
      ? rowsStart + total - 56 + (overflow ? 46 : 0)
      : rowsStart + 8;
  const H = Math.max(MIN_H, contentEnd + FOOT_H); // 页脚 = 间隙 40 + chip 84 + 底边 27
  canvas.height = H;
  drawBaseBg(ctx, H);
  await drawHeader(ctx, data.tournamentName, cardTitle);

  let my = rowsStart;
  for (let si = 0; si < sectionsToDraw.length; si++) {
    const sec = sectionsToDraw[si];
    if (si > 0) my += 28;
    if (sec.label) {
      sectionLabel(ctx, sec.label, my + 8);
      my += 56;
    }
    for (let i = 0; i < sec.rows.length; i++) {
      const row = sec.rows[i];
      if (i > 0) dashedSeparator(ctx, my - 36);
      await drawMatchLine(ctx, row.m, my, row.sums, row.tieNote);
      my += row.advance;
    }
  }
  if (sectionsToDraw.length === 0) {
    font(ctx, 400, 24);
    ctx.fillStyle = ink(0.5);
    ctx.fillText("本轮还没有安排比赛", HEAD_X, my + 10);
  }
  if (overflow) {
    font(ctx, 400, 20);
    ctx.fillStyle = ink(0.5);
    ctx.textAlign = "center";
    ctx.fillText(`还有 ${wantedCount - shownCount} 场未展示`, CARD_W / 2, my + 4);
    ctx.textAlign = "left";
  }
  drawFootText(ctx, `${data.tournamentName} · WHL`, H);
  await drawQrChip(ctx, data.url, H);
}

// 表卡横向几何（纯函数）：width 缺省 CARD_W(890)；内容区宽 = width − 96（两侧各 48）；QR chip 距右缘 34
export function tableCardMetrics(width?: number): { width: number; contentW: number; chipX: number } {
  const w = width ?? CARD_W;
  return { width: w, contentW: w - HEAD_X * 2, chipX: chipX(w) };
}

// 表卡列布局（纯函数）：按权重归一化分配内容宽，左缘从内容区左界起
export function tableColumnLayout(
  weights: number[],
  width?: number,
): { colWs: number[]; colLeft: number[] } {
  const { contentW } = tableCardMetrics(width);
  const wsum = weights.reduce((a, b) => a + b, 0);
  // 权重和 <= 0（全 0 / 负数 / NaN）时退化为均分，避免 NaN 或负列宽
  const colWs =
    wsum > 0
      ? weights.map((wt) => (wt / wsum) * contentW)
      : weights.map(() => contentW / weights.length);
  let acc = HEAD_X;
  const colLeft = colWs.map((cw) => {
    const l = acc;
    acc += cw;
    return l;
  });
  return { colWs, colLeft };
}

// 队徽列预载地址（纯函数）：与 shown 行平行；缺项 / null badge / 无 logoUrl → null（不 loadImg）
export function tableBadgeLogoUrls(
  badges: (ShareTeam | null)[] | undefined,
  shownCount: number,
): (string | null)[] {
  const out: (string | null)[] = [];
  for (let i = 0; i < shownCount; i++) {
    const u = badges?.[i]?.logoUrl;
    out.push(u ? u : null);
  }
  return out;
}

// 队徽列格子定位（纯函数）：列内水平居中、行内垂直居中
export function tableBadgeBox(
  colLeft: number,
  colW: number,
  rowY: number,
  rowH: number,
  size: number,
): { x: number; y: number } {
  return { x: colLeft + colW / 2 - size / 2, y: rowY + (rowH - size) / 2 };
}

// 行内文本避让预算（纯函数）：队徽列不画文本，按徽标盒宽（默认 32）参与邻列避让；
// 与 row[badgeCol] 文本为空还是超长无关，名次/队名的右界都按徽标左缘收幅
export function tableBudgetWidths(
  measured: number[],
  badgeCol: number | null,
  badgeSize = 32,
): number[] {
  return measured.map((w, ci) => (ci === badgeCol ? badgeSize : w));
}

// 加粗列（纯函数）：默认末列（积分）；末列恰好是队徽专用列时回退前一列，避免静默加粗不画文本的队徽列
export function tableStrongCol(
  strongCol: number | undefined,
  colCount: number,
  badgeCol: number | null,
): number {
  if (strongCol != null) return strongCol;
  const last = colCount - 1;
  return badgeCol != null && last === badgeCol ? last - 1 : last;
}

// 通用表卡：积分榜 / 球员球队榜单共用
export async function drawTableCard(canvas: HTMLCanvasElement, data: TableCardData): Promise<void> {
  const { width, contentW } = tableCardMetrics(data.width);
  canvas.width = width;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  await ensureShareFonts(SHARE_SANS_STATIC_TEXT + collectShareText(data));

  const rowH = 64;
  const GROUP_LABEL_H = 52; // 组标行（18 间距 + 34 标高）
  const GROUP_HEADER_H = 44; // 每组自带表头行
  const groupsMode = !!data.groups && data.groups.length > 1;
  const flatAll = groupsMode ? data.groups!.flatMap((g) => g.rows) : data.rows ?? [];
  // 行上限 40（原来 20 截掉了大组积分榜；画布高度随行数自适应，扫码兜底仍留）
  const shown = flatAll.slice(0, 40);
  const overflow = flatAll.length > shown.length;
  const zones = data.zones;
  const rowColors = zones?.rowColors ?? [];
  // 分隔线只跟随展示出来的行；strip 图例单行（名称区间并排）
  const shownDividers =
    zones?.style === "divider" ? zones.dividers.filter((d) => d.afterRow < shown.length) : [];
  const legend = zones?.style === "strip" ? zones.legend : [];
  const dividerExtra = shownDividers.length * 26;
  const rowsStart = headerMetrics(ctx, data.tournamentName, data.title, width) + 22;
  // 展示序列：单表 = 表头+行；分组 = 每组（组标+表头+行），行 idx 对应扁平序（rowColors/dividers）
  const items: (
    | { k: "label"; text: string }
    | { k: "header" }
    | { k: "row"; row: string[]; idx: number }
  )[] = [];
  if (groupsMode) {
    let off = 0;
    let budget = shown.length;
    for (const g of data.groups!) {
      const take = Math.min(g.rows.length, budget);
      if (take <= 0) break;
      items.push({ k: "label", text: g.label });
      items.push({ k: "header" });
      g.rows.slice(0, take).forEach((r, i) => items.push({ k: "row", row: r, idx: off + i }));
      off += g.rows.length;
      budget -= take;
    }
  } else {
    items.push({ k: "header" });
    shown.forEach((r, i) => items.push({ k: "row", row: r, idx: i }));
  }
  const contentEnd =
    rowsStart +
    items.reduce(
      (s, it) => s + (it.k === "label" ? GROUP_LABEL_H : it.k === "header" ? GROUP_HEADER_H : rowH),
      0,
    ) +
    (overflow ? 44 : 0) +
    dividerExtra;
  const H = Math.max(MIN_H, contentEnd + FOOT_H);
  canvas.height = H;
  drawBaseBg(ctx, H, width);
  await drawHeader(ctx, data.tournamentName, data.title, width);

  const x = HEAD_X;
  const w = contentW;
  const weights = data.colWidths ?? data.columns.map(() => 1);
  const { colWs, colLeft } = tableColumnLayout(weights, width);
  // 名称列左对齐（默认第 1 列），其余居中
  const rawName = data.nameCol ?? 1;
  const nameCols = new Set(Array.isArray(rawName) ? rawName : [rawName]);
  const cellX = (ci: number) => colLeft[ci] + (nameCols.has(ci) ? 16 : colWs[ci] / 2);
  // 近 5 场圆点列：圆点锚在列右缘（8 = 本函数里文字预算用的右界 x + w - 8），
  // 表头也跟着右对齐 —— 缺场次的行从左边参差，最近一场始终上下对齐
  const formRight = data.formCol == null ? 0 : colLeft[data.formCol] + colWs[data.formCol] - 8;
  // 队徽列（如积分榜「球队」列）：徽标占掉列内一段宽度，名称列文本起点与预算同步右移
  const logoUrls = data.logos ?? [];
  const logoCol = data.logos ? data.logoCol ?? [...nameCols][0] ?? null : null;
  // 队徽专用列（如积分榜「下轮」）：整列不走文本，居中画队徽/「—」；不参与 logoCol 的左内边距逻辑
  const rawBadgeCol = data.badgeCol;
  const badgeCol =
    rawBadgeCol != null && rawBadgeCol >= 0 && rawBadgeCol < colWs.length ? rawBadgeCol : null;
  const badges = data.badges ?? [];
  const BADGE = 32;
  const BADGE_GAP = 10;
  // 队名与右邻列（数字列）的最小间距：比数字列之间的 GAP 更宽，长队名不贴着下一列数字（用户要的呼吸感）
  const NAME_GAP = 20;
  // 名称列右界还要收回本列内这么多：长名顶满时也不越到本列右缘，留出列与列之间的呼吸
  const NAME_EDGE_PAD = 6;
  const padL = (ci: number) => 16 + (ci === logoCol ? BADGE + BADGE_GAP : 0);
  const nameX = (ci: number) => cellX(ci) + (ci === logoCol ? BADGE + BADGE_GAP : 0);
  // 队徽并发预载（原队名列 + 队徽专用列并行）：串行 await 会让每行各付一次图片往返（12 行 = 12 次）
  const badgeLogoSrcs = badgeCol == null ? [] : tableBadgeLogoUrls(data.badges, shown.length);
  const logoImgsP: Promise<(HTMLImageElement | null)[]> =
    logoCol == null
      ? Promise.resolve([])
      : Promise.all(
          shown.map((_, i) => {
            const u = logoUrls[i];
            return u ? loadImg(u) : Promise.resolve(null);
          }),
        );
  const badgeImgsP: Promise<(HTMLImageElement | null)[]> =
    badgeCol == null
      ? Promise.resolve([])
      : Promise.all(badgeLogoSrcs.map((u) => (u ? loadImg(u) : Promise.resolve(null))));
  const [logoImgs, badgeImgs] = await Promise.all([logoImgsP, badgeImgsP]);

  ctx.textBaseline = "middle";
  let ry = rowsStart;
  for (const it of items) {
    if (it.k === "label") {
      sectionLabel(ctx, it.text, ry + 26);
      ry += GROUP_LABEL_H;
      continue;
    }
    if (it.k === "header") {
      // 表头：素灰 600/22 无底罩
      font(ctx, 600, 22);
      ctx.fillStyle = ink(0.6);
      ctx.textBaseline = "middle";
      data.columns.forEach((c, i) => {
        ctx.textAlign = nameCols.has(i) ? "left" : i === data.formCol ? "right" : "center";
        ctx.fillText(c, i === data.formCol ? formRight : cellX(i), ry + 18);
      });
      ry += GROUP_HEADER_H;
      continue;
    }
    const row = it.row;
    ctx.textBaseline = "middle";
    const zc = zones?.style === "strip" ? (rowColors[it.idx] ?? null) : null;
    if (zc) {
      // strip：整行 tint（全出血）+ 左缘 4px 色条
      ctx.fillStyle = hexToRgba(zc, 0.09);
      ctx.fillRect(0, ry, width, rowH);
      ctx.fillStyle = zc;
      ctx.fillRect(0, ry, 4, rowH);
    }
    // 逐行量宽后协商预算：数字列居中、可向两侧邻列的留白扩界（修两位数名次被截成「1…」），
    // 名称列右界收到右邻列文本左缘（修长队名压到「赛」列数字上）。
    const strong = tableStrongCol(data.strongCol, row.length, badgeCol);
    // 数字列走等宽（与站点表格一致），名称列仍是正文栈；400/24 列里夹的中文会落到雅黑
    const fonts = row.map((_, ci): [number, number, string] =>
      ci === strong
        ? [800, 28, FONT_NUM]
        : nameCols.has(ci)
          ? [700, 26, FONT]
          : [400, 24, FONT_NUM],
    );
    const tw = tableBudgetWidths(
      row.map((cell, ci) => {
        if (ci === badgeCol) return 0; // 队徽列不走文本量宽，预算恒按徽标盒宽
        font(ctx, fonts[ci][0], fonts[ci][1], fonts[ci][2]);
        return ctx.measureText(cell).width;
      }),
      badgeCol,
      BADGE,
    );
    // 相邻数字文本的最小间距（列里文字都居中，这个值直接决定两块数字之间的留白）：
    // 预算 = 2×min(左距, 右距)，两侧各让 GAP。12 是「3 位数之间也不贴住」的下限：
    // 数字列按 3 位数定宽（≈54px）后，两位数的实际空档 ≈25px，GAP 只在 3 位数的行上生效
    const GAP = 12;
    const cellMax = row.map((_, ci) => colWs[ci] - 16);
    const nameDrawn = new Map<number, number>();
    nameCols.forEach((ci) => {
      if (ci === badgeCol) return; // 队徽列不参与文本预算协商
      const start = colLeft[ci] + padL(ci);
      const rightEdge =
        ci + 1 < row.length && !nameCols.has(ci + 1)
          ? colLeft[ci + 1] + colWs[ci + 1] / 2 - tw[ci + 1] / 2 - NAME_GAP
          : x + w - 8;
      // 两个都是「不许超过」的上界（本列右缘、与右邻数字文本的 NAME_GAP 间距），取小的那个：
      // 用 max 会让长队名吃掉数字列预留的间距，把右邻两位数字挤成「2…」（800 宽下暴露）
      cellMax[ci] = Math.max(0, Math.min(colWs[ci] - padL(ci) - NAME_EDGE_PAD, rightEdge - start));
      // 名称实际画出的宽度：fitNameCell 会缩字号/省略号，拿未缩的 tw 当宽度会把右邻数字列的
      // 预算算窄，一位数被截成「5…」（NAME_GAP 放宽后暴露；fitNameCell 退出时 ctx.font 即实际字号）
      nameDrawn.set(ci, ctx.measureText(fitNameCell(ctx, row[ci], cellMax[ci], 700, 26)).width);
    });
    row.forEach((_, ci) => {
      if (nameCols.has(ci) || ci === badgeCol) return; // 名称列与队徽列都不参与数字列预算协商
      const c = colLeft[ci] + colWs[ci] / 2;
      const edgeL =
        ci === 0
          ? x + 2
          : nameCols.has(ci - 1)
            ? colLeft[ci - 1] + padL(ci - 1) + (nameDrawn.get(ci - 1) ?? 0) + NAME_GAP
            : colLeft[ci - 1] + colWs[ci - 1] / 2 + tw[ci - 1] / 2 + GAP;
      const edgeR =
        ci === row.length - 1
          ? x + w - 2
          : nameCols.has(ci + 1)
            ? colLeft[ci + 1] + 16 - GAP
            : colLeft[ci + 1] + colWs[ci + 1] / 2 - tw[ci + 1] / 2 - GAP;
      cellMax[ci] = Math.max(12, 2 * Math.min(c - edgeL, edgeR - c));
    });
    // 队徽：画在名称列文本左侧，行高 64 内垂直居中（缺徽走队名 hash 色块 + 首字）
    if (logoCol != null && logoCol < row.length) {
      await drawTeamBadge(
        ctx,
        { name: row[logoCol], logoUrl: logoUrls[it.idx] ?? null },
        colLeft[logoCol] + 16,
        ry + (rowH - BADGE) / 2,
        BADGE,
        logoImgs[it.idx] ?? null,
      );
    }
    // 队徽专用列：列内居中 32px 徽标（缺徽走既有色块+首字回落）；空/缺项画居中灰色「—」
    if (badgeCol != null) {
      const badge = badges[it.idx] ?? null;
      if (badge) {
        const box = tableBadgeBox(colLeft[badgeCol], colWs[badgeCol], ry, rowH, BADGE);
        await drawTeamBadge(ctx, badge, box.x, box.y, BADGE, badgeImgs[it.idx] ?? null);
      } else {
        font(ctx, 400, 24);
        ctx.fillStyle = ink(0.4);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("—", colLeft[badgeCol] + colWs[badgeCol] / 2, ry + rowH / 2 + 1);
      }
    }
    row.forEach((cell, ci) => {
      if (ci === badgeCol) return; // 队徽列只画徽标/「—」，不走文本
      ctx.textAlign = nameCols.has(ci) ? "left" : "center";
      font(ctx, fonts[ci][0], fonts[ci][1], fonts[ci][2]);
      ctx.fillStyle =
        zc && (ci === 0 || nameCols.has(ci)) ? zc : ci === strong ? INK : ink(0.85);
      if (nameCols.has(ci)) {
        // 名称列：整名优先（字号缩档），极端长名才省略号（用户反馈 Sergej Milinković-Savić 类）
        ctx.fillText(fitNameCell(ctx, cell, cellMax[ci], 700, 26), nameX(ci), ry + rowH / 2 + 1);
      } else {
        ctx.fillText(fitText(ctx, cell, cellMax[ci]), cellX(ci), ry + rowH / 2 + 1);
      }
    });
    // 近 5 场圆点：按轮次正序从左往右（最近一场在最右），整组锚在列右缘 —— 场次少的行
    // 左边参差、最近一场上下对齐（居中会左右都不齐，用户反馈改右对齐）；一场未完画「—」
    if (data.formCol != null) {
      const form = data.forms?.[it.idx] ?? [];
      if (form.length === 0) {
        font(ctx, 400, 24);
        ctx.fillStyle = ink(0.4);
        ctx.textAlign = "right";
        ctx.fillText("—", formRight, ry + rowH / 2 + 1);
      } else {
        const d = 12;
        const gap = 4;
        const total = form.length * d + (form.length - 1) * gap;
        let dx = formRight - total;
        for (const f of form) {
          ctx.beginPath();
          ctx.arc(dx + d / 2, ry + rowH / 2, d / 2, 0, Math.PI * 2);
          ctx.fillStyle = FORM_DOT_COLORS[f];
          ctx.fill();
          dx += d + gap;
        }
      }
    }
    ry += rowH;
    // 行底 1px 细线（无斑马纹）
    ctx.fillStyle = BORDER;
    ctx.fillRect(0, ry - 1, width, 1);
    // 区间分隔线：名次区间末行之后画线+右侧标签 chip（divider 样式）
    if (zones?.style === "divider") {
      for (const d of shownDividers) {
        if (d.afterRow !== it.idx) continue;
        ctx.fillStyle = d.color;
        ctx.fillRect(x, ry + 12, w, 2);
        font(ctx, 600, 18);
        const dw = ctx.measureText(d.name).width;
        const pw = dw + 20;
        roundRectPath(ctx, x + w - pw, ry + 1, pw, 25, 12);
        ctx.fill();
        ctx.fillStyle = readableTextOn(d.color);
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(d.name, x + w - pw + 10, ry + 14);
        ry += 26;
      }
    }
  }
  if (overflow) {
    font(ctx, 400, 20);
    ctx.fillStyle = ink(0.5);
    ctx.textAlign = "center";
    ctx.fillText(`仅展示前 ${shown.length} 项，扫码看完整榜单`, width / 2, ry + 12);
    ctx.textAlign = "left";
    ry += 44;
  }
  if (legend.length > 0) drawFootLegend(ctx, legend, H, width);
  else drawFootText(ctx, `${data.tournamentName} · WHL`, H, width);
  await drawQrChip(ctx, data.url, H, width);
}

export function downloadCanvas(canvas: HTMLCanvasElement, filename: string): void {
  canvas.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }, "image/png");
}

// 新闻卡：头条对撞风格——kicker + 标题自动换行 + 大比分对阵 + 品牌底纹
export interface NewsCardData {
  kicker: string; // 「WHL 头版 · 半决赛」
  title: string;
  homeTeam?: string;
  awayTeam?: string;
  score?: string; // "2:0"
  tournamentName?: string; // 页脚左字，缺省用「WHL 头版」
  url: string;
}

// 暗纹方案（新闻卡专用，卡面素底太光的点缀）
export type NewsTexture = "none" | "dots" | "stripes" | "wm" | "pitch";

const NEWS_TEXTURES: NewsTexture[] = ["dots", "stripes", "wm", "pitch"];

async function drawNewsTexture(
  ctx: CanvasRenderingContext2D,
  h: number,
  kind: NewsTexture,
): Promise<void> {
  if (kind === "none") return;
  ctx.save();
  roundRectPath(ctx, 0, 0, CARD_W, h, 14);
  ctx.clip();
  if (kind === "dots") {
    // 细点阵：错排两行 halftone，印刷网点质感
    ctx.fillStyle = ink(0.05);
    const gap = 48;
    for (let gy = 40; gy < h - 30; gy += gap) {
      const off = (Math.round(gy / gap) % 2) * (gap / 2);
      for (let gx = 40 + off; gx < CARD_W - 20; gx += gap) {
        ctx.beginPath();
        ctx.arc(gx, gy, 1.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (kind === "stripes") {
    // 45° 斜细纹
    ctx.strokeStyle = ink(0.035);
    ctx.lineWidth = 3;
    for (let d = -h; d < CARD_W + h; d += 36) {
      ctx.beginPath();
      ctx.moveTo(d, 0);
      ctx.lineTo(d + h, h);
      ctx.stroke();
    }
  } else if (kind === "wm") {
    // WHL 徽标线稿水印：灰度后 Sobel 描边成线稿，墨色细线压右下角
    const img = await loadImg(whlLogoUrl);
    if (img) {
      const size = 420;
      const ratio = 372 / img.width;
      const off = document.createElement("canvas");
      off.width = img.width;
      off.height = img.height;
      const octx = off.getContext("2d");
      if (octx) {
        // 裁掉徽标底部自带的奶色 swoosh 底纹（y≥373），线稿化后视觉上像噪点
        const cut = 372;
        off.width = img.width;
        off.height = cut;
        octx.drawImage(img, 0, 0, img.width, cut, 0, 0, img.width, cut);
        const src = octx.getImageData(0, 0, off.width, off.height);
        const n = src.width * src.height;
        // 亮度×透明度作灰度场（透明处趋白）
        const g = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const a = src.data[i * 4 + 3] / 255;
          const lum =
            (0.299 * src.data[i * 4] + 0.587 * src.data[i * 4 + 1] + 0.114 * src.data[i * 4 + 2]) /
            255;
          g[i] = lum * a + (1 - a);
        }
        const out = octx.createImageData(src.width, src.height);
        const E = new Float32Array(n);
        for (let y = 1; y < src.height - 1; y++) {
          for (let x = 1; x < src.width - 1; x++) {
            const i = y * src.width + x;
            const gx =
              g[i - src.width - 1] + 2 * g[i - 1] + g[i + src.width - 1] -
              (g[i - src.width + 1] + 2 * g[i + 1] + g[i + src.width + 1]);
            const gy =
              g[i - src.width - 1] + 2 * g[i - src.width] + g[i - src.width + 1] -
              (g[i + src.width - 1] + 2 * g[i + src.width] + g[i + src.width + 1]);
            const mag = Math.hypot(gx, gy);
            E[i] = mag > 0.38 ? mag : 0;
          }
        }
        // 去孤立噪点：8 邻域内不足 2 个边像素的边剔除（跑两轮，收掉小噪簇）
        for (let pass = 0; pass < 2; pass++) {
          for (let y = 1; y < src.height - 1; y++) {
            for (let x = 1; x < src.width - 1; x++) {
              const i = y * src.width + x;
              if (E[i] === 0) continue;
              let c = 0;
              for (const d of [-src.width - 1, -src.width, -src.width + 1, -1, 1, src.width - 1, src.width, src.width + 1]) {
                if (E[i + d] > 0) c++;
              }
              if (c < 2) E[i] = 0;
            }
          }
        }
        // 连通域面积过滤：不足 6px 的边组件是噪块，整体剔除
        {
          const seen = new Uint8Array(n);
          const comp: number[] = [];
          for (let i0 = 0; i0 < n; i0++) {
            if (E[i0] === 0 || seen[i0]) continue;
            comp.length = 0;
            comp.push(i0);
            seen[i0] = 1;
            let head = 0;
            while (head < comp.length) {
              const i = comp[head++];
              for (const d of [-src.width - 1, -src.width, -src.width + 1, -1, 1, src.width - 1, src.width, src.width + 1]) {
                if (E[i + d] > 0 && !seen[i + d]) {
                  seen[i + d] = 1;
                  comp.push(i + d);
                }
              }
            }
            if (comp.length < 6) for (const i of comp) E[i] = 0;
          }
        }
        // flood-fill：从画布四边漫过非边像素，没被漫到的封闭区是形状内部 → 极浅填充
        const outside = new Uint8Array(n);
        const stack: number[] = [];
        for (let x = 0; x < src.width; x++) {
          stack.push(x, (src.height - 1) * src.width + x);
        }
        for (let y = 0; y < src.height; y++) {
          stack.push(y * src.width, y * src.width + src.width - 1);
        }
        while (stack.length > 0) {
          const i = stack.pop() as number;
          if (outside[i] || E[i] > 0) continue;
          outside[i] = 1;
          const x = i % src.width;
          if (x > 0) stack.push(i - 1);
          if (x < src.width - 1) stack.push(i + 1);
          if (i >= src.width) stack.push(i - src.width);
          if (i < n - src.width) stack.push(i + src.width);
        }
        for (let i = 0; i < n; i++) {
          if (E[i] > 0) {
            out.data[i * 4] = 34;
            out.data[i * 4 + 1] = 33;
            out.data[i * 4 + 2] = 29;
            out.data[i * 4 + 3] = Math.min(255, E[i] * 400);
          } else if (!outside[i]) {
            out.data[i * 4] = 34;
            out.data[i * 4 + 1] = 33;
            out.data[i * 4 + 2] = 29;
            out.data[i * 4 + 3] = 30; // 内部极浅填充
          }
        }
        octx.putImageData(out, 0, 0);
        ctx.globalAlpha = 0.3;
        ctx.drawImage(off, CARD_W - size - 30, h - size * ratio - 40, size, size * ratio);
        ctx.globalAlpha = 1;
      }
    }
  } else if (kind === "pitch") {
    // 球场线稿：大圆 + 中线 + 中圈
    ctx.strokeStyle = ink(0.05);
    ctx.lineWidth = 2;
    const cx = CARD_W / 2;
    const cy = h / 2 + 70;
    ctx.beginPath();
    ctx.arc(cx, cy, 250, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, 90, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, cy);
    ctx.lineTo(CARD_W, cy);
    ctx.stroke();
  }
  ctx.restore();
}

function wrapNewsTitle(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const ch of text) {
    if (cur && ctx.measureText(cur + ch).width > maxWidth) {
      lines.push(cur);
      cur = ch;
      if (lines.length === maxLines) {
        cur = "";
        break;
      }
    } else {
      cur += ch;
    }
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  else if (cur) {
    // 没写完的尾巴挂到末行省略号
    lines[lines.length - 1] = lines[lines.length - 1] + "…";
  } else if (lines.length === maxLines && lines.join("").length < text.length) {
    const last = lines[lines.length - 1];
    lines[lines.length - 1] = last.slice(0, -1) + "…";
  }
  return lines;
}

export async function drawNewsCard(
  canvas: HTMLCanvasElement,
  data: NewsCardData,
  texture?: NewsTexture,
): Promise<void> {
  // 未指定暗纹时四选一随机（dots/stripes/wm/pitch）
  const tex: NewsTexture = texture ?? NEWS_TEXTURES[Math.floor(Math.random() * NEWS_TEXTURES.length)];
  // 先量内容定高（content-hugging），再铺底/暗纹
  canvas.width = CARD_W;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  await ensureShareFonts(SHARE_SANS_STATIC_TEXT + collectShareText(data));

  font(ctx, 600, 44, FONT_DISPLAY);
  const lines = wrapNewsTitle(ctx, data.title, CARD_W - 96, 3);
  const yAfterTitle = 188 + lines.length * 58;
  const contentEnd = data.score ? yAfterTitle + 226 : yAfterTitle - 30;
  const H = Math.max(MIN_H, contentEnd + FOOT_H);
  canvas.height = H;
  drawBaseBg(ctx, H);
  await drawNewsTexture(ctx, H, tex);

  font(ctx, 700, 26);
  ctx.fillStyle = ACCENT;
  ctx.textBaseline = "alphabetic";
  setLetterSpacing(ctx, "3px");
  ctx.fillText(data.kicker, HEAD_X, 118);
  setLetterSpacing(ctx, "0px");

  font(ctx, 600, 44, FONT_DISPLAY);
  ctx.fillStyle = INK;
  let y = 188;
  for (const ln of lines) {
    ctx.fillText(ln, HEAD_X, y);
    y += 58;
  }

  if (data.score) {
    ctx.textAlign = "center";
    // 大比分走正文栈（v5.8.3）；位数越多越宽，先量后缩，别顶出 96px 边距
    font(ctx, 800, 110);
    const scoreW = ctx.measureText(data.score).width;
    if (scoreW > CARD_W - 96) {
      font(ctx, 800, Math.max(64, Math.floor((110 * (CARD_W - 96)) / scoreW)));
    }
    ctx.fillStyle = INK;
    ctx.fillText(data.score, CARD_W / 2, y + 140);
    font(ctx, 600, 32);
    ctx.fillStyle = ink(0.75);
    ctx.fillText(`${data.homeTeam ?? ""}  vs  ${data.awayTeam ?? ""}`, CARD_W / 2, y + 200);
    ctx.textAlign = "left";
  }

  drawFootText(ctx, `${data.tournamentName ?? "WHL 头版"} · WHL`, H);
  await drawQrChip(ctx, data.url, H);
}
