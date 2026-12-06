import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../env";
import { buildToplists } from "../lib/topstats";
import { buildMatchReport } from "../lib/report";
import { readStageStandings, tiebreakersFromConfigJson } from "../lib/standings";
import { parseRankZoneSettings } from "../../shared/rankZones";

function idParam(raw: string | null, fallback: number): number {
  const n = Number(raw ?? String(fallback));
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 1_000_000_000) : fallback;
}

function readKey(kind: string, tid: number): string {
  return `read:${kind}:${tid}`;
}

/**
 * CPU spike：验证「HTTP Worker 只转发、重计算进 DO」。
 *
 * Free 的 Workers HTTP invocation 是 10ms CPU；SQLite-backed Durable Object
 * 的 request/alarm 默认是 30s CPU（等待 I/O 不计）。这里用一段**固定迭代数**的
 * 纯 CPU 循环验证：调用方 invocation 的 cpuTime 仍然很小，而 DO 能跑完 >10ms 的计算。
 *
 * 注意：不能用 `while (performance.now() - started < ms)`——生产 DO 在纯 CPU 执行期间
 * 时钟可能不前进，循环会跑到 CPU 上限被 reset（2026-12-06 实测 50ms 版本报
 * "Durable Object exceeded its CPU time limit and was reset"）。固定迭代数没有这个问题。
 *
 * 另开 `build=toplists|report`，把真实构建搬进 DO，量真实重计算的耗时。
 */
export class ComputeDO extends DurableObject<Bindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const build = url.searchParams.get("build");
    const rebuild = url.searchParams.get("rebuild");
    const read = url.searchParams.get("read");
    const withBody = url.searchParams.get("body") === "1";

    // 公开读模型原型：把 /standings 的完整响应体构建好，存进 DO 本地 SQLite；
    // 公开路由只做「一次 DO 读 + 原样返回」，不解析/不重算。
    if (rebuild === "standings") {
      const tid = idParam(url.searchParams.get("tid"), 1);
      const t = await this.env.DB.prepare(
        "SELECT id, config_json FROM tournament WHERE id = ? AND status != 'draft'",
      )
        .bind(tid)
        .first<{ id: number; config_json: string | null }>();
      if (!t) return Response.json({ error: "not_found", tid }, { status: 404 });
      try {
        const started = performance.now();
        const standings = await readStageStandings(this.env.DB, tid);
        const body = JSON.stringify({
          standings,
          rankZones: parseRankZoneSettings(t.config_json),
          tiebreakers: tiebreakersFromConfigJson(t.config_json),
        });
        await this.ctx.storage.put(readKey("standings", tid), body);
        // D1 单行读模型：公开路由只做一次主键读，不再走 DO RPC。
        // DO 仍保留 storage 写入，便于本地/调试时直接读。
        await this.env.DB.prepare(
          `INSERT INTO public_read_model (kind, model_key, body, updated_at)
           VALUES ('standings', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           ON CONFLICT(kind, model_key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
        )
          .bind(String(tid), body)
          .run();
        const wallMs = Math.round((performance.now() - started) * 10) / 10;
        if (withBody) {
          return new Response(body, {
            headers: {
              "content-type": "application/json; charset=utf-8",
              "x-read-model": "do-rebuild",
            },
          });
        }
        return Response.json({ ok: true, rebuild, tid, wallMs, jsonBytes: body.length });
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        return Response.json(
          { error: "rebuild_failed", rebuild, tid, message: err.message, stack: err.stack },
          { status: 500 },
        );
      }
    }

    if (read === "standings") {
      const tid = idParam(url.searchParams.get("tid"), 1);
      const body = await this.ctx.storage.get<string>(readKey("standings", tid));
      if (!body) return Response.json({ error: "not_built", read, tid }, { status: 404 });
      return new Response(body, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-read-model": "do-storage",
        },
      });
    }

    if (build === "toplists" || build === "report") {
      const tid = idParam(url.searchParams.get("tid"), 1);
      const mid = idParam(url.searchParams.get("mid"), 227);
      try {
        if (build === "toplists") {
          const started = performance.now();
          const data = await buildToplists(this.env.DB, tid);
          const wallMs = Math.round((performance.now() - started) * 10) / 10;
          return Response.json({
            ok: true,
            build,
            tid,
            wallMs,
            jsonBytes: JSON.stringify(data).length,
          });
        }
        const started = performance.now();
        const data = await buildMatchReport(this.env.DB, mid);
        const wallMs = Math.round((performance.now() - started) * 10) / 10;
        return Response.json({
          ok: true,
          build,
          mid,
          wallMs,
          jsonBytes: data ? JSON.stringify(data).length : 0,
          title: data?.title ?? null,
        });
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        return Response.json(
          { error: "build_failed", build, tid, mid, message: err.message, stack: err.stack },
          { status: 500 },
        );
      }
    }

    const raw = Number(url.searchParams.get("n") ?? "1000000");
    const n = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 20_000_000) : 1_000_000;

    const started = performance.now();
    let x = 0;
    for (let i = 0; i < n; i++) x += Math.sqrt(x + 1);
    const wallMs = Math.round((performance.now() - started) * 10) / 10;
    return Response.json({ ok: true, requestedIterations: n, wallMs, x: Math.round(x) });
  }
}
