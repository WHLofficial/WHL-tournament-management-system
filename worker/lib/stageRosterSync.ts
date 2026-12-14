// 淘汰赛手动落位后按对阵同步阶段名册（P1 名册读取层只认 stage_entry）。
// 只对 kind='elim' 生效：生成路径（循环赛/资格赛）仍不写名册，那是 P2 的范围。
// 同步口径：该阶段任何一场对阵里出现过的报名 id = 该阶段名册，每次结构变更都收敛
// （Task 1 时「清空场次不回删名册」的说法已作废：换人删旧行、清空收回两行）。
// 同步自有行用 entry_source='manual'、seed=0、status='active' 作「由对阵推导」的哨兵
// （名册 API 走 MAX(seed)+1，≥1）；删除只针对这类行——initial/range/backfill/promote
// 行与 withdrawn 记录都不动。已撤回的队被重新落位时复活为 active，否则公开端按
// status 过滤后名册会再次与对阵脱节。语句幂等，可按任意顺序整批重放。
export function stageRosterSyncStmts(db: D1Database, stageId: number): D1PreparedStatement[] {
  const insertMissing = db
    .prepare(
      `INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status)
       SELECT s.tournament_id, s.id, x.entry_id, 'manual', 0, 'active'
       FROM stage s
       JOIN (
         SELECT home_entry_id AS entry_id FROM match WHERE stage_id = ?1 AND home_entry_id IS NOT NULL
         UNION
         SELECT away_entry_id AS entry_id FROM match WHERE stage_id = ?1 AND away_entry_id IS NOT NULL
       ) x
       JOIN entry e ON e.id = x.entry_id AND e.tournament_id = s.tournament_id
       WHERE s.id = ?1 AND s.kind = 'elim'`
    )
    .bind(stageId);

  const reviveWithdrawn = db
    .prepare(
      `UPDATE stage_entry SET status = 'active'
       WHERE stage_id = ?1 AND status = 'withdrawn'
         AND EXISTS (SELECT 1 FROM stage s WHERE s.id = ?1 AND s.kind = 'elim')
         AND entry_id IN (
           SELECT home_entry_id FROM match WHERE stage_id = ?1 AND home_entry_id IS NOT NULL
           UNION
           SELECT away_entry_id FROM match WHERE stage_id = ?1 AND away_entry_id IS NOT NULL
         )`
    )
    .bind(stageId);

  const deleteStale = db
    .prepare(
      `DELETE FROM stage_entry
       WHERE stage_id = ?1 AND entry_source = 'manual' AND status = 'active'
         AND EXISTS (SELECT 1 FROM stage s WHERE s.id = ?1 AND s.kind = 'elim')
         AND entry_id NOT IN (
           SELECT home_entry_id FROM match WHERE stage_id = ?1 AND home_entry_id IS NOT NULL
           UNION
           SELECT away_entry_id FROM match WHERE stage_id = ?1 AND away_entry_id IS NOT NULL
         )`
    )
    .bind(stageId);

  return [insertMissing, reviveWithdrawn, deleteStale];
}
