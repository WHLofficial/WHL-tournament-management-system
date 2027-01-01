import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../env";
import { buildStats, buildToplists } from "../lib/topstats";
import { buildToplistsWithSuspension } from "../lib/suspension";
import { buildMatchReport } from "../lib/report";
import {
  buildTournamentFeedItems,
  buildWeekly,
  shanghaiMonday,
  weeklyToFeedItem,
} from "../lib/feedNews";
import {
  deleteFeedTournamentSegmentsExcept,
  getFeedMeta,
  hasUsableFeedReadModel,
  refreshFeedReadModel,
  replaceFeedSegment,
  replaceWeeklySegment,
  setFeedMeta,
} from "../lib/feed-store";
import {
  matchesMetaKey,
  matchesModelKey,
  readModelKey,
  replaceMatchesReadModels,
  writeReadModel,
  type ReadModelKind,
} from "../lib/read-model";
import {
  loadPublicMatchData,
  renderPublicMatches,
  type PublicMatchFilter,
} from "../lib/public-matches";
import type { FeedItemDTO } from "../../shared/news";
import {
  buildStandingsForStagesStmts,
  readStageStandings,
  tiebreakersFromConfigJson,
} from "../lib/standings";
import { fairPlayFromConfigJson } from "../lib/fairPlay";
import { parseRankZoneSettings } from "../../shared/rankZones";

function idParam(raw: string | null, fallback: number): number {
  const n = Number(raw ?? String(fallback));
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 1_000_000_000) : fallback;
}

function readKey(kind: string, tid: number): string {
  return `read:${kind}:${tid}`;
}

// `rebuild=` 支持的读模型种类：逗号分隔可组合，按顺序逐个构建并写 D1+storage。
// feed 是全局行（model_key='0'），不需要 tid；其余单场/赛事级仍按 tid/mid 定位。
// matches 是赛事级多键模型：不参与单键循环，统一由 rebuildMatches 原子替换。
const REBUILD_KINDS = new Set(["standings", "toplists", "stats", "report", "feed", "matches"]);
// 赛事级三件套：`all` 一次批量写三行，`active` 对进行中赛事逐个重建。
const TOURNAMENT_KINDS: ReadModelKind[] = ["standings", "toplists", "stats"];
// 聚合入口：必须单独使用（`rebuild=reports` / `all` / `active`）。
const AGGREGATE_KINDS = new Set(["reports", "all", "active"]);

const READ_MODEL_UPSERT_SQL = `INSERT INTO public_read_model (kind, model_key, body, updated_at)
  VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT(kind, model_key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`;

type ReadModelRow = { kind: ReadModelKind; id: number; body: string };
type MatchesRebuildSummary = { keys: number; bytes: number; wallMs: number };

/** 可预期的 4xx（缺参/赛事不存在/场次未完赛）：由 fetch() 统一转成 JSON 响应。 */
class RebuildHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(typeof body.message === "string" ? body.message : `read model rebuild failed: ${status}`);
  }
}

function optionalId(raw: string | null, name: "tid" | "mid"): number | null {
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new RebuildHttpError(400, { ok: false, message: `invalid ${name}` });
  }
  return n;
}

/**
 * 参与 feed 分段重建的赛事：非 draft，且存在已完赛比赛或任意比赛事件。
 * 与 feed-control 的球队赛事范围口径一致：草稿赛事与无内容的赛事不进 feed。
 */
async function listFeedTournamentIds(db: D1Database): Promise<number[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT t.id AS tid
       FROM tournament t
       WHERE t.status != 'draft'
         AND (
           EXISTS (
             SELECT 1
             FROM stage s
             CROSS JOIN match m ON m.stage_id = s.id
             WHERE s.tournament_id = t.id AND m.status = 'finished'
           )
           OR EXISTS (
             SELECT 1
             FROM stage s
             JOIN match m ON m.stage_id = s.id
             JOIN match_event me ON me.match_id = m.id
             WHERE s.tournament_id = t.id
           )
         )
       ORDER BY t.id`,
    )
    .all<{ tid: number }>();
  return (results ?? []).map((row) => row.tid);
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
    const rebuildRaw = url.searchParams.get("rebuild");
    const read = url.searchParams.get("read");
    const withBody = url.searchParams.get("body") === "1";
    const rebuildKinds = (rebuildRaw ?? "").split(",").filter(Boolean);

    // 读模型重建：standings / toplists / stats / report / feed 可逗号组合，
    // 另有 reports（全部完赛场战报）/ all（三件套 + 可选单场战报）/ active（进行中赛事批量）。
    // 构建结果同时写 D1 的 public_read_model（公开路由主键读）和 DO storage（本地/调试可读）。
    if (rebuildKinds.length > 0) {
      try {
        return await this.rebuildReadModels(url, rebuildKinds, rebuildRaw ?? "", withBody);
      } catch (e) {
        if (e instanceof RebuildHttpError) return Response.json(e.body, { status: e.status });
        // 真实异常不吞：日志留全量，响应只给 message（不把 stack 泄给公开端会看到的队列日志之外的地方）。
        console.error("compute rebuild failed", e);
        const message = e instanceof Error ? e.message : String(e);
        return Response.json({ ok: false, error: "rebuild_failed", message }, { status: 500 });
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

  private async rebuildReadModels(
    url: URL,
    rawKinds: string[],
    rebuildRaw: string,
    withBody: boolean,
  ): Promise<Response> {
    for (const kind of rawKinds) {
      if (!REBUILD_KINDS.has(kind) && !AGGREGATE_KINDS.has(kind)) {
        throw new RebuildHttpError(400, { ok: false, message: `unknown rebuild kind: ${kind}` });
      }
    }
    if (rawKinds.length > 1 && rawKinds.some((kind) => AGGREGATE_KINDS.has(kind))) {
      throw new RebuildHttpError(400, { ok: false, message: "aggregate rebuild must be used alone" });
    }

    const kinds = [...new Set(rawKinds)] as ReadModelKind[];
    if (kinds.includes("feed") && kinds.length > 1) {
      throw new RebuildHttpError(400, { ok: false, message: "feed rebuild must be used alone" });
    }

    const tid = optionalId(url.searchParams.get("tid"), "tid");
    const mid = optionalId(url.searchParams.get("mid"), "mid");

    if (rawKinds.length === 1) {
      const only = rawKinds[0];
      if (only === "active") return this.rebuildActive(url.searchParams.get("kinds"));
      if (only === "reports") {
        if (tid === null) throw new RebuildHttpError(400, { ok: false, message: "missing tid" });
        return this.rebuildReports(tid);
      }
      if (only === "all") {
        if (tid === null) throw new RebuildHttpError(400, { ok: false, message: "missing tid" });
        return this.rebuildAll(tid, mid);
      }
    }

    if (kinds.length === 1 && kinds[0] === "feed") return this.rebuildFeed(url, tid);

    if (tid === null && kinds.some((kind) => kind !== "report")) {
      throw new RebuildHttpError(400, { ok: false, message: "missing tid" });
    }
    if (mid === null && kinds.includes("report")) {
      throw new RebuildHttpError(400, { ok: false, message: "missing mid" });
    }

    const explicitMatches = kinds.includes("matches");
    const buildKinds = kinds.filter((kind) => kind !== "matches");
    // 自动耦合：任何带 tid 的三件套重建都在同一请求内顺带刷新 matches。
    const autoMatches =
      tid !== null && buildKinds.some((kind) => TOURNAMENT_KINDS.includes(kind));
    const shouldRebuildMatches = explicitMatches || autoMatches;

    const started = performance.now();
    let lastBody = "";
    for (const kind of buildKinds) {
      lastBody = await this.buildBody(kind, tid, mid);
      const targetId = kind === "report" ? mid : tid;
      if (targetId === null) {
        throw new RebuildHttpError(400, {
          ok: false,
          message: kind === "report" ? "missing mid" : "missing tid",
        });
      }
      await this.persist(kind, targetId, lastBody);
    }
    // 一条 query 最多调用一次 rebuildMatches：显式 matches 与自动耦合合并到同一处。
    const matches =
      shouldRebuildMatches && tid !== null ? await this.rebuildMatches(tid) : undefined;
    const wallMs = Math.round((performance.now() - started) * 10) / 10;

    // standalone matches：多键模型没有单一 body，顶层直接返回汇总。
    if (kinds.length === 1 && kinds[0] === "matches") {
      if (!matches) throw new Error("matches rebuild skipped");
      return Response.json({ ok: true, rebuild: "matches", tid, ...matches });
    }
    // 调试用法（body=1）只对单种类有效：原样吐出构建结果，方便本地对比线上响应体。
    if (withBody && kinds.length === 1) {
      return new Response(lastBody, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-read-model": "do-rebuild",
        },
      });
    }
    if (kinds.length === 1) {
      return Response.json({
        ok: true,
        rebuild: kinds[0],
        tid,
        mid,
        wallMs,
        jsonBytes: lastBody.length,
        ...(matches ? { matches } : {}),
      });
    }
    return Response.json({
      ok: true,
      rebuild: rebuildRaw,
      tid,
      mid,
      kinds,
      ...(matches ? { matches } : {}),
    });
  }

  /**
   * feed 分段重建：feed_item 存储各赛事段与周报段，feed/0 始终由 top 50 刷新。
   * 模式优先级：top=1 → weekly=1 → tid（增量）→ 全量；force=1 跳过全量守卫。
   * 未 seeded 时增量/周报/top 返回 ok+skipped 的 no-op（首建只能由全量完成）；
   * retry=1 只是任务标记，行为与不带 retry 一致。
   */
  private async rebuildFeed(url: URL, tid: number | null): Promise<Response> {
    const db = this.env.DB;
    const params = url.searchParams;
    const meta = await getFeedMeta(db);
    const seeded = meta.seeded === "1";

    if (params.get("top") === "1") {
      if (!seeded) {
        return Response.json({
          ok: true,
          rebuild: "feed",
          mode: "top",
          skipped: true,
          reason: "not_seeded",
        });
      }
      const items = await refreshFeedReadModel(db);
      await this.mirrorFeedStorage(items);
      return Response.json({ ok: true, rebuild: "feed", mode: "top", items: items.length });
    }

    if (params.get("weekly") === "1") {
      if (!seeded) {
        return Response.json({
          ok: true,
          rebuild: "feed",
          mode: "weekly",
          skipped: true,
          reason: "not_seeded",
        });
      }
      const { items, weeklyItem } = await this.rebuildWeeklyAndRefresh();
      return Response.json({
        ok: true,
        rebuild: "feed",
        mode: "weekly",
        weekly: weeklyItem !== null,
        items: items.length,
      });
    }

    if (tid !== null) {
      if (!seeded) {
        return Response.json({
          ok: true,
          rebuild: "feed",
          mode: "incremental",
          tid,
          skipped: true,
          reason: "not_seeded",
        });
      }
      const segmentItems = await buildTournamentFeedItems(db, tid);
      await replaceFeedSegment(db, `tournament:${tid}`, segmentItems);
      const { weeklyItem } = await this.rebuildWeeklyAndRefresh();
      return Response.json({
        ok: true,
        rebuild: "feed",
        mode: "incremental",
        tid,
        items: segmentItems.length,
        weekly: weeklyItem !== null,
      });
    }

    const force = params.get("force") === "1";
    if (!force && seeded && (await hasUsableFeedReadModel(db))) {
      return Response.json({
        ok: true,
        rebuild: "feed",
        mode: "full",
        skipped: true,
        reason: "already_seeded",
      });
    }

    const tids = await listFeedTournamentIds(db);
    for (const id of tids) {
      const segmentItems = await buildTournamentFeedItems(db, id);
      await replaceFeedSegment(db, `tournament:${id}`, segmentItems);
    }
    await deleteFeedTournamentSegmentsExcept(db, tids);
    const { items, weeklyItem } = await this.rebuildWeeklyAndRefresh();
    await setFeedMeta(db, "seeded", "1");
    await setFeedMeta(db, "seed_attempts", "0");
    await setFeedMeta(db, "seed_last_attempt_at", "");
    return Response.json({
      ok: true,
      rebuild: "feed",
      mode: "full",
      tournaments: tids,
      items: items.length,
      weekly: weeklyItem !== null,
    });
  }

  /** 周报段重算 + feed/0 刷新（top50）+ DO storage 镜像 + 周报 meta：weekly/incremental/full 共用。 */
  private async rebuildWeeklyAndRefresh(): Promise<{
    items: FeedItemDTO[];
    weeklyItem: FeedItemDTO | null;
  }> {
    const db = this.env.DB;
    const weekly = await buildWeekly(db);
    const weeklyItem = weeklyToFeedItem(weekly);
    await replaceWeeklySegment(db, weeklyItem);
    const items = await refreshFeedReadModel(db);
    await this.mirrorFeedStorage(items);
    await setFeedMeta(db, "weekly_week", shanghaiMonday(new Date()));
    await setFeedMeta(db, "weekly_attempts", "0");
    return { items, weeklyItem };
  }

  /** DO storage 保留一份 feed/0 镜像：本地调试入口直接可读。 */
  private async mirrorFeedStorage(items: unknown): Promise<void> {
    await this.ctx.storage.put(readKey("feed", 0), JSON.stringify({ items }));
  }

  /** 三件套一次批量写（单事务）：Task 6 发布迁移用，避免三份构建各开一次写。 */
  private async rebuildAll(tid: number, mid: number | null): Promise<Response> {
    const rows: ReadModelRow[] = [];
    for (const kind of TOURNAMENT_KINDS) {
      rows.push({ kind, id: tid, body: await this.buildBody(kind, tid, null) });
    }
    await this.env.DB.batch(
      rows.map((row) =>
        this.env.DB.prepare(READ_MODEL_UPSERT_SQL).bind(row.kind, readModelKey(row.id), row.body),
      ),
    );
    for (const row of rows) await this.ctx.storage.put(readKey(row.kind, row.id), row.body);

    // 单场战报是可选附加项：未完赛/不存在只跳过（Task 6 在报分后顺带刷新用）。
    let report = false;
    if (mid !== null) {
      try {
        await this.persist("report", mid, await this.buildBody("report", null, mid));
        report = true;
      } catch (e) {
        if (!(e instanceof RebuildHttpError && e.status === 404)) throw e;
      }
    }
    const matches = await this.rebuildMatches(tid);
    return Response.json({
      ok: true,
      rebuild: "all",
      tid,
      kinds: TOURNAMENT_KINDS,
      report,
      matches,
    });
  }

  /** 该赛事全部完赛场战报：逐场构建，未完赛/无文可成的跳过并计数。 */
  private async rebuildReports(tid: number): Promise<Response> {
    const { results } = await this.env.DB.prepare(
      `SELECT m.id FROM match m
       JOIN stage s ON s.id = m.stage_id
       WHERE s.tournament_id = ? AND m.status = 'finished'
       ORDER BY m.id`,
    )
      .bind(tid)
      .all<{ id: number }>();

    let built = 0;
    let skipped = 0;
    for (const row of results ?? []) {
      const report = await buildMatchReport(this.env.DB, row.id);
      if (!report) {
        skipped++;
        continue;
      }
      await this.persist("report", row.id, JSON.stringify({ report }));
      built++;
    }
    return Response.json({ ok: true, rebuild: "reports", tid, built, skipped });
  }

  /** 进行中（报名中/进行中）赛事的批量重建：Task 6 全局重建开关用。 */
  private async rebuildActive(rawKinds: string | null): Promise<Response> {
    const rawKindList = [
      ...new Set(
        (rawKinds && rawKinds.trim() !== "" ? rawKinds : TOURNAMENT_KINDS.join(","))
          .split(",")
          .filter(Boolean),
      ),
    ];
    for (const kind of rawKindList) {
      if (!TOURNAMENT_KINDS.includes(kind as ReadModelKind)) {
        throw new RebuildHttpError(400, { ok: false, message: `unknown active kind: ${kind}` });
      }
    }
    const kinds = rawKindList as ReadModelKind[];

    const { results } = await this.env.DB.prepare(
      "SELECT id FROM tournament WHERE status IN ('registering', 'running') ORDER BY id",
    ).all<{ id: number }>();
    const tids = (results ?? []).map((row) => row.id);
    const totals: MatchesRebuildSummary = { keys: 0, bytes: 0, wallMs: 0 };
    for (const tid of tids) {
      for (const kind of kinds) {
        await this.persist(kind, tid, await this.buildBody(kind, tid, null));
      }
      const summary = await this.rebuildMatches(tid);
      totals.keys += summary.keys;
      totals.bytes += summary.bytes;
      totals.wallMs = Math.round((totals.wallMs + summary.wallMs) * 10) / 10;
    }
    return Response.json({
      ok: true,
      rebuild: "active",
      tournaments: tids,
      kinds,
      matches: totals,
    });
  }

  /**
   * 重写该赛事的赛程列表读模型（全量 + 每 stage / round / stage+round + meta）。
   * 全部键一次原子替换；不写 DO storage（D1 是唯一读源，旧键靠替换清掉）。
   */
  private async rebuildMatches(tid: number): Promise<MatchesRebuildSummary> {
    const started = performance.now();
    const exists = await this.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
      .bind(tid)
      .first<{ id: number }>();
    if (!exists) throw new RebuildHttpError(404, { ok: false, error: "not_found", tid });

    const data = await loadPublicMatchData(this.env.DB, tid);
    const filters: PublicMatchFilter[] = [{ stageId: null, round: null }];
    for (const stageId of data.meta.stages) filters.push({ stageId, round: null });
    for (const round of data.meta.rounds) filters.push({ stageId: null, round });
    for (const [stageId, round] of data.meta.stageRounds) filters.push({ stageId, round });

    const entries = filters.map((filter) => ({
      key: matchesModelKey(tid, filter.stageId, filter.round),
      body: JSON.stringify(renderPublicMatches(data, filter)),
    }));
    entries.push({ key: matchesMetaKey(tid), body: JSON.stringify(data.meta) });

    await replaceMatchesReadModels(this.env.DB, tid, entries);
    const bytes = entries.reduce((sum, entry) => sum + entry.body.length, 0);
    const wallMs = Math.round((performance.now() - started) * 10) / 10;
    return { keys: filters.length, bytes, wallMs };
  }

  /** 单种类构建（不落库）：聚合入口先拿 body 再决定单写还是批量写。 */
  private async buildBody(
    kind: ReadModelKind,
    tid: number | null,
    mid: number | null,
  ): Promise<string> {
    if (kind === "report") {
      if (mid === null) throw new RebuildHttpError(400, { ok: false, message: "missing mid" });
      const report = await buildMatchReport(this.env.DB, mid);
      if (!report) throw new RebuildHttpError(404, { ok: false, reason: "not_finished" });
      return JSON.stringify({ report });
    }
    if (kind === "feed") {
      // feed 由 rebuildFeed 独立处理；走到这里说明调用方绕过了组合校验。
      throw new RebuildHttpError(400, { ok: false, message: "feed read model must be rebuilt via rebuildFeed" });
    }
    if (tid === null) throw new RebuildHttpError(400, { ok: false, message: "missing tid" });
    if (kind === "standings") return this.buildStandingsBody(tid);
    if (kind === "toplists") return JSON.stringify(await buildToplistsWithSuspension(this.env.DB, tid));
    return JSON.stringify(await buildStats(this.env.DB, tid));
  }

  private async buildStandingsBody(tid: number): Promise<string> {
    const t = await this.env.DB.prepare(
      "SELECT id, config_json FROM tournament WHERE id = ? AND status != 'draft'",
    )
      .bind(tid)
      .first<{ id: number; config_json: string | null }>();
    if (!t) throw new RebuildHttpError(404, { ok: false, error: "not_found", tid });
    // 积分榜读模型是 standing 表的派生视图，但 fair_play（随公平竞赛系数/牌事件变化）
    // 与排名只在重建时重算：先整阶段重算再读，避免读模型发布改系数/补录牌前的旧值。
    const stmts = await buildStandingsForStagesStmts(this.env.DB, tid, [null]);
    if (stmts.length > 0) await this.env.DB.batch(stmts);
    const standings = await readStageStandings(this.env.DB, tid);
    return JSON.stringify({
      standings,
      rankZones: parseRankZoneSettings(t.config_json),
      tiebreakers: tiebreakersFromConfigJson(t.config_json),
      fairPlay: fairPlayFromConfigJson(t.config_json),
    });
  }

  private async persist(kind: ReadModelKind, id: number, body: string): Promise<void> {
    await writeReadModel(this.env.DB, kind, id, body);
    // DO storage 保留一份本地副本：read=standings 调试入口与本地联调直接读它。
    await this.ctx.storage.put(readKey(kind, id), body);
  }
}
