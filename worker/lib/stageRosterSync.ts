// 淘汰赛手动落位后按对阵同步阶段名册（P1 名册读取层只认 stage_entry）。
// 只对 kind='elim' 生效：生成路径（循环赛/资格赛）仍不写名册，那是 P2 的范围。
// 插入行用 entry_source='manual'、seed=0 作「由对阵推导」的哨兵；名册 API 走 MAX(seed)+1（≥1）。
export function stageRosterSyncStmts(db: D1Database, stageId: number): D1PreparedStatement[] {
  const insert = db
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
  return [insert];
}
