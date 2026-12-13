// 阶段内轮次 → 排期显示轮次（stage_round_window.display_round，0039）。
//
// 赛程页 / 比赛列表按阶段内 round 分组，标题要和排期页（KickoffTab、赛季日历）同口径：
// 决赛阶段接在本赛事预赛最大轮次之后（S9 = 15..20），不能让一个页面显示「第 1 轮」
// 另一个页面显示「第 15 轮」。未导赛历（没有 round_window）的阶段查出来是空数组，
// 调用方回落到阶段内轮次，行为与加映射前一致。

export type StageRoundDisplay = { round: number; displayRound: number | null };

/**
 * 一个赛事下所有阶段的轮次映射。
 * 同一 stage_round 可能有多行（淘汰赛按 leg 分行），display_round 取 MAX：
 * MAX 忽略 NULL，附加赛这种映射明确不给数字的阶段保持 null。
 */
export async function loadStageRoundDisplay(
  db: D1Database,
  tournamentId: number
): Promise<Map<number, StageRoundDisplay[]>> {
  const { results } = await db
    .prepare(
      `SELECT srw.stage_id, srw.stage_round, MAX(srw.display_round) AS display_round
         FROM stage_round_window srw
         JOIN round_window rw ON rw.id = srw.window_id
        WHERE rw.tournament_id = ?
        GROUP BY srw.stage_id, srw.stage_round
        ORDER BY srw.stage_id, srw.stage_round`
    )
    .bind(tournamentId)
    .all<{ stage_id: number; stage_round: number; display_round: number | null }>();
  const map = new Map<number, StageRoundDisplay[]>();
  for (const r of results ?? []) {
    const item: StageRoundDisplay = { round: r.stage_round, displayRound: r.display_round };
    const list = map.get(r.stage_id);
    if (list) list.push(item);
    else map.set(r.stage_id, [item]);
  }
  return map;
}
