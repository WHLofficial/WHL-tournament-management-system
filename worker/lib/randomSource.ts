// 伤病抽选的随机源适配（spec §10）：crypto / random.org / 失败降级。
//
// 设计约束：
// - 抽选纯函数 `drawInjury` 的 randomInt 是同步签名，random.org 是异步网络调用。
//   这里用「回放队列」适配：先以抛 NeedInt 的方式跑到第一个随机点，取回值再从头重跑，
//   直到整次抽选完成。抽选函数纯净且分支只由已取到的值决定，重跑结果稳定；
//   一次抽选需要 2 次请求（重伤 first=40 时 3 次），按需串行发出，不预取、不缓存。
// - 随机源「全有或全无」：random.org 任一步失败（含配额 <5）都整次改用 crypto 重抽，
//   source 标 crypto 并带 fallback/fallbackReason；REQUIRED=1 时直接 503，不降级。
// - 未启用或未配 key 等同 disabled：正常走 crypto，不算 fallback（没有尝试过）。
import type { InjuryDrawV2, InjuryFallbackReason } from "../../shared/injuries";
import type { InjuryRandomSource } from "../../shared/types";
import {
  drawInjury,
  type DrawInjuryArgs,
  type DrawInjuryResult,
  type RandomInt,
} from "./injuryDraw";

export const RANDOM_ORG_ENDPOINT = "https://api.random.org/json-rpc/4/invoke";
export const RANDOM_ORG_DEFAULT_TIMEOUT_MS = 2000;

/** 只读取这几个可选变量，不在 Bindings 里强制声明（未配置 = disabled）。 */
export interface RandomSourceEnv {
  RANDOM_ORG_ENABLED?: string;
  RANDOM_ORG_API_KEY?: string;
  RANDOM_ORG_REQUIRED?: string;
  RANDOM_ORG_TIMEOUT_MS?: string;
}

export interface RandomSourceConfig {
  enabled: boolean;
  required: boolean;
  timeoutMs: number;
  apiKey: string | null;
}

/** 强制 random.org 且不可用/失败：路由映射 503 random_source_unavailable。 */
export class RandomSourceUnavailableError extends Error {
  readonly code = "random_source_unavailable";
  constructor(message: string) {
    super(message);
    this.name = "RandomSourceUnavailableError";
  }
}

/** random.org 单步失败：reason 即 fallbackReason（spec §10.3）。 */
export class RandomOrgError extends Error {
  readonly reason: InjuryFallbackReason;
  constructor(reason: InjuryFallbackReason, message: string) {
    super(message);
    this.name = "RandomOrgError";
    this.reason = reason;
  }
}

export function randomSourceConfig(env: RandomSourceEnv): RandomSourceConfig {
  const apiKey = typeof env.RANDOM_ORG_API_KEY === "string" ? env.RANDOM_ORG_API_KEY.trim() : "";
  const enabledFlag = env.RANDOM_ORG_ENABLED === "1" || env.RANDOM_ORG_ENABLED === "true";
  const rawTimeout = Number(env.RANDOM_ORG_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 500 && rawTimeout <= 5000
      ? Math.floor(rawTimeout)
      : RANDOM_ORG_DEFAULT_TIMEOUT_MS;
  return {
    enabled: enabledFlag && apiKey !== "",
    required: env.RANDOM_ORG_REQUIRED === "1" || env.RANDOM_ORG_REQUIRED === "true",
    timeoutMs,
    apiKey: apiKey === "" ? null : apiKey,
  };
}

/**
 * crypto 随机整数 [min,max]（含端点），拒绝采样去掉取模偏差。
 * 越界参数视为调用方 bug，直接抛 RangeError。
 */
export function cryptoRandomInt(min: number, max: number): number {
  if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
    throw new RangeError(`cryptoRandomInt(${min}, ${max}) 非法`);
  }
  const span = max - min + 1;
  if (span > 0x100000000) {
    throw new RangeError(`cryptoRandomInt(${min}, ${max}) 区间过大`);
  }
  const limit = Math.floor(0x100000000 / span) * span;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return min + (buf[0] % span);
  }
}

export interface RandomOrgMeta {
  completionTime?: string;
  bitsUsed?: number;
  requestsLeft?: number;
}

export interface RandomOrgIntResult {
  value: number;
  meta: RandomOrgMeta;
}

type FetchLike = typeof fetch;

interface RandomOrgResponse {
  result?: {
    random?: {
      data?: unknown[];
      completionTime?: unknown;
      bitsUsed?: unknown;
      requestsLeft?: unknown;
    };
  };
  error?: unknown;
}

function numOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** random.org 的 completionTime 是 RFC3339 字符串（JSON-RPC 4）；只收非空字符串。 */
function strOrUndefined(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** 一次 generateIntegers 调用；只取 result.random.data[0]，不记录 key/完整响应。 */
export async function fetchRandomOrgInt(
  config: RandomSourceConfig,
  min: number,
  max: number,
  fetchImpl: FetchLike = fetch,
): Promise<RandomOrgIntResult> {
  if (!config.apiKey) throw new RandomOrgError("disabled", "random.org 未配置 API Key");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(RANDOM_ORG_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "generateIntegers",
        params: { apiKey: config.apiKey, n: 1, min, max, replacement: true, base: 10 },
        // 每次抽选新 id，不复用旧响应
        id: typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${min}-${max}`,
      }),
      signal: controller.signal,
    });
  } catch (e) {
    const aborted = e instanceof Error && (e.name === "AbortError" || /abort/i.test(e.message));
    throw new RandomOrgError(aborted ? "timeout" : "rpc_error", `random.org 请求失败: ${String(e)}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new RandomOrgError("http_500", `random.org 返回 HTTP ${res.status}`);
  }
  let body: RandomOrgResponse;
  try {
    body = (await res.json()) as RandomOrgResponse;
  } catch {
    throw new RandomOrgError("rpc_error", "random.org 响应不是合法 JSON");
  }
  if (body.error != null || !body.result?.random) {
    throw new RandomOrgError("rpc_error", "random.org 返回 RPC 错误");
  }
  const data = body.result.random.data;
  const value = Array.isArray(data) ? data[0] : undefined;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw new RandomOrgError("rpc_error", "random.org 返回的整数越界或缺失");
  }
  const meta: RandomOrgMeta = {
    completionTime: strOrUndefined(body.result.random.completionTime),
    bitsUsed: numOrUndefined(body.result.random.bitsUsed),
    requestsLeft: numOrUndefined(body.result.random.requestsLeft),
  };
  // 配额见底（<5 次）按 spec §10.3 整体降级，避免半路断供抽到一半
  if (meta.requestsLeft != null && meta.requestsLeft < 5) {
    throw new RandomOrgError("quota_low", `random.org 剩余配额 ${meta.requestsLeft}`);
  }
  return { value: value as number, meta };
}

/** 回放循环的“需要下一个随机数”信号，不对外导出。 */
class NeedInt extends Error {
  readonly min: number;
  readonly max: number;
  constructor(min: number, max: number) {
    super(`need random int ${min}..${max}`);
    this.name = "NeedInt";
    this.min = min;
    this.max = max;
  }
}

function makeRandomInt(queue: number[]): RandomInt {
  return (min, max) => {
    const next = queue.shift();
    if (next === undefined) throw new NeedInt(min, max);
    return next;
  };
}

export interface SourcedDrawResult {
  result: DrawInjuryResult;
  source: InjuryRandomSource;
  fallback: boolean;
  fallbackReason?: InjuryFallbackReason;
}

export interface DrawWithRandomSourceDeps {
  fetch?: FetchLike;
}

/**
 * 抽一次完整伤病（时长 + 伤名），随机源按 env 决定。
 * 返回的 result.draw 已带上 randomOrg 元数据 / fallback 标记，可直接落 draw_json。
 */
export async function drawInjuryWithRandomSource(
  env: RandomSourceEnv,
  args: Omit<DrawInjuryArgs, "randomInt">,
  deps: DrawWithRandomSourceDeps = {},
): Promise<SourcedDrawResult> {
  const config = randomSourceConfig(env);

  if (!config.enabled) {
    if (config.required) {
      throw new RandomSourceUnavailableError(
        "RANDOM_ORG_REQUIRED=1，但 random.org 未启用或未配置 API Key",
      );
    }
    const result = drawInjury({ ...args, randomInt: cryptoRandomInt });
    return { result, source: "crypto", fallback: false };
  }

  const fetchImpl = deps.fetch ?? fetch;
  const queue: number[] = [];
  const meta: RandomOrgMeta = {};
  try {
    for (;;) {
      try {
        const result = drawInjury({ ...args, randomInt: makeRandomInt(queue) });
        const draw: InjuryDrawV2 = { ...result.draw };
        if (meta.completionTime != null) draw.randomOrg = { ...meta };
        return { result: { ...result, draw }, source: "random.org", fallback: false };
      } catch (e) {
        if (!(e instanceof NeedInt)) throw e;
        const got = await fetchRandomOrgInt(config, e.min, e.max, fetchImpl);
        queue.push(got.value);
        // 元数据取最近一次的完成时间/剩余配额，bitsUsed 累加（每次 JSON-RPC 各算一次）
        if (got.meta.completionTime != null) meta.completionTime = got.meta.completionTime;
        if (got.meta.requestsLeft != null) meta.requestsLeft = got.meta.requestsLeft;
        if (got.meta.bitsUsed != null) meta.bitsUsed = (meta.bitsUsed ?? 0) + got.meta.bitsUsed;
      }
    }
  } catch (e) {
    if (!(e instanceof RandomOrgError)) throw e;
    if (config.required) {
      throw new RandomSourceUnavailableError(`random.org 失败且 REQUIRED=1：${e.reason}`);
    }
    const result = drawInjury({ ...args, randomInt: cryptoRandomInt });
    return {
      result: { ...result, draw: { ...result.draw, fallback: e.reason } },
      source: "crypto",
      fallback: true,
      fallbackReason: e.reason,
    };
  }
}
