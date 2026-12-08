// 阶段名册读取层（migrations/0043_stage_entry.sql）。
// 一行 stage_entry = 一支队参加一个阶段；P1 只读与补第一阶段的 initial 行，
// 生成/抽签/积分榜仍走旧路径（P2 才切换）。
import type { EntrySource, StageEntryDTO, StageRosterState } from "../../shared/types";

// 与 D1 schema 一一对应的内部行类型；SELECT 只取部分列时用 StageEntryJoinedRow。
interface StageEntryRow {
  id: number;
  tournament_id: number;
  stage_id: number;
  entry_id: number;
  group_id: number | null;
  entry_source: EntrySource;
  seed: number;
  status: "active" | "withdrawn";
  from_stage_id: number | null;
  created_at: string;
  updated_at: string;
}

type StageEntryJoinedRow = Pick<
  StageEntryRow,
  "id" | "entry_id" | "group_id" | "entry_source" | "seed" | "status" | "from_stage_id"
> & {
  team_id: number;
  team_name: string;
};

const SELECT = `
  SELECT se.id, se.entry_id, se.seed, se.entry_source, se.status, se.group_id, se.from_stage_id,
         e.team_id, t.name AS team_name
  FROM stage_entry se
  JOIN entry e ON e.id = se.entry_id
  JOIN team t ON t.id = e.team_id
  WHERE se.stage_id = ?`;

// active 在前（1 排 0 前），再按种子、行号；withdrawn 也返回，由调用方决定怎么展示。
export async function listStageEntries(db: D1Database, stageId: number): Promise<StageEntryDTO[]> {
  const rows = await db
    .prepare(`${SELECT} ORDER BY se.status = 'active' DESC, se.seed, se.id`)
    .bind(stageId)
    .all<StageEntryJoinedRow>();
  return rows.results.map((r) => ({
    entryId: r.entry_id,
    teamId: r.team_id,
    teamName: r.team_name,
    seed: r.seed,
    entrySource: r.entry_source,
    status: r.status,
    groupId: r.group_id,
    fromStageId: r.from_stage_id,
  }));
}

// 名册健康度：空 → 首阶段（同赛事没有更早阶段）缺报名队 → 场次引用名册外 entry → ok。
// 首阶段不能写死 sort_order = 1：未开打的阶段可被删除且不重排 sort_order。
export async function stageRosterState(
  db: D1Database,
  stageId: number,
): Promise<StageRosterState> {
  const head = await db
    .prepare(
      `SELECT s.tournament_id,
              (SELECT COUNT(*) FROM stage_entry se
               WHERE se.stage_id = s.id AND se.status = 'active') AS roster_count,
              NOT EXISTS (
                SELECT 1 FROM stage s2
                WHERE s2.tournament_id = s.tournament_id AND s2.sort_order < s.sort_order
              ) AS is_first
       FROM stage s WHERE s.id = ?`,
    )
    .bind(stageId)
    .first<{ tournament_id: number; roster_count: number; is_first: number }>();
  if (!head) return "empty";

  // 首阶段先判缺人：即使名册一行都没有，只要还有报名队没进名册，就要提示「补首阶段名册」。
  if (head.is_first === 1) {
    const missing = await db
      .prepare(
        `SELECT 1 AS found FROM entry e
         WHERE e.tournament_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM stage_entry se
             WHERE se.stage_id = ? AND se.entry_id = e.id AND se.status = 'active'
           )
         LIMIT 1`,
      )
      .bind(head.tournament_id, stageId)
      .first<{ found: number }>();
    if (missing) return "missing_initial";
  }

  // 空名册只看 active：后续阶段全部 withdrawn 也算空，不该报「场次引用名册外」。
  if (head.roster_count === 0) return "empty";

  const outside = await db
    .prepare(
      `SELECT 1 AS found FROM match m
       WHERE m.stage_id = ?
         AND (
           (m.home_entry_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM stage_entry se
             WHERE se.stage_id = m.stage_id AND se.entry_id = m.home_entry_id AND se.status = 'active'
           ))
           OR (m.away_entry_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM stage_entry se
             WHERE se.stage_id = m.stage_id AND se.entry_id = m.away_entry_id AND se.status = 'active'
           ))
         )
       LIMIT 1`,
    )
    .bind(stageId)
    .first<{ found: number }>();
  if (outside) return "matches_outside_roster";

  return "ok";
}

// 补首阶段的 initial 名册：幂等，返回新插入行数（已齐全时 0）。
// group_id 与 0043 回填 1 的 group 子查询一致；tournamentId 用于校验阶段归属。
export async function ensureInitialStageEntries(
  db: D1Database,
  tournamentId: number,
  stageId: number,
): Promise<number> {
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, group_id, entry_source, seed, status)
       SELECT s.tournament_id, s.id, e.id,
              (SELECT g.id FROM "group" g WHERE g.stage_id = s.id AND g.id = e.group_id),
              'initial', e.seed, 'active'
       FROM stage s JOIN entry e ON e.tournament_id = s.tournament_id
       WHERE s.id = ?2 AND s.tournament_id = ?1`,
    )
    .bind(tournamentId, stageId)
    .run();
  return r.meta.changes;
}
