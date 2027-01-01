// 公平竞赛积分：黄牌 × 黄牌系数 + 红牌 × 红牌系数（默认黄 1、红 2，低者靠前）。
// 牌数口径与 worker/lib/topstats.ts 一致：只统计 yellow / red / red_2y；
// 同场同人存在 red_2y 时该场 yellow 不计黄牌（第二张黄牌只算 1 次红牌）。
// 解析、校验、积分计算都放 shared，worker（配置读取/PATCH）与前端共用。

export interface FairPlayCoeffs {
  yellow: number;
  red: number;
}

export const DEFAULT_FAIR_PLAY_COEFFS: FairPlayCoeffs = { yellow: 1, red: 2 };

const MIN_COEFF = 0;
const MAX_COEFF = 99;

function isCoeff(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= MIN_COEFF && v <= MAX_COEFF;
}

/** 宽松读：缺省/非法字段逐项回退默认值，用于配置读取 */
export function normalizeFairPlayCoeffs(raw: unknown): FairPlayCoeffs {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_FAIR_PLAY_COEFFS };
  }
  const r = raw as Record<string, unknown>;
  return {
    yellow: isCoeff(r.yellow) ? r.yellow : DEFAULT_FAIR_PLAY_COEFFS.yellow,
    red: isCoeff(r.red) ? r.red : DEFAULT_FAIR_PLAY_COEFFS.red,
  };
}

/** 严格校验：必须为对象且 yellow/red 都是 0–99 的整数，否则 null（PATCH 用） */
export function parseFairPlayCoeffs(raw: unknown): FairPlayCoeffs | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isCoeff(r.yellow) || !isCoeff(r.red)) return null;
  return { yellow: r.yellow, red: r.red };
}

export function fairPlayPoints(
  yellows: number,
  reds: number,
  coeffs: FairPlayCoeffs = DEFAULT_FAIR_PLAY_COEFFS
): number {
  return yellows * coeffs.yellow + reds * coeffs.red;
}

export interface FairPlayCardEvent {
  matchId: number;
  round?: number;
  entryId: number;
  playerId: number | null;
  type: string;
}

/** 返回 entryId → 公平竞赛积分；仅统计 yellow/red/red_2y，排除同场同人 red_2y 对应的 yellow */
export function fairPlayByEntry(
  events: readonly FairPlayCardEvent[],
  coeffs: FairPlayCoeffs = DEFAULT_FAIR_PLAY_COEFFS
): Map<number, number> {
  // 两黄变一红口径：先收集所有 red_2y 的「场次:球员」键，其同场黄牌不重复计黄
  const twoYellow = new Set<string>();
  for (const e of events) {
    if (e.type === "red_2y") twoYellow.add(`${e.matchId}:${e.playerId}`);
  }
  const cards = new Map<number, { yellows: number; reds: number }>();
  for (const e of events) {
    const isYellow = e.type === "yellow" && !twoYellow.has(`${e.matchId}:${e.playerId}`);
    const isRed = e.type === "red" || e.type === "red_2y";
    if (!isYellow && !isRed) continue;
    const c = cards.get(e.entryId) ?? { yellows: 0, reds: 0 };
    if (isYellow) c.yellows += 1;
    else c.reds += 1;
    cards.set(e.entryId, c);
  }
  const out = new Map<number, number>();
  for (const [entryId, c] of cards) {
    out.set(entryId, fairPlayPoints(c.yellows, c.reds, coeffs));
  }
  return out;
}
