import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../env";

/**
 * CPU spike：验证「HTTP Worker 只转发、重计算进 DO」。
 *
 * Free 的 Workers HTTP invocation 是 10ms CPU；SQLite-backed Durable Object
 * 的 request/alarm 默认是 30s CPU（等待 I/O 不计）。这里用一段纯 CPU 循环
 * 验证：调用方 invocation 的 cpuTime 仍然很小，而 DO 能跑完 >10ms 的计算。
 */
export class ComputeDO extends DurableObject<Bindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const raw = Number(url.searchParams.get("ms") ?? "50");
    const ms = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 5000) : 50;

    const started = performance.now();
    let x = 0;
    while (performance.now() - started < ms) {
      x += Math.sqrt(x + 1);
    }
    const wallMs = Math.round((performance.now() - started) * 10) / 10;
    return Response.json({ ok: true, requestedMs: ms, wallMs, iterations: Math.round(x) });
  }
}
