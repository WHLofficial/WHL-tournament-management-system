// #13 头版门户公开端点：公告 / 快讯流 / 周报 / 单场战报。
// 其余 GET-only + pubCache：读时现算的派生口径见 lib/feedNews.ts 头注释，
// 缓存保证重算频率与访客数无关（每边缘节点每 TTL 至多算一次，其余访客边缘直出）。
// /feed（无 before）与 /home 的 feed 段改读 D1 读模型（kind='feed', model_key='0'）：
// 请求只做一次单行查询 + JSON slice，不再在访客的请求里 buildFeed（P2-B）。
// v5.0.2 起本文件还承载首页聚合端点 /home：它 import routes/public.ts 的两个列表构造器
// 与 routes/interact.ts 的反应计数构造器，同源复用，不在本文件重抄口径。
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { pubCache } from "../lib/cache";
import { buildFeed, buildRoundRecap, buildWeekly } from "../lib/feedNews";
import { buildMatchReport } from "../lib/report";
import { readReadModel, readModelMiss, readModelResponse } from "../lib/read-model";
import { buildTournamentList, buildUpcomingList } from "./public";
import { buildReactionCounts } from "./interact";
import type { AnnouncementDTO, FeedItemDTO } from "../../shared/news";

const app = new Hono<AppEnv>();

// 活跃公告（至多一条）；无公告返回 null，前端不渲染 banner
export async function buildAnnouncement(db: D1Database): Promise<AnnouncementDTO | null> {
  const row = await db.prepare(
    "SELECT id, title, body, updated_at FROM announcement WHERE active = 1 ORDER BY updated_at DESC, id DESC LIMIT 1",
  ).first<{ id: number; title: string; body: string; updated_at: string }>();
  return row ? { id: row.id, title: row.title, body: row.body, updatedAt: row.updated_at } : null;
}

app.get("/announcement", pubCache(300), async (c) => {
  return c.json({ announcement: await buildAnnouncement(c.env.DB) });
});

// 快讯流：?limit（默认 15，钳到 1..50）&before（ISO 游标，档案页翻页用）。
// 读模型由 JobRunnerDO 每 5 分钟全量重建一次（rebuild=feed）：新鲜度与旧 KV SWR 的 300s
// 同档，但冷重算不再压在某个访客的请求里——Free 的 10ms CPU 只够一次 D1 单行查询 + slice。
// pubCache(300) 仍在：命中页最多再旧 300s（与 BASE 的边缘缓存同档），同时把 /home 其余四段
// 与 ?before 翻页的现算挡在边缘；pubCache 不缓存非 2xx，503 的 no-store 原样透出。
// 命中：x-read-model=d1；有 COMPUTE 且 miss：入队重建 + 503（前端 withReadModelRetry
// 跨 alarm 周期重试）；无 COMPUTE（测试/本地）：保留 live 回退。
// 已知残留（P2-B 范围外）：带 before 的翻页是历史冷路径，仍现算 buildFeed，不伪装成 Free-safe。
async function readFeedSlice(c: Context<AppEnv>, limit: number): Promise<FeedItemDTO[] | null> {
  const body = await readReadModel(c.env.DB, "feed", 0);
  if (body === null) return null;
  let parsed: { items?: FeedItemDTO[] };
  try {
    parsed = JSON.parse(body) as { items?: FeedItemDTO[] };
  } catch {
    // 坏行当 miss：走入队 + 503，而不是把解析异常升级成 500。
    return null;
  }
  return (parsed.items ?? []).slice(0, limit);
}

app.get("/feed", pubCache(300), async (c) => {
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 15;
  const before = c.req.query("before") || undefined;

  if (before) return c.json({ items: await buildFeed(c.env.DB, { limit, before }) });

  const items = await readFeedSlice(c, limit);
  if (items !== null) {
    return c.json({ items }, 200, { "x-read-model": "d1" });
  }
  if (c.env.COMPUTE) return readModelMiss(c, "rebuild=feed");
  return c.json({ items: await buildFeed(c.env.DB, { limit }) });
});

// 首页聚合端点（v5.0.2）：把首屏 5 个公开读面合成一个响应，前端一轮从 6 个请求降到 2 个
// （/home + /live），并消掉原先 reactions 那次串行往返。
// feed 段先读 D1 读模型：命中就只 slice；miss 且有 COMPUTE 直接 503，不先跑其余四段。
// 其余四段没有读模型，仍现算（tournaments/upcoming/announcement 的读面很小，见 P2-A 后的 CPU 报告）。
// reactions 由服务端从 feed ids 现算，与 GET /api/interact/reactions 共用同一构造器。
// pubCache(300) 同 /feed：边缘/浏览器兜住各端轮询，503 不经它缓存。
app.get("/home", pubCache(300), async (c) => {
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 15;

  const items = await readFeedSlice(c, limit);
  if (items === null && c.env.COMPUTE) return readModelMiss(c, "rebuild=feed");

  const feedPromise = items !== null ? Promise.resolve(items) : buildFeed(c.env.DB, { limit });
  const [tournaments, upcoming, announcement, feed] = await Promise.all([
    buildTournamentList(c.env.DB),
    buildUpcomingList(c.env.DB),
    buildAnnouncement(c.env.DB),
    feedPromise,
  ]);
  const reactions = await buildReactionCounts(
    c.env.DB,
    feed.map((i) => i.id),
  );
  const body = { tournaments, upcoming, announcement, feed, reactions };
  if (items !== null) {
    return c.json(body, 200, { "x-read-model": "d1" });
  }
  return c.json(body);
});

// 周报：?week=YYYY-MM-DD（该周周一）按周回看；缺省=本周（空则回退最近有比赛周）
app.get("/weekly", pubCache(300), async (c) => {
  const week = c.req.query("week");
  const weekly = await buildWeekly(c.env.DB, week && /^\d{4}-\d{2}-\d{2}$/.test(week) ? week : undefined);
  return c.json({ weekly });
});

// 单场战报文章（仅完赛场；数据预渲染，前端整页直出）。
// 与积分榜同口径：先确认场次已完赛，再读 D1 读模型；缺失只入队重建并 503。
app.get("/matches/:mid/report", async (c) => {
  const mid = Number(c.req.param("mid"));
  if (!Number.isInteger(mid) || mid <= 0) {
    return c.json({ error: "not_found", message: "该比赛暂无战报（仅完赛场自动成文）" }, 404);
  }
  const m = await c.env.DB.prepare("SELECT status FROM match WHERE id = ?")
    .bind(mid)
    .first<{ status: string }>();
  if (!m || m.status !== "finished") {
    return c.json({ error: "not_found", message: "该比赛暂无战报（仅完赛场自动成文）" }, 404);
  }

  const body = await readReadModel(c.env.DB, "report", mid);
  if (body !== null) return readModelResponse(c, body);
  if (c.env.COMPUTE) return readModelMiss(c, `rebuild=report&mid=${mid}`);

  // 无 COMPUTE（测试/本地）：回退现算
  const report = await buildMatchReport(c.env.DB, mid);
  if (!report) return c.json({ error: "not_found", message: "该比赛暂无战报（仅完赛场自动成文）" }, 404);
  return c.json({ report });
});

// 轮次综述页（该轮完赛即自动成文；未齐轮也可访问，isComplete 标注）
app.get("/tournaments/:tid/round/:sid/:round", pubCache(300), async (c) => {
  const tid = Number(c.req.param("tid"));
  const sid = Number(c.req.param("sid"));
  const round = Number(c.req.param("round"));
  if (![tid, sid, round].every(Number.isInteger)) return c.json({ error: "bad_request", message: "轮次参数不合法" }, 400);
  const recap = await buildRoundRecap(c.env.DB, tid, sid, round);
  if (!recap) return c.json({ error: "not_found", message: "该轮暂无综述" }, 404);
  return c.json({ recap });
});

export default app;
