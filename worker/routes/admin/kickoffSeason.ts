// 赛季级排期管理端接口（S1 总览/版本 + S3 五端点 + 赛季元数据）。
//
// 赛季元数据（赛季跟随 Club，0049）：
//   GET    /seasons                              赛季列表（Club 绑定状态 + 赛事数）
//   POST   /seasons/sync                         手动兜底同步 Club 赛季（cron 同源）
//   PATCH  /seasons/:id                          改 weeks（settled 只读，不低已有窗口最大周次）
//   GET    /seasons/:id/windows                  赛历窗口（按赛事分组，带占用状态）
//   POST   /seasons/:id/windows                  新增窗口（写后重算阶段映射）
//   POST   /seasons/:id/windows/clone            从指定赛季克隆窗口（按赛事类型映射）
//   POST   /seasons/:id/windows/generate         批量生成窗口（轮次范围 + 周间隔）
//   PATCH  /seasons/:id/windows/:windowId        只改周次/起止天/时刻覆盖（键不可变）
//   DELETE /seasons/:id/windows/:windowId        删窗口（阶段映射级联）
//
// 设计 docs/design-season-scheduler.md §5：
//   GET    /seasons/:id/schedule                 赛季总览（S1，含 pins 钉子）
//   POST   /seasons/:id/schedule/preview        整季预览（S3，可传 segmentIds 部分求解）
//   POST   /seasons/:id/schedule/commit          提交成新版本（S3，硬冲突 409）
//   POST   /seasons/:id/schedule/publish         公布并锁定版本（S3）
//   POST   /seasons/:id/schedule/restore/:rid   回滚到版本（S3，落成 restored 新版本）
//   GET    /seasons/:id/schedule/snapshots       版本列表（S1）
//   POST   /seasons/:id/schedule/archive         一次性基线归档（S1，幂等 revision 1）
//
// 旧窗口接口（/tournaments/:id/windows/...）完全保留，仍走 admin/kickoff.ts；
// 那边的体检入口内部改调本模块的赛季级校验器（validateSeason）。
//
// commit 的防伪口径：客户端不回传 assignments，只回传候选 key + 提案 hash；
// 服务端用相同参数重跑 scheduleSeason（固定 seed/步数可复现）→ 按 hash 对上才落库。
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../../env";
import { auditStmt } from "../../lib/audit";
import {
  SeasonRevisionError,
  SeasonExplainError,
  archiveSeasonRevision,
  explainSeasonPlacement,
  guardChangesStmt,
  guardRevisionStmt,
  hashSeasonAssignments,
  impactSeasonRules,
  listSeasonRevisions,
  listStageRoundWindows,
  loadSeasonData,
  loadSeasonRules,
  movableSeasonMatchIds,
  normalizeSeasonPins,
  restoreSeasonRevision,
  runSeasonRevisionBatch,
  saveSeasonRules,
  scheduleSeason,
  seasonCommitGate,
  validateSeason,
  validateSeasonPins,
  validateSeasonRuleSet,
  SeasonPinConflictError,
  type SeasonExplainInput,
  type SeasonPlacement,
  type SeasonRule,
  type SeasonViolation,
} from "../../lib/kickoffSeason";
import {
  clearSeasonPin,
  listSeasonPins,
  pinTargetError,
  setSeasonPin,
  type SeasonPinInput,
} from "../../lib/schedulePins";
import { enqueueMatchesInjuryScans } from "../../lib/injury-scan-triggers";
import {
  cloneSourceWindowsSql,
  generateWindowConflictSql,
  isWindowStream,
  loadWindowStages,
  planWindowClone,
  planWindowGeneration,
  remapWindowSql,
  validateWindowInput,
  windowDeleteSql,
  windowInsertSql,
  windowIsUsed,
  windowListSql,
  windowUpdateSql,
  windowUsedSql,
  WINDOW_STREAMS,
  type CloneSourceWindow,
  type SeasonWindowInput,
  type WindowUsageRow,
} from "../../lib/seasonWindows";
import { syncClubSeasonFromApi } from "../../lib/seasonSync";
import type { Bindings } from "../../env";

const app = new Hono<AppEnv>();

/**
 * 赛季路由的 :id 是赛季 id，而读模型的 tid 是赛事 id（rebuild=...&tid=）。
 * 一次赛季提交可能跨多个赛事：单赛事精确到 tid，多赛事用 active 全量重建。
 * 只入队 matches scan，重算与读模型都由 scan 完成；入队是 best-effort，失败只记日志。
 */
async function enqueueSeasonInjuryScans(
  env: Bindings,
  seasonId: number,
  matchIds: number[],
  trigger: "season_commit" | "restore",
  actorUserId: number | null,
) {
  const ids = [...new Set(matchIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return;
  let tids: number[] = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT DISTINCT tournament_id AS tid FROM round_window WHERE season_id = ? ORDER BY tournament_id"
    )
      .bind(seasonId)
      .all<{ tid: number }>();
    tids = (results ?? []).map((row) => row.tid);
  } catch (err) {
    console.error("season injury scan lookup failed:", err instanceof Error ? err.message : err);
  }
  const readModelQueries =
    tids.length === 1
      ? [`rebuild=toplists,stats&tid=${tids[0]}`]
      : ["rebuild=active&kinds=standings,toplists,stats"];
  await enqueueMatchesInjuryScans(env, {
    matchIds: ids,
    trigger,
    actorUserId,
    readModelQueries,
  });
}

/**
 * 部分提交只 gate「本次选中段 + 选中场次直接相关」的硬冲突。
 * 其他段的历史烂账留给整季总览/对应段的局部重排处理，不能把一次局部修复卡死。
 */
function scopedCommitViolations(
  violations: SeasonViolation[],
  segmentIds: Set<number>,
  matchIds: Set<number>
): SeasonViolation[] {
  return violations.filter(
    (v) =>
      (v.segmentId != null && segmentIds.has(v.segmentId)) ||
      matchIds.has(v.matchId) ||
      (v.relatedMatchId != null && matchIds.has(v.relatedMatchId))
  );
}

/** 路由参数 id：只认纯数字（1e3 / " 1 " / "1.5" 一律当非法，不能靠 Number 的宽松解析兜底）。 */
function parseSeasonId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function seasonNotFound(c: Context<AppEnv>) {
  return c.json({ message: "赛季不存在" }, 404);
}

// SeasonRevisionError → HTTP 的统一映射：
//   season_not_found / revision_not_found → 404
//   segment_not_found → 400（preview/commit 的 segmentIds 参数不合法）
//   empty_schedule / hash_mismatch / segment_locked → 409
// SeasonPinConflictError 单独映射成 409 钉子冲突（无效档位 / 超容量 / 同队间隔不足）。
function seasonError(c: Context<AppEnv>, err: unknown) {
  if (err instanceof SeasonPinConflictError) {
    return c.json({ message: "钉子冲突", conflicts: err.conflicts }, 409);
  }
  if (err instanceof SeasonRevisionError) {
    const status =
      err.code === "season_not_found" || err.code === "revision_not_found"
        ? 404
        : err.code === "segment_not_found"
          ? 400
          : 409;
    return c.json({ message: err.message }, status);
  }
  // Low-7：并发撞 `schedule_revision.revision` 先回 409，别把用户直接丢进 500。
  if (
    err instanceof Error &&
    err.message.includes("UNIQUE constraint failed") &&
    err.message.includes("schedule_revision.revision")
  ) {
    return c.json({ message: "排期版本号冲突，请重试" }, 409);
  }
  throw err;
}

// 解释落位的业务错误：match_not_found → 404，其余（状态/段不符/时刻不合法）→ 400。
function explainError(c: Context<AppEnv>, err: unknown) {
  if (err instanceof SeasonExplainError) {
    return c.json({ message: err.message }, err.code === "match_not_found" ? 404 : 400);
  }
  return seasonError(c, err);
}

/** 读 JSON body；空 body 视为 {}。JSON 坏了返回 null 由调用方 400。 */
async function readJsonBody(c: Context<AppEnv>): Promise<Record<string, unknown> | null> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** undefined=未提供；null=不合法；number[]=解析结果 */
function optionalIntList(raw: unknown): number[] | null | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((v) => !Number.isInteger(v) || v <= 0))
    return null;
  return raw as number[];
}

/** 排期钉子的时刻格式：HH:MM（00:00–23:59）。 */
const PIN_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** 钉子请求体严格校验：字段类型/范围不对一律 400，坏 body 不能落到下游变 500。 */
function parsePinBody(
  body: Record<string, unknown>
): { ok: true; input: SeasonPinInput } | { ok: false; message: string } {
  const { segmentId, day, time, note } = body;
  if (typeof segmentId !== "number" || !Number.isInteger(segmentId) || segmentId <= 0)
    return { ok: false, message: "segmentId 要是正整数" };
  if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7)
    return { ok: false, message: "day 要是 1–7 的整数" };
  if (typeof time !== "string" || !PIN_TIME.test(time))
    return { ok: false, message: "time 要是 HH:MM 格式" };
  if (note !== undefined && note !== null && typeof note !== "string")
    return { ok: false, message: "note 要是字符串或 null" };
  if (typeof note === "string" && note.length > 200)
    return { ok: false, message: "note 不能超过 200 字" };
  return { ok: true, input: { segmentId, day, time, note: note ?? null } };
}

/** 解释落位请求体的严格校验（R36）：坏 body 一律 400，不能落到下游变 500。 */
function parseExplainBody(
  body: Record<string, unknown>
): { ok: true; input: SeasonExplainInput } | { ok: false; message: string } {
  const { matchId, segmentId, day, time } = body;
  if (typeof matchId !== "number" || !Number.isInteger(matchId) || matchId <= 0)
    return { ok: false, message: "matchId 要是正整数" };
  if (typeof segmentId !== "number" || !Number.isInteger(segmentId) || segmentId <= 0)
    return { ok: false, message: "segmentId 要是正整数" };
  if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7)
    return { ok: false, message: "day 要是 1–7 的整数" };
  if (typeof time !== "string" || !PIN_TIME.test(time))
    return { ok: false, message: "time 要是 HH:MM 格式" };
  return { ok: true, input: { matchId, segmentId, day, time } };
}

/** seed/steps 的请求上限。steps 不封顶，steps=1e9 会直接把 Worker CPU 烧穿。 */
const MAX_SEED = Number.MAX_SAFE_INTEGER;
const MAX_STEPS = 20_000;

/** undefined=未提供；null=不合法；number=解析结果。带 max，防 steps=1e9 烧 Worker。 */
function optionalNonNegInt(raw: unknown, max: number): number | null | undefined {
  if (raw == null) return undefined;
  if (!Number.isInteger(raw) || (raw as number) < 0) return null;
  if ((raw as number) > max) return null;
  return raw as number;
}

/** preview/commit 共用的求解参数（seed/steps 默认走引擎常量）。 */
function solveOptionsFrom(body: Record<string, unknown>): {
  ok: true;
  options: { segmentIds?: number[]; seed?: number; steps?: number };
} | { ok: false; message: string } {
  const segmentIds = optionalIntList(body.segmentIds);
  if (segmentIds === null) return { ok: false, message: "segmentIds 要是非空正整数数组" };
  const seed = optionalNonNegInt(body.seed, MAX_SEED);
  if (seed === null) return { ok: false, message: `seed 要是 0–${MAX_SEED} 的整数` };
  const steps = optionalNonNegInt(body.steps, MAX_STEPS);
  if (steps === null) return { ok: false, message: `steps 要是 0–${MAX_STEPS} 的整数` };
  return {
    ok: true,
    options: {
      ...(segmentIds ? { segmentIds } : {}),
      ...(seed != null ? { seed } : {}),
      ...(steps != null ? { steps } : {}),
    },
  };
}

/** 把候选 assignments 合并进现有 placements，得到“写库后的全季现状”用于落版和体检。 */
function mergeSeasonPlacements(
  current: SeasonPlacement[],
  assignments: SeasonPlacement[]
): SeasonPlacement[] {
  const byMatch = new Map<number, SeasonPlacement>();
  for (const p of current) byMatch.set(p.matchId, p);
  for (const a of assignments) byMatch.set(a.matchId, a);
  return [...byMatch.values()].sort((a, b) => a.matchId - b.matchId);
}


// ---- 赛历窗口：写入口径 ------------------------------------------------------
// 窗口键（赛事/stream/round/leg）创建后不可变：PATCH 只改 week/dayStart/dayEnd/
// slotOverride，要换键就删了重建（映射表以键为锚，换键会让排期版本失效）。
// 守卫顺序见 docs/superpowers/specs/2026-12-11-season-follow-and-calendar-design.md §6.4。
// used（窗口已占用）= 已排期版本引用 / 窗口快照 / 映射场次已写死开球时刻；
// 只有 matchCount 不算占用（窗口存在但场次还没排，正是编辑器要改的对象）。

/** 窗口 id 与赛季 id 同一口径（正整数）。 */
function parseWindowId(raw: string): number | null {
  return parseSeasonId(raw);
}

type SeasonWindowRow = {
  id: number;
  tournament_id: number;
  stream: string;
  round: number;
  leg: number | null;
  week: number;
  day_start: number;
  day_end: number;
  slot_override: string | null;
  locked_at: string | null;
  season_weeks: number;
  season_status: string;
};

type SeasonWindowListRow = WindowUsageRow & {
  id: number;
  tournament_id: number;
  tournament_name: string;
  competition_type: string | null;
  stream: string;
  round: number;
  leg: number | null;
  week: number;
  day_start: number;
  day_end: number;
  slot_override: string | null;
  locked_at: string | null;
};

/** slot_override：接受 {day, slots:[{time, cap}]}；null/undefined 表示清空。 */
function parseSlotOverrideField(
  raw: unknown
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "slotOverride 要是 {day, slots} 对象" };
  }
  const { day, slots } = raw as { day?: unknown; slots?: unknown };
  if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) {
    return { ok: false, message: "slotOverride.day 要是 1–7 的整数" };
  }
  if (!Array.isArray(slots) || slots.length === 0) {
    return { ok: false, message: "slotOverride.slots 要是非空数组" };
  }
  const clean: Array<{ time: string; cap: number }> = [];
  for (const item of slots) {
    const slot = item as { time?: unknown; cap?: unknown } | null;
    if (slot == null || typeof slot.time !== "string" || !PIN_TIME.test(slot.time)) {
      return { ok: false, message: "slotOverride.slots[].time 要是 HH:MM" };
    }
    if (typeof slot.cap !== "number" || !Number.isInteger(slot.cap) || slot.cap <= 0) {
      return { ok: false, message: "slotOverride.slots[].cap 要是正整数" };
    }
    clean.push({ time: slot.time, cap: slot.cap });
  }
  return { ok: true, value: JSON.stringify({ day, slots: clean }) };
}

/** 落库值 → 响应值：坏 JSON / 旧版裸数组按 null 处理（读侧容错，与 kickoff.ts 同口径）。 */
function slotOverrideDto(raw: string | null): unknown {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) || !parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseWindowCreateBody(
  body: Record<string, unknown>
):
  | { ok: true; input: SeasonWindowInput; slotOverride: string | null }
  | { ok: false; message: string } {
  const { tournamentId, stream, round, leg, week, dayStart, dayEnd } = body;
  if (typeof tournamentId !== "number" || !Number.isInteger(tournamentId)) {
    return { ok: false, message: "tournamentId 要是正整数" };
  }
  if (!isWindowStream(stream)) {
    return { ok: false, message: `stream 只能是 ${WINDOW_STREAMS.join("/")}` };
  }
  if (typeof round !== "number" || !Number.isInteger(round)) {
    return { ok: false, message: "round 要是不小于 0 的整数" };
  }
  if (leg != null && (typeof leg !== "number" || (leg !== 1 && leg !== 2))) {
    return { ok: false, message: "leg 只能是 1 或 2" };
  }
  if (typeof week !== "number" || !Number.isInteger(week)) {
    return { ok: false, message: "week 要是整数" };
  }
  if (typeof dayStart !== "number" || !Number.isInteger(dayStart)) {
    return { ok: false, message: "dayStart 要是整数" };
  }
  if (typeof dayEnd !== "number" || !Number.isInteger(dayEnd)) {
    return { ok: false, message: "dayEnd 要是整数" };
  }
  const override = parseSlotOverrideField(body.slotOverride);
  if (!override.ok) return { ok: false, message: override.message };
  return {
    ok: true,
    input: { tournamentId, stream, round, leg: leg ?? null, week, dayStart, dayEnd },
    slotOverride: override.value,
  };
}

function seasonWindowDto(row: SeasonWindowListRow) {
  return {
    id: row.id,
    tournamentId: row.tournament_id,
    tournamentName: row.tournament_name,
    competitionType: row.competition_type,
    stream: row.stream,
    round: row.round,
    leg: row.leg,
    week: row.week,
    dayStart: row.day_start,
    dayEnd: row.day_end,
    slotOverride: slotOverrideDto(row.slot_override),
    lockedAt: row.locked_at,
    used: windowIsUsed(row),
    matchCount: row.match_count,
    scheduledCount: row.scheduled_count,
    assignmentCount: row.assignment_count,
    stageCount: row.stage_count,
  };
}

/** 写后回读单窗口（复用列表 SQL，窗口数小，避免第二份列定义漂移）。 */
async function readSeasonWindowDto(db: D1Database, seasonId: number, windowId: number) {
  const { results } = await db.prepare(windowListSql(seasonId)).all<SeasonWindowListRow>();
  const row = (results ?? []).find((r) => r.id === windowId);
  return row ? seasonWindowDto(row) : null;
}

/** ux_round_window 撞唯一键（同赛事同 stream/round/leg）。 */
function windowUniqueConflict(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.includes("UNIQUE constraint failed") &&
    err.message.includes("ux_round_window")
  );
}

/**
 * 受守卫的写入命中 0 行时回读最新状态：窗口已被并发删除 → 404；
 * 结算/锁定/占用 → 对应 409；都不是 → 通用并发 409。
 */
async function windowWriteConflict(
  c: Context<AppEnv>,
  seasonId: number,
  windowId: number,
  action: "修改" | "删除"
) {
  const row = await c.env.DB.prepare(
    `SELECT rw.id, rw.locked_at, s.status AS season_status
       FROM round_window rw
       JOIN season s ON s.id = rw.season_id
      WHERE rw.id = ? AND rw.season_id = ?`
  )
    .bind(windowId, seasonId)
    .first<{ id: number; locked_at: string | null; season_status: string }>();
  if (!row) return c.json({ message: "窗口不存在" }, 404);
  if (row.season_status === "settled") return c.json({ message: "赛季已结算，赛历只读" }, 409);
  if (row.locked_at) return c.json({ message: `窗口已锁定，先解锁再${action}` }, 409);
  const usage = await c.env.DB.prepare(windowUsedSql(windowId)).first<WindowUsageRow>();
  if (usage && windowIsUsed(usage)) return c.json({ message: "窗口已有排期，先清除排期" }, 409);
  return c.json({ message: "窗口已被并发修改，请刷新后重试" }, 409);
}


// GET /seasons —— 赛季列表（管理端赛季页）：Club 绑定状态 + 本赛季赛事数。
// 只读；status 只由每小时同步写，不在这里暴露手工改状态的入口。
app.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.id, s.name, s.weeks, s.status, s.club_season, s.club_synced_at,
            (SELECT COUNT(*) FROM tournament t WHERE t.season_id = s.id) AS tournament_count
       FROM season s
      ORDER BY s.id DESC`
  ).all<{
    id: number;
    name: string;
    weeks: number;
    status: string;
    club_season: number | null;
    club_synced_at: string | null;
    tournament_count: number;
  }>();
  return c.json({
    seasons: results.map((r) => ({
      id: r.id,
      name: r.name,
      weeks: r.weeks,
      status: r.status,
      clubSeason: r.club_season,
      clubSyncedAt: r.club_synced_at,
      tournamentCount: r.tournament_count,
    })),
  });
});

// POST /seasons/sync —— 手动兜底同步 Club 赛季（与每小时 cron 同一套 lib）。
// 未配置 CLUB_API_BASE 返回 200 + skipped，管理端按「未配置」提示；网络/格式错误归 502。
app.post("/sync", async (c) => {
  try {
    const result = await syncClubSeasonFromApi(c.env);
    if (result.skipped === "no-club") {
      return c.json({ ...result, message: "未配置 CLUB_API_BASE" });
    }
    return c.json(result);
  } catch (err) {
    console.warn("season_sync_failed", err);
    return c.json({ message: "俱乐部平台暂不可用" }, 502);
  }
});

// PATCH /seasons/:id —— 改赛季周数（1..52）。
// settled 后只读；weeks 不能低于已有窗口的最大周次，否则窗口会悬在赛季外。
app.patch("/:id", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const weeks = body.weeks;
  if (typeof weeks !== "number" || !Number.isInteger(weeks) || weeks < 1 || weeks > 52) {
    return c.json({ message: "weeks 要是 1–52 的整数" }, 400);
  }

  const season = await c.env.DB.prepare("SELECT id, status FROM season WHERE id = ?")
    .bind(seasonId)
    .first<{ id: number; status: string }>();
  if (!season) return seasonNotFound(c);
  if (season.status === "settled") return c.json({ message: "赛季已结算，只读" }, 409);

  const maxRow = await c.env.DB.prepare(
    "SELECT MAX(week) AS max_week FROM round_window WHERE season_id = ?"
  )
    .bind(seasonId)
    .first<{ max_week: number | null }>();
  const maxWeek = maxRow?.max_week ?? 0;
  if (weeks < maxWeek) {
    return c.json({ message: `不能小于已有窗口的最大周次（第 ${maxWeek} 周）` }, 409);
  }

  await c.env.DB.prepare("UPDATE season SET weeks = ? WHERE id = ?").bind(weeks, seasonId).run();
  return c.json({ ok: true });
});

// GET /seasons/:id/windows —— 赛历编辑器数据源：按赛事分组的窗口，附占用状态。
// 分组外壳照 brief，窗口字段照 §6.3；used/matchCount 供 UI 置灰与提示。
app.get("/:id/windows", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const season = await c.env.DB.prepare("SELECT id, name, weeks, status FROM season WHERE id = ?")
    .bind(seasonId)
    .first<{ id: number; name: string; weeks: number; status: string }>();
  if (!season) return seasonNotFound(c);

  const { results } = await c.env.DB.prepare(windowListSql(seasonId)).all<SeasonWindowListRow>();
  const tournaments: Array<{
    tournamentId: number;
    tournamentName: string;
    competitionType: string | null;
    windows: ReturnType<typeof seasonWindowDto>[];
  }> = [];
  let group: (typeof tournaments)[number] | null = null;
  for (const row of results ?? []) {
    if (!group || group.tournamentId !== row.tournament_id) {
      group = {
        tournamentId: row.tournament_id,
        tournamentName: row.tournament_name,
        competitionType: row.competition_type,
        windows: [],
      };
      tournaments.push(group);
    }
    group.windows.push(seasonWindowDto(row));
  }
  return c.json({
    season: { id: season.id, name: season.name, weeks: season.weeks, status: season.status },
    tournaments,
  });
});

// POST /seasons/:id/windows —— 新增窗口。
// settled 只读；赛事必须属于本赛季；写成功后按当前阶段集合重算映射（INSERT OR IGNORE）。
// 唯一键冲突回 409：同赛事同 stream/round/leg 已有窗口，UI 应提示改现有窗口。
app.post("/:id/windows", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const parsed = parseWindowCreateBody(body);
  if (!parsed.ok) return c.json({ message: parsed.message }, 400);

  const season = await c.env.DB.prepare("SELECT id, weeks, status FROM season WHERE id = ?")
    .bind(seasonId)
    .first<{ id: number; weeks: number; status: string }>();
  if (!season) return seasonNotFound(c);
  if (season.status === "settled") return c.json({ message: "赛季已结算，赛历只读" }, 409);

  const tournament = await c.env.DB.prepare("SELECT id, season_id FROM tournament WHERE id = ?")
    .bind(parsed.input.tournamentId)
    .first<{ id: number; season_id: number | null }>();
  if (!tournament) return c.json({ message: "赛事不存在" }, 404);
  if (tournament.season_id !== seasonId) return c.json({ message: "赛事不属于该赛季" }, 409);

  const guard = validateWindowInput(parsed.input, season.weeks);
  if (!guard.ok) return c.json({ message: guard.message }, 400);

  const stages = await loadWindowStages(c.env.DB, parsed.input.tournamentId);
  let windowId: number;
  try {
    const results = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO round_window
           (season_id, tournament_id, stream, round, leg, week, day_start, day_end, slot_override, locked_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
          WHERE (SELECT status FROM season WHERE id = ?) <> 'settled'`
      ).bind(
        seasonId,
        parsed.input.tournamentId,
        parsed.input.stream,
        parsed.input.round,
        parsed.input.leg,
        parsed.input.week,
        parsed.input.dayStart,
        parsed.input.dayEnd,
        parsed.slotOverride,
        seasonId
      ),
      ...remapWindowSql(parsed.input.tournamentId, stages).map((sql) => c.env.DB.prepare(sql)),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 0) {
      return c.json({ message: "赛季已结算，赛历只读" }, 409);
    }
    windowId = Number(results[0]?.meta.last_row_id ?? 0);
  } catch (err) {
    if (windowUniqueConflict(err)) {
      return c.json({ message: "同一赛事同一轮次/回合的窗口已存在" }, 409);
    }
    throw err;
  }

  return c.json({ ok: true, window: await readSeasonWindowDto(c.env.DB, seasonId, windowId) });
});

// PATCH /seasons/:id/windows/:windowId —— 只改周次/起止天/时刻覆盖。
// 预检顺序：结算 → 锁定 → 键不可变（stream/round/leg/tournamentId 不同即 400）→
// 字段类型 → 已有排期 → 值域；预检只负责友好文案，不承担并发正确性。
// 真正的写守卫在 windowUpdateSql 的 WHERE 里（结算/锁定/占用同条件）：预检后有人公布
// 窗口或提交排期就命中 0 行 → 回读 409，不写库也不动映射。更新成功后才删旧映射并重建。
app.patch("/:id/windows/:windowId", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  const windowId = parseWindowId(c.req.param("windowId"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  if (windowId == null) return c.json({ message: "window id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);

  const row = await c.env.DB.prepare(
    `SELECT rw.id, rw.tournament_id, rw.stream, rw.round, rw.leg, rw.week,
            rw.day_start, rw.day_end, rw.slot_override, rw.locked_at,
            s.weeks AS season_weeks, s.status AS season_status
       FROM round_window rw
       JOIN season s ON s.id = rw.season_id
      WHERE rw.id = ? AND rw.season_id = ?`
  )
    .bind(windowId, seasonId)
    .first<SeasonWindowRow>();
  if (!row) return c.json({ message: "窗口不存在" }, 404);
  if (row.season_status === "settled") return c.json({ message: "赛季已结算，赛历只读" }, 409);
  if (row.locked_at) return c.json({ message: "窗口已锁定，先解锁再修改" }, 409);

  const immutable: Record<string, unknown> = {
    tournamentId: row.tournament_id,
    stream: row.stream,
    round: row.round,
    leg: row.leg,
  };
  for (const [key, current] of Object.entries(immutable)) {
    if (body[key] !== undefined && body[key] !== current) {
      return c.json({ message: `${key} 不可修改，请删除后重建窗口` }, 400);
    }
  }

  const hasWeek = body.week !== undefined;
  const hasDayStart = body.dayStart !== undefined;
  const hasDayEnd = body.dayEnd !== undefined;
  const hasOverride = body.slotOverride !== undefined;
  if (!hasWeek && !hasDayStart && !hasDayEnd && !hasOverride) {
    return c.json({ message: "没有要修改的字段" }, 400);
  }
  if (hasWeek && (typeof body.week !== "number" || !Number.isInteger(body.week))) {
    return c.json({ message: "week 要是整数" }, 400);
  }
  if (hasDayStart && (typeof body.dayStart !== "number" || !Number.isInteger(body.dayStart))) {
    return c.json({ message: "dayStart 要是整数" }, 400);
  }
  if (hasDayEnd && (typeof body.dayEnd !== "number" || !Number.isInteger(body.dayEnd))) {
    return c.json({ message: "dayEnd 要是整数" }, 400);
  }
  let slotOverride = row.slot_override;
  if (hasOverride) {
    const parsed = parseSlotOverrideField(body.slotOverride);
    if (!parsed.ok) return c.json({ message: parsed.message }, 400);
    slotOverride = parsed.value;
  }

  const usage = await c.env.DB.prepare(windowUsedSql(windowId)).first<WindowUsageRow>();
  if (!usage) return c.json({ message: "窗口不存在" }, 404);
  if (windowIsUsed(usage)) return c.json({ message: "窗口已有排期，先清除排期" }, 409);

  const input: SeasonWindowInput = {
    tournamentId: row.tournament_id,
    stream: row.stream as SeasonWindowInput["stream"],
    round: row.round,
    leg: row.leg,
    week: hasWeek ? (body.week as number) : row.week,
    dayStart: hasDayStart ? (body.dayStart as number) : row.day_start,
    dayEnd: hasDayEnd ? (body.dayEnd as number) : row.day_end,
  };
  const guard = validateWindowInput(input, row.season_weeks);
  if (!guard.ok) return c.json({ message: guard.message }, 400);

  const stages = await loadWindowStages(c.env.DB, row.tournament_id);
  // 守卫写进 WHERE：命中 0 行说明预检之后有人公布/结算/提交了排期，回读给 409。
  // 0 行时不能动映射表，所以更新与重映射分两步，更新确认命中后才重映射。
  const updated = await c.env.DB.prepare(windowUpdateSql())
    .bind(input.week, input.dayStart, input.dayEnd, slotOverride, windowId, seasonId)
    .run();
  if ((updated.meta.changes ?? 0) !== 1) {
    return windowWriteConflict(c, seasonId, windowId, "修改");
  }
  const remap = remapWindowSql(row.tournament_id, stages, windowId);
  if (remap.length > 0) {
    await c.env.DB.batch(remap.map((sql) => c.env.DB.prepare(sql)));
  }
  return c.json({ ok: true, window: await readSeasonWindowDto(c.env.DB, seasonId, windowId) });
});

// DELETE /seasons/:id/windows/:windowId —— 删窗口。
// 预检（结算/锁定/占用）给友好文案；真正的守卫在 windowDeleteSql 的 WHERE 里，
// 命中 0 行回读 409/404。阶段映射由 0039 的 ON DELETE CASCADE 收尾。
app.delete("/:id/windows/:windowId", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  const windowId = parseWindowId(c.req.param("windowId"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  if (windowId == null) return c.json({ message: "window id 不合法" }, 400);

  const row = await c.env.DB.prepare(
    `SELECT rw.id, rw.locked_at, s.status AS season_status
       FROM round_window rw
       JOIN season s ON s.id = rw.season_id
      WHERE rw.id = ? AND rw.season_id = ?`
  )
    .bind(windowId, seasonId)
    .first<{ id: number; locked_at: string | null; season_status: string }>();
  if (!row) return c.json({ message: "窗口不存在" }, 404);
  if (row.season_status === "settled") return c.json({ message: "赛季已结算，赛历只读" }, 409);
  if (row.locked_at) return c.json({ message: "窗口已锁定，先解锁再删除" }, 409);

  const usage = await c.env.DB.prepare(windowUsedSql(windowId)).first<WindowUsageRow>();
  if (!usage) return c.json({ message: "窗口不存在" }, 404);
  if (windowIsUsed(usage)) return c.json({ message: "窗口已有排期，先清除排期" }, 409);

  const deleted = await c.env.DB.prepare(windowDeleteSql()).bind(windowId, seasonId).run();
  if ((deleted.meta.changes ?? 0) !== 1) {
    return windowWriteConflict(c, seasonId, windowId, "删除");
  }
  return c.json({ ok: true, deleted: windowId });
});

// POST /seasons/:id/windows/clone —— 从指定赛季克隆窗口（§6.3）。
// body: { fromSeasonId }；目标 settled 只读。按源窗口的 competition_type 找目标赛季同类赛事：
// 缺类型/缺赛事 → 409 missing，目标周数放不下 → 409 windows，两种都零写入。
// 复制 stream/round/leg/week/起止天/时刻覆盖，locked_at 一律置空；唯一键冲突跳过并计数。
app.post("/:id/windows/clone", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const fromSeasonId = body.fromSeasonId;
  if (typeof fromSeasonId !== "number" || !Number.isInteger(fromSeasonId) || fromSeasonId <= 0) {
    return c.json({ message: "fromSeasonId 要是正整数" }, 400);
  }

  const target = await c.env.DB.prepare("SELECT id, weeks, status FROM season WHERE id = ?")
    .bind(seasonId)
    .first<{ id: number; weeks: number; status: string }>();
  if (!target) return seasonNotFound(c);
  if (target.status === "settled") return c.json({ message: "赛季已结算，赛历只读" }, 409);
  if (fromSeasonId === seasonId) {
    return c.json({ message: "不能从当前赛季自身克隆" }, 409);
  }

  const source = await c.env.DB.prepare("SELECT id FROM season WHERE id = ?")
    .bind(fromSeasonId)
    .first<{ id: number }>();
  if (!source) return c.json({ message: "源赛季不存在" }, 404);

  const { results: sourceRows } = await c.env.DB.prepare(cloneSourceWindowsSql(fromSeasonId)).all<{
    window_id: number;
    tournament_id: number;
    competition_type: string | null;
    stream: string;
    round: number;
    leg: number | null;
    week: number;
    day_start: number;
    day_end: number;
    slot_override: string | null;
  }>();
  const { results: targetTournaments } = await c.env.DB.prepare(
    "SELECT id, competition_type FROM tournament WHERE season_id = ? ORDER BY id"
  )
    .bind(seasonId)
    .all<{ id: number; competition_type: string | null }>();

  const sourceWindows: CloneSourceWindow[] = (sourceRows ?? []).map((row) => ({
    windowId: row.window_id,
    tournamentId: row.tournament_id,
    competitionType: row.competition_type,
    stream: row.stream,
    round: row.round,
    leg: row.leg,
    week: row.week,
    dayStart: row.day_start,
    dayEnd: row.day_end,
    slotOverride: row.slot_override,
  }));
  const plan = planWindowClone({
    source: sourceWindows,
    targets: (targetTournaments ?? []).map((row) => ({
      id: row.id,
      competitionType: row.competition_type,
    })),
    targetWeeks: target.weeks,
  });
  if (plan.missing.length > 0) {
    return c.json(
      {
        message: `目标赛季缺少对应类型的赛事：${plan.missing
          .map((item) => item.competitionType ?? "未分类")
          .join("、")}`,
        missing: plan.missing,
      },
      409
    );
  }
  if (plan.outOfRange.length > 0) {
    return c.json(
      {
        message: `源窗口超出目标赛季的 ${target.weeks} 周：${plan.outOfRange
          .map((item) => `第 ${item.week} 周`)
          .join("、")}`,
        windows: plan.outOfRange,
      },
      409
    );
  }

  const inserts: D1PreparedStatement[] = [];
  for (const group of plan.targets) {
    for (const row of group.windows) {
      inserts.push(
        c.env.DB.prepare(windowInsertSql()).bind(
          seasonId,
          group.tournamentId,
          row.stream,
          row.round,
          row.leg,
          row.week,
          row.dayStart,
          row.dayEnd,
          row.slotOverride,
          seasonId
        )
      );
    }
  }

  // 写后按目标赛事的当前阶段集合重算映射；与插入同一 batch，避免「窗口落了、映射没落」。
  const remap: string[] = [];
  for (const group of plan.targets) {
    const stages = await loadWindowStages(c.env.DB, group.tournamentId);
    remap.push(...remapWindowSql(group.tournamentId, stages));
  }
  let created = 0;
  if (inserts.length > 0) {
    const results = await c.env.DB.batch([
      ...inserts,
      ...remap.map((sql) => c.env.DB.prepare(sql)),
    ]);
    created = results
      .slice(0, inserts.length)
      .reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
  }
  if (created === 0 && inserts.length > 0) {
    const current = await c.env.DB.prepare("SELECT status FROM season WHERE id = ?")
      .bind(seasonId)
      .first<{ status: string }>();
    if (current?.status === "settled") {
      return c.json({ message: "赛季已结算，赛历只读" }, 409);
    }
  }

  return c.json({ ok: true, created, skipped: inserts.length - created, missing: [] });
});

// POST /seasons/:id/windows/generate —— 批量生成窗口（§6.3）。
// body: { tournamentId, stream, roundFrom, roundTo, leg, startWeek, weekStep, dayStart, dayEnd }。
// 先整体校验（值域 400 / 范围与越界 409），再按唯一键预检：命中任一轮就 409 列出轮次，
// 不写任何行；全部通过才一次 batch 插入并重算映射。
app.post("/:id/windows/generate", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);

  const { tournamentId, stream, roundFrom, roundTo, leg, startWeek, weekStep, dayStart, dayEnd } = body;
  for (const [name, value] of Object.entries({
    tournamentId,
    roundFrom,
    roundTo,
    startWeek,
    weekStep,
    dayStart,
    dayEnd,
  })) {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      return c.json({ message: `${name} 要是整数` }, 400);
    }
  }
  if (!isWindowStream(stream)) {
    return c.json({ message: `stream 只能是 ${WINDOW_STREAMS.join("/")}` }, 400);
  }
  if (leg != null && leg !== 1 && leg !== 2) {
    return c.json({ message: "leg 只能是 1 或 2" }, 400);
  }

  const season = await c.env.DB.prepare("SELECT id, weeks, status FROM season WHERE id = ?")
    .bind(seasonId)
    .first<{ id: number; weeks: number; status: string }>();
  if (!season) return seasonNotFound(c);
  if (season.status === "settled") return c.json({ message: "赛季已结算，赛历只读" }, 409);

  const tournament = await c.env.DB.prepare("SELECT id, season_id FROM tournament WHERE id = ?")
    .bind(tournamentId)
    .first<{ id: number; season_id: number | null }>();
  if (!tournament) return c.json({ message: "赛事不存在" }, 404);
  if (tournament.season_id !== seasonId) return c.json({ message: "赛事不属于该赛季" }, 409);

  const plan = planWindowGeneration({
    tournamentId: tournamentId as number,
    stream,
    roundFrom: roundFrom as number,
    roundTo: roundTo as number,
    leg: leg ?? null,
    startWeek: startWeek as number,
    weekStep: weekStep as number,
    dayStart: dayStart as number,
    dayEnd: dayEnd as number,
    seasonWeeks: season.weeks,
  });
  if (!plan.ok) return c.json({ message: plan.message }, plan.status);

  const { results: conflicts } = await c.env.DB.prepare(
    generateWindowConflictSql({
      tournamentId: tournamentId as number,
      stream,
      roundFrom: roundFrom as number,
      roundTo: roundTo as number,
      leg: leg ?? null,
    })
  ).all<{ round: number }>();
  const rounds = (conflicts ?? []).map((row) => row.round);
  if (rounds.length > 0) {
    return c.json(
      {
        message: `第 ${rounds.join("、")} 轮已有窗口，请先删除或修改现有窗口`,
        rounds,
      },
      409
    );
  }

  const stages = await loadWindowStages(c.env.DB, tournamentId as number);
  const inserts = plan.rows.map((row) =>
    c.env.DB.prepare(windowInsertSql()).bind(
      seasonId,
      tournamentId,
      stream,
      row.round,
      row.leg,
      row.week,
      row.dayStart,
      row.dayEnd,
      null,
      seasonId
    )
  );
  const results = await c.env.DB.batch([
    ...inserts,
    ...remapWindowSql(tournamentId as number, stages).map((sql) => c.env.DB.prepare(sql)),
  ]);
  const created = results
    .slice(0, inserts.length)
    .reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
  if (created === 0 && inserts.length > 0) {
    const current = await c.env.DB.prepare("SELECT status FROM season WHERE id = ?")
      .bind(seasonId)
      .first<{ status: string }>();
    if (current?.status === "settled") {
      return c.json({ message: "赛季已结算，赛历只读" }, 409);
    }
  }
  return c.json({ ok: true, created, skipped: inserts.length - created });
});

// GET /seasons/current —— 当前赛季（取最新 season 行）。
// 入口页只拿 id/name/weeks，不拉总览；S10 启用后不会再把用户送到 season 1。
app.get("/current", async (c) => {
  const row = await c.env.DB
    .prepare(`SELECT id, name, weeks FROM season ORDER BY id DESC LIMIT 1`)
    .first<{ id: number; name: string; weeks: number }>();
  if (!row) return c.json({ message: "还没有赛季" }, 404);
  return c.json(row);
});

// GET /seasons/:id/schedule —— 赛季总览：段、已排场次、整季体检、版本列表、pins 钉子
app.get("/:id/schedule", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);

  const data = await loadSeasonData(c.env.DB, seasonId);
  if (!data.season) return seasonNotFound(c);
  const [rules, revisions, savedRows, pins] = await Promise.all([
    loadSeasonRules(c.env.DB, seasonId),
    listSeasonRevisions(c.env.DB, seasonId),
    c.env.DB
      .prepare(
        `SELECT DISTINCT a.segment_id
           FROM schedule_revision_assignment a
           JOIN schedule_revision r ON r.id = a.revision_id
          WHERE r.season_id = ?
            AND r.status IN ('committed', 'published', 'restored')
            AND a.segment_id IS NOT NULL`
      )
      .bind(seasonId)
      .all<{ segment_id: number }>(),
    listSeasonPins(c.env.DB, seasonId),
  ]);
  const savedSegmentIds = savedRows.results.map((r) => r.segment_id);
  const violations = validateSeason(data, rules);
  const stageRoundWindows = await listStageRoundWindows(c.env.DB, seasonId);
  const matchById = new Map(data.matches.map((m) => [m.id, m]));

  const segments = data.segments.map((s) => {
    const matches = data.matches.filter((m) => m.segmentId === s.id);
    return {
      id: s.id,
      tournamentId: s.tournamentId,
      tournamentName: s.tournamentName,
      competition: s.competition,
      stream: s.stream,
      round: s.round,
      leg: s.leg,
      week: s.week,
      dayStart: s.dayStart,
      dayEnd: s.dayEnd,
      lockedAt: s.lockedAt,
      hasOverride: s.slotOverride != null,
      matchCount: matches.length,
      scheduledCount: matches.filter(
        (m) => m.kickoffWeek != null && m.kickoffDay != null && m.kickoffTime != null
      ).length,
      playableCount: matches.filter((m) => m.homeTeamId != null && m.awayTeamId != null).length,
      // 段的可开球池子（day → slots；没配池子的段为 {}）：前端钉子弹层据此选档位 / 判空
      pool: data.pools.find((p) => p.segmentId === s.id)?.pool ?? null,
    };
  });

  return c.json({
    season: { id: data.season.id, name: data.season.name, weeks: data.season.weeks },
    counts: {
      segments: data.segments.length,
      matches: data.matches.length,
      scheduled: data.placements.length,
      unscheduled: data.matches.length - data.placements.length,
      unmatched: data.unmatched.length,
      unplayable: data.matches.filter((m) => m.homeTeamId == null || m.awayTeamId == null).length,
    },
    segments,
    placements: data.placements.map((p) => {
      // 队名从 matches 带出（SeasonPlacement 只管排期语义，版本指纹不含队名）；entry 悬空为 null，前端兜底「主队/客队」
      const m = matchById.get(p.matchId);
      return {
        matchId: p.matchId,
        segmentId: p.segmentId,
        week: p.week,
        day: p.day,
        time: p.time,
        override: p.override,
        reason: p.reason,
        homeTeamName: m?.homeTeamName ?? null,
        awayTeamName: m?.awayTeamName ?? null,
      };
    }),
    unmatchedMatchIds: data.unmatched.map((m) => m.id),
    savedSegmentIds,
    // 钉子随总览一次返回（前端不用再单发一趟）
    pins,
    // 0039：stage ↔ 窗口映射明细（前端展示「显示轮次」用 displayRound，如次级决赛阶段 15–20）。
    stageRoundWindows,
    // 重做排期页抽屉需要比分/状态/组别/未排场次；旧前端不读这个字段，向后兼容。
    matches: data.matches.map((m) => ({
      matchId: m.id,
      stageId: m.stageId,
      segmentId: m.segmentId,
      round: m.round,
      leg: m.leg,
      slot: m.slot,
      status: m.status,
      scoreHome: m.scoreHome,
      scoreAway: m.scoreAway,
      homeTeamId: m.homeTeamId,
      awayTeamId: m.awayTeamId,
      homeTeamName: m.homeTeamName,
      awayTeamName: m.awayTeamName,
      kickoffWeek: m.kickoffWeek,
      kickoffDay: m.kickoffDay,
      kickoffTime: m.kickoffTime,
      override: m.override,
      reason: m.reason,
      playable: m.homeTeamId != null && m.awayTeamId != null,
    })),
    violations,
    rules,
    revisions,
  });
});

// GET /seasons/:id/schedule/pins —— 赛季钉子列表（总览已内联，保留单独刷新入口）
app.get("/:id/schedule/pins", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const season = await c.env.DB.prepare("SELECT id FROM season WHERE id = ?")
    .bind(seasonId)
    .first();
  if (!season) return seasonNotFound(c);
  return c.json({ pins: await listSeasonPins(c.env.DB, seasonId) });
});

// PUT /seasons/:id/schedule/pins/:matchId —— 写/改钉子
// body: { segmentId: number; day: 1..7; time: "HH:MM"; note?: string | null }
app.put("/:id/schedule/pins/:matchId", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const matchId = parseSeasonId(c.req.param("matchId"));
  if (matchId == null) return c.json({ message: "场次 id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const parsed = parsePinBody(body);
  if (!parsed.ok) return c.json({ message: parsed.message }, 400);

  const data = await loadSeasonData(c.env.DB, seasonId);
  if (!data.season) return seasonNotFound(c);
  const err = pinTargetError(data, matchId, parsed.input);
  if (err) return c.json({ message: err.message }, err.status);

  // 写之前按「有效池 + 容量 + 同队间隔」再校验：只关心候选钉子自己的冲突，
  // 库里其他钉子之间的旧账不能挡住这一次修复；失效钉子（已开打/已公布段等）
  // 与求解器共用 normalizeSeasonPins 的剔除口径，不能把历史脏数据算进容量/间隔。
  const [rules, existingPins] = await Promise.all([
    loadSeasonRules(c.env.DB, seasonId),
    listSeasonPins(c.env.DB, seasonId),
  ]);
  const candidatePins = normalizeSeasonPins(data, existingPins)
    .filter((p) => p.matchId !== matchId)
    .concat({
      matchId,
      segmentId: parsed.input.segmentId,
      day: parsed.input.day,
      time: parsed.input.time,
      note: parsed.input.note ?? null,
      createdBy: null,
      createdAt: "",
    });
  // 可动场与求解器共用同一判定：会让位的场才不计入钉子检查。
  const movableMatchIds = movableSeasonMatchIds(data, rules);
  const conflicts = validateSeasonPins(data, candidatePins, movableMatchIds, rules).filter(
    (cf) => cf.aMatchId === matchId || cf.bMatchId === matchId
  );
  if (conflicts.length > 0) return c.json({ message: "钉子冲突", conflicts }, 409);

  const user = c.get("user")!;
  return c.json({ pin: await setSeasonPin(c.env.DB, seasonId, matchId, parsed.input, user.id) });
});

// DELETE /seasons/:id/schedule/pins/:matchId —— 取消钉子（已公布段 409，钉子保留）
app.delete("/:id/schedule/pins/:matchId", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const matchId = parseSeasonId(c.req.param("matchId"));
  if (matchId == null) return c.json({ message: "场次 id 不合法" }, 400);

  const data = await loadSeasonData(c.env.DB, seasonId);
  if (!data.season) return seasonNotFound(c);
  const pin = (await listSeasonPins(c.env.DB, seasonId)).find((p) => p.matchId === matchId);
  if (!pin) return c.json({ message: "钉子不存在" }, 404);
  const segment = data.segments.find((s) => s.id === pin.segmentId);
  if (segment?.lockedAt) return c.json({ message: "该轮次安排已公布，不能取消钉子" }, 409);

  const user = c.get("user")!;
  if (!(await clearSeasonPin(c.env.DB, seasonId, matchId, user.id))) {
    return c.json({ message: "钉子不存在" }, 404);
  }
  return c.json({ ok: true });
});

// POST /seasons/:id/schedule/explain —— 解释落位（P2，只读：不写 match / 审计 / 钉子）
// body: { matchId: number; segmentId: number; day: 1..7; time: "HH:MM" }
// 200 → { locked, blockers, alternatives }；场次不存在 404；状态/段/时刻不合法 400。
app.post("/:id/schedule/explain", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const parsed = parseExplainBody(body);
  if (!parsed.ok) return c.json({ message: parsed.message }, 400);
  const season = await c.env.DB.prepare("SELECT id FROM season WHERE id = ?")
    .bind(seasonId)
    .first();
  if (!season) return seasonNotFound(c);
  try {
    return c.json(await explainSeasonPlacement(c.env.DB, seasonId, parsed.input));
  } catch (err) {
    return explainError(c, err);
  }
});

// PUT /seasons/:id/schedule/rules —— 全量替换赛季规则；dryRun 只返回体检前后对比，不写库。
// body: { rules: SeasonRule[]; dryRun?: boolean }
app.put("/:id/schedule/rules", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  // rules 来自客户端：非数组/脏元素都交给校验器给出 400，保证坏 body 不会变成 500。
  const rules = body.rules as SeasonRule[];
  const invalid = validateSeasonRuleSet(rules);
  if (invalid) return c.json({ message: invalid }, 400);
  const season = await c.env.DB.prepare(`SELECT id FROM season WHERE id = ?`)
    .bind(seasonId)
    .first();
  if (!season) return seasonNotFound(c);
  if (body.dryRun === true) {
    return c.json({ ok: true, dryRun: true, impact: await impactSeasonRules(c.env.DB, seasonId, rules) });
  }
  const user = c.get("user")!;
  return c.json({ ok: true, rules: await saveSeasonRules(c.env.DB, seasonId, rules, user.id) });
});

// GET /seasons/:id/schedule/snapshots —— 版本列表（赛季级；旧 schedule_snapshot 不在这里）
app.get("/:id/schedule/snapshots", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const season = await c.env.DB.prepare(`SELECT id FROM season WHERE id = ?`)
    .bind(seasonId)
    .first();
  if (!season) return seasonNotFound(c);
  const revisions = await listSeasonRevisions(c.env.DB, seasonId);
  return c.json({ seasonId, revisions });
});

// POST /seasons/:id/schedule/preview —— 整季（或部分段）求解，返回 3 套候选方案
// body: { segmentIds?: number[], seed?: number, steps?: number }
app.post("/:id/schedule/preview", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const parsed = solveOptionsFrom(body);
  if (!parsed.ok) return c.json({ message: parsed.message }, 400);

  try {
    const result = await scheduleSeason(c.env.DB, seasonId, parsed.options);
    return c.json({ ok: true, ...result });
  } catch (err) {
    return seasonError(c, err);
  }
});

// POST /seasons/:id/schedule/commit —— 提交候选成新版本
// body: { key: "A"|"B"|"C", hash: string, segmentIds?, seed?, steps? }
// 服务端同参重跑 scheduleSeason（可复现）→ key+hash 对上才写库；
// 硬冲突（>=48h 间隔/末轮同开/池子越界等）直接 409，无绕过开关。
app.post("/:id/schedule/commit", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const user = c.get("user")!;
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);

  const key = body.key;
  if (key !== "A" && key !== "B" && key !== "C")
    return c.json({ message: 'key 要是 "A" / "B" / "C"' }, 400);
  if (typeof body.hash !== "string" || !/^[0-9a-f]{64}$/i.test(body.hash))
    return c.json({ message: "hash 要是 64 位十六进制（来自 preview 响应）" }, 400);
  const parsed = solveOptionsFrom(body);
  if (!parsed.ok) return c.json({ message: parsed.message }, 400);

  try {
    // 同参重跑：固定 seed + 步数保证与 preview 一致
    const result = await scheduleSeason(c.env.DB, seasonId, parsed.options);
    const candidate = result.candidates.find((cd) => cd.key === key);
    if (!candidate || candidate.hash !== body.hash) {
      return c.json({ message: "预览已过期（排期数据变了），请重新预览" }, 409);
    }
    // 钉子落在 candidate.fixed（不进 assignments）。commit 必须把它们一起写库：
    // 否则钉子永远不生效，且 updatedHash 会和 candidate.hash 对不上。
    const pinnedMatchIds = new Set(candidate.pinnedMatchIds);
    const pinPlacements = candidate.fixed.filter((p) => pinnedMatchIds.has(p.matchId));
    const writes = [...candidate.assignments, ...pinPlacements];
    const gateScope = parsed.options.segmentIds != null ? new Set(result.segmentIds) : null;
    const candidateMatchIds = new Set(
      [...candidate.assignments, ...candidate.fixed]
        .filter((p) => p.segmentId != null && gateScope?.has(p.segmentId))
        .map((p) => p.matchId)
    );
    const gateViolations = gateScope
      ? scopedCommitViolations(candidate.violations, gateScope, candidateMatchIds)
      : candidate.violations;
    const gate = seasonCommitGate(gateViolations);
    if (!gate.canCommit) {
      return c.json({ message: "存在硬冲突，不能提交", violations: gate.hard }, 409);
    }
    const scopeIds = new Set(result.segmentIds);
    const blockedInScope = result.blockedSegmentIds.filter((id) => scopeIds.has(id));
    if (blockedInScope.length > 0 || candidate.unplacedMatchIds.length > 0) {
      return c.json(
        {
          message: "本次范围还有未排场次（档位满或无可用池），先补齐或缩小到可排段再提交",
          blockedSegmentIds: blockedInScope,
          unplacedMatchIds: candidate.unplacedMatchIds,
        },
        409
      );
    }

    // 只写本候选的可动场；unplaced 场保持旧时刻不动。
    // High-2 + Low-7：场次 UPDATE 和 revision 落账必须在同一个 db.batch 里，
    // 不能先写库再单独 commitSeasonRevision（那会把两个写路径拆成两次事务）。
    // 乐观锁基线：先记下当前最大版本号，再读全季排期；任何并发提交都会让
    // runSeasonRevisionBatch 的 batch 前置守卫失败，而不是用陈旧 placements 覆盖。
    const baseRow = await c.env.DB
      .prepare(`SELECT COALESCE(MAX(revision), 0) AS m FROM schedule_revision WHERE season_id = ?`)
      .bind(seasonId)
      .first<{ m: number }>();
    const baseRevision = baseRow?.m ?? 0;
    const data = await loadSeasonData(c.env.DB, seasonId);
    if (!data.season) return seasonNotFound(c);
    // R5：candidate.hash 只证明「候选内部一致」，不证明「预览后线上没被改」。
    // 用 preview 时的全季 hash 做值级 CAS，把两次读之间的 PATCH / 换队 / 改时刻挡掉。
    const currentBaseHash = await hashSeasonAssignments(data.placements);
    if (currentBaseHash !== result.baseHash) {
      return c.json({ message: "预览已过期（排期数据变了），请重新预览" }, 409);
    }
    const rules = await loadSeasonRules(c.env.DB, seasonId);
    const updatedPlacements = mergeSeasonPlacements(data.placements, writes);
    // 预览后库里可能又有人改了时刻：候选 hash 是「预览时的全季快照」，
    // 与写库前的真实全季不一致就说明 proposal 已过期，不能拿它落版本。
    const updatedHash = await hashSeasonAssignments(updatedPlacements);
    if (updatedHash !== candidate.hash) {
      return c.json({ message: "预览已过期（排期数据变了），请重新预览" }, 409);
    }
    const violations = validateSeason(
      {
        segments: data.segments,
        placements: updatedPlacements,
        pools: data.pools,
        season: data.season,
        // 0039：无映射场次是 hard，写库前再 gate 一次也要拦（部分提交由 scopedCommitViolations 圈范围）。
        matches: data.matches,
        stageRoundWindows: data.stageRoundWindows,
      },
      rules
    );
    // Blocking-3：candidate 是预览时的体检结果，写库前必须用「合并后的真实全季状态」再 gate 一次。
    const updatedScopeMatchIds = new Set(
      updatedPlacements
        .filter((p) => p.segmentId != null && gateScope?.has(p.segmentId))
        .map((p) => p.matchId)
    );
    const gateAfterViolations = gateScope
      ? scopedCommitViolations(violations, gateScope, updatedScopeMatchIds)
      : violations;
    const gateAfter = seasonCommitGate(gateAfterViolations);
    if (!gateAfter.canCommit) {
      return c.json({ message: "存在硬冲突，不能提交", violations: gateAfter.hard }, 409);
    }
    const lockedSegmentIds = new Set(
      data.segments.filter((s) => s.lockedAt != null).map((s) => s.id)
    );
    const lockedAssignments = writes.filter(
      (a) => a.segmentId != null && lockedSegmentIds.has(a.segmentId)
    );
    if (lockedAssignments.length > 0) {
      return c.json(
        {
          message: "提交会改动已公布段，先解锁再重排",
          segmentIds: [...new Set(lockedAssignments.map((a) => a.segmentId!))],
        },
        409
      );
    }
    const matchesById = new Map(data.matches.map((m) => [m.id, m]));
    const staleAssignments = writes.filter((a) => {
      const m = matchesById.get(a.matchId);
      return !m || m.status !== "pending" || m.override;
    });
    if (staleAssignments.length > 0) {
      return c.json(
        {
          message: "排期数据已变化（场次开赛/改期），请重新预览",
          matchIds: staleAssignments.map((a) => a.matchId),
        },
        409
      );
    }
    const note =
      parsed.options.segmentIds != null
        ? `部分提交：段 ${parsed.options.segmentIds.join("、")}`
        : "全量提交";
    const updateStmt =
      writes.length > 0
        ? c.env.DB
            .prepare(
              `UPDATE match AS m SET
                      kickoff_week = CAST(json_extract(j.value, '$.week') AS INTEGER),
                      kickoff_day = CAST(json_extract(j.value, '$.day') AS INTEGER),
                      kickoff_time = json_extract(j.value, '$.time'),
                      kickoff_override = 0,
                      kickoff_reason = json_extract(j.value, '$.reason')
                 FROM json_each(?) AS j
                WHERE m.id = CAST(json_extract(j.value, '$.matchId') AS INTEGER)
                  AND m.status = 'pending'
                  AND m.kickoff_override = 0
                  AND m.score_home IS NULL
                  AND m.score_away IS NULL`
            )
            .bind(
              JSON.stringify(
                writes.map((a) => ({
                  matchId: a.matchId,
                  week: a.week,
                  day: a.day,
                  time: a.time,
                  reason: a.reason ?? null,
                }))
              )
            )
        : null;

    const { summary: revisionSummary, businessResults } = await runSeasonRevisionBatch(
      c.env.DB,
      seasonId,
      updatedPlacements,
      {
        createdBy: user.name,
        actorUserId: user.id,
        status: "committed",
        note,
        violations,
        totalMatches: data.matches.length,
        // Medium-4：unmatched 的口径是「已排时刻却映射不到排期段」的场次（归档/总览/回滚都用
        // data.unmatched）；unplayableMatchIds 是「对手未定、排不了」的另一回事，不能混记。
        unmatchedMatchIds: updatedPlacements
          .filter((p) => p.segmentId == null)
          .map((p) => p.matchId),
      },
      updateStmt ? [updateStmt] : [],
      1,
      updateStmt ? [writes.length] : [],
      baseRevision
    );
    if (updateStmt && (businessResults[0]?.meta?.changes ?? 0) !== writes.length) {
      return c.json({ message: "排期写入被并发改动，请重新预览" }, 409);
    }
    // 伤停触发（spec 2026-12-05 §9.1 #16）：整季排期提交后入队受影响场次的 matches scan
    if (updateStmt) {
      await enqueueSeasonInjuryScans(
        c.env,
        seasonId,
        candidate.assignments.map((a) => a.matchId),
        "season_commit",
        user.id,
      );
    }
    return c.json({
      ok: true,
      revision: revisionSummary,
      applied: writes.length,
      violations,
    });
  } catch (err) {
    return seasonError(c, err);
  }
});

// POST /seasons/:id/schedule/publish —— 公布版本并锁定其覆盖的段
// body: { revision?: number }（缺省 = 最新版本）
// 校验：版本存在；当前线上排期与该版本一致（hash 对齐）；整季体检无硬冲突。
// 已 published 的版本重复公布 → 幂等 200。
app.post("/:id/schedule/publish", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const user = c.get("user")!;
  const body = await readJsonBody(c);
  if (body == null) return c.json({ message: "请求体不是合法 JSON" }, 400);
  const wanted = optionalNonNegInt(body.revision, Number.MAX_SAFE_INTEGER);
  if (wanted === null) return c.json({ message: "revision 要是非负整数" }, 400);

  const data = await loadSeasonData(c.env.DB, seasonId);
  if (!data.season) return seasonNotFound(c);
  const revisions = await listSeasonRevisions(c.env.DB, seasonId);
  if (revisions.length === 0) return c.json({ message: "排期版本不存在" }, 404);
  const target = wanted != null ? revisions.find((r) => r.revision === wanted) : revisions[0];
  if (!target) return c.json({ message: "排期版本不存在" }, 404);

  const currentHash = await hashSeasonAssignments(data.placements);
  if (currentHash !== target.hash) {
    return c.json({ message: "当前排期与该版本不一致，先提交或回滚对齐" }, 409);
  }

  const rules = await loadSeasonRules(c.env.DB, seasonId);
  const violations = validateSeason(data, rules);
  // 历史遗留（已完赛场次）无法通过重排修复，不阻塞公布
  const hard = violations.filter((v) => v.level === "hard" && !v.legacy);
  if (hard.length > 0) {
    return c.json({ message: "存在硬冲突，不能公布", violations: hard }, 409);
  }

  // 该版本覆盖的段。Blocking-4：只有「段内所有可排场次都已排」才允许锁段，
  // 否则会把半排段一起锁死；已 published 的版本解锁后重公布也要补锁缺失的段。
  const { results: covered } = await c.env.DB
    .prepare(
      `SELECT DISTINCT segment_id FROM schedule_revision_assignment
        WHERE revision_id = ? AND segment_id IS NOT NULL`
    )
    .bind(target.id)
    .all<{ segment_id: number }>();
  const coveredIds = covered.map((r) => r.segment_id);
  const incomplete = coveredIds
    .map((segmentId) => {
      const playable = data.matches.filter(
        (m) =>
          m.segmentId === segmentId && m.homeTeamId != null && m.awayTeamId != null
      );
      const unscheduled = playable.filter(
        (m) => m.kickoffWeek == null || m.kickoffDay == null || m.kickoffTime == null
      );
      return { segmentId, total: playable.length, unscheduled: unscheduled.length };
    })
    .filter((x) => x.unscheduled > 0);
  if (incomplete.length > 0) {
    return c.json(
      {
        message: "版本覆盖的段还有未排场次，不能公布",
        incomplete,
      },
      409
    );
  }

  const lockedById = new Map(data.segments.filter((s) => s.lockedAt != null).map((s) => [s.id, s.lockedAt!]));
  const lockedSegmentIds = coveredIds.filter((id) => !lockedById.has(id));
  const alreadyPublished = target.status === "published";
  if (alreadyPublished && lockedSegmentIds.length === 0) {
    return c.json({ ok: true, alreadyPublished: true, revision: target, lockedSegmentIds: [] });
  }

  const lockedAt = new Date().toISOString();
  // R1：publish 的 hash 校验在 batch 外，必须再用 revision 级 CAS 把「校验 → 写库」之间
  // 的并发提交挡住；否则会把旧版本标成 published，却锁到新版本的段。
  const stmts: D1PreparedStatement[] = [guardRevisionStmt(c.env.DB, seasonId, target.revision)];
  if (!alreadyPublished) {
    stmts.push(
      c.env.DB
        .prepare(`UPDATE schedule_revision SET status = 'published', locked_at = ? WHERE id = ?`)
        .bind(lockedAt, target.id)
    );
    stmts.push(guardChangesStmt(c.env.DB, 1));
  }
  let lockIndex = -1;
  if (lockedSegmentIds.length > 0) {
    stmts.push(
      c.env.DB
        .prepare(
          `UPDATE round_window SET locked_at = ?
            WHERE id IN (SELECT value FROM json_each(?))
              AND locked_at IS NULL`
        )
        .bind(lockedAt, JSON.stringify(lockedSegmentIds))
    );
    lockIndex = stmts.length - 1;
    stmts.push(guardChangesStmt(c.env.DB, lockedSegmentIds.length));
  }
  stmts.push(
    auditStmt(c.env.DB, user.id, "schedule_revision_publish", seasonId, {
      revision: target.revision,
      hash: target.hash,
      lockedSegmentIds,
      alreadyPublished,
    }, "season")
  );
  let results: Awaited<ReturnType<typeof c.env.DB.batch>>;
  try {
    results = await c.env.DB.batch(stmts);
  } catch (err) {
    if (err instanceof Error && err.message.includes("malformed JSON")) {
      return c.json({ message: "版本或段锁定状态已被并发修改，请刷新后重试" }, 409);
    }
    throw err;
  }
  if (lockIndex >= 0) {
    if ((results[lockIndex]?.meta?.changes ?? 0) !== lockedSegmentIds.length) {
      return c.json({ message: "段锁定状态已被并发修改，请刷新后重试" }, 409);
    }
  }

  const reloaded = (await listSeasonRevisions(c.env.DB, seasonId)).find(
    (r) => r.revision === target.revision
  );
  return c.json({ ok: true, revision: reloaded ?? target, lockedSegmentIds });
});

// POST /seasons/:id/schedule/restore/:rid —— 回滚到版本 rid
// 已公布段目标时刻不同 → 409（先解锁）；已开赛场跳过；回滚本身落成 restored 新版本。
app.post("/:id/schedule/restore/:rid", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const rid = parseSeasonId(c.req.param("rid"));
  if (rid == null) return c.json({ message: "revision 不合法" }, 400);
  const user = c.get("user")!;
  try {
    const result = await restoreSeasonRevision(c.env.DB, seasonId, rid, {
      createdBy: user.name,
      actorUserId: user.id,
    });
    // 伤停触发（§9.1 #17）：回滚改写的场次（含清空时刻的）入队 matches scan
    await enqueueSeasonInjuryScans(
      c.env,
      seasonId,
      [...result.restoredMatchIds, ...result.clearedMatchIds],
      "restore",
      user.id,
    );
    return c.json({
      ok: true,
      revision: result.revision,
      restoredMatchIds: result.restoredMatchIds,
      clearedMatchIds: result.clearedMatchIds,
      skippedMatchIds: result.skippedMatchIds,
      skippedReasons: result.skippedReasons,
      violations: result.violations,
    });
  } catch (err) {
    return seasonError(c, err);
  }
});

// POST /seasons/:id/schedule/archive —— 把当前线上排期一次性归档为 revision 1（幂等）
app.post("/:id/schedule/archive", async (c) => {
  const seasonId = parseSeasonId(c.req.param("id"));
  if (seasonId == null) return c.json({ message: "season id 不合法" }, 400);
  const user = c.get("user")!;
  try {
    const result = await archiveSeasonRevision(c.env.DB, seasonId, {
      createdBy: user.name,
      actorUserId: user.id,
    });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return seasonError(c, err);
  }
});

export default app;
