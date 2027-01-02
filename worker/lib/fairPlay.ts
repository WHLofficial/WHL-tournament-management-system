// 公平竞赛积分：从赛事配置读取系数（tournament.config_json.fairPlay），
// 从本阶段已完赛真实场次的 match_event 读取牌事件（黄/红/二黄一红）。
// 纯计分（两黄变一红口径、系数换算）在 shared/fairPlay.ts，前端与 worker 共用。
import {
  DEFAULT_FAIR_PLAY_COEFFS,
  normalizeFairPlayCoeffs,
  type FairPlayCardEvent,
  type FairPlayCoeffs,
} from "../../shared/fairPlay";
import { BYE_NOTE } from "../../shared/matchNotes";

/** 解析 tournament.config_json 的 fairPlay 字段；缺失/损坏/非法逐项回退默认（黄 1 红 3） */
export function fairPlayFromConfigJson(configJson: string | null | undefined): FairPlayCoeffs {
  if (!configJson) return { ...DEFAULT_FAIR_PLAY_COEFFS };
  try {
    const cfg = (JSON.parse(configJson) ?? {}) as { fairPlay?: unknown };
    return normalizeFairPlayCoeffs(cfg.fairPlay);
  } catch {
    return { ...DEFAULT_FAIR_PLAY_COEFFS };
  }
}

/** 读赛事公平竞赛系数；赛事不存在或配置缺失回退默认 */
export async function getFairPlayCoeffs(db: D1Database, tid: number): Promise<FairPlayCoeffs> {
  const row = await db
    .prepare("SELECT config_json FROM tournament WHERE id = ?")
    .bind(tid)
    .first<{ config_json: string | null }>();
  return fairPlayFromConfigJson(row?.config_json);
}

/**
 * 本阶段已完赛真实场次（排除轮空/未完成）的牌事件；
 * 只取 yellow / red / red_2y，口径与 worker/lib/topstats.ts 一致。
 */
export async function readStageFairPlayEvents(
  db: D1Database,
  stageId: number
): Promise<FairPlayCardEvent[]> {
  const res = await db
    .prepare(
      `SELECT me.match_id AS matchId, m.round, me.entry_id AS entryId,
              me.player_id AS playerId, me.type
       FROM match_event me
       JOIN match m ON m.id = me.match_id
       WHERE m.stage_id = ?
         AND m.status = 'finished'
         AND COALESCE(m.note, '') != '${BYE_NOTE}'
         AND me.type IN ('yellow', 'red', 'red_2y')`
    )
    .bind(stageId)
    .all<FairPlayCardEvent>();
  return res.results ?? [];
}
