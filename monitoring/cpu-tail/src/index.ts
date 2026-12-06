// CPU 监控 Tail Worker：接收 tour / whl-club 的 invocation 事件，
// 把「脚本 + 归一化路由 + 方法 + 结果 + limit」和 cpuTime/wallTime 写进 Analytics Engine。
//
// 不在请求路径上；不读 D1/KV；不记录 query（limit 除外）、header、IP、body。
// Analytics Engine 单次 invocation 最多 250 个数据点；Tail Worker 通常一次一条事件。

export interface TailEvent {
  readonly scriptName: string | null;
  readonly outcome: string;
  readonly cpuTime: number;
  readonly wallTime: number;
  readonly event: {
    readonly request?: {
      readonly url: string;
      readonly method: string;
    };
  } | null;
}

interface AnalyticsEngineBinding {
  writeDataPoint(event: {
    indexes?: (string | ArrayBuffer | null)[];
    doubles?: number[];
    blobs?: (string | ArrayBuffer | null)[];
  }): void;
}

interface Env {
  CPU: AnalyticsEngineBinding;
}

export const MAX_POINTS_PER_INVOCATION = 250;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 把路径里的数字/UUID 段收敛成 :id，避免每个 id 一条时间线。
 * 只处理 pathname；query 在调用方按需保留（目前只有 limit）。
 */
export function normalizeRoute(pathname: string): string {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/") return "/";
  return clean
    .split("/")
    .map((segment) =>
      /^\d+$/.test(segment) || UUID_RE.test(segment) ? ":id" : segment,
    )
    .join("/");
}

export function handleTail(events: TailEvent[], env: Env): void {
  let written = 0;
  for (const item of events) {
    if (written >= MAX_POINTS_PER_INVOCATION) {
      console.warn(
        `cpu-tail: dropping ${events.length - written} event(s) due to the ${MAX_POINTS_PER_INVOCATION}-point cap`,
      );
      break;
    }

    const request = item.event?.request;
    if (!request) continue;

    const url = new URL(request.url);
    const script = item.scriptName ?? "unknown";
    const limit = (url.searchParams.get("limit") ?? "").slice(0, 16);

    env.CPU.writeDataPoint({
      indexes: [script],
      blobs: [script, normalizeRoute(url.pathname), request.method, item.outcome, limit],
      doubles: [item.cpuTime, item.wallTime],
    });
    written++;
  }
}

export default {
  async tail(events: TailEvent[], env: Env): Promise<void> {
    handleTail(events, env);
  },
};
