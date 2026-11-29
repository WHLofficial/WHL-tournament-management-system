// 较上场阵容差异的 DB 侧装配：找上一场（v5.14.0 计划 §2 的口径与 SQL）、比对、补名字号码。
// 只读，不改任何表；上一场完全由 tactic_submission 历史推导（F8：不加迁移）。
import { parseSlotsJson } from "./lineup";
import { diffLineupSlots } from "../../shared/lineupDiff";
import type { LineupDiffCore, LineupSnapshot } from "../../shared/lineupDiff";
import type { LineupDiffDTO, LineupDiffPlayerDTO, TeamLineupDTO } from "../../shared/types";

// 计划 §2：该队本场之前最近一场已结束的场次——跨赛事、按结束时间倒序；排除本场、
// 排除草稿赛事；本场已结束时只取结束时间更早的（同刻按场次 id）。正在踢的那场不算。
// 沿结束时间往前 join 提交，天然跳过没交阵容的场次（F2：往前落到最近一份交的）。
// 绑定顺序：teamId, matchId, curFinishedAt, curFinishedAt, curFinishedAt, matchId。
const PREV_LINEUP_SQL = `
SELECT ts.form, ts.slots_json, ts.code
FROM tactic_submission ts
JOIN match m ON m.id = ts.match_id
JOIN stage s ON s.id = m.stage_id
JOIN tournament t ON t.id = s.tournament_id
WHERE ts.team_id = ?
  AND ts.match_id <> ?
  AND m.status = 'finished'
  AND m.finished_at IS NOT NULL
  AND t.status <> 'draft'
  AND (? IS NULL
       OR m.finished_at < ?
       OR (m.finished_at = ? AND m.id < ?))
ORDER BY m.finished_at DESC, m.id DESC
LIMIT 1`;

// 该队在本场之前的最近一份阵容快照；没有可比对象（本场不存在 / 首场 /
// 更早没有已结束场次或都没交阵容）返回 null。边界口径见计划 §2 边界表。
export async function loadPrevLineup(
  db: D1Database,
  matchId: number,
  teamId: number,
): Promise<LineupSnapshot | null> {
  // 先取本场状态与结束时间：边界只由 finished_at + 场次 id 决定（status 随行带回备查）
  const cur = await db
    .prepare(`SELECT m.status, m.finished_at FROM match m WHERE m.id = ?`)
    .bind(matchId)
    .first<{ status: string; finished_at: string | null }>();
  if (!cur) return null;

  const row = await db
    .prepare(PREV_LINEUP_SQL)
    .bind(teamId, matchId, cur.finished_at, cur.finished_at, cur.finished_at, matchId)
    .first<{ form: string; slots_json: string; code: string | null }>();
  if (!row) return null;
  return { form: row.form, slots: parseSlotsJson(row.slots_json), code: row.code ?? "" };
}

// 本场相对上一场的差异 DTO；没有上一场返回 null（前端不渲染对比）。
// curCode 是本场备案的战术码（管理端 subs 里查的那份，随 codeOf 传入）。
export async function loadLineupDiff(
  db: D1Database,
  matchId: number,
  cur: TeamLineupDTO,
  curCode: string,
): Promise<LineupDiffDTO | null> {
  const prev = await loadPrevLineup(db, matchId, cur.teamId);
  if (!prev) return null;

  // 由本场 DTO 组快照：首发映射回存储形态，替补原样
  const curSnapshot: LineupSnapshot = {
    form: cur.form,
    slots: [
      ...cur.starters.map((s) => ({ lid: s.lid, position: s.position, player_id: s.playerId })),
      ...cur.bench.map((b) => ({ kind: "bench" as const, player_id: b.playerId })),
    ],
    code: curCode,
  };
  const core: LineupDiffCore = diffLineupSlots(prev, curSnapshot);

  // 名字/号码：本场的人用本场 DTO 的（in 用 cur、out 里落回本场替补/首发的人也算本场的人）；
  // 只出现在上一场的人按 id 一次补查 player 表，查不到（已删）给 null
  const curPlayers = new Map<number, { name: string | null; number: string | null }>();
  for (const s of cur.starters) curPlayers.set(s.playerId, { name: s.name, number: s.number });
  for (const b of cur.bench) curPlayers.set(b.playerId, { name: b.name, number: b.number });

  const prevOnly: number[] = [];
  for (const p of [...core.outStarters, ...core.outBench]) {
    if (!curPlayers.has(p.playerId) && !prevOnly.includes(p.playerId)) prevOnly.push(p.playerId);
  }
  const prevPlayers = new Map<number, { name: string; number: string | null }>();
  if (prevOnly.length) {
    const rs = await db
      .prepare(
        `SELECT id, name, number FROM player WHERE id IN (${prevOnly.map(() => "?").join(",")})`,
      )
      .bind(...prevOnly)
      .all<{ id: number; name: string; number: string | null }>();
    for (const p of rs.results ?? []) prevPlayers.set(p.id, { name: p.name, number: p.number });
  }

  const toDTO = (
    playerId: number,
    position: string | undefined,
    src: Map<number, { name: string | null; number: string | null }>,
  ): LineupDiffPlayerDTO => {
    const p = src.get(playerId);
    const dto: LineupDiffPlayerDTO = {
      playerId,
      name: p?.name ?? null,
      number: p?.number ?? null,
    };
    if (position !== undefined) dto.position = position;
    return dto;
  };
  // out 条目的名字/号码来源：先本场（可能是首发落到替补的人），再 player 表
  const outSrc = new Map(curPlayers);
  for (const [pid, v] of prevPlayers) if (!outSrc.has(pid)) outSrc.set(pid, v);

  return {
    formChanged: core.formChanged,
    codeChanged: core.codeChanged,
    inStarters: core.inStarters.map((s) => toDTO(s.playerId, s.position, curPlayers)),
    outStarters: core.outStarters.map((s) => toDTO(s.playerId, s.position, outSrc)),
    inBench: core.inBench.map((b) => toDTO(b.playerId, undefined, curPlayers)),
    outBench: core.outBench.map((b) => toDTO(b.playerId, undefined, outSrc)),
  };
}
