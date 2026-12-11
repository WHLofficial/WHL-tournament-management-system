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
