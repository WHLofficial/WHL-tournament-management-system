// feed 分段存储（migrations/0051_feed_item.sql + worker/lib/feed-store.ts）：
// feed_item 按 segment 整段替换，feed_meta 存构建元数据，top 50 仍写 feed/0 读模型。
import { expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, sqlAll, sqlGet } from "./d1";
import type { FeedItemDTO } from "../shared/news";
import {
  FEED_META_KEYS,
  deleteFeedTournamentSegmentsExcept,
  getFeedMeta,
  hasUsableFeedReadModel,
  listTopFeedItems,
  refreshFeedReadModel,
  replaceFeedSegment,
  replaceWeeklySegment,
  setFeedMeta,
} from "../worker/lib/feed-store";
import { writeReadModel } from "../worker/lib/read-model";

function fresh() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
}

const item = (
  id: string,
  at: string | null = "2026-03-01T00:00:00.000Z",
  patch: Partial<FeedItemDTO> = {},
): FeedItemDTO => ({
  id,
  kind: "match",
  at,
  title: `标题 ${id}`,
  body: `正文 ${id}`,
  ...patch,
});

const idsOf = (sqlite: DatabaseSync, segment: string): string[] =>
  sqlAll<{ id: string }>(
    sqlite,
    "SELECT id FROM feed_item WHERE segment = ? ORDER BY id",
    segment,
  ).map((r) => r.id);

it("replaceFeedSegment 整段替换：只删同段旧行，别的段不受影响", async () => {
  const { sqlite, db } = fresh();
  await replaceFeedSegment(db, "tournament:1", [item("match:1"), item("match:2")]);
  await replaceFeedSegment(db, "tournament:2", [item("match:3")]);
  await replaceFeedSegment(db, "tournament:1", [item("match:4"), item("match:5")]);

  expect(idsOf(sqlite, "tournament:1")).toEqual(["match:4", "match:5"]);
  expect(idsOf(sqlite, "tournament:2")).toEqual(["match:3"]);
  const row = sqlGet<{ body: string }>(
    sqlite,
    "SELECT body FROM feed_item WHERE id = ?",
    "match:4",
  );
  expect(JSON.parse(row!.body)).toEqual(item("match:4"));
});

it("replaceFeedSegment 同段重复 id 只保留一条（后者覆盖）", async () => {
  const { sqlite, db } = fresh();
  await replaceFeedSegment(db, "tournament:1", [
    item("match:1", "2026-03-01T00:00:00.000Z", { body: "旧" }),
    item("match:1", "2026-03-01T01:00:00.000Z", { body: "新" }),
    item("match:2"),
  ]);

  expect(idsOf(sqlite, "tournament:1")).toEqual(["match:1", "match:2"]);
  const row = sqlGet<{ at: string; body: string }>(
    sqlite,
    "SELECT at, body FROM feed_item WHERE id = ?",
    "match:1",
  );
  expect(row!.at).toBe("2026-03-01T01:00:00.000Z");
  expect(JSON.parse(row!.body).body).toBe("新");
});

it("replaceWeeklySegment(null) 只删 weekly，不影响赛事段", async () => {
  const { sqlite, db } = fresh();
  await replaceFeedSegment(db, "tournament:1", [item("match:1")]);
  await replaceWeeklySegment(
    db,
    item("weekly:2026-02-23", "2026-02-23T00:00:00.000Z", { kind: "weekly" }),
  );
  expect(idsOf(sqlite, "weekly")).toEqual(["weekly:2026-02-23"]);

  await replaceWeeklySegment(db, null);
  expect(idsOf(sqlite, "weekly")).toEqual([]);
  expect(idsOf(sqlite, "tournament:1")).toEqual(["match:1"]);
});

it("deleteFeedTournamentSegmentsExcept 保留指定赛事段与 weekly；空数组删除全部赛事段", async () => {
  const { sqlite, db } = fresh();
  for (const tid of [1, 2, 3]) {
    await replaceFeedSegment(db, `tournament:${tid}`, [item(`match:${tid}`)]);
  }
  await replaceWeeklySegment(
    db,
    item("weekly:2026-02-23", "2026-02-23T00:00:00.000Z", { kind: "weekly" }),
  );

  await deleteFeedTournamentSegmentsExcept(db, [1, 2]);
  expect(idsOf(sqlite, "tournament:1")).toEqual(["match:1"]);
  expect(idsOf(sqlite, "tournament:2")).toEqual(["match:2"]);
  expect(idsOf(sqlite, "tournament:3")).toEqual([]);
  expect(idsOf(sqlite, "weekly")).toEqual(["weekly:2026-02-23"]);

  await replaceFeedSegment(db, "tournament:3", [item("match:3")]);
  await deleteFeedTournamentSegmentsExcept(db, []);
  expect(
    sqlAll(sqlite, "SELECT id FROM feed_item WHERE segment LIKE 'tournament:%'"),
  ).toEqual([]);
  expect(idsOf(sqlite, "weekly")).toEqual(["weekly:2026-02-23"]);
});

it("deleteFeedTournamentSegmentsExcept 跨 30 分块边界不误删保留赛事（40 段）", async () => {
  const { sqlite, db } = fresh();
  for (let tid = 1; tid <= 40; tid++) {
    await replaceFeedSegment(db, `tournament:${tid}`, [item(`match:${tid}`)]);
  }
  await replaceWeeklySegment(
    db,
    item("weekly:2026-02-23", "2026-02-23T00:00:00.000Z", { kind: "weekly" }),
  );

  // 全部保留：一条都不删（旧的分块 NOT IN 实现会在这里删光所有赛事段）
  await deleteFeedTournamentSegmentsExcept(
    db,
    Array.from({ length: 40 }, (_, i) => i + 1),
  );
  expect(
    sqlAll(sqlite, "SELECT DISTINCT segment FROM feed_item WHERE segment LIKE 'tournament:%'"),
  ).toHaveLength(40);
  expect(idsOf(sqlite, "tournament:40")).toEqual(["match:40"]);

  // 保留 1..35：只删 36..40，weekly 不动
  await deleteFeedTournamentSegmentsExcept(
    db,
    Array.from({ length: 35 }, (_, i) => i + 1),
  );
  expect(
    sqlAll<{ segment: string }>(
      sqlite,
      "SELECT DISTINCT segment FROM feed_item WHERE segment LIKE 'tournament:%'",
    )
      .map((r) => Number(r.segment.slice("tournament:".length)))
      .sort((a, b) => a - b),
  ).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
  expect(idsOf(sqlite, "tournament:36")).toEqual([]);
  expect(idsOf(sqlite, "weekly")).toEqual(["weekly:2026-02-23"]);

  // 空数组：删光所有 tournament 段，weekly 仍保留
  await deleteFeedTournamentSegmentsExcept(db, []);
  expect(
    sqlAll(sqlite, "SELECT id FROM feed_item WHERE segment LIKE 'tournament:%'"),
  ).toEqual([]);
  expect(idsOf(sqlite, "weekly")).toEqual(["weekly:2026-02-23"]);
});

it("listTopFeedItems 按 at DESC, id ASC 取前 3（输入 60 条也只返回 3）", async () => {
  const { db } = fresh();
  const items = Array.from({ length: 60 }, (_, i) =>
    item(
      `match:${String(i).padStart(3, "0")}`,
      i === 59 ? "2026-03-02T00:00:00.000Z" : "2026-03-01T00:00:00.000Z",
    ),
  );
  await replaceFeedSegment(db, "tournament:1", items);

  const top = await listTopFeedItems(db, 3);
  expect(top.map((x) => x.id)).toEqual(["match:059", "match:000", "match:001"]);
  expect(top).toEqual([items[59], items[0], items[1]]);
});

it("listTopFeedItems 按 at DESC, id ASC，at 为 NULL 的条目沉底且原样存 NULL", async () => {
  const { sqlite, db } = fresh();
  await replaceFeedSegment(db, "tournament:1", [
    item("match:null", null),
    item("match:2", "2026-03-02T00:00:00.000Z"),
    item("match:1", "2026-03-02T00:00:00.000Z"),
    item("match:0", "2026-03-01T00:00:00.000Z"),
  ]);
  await replaceWeeklySegment(db, item("weekly:null", null, { kind: "weekly" }));

  const stored = sqlGet<{ at: string | null }>(
    sqlite,
    "SELECT at FROM feed_item WHERE id = ?",
    "match:null",
  );
  expect(stored!.at).toBeNull();
  const weeklyStored = sqlGet<{ at: string | null }>(
    sqlite,
    "SELECT at FROM feed_item WHERE id = ?",
    "weekly:null",
  );
  expect(weeklyStored!.at).toBeNull();

  const top = await listTopFeedItems(db, 10);
  expect(top.map((x) => x.id)).toEqual([
    "match:1",
    "match:2",
    "match:0",
    "match:null",
    "weekly:null",
  ]);
});

it("listTopFeedItems 默认取 50，limit 收敛到 1–50", async () => {
  const { db } = fresh();
  const items = Array.from({ length: 60 }, (_, i) =>
    item(`match:${String(i).padStart(3, "0")}`),
  );
  await replaceFeedSegment(db, "tournament:1", items);

  expect(await listTopFeedItems(db)).toHaveLength(50);
  expect(await listTopFeedItems(db, 999)).toHaveLength(50);
  expect(await listTopFeedItems(db, 0)).toHaveLength(1);
});

it("listTopFeedItems 跳过单条坏 body 并记 console.error，不让整页 500", async () => {
  const { sqlite, db } = fresh();
  await replaceFeedSegment(db, "tournament:1", [item("match:1")]);
  sqlite
    .prepare("INSERT INTO feed_item (id, segment, at, body) VALUES (?, ?, ?, ?)")
    .run("bad-json", "tournament:1", "2026-03-02T00:00:00.000Z", "{broken");
  sqlite
    .prepare("INSERT INTO feed_item (id, segment, at, body) VALUES (?, ?, ?, ?)")
    .run("bad-null", "tournament:1", "2026-03-01T12:00:00.000Z", "null");

  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const top = await listTopFeedItems(db, 5);
    expect(top.map((x) => x.id)).toEqual(["match:1"]);
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("refreshFeedReadModel 把 top 50 写入 public_read_model('feed','0') 并返回同数组", async () => {
  const { sqlite, db } = fresh();
  const items = Array.from({ length: 60 }, (_, i) =>
    item(`match:${String(i).padStart(3, "0")}`),
  );
  await replaceFeedSegment(db, "tournament:1", items);

  const out = await refreshFeedReadModel(db);
  expect(out).toEqual(await listTopFeedItems(db, 50));
  expect(out).toHaveLength(50);

  const row = sqlGet<{ body: string }>(
    sqlite,
    "SELECT body FROM public_read_model WHERE kind = 'feed' AND model_key = '0'",
  );
  expect(JSON.parse(row!.body)).toEqual({ items: out });
});

it("getFeedMeta 初始 {}，setFeedMeta upsert 覆盖", async () => {
  const { db } = fresh();
  expect(await getFeedMeta(db)).toEqual({});

  await setFeedMeta(db, "seeded", "0");
  await setFeedMeta(db, "seeded", "1");
  await setFeedMeta(db, "seed_attempts", "2");
  expect(await getFeedMeta(db)).toEqual({ seeded: "1", seed_attempts: "2" });
});

it("FEED_META_KEYS 列出全部元数据键", () => {
  expect([...FEED_META_KEYS]).toEqual([
    "seeded",
    "seed_attempts",
    "seed_last_attempt_at",
    "weekly_week",
    "weekly_attempts",
    "weekly_last_attempt_at",
    "top_last_attempt_at",
  ]);
});

it("replaceFeedSegment 110 条按 25 条分块（每条 ≤100 绑定参数），同一 batch 完成", async () => {
  const { sqlite, db: raw } = fresh();
  const paramsPerInsert: number[] = [];
  let batchCalls = 0;
  const db = {
    prepare(sql: string) {
      const stmt = raw.prepare(sql);
      if (!/^\s*INSERT/i.test(sql)) return stmt;
      return {
        bind(...args: unknown[]) {
          paramsPerInsert.push(args.length);
          return stmt.bind(...args);
        },
      };
    },
    async batch(statements: unknown[]) {
      batchCalls += 1;
      return raw.batch(statements as never);
    },
  } as unknown as D1Database;

  const items = Array.from({ length: 110 }, (_, i) =>
    item(`match:${String(i).padStart(3, "0")}`),
  );
  await replaceFeedSegment(db, "tournament:1", items);

  expect(idsOf(sqlite, "tournament:1")).toHaveLength(110);
  expect(batchCalls).toBe(1);
  // 110 条 → 25×4+10：每条 INSERT 最多 25 个元组（4 个绑定/元组，≤ D1 100 参数上限）
  expect(paramsPerInsert).toEqual([100, 100, 100, 100, 40]);
});

it("hasUsableFeedReadModel：无 feed/0、坏 JSON、非对象、items 非数组都算不可用", async () => {
  const { db } = fresh();
  expect(await hasUsableFeedReadModel(db)).toBe(false);

  await writeReadModel(db, "feed", 0, JSON.stringify({ items: [item("match:1")] }));
  expect(await hasUsableFeedReadModel(db)).toBe(true);

  for (const bad of ["not-json", "{}", '{"items":null}', "[]", '{"items":{}}']) {
    await writeReadModel(db, "feed", 0, bad);
    expect(await hasUsableFeedReadModel(db), bad).toBe(false);
  }
});
