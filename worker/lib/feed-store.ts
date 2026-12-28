// feed 分段存储（表见 migrations/0051_feed_item.sql）：
// 赛事条目按 segment='tournament:{tid}' 整段替换，周报单独占 segment='weekly'；
// 读路径仍只读 public_read_model(kind='feed', model_key='0')，由 refreshFeedReadModel 从 top 50 重写。
import type { FeedItemDTO } from "../../shared/news";
import { readReadModel, writeReadModel } from "./read-model";

export type FeedSegment = `tournament:${number}` | "weekly";

export const FEED_META_KEYS = [
  "seeded",
  "seed_attempts",
  "seed_last_attempt_at",
  "weekly_week",
  "weekly_attempts",
  "weekly_last_attempt_at",
  "top_last_attempt_at",
] as const;
export type FeedMetaKey = (typeof FEED_META_KEYS)[number];

/** 每条 INSERT 最多 25 条（25×4=100 绑定参数，D1 单条语句上限 100）。 */
const INSERT_CHUNK = 25;

/** deleteExcept 每次 DELETE 最多删 30 个过期 segment（每个 1 个绑定参数）。 */
const DELETE_CHUNK = 30;

/** 同段替换的语句列表：一条 DELETE + 按 25 条分块的多行 INSERT，交给同一个 batch。 */
function segmentStatements(
  db: D1Database,
  segment: FeedSegment,
  items: FeedItemDTO[],
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [
    db.prepare("DELETE FROM feed_item WHERE segment = ?").bind(segment),
  ];
  for (let i = 0; i < items.length; i += INSERT_CHUNK) {
    const chunk = items.slice(i, i + INSERT_CHUNK);
    const placeholders = chunk.map(() => "(?,?,?,?)").join(",");
    statements.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO feed_item (id,segment,at,body) VALUES ${placeholders}`,
        )
        .bind(
          ...chunk.flatMap((item) => [
            item.id,
            segment,
            item.at,
            JSON.stringify(item),
          ]),
        ),
    );
  }
  return statements;
}

export async function replaceFeedSegment(
  db: D1Database,
  segment: FeedSegment,
  items: FeedItemDTO[],
): Promise<void> {
  await db.batch(segmentStatements(db, segment, items));
}

export async function replaceWeeklySegment(
  db: D1Database,
  item: FeedItemDTO | null,
): Promise<void> {
  await db.batch(segmentStatements(db, "weekly", item ? [item] : []));
}

export async function deleteFeedTournamentSegmentsExcept(
  db: D1Database,
  keepTids: number[],
): Promise<void> {
  if (keepTids.length === 0) {
    await db.prepare("DELETE FROM feed_item WHERE segment LIKE 'tournament:%'").run();
    return;
  }
  const rows = await db
    .prepare("SELECT DISTINCT segment FROM feed_item WHERE segment LIKE 'tournament:%'")
    .all<{ segment: string }>();
  const keep = new Set(keepTids.map((tid) => `tournament:${tid}`));
  const stale = rows.results.map((r) => r.segment).filter((segment) => !keep.has(segment));
  if (stale.length === 0) return;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < stale.length; i += DELETE_CHUNK) {
    const chunk = stale.slice(i, i + DELETE_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    statements.push(
      db
        .prepare(`DELETE FROM feed_item WHERE segment IN (${placeholders})`)
        .bind(...chunk),
    );
  }
  await db.batch(statements);
}

export async function listTopFeedItems(
  db: D1Database,
  limit = 50,
): Promise<FeedItemDTO[]> {
  const cap = Math.min(Math.max(limit, 1), 50);
  const rows = await db
    .prepare("SELECT body FROM feed_item ORDER BY at DESC, id ASC LIMIT ?")
    .bind(cap)
    .all<{ body: string }>();
  const items: FeedItemDTO[] = [];
  for (const row of rows.results) {
    try {
      const parsed = JSON.parse(row.body) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("feed_item body 不是对象");
      }
      items.push(parsed as FeedItemDTO);
    } catch (e) {
      console.error(
        "feed_item body 解析失败，已跳过：",
        e instanceof Error ? e.message : e,
      );
    }
  }
  return items;
}

export async function refreshFeedReadModel(db: D1Database): Promise<FeedItemDTO[]> {
  const items = await listTopFeedItems(db, 50);
  await writeReadModel(db, "feed", 0, JSON.stringify({ items }));
  return items;
}

export async function hasUsableFeedReadModel(db: D1Database): Promise<boolean> {
  const raw = await readReadModel(db, "feed", 0);
  if (raw == null) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    return Array.isArray((parsed as { items?: unknown }).items);
  } catch {
    return false;
  }
}

export async function getFeedMeta(db: D1Database): Promise<Record<string, string>> {
  const rows = await db
    .prepare("SELECT key, value FROM feed_meta")
    .all<{ key: string; value: string }>();
  const out: Record<string, string> = {};
  for (const row of rows.results) out[row.key] = row.value;
  return out;
}

/** feed_meta 单键 upsert 语句：单独 set 或与 job 入队同 batch 复用。 */
export function buildSetFeedMetaStmt(
  db: D1Database,
  key: FeedMetaKey,
  value: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO feed_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(key, value);
}

export async function setFeedMeta(
  db: D1Database,
  key: FeedMetaKey,
  value: string,
): Promise<void> {
  await buildSetFeedMetaStmt(db, key, value).run();
}
