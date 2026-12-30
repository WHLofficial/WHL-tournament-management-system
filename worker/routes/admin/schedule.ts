import { Hono } from "hono";
import type { AppEnv, Bindings } from "../../env";
import { requirePermission } from "../../middleware/auth";
import { mediaUrl } from "../../lib/media";
import { isKnockoutKind, type MatchDTO, type StageSource } from "../../../shared/types";
import {
  defaultCrossTemplate,
  drawGroups,
  roundRobinSchedule,
  shuffle,
} from "../../lib/seeding";
import {
  AdvancerError,
  buildAdvanceStmts,
  getTiebreakers,
  parseStageConfigJson,
  readStandings,
} from "../../lib/standings";
import {
  runStageRebuildGuard,
  type AutoFillPlan,
  type AutoFillSkipReason,
  type RebuildSource,
} from "../../lib/rebuild-guard";
import { enqueueBackgroundJob } from "../../lib/background-jobs";
import { enqueueFeedRebuild } from "../../lib/feed-control";
import { DbQueryBudgetExceeded } from "../../lib/db-budget";
import {
  claimScheduleJob,
  createOrReuseScheduleJob,
  failScheduleJob,
  findActiveScheduleJob,
  latestScheduleJob,
  readScheduleJob,
  scheduleJobDoneStmt,
  type ScheduleJobKind,
  type ScheduleJobRow,
} from "../../lib/schedule-jobs";
import { completeDoubleOrder, hash32, mulberry32, type Violation } from "../../lib/doubleSchedule";
import {
  loadQualifierContext,
  sortSourceStandings,
} from "../../lib/qualifierSource";
import { resolveQualifiers } from "../../lib/qualifiers";
import { qualifierShape, QualifierError } from "../../lib/qualifier";
import { stageWindowMappingSql } from "../../lib/kickoffCalendar";
import {
  injuryIdsForEntities,
  snapshotStageEntities,
} from "../../lib/injuryTriggers";
import { enqueueInjuryRecalcScan, type InjuryRecalcDescriptor } from "../../lib/injury-recalc";
import {
  MAX_FIRST_ROUND,
  rebuildStmts,
  round1Placements,
  type ManualCfg,
  type ManualRow,
  type Round1Slot,
} from "../../lib/manualBracket";
import {
  buildQualifierAdvanceStmts,
  rebuildQualifierStmts,
  type QualifierRow,
  type QualifierSlot,
} from "../../lib/qualifierBracket";
import type { QualifierShape } from "../../lib/qualifier";
import { stageRosterSyncStmts } from "../../lib/stageRosterSync";
import type { AutofillHint } from "../../lib/autofillHints";

const app = new Hono<AppEnv>();
// 赛程编排 ≡ 旧 requireAdmin（tour.match.manage，行为等价）
app.use("*", requirePermission("tour.match.manage"));

type StageRow = {
  id: number;
  tournament_id: number;
  kind: "elim" | "round_robin" | "group" | "qualifier";
  config_json: string | null;
  sort_order: number;
};

type EntryRow = { id: number; seed: number | null; group_id: number | null };
type GroupRow = { id: number; name: string; sort_order: number };

// 载入并校验赛事/阶段归属；任何阶段存在已开打或已完赛的场次时禁止重排/重抽
async function loadStage(
  db: D1Database,
  tid: number,
  stageId: number
): Promise<{ stage: StageRow; started: number }> {
  const stage = await db.prepare(
    "SELECT id, tournament_id, kind, config_json, sort_order FROM stage WHERE id = ? AND tournament_id = ?"
  )
    .bind(stageId, tid)
    .first<StageRow>();
  if (!stage) throw new HttpError(404, "阶段不存在");
  const started =
    (
      await db.prepare(
        "SELECT COUNT(*) AS n FROM match WHERE stage_id = ? AND status IN ('live','finished')"
      )
        .bind(stageId)
        .first<{ n: number }>()
    )?.n ?? 0;
  return { stage, started };
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

const fail = (c: { json: Function }, status: number, message: string) =>
  c.json({ message }, status);

// T6b1：赛程写成功后入队一次伤停分片扫描（scan → chunk → 读模型）。
// 入队失败只记日志：业务批已提交，不能因后台任务入队失败回 500（§9.4）。
async function enqueueInjuryScanAfterWrite(
  env: Bindings,
  descriptor: InjuryRecalcDescriptor
): Promise<void> {
  try {
    await enqueueInjuryRecalcScan(env, descriptor);
  } catch (err) {
    console.warn("injury_schedule_scan_failed", {
      scope: descriptor.scope,
      scopeKey: descriptor.scopeKey ?? null,
      trigger: descriptor.trigger,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// 删除前快照阶段实体，并立刻映射成伤停 id（行删除后再查就丢了）。
async function snapshotInjuryIds(db: D1Database, stageId: number): Promise<number[]> {
  return injuryIdsForEntities(db, await snapshotStageEntities(db, stageId));
}

// ---------- 阶段结构管理（灵活多阶段：仅 draft/registering 可增删） ----------

const KINDS = ["elim", "round_robin", "group", "qualifier"] as const;

// 阶段结构调整只在未开赛时允许；running/archived 一律拒绝
async function structEditable(db: D1Database, tid: number) {
  const t = await db
    .prepare("SELECT id, status FROM tournament WHERE id = ?")
    .bind(tid)
    .first<{ id: number; status: string }>();
  if (!t) throw new HttpError(404, "赛事不存在");
  if (t.status !== "draft" && t.status !== "registering") {
    throw new HttpError(409, "赛事已开赛或已归档，不能再调整阶段结构");
  }
  return t;
}

type AddStageBody = {
  kind?: (typeof KINDS)[number];
  legs?: number;
  finalLegs?: number;
  thirdPlace?: boolean;
  loops?: number;
  groupCount?: number;
  groupSize?: number;
  qualifyPerGroup?: number;
  qualifyCount?: number;
  source?: { take?: number; from?: number; to?: number; fromStage?: number; cross?: string[] };
};

// 取人区间归一化：take 等价 [1,take]；from/to 原样；cross / entries / 未配置不参与区间比较
export function sourceRange(cfg: { source?: StageSource }): { from: number; to: number } | null {
  const src = cfg.source;
  if (!src) return null;
  if (typeof src.from === "number" && typeof src.to === "number") {
    return { from: Math.floor(src.from), to: Math.floor(src.to) };
  }
  if (typeof src.take === "number") return { from: 1, to: Math.floor(src.take) };
  return null;
}

type RangeStageRow = {
  id: number;
  name: string | null;
  sort_order: number;
  config_json: string | null;
};

// 建阶段时校验取人区间：只和排在新阶段之前的阶段比。同源区间相交 → conflict（400）；
// 同源区间拼起来在 1..最大名次内有空档 → warnings（不挡建阶段，只提示漏取的名次）。
// 生效来源口径与 takeRangePool 一致：显式 fromStage，否则紧邻上一阶段。
async function validateSourceRange(
  db: D1Database,
  tid: number,
  sortOrder: number,
  fromStage: number | null,
  range: { from: number; to: number }
): Promise<{ conflict: string | null; warnings: string[] }> {
  const stages =
    (
      await db.prepare(
        `SELECT id, name, sort_order, config_json FROM stage
         WHERE tournament_id = ? AND sort_order < ? ORDER BY sort_order`
      )
        .bind(tid, sortOrder)
        .all<RangeStageRow>()
    ).results ?? [];
  const prevIdOf = (before: number) =>
    [...stages].reverse().find((s) => s.sort_order < before)?.id ?? null;
  const effectiveSrc = fromStage ?? prevIdOf(sortOrder);
  if (effectiveSrc === null) return { conflict: null, warnings: [] };

  const sameSrc: Array<{ from: number; to: number }> = [];
  for (const s of stages) {
    const cfg = parseStageConfigJson(s.config_json) as { source?: StageSource };
    const r = sourceRange(cfg);
    if (!r) continue;
    const srcId = cfg.source?.fromStage ?? prevIdOf(s.sort_order);
    if (srcId !== effectiveSrc) continue;
    if (range.from <= r.to && r.from <= range.to) {
      return {
        conflict: `取人区间第 ${range.from}-${range.to} 名与「${
          s.name ?? `第 ${s.sort_order} 阶段`
        }」（第 ${r.from}-${r.to} 名）重叠，请调整区间`,
        warnings: [],
      };
    }
    sameSrc.push(r);
  }

  const merged = [range, ...sameSrc].sort((a, b) => a.from - b.from || a.to - b.to);
  const warnings: string[] = [];
  let cursor = 1;
  for (const r of merged) {
    if (r.from > cursor) {
      warnings.push(
        r.from - 1 === cursor
          ? `第 ${cursor} 名没有被任何后续阶段取用`
          : `第 ${cursor}-${r.from - 1} 名没有被任何后续阶段取用`
      );
    }
    cursor = Math.max(cursor, r.to + 1);
  }
  return { conflict: null, warnings };
}

app.post("/:id/stages", async (c) => {
  const tid = Number(c.req.param("id"));
  const body = await c.req.json<AddStageBody>().catch(() => null);
  if (!body?.kind || !KINDS.includes(body.kind)) {
    return fail(c, 400, "赛制类型不合法");
  }
  try {
    await structEditable(c.env.DB, tid);
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }

  const cur = await c.env.DB.prepare(
    "SELECT MAX(sort_order) AS mx, COUNT(*) AS n FROM stage WHERE tournament_id = ?"
  )
    .bind(tid)
    .first<{ mx: number | null; n: number }>();
  const isFirst = (cur?.n ?? 0) === 0;
  const sortOrder = (cur?.mx ?? 0) + 1;

  if (body.kind === "group" && !isFirst) {
    return fail(c, 400, "分组赛只能作为第一阶段");
  }
  // 资格赛（spec §4）：首阶段 + N/Q 合法 + 不配取人规则；N 取当前报名队数，Q 缺省 2。
  // shape 只做校验与回显，落位仍由管理员逐场点选（Task 5）。
  let qualifier: ReturnType<typeof qualifierShape> | undefined;
  if (body.kind === "qualifier") {
    if (!isFirst) return fail(c, 400, "资格赛只能作为第一阶段");
    if (body.legs !== undefined && body.legs !== null && body.legs !== 1 && body.legs !== 2) {
      return fail(c, 400, "资格赛回合制只能为 1 或 2");
    }
    if (body.source && Object.keys(body.source).length > 0) {
      return fail(c, 400, "资格赛第一阶段不需要取人规则");
    }
    const roster = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM entry WHERE tournament_id = ?"
    )
      .bind(tid)
      .first<{ n: number }>();
    try {
      qualifier = qualifierShape(roster?.n ?? 0, Math.floor(Number(body.qualifyCount ?? 2)));
    } catch (e) {
      if (e instanceof QualifierError) return fail(c, 400, e.message);
      throw e;
    }
  }
  const take = typeof body.source?.take === "number" ? Math.floor(body.source.take) : null;
  const rangeFrom =
    typeof body.source?.from === "number" ? Math.floor(body.source.from) : null;
  const rangeTo = typeof body.source?.to === "number" ? Math.floor(body.source.to) : null;
  const fromStage =
    typeof body.source?.fromStage === "number" ? Math.floor(body.source.fromStage) : null;
  const cross = body.source?.cross?.map((s) => String(s).trim()).filter(Boolean) ?? [];
  if ((take !== null || rangeFrom !== null || cross.length > 0) && isFirst) {
    return fail(c, 400, "第一阶段直接使用全部报名队，不需要取人规则");
  }
  if (body.kind !== "elim" && cross.length > 0) {
    return fail(c, 400, "跨组对阵模板只能用于淘汰赛阶段");
  }
  if (take !== null && (take < 2 || take > 64)) {
    return fail(c, 400, "取人名额需在 2 到 64 之间");
  }
  // 名次区间取人：from/to 至少给一对，区间至少覆盖 2 个名次
  if ((rangeFrom !== null || rangeTo !== null) && (rangeFrom === null || rangeTo === null)) {
    return fail(c, 400, "名次区间需要同时填起点和终点");
  }
  if (rangeFrom !== null && rangeTo !== null) {
    if (rangeFrom < 1) return fail(c, 400, "名次区间起点从第 1 名开始");
    if (rangeTo - rangeFrom + 1 < 2) {
      return fail(c, 400, "名次区间至少要覆盖 2 个名次，否则凑不出一场比赛");
    }
    if (rangeTo > 128) return fail(c, 400, "名次区间终点不能超过 128");
  }
  if (fromStage !== null) {
    const src = await c.env.DB.prepare(
      "SELECT id, kind, sort_order FROM stage WHERE id = ? AND tournament_id = ?"
    )
      .bind(fromStage, tid)
      .first<{ id: number; kind: string; sort_order: number }>();
    if (!src) return fail(c, 400, "取人来源阶段不存在");
    if (isFirst || src.sort_order >= sortOrder) {
      return fail(c, 400, "取人来源阶段必须排在当前阶段之前");
    }
    if (src.kind === "elim") {
      return fail(c, 400, "取人来源不能是淘汰赛阶段（淘汰赛没有名次）");
    }
  }

  const source: StageSource | undefined = cross.length > 0
    ? { cross }
    : take !== null
      ? { take }
      : rangeFrom !== null && rangeTo !== null
        ? { from: rangeFrom, to: rangeTo, ...(fromStage !== null ? { fromStage } : {}) }
        : undefined;

  // 取人区间校验：跨组模板没有名次区间（sourceRange 返回 null），不参与；
  // 同源区间相交直接 400，同源区间拼起来有空档只回 warnings（建阶段照常成功）
  let warnings: string[] = [];
  const range = sourceRange({ source });
  if (range && !isFirst) {
    const check = await validateSourceRange(c.env.DB, tid, sortOrder, source?.fromStage ?? null, range);
    if (check.conflict) return fail(c, 400, check.conflict);
    warnings = check.warnings;
  }

  let config: Record<string, unknown>;
  if (body.kind === "elim") {
    config = {
      legs: body.legs === 2 ? 2 : 1,
      final_legs: body.finalLegs === 2 ? 2 : body.finalLegs === 1 ? 1 : undefined,
      third_place: !!body.thirdPlace,
      ...(source ? { source } : {}),
    };
  } else if (body.kind === "round_robin") {
    config = { loops: body.loops === 2 ? 2 : 1, ...(source ? { source } : {}) };
  } else if (body.kind === "qualifier") {
    // spec §4.2 口径：legs 1|2（缺省 2），qualifyCount 即晋级名额 Q
    config = { legs: body.legs === 1 ? 1 : 2, qualifyCount: qualifier!.q };
  } else {
    const groupCount = Math.min(Math.max(Math.floor(Number(body.groupCount) || 4), 2), 8);
    // 每组队数：容量参考（抽签不能超过 组数 × 每组队数），不强制每组满员
    const groupSize = Math.min(Math.max(Math.floor(Number(body.groupSize) || 4), 2), 16);
    const q = Math.min(
      Math.max(Math.floor(Number(body.qualifyPerGroup) || 2), 1),
      8
    );
    config = {
      group_count: groupCount,
      group_size: groupSize,
      loops: body.loops === 2 ? 2 : 1,
      qualify_per_group: q,
      cross: defaultCrossTemplate(groupCount, q),
    };
  }

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      "INSERT INTO stage (tournament_id, kind, sort_order, config_json) VALUES (?, ?, ?, ?)"
    ).bind(tid, body.kind, sortOrder, JSON.stringify(config)),
  ];
  // 分组赛（必为首阶段）连同 A、B、C… 组行一次建好；借 SELECT 回填 stage id
  if (body.kind === "group") {
    const groupCount = (config.group_count as number) ?? 4;
    for (let i = 0; i < groupCount; i++) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO "group" (stage_id, name, sort_order)
           SELECT id, ?1, ?2 FROM stage WHERE tournament_id = ?3 AND kind = 'group'`
        ).bind(String.fromCharCode(65 + i), i, tid)
      );
    }
  }
  // 首阶段建好即在同一 batch 补 initial 名册（报名时还没有阶段的队）；后续阶段不自动补。
  // 名册写入失败（如 0043 未迁移）随 stage 整批回滚，不会留下没有名册的首阶段。
  if (isFirst) {
    stmts.push(
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, group_id, entry_source, seed, status)
         SELECT e.tournament_id, s.id, e.id,
                (SELECT g.id FROM "group" g WHERE g.stage_id = s.id AND g.id = e.group_id),
                'initial', e.seed, 'active'
         FROM entry e
         JOIN stage s ON s.tournament_id = e.tournament_id
         WHERE s.tournament_id = ?1
           AND NOT EXISTS (
             SELECT 1 FROM stage s2
             WHERE s2.tournament_id = s.tournament_id AND s2.sort_order < s.sort_order
           )`
      ).bind(tid),
    );
  }
  const results = await c.env.DB.batch(stmts);
  const stageId = Number(results[0].meta.last_row_id);
  // 0039 之后映射随阶段结构走：删 stage 会级联清掉它的映射行，重建/补建阶段就在这里
  // 按该赛事既有窗口补回（规则与 kickoffCalendar.buildCalendarSql 的导赛历同步反向同构，
  // 两条路都 INSERT OR IGNORE，互不覆盖）。赛事还没导赛历 → 0 行不报错，导赛历时再补；
  // 映射表未迁移（0039 未跑）时同步失败也不挡阶段创建（阶段行已落库，回滚反而更乱），
  // 缺口由排期读取侧的 503 migration_pending / hard violation 如实暴露。
  const mappingStmts = stageWindowMappingSql(stageId, tid, body.kind, source !== undefined).map(
    (sql) => c.env.DB.prepare(sql)
  );
  if (mappingStmts.length > 0) {
    try {
      await c.env.DB.batch(mappingStmts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("no such table: stage_round_window")) {
        // 0039 未跑：阶段可以先建，映射等迁移后由读取侧报 hard violation。
        // 但必须留下日志与响应标记，不能静默。
        console.warn(
          `[schedule] stage ${stageId} (tournament ${tid}) 的映射未写入：stage_round_window 未迁移`
        );
        return c.json(
          {
            ok: true,
            stageId,
            sortOrder,
            mappingWarning: "stage_round_window 未迁移，映射待补",
            warnings,
            ...(qualifier ? { shape: qualifier } : {}),
          },
          201
        );
      }
      // 其他错误：阶段已创建但映射缺失，会留下一个只能靠手工修的阶段。
      // 新阶段还没有比赛，直接回滚阶段比留下半成品安全。
      console.error(`[schedule] stage ${stageId} (tournament ${tid}) 映射写入失败`, err);
      try {
        await c.env.DB.prepare("DELETE FROM stage WHERE id = ?").bind(stageId).run();
      } catch (cleanupErr) {
        console.error(`[schedule] stage ${stageId} 回滚失败`, cleanupErr);
      }
      return c.json({ message: "阶段窗口映射写入失败，已回滚新建阶段，请重试" }, 500);
    }
  }
  return c.json(
    { ok: true, stageId, sortOrder, warnings, ...(qualifier ? { shape: qualifier } : {}) },
    201
  );
});

app.delete("/:id/stages/:stageId", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    await structEditable(c.env.DB, tid);
    const { stage, started } = await loadStage(c.env.DB, tid, stageId);
    if (started > 0) {
      return fail(c, 409, "该阶段已有开打或完赛的场次，不能删除");
    }
    // 伤停触发（§9.1 #8b）：阶段删除会连带删掉比赛，先快照实体再删
    const injuryIds = await snapshotInjuryIds(c.env.DB, stage.id);
    await c.env.DB.prepare("DELETE FROM stage WHERE id = ?").bind(stage.id).run();
    // 阶段已删：扫描靠快照里的 injuryIds 收敛，终态再入队读模型
    await enqueueInjuryScanAfterWrite(c.env, {
      scope: "stage",
      scopeKey: String(stage.id),
      generation: 0,
      trigger: "stage_delete",
      actorUserId: c.get("user")?.id ?? null,
      stageId: stage.id,
      ...(injuryIds.length ? { injuryIds } : {}),
      readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
    });
    await enqueueFeedRebuild(c.env, tid);
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  return c.json({ ok: true });
});

// 阶段改名：纯显示用途，随时可改；空值 = 清除恢复默认赛制名
app.patch("/:id/stages/:stageId/name", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const stage = await c.env.DB.prepare(
    "SELECT id FROM stage WHERE id = ? AND tournament_id = ?"
  )
    .bind(stageId, tid)
    .first<{ id: number }>();
  if (!stage) return fail(c, 404, "阶段不存在");
  const body = (await c.req.json<{ name?: unknown }>().catch(() => ({}))) as { name?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length > 30) return fail(c, 400, "阶段名最多 30 个字");
  await c.env.DB.prepare("UPDATE stage SET name = ? WHERE id = ?")
    .bind(name === "" ? null : name, stageId)
    .run();
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ ok: true, name: name === "" ? null : name });
});

// 带入积分配置：只循环赛阶段可用，且不套「已有场次即锁定」的赛制锁
// —— 带入不碰场次结构，只影响积分榜，开打后照样能改（改完立刻重算本阶段与下游）。
app.put("/:id/stages/:stageId/carry", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const stage = await c.env.DB.prepare(
    "SELECT id, kind, sort_order, config_json FROM stage WHERE id = ? AND tournament_id = ?"
  )
    .bind(stageId, tid)
    .first<{ id: number; kind: string; sort_order: number; config_json: string | null }>();
  if (!stage) return fail(c, 404, "阶段不存在");
  if (stage.kind !== "round_robin") {
    return fail(c, 400, "只有循环赛阶段支持带入积分");
  }

  const body = (await c.req.json<{ carry?: unknown }>().catch(() => null)) as {
    carry?: unknown;
  } | null;
  // 必须显式给 carry 字段：body 缺失或坏 JSON 不当成「清空」，免得手滑把配置抹了
  if (!body || !("carry" in body)) {
    return fail(c, 400, "缺少 carry 字段（carry: null 表示不带入）");
  }
  // carry: null（或省略）= 不带入，直接删键
  const raw = (body.carry ?? null) as
    | { fromStage?: unknown; mode?: unknown; multiplier?: unknown }
    | null;

  const cfg = JSON.parse(stage.config_json || "{}") as Record<string, unknown>;
  if (raw === null) {
    delete cfg.carry;
    await writeAndRebuild(c.env.DB, tid, stageId, "carry", [
      c.env.DB.prepare("UPDATE stage SET config_json = ? WHERE id = ?").bind(
        JSON.stringify(cfg),
        stageId
      ),
    ]);
    await enqueueFeedRebuild(c.env, tid);
    return c.json({ ok: true, carry: null });
  }

  const multiplier = Number(raw.multiplier);
  if (!Number.isFinite(multiplier) || multiplier < 0) {
    return fail(c, 400, "带入倍数必须是不小于 0 的数字（1 = 源分照搬，可带小数）");
  }
  // 方式缺省按默认值「积分+战绩」；显式给了就必须是这两个之一
  const mode =
    raw.mode == null
      ? "record"
      : raw.mode === "record"
        ? "record"
        : raw.mode === "points"
          ? "points"
          : null;
  if (!mode) return fail(c, 400, "带入方式只能是「仅积分」或「积分+战绩」");

  let fromStageId: number | undefined;
  if (raw.fromStage != null) {
    const fid = Number(raw.fromStage);
    if (!Number.isInteger(fid)) return fail(c, 400, "带入来源阶段不合法");
    const src = await c.env.DB.prepare(
      "SELECT id, kind, sort_order FROM stage WHERE id = ? AND tournament_id = ?"
    )
      .bind(fid, tid)
      .first<{ id: number; kind: string; sort_order: number }>();
    if (!src) return fail(c, 400, "带入来源阶段不存在");
    if (src.kind !== "round_robin") {
      return fail(c, 400, "带入来源只能是循环赛阶段（小组赛/淘汰赛没有积分可带入）");
    }
    if (src.sort_order >= stage.sort_order) {
      return fail(c, 400, "带入来源阶段必须排在当前阶段之前");
    }
    fromStageId = src.id;
  } else {
    // 不指定来源时按「最近的上游循环赛阶段」解析；一个都没有就直接挡掉，
    // 免得配了个不生效的开关让编排页看起来带入了、榜上却没有
    const earlier = await c.env.DB.prepare(
      "SELECT id FROM stage WHERE tournament_id = ? AND kind = 'round_robin' AND sort_order < ? LIMIT 1"
    )
      .bind(tid, stage.sort_order)
      .first<{ id: number }>();
    if (!earlier) return fail(c, 400, "没有更早的循环赛阶段可以带入");
  }

  const carry = {
    mode,
    multiplier,
    ...(fromStageId !== undefined ? { fromStage: fromStageId } : {}),
  };
  cfg.carry = carry;
  await writeAndRebuild(c.env.DB, tid, stageId, "carry", [
    c.env.DB.prepare("UPDATE stage SET config_json = ? WHERE id = ?").bind(
      JSON.stringify(cfg),
      stageId
    ),
  ]);
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ ok: true, carry });
});

// ---------- 自动生成阶段赛程 ----------

app.post("/:id/stages/:stageId/generate", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const env = c.env;
  // body.mode 可覆盖阶段配置的模式（spec §4.2）；空 body 合法
  const body = (await c.req.json().catch(() => ({}))) as { mode?: string };
  let stage: StageRow;
  let started: number;
  try {
    ({ stage, started } = await loadStage(env.DB, tid, stageId));
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  // 资格赛有自己的落位接口（Task 5），自动生成/重生成路径必须在进入淘汰赛手动落位逻辑前拒绝
  if (stage.kind === "qualifier") {
    return fail(c, 400, "资格赛阶段请使用资格赛落位接口");
  }
  if (started > 0) {
    return fail(c, 409, "该阶段已有开打或完赛的场次，不能重新生成");
  }
  // 淘汰赛不再自动生成：首轮改为赛程页点选落位（POST/PUT/DELETE …/slots）
  if (isKnockoutKind(stage.kind)) {
    return fail(c, 400, "淘汰赛改为手动落位，不再自动生成对阵");
  }

  const entries = await env.DB.prepare(
    "SELECT id, seed, group_id FROM entry WHERE tournament_id = ? ORDER BY seed"
  )
    .bind(tid)
    .all<EntryRow>();
  const list = entries.results ?? [];

  // 重生成 = 清空该阶段全部未开打的场次后重建
  const del = env.DB.prepare("DELETE FROM match WHERE stage_id = ?").bind(stageId);
  const stmts: D1PreparedStatement[] = [del];
  const insertMatch =
    "INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)";
  let rounds = 0;
  let created = 0;
  let balanced: boolean | undefined;

  if (stage.kind === "round_robin") {
    const cfg = (JSON.parse(stage.config_json || "{}") ?? {}) as {
      loops?: number;
      secondLoopMode?: string;
      source?: { take?: number; from?: number; to?: number; fromStage?: number };
    };
    // 模式解析（spec §4.2）：请求 body.mode > 阶段配置 secondLoopMode > asymmetric
    const mode = normMode(body.mode) ?? normMode(cfg.secondLoopMode) ?? "asymmetric";
    let poolList = list;
    if (cfg.source?.take || cfg.source?.from != null) {
      try {
        poolList = await takeRangePool(env, tid, stageId, cfg.source);
      } catch (e) {
        if (e instanceof HttpError) return fail(c, e.status, e.message);
        throw e;
      }
    }
    if (poolList.length < 2) return fail(c, 400, "报名不足 2 支，无法生成赛程");

    // 双循环（spec §6.2）：同步预检已过 → 活跃任务复用/冲突 409 → 建 job 入队，由 JobRunnerDO 执行
    if (cfg.loops === 2) {
      // 建任务（含并发窗口）：同 mode 活跃任务复用、异 mode 409；并发撞唯一索引时回读复用，
      // 不让竞争请求漏成 500（设计 §6.2 同阶段单活跃任务）。
      const created = await createOrReuseScheduleJob(env.DB, {
        tournamentId: tid,
        stageId,
        mode,
        seed: crypto.getRandomValues(new Uint32Array(1))[0],
        budgetMs: GENERATE_BUDGET_MS,
        createdBy: c.get("user")!.id,
      });
      if (!created.ok) return fail(c, 409, "该阶段已有另一种模式的任务在跑");
      if (created.reused) {
        // 复用：不重复创建；pending 补一次入队（幂等），running 不重复投递
        if (created.status === "pending" && !(await enqueueScheduleJob(env, created.jobId))) {
          return fail(c, 500, "任务入队失败，请重试");
        }
        return c.json({ jobId: created.jobId, status: created.status }, 202);
      }
      const jobId = created.jobId;
      // Free 的请求 CPU 预算只有 10ms：生成放进 JobRunnerDO（30s CPU）消费 background_job，
      // 请求路径只建任务 + 入队，立即 202；入队失败则任务置 failed，前端可重试。
      if (!(await enqueueScheduleJob(env, jobId))) return fail(c, 500, "任务入队失败，请重试");
      return c.json({ jobId, status: "pending" }, 202);
    }

    // 单循环：同步写入；活跃双循环任务期间拒绝，避免互相删写（spec §6.2）
    if (await findActiveScheduleJob(env.DB, stageId)) {
      return fail(c, 409, ACTIVE_JOB_GUARD);
    }
    poolList = shuffle(poolList);
    const sched = roundRobinSchedule(poolList.length, 1);
    balanced = sched.balanced;
    rounds = sched.matches.reduce((mx, m) => Math.max(mx, m.round), 0);
    const slotOf = new Map<number, number>(); // 轮内序号
    for (const m of sched.matches) {
      const slot = (slotOf.get(m.round) ?? 0) + 1;
      slotOf.set(m.round, slot);
      stmts.push(
        env.DB.prepare(insertMatch).bind(
          stageId,
          m.round,
          slot,
          null,
          poolList[m.home].id,
          poolList[m.away].id,
          null,
          null
        )
      );
      created++;
    }
  } else {
    // 小组赛：原同步批量生成搬进 schedule_job（P2-D）——请求路径只做轻量预检 + 建/复用任务，
    // 每组双循环搜索与批量写入都在 runner 里跑，避免一次请求拖住 D1。
    const cfg = (JSON.parse(stage.config_json || "{}") ?? {}) as {
      loops?: number;
      secondLoopMode?: string;
    };
    const mode = normMode(body.mode) ?? normMode(cfg.secondLoopMode) ?? "asymmetric";
    const groups = await env.DB.prepare(
      'SELECT id, name, sort_order FROM "group" WHERE stage_id = ? ORDER BY sort_order'
    )
      .bind(stageId)
      .all<GroupRow>();
    const byGroup = groupMembersOf(list);
    if (!(groups.results ?? []).some((g) => (byGroup.get(g.id)?.length ?? 0) >= 2)) {
      return fail(c, 400, GROUPS_EMPTY_MSG);
    }
    const created = await createOrReuseScheduleJob(env.DB, {
      tournamentId: tid,
      stageId,
      kind: "generate_group",
      mode,
      seed: crypto.getRandomValues(new Uint32Array(1))[0],
      budgetMs: GROUP_BUDGET_MS,
      createdBy: c.get("user")!.id,
    });
    if (!created.ok) return fail(c, 409, "该阶段已有另一种模式的任务在跑");
    if (created.reused) {
      // 与双循环分支一致：pending 复用补入队（幂等），running 不重复投递
      if (created.status === "pending" && !(await enqueueScheduleJob(env, created.jobId))) {
        return fail(c, 500, "任务入队失败，请重试");
      }
      return c.json({ jobId: created.jobId, status: created.status }, 202);
    }
    const jobId = created.jobId;
    // 与双循环分支同一套入队策略（P2-D2）：请求只入队，JobRunnerDO 消费。
    if (!(await enqueueScheduleJob(env, jobId))) return fail(c, 500, "任务入队失败，请重试");
    return c.json({ jobId, status: "pending" }, 202);
  }

  const injuryIds = await snapshotInjuryIds(env.DB, stageId);
  const followUpOk = await writeAndRebuild(env.DB, tid, stageId, "generate", stmts);
  // 写入提交后入队伤停分片扫描；读模型只在 scan 终态入队（T6b1）。
  await enqueueInjuryScanAfterWrite(env, {
    scope: "stage",
    scopeKey: String(stageId),
    generation: 0,
    trigger: "schedule_generate",
    actorUserId: c.get("user")?.id ?? null,
    stageId,
    ...(injuryIds.length ? { injuryIds } : {}),
    readModelQueries: followUpOk ? [`rebuild=toplists,stats&tid=${tid}`] : [],
  });
  if (followUpOk) await enqueueFeedRebuild(env, tid);
  return c.json({ created, rounds, balanced });
});

// ---------- 双循环异步任务（spec §6.2–§6.4、§7.1） ----------

const GENERATE_BUDGET_MS = 15000; // §5.8：generate 异步预算
const GROUP_BUDGET_MS = 4000; // §5.8：group 双循环搜索预算（异步 runner 内使用）
const ACTIVE_JOB_GUARD = "该阶段已有双循环生成任务在跑，请等它结束";
const GROUPS_EMPTY_MSG = "先抽签分组（且每组至少 2 队）才能生成小组赛程";

// 入队：请求路径唯一的投递动作。失败时把任务直接置 failed（不静默留在 pending），
// 返回 false 让路由回 500，前端可立即重试。
async function enqueueScheduleJob(env: AppEnv["Bindings"], jobId: number): Promise<boolean> {
  try {
    await enqueueBackgroundJob(env.DB, "schedule", String(jobId));
    return true;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[schedule-job] 任务 ${jobId} 入队失败：${message}`);
    await failScheduleJob(env.DB, jobId, `入队失败：${message}`).catch(() => {});
    return false;
  }
}

// group 循环赛违例的中文描述（§7.3）：team X 的 X 是 entryId
function describeViolation(v: Violation, pool: EntryRow[]): string {
  const side = v.side === "home" ? "主" : "客";
  const team = `team ${pool[v.team]?.id ?? v.team}`;
  if (v.kind === "streak") return `${team} 三连${side}`;
  if (v.kind === "firstTwo") return `${team} 两${side}开始`;
  return `${team} 两${side}结束`;
}

// body.mode / 阶段配置 secondLoopMode 的合法值收敛；缺省/非法返回 null 交给下一级（§4.2）
function normMode(v: unknown): "mirror" | "asymmetric" | null {
  return v === "mirror" || v === "asymmetric" ? v : null;
}

// 生成结果（spec §7.1）：存 schedule_job.result_json，状态查询原样回传。
// violations 的 entryId 由 0-based 队号经洗牌后的名单映射得出。
interface GenerateResult {
  created: number;
  rounds: number;
  mode: "mirror" | "asymmetric";
  balanced: boolean;
  violations: {
    hard: Array<{ entryId: number; kind: "streak" | "lastTwo"; side: "home" | "away"; rounds: number[] }>;
    soft: Array<{ entryId: number; kind: "firstTwo"; side: "home" | "away"; rounds: number[] }>;
  };
  asymmetric: { nonMirrorRounds: number; swaps: number; ms: number };
  kickoffCleared: number;
  warnings: string[];
}

// 失败结果（job=failed，未写入）：旧赛程保留，违例明细留档供「改用对称模式重试」
interface FailedGenerateResult {
  mode: "mirror" | "asymmetric";
  balanced: false;
  violations: GenerateResult["violations"];
  warnings: string[];
}

// 0-based 队号 → entryId（poolList 顺序与生成时的洗牌序一致）
function mapViolations(
  violations: { hard: Violation[]; soft: Violation[] },
  poolList: EntryRow[]
): GenerateResult["violations"] {
  const mapOne = (v: Violation) => ({
    entryId: poolList[v.team]?.id ?? v.team,
    kind: v.kind,
    side: v.side,
    rounds: v.rounds,
  });
  return {
    hard: violations.hard.map(mapOne) as GenerateResult["violations"]["hard"],
    soft: violations.soft.map(mapOne) as GenerateResult["violations"]["soft"],
  };
}

// 双循环生成的同步预检（runScheduleJob 的重检用，与路由侧预检同口径）：
// 归属 / 未开打 / 循环赛 / 取人 / 人数。失败抛 HttpError，由执行器转 failScheduleJob。
async function preflightGenerateDouble(
  db: D1Database,
  tid: number,
  stageId: number
): Promise<{ stage: StageRow; poolList: EntryRow[] }> {
  const { stage, started } = await loadStage(db, tid, stageId);
  if (started > 0) {
    throw new HttpError(409, "该阶段已有开打或完赛的场次，不能重新生成");
  }
  if (stage.kind !== "round_robin") {
    throw new HttpError(400, "自动生成只适用于循环赛阶段");
  }
  const cfg = (JSON.parse(stage.config_json || "{}") ?? {}) as {
    source?: { take?: number; from?: number; to?: number; fromStage?: number };
  };
  const entries = await db
    .prepare("SELECT id, seed, group_id FROM entry WHERE tournament_id = ? ORDER BY seed")
    .bind(tid)
    .all<EntryRow>();
  let poolList = entries.results ?? [];
  if (cfg.source?.take || cfg.source?.from != null) {
    poolList = await takeRangePool({ DB: db }, tid, stageId, cfg.source);
  }
  if (poolList.length < 2) {
    throw new HttpError(400, "报名不足 2 支，无法生成赛程");
  }
  return { stage, poolList };
}

// schedule_job 行在 runner 里重读时的形状：kind 决定走双循环还是小组赛执行器，
// createdBy 供伤停重算记录 actor（P2-D）。
type ScheduleJobExecRow = {
  id: number;
  tid: number;
  stageId: number;
  kind: ScheduleJobKind;
  mode: "mirror" | "asymmetric";
  seed: number;
  budgetMs: number;
  createdBy: number | null;
};

// 小组赛任务结果（P2-D）：存 schedule_job.result_json，状态查询原样回传。
// balanced 只在 loops=2（有 hard/soft 违例上下文）时输出；loops=1 省略该字段，
// 否则 4 队单循环这类结构性无解会被客户端误报“未满足硬约束”。
type GroupGenerateResult = {
  created: number;
  rounds: number;
  skippedGroups: string[];
  balanced?: boolean;
  warnings: string[];
};

function groupMembersOf(entries: EntryRow[]): Map<number, EntryRow[]> {
  const byGroup = new Map<number, EntryRow[]>();
  for (const e of entries) {
    if (e.group_id == null) continue;
    const arr = byGroup.get(e.group_id) ?? [];
    arr.push(e);
    byGroup.set(e.group_id, arr);
  }
  return byGroup;
}

// 小组赛 runner 的重检（与路由侧预检同口径）：归属 / 未开打 / 小组赛 / 至少一组 ≥2 队。
// 失败抛 HttpError，由执行器转 failScheduleJob；不写任何 match 行。
async function preflightGenerateGroup(
  db: D1Database,
  tid: number,
  stageId: number
): Promise<{ stage: StageRow; groups: GroupRow[]; byGroup: Map<number, EntryRow[]> }> {
  const { stage, started } = await loadStage(db, tid, stageId);
  if (started > 0) {
    throw new HttpError(409, "该阶段已有开打或完赛的场次，不能重新生成");
  }
  if (stage.kind !== "group") {
    throw new HttpError(400, "自动生成只适用于小组赛阶段");
  }
  const entries = await db
    .prepare("SELECT id, seed, group_id FROM entry WHERE tournament_id = ? ORDER BY seed")
    .bind(tid)
    .all<EntryRow>();
  const groups = await db
    .prepare('SELECT id, name, sort_order FROM "group" WHERE stage_id = ? ORDER BY sort_order')
    .bind(stageId)
    .all<GroupRow>();
  const list = groups.results ?? [];
  const byGroup = groupMembersOf(entries.results ?? []);
  if (!list.some((g) => (byGroup.get(g.id)?.length ?? 0) >= 2)) {
    throw new HttpError(400, GROUPS_EMPTY_MSG);
  }
  return { stage, groups: list, byGroup };
}

// 小组赛任务执行器（P2-D）：原同步批量生成搬进 schedule_job。
// 与双循环 runner 不同，单组 hard>0 不阻塞整阶段（spec §7.3）：照常写入、balanced=false 告警。
async function runGroupScheduleJob(env: AppEnv["Bindings"], job: ScheduleJobExecRow): Promise<void> {
  try {
    const { stage, groups, byGroup } = await preflightGenerateGroup(env.DB, job.tid, job.stageId);
    const cfg = (JSON.parse(stage.config_json || "{}") ?? {}) as { loops?: number };
    const loops = cfg.loops === 2 ? 2 : 1;
    const skippedGroups: string[] = [];
    let rounds = 0;
    let created = 0;
    // balanced 只对 loops=2 有意义（spec §7.3）：全组 hard=0 才 true；
    // loops=1 没有违例数据，结果里干脆不输出 balanced（避免客户端误报）。
    let groupsBalanced = true;
    const groupWarnings: string[] = [];
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare("DELETE FROM match WHERE stage_id = ?").bind(job.stageId),
    ];
    const insertMatch =
      "INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)";
    // 同阶段 (round, slot) 必须唯一（缺陷 D5）：计数器跨组共用，按组顺序聚簇，
    // 与旧同步路径一致（byRS / 单回合 COUNT 判定拿它当唯一键）。
    const slotOf = new Map<number, number>();
    for (const g of groups) {
      // loops=1 也用 job.seed 派生组内洗牌：同任务重跑可复现（spec §5.8）。
      // 这是与旧同步路径（Math.random）的唯一偏差，随机公平性不变。
      const members = shuffle(byGroup.get(g.id) ?? [], mulberry32(job.seed + g.id));
      if (members.length < 2) {
        skippedGroups.push(g.name);
        continue;
      }
      // 双循环：每组独立派生确定性 seed（stage + 组身份的稳定哈希）
      const sched =
        loops === 2
          ? roundRobinSchedule(members.length, 2, {
              mode: job.mode,
              seed: hash32(job.stageId, [
                { round: g.sort_order, slot: g.id, home: members.length, away: 0 },
              ]),
              budgetMs: job.budgetMs,
            })
          : roundRobinSchedule(members.length, 1);
      if (loops === 2 && !sched.balanced) groupsBalanced = false;
      for (const v of [...(sched.violations?.hard ?? []), ...(sched.violations?.soft ?? [])]) {
        groupWarnings.push(`${g.name} 组：${describeViolation(v, members)}`);
      }
      rounds = Math.max(rounds, sched.matches.reduce((mx, m) => Math.max(mx, m.round), 0));
      for (const m of sched.matches) {
        const slot = (slotOf.get(m.round) ?? 0) + 1;
        slotOf.set(m.round, slot);
        stmts.push(
          env.DB.prepare(insertMatch).bind(
            job.stageId,
            m.round,
            slot,
            null,
            members[m.home].id,
            members[m.away].id,
            null,
            null
          )
        );
        created++;
      }
    }
    if (created === 0) {
      await failScheduleJob(env.DB, job.id, GROUPS_EMPTY_MSG);
      return;
    }
    const result: GroupGenerateResult = {
      created,
      rounds,
      skippedGroups,
      warnings: groupWarnings,
      // loops=1 不输出 balanced：单循环没有违例数据，输出 false 会被误读成硬约束失败
      ...(loops === 2 ? { balanced: groupsBalanced } : {}),
    };
    // 伤停触发（spec 2026-12-05 §9.1 #3）：删除前快照实体；写入提交后入队 scan，
    // 读模型只在 scan 终态入队（T6b1）。入队失败只记日志，不回滚赛程（§9.4）。
    const injuryIds = await snapshotInjuryIds(env.DB, job.stageId);
    stmts.push(scheduleJobDoneStmt(env.DB, job.id, JSON.stringify(result)));
    const followUpOk = await writeAndRebuild(env.DB, job.tid, job.stageId, "generate", stmts);
    await enqueueInjuryScanAfterWrite(env, {
      scope: "stage",
      scopeKey: String(job.stageId),
      generation: 0,
      trigger: "schedule_generate",
      actorUserId: job.createdBy,
      stageId: job.stageId,
      ...(injuryIds.length ? { injuryIds } : {}),
      readModelQueries: followUpOk ? [`rebuild=toplists,stats&tid=${job.tid}`] : [],
    });
    if (followUpOk) await enqueueFeedRebuild(env, job.tid);
  } catch (e) {
    // 预检/写入失败：只标记任务失败，旧赛程原样保留（DELETE 与写入同批，未执行即无变化）。
    await failScheduleJob(
      env.DB,
      job.id,
      e instanceof HttpError ? e.message : `执行异常：${e instanceof Error ? e.message : String(e)}`
    ).catch(() => {});
    console.error(
      `[schedule-job] 小组任务 ${job.id} 执行失败：${e instanceof Error ? (e.stack ?? e.message) : String(e)}`
    );
  }
}

// 任务执行器（spec §6.3）：claim → 重新预检 → 生成 → 失败只标记（旧赛程保留）/
// 成功与场次写入同批提交完成标记。放在本文件以复用 loadStage/takeRangePool/writeAndRebuild，
// 避免循环依赖。任何异常 failScheduleJob + 记日志，不抛出：任务自身状态已落库，
// background_job handler 不必失败重试。
export async function runScheduleJob(env: AppEnv["Bindings"], jobId: number): Promise<void> {
  try {
    // 1) 抢任务：changes=0 说明已被别的执行器领走
    if (!(await claimScheduleJob(env.DB, jobId))) return;

    // 2) 重读任务行 + 重新预检（started/取人来源可能已变化；失败 → failScheduleJob）
    const job = await env.DB.prepare(
      `SELECT id, tournament_id AS tid, stage_id AS stageId, kind, mode, seed,
         budget_ms AS budgetMs, created_by AS createdBy
       FROM schedule_job WHERE id = ?`
    )
      .bind(jobId)
      .first<ScheduleJobExecRow>();
    if (!job) return;
    if (job.kind === "generate_group") {
      await runGroupScheduleJob(env, job);
      return;
    }
    let poolList: EntryRow[];
    try {
      poolList = (await preflightGenerateDouble(env.DB, job.tid, job.stageId)).poolList;
    } catch (e) {
      await failScheduleJob(
        env.DB,
        jobId,
        e instanceof HttpError ? e.message : `预检失败：${e instanceof Error ? e.message : String(e)}`
      );
      return;
    }

    // 3) 生成：洗牌与搜索同用 job.seed，同 seed 可复现（§5.8）
    const shuffled = shuffle(poolList, mulberry32(job.seed));
    const sched = roundRobinSchedule(shuffled.length, 2, {
      mode: job.mode,
      seed: job.seed,
      budgetMs: job.budgetMs,
    });

    // 4) 未满足硬约束：不执行任何 DELETE/INSERT，旧赛程保留；违例明细留 result_json（第 5 步）
    if (!sched.balanced) {
      const failed: FailedGenerateResult = {
        mode: job.mode,
        balanced: false,
        violations: mapViolations(sched.violations ?? { hard: [], soft: [] }, shuffled),
        warnings: sched.warnings ?? [],
      };
      await failScheduleJob(env.DB, jobId, "未能满足硬约束", JSON.stringify(failed));
      return;
    }

    // 5) 成功：统计将被清掉的开球标注（0031 的 kickoff_* 三列任一非空）
    const oldMarked = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM match WHERE stage_id = ?
         AND (kickoff_week IS NOT NULL OR kickoff_day IS NOT NULL OR kickoff_time IS NOT NULL)`
    )
      .bind(job.stageId)
      .first<{ n: number }>();
    const result: GenerateResult = {
      created: sched.matches.length,
      rounds: sched.matches.reduce((mx, m) => Math.max(mx, m.round), 0),
      mode: job.mode,
      balanced: true,
      violations: mapViolations(sched.violations ?? { hard: [], soft: [] }, shuffled),
      asymmetric: sched.asymmetric ?? { nonMirrorRounds: 0, swaps: 0, ms: 0 },
      kickoffCleared: oldMarked?.n ?? 0,
      warnings: sched.warnings ?? [],
    };

    // 6) 清空 + 逐场重建（slot 按轮内计数）+ 完成标记同批提交（第 6 步）；榜重算由守卫自愈兜底
    const stmts: D1PreparedStatement[] = [
      env.DB.prepare("DELETE FROM match WHERE stage_id = ?").bind(job.stageId),
    ];
    const insertMatch =
      "INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)";
    const slotOf = new Map<number, number>(); // 轮内序号
    for (const m of sched.matches) {
      const slot = (slotOf.get(m.round) ?? 0) + 1;
      slotOf.set(m.round, slot);
      stmts.push(
        env.DB.prepare(insertMatch).bind(
          job.stageId,
          m.round,
          slot,
          null,
          shuffled[m.home].id,
          shuffled[m.away].id,
          null,
          null
        )
      );
    }
    // 伤停触发（§9.1 #3）：清空重建前快照实体，提交后入队 scan（T6b1）。
    const injuryIds = await snapshotInjuryIds(env.DB, job.stageId);
    stmts.push(scheduleJobDoneStmt(env.DB, jobId, JSON.stringify(result)));
    const followUpOk = await writeAndRebuild(env.DB, job.tid, job.stageId, "generate", stmts);
    await enqueueInjuryScanAfterWrite(env, {
      scope: "stage",
      scopeKey: String(job.stageId),
      generation: 0,
      trigger: "schedule_generate",
      actorUserId: job.createdBy,
      stageId: job.stageId,
      ...(injuryIds.length ? { injuryIds } : {}),
      readModelQueries: followUpOk ? [`rebuild=toplists,stats&tid=${job.tid}`] : [],
    });
    if (followUpOk) await enqueueFeedRebuild(env, job.tid);
  } catch (e) {
    // 7) 任何异常：任务标失败 + 记日志，不抛出
    await failScheduleJob(
      env.DB,
      jobId,
      `执行异常：${e instanceof Error ? e.message : String(e)}`
    ).catch(() => {});
    console.error(
      `[schedule-job] 任务 ${jobId} 执行失败：${e instanceof Error ? e.stack ?? e.message : String(e)}`
    );
  }
}

// 任务状态查询响应（spec §6.4）：result 从 result_json 解析
function jobResponse(job: ScheduleJobRow) {
  return {
    id: job.id,
    kind: job.kind,
    mode: job.mode,
    status: job.status,
    result: job.resultJson
      ? (JSON.parse(job.resultJson) as GenerateResult | FailedGenerateResult)
      : null,
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

// GET …/schedule-jobs/latest：该阶段最近一条任务（含 done/failed）；先验阶段归属
app.get("/:id/stages/:stageId/schedule-jobs/latest", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    await loadStage(c.env.DB, tid, stageId);
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  const job = await latestScheduleJob(c.env.DB, stageId);
  if (!job || job.tournamentId !== tid) return fail(c, 404, "该阶段还没有生成任务");
  return c.json(jobResponse(job));
});

// GET …/schedule-jobs/:jobId：单条任务；tournament/stage/job 归属不符一律 404（表无外键，防跨赛事探测）
app.get("/:id/stages/:stageId/schedule-jobs/:jobId", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const jobId = Number(c.req.param("jobId"));
  const job = await readScheduleJob(c.env.DB, tid, stageId, jobId);
  if (!job) return fail(c, 404, "任务不存在");
  return c.json(jobResponse(job));
});

// 重生成/删场次/改带入之后重算积分榜：必须等场次写入提交后再算（榜是从 match 现算的），
// 参与集（配了 source 的循环赛阶段按场次取人）也跟着换。没算过榜的阶段由 helper 跳过。
//
// v5.8.0 起走自愈守卫：写入与「该阶段欠一次后续处理」的标记同批提交，后续处理失败先就近重试、
// 仍失败降级（标记留库交 cron 补跑）——不再出现「写入生效了、榜没跟上」的静默半截状态。
// 返回值 = 后续处理是否跑完；非报分链的响应体不变，可见性由管理端体检黄条 + cron 兜底负责。
async function writeAndRebuild(
  db: D1Database,
  tournamentId: number,
  stageId: number,
  source: RebuildSource,
  writeStmts: D1PreparedStatement[]
): Promise<boolean> {
  const res = await runStageRebuildGuard(db, { stageId, tournamentId, source }, writeStmts);
  return res.followUpOk;
}

// ---------- 淘汰赛手动落位（首轮点选配对；后续轮由晋级器填充） ----------

type ElimCfgJson = { legs?: number; final_legs?: number; third_place?: boolean };

function manualCfgOf(configJson: string | null): ManualCfg {
  const cfg = (JSON.parse(configJson || "{}") ?? {}) as ElimCfgJson;
  return {
    legs: cfg.legs === 2 ? 2 : 1,
    finalLegs: cfg.final_legs === 2 ? 2 : cfg.final_legs === 1 ? 1 : undefined,
    thirdPlace: !!cfg.third_place,
  };
}

// 资格赛槽位由分树形状固定，不支持逐场增删/改配对；先于 loadManualStage 判断，
// 保持 loadManualStage 只接受 elim 的文案不变。
async function guardQualifierSlots(db: D1Database, tid: number, stageId: number): Promise<void> {
  const stage = await db
    .prepare("SELECT kind FROM stage WHERE id = ? AND tournament_id = ?")
    .bind(stageId, tid)
    .first<{ kind: StageRow["kind"] }>();
  if (!stage) throw new HttpError(404, "阶段不存在");
  if (stage.kind === "qualifier") throw new HttpError(400, "资格赛槽位固定，请用资格赛落位接口");
}

// 载入淘汰赛阶段与全部场次；落位只对淘汰赛阶段开放
async function loadManualStage(db: D1Database, tid: number, stageId: number) {
  const { stage, started } = await loadStage(db, tid, stageId);
  if (stage.kind !== "elim") throw new HttpError(400, "手动落位只适用于淘汰赛阶段");
  const rows =
    (
      await db
        .prepare(
          `SELECT id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, status, note
           FROM match WHERE stage_id = ? ORDER BY round, slot, leg`
        )
        .bind(stageId)
        .all<ManualRow>()
    ).results ?? [];
  return { stage, started, rows, cfg: manualCfgOf(stage.config_json) };
}

// 后续轮次是否已有开打/完赛场次：此时首轮落位冻结（下游对阵已按当前首轮结果铺开）
async function laterRoundStarted(db: D1Database, stageId: number): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM match WHERE stage_id = ? AND round >= 2 AND status IN ('live','finished')"
    )
    .bind(stageId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

// 结构变更收口：一个批次落结构（对齐后续轮空壳 + 对齐首轮行），再补跑一次幂等晋级器
async function applyBracketChange(
  env: Bindings,
  tid: number,
  stageId: number,
  n: number,
  cfg: ManualCfg,
  desired: Round1Slot[],
  rows: ManualRow[],
  head: D1PreparedStatement[] = [],
  actorUserId: number | null = null
) {
  // 两个 batch 分开提交：晋级器语句必须基于「结构变动后」的场次重新读出来算，不能并进同一批
  // （D1 batch 内语句顺序执行但互相看不到结果）。三个调用点都要求后续轮全 pending
  // （POST/DELETE 要 started === 0，PUT 要 laterRoundStarted === 0），晋级器不会抛
  // AdvancerError，因此不存在「结构已提交、晋级失败」的中途态。
  //
  // 伤停触发（§9.1 #10）：四个 slot 入口都收敛到这里——变更前快照阶段实体并映射成伤停 id，
  // 结构/晋级两批提交后入队 scan（T6b1）；读模型只在 scan 终态入队。
  const injuryIds = await snapshotInjuryIds(env.DB, stageId);
  const stmts = [...head, ...rebuildStmts(env.DB, stageId, n, cfg, desired, rows)];
  if (stmts.length > 0) await env.DB.batch(stmts);
  const adv = await buildAdvanceStmts(env.DB, stageId);
  if (adv.length > 0) await env.DB.batch(adv);
  // 名册跟随对阵（名册 P1）：次要同步，失败只记日志——结构/晋级已提交，回滚不了也不该让保存报 500；
  // 语句幂等，下次结构变更或重试会自动收敛。
  try {
    await env.DB.batch(stageRosterSyncStmts(env.DB, stageId));
  } catch (err) {
    console.error("[stage-entry] 名册同步失败", { tournamentId: tid, stageId, err });
  }
  await enqueueInjuryScanAfterWrite(env, {
    scope: "stage",
    scopeKey: String(stageId),
    generation: 0,
    trigger: "bracket_change",
    actorUserId,
    stageId,
    ...(injuryIds.length ? { injuryIds } : {}),
    readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
  });
  await enqueueFeedRebuild(env, tid);
}

// 追加首轮空场次（上限 16 场 = 32 支队），序号接在末尾
app.post("/:id/stages/:stageId/slots", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    await guardQualifierSlots(c.env.DB, tid, stageId);
    const { stage, started, rows, cfg } = await loadManualStage(c.env.DB, tid, stageId);
    if (started > 0) return fail(c, 409, "该阶段已有开打或完赛的场次，不能增删场次");
    const placements = round1Placements(rows);
    if (placements.length >= MAX_FIRST_ROUND) {
      return fail(c, 400, `首轮最多 ${MAX_FIRST_ROUND} 场（${MAX_FIRST_ROUND * 2} 支队）`);
    }
    const nextSlot = Math.max(0, ...placements.map((p) => p.slot)) + 1;
    const desired: Round1Slot[] = [...placements, { slot: nextSlot, home: null, away: null }];
    await applyBracketChange(c.env, tid, stage.id, placements.length + 1, cfg, desired, rows, [], c.get("user")!.id);
    // 落位会改伤停表 → 读模型由伤停 scan 终态入队（T6b1）
    return c.json({ ok: true, slot: nextSlot, count: placements.length + 1 });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    if (e instanceof AdvancerError) return fail(c, 409, e.message);
    throw e;
  }
});

// 落位/清除首轮某场次：{homeEntryId, awayEntryId}；away=null 即轮空，两者皆 null 即清空
app.put("/:id/stages/:stageId/slots/:slot", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const slot = Number(c.req.param("slot"));
  const body = await c.req
    .json<{ homeEntryId?: unknown; awayEntryId?: unknown }>()
    .catch(() => null);
  if (!Number.isInteger(slot) || slot < 1) return fail(c, 400, "场次序号必须是正整数");
  const okId = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) > 0);
  if (!body || !okId(body.homeEntryId) || !okId(body.awayEntryId)) {
    return fail(c, 400, "请提供 homeEntryId 与 awayEntryId（可为 null）");
  }
  const home = body.homeEntryId as number | null;
  const away = body.awayEntryId as number | null;
  if (home === null && away !== null) return fail(c, 400, "主队留空时不能指定客队");
  if (home !== null && away !== null && home === away) return fail(c, 400, "主客队不能是同一支队伍");
  try {
    await guardQualifierSlots(c.env.DB, tid, stageId);
    const { stage, rows, cfg } = await loadManualStage(c.env.DB, tid, stageId);
    const placements = round1Placements(rows);
    if (!placements.some((p) => p.slot === slot)) return fail(c, 404, `首轮第 ${slot} 场不存在`);
    const group = rows.filter((r) => r.round === 1 && r.slot === slot);
    if (group.some((r) => r.status !== "pending")) return fail(c, 409, "该场次已开打，不能调整落位");
    if ((await laterRoundStarted(c.env.DB, stage.id)) > 0) {
      return fail(c, 409, "后续轮次已开打，不能再调整首轮落位");
    }
    const want = [home, away].filter((x): x is number => x !== null);
    if (want.length > 0) {
      const erows = await c.env.DB.prepare(
        `SELECT id FROM entry WHERE tournament_id = ? AND id IN (${want.map(() => "?").join(",")})`
      )
        .bind(tid, ...want)
        .all<{ id: number }>();
      const found = new Set((erows.results ?? []).map((r) => r.id));
      if (want.some((id) => !found.has(id))) return fail(c, 400, "参赛队伍不存在");
      const occupied = new Set<number>();
      for (const p of placements) {
        if (p.slot === slot) continue;
        if (p.home != null) occupied.add(p.home);
        if (p.away != null) occupied.add(p.away);
      }
      if (want.some((id) => occupied.has(id))) return fail(c, 409, "该队在本轮已有其它场次");
    }
    const desired: Round1Slot[] = placements.map((p) => (p.slot === slot ? { slot, home, away } : p));
    await applyBracketChange(c.env, tid, stage.id, placements.length, cfg, desired, rows, [], c.get("user")!.id);
    // 落位会改伤停表 → 读模型由伤停 scan 终态入队（T6b1）
    return c.json({ ok: true, slot, home, away });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    if (e instanceof AdvancerError) return fail(c, 409, e.message);
    throw e;
  }
});

// 删除首轮某场次：后续序号前移
app.delete("/:id/stages/:stageId/slots/:slot", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const slot = Number(c.req.param("slot"));
  if (!Number.isInteger(slot) || slot < 1) return fail(c, 400, "场次序号必须是正整数");
  try {
    await guardQualifierSlots(c.env.DB, tid, stageId);
    const { stage, started, rows, cfg } = await loadManualStage(c.env.DB, tid, stageId);
    if (started > 0) return fail(c, 409, "该阶段已有开打或完赛的场次，不能增删场次");
    const placements = round1Placements(rows);
    if (!placements.some((p) => p.slot === slot)) return fail(c, 404, `首轮第 ${slot} 场不存在`);
    const desired: Round1Slot[] = [];
    for (const p of placements) {
      if (p.slot === slot) continue;
      desired.push({ slot: p.slot > slot ? p.slot - 1 : p.slot, home: p.home, away: p.away });
    }
    // 虚拟出「被删场次已移除、序号已前移」的行供差量比较：
    // 库里先删掉该场次自己的行，再用一条 UPDATE 完成前移（id 不变）。
    const virtual = rows
      .filter((r) => !(r.round === 1 && r.slot === slot))
      .map((r) => (r.round === 1 && r.slot > slot ? { ...r, slot: r.slot - 1 } : r));
    const head = [
      c.env.DB.prepare("DELETE FROM match WHERE stage_id = ? AND round = 1 AND slot = ?").bind(stage.id, slot),
    ];
    if (placements.some((p) => p.slot > slot)) {
      head.push(
        c.env.DB.prepare(
          "UPDATE match SET slot = slot - 1 WHERE stage_id = ? AND round = 1 AND slot > ?"
        ).bind(stage.id, slot)
      );
    }
    await applyBracketChange(c.env, tid, stage.id, placements.length - 1, cfg, desired, virtual, head, c.get("user")!.id);
    // 落位会改伤停表 → 读模型由伤停 scan 终态入队（T6b1）
    return c.json({ ok: true, count: placements.length - 1 });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    if (e instanceof AdvancerError) return fail(c, 409, e.message);
    throw e;
  }
});

// 整批保存首轮快照：一次提交 1..16 场的完整首轮（含轮空/空槽），通过后结构 + 晋级器一次收口。
// 快照按 slot 对齐而非下标，兼容历史遗留的非连续 slot；与既有单场接口的锁定口径保持一致。
app.put("/:id/stages/:stageId/slots", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const body = await c.req.json().catch(() => null as null);
  const raw = Array.isArray(body?.slots) ? body.slots : null;
  if (!raw || raw.length < 1 || raw.length > MAX_FIRST_ROUND) {
    return fail(c, 400, `slots 需为 1 到 ${MAX_FIRST_ROUND} 场的完整首轮快照`);
  }
  const slots: Round1Slot[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = (raw[i] ?? {}) as { homeEntryId?: unknown; awayEntryId?: unknown };
    const home = s.homeEntryId ?? null;
    const away = s.awayEntryId ?? null;
    const okId = (v: unknown) => v === null || (Number.isInteger(v) && Number(v) > 0);
    if (!okId(home) || !okId(away)) {
      return fail(c, 400, `第 ${i + 1} 场：请提供 homeEntryId 与 awayEntryId（可为 null）`);
    }
    if (home === null && away !== null) return fail(c, 400, `第 ${i + 1} 场：主队留空时不能指定客队`);
    if (home !== null && home === away) return fail(c, 400, `第 ${i + 1} 场：主客队不能是同一支队伍`);
    slots.push({ slot: i + 1, home: home as number | null, away: away as number | null });
  }
  try {
    await guardQualifierSlots(c.env.DB, tid, stageId);
    const { stage, started, rows, cfg } = await loadManualStage(c.env.DB, tid, stageId);
    const placements = round1Placements(rows);
    const bySlot = new Map(slots.map((s) => [s.slot, s]));
    // 场次数变化等价于增删场次：沿用「started === 0 才允许」的口径
    if (slots.length !== placements.length && started > 0) {
      return fail(c, 409, "该阶段已有开打或完赛的场次，不能增删场次");
    }
    // 已开打的场次必须原样保留（快照里对应槽位不允许有任何改动）
    for (const p of placements) {
      const startedRow = rows.some((r) => r.round === 1 && r.slot === p.slot && r.status !== "pending");
      if (!startedRow) continue;
      const want = bySlot.get(p.slot);
      if (!want || want.home !== p.home || want.away !== p.away) {
        return fail(c, 409, `第 ${p.slot} 场已开打，不能调整落位`);
      }
    }
    // 后续轮已开打：首轮落位整体冻结；完全一致的快照视为幂等保存，放行
    const later = await laterRoundStarted(c.env.DB, stage.id);
    if (later > 0) {
      const identical =
        slots.length === placements.length &&
        placements.every((p) => {
          const want = bySlot.get(p.slot);
          return want && want.home === p.home && want.away === p.away;
        });
      if (!identical) return fail(c, 409, "后续轮次已开打，不能再调整首轮落位");
    }
    // 快照内部查重：一队一场
    const seen = new Map<number, number>();
    for (let i = 0; i < slots.length; i++) {
      for (const id of [slots[i].home, slots[i].away]) {
        if (id == null) continue;
        const prev = seen.get(id);
        if (prev !== undefined) return fail(c, 409, `第 ${i + 1} 场：该队已在第 ${prev} 场出场`);
        seen.set(id, i + 1);
      }
    }
    if (seen.size > 0) {
      const ids = [...seen.keys()];
      const erows = await c.env.DB.prepare(
        `SELECT id FROM entry WHERE tournament_id = ? AND id IN (${ids.map(() => "?").join(",")})`
      )
        .bind(tid, ...ids)
        .all<{ id: number }>();
      const have = new Set((erows.results ?? []).map((r) => r.id));
      if (ids.some((id) => !have.has(id))) return fail(c, 400, "参赛队伍不存在");
    }
    await applyBracketChange(c.env, tid, stage.id, slots.length, cfg, slots, rows, [], c.get("user")!.id);
    // 落位会改伤停表 → 读模型由伤停 scan 终态入队（T6b1）
    return c.json({ ok: true, count: slots.length });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    if (e instanceof AdvancerError) return fail(c, 409, e.message);
    throw e;
  }
});

// ---------- 资格赛落位（多棵树的首轮点选；树内后续轮由晋级器填充） ----------
//
// 资格赛一个阶段有多棵树，首轮落位按 (tree, slot) 定位，整批保存（不像淘汰赛那样
// 逐场追加/删除：树的大小由 N/Q 决定，场次数不归管理员调）。结构变化后：
// 重建（对齐轮空壳 + 首轮行、清掉旧树残留）→ 幂等晋级器（轮空队进下一轮）→ 伤停重算。

type QualifierCfg = { legs: 1 | 2; qualifyCount: number };

// 资格赛配置：legs 缺省 2（与创建端点一致），qualifyCount 缺省 2。
function qualifierCfgOf(configJson: string | null): QualifierCfg {
  const cfg = (JSON.parse(configJson || "{}") ?? {}) as { legs?: unknown; qualifyCount?: unknown };
  const q = Math.floor(Number(cfg.qualifyCount));
  return { legs: cfg.legs === 1 ? 1 : 2, qualifyCount: Number.isFinite(q) && q >= 1 ? q : 2 };
}

function assertQualifierStage(stage: StageRow): void {
  if (stage.kind !== "qualifier") throw new HttpError(400, "该阶段不是资格赛阶段");
}

// 载入资格赛阶段：配置、当前分树形状、全部场次。N 取 stage_entry 的 active 数，
// 与创建/报名名册同口径；N/Q 越界（名册变动后）由 qualifierShape 抛错，路由层转 400。
async function loadQualifierStage(db: D1Database, tid: number, stageId: number) {
  const { stage, started } = await loadStage(db, tid, stageId);
  assertQualifierStage(stage);
  const cfg = qualifierCfgOf(stage.config_json);
  const roster =
    (
      await db
        .prepare("SELECT COUNT(*) AS n FROM stage_entry WHERE stage_id = ? AND status = 'active'")
        .bind(stageId)
        .first<{ n: number }>()
    )?.n ?? 0;
  const shape = qualifierShape(roster, cfg.qualifyCount);
  const rows =
    (
      await db
        .prepare(
          `SELECT id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no
           FROM match WHERE stage_id = ? ORDER BY tree_no, round, slot, leg`
        )
        .bind(stageId)
        .all<QualifierRow>()
    ).results ?? [];
  return { stage, started, rows, cfg, shape };
}

// GET 只回当前 shape 的首轮落位（两回合取 leg1；轮空/单场 leg 为 null），按树、场次排序。
function qualifierPlacements(shape: QualifierShape, rows: QualifierRow[]) {
  const treeIds = new Set(shape.trees.map((tree) => tree.tree));
  const first = new Map<string, QualifierRow>();
  for (const row of rows) {
    if (row.round !== 1) continue;
    if (row.tree_no == null || !treeIds.has(row.tree_no)) continue;
    const key = `${row.tree_no}:${row.slot}`;
    const prev = first.get(key);
    if (!prev || (prev.leg === 2 && row.leg !== 2)) first.set(key, row);
  }
  return [...first.values()]
    .sort((a, b) => a.tree_no - b.tree_no || a.slot - b.slot)
    .map((row) => ({
      tree: row.tree_no,
      slot: row.slot,
      homeEntryId: row.home_entry_id,
      awayEntryId: row.away_entry_id,
    }));
}

// 整批落位收口：状态闸门 → 场次数/队伍归属 → 结构 + 晋级两批 → 伤停重算。
// 每树槽位全覆盖、树内/全局不重复、空槽拒绝由 rebuildQualifierStmts 的校验统一兜（QualifierError）。
async function applyQualifierChange(
  env: Bindings,
  stage: StageRow,
  started: number,
  rows: QualifierRow[],
  cfg: QualifierCfg,
  shape: QualifierShape,
  desired: QualifierSlot[],
  actorUserId: number | null
) {
  const db = env.DB;
  if (started > 0) throw new HttpError(409, "该阶段已有开打或完赛的场次，不能调整落位");
  const expected = shape.trees.reduce((sum, tree) => sum + tree.slotsRound1, 0);
  if (desired.length !== expected) {
    throw new HttpError(400, `资格赛共需 ${expected} 个首轮场次，当前收到 ${desired.length} 个`);
  }
  const ids = [
    ...new Set(
      desired.flatMap((slot) => [slot.home, slot.away]).filter((id): id is number => id != null)
    ),
  ];
  if (ids.length > 0) {
    const erows = await db
      .prepare(
        `SELECT id FROM entry WHERE tournament_id = ? AND id IN (${ids.map(() => "?").join(",")})`
      )
      .bind(stage.tournament_id, ...ids)
      .all<{ id: number }>();
    const found = new Set((erows.results ?? []).map((row) => row.id));
    if (ids.some((id) => !found.has(id))) throw new HttpError(400, "参赛队伍不存在");
    const srows = await db
      .prepare(
        `SELECT entry_id FROM stage_entry
          WHERE stage_id = ? AND status = 'active' AND entry_id IN (${ids.map(() => "?").join(",")})`
      )
      .bind(stage.id, ...ids)
      .all<{ entry_id: number }>();
    const inRoster = new Set((srows.results ?? []).map((row) => row.entry_id));
    if (ids.some((id) => !inRoster.has(id))) {
      throw new HttpError(400, "参赛队伍不在本阶段名册");
    }
  }
  // 两个 batch 分开：晋级器必须读「结构变动后」的场次（D1 batch 内语句互相看不到写入）。
  const injuryIds = await snapshotInjuryIds(db, stage.id);
  const stmts = rebuildQualifierStmts(db, stage.id, shape, cfg.legs, desired, rows);
  if (stmts.length > 0) await db.batch(stmts);
  const adv = await buildQualifierAdvanceStmts(db, stage.id, shape);
  if (adv.length > 0) await db.batch(adv);
  // T6b2：落位会改伤停表，扫描在提交后入队；读模型由 scan 终态统一入队。
  await enqueueInjuryScanAfterWrite(env, {
    scope: "stage",
    scopeKey: String(stage.id),
    generation: 0,
    trigger: "bracket_change",
    actorUserId,
    stageId: stage.id,
    ...(injuryIds.length ? { injuryIds } : {}),
    readModelQueries: [`rebuild=toplists,stats&tid=${stage.tournament_id}`],
  });
  await enqueueFeedRebuild(env, stage.tournament_id);
}

app.get("/:id/stages/:stageId/qualifier", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    const { cfg, shape, rows } = await loadQualifierStage(c.env.DB, tid, stageId);
    return c.json({ config: cfg, shape, slots: qualifierPlacements(shape, rows) });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    if (e instanceof QualifierError) return fail(c, 400, e.message);
    throw e;
  }
});

app.put("/:id/stages/:stageId/qualifier", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const body = await c.req.json().catch(() => null as null);
  const raw = Array.isArray(body?.slots) ? (body.slots as unknown[]) : null;
  if (!raw) return fail(c, 400, "slots 需为资格赛全部首轮落位的数组");
  const okId = (v: unknown) => v === null || (Number.isInteger(v) && (v as number) > 0);
  const slots: QualifierSlot[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = (raw[i] ?? {}) as {
      tree?: unknown;
      slot?: unknown;
      homeEntryId?: unknown;
      awayEntryId?: unknown;
    };
    if (!Number.isInteger(s.tree) || (s.tree as number) < 1) {
      return fail(c, 400, `第 ${i + 1} 个落位：tree 必须是正整数`);
    }
    if (!Number.isInteger(s.slot) || (s.slot as number) < 1) {
      return fail(c, 400, `第 ${i + 1} 个落位：slot 必须是正整数`);
    }
    if (!okId(s.homeEntryId) || !okId(s.awayEntryId)) {
      return fail(c, 400, `第 ${i + 1} 个落位：请提供 homeEntryId 与 awayEntryId（可为 null）`);
    }
    slots.push({
      tree: s.tree as number,
      slot: s.slot as number,
      home: (s.homeEntryId ?? null) as number | null,
      away: (s.awayEntryId ?? null) as number | null,
    });
  }
  try {
    const { stage, started, rows, cfg, shape } = await loadQualifierStage(c.env.DB, tid, stageId);
    await applyQualifierChange(
      c.env,
      stage,
      started,
      rows,
      cfg,
      shape,
      slots,
      c.get("user")!.id
    );
    return c.json({ ok: true, count: slots.length });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    if (e instanceof QualifierError) return fail(c, 400, e.message);
    if (e instanceof AdvancerError) return fail(c, 409, e.message);
    throw e;
  }
});

// 清空资格赛落位：只允许未开打/未完赛时整阶段删除（与 DELETE /matches 同口径）。
app.delete("/:id/stages/:stageId/qualifier", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    const { stage, started } = await loadStage(c.env.DB, tid, stageId);
    assertQualifierStage(stage);
    if (started > 0) return fail(c, 409, "该阶段已有开打或完赛的场次，不能清空落位");
    const n =
      (
        await c.env.DB.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = ?")
          .bind(stage.id)
          .first<{ n: number }>()
      )?.n ?? 0;
    if (n === 0) return c.json({ ok: true, deleted: 0 });
    // 伤停触发（§9.1 #8）：清空阶段前快照实体，提交后只入队 scan（T6b2）。
    const injuryIds = await snapshotInjuryIds(c.env.DB, stage.id);
    await writeAndRebuild(c.env.DB, tid, stage.id, "delete_stage", [
      c.env.DB.prepare("DELETE FROM match WHERE stage_id = ?").bind(stage.id),
    ]);
    await enqueueInjuryScanAfterWrite(c.env, {
      scope: "stage",
      scopeKey: String(stage.id),
      generation: 0,
      trigger: "schedule_clear",
      actorUserId: c.get("user")!.id,
      stageId: stage.id,
      ...(injuryIds.length ? { injuryIds } : {}),
      readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
    });
    await enqueueFeedRebuild(c.env, tid);
    return c.json({ ok: true, deleted: n });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// ---------- 小组抽签 ----------

app.post("/:id/stages/:stageId/draw", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  let stage: StageRow;
  let started: number;
  try {
    ({ stage, started } = await loadStage(c.env.DB, tid, stageId));
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  if (stage.kind !== "group") return fail(c, 400, "只有小组赛阶段支持抽签");
  if (started > 0) return fail(c, 409, "该阶段已有开打或完赛的场次，不能重新抽签");

  const groups = await c.env.DB.prepare(
    'SELECT id, name FROM "group" WHERE stage_id = ? ORDER BY sort_order'
  )
    .bind(stageId)
    .all<{ id: number; name: string }>();
  const groupRows = groups.results ?? [];
  if (groupRows.length === 0) return fail(c, 400, "该阶段没有小组");

  const entries = await c.env.DB.prepare(
    "SELECT id FROM entry WHERE tournament_id = ?"
  )
    .bind(tid)
    .all<{ id: number }>();
  const entryIds = (entries.results ?? []).map((e) => e.id);
  if (entryIds.length < groupRows.length * 2) {
    return fail(
      c,
      400,
      `报名 ${entryIds.length} 支不足 ${groupRows.length} 组每组 2 队，无法抽签`
    );
  }
  // 配置了每组队数（group_size）时按容量校验；旧赛事没配过沿用现状
  const gcfg = (JSON.parse(stage.config_json || "{}") ?? {}) as {
    group_size?: number;
  };
  const groupSize = gcfg.group_size;
  if (groupSize && entryIds.length > groupRows.length * groupSize) {
    return fail(
      c,
      400,
      `报名 ${entryIds.length} 队超出 ${groupRows.length} 组 × ${groupSize} 队的容量，请先调整组数或每组队数`
    );
  }

  const byName = drawGroups(entryIds, groupRows.length); // Map entryId -> 组名
  const groupIdByName = new Map(groupRows.map((g) => [g.name, g.id]));
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare("UPDATE entry SET group_id = NULL WHERE tournament_id = ?").bind(tid),
  ];
  for (const [entryId, name] of byName) {
    const gid = groupIdByName.get(name);
    if (gid == null) continue;
    stmts.push(
      c.env.DB.prepare("UPDATE entry SET group_id = ? WHERE id = ?").bind(gid, entryId)
    );
  }
  await c.env.DB.batch(stmts);

  const result: Record<string, number[]> = {};
  for (const g of groupRows) result[g.name] = [];
  for (const [entryId, name] of byName) {
    (result[name] ??= []).push(entryId);
  }
  return c.json({ assigned: byName.size, groups: result });
});

// 手动分组：单队划入某组（groupId=null 移出未分组）；与抽签写同一个 group_id 字段
app.patch("/:id/stages/:stageId/entries/:entryId/group", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const entryId = Number(c.req.param("entryId"));
  let stage: StageRow;
  let started: number;
  try {
    ({ stage, started } = await loadStage(c.env.DB, tid, stageId));
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  if (stage.kind !== "group") return fail(c, 400, "只有小组赛阶段支持手动分组");

  const body = (await c.req.json().catch(() => ({}))) as { groupId?: number | null };
  const groupId = body.groupId == null ? null : Number(body.groupId);
  if (groupId != null && !Number.isInteger(groupId)) {
    return fail(c, 400, "groupId 必须是小组 id 或 null");
  }

  const entry = await c.env.DB.prepare(
    "SELECT id, group_id FROM entry WHERE id = ? AND tournament_id = ?"
  )
    .bind(entryId, tid)
    .first<{ id: number; group_id: number | null }>();
  if (!entry) return fail(c, 404, "参赛球队不存在");

  // 原地不动直接返回，避免容量守卫误伤「点了自己所在组」
  if (entry.group_id === groupId) return c.json({ ok: true });

  let groupName = "";
  if (groupId != null) {
    const group = await c.env.DB.prepare(
      'SELECT id, name FROM "group" WHERE id = ? AND stage_id = ?'
    )
      .bind(groupId, stageId)
      .first<{ id: number; name: string }>();
    if (!group) return fail(c, 400, "小组不存在或不属于该阶段");
    groupName = group.name;
  }

  if (started > 0) {
    const busy =
      (
        await c.env.DB.prepare(
          "SELECT COUNT(*) AS n FROM match WHERE stage_id = ? AND status IN ('live','finished') AND (home_entry_id = ? OR away_entry_id = ?)"
        )
          .bind(stageId, entryId, entryId)
          .first<{ n: number }>()
      )?.n ?? 0;
    if (busy > 0) {
      return fail(c, 409, "该队已有开打或完赛的场次，不能调整分组");
    }
  }

  // 容量条件写进 UPDATE 的 WHERE 原子判定：并发请求同时挤同一组时只有一个能写入
  const gcfg = (JSON.parse(stage.config_json || "{}") ?? {}) as { group_size?: number };
  const groupSize = gcfg.group_size ?? null;
  const upd = await c.env.DB.prepare(
    "UPDATE entry SET group_id = ?1 WHERE id = ?2 AND (?3 IS NULL OR ?4 IS NULL OR (SELECT COUNT(*) FROM entry WHERE group_id = ?1) < ?4)"
  )
    .bind(groupId, entryId, groupId, groupSize)
    .run();
  if (!upd.meta.changes) {
    const name = groupName || "目标";
    return fail(
      c,
      400,
      groupSize
        ? `${name} 组已满（每组最多 ${groupSize} 队）`
        : `${name} 组不存在或球队状态已变化`
    );
  }

  // 挪组后原组内对阵不再成立：清掉该队在本阶段的未开打场次（与重新抽签语义一致）
  // 伤停触发（§9.1 #11）：删除前快照阶段实体并映射成伤停 id，删除后入队 scan（T6b1）
  const injuryIds = await snapshotInjuryIds(c.env.DB, stageId);
  await c.env.DB.prepare(
    "DELETE FROM match WHERE stage_id = ? AND status = 'pending' AND (home_entry_id = ? OR away_entry_id = ?)"
  )
    .bind(stageId, entryId, entryId)
    .run();
  await enqueueInjuryScanAfterWrite(c.env, {
    scope: "stage",
    scopeKey: String(stageId),
    generation: 0,
    trigger: "group_move",
    actorUserId: c.get("user")?.id ?? null,
    stageId,
    ...(injuryIds.length ? { injuryIds } : {}),
    readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
  });
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ ok: true, groupId, groupName });
});

// ---------- 手动落场（仅循环/小组阶段；淘汰赛由晋级器填充） ----------
// 守卫（单场与批量共用，v5.0.2 起批量化）：返回 null = 全部通过，否则给出首个不过的场次下标与原因。
// 原实现逐场 4 条串行查询，批量最多 24 场 ≈ 96 条 ≈ 19s；批量化后整批固定 2 条查询，与场数无关。
// 批次内互斥（一队一批只踢一场）由调用方先查；这里对「本轮已有比赛」只看本场两支队的库里占用——
// 同批先前的队必然已各自通过检查，故无需再并进 IN 列表（语义与原 extraPairIds 一致）。
// v5.4.0 跨轮整批：opts.extraPairs 计入同批其它轮次的同对配对数（补进交手判定），
// opts.excludeIds 把「本批待删」的行从占用/交手统计里剔除（先删再排的队视为未占用）。
async function guardMatches(
  db: D1Database,
  tid: number,
  stage: StageRow,
  round: number,
  pairs: Array<{ home: number; away: number }>,
  opts?: { extraPairs?: Map<string, number>; excludeIds?: Set<number> }
): Promise<{ index: number; why: string } | null> {
  if (isKnockoutKind(stage.kind)) {
    return {
      index: 0,
      why:
        stage.kind === "qualifier"
          ? "资格赛请在赛程页用落位/清空"
          : "淘汰赛请在赛程页逐场点选落位",
    };
  }
  const cfg = (JSON.parse(stage.config_json || "{}") ?? {}) as { loops?: number };
  const loops = cfg.loops === 2 ? 2 : 1;

  const wantIds = [...new Set(pairs.flatMap((p) => [p.home, p.away]))];
  if (wantIds.length === 0) return null;

  // 1) 参赛队伍归属：一次取回本批涉及的全部 entry
  const erows = await db
    .prepare(
      `SELECT id, group_id FROM entry WHERE tournament_id = ? AND id IN (${wantIds.map(() => "?").join(",")})`
    )
    .bind(tid, ...wantIds)
    .all<{ id: number; group_id: number | null }>();
  const groupOf = new Map<number, number | null>();
  for (const r of erows.results ?? []) groupOf.set(r.id, r.group_id);

  // 2) 该阶段全部场次：同时供「本轮占用」与「历史交手次数」判定
  const mrows = await db
    .prepare("SELECT id, round, home_entry_id, away_entry_id FROM match WHERE stage_id = ?")
    .bind(stage.id)
    .all<{ id: number; round: number; home_entry_id: number | null; away_entry_id: number | null }>();
  const roundOccupied = new Set<number>();
  const pairCount = new Map<string, number>();
  const pairKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);
  for (const m of mrows.results ?? []) {
    if (opts?.excludeIds?.has(m.id)) continue;
    if (m.round === round) {
      if (m.home_entry_id != null) roundOccupied.add(m.home_entry_id);
      if (m.away_entry_id != null) roundOccupied.add(m.away_entry_id);
    }
    if (m.home_entry_id != null && m.away_entry_id != null) {
      const k = pairKey(m.home_entry_id, m.away_entry_id);
      pairCount.set(k, (pairCount.get(k) ?? 0) + 1);
    }
  }

  for (let i = 0; i < pairs.length; i++) {
    const { home, away } = pairs[i];
    if (!groupOf.has(home) || !groupOf.has(away)) return { index: i, why: "参赛队伍不存在" };
    if (stage.kind === "group") {
      const g1 = groupOf.get(home);
      const g2 = groupOf.get(away);
      if (g1 == null || g1 !== g2) return { index: i, why: "小组赛只能在同组球队之间落场" };
    }
    // 一轮一支队只踢一场
    if (roundOccupied.has(home) || roundOccupied.has(away)) {
      return { index: i, why: "本轮已有其中一支球队的比赛" };
    }
    const pk = pairKey(home, away);
    if ((pairCount.get(pk) ?? 0) + (opts?.extraPairs?.get(pk) ?? 0) >= loops) {
      return { index: i, why: loops === 1 ? "两队在本阶段已交手过" : "两队交手次数已达上限（双循环）" };
    }
  }
  return null;
}

app.post("/:id/stages/:stageId/matches", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const body = await c.req.json().catch(() => null as null);
  const round = Number(body?.round);
  const homeEntryId = Number(body?.homeEntryId);
  const awayEntryId = Number(body?.awayEntryId);
  if (!Number.isInteger(round) || round < 1) {
    return fail(c, 400, "轮次必须是正整数");
  }
  if (!Number.isInteger(homeEntryId) || !Number.isInteger(awayEntryId)) {
    return fail(c, 400, "请选择主队和客队");
  }
  if (homeEntryId === awayEntryId) {
    return fail(c, 400, "主客队不能是同一支队伍");
  }

  let stage: StageRow;
  try {
    ({ stage } = await loadStage(c.env.DB, tid, stageId));
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  const bad = await guardMatches(c.env.DB, tid, stage, round, [{ home: homeEntryId, away: awayEntryId }]);
  if (bad) {
    const conflict = bad.why.includes("本轮") || bad.why.includes("交手");
    return fail(c, conflict ? 409 : 400, bad.why);
  }

  const r = await c.env.DB.prepare(
    `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, status)
     VALUES (?, ?, (SELECT COALESCE(MAX(slot), 0) + 1 FROM match WHERE stage_id = ? AND round = ?), ?, ?, 'pending')`
  )
    .bind(stageId, round, stageId, round, homeEntryId, awayEntryId)
    .run();
  const matchId = Number(r.meta.last_row_id);
  // 伤停触发（§9.1 #4）：新增场次可能落进自动登记窗口，写入后入队 matches scan（T6b1）
  await enqueueInjuryScanAfterWrite(c.env, {
    scope: "matches",
    scopeKey: `m:${matchId}`,
    generation: 0,
    trigger: "schedule_add",
    actorUserId: c.get("user")?.id ?? null,
    stageId,
    matchIds: [matchId],
    readModelQueries: [`rebuild=toplists&tid=${tid}`],
  });
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ id: r.meta.last_row_id }, 201);
});

// 批量落场：一次提交多场（前端手动排赛攒批），逐场守卫 + 批次内互查，
// 全部通过才落库；任何一场不过整批拒绝并报出场次
app.post("/:id/stages/:stageId/matches/bulk", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const body = await c.req
    .json<{ round?: unknown; pairs?: Array<{ homeEntryId?: unknown; awayEntryId?: unknown }> }>()
    .catch(() => null);
  const round = Number(body?.round);
  const pairs = body?.pairs;
  if (!Number.isInteger(round) || round < 1) {
    return fail(c, 400, "轮次必须是正整数");
  }
  if (!Array.isArray(pairs) || pairs.length < 2 || pairs.length > 24) {
    return fail(c, 400, "一次提交 2 到 24 场比赛");
  }

  let stage: StageRow;
  try {
    ({ stage } = await loadStage(c.env.DB, tid, stageId));
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }

  // 先做基本校验 + 批次内互斥（一队在本批只能出现一场）
  const clean: Array<{ home: number; away: number }> = [];
  const seen = new Map<number, number>();
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i] ?? {};
    const home = Number(p.homeEntryId);
    const away = Number(p.awayEntryId);
    if (!Number.isInteger(home) || !Number.isInteger(away)) {
      return fail(c, 400, `第 ${i + 1} 场：请选择主队和客队`);
    }
    if (home === away) {
      return fail(c, 400, `第 ${i + 1} 场：主客队不能是同一支队伍`);
    }
    for (const id of [home, away]) {
      const prev = seen.get(id);
      if (prev !== undefined) {
        return fail(c, 400, `第 ${i + 1} 场：该队已在本批第 ${prev} 场出场`);
      }
    }
    clean.push({ home, away });
    seen.set(home, i + 1);
    seen.set(away, i + 1);
  }

  // 整批守卫（v5.0.2：一次批量化查询覆盖全部场次，不再逐场 4 条串行）；任一不过整批拒并报出场次
  const bad = await guardMatches(c.env.DB, tid, stage, round, clean);
  if (bad) return fail(c, 400, `第 ${bad.index + 1} 场：${bad.why}`);

  const mx = await c.env.DB.prepare(
    "SELECT COALESCE(MAX(slot), 0) AS m FROM match WHERE stage_id = ? AND round = ?"
  )
    .bind(stageId, round)
    .first<{ m: number }>();
  let slot = (mx?.m ?? 0) + 1;
  const stmts = clean.map((p) =>
    c.env.DB.prepare(
      `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`
    ).bind(stageId, round, slot++, p.home, p.away)
  );
  await c.env.DB.batch(stmts);
  // 伤停触发（§9.1 #5）：整批新增后入队该阶段 scan（T6b1）
  await enqueueInjuryScanAfterWrite(c.env, {
    scope: "stage",
    scopeKey: String(stageId),
    generation: 0,
    trigger: "schedule_bulk",
    actorUserId: c.get("user")?.id ?? null,
    stageId,
    readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
  });
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ ok: true, created: clean.length, round });
});

// 跨轮整批保存（v5.4.0，小组/循环赛草稿态用）：一次提交新增 + 待删，一个 db.batch 原子落库。
// 总量上限 96 条压在 D1 单批语句数实践线以内；pending 增删不影响积分，无需重算。
app.put("/:id/stages/:stageId/matches/batch", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  const body = await c.req.json().catch(() => null as null);
  const rawAdds = Array.isArray(body?.adds) ? body.adds : null;
  const rawDels = Array.isArray(body?.deleteIds) ? body.deleteIds : null;
  if (!rawAdds || !rawDels) return fail(c, 400, "请提供 adds 与 deleteIds 数组");
  if (rawAdds.length === 0 && rawDels.length === 0) return fail(c, 400, "没有要保存的改动");
  if (rawAdds.length > 64 || rawDels.length > 32 || rawAdds.length + rawDels.length > 96) {
    return fail(c, 400, "一次最多保存 96 条改动（新增 64 场 + 删除 32 场），请分批保存");
  }
  type BatchAdd = { round: number; home: number; away: number; index: number };
  const adds: BatchAdd[] = [];
  for (let i = 0; i < rawAdds.length; i++) {
    const a = rawAdds[i] ?? {};
    const round = Number(a.round);
    const home = Number(a.homeEntryId);
    const away = Number(a.awayEntryId);
    if (!Number.isInteger(round) || round < 1) return fail(c, 400, `第 ${i + 1} 场：轮次必须是正整数`);
    if (!Number.isInteger(home) || !Number.isInteger(away) || home < 1 || away < 1) {
      return fail(c, 400, `第 ${i + 1} 场：请选择主队和客队`);
    }
    if (home === away) return fail(c, 400, `第 ${i + 1} 场：主客队不能是同一支队伍`);
    adds.push({ round, home, away, index: i + 1 });
  }
  const deleteIds: number[] = [];
  for (const v of rawDels) {
    const id = Number(v);
    if (!Number.isInteger(id) || id < 1) return fail(c, 400, "待删除的场次不合法");
    deleteIds.push(id);
  }
  if (new Set(deleteIds).size !== deleteIds.length) return fail(c, 400, "待删除的场次有重复");

  let stage: StageRow;
  try {
    ({ stage } = await loadStage(c.env.DB, tid, stageId));
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
  if (isKnockoutKind(stage.kind)) {
    return fail(
      c,
      400,
      stage.kind === "qualifier"
        ? "资格赛请在赛程页用落位/清空"
        : "淘汰赛请在赛程页增删场次"
    );
  }

  // 待删行先验明正身：必须在本阶段且未开打（删了才允许同批重排/释放占用）
  const excludeIds = new Set(deleteIds);
  if (deleteIds.length > 0) {
    const drows = await c.env.DB.prepare(
      `SELECT id, status FROM match WHERE stage_id = ? AND id IN (${deleteIds.map(() => "?").join(",")})`
    )
      .bind(stageId, ...deleteIds)
      .all<{ id: number; status: string }>();
    const byId = new Map((drows.results ?? []).map((r) => [r.id, r]));
    for (const id of deleteIds) {
      const row = byId.get(id);
      if (!row) return fail(c, 400, `要删除的比赛 #${id} 不在该阶段`);
      if (row.status !== "pending") return fail(c, 409, "只有未开打的比赛可以删除");
    }
  }

  // 批内互斥按轮分桶（同轮一队一场）；extraPairs 汇总全批同对配对数，交给守卫补进交手判定
  const byRound = new Map<number, BatchAdd[]>();
  const seenByRound = new Map<number, Map<number, number>>();
  const extraPairs = new Map<string, number>();
  const pairKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);
  for (const a of adds) {
    let seen = seenByRound.get(a.round);
    if (!seen) {
      seen = new Map();
      seenByRound.set(a.round, seen);
    }
    for (const id of [a.home, a.away]) {
      const prev = seen.get(id);
      if (prev !== undefined) return fail(c, 400, `第 ${a.index} 场：该队已在本批第 ${prev} 场出场`);
    }
    seen.set(a.home, a.index);
    seen.set(a.away, a.index);
    const bucket = byRound.get(a.round) ?? [];
    bucket.push(a);
    byRound.set(a.round, bucket);
    const k = pairKey(a.home, a.away);
    extraPairs.set(k, (extraPairs.get(k) ?? 0) + 1);
  }
  for (const [round, bucket] of byRound) {
    // 扣掉本桶自身的配对计数：同桶同对已被互斥挡下，剩余计数来自其它轮次的同批场次——
    // 不减的话 loops=1 时任何新增都会自拒
    const extra = new Map(extraPairs);
    for (const a of bucket) {
      const k = pairKey(a.home, a.away);
      extra.set(k, (extra.get(k) ?? 1) - 1);
    }
    const bad = await guardMatches(
      c.env.DB,
      tid,
      stage,
      round,
      bucket.map((a) => ({ home: a.home, away: a.away })),
      { extraPairs: extra, excludeIds }
    );
    if (bad) return fail(c, 400, `第 ${bucket[bad.index].index} 场：${bad.why}`);
  }

  // slot 续号：按轮取现存最大 slot（待删行不计），本批内递增
  const allRows = await c.env.DB.prepare("SELECT id, round, slot FROM match WHERE stage_id = ?")
    .bind(stageId)
    .all<{ id: number; round: number; slot: number }>();
  const maxSlot = new Map<number, number>();
  for (const r of allRows.results ?? []) {
    if (excludeIds.has(r.id)) continue;
    maxSlot.set(r.round, Math.max(maxSlot.get(r.round) ?? 0, r.slot));
  }
  const nextSlot = new Map<number, number>();
  const stmts: D1PreparedStatement[] = deleteIds.map((id) =>
    c.env.DB.prepare("DELETE FROM match WHERE id = ? AND stage_id = ?").bind(id, stageId)
  );
  for (const a of adds) {
    const slot = nextSlot.get(a.round) ?? (maxSlot.get(a.round) ?? 0) + 1;
    nextSlot.set(a.round, slot + 1);
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, status)
         VALUES (?, ?, ?, ?, ?, 'pending')`
      ).bind(stageId, a.round, slot, a.home, a.away)
    );
  }
  // 伤停触发（§9.1 #6）：待删行会在同批消失，删除前先快照实体并映射成伤停 id
  const injuryIds = await snapshotInjuryIds(c.env.DB, stageId);
  await c.env.DB.batch(stmts);
  await enqueueInjuryScanAfterWrite(c.env, {
    scope: "stage",
    scopeKey: String(stageId),
    generation: 0,
    trigger: "schedule_bulk",
    actorUserId: c.get("user")?.id ?? null,
    stageId,
    ...(injuryIds.length ? { injuryIds } : {}),
    readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
  });
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ ok: true, created: adds.length, deleted: deleteIds.length });
});

// ---------- 场次查询（全赛事，前端按阶段过滤）与删除 ----------

app.get("/:id/matches", async (c) => {
  const tid = Number(c.req.param("id"));
  type MatchRow = {
    id: number; stage_id: number; round: number; slot: number; leg: number | null;
    home_entry_id: number | null; away_entry_id: number | null;
    home_team_name: string | null; away_team_name: string | null;
    home_logo_key: string | null; away_logo_key: string | null;
    score_home: number | null; score_away: number | null;
    pen_home: number | null; pen_away: number | null;
    status: MatchDTO["status"]; winner_entry_id: number | null; note: string | null;
    walkover_side: string | null;
    tree_no: number | null;
    stage_kind: MatchDTO["stageKind"];
    home_sub: number; away_sub: number;
  };
  const rows = await c.env.DB.prepare(
    `SELECT m.id, m.stage_id, m.round, m.slot, m.leg,
       m.home_entry_id, m.away_entry_id,
       ht.name AS home_team_name, at.name AS away_team_name,
       ht.logo_key AS home_logo_key, at.logo_key AS away_logo_key,
       m.score_home, m.score_away, m.pen_home, m.pen_away,
       m.status, m.winner_entry_id, m.note, m.walkover_side, m.tree_no, s.kind AS stage_kind,
       th.team_id IS NOT NULL AS home_sub, ta.team_id IS NOT NULL AS away_sub
     FROM match m
     JOIN stage s ON s.id = m.stage_id
     LEFT JOIN entry he ON he.id = m.home_entry_id
     LEFT JOIN team ht ON ht.id = he.team_id
     LEFT JOIN entry ae ON ae.id = m.away_entry_id
     LEFT JOIN team at ON at.id = ae.team_id
     LEFT JOIN tactic_submission th ON th.match_id = m.id AND th.team_id = he.team_id
     LEFT JOIN tactic_submission ta ON ta.match_id = m.id AND ta.team_id = ae.team_id
     WHERE s.tournament_id = ?
     ORDER BY s.sort_order, m.round, m.slot, m.leg`
  )
    .bind(tid)
    .all<MatchRow>();
  // live 场的比分以事件实时累计为准（score 列终场确认才落）：一条 GROUP BY 全拿
  // （原逐场一条 N+1）；口径与终场引擎 liveScore 一致——goal/pen_goal 计进球，
  // own_goal 记到对方头上
  const liveIds = (rows.results ?? []).filter((r) => r.status === "live").map((r) => r.id);
  const liveCells = new Map<string, { scored: number; og: number }>();
  if (liveIds.length > 0) {
    const g = await c.env.DB.prepare(
      `SELECT match_id, entry_id,
              SUM(CASE WHEN type IN ('goal', 'pen_goal') THEN 1 ELSE 0 END) AS scored,
              SUM(CASE WHEN type = 'own_goal' THEN 1 ELSE 0 END) AS og
       FROM match_event
       WHERE match_id IN (${liveIds.map(() => "?").join(",")})
       GROUP BY match_id, entry_id`
    )
      .bind(...liveIds)
      .all<{ match_id: number; entry_id: number; scored: number | null; og: number | null }>();
    for (const row of g.results ?? [])
      liveCells.set(`${row.match_id}:${row.entry_id}`, {
        scored: row.scored ?? 0,
        og: row.og ?? 0,
      });
  }
  const liveCell = (mid: number, eid: number | null, oppEid: number | null): number =>
    eid == null
      ? 0
      : (liveCells.get(`${mid}:${eid}`)?.scored ?? 0) +
        (oppEid != null ? (liveCells.get(`${mid}:${oppEid}`)?.og ?? 0) : 0);
  const matches: MatchDTO[] = (rows.results ?? []).map((r) => ({
    id: r.id,
    stageId: r.stage_id,
    round: r.round,
    slot: r.slot,
    leg: r.leg,
    homeEntryId: r.home_entry_id,
    awayEntryId: r.away_entry_id,
    homeTeamName: r.home_team_name,
    awayTeamName: r.away_team_name,
    homeLogoUrl: mediaUrl(r.home_logo_key),
    awayLogoUrl: mediaUrl(r.away_logo_key),
    scoreHome:
      r.status === "live"
        ? liveCell(r.id, r.home_entry_id, r.away_entry_id)
        : r.score_home,
    scoreAway:
      r.status === "live"
        ? liveCell(r.id, r.away_entry_id, r.home_entry_id)
        : r.score_away,
    penHome: r.pen_home,
    penAway: r.pen_away,
    status: r.status,
    winnerEntryId: r.winner_entry_id,
    note: r.note,
    walkoverSide: (r.walkover_side || null) as MatchDTO["walkoverSide"],
    treeNo: r.tree_no,
    stageKind: r.stage_kind,
    homeLineupSubmitted: r.home_sub === 1,
    awayLineupSubmitted: r.away_sub === 1,
  }));
  // 出线标记：淘汰赛阶段按配置（跨组模板/取人区间）解析来源阶段名次，best-effort 解不出就不下发
  const elimStages = await c.env.DB.prepare(
    "SELECT id, config_json FROM stage WHERE tournament_id = ? AND kind = 'elim' ORDER BY sort_order"
  )
    .bind(tid)
    .all<{ id: number; config_json: string | null }>();
  const qualifiers: Record<string, number[]> = {};
  for (const st of elimStages.results ?? []) {
    const ctx = await loadQualifierContext(c.env.DB, tid, st.id, st.config_json);
    const ids = resolveQualifiers(JSON.parse(st.config_json || "{}"), ctx.rows);
    if (ids.length > 0) qualifiers[String(st.id)] = ids;
  }
  return c.json({ matches, qualifiers });
});

app.delete("/:id/matches/:matchId", async (c) => {
  const tid = Number(c.req.param("id"));
  const matchId = Number(c.req.param("matchId"));
  const m = await c.env.DB.prepare(
    `SELECT m.id, m.status, m.stage_id, s.kind AS stage_kind FROM match m JOIN stage s ON s.id = m.stage_id
     WHERE m.id = ? AND s.tournament_id = ?`
  )
    .bind(matchId, tid)
    .first<{ id: number; status: MatchDTO["status"]; stage_id: number; stage_kind: string }>();
  if (!m) return fail(c, 404, "比赛不存在");
  // 淘汰赛的场次行只能整段在赛程页增删：单删两回合中的一条 leg 行会让总比分算不出、对手席位永不填充
  if (m.stage_kind === "elim") return fail(c, 400, "淘汰赛请在赛程页增删场次");
  if (m.stage_kind === "qualifier") return fail(c, 400, "资格赛请在赛程页增删场次");
  if (m.status !== "pending") {
    return fail(c, 409, "只有未开打的比赛可以删除");
  }
  // 伤停触发（§9.1 #7）：删除前快照该队/该赛季并映射成伤停 id（删掉的场次可能还在窗口里）。
  // 提交后入队 matches scan（T6b1）：单场删掉后 matchId 已解析不出球队，必须靠快照 id。
  const injuryIds = await snapshotInjuryIds(c.env.DB, m.stage_id);
  await writeAndRebuild(c.env.DB, tid, m.stage_id, "delete_match", [
    c.env.DB.prepare("DELETE FROM match WHERE id = ?").bind(matchId),
  ]);
  await enqueueInjuryScanAfterWrite(c.env, {
    scope: "matches",
    scopeKey: `m:${matchId}`,
    generation: 0,
    trigger: "schedule_delete",
    actorUserId: c.get("user")?.id ?? null,
    stageId: m.stage_id,
    matchIds: [matchId],
    ...(injuryIds.length ? { injuryIds } : {}),
    readModelQueries: [`rebuild=toplists&tid=${tid}`],
  });
  await enqueueFeedRebuild(c.env, tid);
  return c.json({ ok: true });
});

// ---------- 名次取人 ----------

type SourceStageRow = {
  id: number;
  name: string | null;
  kind: string;
  sort_order: number;
};

type TargetMatchRow = {
  status: string;
  kickoff_week: number | null;
  kickoff_day: number | null;
  kickoff_time: string | null;
  kickoff_override: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
};

type TargetState = {
  rows: TargetMatchRow[];
  hasNonPending: boolean;
  scheduled: boolean;
  rebuildable: boolean;
  sameSet(poolIds: Set<number>): boolean;
};

// 取人来源阶段：fromStage 指定，或紧邻上一阶段（takeRangePool / describeAutofill /
// buildAutoFillPlan 共用同一口径，避免提示与实际重建判定漂移）
async function resolveRangeSource(
  env: { DB: D1Database },
  tid: number,
  currentSortOrder: number,
  src: { fromStage?: number }
): Promise<SourceStageRow | null> {
  if (src.fromStage) {
    return await env.DB.prepare(
      "SELECT id, name, kind, sort_order FROM stage WHERE id = ? AND tournament_id = ? AND sort_order < ?"
    )
      .bind(src.fromStage, tid, currentSortOrder)
      .first<SourceStageRow>();
  }
  return await env.DB.prepare(
    `SELECT id, name, kind, sort_order FROM stage
     WHERE tournament_id = ? AND sort_order < ?
     ORDER BY sort_order DESC LIMIT 1`
  )
    .bind(tid, currentSortOrder)
    .first<SourceStageRow>();
}

// 目标阶段现状：describeAutofill 的提示与 buildAutoFillPlan 的重建守卫共用同一判定
async function readTargetState(
  env: { DB: D1Database },
  stageId: number
): Promise<TargetState> {
  const rows =
    (
      await env.DB.prepare(
        `SELECT status, kickoff_week, kickoff_day, kickoff_time, kickoff_override,
                home_entry_id, away_entry_id
         FROM match WHERE stage_id = ?`
      )
        .bind(stageId)
        .all<TargetMatchRow>()
    ).results ?? [];
  const currentIds = new Set<number>();
  for (const r of rows) {
    if (r.home_entry_id != null) currentIds.add(r.home_entry_id);
    if (r.away_entry_id != null) currentIds.add(r.away_entry_id);
  }
  return {
    rows,
    hasNonPending: rows.some((r) => r.status !== "pending"),
    scheduled: rows.some(
      (r) =>
        r.kickoff_week != null ||
        r.kickoff_day != null ||
        r.kickoff_time != null ||
        (r.kickoff_override ?? 0) !== 0
    ),
    rebuildable: rows.every(
      (r) =>
        r.status === "pending" &&
        r.kickoff_week == null &&
        r.kickoff_day == null &&
        r.kickoff_time == null &&
        (r.kickoff_override ?? 0) === 0
    ),
    sameSet(poolIds) {
      return (
        currentIds.size === poolIds.size &&
        [...currentIds].every((id) => poolIds.has(id))
      );
    },
  };
}

// 名次区间取人：从来源阶段（source.fromStage 指定，缺省 = 上一阶段）的积分榜取
// 第 from..to 名（含端点）。排名读权威 standing 表（含扣分与相互战绩），与积分榜页同序。
// 返回按名次排列的 EntryRow[]，pool 内 seed = 名次（区间内第 1 名 → seed 1）。
export async function takeRangePool(
  env: { DB: D1Database },
  tid: number,
  stageId: number,
  src: { take?: number; from?: number; to?: number; fromStage?: number }
): Promise<EntryRow[]> {
  const cur = await env.DB.prepare("SELECT sort_order FROM stage WHERE id = ?")
    .bind(stageId)
    .first<{ sort_order: number }>();
  if (!cur) throw new HttpError(404, "阶段不存在");

  const srcStage = await resolveRangeSource(env, tid, cur.sort_order, src);
  if (!srcStage) {
    throw new HttpError(
      400,
      src.fromStage
        ? "取人来源阶段不存在"
        : "该阶段是第一阶段，不能配置取人规则"
    );
  }
  if (srcStage.kind === "elim") {
    throw new HttpError(400, "取人来源不能是淘汰赛阶段（淘汰赛没有名次）");
  }
  const st = await env.DB.prepare(
    "SELECT status, COUNT(*) AS n FROM match WHERE stage_id = ? GROUP BY status"
  )
    .bind(srcStage.id)
    .all<{ status: string; n: number }>();
  const byStatus = new Map((st.results ?? []).map((r) => [r.status, r.n]));
  if ((byStatus.get("pending") ?? 0) + (byStatus.get("live") ?? 0) > 0 || !byStatus.get("finished")) {
    throw new HttpError(400, "取人来源阶段尚未全部完赛，还不能按名次取人生成");
  }

  const from = src.from ?? 1;
  const to = src.to ?? src.take ?? from;
  const chain = await getTiebreakers(env.DB, tid);
  const ranked = await readStandings(env.DB, srcStage.id, chain);
  // 跨组取人顺序与占位/出线标记同源（qualifierSource.sortSourceStandings）：
  // 组内名次优先（所有小组第一先进），同名次内按 积分 → 同分链 → 种子位兜底。
  sortSourceStandings(ranked, srcStage.kind, chain);
  if (ranked.length === 0) {
    throw new HttpError(400, "来源阶段还没有积分榜数据，先生成并完赛它的赛程");
  }
  if (from < 1 || to < from) {
    throw new HttpError(400, "名次区间不合法");
  }
  if (to > ranked.length) {
    throw new HttpError(
      400,
      `来源阶段共 ${ranked.length} 支队，取不到第 ${from} 到第 ${to} 名`
    );
  }
  return ranked.slice(from - 1, to).map((r, i) => ({
    id: r.entryId,
    seed: i + 1,
    group_id: r.groupId,
  }));
}

// 赛程页读路径提示：描述该阶段的名次取人是否就绪，只读不写（不调用 buildAutoFillPlan）。
// null = 没有取人规则、目标名册已与来源一致，或目标阶段是淘汰赛，不需要提示。
// 提示类型与批量版 describeAutofills 共用，保持原导出名不变。
export type { AutofillHint, AutofillHintState } from "../../lib/autofillHints";

export async function describeAutofill(
  env: { DB: D1Database },
  tid: number,
  stageId: number
): Promise<AutofillHint | null> {
  const stage = await env.DB.prepare(
    "SELECT id, name, kind, sort_order, config_json FROM stage WHERE id = ? AND tournament_id = ?"
  )
    .bind(stageId, tid)
    .first<{
      id: number;
      name: string | null;
      kind: string;
      sort_order: number;
      config_json: string | null;
    }>();
  if (!stage) return null;
  // 淘汰赛由手动落位驱动，没有「自动生成赛程」动作，不提示
  if (stage.kind === "elim") return null;

  const cfg = parseStageConfigJson(stage.config_json) as {
    source?: { take?: number; from?: number; to?: number; fromStage?: number };
  };
  const srcCfg = cfg.source;
  if (!srcCfg || (srcCfg.from == null && srcCfg.take == null)) return null;

  const src = await resolveRangeSource(env, tid, stage.sort_order, srcCfg);
  if (!src) {
    return {
      state: "blocked",
      message: srcCfg.fromStage
        ? "取人来源阶段不存在"
        : "该阶段是第一阶段，不能配置取人规则",
    };
  }
  if (src.kind === "elim") {
    return { state: "blocked", message: "取人来源不能是淘汰赛阶段（淘汰赛没有名次）" };
  }

  const st = await env.DB.prepare(
    "SELECT status, COUNT(*) AS n FROM match WHERE stage_id = ? GROUP BY status"
  )
    .bind(src.id)
    .all<{ status: string; n: number }>();
  const byStatus = new Map((st.results ?? []).map((r) => [r.status, r.n]));
  let total = 0;
  for (const n of byStatus.values()) total += n;
  if (total === 0) return { state: "blocked", message: "来源阶段还没有赛程" };
  const finished = byStatus.get("finished") ?? 0;
  const remaining = total - finished;
  if (remaining > 0) {
    return {
      state: "waiting",
      message: `待「${src.name || "来源阶段"}」收官（还差 ${remaining} 场）`,
    };
  }

  let pool: EntryRow[];
  try {
    pool = await takeRangePool(env, tid, stageId, srcCfg);
  } catch (e) {
    // 取人区间/积分榜问题原样带给页面；基础设施错误不暴露给用户
    if (e instanceof HttpError) {
      return { state: "blocked", message: e.message };
    }
    console.error("describeAutofill: takeRangePool failed", e);
    return { state: "blocked", message: "取人失败，请稍后重试" };
  }
  if (pool.length < 2) {
    return { state: "blocked", message: "来源阶段可取队伍不足 2 支，无法生成赛程" };
  }

  const target = await readTargetState(env, stageId);
  if (target.rows.length === 0) {
    return {
      state: "ready",
      message: `来源已收官，可取 ${pool.length} 队，点「自动生成赛程」`,
    };
  }
  const poolIds = new Set(pool.map((e) => e.id));
  if (target.sameSet(poolIds)) return null;
  return target.rebuildable
    ? { state: "stale", message: "来源赛果已变，名册待重建" }
    : { state: "stale", message: "来源赛果已变，但已有开打/已排期场次，需手动重算" };
}

// ---------- 收官自动晋级 ----------
// 某阶段全部完赛时，扫描其后所有阶段：凡"生效取人来源"正是刚完赛这一阶段的
// （fromStage 指定，或默认取紧邻上一阶段），就按其名次区间规则生成首轮赛程。
// 并列下游（如第 1-4 名进 B、第 5-8 名进 C，都取自 A）会在 A 收官时同时处理；
// 已有 pending 未排期场次的下游按新名册清空重建。cross 模板不走名次取人，不在此路径。
// 返回计划：stmts 是待执行的写入（INSERT，重建时含 DELETE；调用方并入自己的 batch），filled/skipped 描述每个
// 下游阶段的处理结果。构建过程只读不写；取人失败的守卫原样记进 skipped.message。
export async function buildAutoFillPlan(
  env: { DB: D1Database },
  tid: number,
  prevStageId: number,
  // finish autofill phase 传入预算代理：本函数所有读写都必须走 db，才能计入 28 条预算。
  // 旧调用方不传，默认 env.DB，行为不变。
  db: D1Database = env.DB
): Promise<AutoFillPlan> {
  const prev = await db.prepare(
    "SELECT id, kind, sort_order FROM stage WHERE id = ? AND tournament_id = ?"
  )
    .bind(prevStageId, tid)
    .first<{ id: number; kind: string; sort_order: number }>();
  if (!prev) return { stmts: [], filled: [], skipped: [] };

  const stages = (
    await db.prepare(
      "SELECT id, kind, sort_order, config_json FROM stage WHERE tournament_id = ? ORDER BY sort_order"
    )
      .bind(tid)
      .all<StageRow>()
  ).results ?? [];

  const immediatePrevOf = (sortOrder: number) =>
    [...stages]
      .filter((s) => s.sort_order < sortOrder)
      .sort((a, b) => b.sort_order - a.sort_order)[0] ?? null;

  // 来源未完赛计数：候选的来源必须是 prev 这一阶段，故单槽记忆化即可；
  // 并行下游（同一来源、k 个候选）只查一次，不再让 k 放大成全表扫描。
  let unfinishedCount: number | null = null;
  const countUnfinished = async (stageId: number) => {
    const row = await db.prepare(
      "SELECT COUNT(*) AS n FROM match WHERE stage_id = ? AND status != 'finished'"
    )
      .bind(stageId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  };

  const stmts: D1PreparedStatement[] = [];
  const filled: AutoFillPlan["filled"] = [];
  const skipped: AutoFillPlan["skipped"] = [];
  const skip = (stageId: number, reason: AutoFillSkipReason, message: string) => {
    skipped.push({ stageId, reason, message });
  };

  for (const next of stages) {
    if (next.sort_order <= prev.sort_order) continue;

    const cfg = parseStageConfigJson(next.config_json) as {
      loops?: number;
      source?: { take?: number; from?: number; to?: number; fromStage?: number; cross?: string[] };
    };
    const slotOf = new Map<number, number>(); // RR 计划无 slot，按轮内自增
    const pushPlan = (
      matches: Array<{ round: number; slot?: number; home: number | null; away: number | null }>,
      pool: EntryRow[]
    ) => {
      for (const pm of matches) {
        const slot = pm.slot ?? (slotOf.get(pm.round) ?? 0) + 1;
        slotOf.set(pm.round, slot);
        const home = pm.home !== null && pm.home <= pool.length ? pool[pm.home - 1].id : null;
        const away = pm.away !== null && pm.away <= pool.length ? pool[pm.away - 1].id : null;
        stmts.push(
          db.prepare(
            `INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(next.id, pm.round, slot, null, home, away, null, null)
        );
      }
    };

    const take = cfg.source?.take;
    const hasRange = cfg.source?.from != null;
    if (!take && !hasRange) {
      skip(
        next.id,
        "no_source",
        cfg.source?.cross ? "该阶段使用 cross 模板，不走名次取人" : "未配置取人规则"
      );
      continue;
    }
    // 来源阶段：fromStage 指定，或默认紧邻上一阶段；必须是刚完赛的 prev 才由本次触发
    const srcStage = cfg.source?.fromStage
      ? await resolveRangeSource({ DB: db }, tid, next.sort_order, cfg.source)
      : immediatePrevOf(next.sort_order);
    if (!srcStage) {
      skip(next.id, "not_trigger", "取人来源阶段不存在或不在本阶段之前");
      continue;
    }
    if (srcStage.id !== prev.id) {
      skip(next.id, "not_trigger", "取人来源不是本次刚收官的阶段");
      continue;
    }
    // 淘汰赛无名次可取；手动生成按钮会给明确报错
    if (srcStage.kind === "elim") {
      skip(next.id, "source_elim", "取人来源是淘汰赛阶段，没有名次可取");
      continue;
    }
    // 来源阶段必须全部完赛（fromStage 指向更早阶段时额外校验）；
    // 计数惰性计算并记忆化，同一来源的并行下游共用一次查询
    const remaining = (unfinishedCount ??= await countUnfinished(srcStage.id));
    if (remaining !== 0) {
      skip(next.id, "source_unfinished", `来源阶段还剩 ${remaining} 场未完成`);
      continue;
    }
    // 淘汰赛不再自动生成：首轮在赛程页点选落位，后续轮由晋级器填充
    if (next.kind === "elim") {
      skip(next.id, "target_elim", "目标阶段是淘汰赛，需手动落位首轮");
      continue;
    }
    let pool: EntryRow[];
    try {
      pool = await takeRangePool({ DB: db }, tid, next.id, cfg.source!);
    } catch (e) {
      // 预算超限是 phase 级终态，不是单个候选的取人错误：必须向上抛，
      // 由 finish runner 转成 terminal failed（不能吞成 source_error 继续跑）
      if (e instanceof DbQueryBudgetExceeded) throw e;
      // 捕获面是 takeRangePool 的全部抛错：区间越界、缺积分榜归 source_error，
      // 一个候选失败不能挡住同批其他下游；非 HttpError（D1/TypeError 等基础设施错误）
      // 同时打日志，否则只留在计划里、缺账时无迹可查
      if (!(e instanceof HttpError)) {
        console.error("buildAutoFillPlan: takeRangePool failed", next.id, e);
      }
      skip(next.id, "source_error", e instanceof Error ? e.message : String(e));
      continue;
    }
    if (pool.length < 2) {
      skip(next.id, "pool_too_small", "取到的队伍不足 2 支，无法生成赛程");
      continue;
    }

    // 目标阶段已有场次：只有「全部 pending 且未排期」才允许按新名册清空重建。
    // 开打/完赛或已排期一律不碰场次——改判不能冲掉赛程日历（spec §4.4）。
    const target = await readTargetState({ DB: db }, next.id);
    let replaced = false;
    if (target.rows.length > 0) {
      if (target.hasNonPending) {
        skip(next.id, "target_started", "目标阶段已有开打或完赛的场次，不自动重建");
        continue;
      }
      if (target.scheduled) {
        skip(next.id, "target_scheduled", "目标阶段已有排期，不自动重建");
        continue;
      }
      // 名次变了但参赛集合没变：保留原场次，不重复洗牌
      if (target.sameSet(new Set(pool.map((e) => e.id)))) {
        skip(next.id, "already_current", "目标阶段参赛队伍与取人结果一致，无需重建");
        continue;
      }
      stmts.push(db.prepare("DELETE FROM match WHERE stage_id = ?").bind(next.id));
      replaced = true;
    }

    // 自动回填跑在报分同步链路上：显式小预算 + 确定性 seed，不跑 15s 搜索；
    // write-anyway 语义与现状一致（忽略 balanced，单组/整体 unbalanced 照常写入）
    const sched = roundRobinSchedule(pool.length, cfg.loops === 2 ? 2 : 1, {
      mode: "asymmetric",
      seed: hash32(next.id, []),
      budgetMs: GROUP_BUDGET_MS,
    });
    const mixed = shuffle(pool);
    // roundRobinSchedule 的 home/away 是 0-based 队号，+1 对齐 pushPlan 的 1-based 种子位
    pushPlan(
      sched.matches.map((m) => ({ round: m.round, home: m.home + 1, away: m.away + 1 })),
      mixed
    );
    filled.push({ stageId: next.id, poolSize: pool.length, replaced });
  }
  return { stmts, filled, skipped };
}

app.delete("/:id/stages/:stageId/matches", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    const { stage, started } = await loadStage(c.env.DB, tid, stageId);
    if (started > 0) {
      return fail(c, 409, "该阶段已有开打或完赛的场次，不能一键清除");
    }
    const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = ?")
      .bind(stage.id)
      .first<{ n: number }>();
    if ((n?.n ?? 0) === 0) return c.json({ ok: true, deleted: 0 });
    // 伤停触发（§9.1 #8）：清空阶段前快照实体并映射成伤停 id，提交后入队 scan（T6b1）
    const injuryIds = await snapshotInjuryIds(c.env.DB, stage.id);
    await writeAndRebuild(c.env.DB, tid, stage.id, "delete_stage", [
      c.env.DB.prepare("DELETE FROM match WHERE stage_id = ?").bind(stage.id),
    ]);
    await enqueueInjuryScanAfterWrite(c.env, {
      scope: "stage",
      scopeKey: String(stage.id),
      generation: 0,
      trigger: "schedule_clear",
      actorUserId: c.get("user")?.id ?? null,
      stageId: stage.id,
      ...(injuryIds.length ? { injuryIds } : {}),
      readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
    });
    await enqueueFeedRebuild(c.env, tid);
    return c.json({ ok: true });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// 补全双循环：以第一循环（前 k 轮，偶数队 k=n-1、奇数队 k=n）为镜像源生成第二循环，
// 主客对调、轮次对称翻转（第 m 轮 → 第 2k+1-m 轮）。只接受第一循环完整（各队互赛
// 恰好一场）的阶段；第二循环已有 live/finished 时拒绝覆盖，pending 的直接清掉重排。
app.post("/:id/stages/:stageId/complete-double", async (c) => {
  const tid = Number(c.req.param("id"));
  const stageId = Number(c.req.param("stageId"));
  try {
    const { stage } = await loadStage(c.env.DB, tid, stageId);
    if (stage.kind !== "round_robin") {
      return fail(c, 400, "补全双循环只适用于循环赛阶段");
    }
    // 活跃 generate job 期间拒绝补全：避免与任务互相删写（spec §6.2）
    if (await findActiveScheduleJob(c.env.DB, stageId)) {
      return fail(c, 409, ACTIVE_JOB_GUARD);
    }
    const rows = await c.env.DB.prepare(
      `SELECT id, round, slot, home_entry_id, away_entry_id, status,
              kickoff_week, kickoff_day, kickoff_time
       FROM match WHERE stage_id = ? ORDER BY round, slot`
    )
      .bind(stage.id)
      .all<{
        id: number;
        round: number;
        slot: number;
        home_entry_id: number | null;
        away_entry_id: number | null;
        status: string;
        kickoff_week: number | null;
        kickoff_day: number | null;
        kickoff_time: string | null;
      }>();
    const all = rows.results ?? [];

    const teamSet = new Set<number>();
    for (const m of all) {
      if (m.home_entry_id != null) teamSet.add(m.home_entry_id);
      if (m.away_entry_id != null) teamSet.add(m.away_entry_id);
    }
    const n = teamSet.size;
    if (n < 2) return fail(c, 400, "阶段里还没有比赛，先生成赛程再补全双循环");

    const k = n % 2 === 0 ? n - 1 : n;
    const maxRound = all.reduce((mx, m) => Math.max(mx, m.round), 0);
    if (maxRound < k) {
      return fail(c, 400, `第一循环不完整：至少需要 ${k} 轮，当前只有 ${maxRound} 轮`);
    }

    const pairKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`);
    const first: typeof all = [];
    const seen = new Set<string>();
    for (const m of all) {
      if (m.round > k) break;
      if (m.home_entry_id == null || m.away_entry_id == null) continue;
      const key = pairKey(m.home_entry_id, m.away_entry_id);
      if (seen.has(key)) {
        return fail(c, 400, "第一循环存在重复交手，无法生成第二循环");
      }
      seen.add(key);
      first.push(m);
    }
    const expect = (n * (n - 1)) / 2;
    if (seen.size !== expect) {
      return fail(
        c,
        400,
        `第一循环不完整：${n} 支队单循环应有 ${expect} 场互赛，当前只有 ${seen.size} 场`
      );
    }

    const second = all.filter((m) => m.round > k);
    if (second.some((m) => m.status === "live" || m.status === "finished")) {
      return fail(c, 409, "第二循环已有开打或完赛的场次，不能覆盖重排");
    }

    // —— 双模式同步改写（spec §5.6/§5.7/§7.2）：不做三连/一主一客约束判定，不返回 balanced/violations
    const body = (await c.req.json().catch(() => ({}))) as { mode?: string; seed?: number };
    const cfg = (JSON.parse(stage.config_json || "{}") ?? {}) as { secondLoopMode?: string };
    const mode = normMode(body.mode) ?? normMode(cfg.secondLoopMode) ?? "asymmetric";

    let order: number[];
    let seed: number | null;
    if (mode === "mirror") {
      // 正向镜像：第二循环 round = k + m.round，轮序恒等（spec §5.6）
      order = Array.from({ length: k }, (_, i) => i);
      seed = null;
    } else {
      // 不带 seed → 由第一循环场次序列派生稳定 seed：同批场次幂等，重提交同 order（spec §5.7 第 2 步）
      seed =
        typeof body.seed === "number"
          ? body.seed >>> 0
          : hash32(
              stage.id,
              first.map((m) => ({ round: m.round, slot: m.slot, home: m.home_entry_id!, away: m.away_entry_id! }))
            );
      order = completeDoubleOrder(k, { seed }).order;
    }

    // 被删第二循环里带开球标注（0031 的 kickoff_* 三列任一非空）的条数
    const kickoffCleared = second.filter(
      (m) => m.kickoff_week != null || m.kickoff_day != null || m.kickoff_time != null
    ).length;
    const warnings: string[] = [];
    if (kickoffCleared > 0) {
      warnings.push(`已清空 ${kickoffCleared} 场已排的开球时间，需重新排期`);
    }
    if (k <= 1) {
      warnings.push("队数过少，无非对称空间");
    }

    const secondRoundOf = (m: { round: number }): number =>
      mode === "mirror" ? m.round + k : k + order[m.round - 1] + 1;

    const stmts: D1PreparedStatement[] = second.map((m) =>
      c.env.DB.prepare("DELETE FROM match WHERE id = ?").bind(m.id)
    );
    const insertStmt =
      "INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note) VALUES (?, ?, ?, NULL, ?, ?, 'pending', NULL, NULL)";
    for (const m of first) {
      stmts.push(
        c.env.DB.prepare(insertStmt).bind(
          stage.id,
          secondRoundOf(m),
          m.slot,
          m.away_entry_id,
          m.home_entry_id
        )
      );
    }
    // 伤停触发（§9.1 #9）：删除第二循环前快照实体并映射成伤停 id，提交后入队 scan（T6b1）
    const injuryIds = await snapshotInjuryIds(c.env.DB, stage.id);
    if (stmts.length > 0) await c.env.DB.batch(stmts);
    await enqueueInjuryScanAfterWrite(c.env, {
      scope: "stage",
      scopeKey: String(stage.id),
      generation: 0,
      trigger: "complete_double",
      actorUserId: c.get("user")?.id ?? null,
      stageId: stage.id,
      ...(injuryIds.length ? { injuryIds } : {}),
      readModelQueries: [`rebuild=toplists,stats&tid=${tid}`],
    });
    await enqueueFeedRebuild(c.env, tid);
    return c.json({
      ok: true,
      created: first.length,
      deleted: second.length,
      mode,
      order,
      seed,
      kickoffCleared,
      warnings,
    });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

export default app;
