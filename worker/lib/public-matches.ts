// 公开赛程列表共享构建器：行查询、live 比分、公开事件、淘汰赛空席位占位与轮次元信息。
// /matches 与后续读模型都走同一份口径；路由层不再各自拼查询。
import type { MatchDTO, PublicMatchEventDTO } from "../../shared/types";
import { BYE_NOTE } from "../../shared/matchNotes";
import { mediaUrl } from "./media";
import { loadQualifierContext } from "./qualifierSource";
import { firstRoundSeatLabels } from "./qualifiers";

export type PublicMatchFilter = { stageId: number | null; round: number | null };
export type PublicMatchMeta = { stages: number[]; rounds: number[]; stageRounds: [number, number][] };
export type PublicMatchData = {
  rows: PubMatchRow[];
  liveScores: Map<number, { home: number; away: number }>;
  eventsByMatch: Map<number, PublicMatchEventDTO[]>;
  placeholders: Map<number, { home: string | null; away: string | null }>;
  meta: PublicMatchMeta;
};

// 公共事件视图：不暴露内部 id，side 标主/客，射手/助攻带名字。
// side 按「场+entry」判——同一 entry 在不同场次主客不同，不能用全局 entryId 映射。
// 跨赛事复用（/live、/recent）：按 match id 过滤，与赛事无关
export async function fetchPublicEvents(
  db: D1Database,
  matchRows: { id: number; home_entry_id: number | null; away_entry_id: number | null }[],
): Promise<Map<number, PublicMatchEventDTO[]>> {
  const ids = [...new Set(matchRows.map((r) => r.id))];
  const byMatch = new Map<number, PublicMatchEventDTO[]>();
  if (ids.length === 0) return byMatch;
  const sideByEvent = new Map<string, "home" | "away">();
  for (const r of matchRows) {
    if (r.home_entry_id !== null) sideByEvent.set(`${r.id}:${r.home_entry_id}`, "home");
    if (r.away_entry_id !== null) sideByEvent.set(`${r.id}:${r.away_entry_id}`, "away");
  }
  // D1 单条查询 bind 参数上限 100，赛程可能超过 100 场（如 12 队双循环 132 场），按批拆分 IN 查询
  const rows: {
    id: number; match_id: number; type: PublicMatchEventDTO["type"];
    minute: number | null; entry_id: number | null;
    player_name: string | null; assist_player_name: string | null;
  }[] = [];
  const chunkQueries: Promise<D1Result<{
    id: number; match_id: number; type: PublicMatchEventDTO["type"];
    minute: number | null; entry_id: number | null;
    player_name: string | null; assist_player_name: string | null;
  }>>[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    chunkQueries.push(
      db
        .prepare(
          `SELECT me.id, me.match_id, me.type, me.minute, me.entry_id,
             p.name AS player_name, ap.name AS assist_player_name
           FROM match_event me
           LEFT JOIN player p ON p.id = me.player_id
           LEFT JOIN player ap ON ap.id = me.assist_player_id
           WHERE me.match_id IN (${chunk.map(() => "?").join(",")})
           ORDER BY me.match_id, COALESCE(me.minute, -1), me.id`
        )
        .bind(...chunk)
        .all<{
          id: number; match_id: number; type: PublicMatchEventDTO["type"];
          minute: number | null; entry_id: number | null;
          player_name: string | null; assist_player_name: string | null;
        }>(),
    );
  }
  // 批间并行同发，不再逐批串行等往返
  for (const res of await Promise.all(chunkQueries)) rows.push(...(res.results ?? []));
  for (const r of rows) {
    const side = r.entry_id !== null ? sideByEvent.get(`${r.match_id}:${r.entry_id}`) : undefined;
    if (!side) continue;
    const list = byMatch.get(r.match_id) ?? [];
    list.push({
      id: r.id,
      type: r.type,
      minute: r.minute,
      side,
      playerName: r.player_name,
      assistPlayerName: r.assist_player_name,
    });
    byMatch.set(r.match_id, list);
  }
  return byMatch;
}

// live 实时比分与管理端 liveScore 同口径：goal/pen_goal 计事件方，own_goal 记到对方。
// sideByEvent：`matchId:entryId` -> home|away，由调用方从当次查询结果构建（禁止模块级可变态，并发会串）
export async function fetchLiveScores(
  db: D1Database,
  tid: number,
  sideByEvent: Map<string, "home" | "away">,
): Promise<Map<number, { home: number; away: number }>> {
  const rows = await db
    .prepare(
      `SELECT me.match_id, me.entry_id, me.type, COUNT(*) AS n
       FROM match_event me
       JOIN match m ON m.id = me.match_id
       JOIN stage s ON s.id = m.stage_id
       WHERE s.tournament_id = ? AND m.status = 'live'
       GROUP BY me.match_id, me.entry_id, me.type`
    )
    .bind(tid)
    .all<{ match_id: number; entry_id: number | null; type: string; n: number }>();
  const scores = new Map<number, { home: number; away: number }>();
  for (const r of rows.results ?? []) {
    if (r.entry_id === null) continue;
    const side = sideByEvent.get(`${r.match_id}:${r.entry_id}`);
    if (!side) continue;
    const isHome = side === "home";
    const sc = scores.get(r.match_id) ?? { home: 0, away: 0 };
    const goalsFor = r.type === "goal" || r.type === "pen_goal" ? r.n : 0;
    const ownGoals = r.type === "own_goal" ? r.n : 0;
    // own_goal 是事件所属方球员踢进自家门，记对方得分
    if (isHome) {
      sc.home += goalsFor;
      sc.away += ownGoals;
    } else {
      sc.away += goalsFor;
      sc.home += ownGoals;
    }
    scores.set(r.match_id, sc);
  }
  return scores;
}

// 赛程行共享片段：matches / rounds meta / summary 三端点复用同一查询结构
export type PubMatchRow = {
  id: number; stage_id: number; round: number; slot: number; leg: number | null;
  home_entry_id: number | null; away_entry_id: number | null;
  home_team_name: string | null; away_team_name: string | null;
  home_logo_key: string | null; away_logo_key: string | null;
  score_home: number | null; score_away: number | null;
  pen_home: number | null; pen_away: number | null;
  status: MatchDTO["status"]; winner_entry_id: number | null; note: string | null;
  walkover_side: string | null;
  tree_no: number | null;
  kickoff_week: number | null; kickoff_day: number | null; kickoff_time: string | null;
  stage_kind: MatchDTO["stageKind"];
  stage_name: string | null; stage_order: number;
};
export const MATCH_COLS = `SELECT m.id, m.stage_id, m.round, m.slot, m.leg,
   m.home_entry_id, m.away_entry_id,
   ht.name AS home_team_name, at.name AS away_team_name,
   ht.logo_key AS home_logo_key, at.logo_key AS away_logo_key,
   m.score_home, m.score_away, m.pen_home, m.pen_away,
   m.status, m.winner_entry_id, m.note, m.walkover_side, m.tree_no,
   m.kickoff_week, m.kickoff_day, m.kickoff_time, s.kind AS stage_kind,
   s.name AS stage_name, s.sort_order AS stage_order`;
export const MATCH_FROM = `FROM match m
   JOIN stage s ON s.id = m.stage_id
   LEFT JOIN entry he ON he.id = m.home_entry_id
   LEFT JOIN team ht ON ht.id = he.team_id
   LEFT JOIN entry ae ON ae.id = m.away_entry_id
   LEFT JOIN team at ON at.id = ae.team_id`;

export const toPubMatch = (
  r: PubMatchRow,
  liveScores: Map<number, { home: number; away: number }>,
  eventsByMatch: Map<number, PublicMatchEventDTO[]>
): MatchDTO => {
  const live = liveScores.get(r.id);
  return {
    id: r.id,
    stageId: r.stage_id,
    round: r.round,
    slot: r.slot,
    leg: r.leg,
    homeEntryId: r.home_entry_id,
    awayEntryId: r.away_entry_id,
    homeTeamName: r.home_team_name,
    awayTeamName: r.away_team_name,
    scoreHome: r.status === "live" ? live?.home ?? 0 : r.score_home,
    scoreAway: r.status === "live" ? live?.away ?? 0 : r.score_away,
    penHome: r.pen_home,
    penAway: r.pen_away,
    status: r.status,
    winnerEntryId: r.winner_entry_id,
    note: r.note,
    walkoverSide: (r.walkover_side || null) as MatchDTO["walkoverSide"],
    treeNo: r.tree_no,
    kickoffWeek: r.kickoff_week,
    kickoffDay: r.kickoff_day,
    kickoffTime: r.kickoff_time,
    events: eventsByMatch.get(r.id) ?? [],
    stageKind: r.stage_kind,
    stageName: r.stage_name,
    homeLogoUrl: mediaUrl(r.home_logo_key),
    awayLogoUrl: mediaUrl(r.away_logo_key),
  };
};

// 淘汰赛空席位的候选占位：后续轮取上一轮两个来源场次的参赛队名（「/」连接），
// 季军赛取两场半决赛；首轮按来源阶段名次（跨组模板 → 队名或「A 组第 1」；取人区间 → 队名或「阶段 N 第 a–b 名」）。
// 轮空行不铺占位；非空席位不下发；算不出就缺省（前端回退「待定」）。
type ElimPlaceholderRow = {
  id: number;
  round: number;
  slot: number;
  leg: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
  note: string | null;
  home_name: string | null;
  away_name: string | null;
};

async function buildElimPlaceholders(
  db: D1Database,
  tid: number,
  stageIds: number[]
): Promise<Map<number, { home: string | null; away: string | null }>> {
  const out = new Map<number, { home: string | null; away: string | null }>();
  for (const stageId of stageIds) {
    const stage = await db
      .prepare("SELECT id, kind, name, config_json FROM stage WHERE id = ? AND tournament_id = ?")
      .bind(stageId, tid)
      .first<{ id: number; kind: string; name: string | null; config_json: string | null }>();
    if (!stage || stage.kind !== "elim") continue;
    const rows =
      (
        await db
          .prepare(
            `SELECT m.id, m.round, m.slot, m.leg, m.home_entry_id, m.away_entry_id, m.note,
                    ht.name AS home_name, at.name AS away_name
             FROM match m
             LEFT JOIN entry he ON he.id = m.home_entry_id
             LEFT JOIN team ht ON ht.id = he.team_id
             LEFT JOIN entry ae ON ae.id = m.away_entry_id
             LEFT JOIN team at ON at.id = ae.team_id
             WHERE m.stage_id = ?
             ORDER BY m.round, m.slot, m.leg`
          )
          .bind(stageId)
          .all<ElimPlaceholderRow>()
      ).results ?? [];
    if (rows.length === 0) continue;
    // 来源场次的参赛队名（bracket 里同一对的两条 leg 行队名相同；轮空来源只有一支队，也算已确定）
    const participants = (round: number, slot: number): string[] => {
      const row = rows.find((r) => r.round === round && r.slot === slot && r.leg !== 2);
      if (!row) return [];
      return [row.home_name, row.away_name]
        .map((n) => (typeof n === "string" ? n.trim() : ""))
        .filter(Boolean);
    };
    let cfg: unknown = null;
    let ctxLoaded = false;
    let ctx: Awaited<ReturnType<typeof loadQualifierContext>> | null = null;
    for (const r of rows) {
      if ((r.note ?? "") === BYE_NOTE) continue;
      if (r.home_entry_id != null && r.away_entry_id != null) continue;
      const ph: { home: string | null; away: string | null } = { home: null, away: null };
      if (r.round === 1) {
        if (!ctxLoaded) {
          ctxLoaded = true;
          try {
            cfg = JSON.parse(stage.config_json || "{}");
          } catch {
            cfg = null;
          }
          ctx = await loadQualifierContext(db, tid, stageId, stage.config_json);
        }
        // 来源阶段没全部完赛时名次不作数（loadQualifierContext 会给空行）→ 一律回退「待定」，
        // 连 cross 的「A 组第 1」这类模板标签也不下发：席位还没定，标了反而误导
        if (ctx && ctx.stageKind !== "elim" && ctx.rows.length > 0) {
          const labels = firstRoundSeatLabels({
            config: cfg,
            sourceStageName: ctx.stageName,
            sourceStageKind: ctx.stageKind,
            sourceRows: ctx.rows,
            slot: r.slot,
          });
          ph.home = labels.home;
          ph.away = labels.away;
        }
      } else {
        const isThird = (r.note ?? "") === "季军赛";
        const f1 = isThird ? 1 : r.slot * 2 - 1;
        const f2 = isThird ? 2 : r.slot * 2;
        const names1 = participants(r.round - 1, f1);
        const names2 = participants(r.round - 1, f2);
        ph.home = names1.length > 0 ? names1.join("/") : null;
        ph.away = names2.length > 0 ? names2.join("/") : null;
      }
      // 次回合主客对调（与 slotRows / 晋级器同口径）：leg2 行的主队来自下一个来源场次
      if (r.leg === 2) {
        const swap = ph.home;
        ph.home = ph.away;
        ph.away = swap;
      }
      if (r.home_entry_id != null) ph.home = null;
      if (r.away_entry_id != null) ph.away = null;
      if (ph.home || ph.away) out.set(r.id, ph);
    }
  }
  return out;
}

function buildPublicMatchMeta(rows: PubMatchRow[]): PublicMatchMeta {
  const stages = [...new Set(rows.map((r) => r.stage_id))].sort((a, b) => a - b);
  const rounds = [...new Set(rows.map((r) => r.round))].sort((a, b) => a - b);
  const seen = new Set<string>();
  const stageRounds: [number, number][] = [];
  for (const r of rows) {
    const key = `${r.stage_id}:${r.round}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stageRounds.push([r.stage_id, r.round]);
  }
  stageRounds.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { stages, rounds, stageRounds };
}

/** 读取赛事全部公开赛程行，并一次性备齐 live 比分、事件、淘汰赛占位与元信息。 */
export async function loadPublicMatchData(db: D1Database, tid: number): Promise<PublicMatchData> {
  const rowsRes = await db
    .prepare(
      `${MATCH_COLS}
       ${MATCH_FROM}
       WHERE s.tournament_id = ?
       ORDER BY s.sort_order, m.round, m.slot, m.leg`
    )
    .bind(tid)
    .all<PubMatchRow>();
  const rows = rowsRes.results ?? [];

  const sideByEvent = new Map<string, "home" | "away">();
  for (const r of rows) {
    if (r.home_entry_id !== null) sideByEvent.set(`${r.id}:${r.home_entry_id}`, "home");
    if (r.away_entry_id !== null) sideByEvent.set(`${r.id}:${r.away_entry_id}`, "away");
  }

  const elimStageIds = [...new Set(rows.filter((r) => r.stage_kind === "elim").map((r) => r.stage_id))];
  const [liveScores, eventsByMatch, placeholders] = await Promise.all([
    rows.some((r) => r.status === "live")
      ? fetchLiveScores(db, tid, sideByEvent)
      : Promise.resolve(new Map<number, { home: number; away: number }>()),
    fetchPublicEvents(db, rows),
    elimStageIds.length > 0
      ? buildElimPlaceholders(db, tid, elimStageIds)
      : Promise.resolve(new Map<number, { home: string | null; away: string | null }>()),
  ]);

  return { rows, liveScores, eventsByMatch, placeholders, meta: buildPublicMatchMeta(rows) };
}

/** 按 stage/round 过滤行并渲染 MatchDTO；无过滤时不附带事件（兼容旧路径）。 */
export function renderPublicMatches(
  data: PublicMatchData,
  filter: PublicMatchFilter
): { matches: MatchDTO[] } {
  const rows = data.rows.filter(
    (r) =>
      (filter.stageId === null || r.stage_id === filter.stageId) &&
      (filter.round === null || r.round === filter.round)
  );
  const includeEvents = filter.stageId !== null || filter.round !== null;
  const eventsByMatch = includeEvents
    ? data.eventsByMatch
    : new Map<number, PublicMatchEventDTO[]>();
  const matches = rows.map((r) => {
    const m = toPubMatch(r, data.liveScores, eventsByMatch);
    const p = data.placeholders.get(m.id);
    if (p) {
      m.homePlaceholder = p.home;
      m.awayPlaceholder = p.away;
    }
    return m;
  });
  return { matches };
}

export async function listPublicMatches(
  db: D1Database,
  tid: number,
  filter: PublicMatchFilter
): Promise<{ matches: MatchDTO[] }> {
  return renderPublicMatches(await loadPublicMatchData(db, tid), filter);
}

/** 过滤条件是否落在当前赛程元信息内（全量恒为 true；pair 需真实存在）。 */
export function isPublicMatchQueryInMeta(meta: PublicMatchMeta, filter: PublicMatchFilter): boolean {
  const { stageId, round } = filter;
  if (stageId === null && round === null) return true;
  if (stageId !== null && !meta.stages.includes(stageId)) return false;
  if (round !== null && !meta.rounds.includes(round)) return false;
  if (stageId !== null && round !== null) {
    return meta.stageRounds.some(([s, r]) => s === stageId && r === round);
  }
  return true;
}
