// 赛历窗口（round_window）的写入口径：校验、阶段映射重算、排期占用判定。
//
// 赛历编辑器（赛季页抽屉）与旧窗口接口共用这一份守卫，避免「哪里能改、哪里算占用」
// 在 UI、路由、求解器之间漂移：
//   - 校验只管窗口自身的值域；赛季状态 / 窗口锁定 / 已排期由路由按 §6.4 的顺序另判。
//   - 映射统一走 kickoffCalendar.stageWindowMappingSql，键口径与 0039 回填一致。
//   - 「已占用」= 有排期版本引用（schedule_revision_assignment）、有窗口快照，
//     或映射到窗口的场次已经写死开球时刻；只有 matchCount 不算占用。
import type { Stream } from "./kickoffCalendar";
import { stageWindowMappingSql } from "./kickoffCalendar";

export const WINDOW_STREAMS: readonly Stream[] = ["league", "playoff", "group", "elim", "qualifier"];

export type SeasonWindowInput = {
  tournamentId: number;
  stream: Stream;
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
};

export type WindowWriteGuard = { ok: true } | { ok: false; status: 400 | 409; message: string };

export function isWindowStream(value: unknown): value is Stream {
  return typeof value === "string" && (WINDOW_STREAMS as readonly string[]).includes(value);
}

/**
 * 窗口自身值域（§6.4 第 5/6 条）：周次落在赛季内、起止天 1..7 且不倒挂、
 * round ≥ 0（季后赛附加赛用 round=0 占位，见 mapLabel）、leg 只允许 1/2/null。
 */
export function validateWindowInput(input: SeasonWindowInput, seasonWeeks: number): WindowWriteGuard {
  if (!Number.isInteger(input.tournamentId) || input.tournamentId <= 0) {
    return { ok: false, status: 400, message: "tournamentId 要是正整数" };
  }
  if (!isWindowStream(input.stream)) {
    return { ok: false, status: 400, message: `stream 只能是 ${WINDOW_STREAMS.join("/")}` };
  }
  if (!Number.isInteger(input.round) || input.round < 0) {
    return { ok: false, status: 400, message: "round 要是不小于 0 的整数" };
  }
  if (input.leg !== null && input.leg !== 1 && input.leg !== 2) {
    return { ok: false, status: 400, message: "leg 只能是 1 或 2" };
  }
  if (!Number.isInteger(input.week) || input.week < 1 || input.week > seasonWeeks) {
    return { ok: false, status: 400, message: `week 要在 1–${seasonWeeks} 之间` };
  }
  for (const [name, day] of [
    ["dayStart", input.dayStart],
    ["dayEnd", input.dayEnd],
  ] as const) {
    if (!Number.isInteger(day) || day < 1 || day > 7) {
      return { ok: false, status: 400, message: `${name} 要在 1–7 之间` };
    }
  }
  if (input.dayStart > input.dayEnd) {
    return { ok: false, status: 400, message: "dayStart 不能晚于 dayEnd" };
  }
  return { ok: true };
}

export type WindowStage = { id: number; kind: string; hasSource: boolean };

/** 赛事下所有阶段（映射重算的输入）；config_json 坏掉时按「没有 source」处理。 */
export async function loadWindowStages(db: D1Database, tournamentId: number): Promise<WindowStage[]> {
  const { results } = await db
    .prepare(
      `SELECT id, kind,
              CASE WHEN json_valid(config_json)
                   THEN json_extract(config_json, '$.source')
                   ELSE NULL END AS source
         FROM stage
        WHERE tournament_id = ?
        ORDER BY sort_order, id`
    )
    .bind(tournamentId)
    .all<{ id: number; kind: string; source: unknown }>();
  return (results ?? []).map((row) => ({
    id: row.id,
    kind: row.kind,
    hasSource: row.source != null,
  }));
}

/**
 * 写入后重算阶段映射。传 windowId 时先删该窗口的旧映射再按当前阶段重建：
 * PATCH 不换窗口键，但阶段可能被增删，重映射保证映射表只反映当前阶段集合。
 */
export function remapWindowSql(tid: number, stages: WindowStage[], windowId?: number): string[] {
  const out: string[] = [];
  if (windowId != null && Number.isInteger(windowId) && windowId > 0) {
    out.push(`DELETE FROM stage_round_window WHERE window_id = ${windowId}`);
  }
  for (const stage of stages) {
    out.push(...stageWindowMappingSql(stage.id, tid, stage.kind, stage.hasSource));
  }
  return out;
}

/** 窗口占用统计的列（都挂在别名 rw 上），列表与单窗口守卫共用。 */
const WINDOW_USAGE_COLUMNS = `
       (SELECT COUNT(*) FROM stage_round_window srw WHERE srw.window_id = rw.id) AS stage_count,
       (SELECT COUNT(*) FROM schedule_revision_assignment a WHERE a.segment_id = rw.id) AS assignment_count,
       (SELECT COUNT(*) FROM schedule_snapshot ss WHERE ss.window_id = rw.id) AS snapshot_count,
       (SELECT COUNT(*) FROM stage_round_window srw
          JOIN match m ON m.stage_id = srw.stage_id
                      AND m.round = srw.stage_round
                      AND COALESCE(m.leg, 0) = srw.leg
         WHERE srw.window_id = rw.id) AS match_count,
       (SELECT COUNT(*) FROM stage_round_window srw
          JOIN match m ON m.stage_id = srw.stage_id
                      AND m.round = srw.stage_round
                      AND COALESCE(m.leg, 0) = srw.leg
         WHERE srw.window_id = rw.id AND m.kickoff_week IS NOT NULL) AS scheduled_count`;

export type WindowUsageRow = {
  stage_count: number;
  assignment_count: number;
  snapshot_count: number;
  match_count: number;
  scheduled_count: number;
};

export function windowIsUsed(row: WindowUsageRow): boolean {
  return row.assignment_count > 0 || row.snapshot_count > 0 || row.scheduled_count > 0;
}

/** 单窗口占用（PATCH/DELETE 守卫与写后回读）。id 已由路由按正整数校验。 */
export function windowUsedSql(windowId: number): string {
  const id = Number.isInteger(windowId) && windowId > 0 ? windowId : 0;
  return `SELECT rw.id, ${WINDOW_USAGE_COLUMNS}
            FROM round_window rw
           WHERE rw.id = ${id}`;
}

/** 赛季窗口列表（带赛事名/类型与占用统计），按赛事 + stream + 轮次稳定排序。 */
export function windowListSql(seasonId: number): string {
  const id = Number.isInteger(seasonId) && seasonId > 0 ? seasonId : 0;
  return `SELECT rw.id, rw.tournament_id, rw.stream, rw.round, rw.leg, rw.week,
                 rw.day_start, rw.day_end, rw.slot_override, rw.locked_at,
                 t.name AS tournament_name, t.competition_type,
                 ${WINDOW_USAGE_COLUMNS}
            FROM round_window rw
            JOIN tournament t ON t.id = rw.tournament_id
           WHERE rw.season_id = ${id}
           ORDER BY rw.tournament_id,
                    CASE rw.stream
                      WHEN 'league' THEN 0
                      WHEN 'playoff' THEN 1
                      WHEN 'group' THEN 2
                      WHEN 'elim' THEN 3
                      ELSE 4
                    END,
                    rw.round, COALESCE(rw.leg, 0), rw.id`;
}

/**
 * 写守卫的 SQL 条件（挂在 round_window 表上）：结算 / 锁定 / 已占用任一为真都不可写。
 * 预检只负责给友好文案；真正的并发不变式在这里 —— 预检后有人公布窗口或提交排期时，
 * UPDATE/DELETE 命中 0 行，路由回读后返回 409，而不是把改动写进去。
 */
const WINDOW_WRITE_GUARD = `locked_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM schedule_revision_assignment a WHERE a.segment_id = round_window.id)
   AND NOT EXISTS (SELECT 1 FROM schedule_snapshot ss WHERE ss.window_id = round_window.id)
   AND NOT EXISTS (
     SELECT 1 FROM stage_round_window srw
       JOIN match m ON m.stage_id = srw.stage_id
                   AND m.round = srw.stage_round
                   AND COALESCE(m.leg, 0) = srw.leg
      WHERE srw.window_id = round_window.id AND m.kickoff_week IS NOT NULL
   )
   AND NOT EXISTS (
     SELECT 1 FROM season s WHERE s.id = round_window.season_id AND s.status = 'settled'
   )`;

/** 受守卫的窗口更新；参数顺序 week, dayStart, dayEnd, slotOverride, windowId, seasonId。 */
export function windowUpdateSql(): string {
  return `UPDATE round_window
             SET week = ?, day_start = ?, day_end = ?, slot_override = ?
           WHERE id = ? AND season_id = ?
             AND ${WINDOW_WRITE_GUARD}`;
}

/** 受守卫的窗口删除；参数顺序 windowId, seasonId。 */
export function windowDeleteSql(): string {
  return `DELETE FROM round_window
           WHERE id = ? AND season_id = ?
             AND ${WINDOW_WRITE_GUARD}`;
}

// ── 批量克隆 / 生成（任务 6，spec §6.3/§6.4）────────────────────────────────
//
// 两条批量入口的共同口径：
//   - 先算出完整计划（要写哪些行、哪些目标赛事要重映射），全部校验通过才落库；
//     任何一条不合格就整体拒绝，不做「写一半」。
//   - 落库后按目标赛事的当前阶段集合重算映射，与单窗口写入的 remap 完全同源。
//   - 克隆按 competition_type 找目标赛事；源窗口缺类型或目标赛季缺该类型都算
//     missing，调用方必须整体拒绝（静默丢窗口比报错更糟）。
//   - 生成按 (tournament, stream, round, COALESCE(leg,0)) 预检唯一键，命中即 409，
//     不用 INSERT OR IGNORE 掩盖半写。

export type CloneSourceWindow = {
  windowId: number;
  tournamentId: number;
  competitionType: string | null;
  stream: string;
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
  slotOverride: string | null;
};

export type CloneWindowTarget = { tournamentId: number; windows: CloneSourceWindow[] };
export type CloneMissingWindow = { competitionType: string | null; tournamentId: number | null };
export type CloneOutOfRangeWindow = {
  competitionType: string | null;
  round: number;
  leg: number | null;
  week: number;
};

export type CloneWindowPlan = {
  targets: CloneWindowTarget[];
  missing: CloneMissingWindow[];
  outOfRange: CloneOutOfRangeWindow[];
};

/** 源赛季窗口（带赛事类型与时刻覆盖）：克隆计划与落库共用一份读取口径。 */
export function cloneSourceWindowsSql(fromSeasonId: number): string {
  const id = Number.isInteger(fromSeasonId) && fromSeasonId > 0 ? fromSeasonId : 0;
  return `SELECT rw.id AS window_id, rw.tournament_id, t.competition_type,
                 rw.stream, rw.round, rw.leg, rw.week, rw.day_start, rw.day_end, rw.slot_override
            FROM round_window rw
            JOIN tournament t ON t.id = rw.tournament_id
           WHERE rw.season_id = ${id}
           ORDER BY rw.id`;
}

/**
 * 克隆计划：按源窗口的 competition_type 匹配目标赛季同类型赛事。
 * 同一类型有多个目标赛事时取 id 最小者（与赛季页展示顺序一致）；缺类型/缺赛事
 * 都进 missing；week 超出目标赛季的窗口进 outOfRange，由路由整体拒绝。
 */
export function planWindowClone(input: {
  source: CloneSourceWindow[];
  targets: Array<{ id: number; competitionType: string | null }>;
  targetWeeks: number;
}): CloneWindowPlan {
  const targetByType = new Map<string, number>();
  for (const target of input.targets) {
    if (target.competitionType && !targetByType.has(target.competitionType)) {
      targetByType.set(target.competitionType, target.id);
    }
  }

  const buckets = new Map<number, CloneSourceWindow[]>();
  const missing: CloneMissingWindow[] = [];
  const missingSeen = new Set<string>();
  for (const row of input.source) {
    const targetId = row.competitionType ? targetByType.get(row.competitionType) : undefined;
    if (targetId == null) {
      const key = row.competitionType ?? "(null)";
      if (!missingSeen.has(key)) {
        missingSeen.add(key);
        missing.push({ competitionType: row.competitionType, tournamentId: null });
      }
      continue;
    }
    const list = buckets.get(targetId);
    if (list) list.push(row);
    else buckets.set(targetId, [row]);
  }

  const outOfRange = input.source
    .filter((row) => row.week > input.targetWeeks)
    .map((row) => ({
      competitionType: row.competitionType,
      round: row.round,
      leg: row.leg,
      week: row.week,
    }));

  return {
    targets: [...buckets.entries()].map(([tournamentId, windows]) => ({ tournamentId, windows })),
    missing,
    outOfRange,
  };
}

/** 批量窗口插入；参数顺序 seasonId, tournamentId, stream, round, leg, week, dayStart, dayEnd, slotOverride, seasonId。
 * 末尾的 seasonId 用于 SQL 级 settled 守卫，避免「预检通过后整点同步把赛季结算」的并发写入。 */
export function windowInsertSql(): string {
  return `INSERT OR IGNORE INTO round_window
            (season_id, tournament_id, stream, round, leg, week, day_start, day_end, slot_override, locked_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
           WHERE (SELECT status FROM season WHERE id = ?) <> 'settled'`;
}

export type GenerateWindowsPlanInput = {
  tournamentId: number;
  stream: string;
  roundFrom: number;
  roundTo: number;
  leg: number | null;
  startWeek: number;
  weekStep: number;
  dayStart: number;
  dayEnd: number;
  seasonWeeks: number;
};

export type GenerateWindowRow = {
  round: number;
  leg: number | null;
  week: number;
  dayStart: number;
  dayEnd: number;
};

export type GenerateWindowsPlan =
  | { ok: true; rows: GenerateWindowRow[] }
  | { ok: false; status: 400 | 409; message: string };

/** 一次最多生成的轮数：防止误填范围把 batch 撑爆（正常联赛远小于此）。 */
export const GENERATE_MAX_ROUNDS = 200;

/**
 * 生成计划：轮次范围 + 起始周 + 每轮间隔，逐轮展开成窗口行。
 * 轮次倒挂/周次越界属于「范围不成立」→ 409（与批量语义一致，不做部分生成）；
 * 字段类型与值域错误 → 400。最后一行必须落在赛季内，避免生成出赛季外窗口。
 */
export function planWindowGeneration(input: GenerateWindowsPlanInput): GenerateWindowsPlan {
  for (const [name, value] of [
    ["tournamentId", input.tournamentId],
    ["roundFrom", input.roundFrom],
    ["roundTo", input.roundTo],
    ["startWeek", input.startWeek],
    ["dayStart", input.dayStart],
    ["dayEnd", input.dayEnd],
  ] as const) {
    if (!Number.isInteger(value)) {
      return { ok: false, status: 400, message: `${name} 要是整数` };
    }
  }
  if (input.tournamentId <= 0) {
    return { ok: false, status: 400, message: "tournamentId 要是正整数" };
  }
  if (input.roundFrom < 0 || input.roundTo < 0) {
    return { ok: false, status: 400, message: "round 要是不小于 0 的整数" };
  }
  if (input.leg !== null && input.leg !== 1 && input.leg !== 2) {
    return { ok: false, status: 400, message: "leg 只能是 1 或 2" };
  }
  for (const [name, day] of [
    ["dayStart", input.dayStart],
    ["dayEnd", input.dayEnd],
  ] as const) {
    if (day < 1 || day > 7) {
      return { ok: false, status: 400, message: `${name} 要在 1–7 之间` };
    }
  }
  if (input.dayStart > input.dayEnd) {
    return { ok: false, status: 400, message: "dayStart 不能晚于 dayEnd" };
  }
  if (input.roundFrom > input.roundTo) {
    return { ok: false, status: 409, message: "轮次范围不合法：起始轮次不能大于结束轮次" };
  }
  if (input.roundTo - input.roundFrom + 1 > GENERATE_MAX_ROUNDS) {
    return {
      ok: false,
      status: 409,
      message: `一次最多生成 ${GENERATE_MAX_ROUNDS} 轮窗口`,
    };
  }
  if (!Number.isInteger(input.weekStep) || input.weekStep < 1) {
    return { ok: false, status: 409, message: "周次间隔要是不小于 1 的整数" };
  }
  if (input.startWeek < 1) {
    return { ok: false, status: 409, message: `起始周要在 1–${input.seasonWeeks} 之间` };
  }
  const count = input.roundTo - input.roundFrom + 1;
  const lastWeek = input.startWeek + (count - 1) * input.weekStep;
  if (lastWeek > input.seasonWeeks) {
    return {
      ok: false,
      status: 409,
      message: `按此间隔最后一周是第 ${lastWeek} 周，超出赛季的 ${input.seasonWeeks} 周`,
    };
  }
  const rows: GenerateWindowRow[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({
      round: input.roundFrom + i,
      leg: input.leg,
      week: input.startWeek + i * input.weekStep,
      dayStart: input.dayStart,
      dayEnd: input.dayEnd,
    });
  }
  return { ok: true, rows };
}

/**
 * 生成前的唯一键预检：返回范围内已存在的轮次（同赛事/同 stream/同 leg）。
 * 参数已由 planWindowGeneration 校验，stream 再由路由按枚举收口。
 */
export function generateWindowConflictSql(input: {
  tournamentId: number;
  stream: string;
  roundFrom: number;
  roundTo: number;
  leg: number | null;
}): string {
  const stream = `'${input.stream.replace(/'/g, "''")}'`;
  return `SELECT DISTINCT round FROM round_window
           WHERE tournament_id = ${input.tournamentId}
             AND stream = ${stream}
             AND round BETWEEN ${input.roundFrom} AND ${input.roundTo}
             AND COALESCE(leg, 0) = ${input.leg ?? 0}
           ORDER BY round`;
}
