// #13 头版门户公开端点：公告 / 快讯流 / 周报 / 单场战报。
// 其余 GET-only + pubCache：读时现算的派生口径见 lib/feedNews.ts 头注释，
// 缓存保证重算频率与访客数无关（每边缘节点每 TTL 至多算一次，其余访客边缘直出）。
// /feed（无 before）与默认 /home 的 feed 段改读 D1 读模型（kind='feed', model_key='0'）：
// 请求只做一次单行查询 + JSON slice，不再在访客的请求里 buildFeed（P2-B）。
// /feed 边缘缓存 10s 并支持 withReactions=1；/home 仍 300s，新增 feed=0 跳过 feed/reactions。
// v5.0.2 起本文件还承载首页聚合端点 /home：它 import routes/public.ts 的两个列表构造器
// 与 routes/interact.ts 的反应计数构造器，同源复用，不在本文件重抄口径。
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { pubCache } from "../lib/cache";
import { buildFeed, buildRoundRecap, buildWeekly } from "../lib/feedNews";
import { buildMatchReport } from "../lib/report";
import { enqueueFeedFullSeed, enqueueFeedTopRefresh } from "../lib/feed-control";
import { getFeedMeta } from "../lib/feed-store";
import {
  readModelMissResponse,
  readModelMiss,
  readModelResponse,
  readReadModel,
} from "../lib/read-model";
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

// 快讯流：?limit（默认 15，钳到 1..50）&withReactions=1 &before（ISO 游标，档案页翻页用）。
// 无 before 时读 D1 读模型 feed/0：Free 的 10ms CPU 只够一次单行查询 + slice。
// pubCache(10)：刷新/重进页面约 10 秒可见（与写路径 10 秒级重建相加）；命中页最多再旧 10s；
// pubCache 不缓存非 2xx，503 的 no-store 原样透出。
// 命中：x-read-model=d1；有 COMPUTE 且 miss：受守卫入队 + 503（前端 withReadModelRetry
// 跨 alarm 周期重试）；无 COMPUTE（测试/本地）：保留 live 回退。
// 已知残留（P2-B 范围外）：带 before 的翻页是历史冷路径，仍现算 buildFeed，不伪装成 Free-safe；
// 显式带 withReactions=1 时同样按返回 items 现算 reactions。
function isFeedItem(it: unknown): it is FeedItemDTO {
  return (
    it !== null &&
    typeof it === "object" &&
    !Array.isArray(it) &&
    typeof (it as { id?: unknown }).id === "string"
  );
}

async function readFeedSlice(c: Context<AppEnv>, limit: number): Promise<FeedItemDTO[] | null> {
  const body = await readReadModel(c.env.DB, "feed", 0);
  if (body === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // 坏行当 miss：走入队 + 503，而不是把解析异常升级成 500。
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rawItems = (parsed as { items?: unknown }).items;
  if (!Array.isArray(rawItems)) return null;
  // 数组元素逐个校验：只保留含字符串 id 的对象；过滤后为空仍是合法命中。
  return rawItems.filter(isFeedItem).slice(0, limit);
}

// feed 读模型 miss 的受守卫入口：未 seeded → 全量首建，已 seeded 但 feed/0 缺失 → top 刷新。
// 两个入队 helper 自带退避、活跃任务去重并 catch，不绕过去裸写 background_job。
async function feedMiss(c: Context<AppEnv>): Promise<Response> {
  try {
    const meta = await getFeedMeta(c.env.DB);
    if (meta.seeded === "1") await enqueueFeedTopRefresh(c.env);
    else await enqueueFeedFullSeed(c.env);
  } catch (e) {
    console.error("feed miss enqueue failed:", e instanceof Error ? e.message : e);
  }
  return readModelMissResponse(c);
}

async function feedBody(c: Context<AppEnv>, items: FeedItemDTO[], withReactions: boolean) {
  return withReactions
    ? { items, reactions: await buildReactionCounts(c.env.DB, items.map((i) => i.id)) }
    : { items };
}

app.get("/feed", pubCache(10), async (c) => {
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 15;
  const before = c.req.query("before") || undefined;
  const withReactions = c.req.query("withReactions") === "1";

  // 设计明确 before 翻页不做读模型，保持 live 现算；withReactions=1 仍按返回 items 现算。
  if (before) {
    const items = await buildFeed(c.env.DB, { limit, before });
    return c.json(await feedBody(c, items, withReactions));
  }

  const items = await readFeedSlice(c, limit);
  if (items !== null) {
    return c.json(await feedBody(c, items, withReactions), 200, { "x-read-model": "d1" });
  }
  if (c.env.COMPUTE) return feedMiss(c);
  const live = await buildFeed(c.env.DB, { limit });
  return c.json(await feedBody(c, live, withReactions));
});

// 首页聚合端点（v5.0.2）：把首屏 5 个公开读面合成一个响应，前端一轮从 6 个请求降到 2 个
// （/home + /live），并消掉原先 reactions 那次串行往返。
// feed 段先读 D1 读模型：命中就只 slice；miss 且有 COMPUTE 走受守卫入队并直接 503。
// feed=0：跳过 feed/reactions 读取与计算，供 Home 拆出独立的 10s /feed 请求。
// 其余四段没有读模型，仍现算（tournaments/upcoming/announcement 的读面很小，见 P2-A 后的 CPU 报告）。
// reactions 由服务端从 feed ids 现算，与 GET /api/interact/reactions 共用同一构造器。
// pubCache(300) 保留：Home 的其它区块仍每 300s 才冷算；503 不经它缓存。
app.get("/home", pubCache(300), async (c) => {
  const limitRaw = Number(c.req.query("limit"));
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 50) : 15;
  const feedOff = c.req.query("feed") === "0";

  if (feedOff) {
    const [tournaments, upcoming, announcement] = await Promise.all([
      buildTournamentList(c.env.DB),
      buildUpcomingList(c.env.DB),
      buildAnnouncement(c.env.DB),
    ]);
    return c.json({ tournaments, upcoming, announcement, feed: [], reactions: {} });
  }

  const items = await readFeedSlice(c, limit);
  if (items === null && c.env.COMPUTE) return feedMiss(c);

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
