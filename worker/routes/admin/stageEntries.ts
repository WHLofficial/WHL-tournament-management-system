// 阶段名册管理端接口（P1 Task 3）：读名册 / 手动加队 / 手动移队。
// 规则以 docs/superpowers/specs/2026-12-07-stage-roster-and-multi-entry-design.md 为准：
// - 阶段已有任何场次（不分状态）时，名册锁定：加/移都 409；
// - 手动加写 entry_source='manual'，seed 按阶段 MAX+1；withdrawn 行可被手动加复活；
// - 移队：manual/backfill 软删成硬删，其余来源保留行并置 status='withdrawn'（审计 + 防规则复活）。
// 权限与阶段管理一致（tour.match.manage，admin.ts 已统一挂载，这里再显式声明，单独挂载也安全）。
import { Hono } from "hono";
import type { AppEnv } from "../../env";
import { listStageEntries, stageRosterState } from "../../lib/stageEntry";
import { requirePermission } from "../../middleware/auth";

const app = new Hono<AppEnv>();

app.use("*", requirePermission("tour.match.manage"));

const fail = (c: { json: Function }, status: number, message: string) =>
  c.json({ message }, status);

// stage 必须属于 URL 里的赛事；不存在与跨赛事一律 404，避免泄露别家阶段 id
async function stageExists(db: D1Database, tid: number, stageId: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT id FROM stage WHERE id = ? AND tournament_id = ?")
    .bind(stageId, tid)
    .first<{ id: number }>();
  return row !== null;
}

type EntryRow = { id: number; group_id: number | null };
type StageEntryRow = { id: number; status: "active" | "withdrawn"; entry_source: string };

app.get("/:id/stages/:stageId/entries", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  if (!(await stageExists(c.env.DB, tid, stageId))) return fail(c, 404, "阶段不存在");

  const [entries, rosterState] = await Promise.all([
    listStageEntries(c.env.DB, stageId),
    stageRosterState(c.env.DB, stageId),
  ]);
  return c.json({ entries, rosterState });
});

app.post("/:id/stages/:stageId/entries", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  if (!(await stageExists(c.env.DB, tid, stageId))) return fail(c, 404, "阶段不存在");

  // 名册锁定：阶段只要排过任意一场（含 pending），就不允许再改人选
  const locked = await c.env.DB.prepare("SELECT 1 AS found FROM match WHERE stage_id = ? LIMIT 1")
    .bind(stageId)
    .first<{ found: number }>();
  if (locked) return fail(c, 409, "该阶段已有场次，不能调整名册");

  const body = (await c.req.json().catch(() => null)) as { entryIds?: unknown } | null;
  const rawIds = body?.entryIds;
  if (
    !Array.isArray(rawIds) ||
    !rawIds.every((id) => typeof id === "number" && Number.isInteger(id) && id > 0)
  ) {
    return fail(c, 400, "entryIds 必须是报名 id 数组");
  }
  const entryIds = rawIds as number[];

  // 先整批校验归属，避免「前两条加进去、第三条才报不存在」的半成品
  const entries: EntryRow[] = [];
  for (const entryId of entryIds) {
    const entry = await c.env.DB.prepare(
      "SELECT id, group_id FROM entry WHERE id = ? AND tournament_id = ?",
    )
      .bind(entryId, tid)
      .first<EntryRow>();
    if (!entry) return fail(c, 400, "报名不存在");
    entries.push(entry);
  }

  const added: number[] = [];
  const skipped: Array<{ entryId: number; reason: string }> = [];
  for (const entry of entries) {
    const existing = await c.env.DB.prepare(
      "SELECT id, status FROM stage_entry WHERE stage_id = ? AND entry_id = ?",
    )
      .bind(stageId, entry.id)
      .first<StageEntryRow>();
    if (existing?.status === "active") {
      skipped.push({ entryId: entry.id, reason: "已在本阶段名册" });
      continue;
    }

    // 每次单独取 max：同一批里逐条插入也能拿到 1、2、3…（D1 单语句串行执行）
    const next = await c.env.DB.prepare(
      "SELECT COALESCE(MAX(seed), 0) + 1 AS seed FROM stage_entry WHERE stage_id = ?",
    )
      .bind(stageId)
      .first<{ seed: number }>();
    const seed = next?.seed ?? 1;

    if (existing) {
      // withdrawn 行复活：手动加意味着这条记录自此由管理员维护，来源转 manual。
      // entry.group_id 是赛事级历史值，可能指向前一阶段的分组：只复制属于本阶段的 group。
      await c.env.DB.prepare(
        `UPDATE stage_entry
         SET status = 'active', entry_source = 'manual',
             group_id = (SELECT g.id FROM "group" g WHERE g.stage_id = ?2 AND g.id = ?3),
             seed = ?4, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1`,
      )
        .bind(existing.id, stageId, entry.group_id, seed)
        .run();
    } else {
      const inserted = await c.env.DB.prepare(
        `INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, group_id, entry_source, seed, status)
         VALUES (?1, ?2, ?3,
                 (SELECT g.id FROM "group" g WHERE g.stage_id = ?2 AND g.id = ?4),
                 'manual', ?5, 'active')`,
      )
        .bind(tid, stageId, entry.id, entry.group_id, seed)
        .run();
      if (inserted.meta.changes === 0) {
        // 并发下另一请求已插入同一 (stage, entry)：不报 500，按「已在本阶段名册」返回。
        skipped.push({ entryId: entry.id, reason: "已在本阶段名册" });
        continue;
      }
    }
    added.push(entry.id);
  }

  return c.json({ added, skipped });
});

app.delete("/:id/stages/:stageId/entries/:entryId", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const entryId = Number(c.req.param("entryId"));
  if (!(await stageExists(c.env.DB, tid, stageId))) return fail(c, 404, "阶段不存在");

  // 名册锁定：阶段只要排过任意一场（含 pending），整个阶段的名册就冻结（规格 §4.3）。
  const locked = await c.env.DB.prepare("SELECT 1 AS found FROM match WHERE stage_id = ? LIMIT 1")
    .bind(stageId)
    .first<{ found: number }>();
  if (locked) return fail(c, 409, "该阶段已有场次，不能调整名册");

  const row = await c.env.DB.prepare(
    "SELECT id, entry_source FROM stage_entry WHERE stage_id = ? AND entry_id = ?",
  )
    .bind(stageId, entryId)
    .first<{ id: number; entry_source: string }>();
  if (!row) return fail(c, 404, "该队不在本阶段名册中");

  if (row.entry_source === "manual" || row.entry_source === "backfill") {
    await c.env.DB.prepare("DELETE FROM stage_entry WHERE id = ?").bind(row.id).run();
    return c.json({ ok: true });
  }

  await c.env.DB.prepare(
    "UPDATE stage_entry SET status = 'withdrawn', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
  )
    .bind(row.id)
    .run();
  return c.json({ ok: true, withdrawn: true });
});

export default app;
