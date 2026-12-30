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
  "id" | "stage_id" | "entry_id" | "group_id" | "entry_source" | "seed" | "status" | "from_stage_id"
> & {
  team_id: number;
  team_name: string;
};

const SELECT_ENTRIES = `
  SELECT se.id, se.stage_id, se.entry_id, se.seed, se.entry_source, se.status, se.group_id, se.from_stage_id,
         e.team_id, t.name AS team_name
  FROM stage_entry se
  JOIN entry e ON e.id = se.entry_id
  JOIN team t ON t.id = e.team_id`;

// D1 单条语句绑定参数有限额，批量查询按 50 个阶段分块。
const STAGE_ID_CHUNK = 50;

function toStageEntryDto(r: StageEntryJoinedRow): StageEntryDTO {
  return {
    entryId: r.entry_id,
    teamId: r.team_id,
    teamName: r.team_name,
    seed: r.seed,
    entrySource: r.entry_source,
    status: r.status,
    groupId: r.group_id,
    fromStageId: r.from_stage_id,
  };
}

// active 在前（1 排 0 前），再按种子、行号；withdrawn 也返回，由调用方决定怎么展示。
export async function listStageEntries(db: D1Database, stageId: number): Promise<StageEntryDTO[]> {
  const rows = await db
    .prepare(`${SELECT_ENTRIES} WHERE se.stage_id = ? ORDER BY se.status = 'active' DESC, se.seed, se.id`)
    .bind(stageId)
    .all<StageEntryJoinedRow>();
  return rows.results.map(toStageEntryDto);
}

// 批量版 listStageEntries：一次 IN 查询拿多个阶段的名册，按 stage_id 分组。
// 每个传入的阶段都有 map 条目（无行 → []）；超过 50 个阶段分块查询后在 map 合并。
export async function listStageEntriesForStages(
  db: D1Database,
  stageIds: number[],
): Promise<Map<number, StageEntryDTO[]>> {
  const ids = [...new Set(stageIds)];
  const byStage = new Map<number, StageEntryDTO[]>();
  for (const id of ids) byStage.set(id, []);
  for (let i = 0; i < ids.length; i += STAGE_ID_CHUNK) {
    const chunk = ids.slice(i, i + STAGE_ID_CHUNK);
    const rows = await db
      .prepare(
        `${SELECT_ENTRIES}
         WHERE se.stage_id IN (${chunk.map(() => "?").join(", ")})
         ORDER BY se.status = 'active' DESC, se.seed, se.id`,
      )
      .bind(...chunk)
      .all<StageEntryJoinedRow>();
    for (const r of rows.results) {
      const list = byStage.get(r.stage_id);
      if (list) list.push(toStageEntryDto(r));
    }
  }
  return byStage;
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

// 批量版 stageRosterState：一次拿全部阶段 active 名册数、首阶段缺人查一次、
// 场次引用名册外 entry 一次查出；状态优先级与单阶段版一致。
export async function stageRosterStates(
  db: D1Database,
  tournamentId: number,
  stages: { id: number; sort_order: number }[],
): Promise<Map<number, StageRosterState>> {
  const states = new Map<number, StageRosterState>();
  if (stages.length === 0) return states;

  const ids = [...new Set(stages.map((s) => s.id))];
  const counts = new Map<number, number>();
  const countRows = await db
    .prepare(
      `SELECT stage_id, COUNT(*) AS roster_count FROM stage_entry
       WHERE stage_id IN (${ids.map(() => "?").join(", ")}) AND status = 'active'
       GROUP BY stage_id`,
    )
    .bind(...ids)
    .all<{ stage_id: number; roster_count: number }>();
  for (const r of countRows.results) counts.set(r.stage_id, r.roster_count);

  // 首阶段 = 同赛事没有更早 sort_order 的阶段，等价原 NOT EXISTS (... s2.sort_order < s.sort_order)。
  const firstIds = [
    ...new Set(
      stages
        .filter((s) => !stages.some((o) => o.sort_order < s.sort_order))
        .map((s) => s.id),
    ),
  ];
  const missing = new Set<number>();
  if (firstIds.length > 0) {
    const missingRows = await db
      .prepare(
        `SELECT DISTINCT s.id AS stage_id FROM stage s
         WHERE s.id IN (${firstIds.map(() => "?").join(", ")})
           AND EXISTS (
             SELECT 1 FROM entry e
             WHERE e.tournament_id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM stage_entry se
                 WHERE se.stage_id = s.id AND se.entry_id = e.id AND se.status = 'active'
               )
           )`,
      )
      .bind(...firstIds, tournamentId)
      .all<{ stage_id: number }>();
    for (const r of missingRows.results) missing.add(r.stage_id);
  }

  // 空名册不查场次：后续阶段全部 withdrawn 也算空，不该报「场次引用名册外」。
  const outsideCandidates = ids.filter((id) => !missing.has(id) && (counts.get(id) ?? 0) > 0);
  const outside = new Set<number>();
  if (outsideCandidates.length > 0) {
    const outsideRows = await db
      .prepare(
        `SELECT DISTINCT m.stage_id AS stage_id FROM match m
         WHERE m.stage_id IN (${outsideCandidates.map(() => "?").join(", ")})
           AND (
             (m.home_entry_id IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM stage_entry se
               WHERE se.stage_id = m.stage_id AND se.entry_id = m.home_entry_id AND se.status = 'active'
             ))
             OR (m.away_entry_id IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM stage_entry se
               WHERE se.stage_id = m.stage_id AND se.entry_id = m.away_entry_id AND se.status = 'active'
             ))
           )`,
      )
      .bind(...outsideCandidates)
      .all<{ stage_id: number }>();
    for (const r of outsideRows.results) outside.add(r.stage_id);
  }

  // 与 stageRosterState 同一优先级：missing_initial → empty → matches_outside_roster → ok。
  for (const id of ids) {
    if (missing.has(id)) states.set(id, "missing_initial");
    else if ((counts.get(id) ?? 0) === 0) states.set(id, "empty");
    else if (outside.has(id)) states.set(id, "matches_outside_roster");
    else states.set(id, "ok");
  }
  return states;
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
