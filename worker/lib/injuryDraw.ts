// 伤病抽选纯函数：先抽 out_days，再按天数池抽伤名。
// 口径见 docs/superpowers/specs/2026-12-01-injury-schedule-integration-design.md §8.2。
//
// - 随机源一律由调用方注入 randomInt(min, max)（crypto / random.org 适配器），
//   本文件不读全局随机源、不读 DB、不读环境变量，便于测试与复算；
// - 53 模式只走两段式，84 模式只走分桶，二者互不回退（spec §8.1）；
// - 伤名池按 minDays/maxDays 选，不按 severity 过滤：severity 只决定时长分布。
import {
  INJURY_CATALOG_VERSION,
  INJURY_HARD_MAX_OUT_DAYS,
  InjuryCatalogGapError,
  injuryDrawPool,
  pickInjuryNameAt,
  type InjuryDrawV2,
  type InjuryDurationPolicy,
  type InjurySeverity,
} from "../../shared/injuries";

export type RandomInt = (min: number, max: number) => number;

export interface DrawInjuryArgs {
  severity: InjurySeverity;
  maxOutDays: 53 | 84;
  randomInt: RandomInt;
  avoidInjuryName?: string | null;
}

export interface DrawInjuryResult {
  injuryName: string;
  outDays: number;
  draw: InjuryDrawV2;
}

/** 轻伤：1–18 天（含 1 天；1 天伤覆盖受伤次日的比赛，窗口由日历层展开）。 */
export const MINOR_MIN_OUT_DAYS = 1;
export const MINOR_MAX_OUT_DAYS = 18;

/** 重伤 84 模式的分桶：ticket 1..1000，按顺序累计命中；weight 之和必须为 1000。 */
export interface MajorBucket84 {
  minDays: number;
  maxDays: number;
  weight: number;
  label: string;
}

export const MAJOR_BUCKETS_84: readonly MajorBucket84[] = [
  { minDays: 11, maxDays: 21, weight: 450, label: "11-21" },
  { minDays: 22, maxDays: 35, weight: 350, label: "22-35" },
  { minDays: 36, maxDays: 45, weight: 120, label: "36-45" },
  { minDays: 46, maxDays: 53, weight: 50, label: "46-53" },
  { minDays: 54, maxDays: 70, weight: 25, label: "54-70" },
  { minDays: 71, maxDays: 84, weight: 5, label: "71-84" },
];

export const MAJOR_BUCKETS_84_TOTAL = 1000;

export function durationPolicyOf(maxOutDays: 53 | 84): InjuryDurationPolicy {
  return maxOutDays === 53 ? "two_stage_53" : "buckets_84";
}

function assertMaxOutDays(maxOutDays: number): asserts maxOutDays is 53 | 84 {
  if (maxOutDays !== 53 && maxOutDays !== 84) {
    throw new Error(`invalid_max_out_days: ${maxOutDays}（只允许 53 或 84）`);
  }
}

// 抽一个 [min,max] 整数，并校验注入源真的落在区间内：
// 适配器写错时尽早炸，而不是把越界天数写进 DB。
function drawInt(
  randomInt: RandomInt,
  min: number,
  max: number,
  field: string,
): number {
  const value = randomInt(min, max);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `randomInt(${min}, ${max}) 返回 ${String(value)}（${field} 越界或不是整数）`,
    );
  }
  return value;
}

/** 轻伤时长：randomInt(1, 18)。 */
export function drawMinorDays(randomInt: RandomInt): number {
  return drawInt(randomInt, MINOR_MIN_OUT_DAYS, MINOR_MAX_OUT_DAYS, "duration");
}

export interface DurationDraw {
  outDays: number;
  durationFirst?: number;
  durationSecond?: number;
  durationTicket?: number;
  durationBucket?: string;
}

/**
 * 53 模式重伤两段式（spec §8.2）：
 * first = randomInt(11,40)；first < 40 直接取 first；
 * first = 40 再抽 second = randomInt(40,53)，取 second。
 * 因此 11–39 各 1/30，40–53 各 1/420。
 */
export function drawMajorDuration53(randomInt: RandomInt): DurationDraw {
  const durationFirst = drawInt(randomInt, 11, 40, "durationFirst");
  if (durationFirst < 40) {
    return { outDays: durationFirst, durationFirst };
  }
  const durationSecond = drawInt(randomInt, 40, 53, "durationSecond");
  return { outDays: durationSecond, durationFirst, durationSecond };
}

/** rollMajorDays53：只要天数时的入口（drawMajorDuration53 的薄封装）。 */
export function rollMajorDays53(randomInt: RandomInt): number {
  return drawMajorDuration53(randomInt).outDays;
}

/**
 * 84 模式重伤分桶（spec §8.2）：
 * ticket = randomInt(1,1000)，按 45% / 35% / 12% / 5% / 2.5% / 0.5% 选桶，
 * 再在桶内均匀抽一天。54+ 合计 3%，71+ 0.5%。
 */
export function drawMajorDuration84(randomInt: RandomInt): DurationDraw {
  const durationTicket = drawInt(
    randomInt,
    1,
    MAJOR_BUCKETS_84_TOTAL,
    "durationTicket",
  );
  let acc = 0;
  let bucket: MajorBucket84 | null = null;
  for (const it of MAJOR_BUCKETS_84) {
    acc += it.weight;
    if (durationTicket <= acc) {
      bucket = it;
      break;
    }
  }
  if (!bucket) {
    /* istanbul ignore next -- ticket 已限定在 1..1000，权重和恒为 1000 */
    throw new RangeError(`durationTicket=${durationTicket} 未命中任何桶`);
  }
  const outDays = drawInt(randomInt, bucket.minDays, bucket.maxDays, "durationDays");
  return {
    outDays,
    durationTicket,
    durationBucket: bucket.label,
  };
}

/** rollMajorDays84：只要天数时的入口（drawMajorDuration84 的薄封装）。 */
export function rollMajorDays84(randomInt: RandomInt): number {
  return drawMajorDuration84(randomInt).outDays;
}

/**
 * 抽一次完整伤病：severity 决定时长分布，out_days 决定伤名池。
 * 返回的 draw 是 v2 审计元数据（catalogVersion/时长/票号/池大小），不参与复算。
 */
export function drawInjury(args: DrawInjuryArgs): DrawInjuryResult {
  const { severity, maxOutDays, randomInt, avoidInjuryName } = args;
  assertMaxOutDays(maxOutDays);

  const duration: DurationDraw =
    severity === "minor"
      ? { outDays: drawMinorDays(randomInt) }
      : maxOutDays === 53
        ? drawMajorDuration53(randomInt)
        : drawMajorDuration84(randomInt);

  // 天数先定，再按天数取池；池空时 pickInjuryNameAt 抛 InjuryCatalogGapError（500 catalog_gap）。
  // 这里先取池拿 total/poolCount，保证 draw 元数据与真正抽名的池完全一致。
  const pool = injuryDrawPool(duration.outDays, avoidInjuryName);
  if (pool.length === 0) throw new InjuryCatalogGapError(duration.outDays);
  const nameTotal = pool.reduce((sum, it) => sum + it.weight, 0);
  const nameTicket = drawInt(randomInt, 1, nameTotal, "nameTicket");
  const picked = pickInjuryNameAt(duration.outDays, nameTicket, avoidInjuryName);

  const draw: InjuryDrawV2 = {
    v: 2,
    catalogVersion: INJURY_CATALOG_VERSION,
    maxOutDays,
    durationPolicy: durationPolicyOf(maxOutDays),
    ...duration,
    nameTicket,
    nameTotal,
    namePoolCount: pool.length,
  };

  return { injuryName: picked.name, outDays: duration.outDays, draw };
}

/**
 * spec §8.2 的抽选入口：路由 /roll 用它（或直接 drawInjury，二者同契约）。
 * maxOutDays 只允许 53/84；越界视为服务端配置错误。
 */
export function rollInjury(args: DrawInjuryArgs): DrawInjuryResult {
  return drawInjury(args);
}

/** 目录硬上限导出给路由做 outDays 校验时复用（避免各自写字面量 84）。 */
export const HARD_MAX_OUT_DAYS = INJURY_HARD_MAX_OUT_DAYS;
