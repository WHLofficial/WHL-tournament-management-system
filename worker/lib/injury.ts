// 伤停派生层：与 suspension.ts 同思路，纯派生不落状态列。
// 「伤停中」= 某条登记勾选的缺阵比赛里仍有 pending/live 场；
// 「伤愈进度」= 已完赛的缺阵场 / 总勾选场（勾了 0 场视为已伤愈，仅存档）。
// 删事件、改勾选、补录后下次计算自动生效，无反冲逻辑。
import type {
  AdminInjuryMissDTO,
  InjuryEventCandidateDTO,
  InjuryMissCandidateDTO,
  InjuryMissDTO,
  InjuryRecalcDiff,
  InjurySeverity,
  InjuryStatusDTO,
  InjuryWatchDTO,
  InjuryWatchGroupDTO,
  InjuryWindowBacklog,
  MatchEventType,
  PublicAbsenceDTO,
} from "../../shared/types";
import {
  INJURY_CATALOG_VERSION,
  severityOfEventType,
  type InjuryDrawV2,
} from "../../shared/injuries";
import { absoluteDay } from "./injuryCalendar";
import {
  deriveInjuryState,
  listInjuryWindowBacklog,
  loadTeamSeasonClocks,
  computeInjuryHealConflict,
  type BacklogTarget,
  type TeamSeasonClock,
} from "./injuryLifecycle";
import { positionGroupOf, POSITION_GROUP_LABEL } from "../../shared/roster";
import type { PlayerMeta } from "../../shared/types";
import { mediaUrl } from "./media";

interface InjuryRow {
  id: number;
  team_id: number;
  player_id: number;
  event_id: number;
  injury_name: string | null;
  note: string | null;
  created_at: string;
  out_days: number | null;
  return_day: number | null;
  calendar_season_id: number | null;
  auto_expand: number;
  random_source: "crypto" | "random.org" | null;
  draw_json: string | null;
  // 生命周期列（migration 0041，spec §7.1）：旧测试夹具可缺省。
  healed_at?: string | null;
  healed_source?: "auto" | "manual" | null;
  auto_heal_paused?: number;
  last_recalc_at?: string | null;
  last_recalc_diff?: string | null;
  legacy_lifecycle?: number;
  // 事件场当前开球日（spec §7.3：injuryDay 不落库，由事件场算）
  kickoff_week?: number | null;
  kickoff_day?: number | null;
  event_type: "injury_minor" | "injury_major";
  event_minute: number | null;
  player_name: string;
  player_attrs: string | null;
  team_name?: string;
  team_logo_key?: string | null;
  // 球队快照与展示队（migration 0042，spec §4.3）：没带这些列的 SELECT 按 undefined 容错。
  team_name_snapshot?: string | null;
  team_logo_key_snapshot?: string | null;
  current_team_id?: number | null;
  season_end_team_id?: number | null;
  season_end_team_name_snapshot?: string | null;
  season_end_team_logo_key_snapshot?: string | null;
  display_team_id?: number | null;
  display_team_name?: string | null;
  display_team_logo_key?: string | null;
  from_match_id: number;
  from_tournament_id: number;
  from_tournament_name: string;
  from_round: number;
  from_stage_kind: "elim" | "round_robin" | "group" | "qualifier";
  from_opponent_name: string | null;
}

export interface MissRow {
  injury_id: number;
  match_id: number;
  tournament_id: number;
  tournament_name: string;
  round: number;
  stage_kind: "elim" | "round_robin" | "group" | "qualifier";
  status: "pending" | "live" | "finished";
  source: "manual" | "auto";
  kickoff_week: number | null;
  kickoff_day: number | null;
  kickoff_time: string | null;
}

/** 缺阵行 → 管理端 DTO（公开端由 toPublic 另行裁剪，不带这些字段）。 */
function missRowToDTO(m: MissRow): AdminInjuryMissDTO {
  return {
    matchId: m.match_id,
    tournamentId: m.tournament_id,
    tournamentName: m.tournament_name,
    round: m.round,
    stageKind: m.stage_kind,
    status: m.status,
    source: m.source ?? "manual",
    kickoffWeek: m.kickoff_week ?? null,
    kickoffDay: m.kickoff_day ?? null,
    kickoffTime: m.kickoff_time ?? null,
    dayIndex:
      m.kickoff_week != null && m.kickoff_day != null
        ? absoluteDay(m.kickoff_week, m.kickoff_day)
        : null,
  };
}

/** 公开 watch 只输出基础缺阵字段；source、kickoff 系列与 dayIndex 仅管理端可见（spec §7.5）。 */
function publicMissDTO(m: InjuryMissDTO): InjuryMissDTO {
  return {
    matchId: m.matchId,
    tournamentId: m.tournamentId,
    tournamentName: m.tournamentName,
    round: m.round,
    stageKind: m.stageKind,
    status: m.status,
  };
}

/** draw_json 只存审计元数据；坏 JSON 当没有，不让一条脏数据把整页列表带崩。 */
function parseDrawJson(raw: string | null): InjuryDrawV2 | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (v == null || typeof v !== "object") return null;
    const draw = v as InjuryDrawV2;
    // 旧目录版本抽出的 draw 保留可读，但要在管理端标成过期（spec §7.2）。
    if (draw.catalogVersion !== INJURY_CATALOG_VERSION) draw.catalogStale = true;
    return draw;
  } catch {
    return null;
  }
}

// 0042 球队快照与展示队（spec 2026-12-06 §4.3）：三处管理端列表查询同形。
// season_end_* 快照只在 season_end_team_id 非空时参与；该列被 SET NULL 后回退展示队现行名，
// 避免出现「id 是甲队、名字是乙队」。
const DISPLAY_TEAM_SELECT = `i.team_name_snapshot, i.team_logo_key_snapshot,
                i.current_team_id, i.season_end_team_id,
                i.season_end_team_name_snapshot, i.season_end_team_logo_key_snapshot,
                COALESCE(i.season_end_team_id, i.current_team_id, i.team_id) AS display_team_id,
                CASE WHEN i.season_end_team_id IS NOT NULL
                     THEN COALESCE(i.season_end_team_name_snapshot, display_team.name)
                     ELSE COALESCE(display_team.name, i.team_name_snapshot, tm.name) END AS display_team_name,
                CASE WHEN i.season_end_team_id IS NOT NULL
                     THEN COALESCE(i.season_end_team_logo_key_snapshot, display_team.logo_key)
                     ELSE COALESCE(display_team.logo_key, i.team_logo_key_snapshot, tm.logo_key) END AS display_team_logo_key`;

const DISPLAY_TEAM_JOIN = `LEFT JOIN team display_team
       ON display_team.id = COALESCE(i.season_end_team_id, i.current_team_id, i.team_id)`;

// 某队（可跨赛事）全部伤停登记。teamId 为 entry 维度背后的 team id；
// fromLabel 组装成「赛事名 · 第N轮」供管理端展示。
// 球队转会后按展示队（season_end ?? current ?? event）筛选：旧队不再占位、新队能看到。
export async function listTeamInjuries(
  db: D1Database,
  teamId: number
): Promise<InjuryStatusDTO[]> {
  const injuries = await db
    .prepare(
      `SELECT i.id, i.team_id, i.player_id, i.event_id, i.injury_name, i.note, i.created_at, i.out_days, i.return_day, i.calendar_season_id,
                i.auto_expand, i.random_source, i.draw_json,
                i.healed_at, i.healed_source, i.auto_heal_paused,
                i.last_recalc_at, i.last_recalc_diff, i.legacy_lifecycle,
                fm.kickoff_week, fm.kickoff_day,
                me.type AS event_type, me.minute AS event_minute,
                p.name AS player_name, pm.attrs AS player_attrs, tm.name AS team_name, tm.logo_key AS team_logo_key,
                fm.id AS from_match_id, ft.id AS from_tournament_id, ft.name AS from_tournament_name,
                fm.round AS from_round, fs.kind AS from_stage_kind,
                CASE WHEN fh.team_id = i.team_id THEN fa_team.name ELSE fh_team.name END AS from_opponent_name,
                ${DISPLAY_TEAM_SELECT}
         FROM injury i
         JOIN match_event me ON me.id = i.event_id
         JOIN player p ON p.id = i.player_id
         LEFT JOIN player_meta pm ON pm.fc_id = p.id
         JOIN team tm ON tm.id = i.team_id
         JOIN match fm ON fm.id = me.match_id
         LEFT JOIN entry fh ON fh.id = fm.home_entry_id
         LEFT JOIN entry fa ON fa.id = fm.away_entry_id
         LEFT JOIN team fh_team ON fh_team.id = fh.team_id
         LEFT JOIN team fa_team ON fa_team.id = fa.team_id
         JOIN stage fs ON fs.id = fm.stage_id
         JOIN tournament ft ON ft.id = fs.tournament_id
         ${DISPLAY_TEAM_JOIN}
         WHERE COALESCE(i.season_end_team_id, i.current_team_id, i.team_id) = ?
         ORDER BY i.created_at DESC, i.id DESC`
    )
    .bind(teamId)
    .all<InjuryRow>();
  const rows = injuries.results ?? [];
  // 缺阵行按已筛出的登记 id 取：筛选口径已换成展示队，再按 injury.team_id 取会漏掉转入球员。
  // 登记为空时不发 `IN ()` 查询（照 listActiveInjuries 的写法）。
  const misses = rows.length
    ? await missesForInjuryIds(db, rows.map((r) => r.id))
    : { results: [] as MissRow[] };
  return assemble(db, rows, misses.results ?? [], (r) => `${r.from_tournament_name} · 第${r.from_round}轮`);
}

// 赛事作用域：全部参赛队的登记，按 team_id 分组（v5.0.3）。
// 管理端比赛 tab 原来逐队打一次 ?teamId=，12~20 队就是 12~20 次请求；这里一次拉齐。
// SQL 与 listTeamInjuries 同形，只把「单队等值」换成「参赛队子查询」，DTO 形状保持一致。
export const TOURNAMENT_TEAM_INJURIES_SQL = `SELECT i.id, i.team_id, i.player_id, i.event_id, i.injury_name, i.note, i.created_at, i.out_days, i.return_day, i.calendar_season_id,
                i.auto_expand, i.random_source, i.draw_json,
                i.healed_at, i.healed_source, i.auto_heal_paused,
                i.last_recalc_at, i.last_recalc_diff, i.legacy_lifecycle,
                fm.kickoff_week, fm.kickoff_day,
                me.type AS event_type, me.minute AS event_minute,
                p.name AS player_name, pm.attrs AS player_attrs, tm.name AS team_name, tm.logo_key AS team_logo_key,
                fm.id AS from_match_id, ft.id AS from_tournament_id, ft.name AS from_tournament_name,
                fm.round AS from_round, fs.kind AS from_stage_kind,
                CASE WHEN fh.team_id = i.team_id THEN fa_team.name ELSE fh_team.name END AS from_opponent_name,
                ${DISPLAY_TEAM_SELECT}
         FROM injury i
         JOIN match_event me ON me.id = i.event_id
         JOIN player p ON p.id = i.player_id
         LEFT JOIN player_meta pm ON pm.fc_id = p.id
         JOIN team tm ON tm.id = i.team_id
         JOIN match fm ON fm.id = me.match_id
         LEFT JOIN entry fh ON fh.id = fm.home_entry_id
         LEFT JOIN entry fa ON fa.id = fm.away_entry_id
         LEFT JOIN team fh_team ON fh_team.id = fh.team_id
         LEFT JOIN team fa_team ON fa_team.id = fa.team_id
         JOIN stage fs ON fs.id = fm.stage_id
         JOIN tournament ft ON ft.id = fs.tournament_id
         ${DISPLAY_TEAM_JOIN}
         WHERE i.team_id IN (SELECT team_id FROM entry WHERE tournament_id = ?)
           AND i.healed_at IS NULL
         ORDER BY i.created_at DESC, i.id DESC`;

export async function listTournamentTeamInjuries(
  db: D1Database,
  tournamentId: number
): Promise<Map<number, InjuryStatusDTO[]>> {
  const [injuries, misses] = await Promise.all([
    db.prepare(TOURNAMENT_TEAM_INJURIES_SQL).bind(tournamentId).all<InjuryRow>(),
    missesForTournament(db, tournamentId),
  ]);
  const byTeam = new Map<number, InjuryStatusDTO[]>();
  const dtos = await assemble(db, injuries.results ?? [], misses.results ?? [], (r) => `${r.from_tournament_name} · 第${r.from_round}轮`);
  // 赛事管理页仍按受伤队归档（spec §7.4）：分组键是 teamId（受伤队），不是展示队。
  for (const inj of dtos) {
    const list = byTeam.get(inj.teamId);
    if (list) list.push(inj);
    else byTeam.set(inj.teamId, [inj]);
  }
  return byTeam;
}

// 公开端：单场比赛（赛前情报/详情页）双方当前缺阵名单。
// 每条登记若勾选了该场即入列，附带伤情（名称/档位/伤愈进度）。
// 公开端 DTO（PublicAbsenceDTO / InjuryWatchDTO / InjuryWatchGroupDTO）定义在 shared/types.ts，
// 前端与管理端共用一份形状；这里转出，老的 `from "../lib/injury"` 导入不受影响
// 管理端集中页：不限队伍的全部登记（带队名，赛事/球队筛在前端做——数据量小）
export async function listAllInjuries(db: D1Database): Promise<InjuryStatusDTO[]> {
  const [injuries, misses] = await Promise.all([
    db
      .prepare(
        `SELECT i.id, i.team_id, i.player_id, i.event_id, i.injury_name, i.note, i.created_at, i.out_days, i.return_day, i.calendar_season_id,
                i.auto_expand, i.random_source, i.draw_json,
                i.healed_at, i.healed_source, i.auto_heal_paused,
                i.last_recalc_at, i.last_recalc_diff, i.legacy_lifecycle,
                fm.kickoff_week, fm.kickoff_day,
                me.type AS event_type, me.minute AS event_minute,
                p.name AS player_name, pm.attrs AS player_attrs, tm.name AS team_name, tm.logo_key AS team_logo_key,
                fm.id AS from_match_id, ft.id AS from_tournament_id, ft.name AS from_tournament_name,
                fm.round AS from_round, fs.kind AS from_stage_kind,
                CASE WHEN fh.team_id = i.team_id THEN fa_team.name ELSE fh_team.name END AS from_opponent_name,
                ${DISPLAY_TEAM_SELECT}
         FROM injury i
         JOIN match_event me ON me.id = i.event_id
         JOIN player p ON p.id = i.player_id
         LEFT JOIN player_meta pm ON pm.fc_id = p.id
         JOIN team tm ON tm.id = i.team_id
         JOIN match fm ON fm.id = me.match_id
         LEFT JOIN entry fh ON fh.id = fm.home_entry_id
         LEFT JOIN entry fa ON fa.id = fm.away_entry_id
         LEFT JOIN team fh_team ON fh_team.id = fh.team_id
         LEFT JOIN team fa_team ON fa_team.id = fa.team_id
         JOIN stage fs ON fs.id = fm.stage_id
         JOIN tournament ft ON ft.id = fs.tournament_id
         ${DISPLAY_TEAM_JOIN}
         ORDER BY i.created_at DESC, i.id DESC`
      )
      .all<InjuryRow & { team_name: string }>(),
    missesAll(db),
  ]);
  return assemble(db, injuries.results ?? [], misses.results ?? [], () => "");
}

// 管理端集中页：已记伤病事件、但还没建伤停登记的事件（「待登记」清单）
export async function listRegistrableInjuryEvents(
  db: D1Database
): Promise<InjuryEventCandidateDTO[]> {
  const r = await db
    .prepare(
      `SELECT me.id AS event_id, me.match_id, me.type AS event_type, me.minute,
              t2.id AS tournament_id, t2.name AS tournament_name,
              s.kind AS stage_kind, m.round, m.status AS match_status, m.finished_at,
              t.id AS team_id, t.name AS team_name,
              p.id AS player_id, p.name AS player_name, pm.attrs AS player_attrs,
              CASE WHEN e1.team_id = t.id THEN ea.name ELSE eh.name END AS opponent_name
       FROM match_event me
       JOIN match m ON m.id = me.match_id
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t2 ON t2.id = s.tournament_id
       JOIN entry e1 ON e1.id = m.home_entry_id
       JOIN team eh ON eh.id = e1.team_id
       LEFT JOIN entry e2 ON e2.id = m.away_entry_id
       LEFT JOIN team ea ON ea.id = e2.team_id
       JOIN entry e ON e.id = me.entry_id
       JOIN team t ON t.id = e.team_id
       LEFT JOIN player p ON p.id = me.player_id
       LEFT JOIN player_meta pm ON pm.fc_id = p.id
       LEFT JOIN injury i ON i.event_id = me.id
       WHERE me.type IN ('injury_minor', 'injury_major') AND i.id IS NULL
       ORDER BY m.finished_at DESC, me.id DESC`,
    )
    .all<{
      event_id: number;
      match_id: number;
      event_type: "injury_minor" | "injury_major";
      minute: number | null;
      tournament_id: number;
      tournament_name: string;
      stage_kind: "elim" | "round_robin" | "group" | "qualifier";
      round: number;
      match_status: "pending" | "live" | "finished";
      finished_at: string | null;
      team_id: number;
      team_name: string;
      player_id: number | null;
      player_name: string | null;
      opponent_name: string | null;
    }>();
  return (r.results ?? []).map((x) => ({
    eventId: x.event_id,
    matchId: x.match_id,
    tournamentId: x.tournament_id,
    tournamentName: x.tournament_name,
    round: x.round,
    stageKind: x.stage_kind,
    matchStatus: x.match_status,
    teamId: x.team_id,
    teamName: x.team_name,
    playerId: x.player_id,
    playerName: x.player_name,
    severity: severityOfEventType(x.event_type),
    minute: x.minute,
    opponentName: x.opponent_name,
    finishedAt: x.finished_at,
  }));
}

export type {
  InjuryWatchDTO,
  InjuryWatchGroupDTO,
  PublicAbsenceDTO,
  TournamentInjuriesResp,
} from "../../shared/types";

// 两队伤停，按队分组返回（home/away 各一列）。
// 缺阵行驱动（spec §7.1）：谁勾了这场谁就在，不再按登记时的队筛——转会后新队的比赛也能命中。
// 分组用缺阵行所属队 im.team_id（历史空行回退 i.team_id）；既不是主队也不是客队的行不出现在该场。
// matchStatus（spec 2026-12-05 §12）：非 finished 时过滤已伤愈登记；finished 保留历史缺阵。
export async function listMatchAbsences(
  db: D1Database,
  matchId: number,
  homeTeamId: number | null,
  awayTeamId: number | null,
  matchStatus?: "pending" | "live" | "finished" | null
): Promise<{ home: PublicAbsenceDTO[]; away: PublicAbsenceDTO[] }> {
  if (homeTeamId == null && awayTeamId == null) return { home: [], away: [] };
  const healedFilter = matchStatus === "finished" ? "" : " AND i.healed_at IS NULL";
  const injuries = await db
    .prepare(
      `SELECT i.id, i.team_id, i.player_id, i.event_id, i.injury_name, i.note, i.created_at, i.out_days, i.return_day, i.calendar_season_id,
              i.auto_expand, i.random_source, i.draw_json,
              i.healed_at, i.healed_source, i.auto_heal_paused,
              i.last_recalc_at, i.last_recalc_diff, i.legacy_lifecycle,
              fm.kickoff_week, fm.kickoff_day,
              me.type AS event_type, me.minute AS event_minute,
              p.name AS player_name, pm.attrs AS player_attrs,
              fm.id AS from_match_id, ft.id AS from_tournament_id, ft.name AS from_tournament_name,
              fm.round AS from_round, fs.kind AS from_stage_kind,
              CASE WHEN fh.team_id = i.team_id THEN fa_team.name ELSE fh_team.name END AS from_opponent_name,
              COALESCE(im.team_id, i.team_id) AS miss_team_id
       FROM injury_miss im
       JOIN injury i ON i.id = im.injury_id
       JOIN match_event me ON me.id = i.event_id
       JOIN player p ON p.id = i.player_id
       LEFT JOIN player_meta pm ON pm.fc_id = p.id
       JOIN match fm ON fm.id = me.match_id
       LEFT JOIN entry fh ON fh.id = fm.home_entry_id
       LEFT JOIN entry fa ON fa.id = fm.away_entry_id
       LEFT JOIN team fh_team ON fh_team.id = fh.team_id
       LEFT JOIN team fa_team ON fa_team.id = fa.team_id
       JOIN stage fs ON fs.id = fm.stage_id
       JOIN tournament ft ON ft.id = fs.tournament_id
       WHERE im.match_id = ?${healedFilter}`
    )
    .bind(matchId)
    .all<InjuryRow & { miss_team_id: number }>();
  const rows = injuries.results ?? [];
  const injuriesById = new Map(rows.map((r) => [r.id, r]));
  const misses = injuriesById.size > 0 ? await missesForInjuryIds(db, [...injuriesById.keys()]) : null;
  const byId = assembleRaw(rows, misses?.results ?? []);
  const home: PublicAbsenceDTO[] = [];
  const away: PublicAbsenceDTO[] = [];
  for (const row of rows) {
    const inj = byId.get(row.id);
    if (!inj) continue;
    const missTeamId = row.miss_team_id ?? row.team_id;
    if (missTeamId === homeTeamId) home.push(toPublic(inj));
    else if (missTeamId === awayTeamId) away.push(toPublic(inj));
  }
  home.sort((a, b) => b.recoverPercent - a.recoverPercent || a.playerName.localeCompare(b.playerName, "zh"));
  away.sort((a, b) => b.recoverPercent - a.recoverPercent || a.playerName.localeCompare(b.playerName, "zh"));
  return { home, away };
}

// 伤停动态板块（榜单 tab）：全平台（或某队）「伤停中」球员，按队分组。
// 每条登记若还有未打完的缺阵场即在列；跨赛事标注赛事名。
// 队名与队伍筛选走「当前开放窗口」（设计 §4.6）：转出球员不再占旧队、转入球员新队能看到
// 仍生效的伤停；injury.team_id 仍是登记时的历史事实，只给管理端全量与比赛缺阵用。
export async function listActiveInjuries(
  db: D1Database,
  teamId?: number
): Promise<InjuryWatchDTO[]> {
  const injuries = await db
    .prepare(
      `SELECT i.id, ct.id AS team_id, i.player_id, i.event_id, i.injury_name, i.note, i.created_at, i.out_days, i.return_day, i.calendar_season_id,
                i.auto_expand, i.random_source, i.draw_json,
              me.type AS event_type, me.minute AS event_minute,
              p.name AS player_name, pm.attrs AS player_attrs, ct.name AS team_name,
              fm.id AS from_match_id, ft.id AS from_tournament_id, ft.name AS from_tournament_name,
              fm.round AS from_round, fs.kind AS from_stage_kind,
                CASE WHEN fh.team_id = i.team_id THEN fa_team.name ELSE fh_team.name END AS from_opponent_name
       FROM injury i
       JOIN match_event me ON me.id = i.event_id
       JOIN player p ON p.id = i.player_id
         LEFT JOIN player_meta pm ON pm.fc_id = p.id
       LEFT JOIN team ct ON ct.id = (
         SELECT h.team_id FROM player_team_history h
         WHERE h.player_id = i.player_id AND h.left_at IS NULL
         ORDER BY h.joined_at DESC, h.id DESC LIMIT 1
       )
       JOIN match fm ON fm.id = me.match_id
         LEFT JOIN entry fh ON fh.id = fm.home_entry_id
         LEFT JOIN entry fa ON fa.id = fm.away_entry_id
         LEFT JOIN team fh_team ON fh_team.id = fh.team_id
         LEFT JOIN team fa_team ON fa_team.id = fa.team_id
       JOIN stage fs ON fs.id = fm.stage_id
       JOIN tournament ft ON ft.id = fs.tournament_id
       WHERE ${teamId != null ? "ct.id = ?" : "ct.id IS NOT NULL"}
         AND i.healed_at IS NULL`
    )
    .bind(...(teamId != null ? [teamId] : []))
    .all<InjuryRow & { team_name: string }>();
  const rows = injuries.results ?? [];
  // 缺阵场按已筛出的登记 id 取：这里已按现役窗口筛人，再按 injury.team_id 筛会漏掉
  // 转入球员的缺阵进度（人被查出来、misses 却为空，就会误判成已伤愈而不显示）
  const misses = rows.length
    ? await missesForInjuryIds(db, rows.map((r) => r.id))
    : { results: [] as MissRow[] };
  const out: InjuryWatchDTO[] = [];
  for (const inj of assembleRaw(rows, misses.results ?? [], (r) => (r as InjuryRow & { team_name: string }).team_name).values()) {
    const remaining = inj.misses.filter((m) => m.status !== "finished");
    if (remaining.length === 0) continue; // 已伤愈，不在「伤停中」
    out.push({
      playerId: inj.playerId,
      playerName: inj.playerName,
      teamId: inj.teamId,
      teamName: inj.teamName,
      severity: inj.severity,
      injuryName: inj.injuryName,
      note: inj.note,
      recoverPercent: inj.recoverPercent,
      misses: [...remaining, ...inj.misses.filter((m) => m.status === "finished")].map(publicMissDTO),
      injuredInLabel: inj.fromLabel,
    });
  }
  out.sort((a, b) => {
    // 重伤档在前（更值得关注），同档按进度低在前（刚伤的先看）
    if (a.severity !== b.severity) return a.severity === "major" ? -1 : 1;
    return a.recoverPercent - b.recoverPercent || a.playerName.localeCompare(b.playerName, "zh");
  });
  return out;
}

// 伤病榜「伤停中」徽标用：全平台仍在伤停中的球员 id 集合（跨赛事，球员在哪儿伤的都算）。
// 调用方只要一个 Set，所以别走 listActiveInjuries——那条路要 7 表 join 全 injury + 全 injury_miss 扫描
// （v5.0.2 实测 436 行/次）只为 map 出 player_id。这条 EXISTS 半连接只回 id，
// 走 injury_miss 的唯一索引 + match 主键点查，实测 106 行。
// 口径等价：missesAll 也是 INNER JOIN match（match_id 为空的缺阵记录同样不计），
// 「伤停中」= 缺阵场次里存在 status != 'finished' 的。
export const ACTIVE_INJURY_PLAYER_IDS_SQL = `SELECT DISTINCT i.player_id
       FROM injury i
       WHERE i.healed_at IS NULL
         AND EXISTS (
         SELECT 1 FROM injury_miss im
         JOIN match m ON m.id = im.match_id
         WHERE im.injury_id = i.id AND m.status != 'finished'
       )`;

export async function listActiveInjuryPlayerIds(db: D1Database): Promise<Set<number>> {
  const rows = await db.prepare(ACTIVE_INJURY_PLAYER_IDS_SQL).all<{ player_id: number }>();
  return new Set((rows.results ?? []).map((r) => r.player_id));
}

// 公开端「伤停动态」板块：某届赛事的参赛队里，仍在伤停中的登记，按队分组。
// 伤停本身跨赛事（某队可能在别处伤人），这里只按「参赛队」筛，赛事名在每条里标注。
export async function listTournamentActiveInjuries(
  db: D1Database,
  tid: number
): Promise<InjuryWatchGroupDTO[]> {
  const [all, teams] = await Promise.all([
    listActiveInjuries(db),
    db
      .prepare(
        `SELECT DISTINCT t.id, t.name, t.logo_key
         FROM entry e JOIN team t ON t.id = e.team_id
         WHERE e.tournament_id = ?`
      )
      .bind(tid)
      .all<{ id: number; name: string; logo_key: string | null }>(),
  ]);
  const groups = new Map<number, InjuryWatchGroupDTO>();
  for (const t of teams.results ?? []) {
    groups.set(t.id, { teamId: t.id, teamName: t.name, logoUrl: mediaUrl(t.logo_key), injuries: [] });
  }
  for (const inj of all) {
    groups.get(inj.teamId)?.injuries.push(inj);
  }
  // 有伤停的队排前面（按队名稳定排序），空队不返回
  return [...groups.values()]
    .filter((g) => g.injuries.length > 0)
    .sort((a, b) => a.teamName.localeCompare(b.teamName, "zh"));
}

// 某事件时间窗内新出现的伤病（新闻周报/轮条用）：
// 窗口 = 赛事在该窗口内完赛的比赛（与 buildWeekly 口径一致按 finished_at），
// 挂在这些比赛上的 injury_minor/injury_major 事件且已建登记。
export interface InjuryFact {
  eventId: number;
  injuryId: number | null; // 有伤停登记才有值
  playerId: number;
  playerName: string;
  teamId: number;
  teamName: string;
  severity: InjurySeverity;
  injuryName: string | null;
  matchId: number;
  stageId: number;
  round: number;
  tournamentId: number;
  tournamentName: string;
  finishedAt: string | null;
  outMatches: number; // 登记里还挂着的未完赛缺阵场次；无登记为 0
}

// 伤情事实底表：伤病事件为事实源，登记（injury）只补伤名与缺阵状态。
// 事件没记球员/所属队就列不出名字，与伤病榜口径一致，直接不取。
const INJURY_FACT_SELECT = `
  SELECT me.id AS event_id, i.id AS injury_id,
         me.player_id, p.name AS player_name, pm.attrs AS player_attrs, t.id AS team_id, t.name AS team_name,
         me.type, i.injury_name,
         m.id AS match_id, m.stage_id, m.round, m.finished_at,
         s.tournament_id, tt.name AS tournament_name,
         (SELECT COUNT(*) FROM injury_miss im
            JOIN match m2 ON m2.id = im.match_id
           WHERE im.injury_id = i.id AND m2.status != 'finished'
             AND i.healed_at IS NULL) AS out_matches
  FROM match_event me
  JOIN match m ON m.id = me.match_id
  JOIN stage s ON s.id = m.stage_id
  JOIN tournament tt ON tt.id = s.tournament_id
  JOIN entry e ON e.id = me.entry_id
  JOIN team t ON t.id = e.team_id
  JOIN player p ON p.id = me.player_id
       LEFT JOIN player_meta pm ON pm.fc_id = p.id
  LEFT JOIN injury i ON i.event_id = me.id
  WHERE me.type IN ('injury_minor', 'injury_major') AND tt.status != 'draft'`;

async function injuryFacts(
  db: D1Database,
  where: string,
  binds: (string | number)[]
): Promise<InjuryFact[]> {
  const r = await db
    .prepare(`${INJURY_FACT_SELECT} AND ${where} ORDER BY m.finished_at, me.id`)
    .bind(...binds)
    .all<{
      event_id: number;
      injury_id: number | null;
      player_id: number;
      player_name: string;
      team_id: number;
      team_name: string;
      type: MatchEventType;
      injury_name: string | null;
      match_id: number;
      stage_id: number;
      round: number;
      tournament_id: number;
      tournament_name: string;
      finished_at: string | null;
      out_matches: number;
    }>();
  return (r.results ?? []).map((row) => ({
    eventId: row.event_id,
    injuryId: row.injury_id,
    playerId: row.player_id,
    playerName: row.player_name,
    teamId: row.team_id,
    teamName: row.team_name,
    severity: severityOfEventType(row.type as "injury_minor" | "injury_major"),
    injuryName: row.injury_name,
    matchId: row.match_id,
    stageId: row.stage_id,
    round: row.round,
    tournamentId: row.tournament_id,
    tournamentName: row.tournament_name,
    finishedAt: row.finished_at,
    outMatches: row.out_matches ?? 0,
  }));
}

// 某一轮里的伤情（轮次伤情快讯条用；轮次的完赛判定由调用方负责）
// 用 match_id 子查询而不是 m.stage_id / m.round：后者让规划器按 idx_match_event_type_time(type=?)
// 驱动、每轮都要扫全部伤情事件；实测该轮 93 → 79 行。必须是子查询而不是由调用方传「已完赛场次 id」——
// buildRoundRecap 的轮次可能未完赛，传已完赛 id 会漏掉 live 场次的伤情。
export function injuriesInRound(
  db: D1Database,
  stageId: number,
  round: number
): Promise<InjuryFact[]> {
  return injuryFacts(db, "me.match_id IN (SELECT id FROM match WHERE stage_id = ? AND round = ?)", [
    stageId,
    round,
  ]);
}

// 时间窗口里的伤情（按完赛时刻，与 fetchFinishedWindow / weekMatches 同口径：左闭右开）；
// 传 tournamentId 只取该届，不传则跨赛事（周报用）。
// 两分支均补 m.status = 'finished'（BUG_REPORTS.md:189）：补录/改期会留下陈旧 finished_at 的
// 未开赛场，不过滤会把伤情错归进周报窗口。
export function injuriesInWindow(
  db: D1Database,
  fromIso: string, // 含（>=）
  toIso: string, // 不含（<）
  tournamentId?: number
): Promise<InjuryFact[]> {
  return tournamentId == null
    ? injuryFacts(db, "m.status = 'finished' AND m.finished_at >= ? AND m.finished_at < ?", [
        fromIso,
        toIso,
      ])
    : injuryFacts(db, "s.tournament_id = ? AND m.status = 'finished' AND m.finished_at >= ? AND m.finished_at < ?", [
        tournamentId,
        fromIso,
        toIso,
      ]);
}

// 某队可勾选为缺阵的比赛：跨赛事全量（含已完赛，支持补录），登记面板用。
// away 可为 NULL 的未编排场用 LEFT JOIN 兜住（否则主队是它的场次会被漏掉）。
// 过滤写成 match 自身的 home/away_entry_id + IN 子查询，而不是 e1.team_id OR e2.team_id：
// 后者作用在 JOIN 出来的列上，规划器没有可用索引（实测全表扫 1326 行 → 140 行）。
// 语义等价：away 为空时 NULL IN (...) 不为真，与 LEFT JOIN 下 e2.team_id = ? 同效。
// 注意：D1 按 SQL 别名原样返列名，必须显式转到驼峰 DTO——漏转会让前端拿到 undefined
// 的 matchId（所有复选框共用一个 undefined 状态，点一场就全选）。
// 导出给 tests/d1-read-plan.test.ts 跑 EXPLAIN QUERY PLAN 用（断言走 MULTI-INDEX OR、没有全表扫）
export const TEAM_MISS_CANDIDATES_SQL = `SELECT m.id AS match_id, t2.id AS tournament_id, t2.name AS tournament_name,
              m.round, s.kind AS stage_kind, m.status,
              eh.id AS home_team_id, eh.name AS home_team_name,
              ea.id AS away_team_id, ea.name AS away_team_name,
              m.kickoff_week, m.kickoff_day, m.kickoff_time
       FROM match m
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t2 ON t2.id = s.tournament_id
       JOIN entry e1 ON e1.id = m.home_entry_id
       JOIN team eh ON eh.id = e1.team_id
       LEFT JOIN entry e2 ON e2.id = m.away_entry_id
       LEFT JOIN team ea ON ea.id = e2.team_id
       WHERE m.home_entry_id IN (SELECT id FROM entry WHERE team_id = ?)
          OR m.away_entry_id IN (SELECT id FROM entry WHERE team_id = ?)
       ORDER BY t2.id, s.sort_order, m.round, m.slot, m.leg, m.id`;

export async function listTeamMissCandidates(
  db: D1Database,
  teamId: number,
): Promise<InjuryMissCandidateDTO[]> {
  const r = await db
    .prepare(TEAM_MISS_CANDIDATES_SQL)
    .bind(teamId, teamId)
    .all<{
      match_id: number;
      tournament_id: number;
      tournament_name: string;
      round: number;
      stage_kind: "elim" | "round_robin" | "group" | "qualifier";
      status: "pending" | "live" | "finished";
      home_team_id: number;
      home_team_name: string;
      away_team_id: number | null;
      away_team_name: string | null;
      kickoff_week: number | null;
      kickoff_day: number | null;
      kickoff_time: string | null;
    }>();
  const items = (r.results ?? []).map((x) => ({
    matchId: x.match_id,
    tournamentId: x.tournament_id,
    tournamentName: x.tournament_name,
    round: x.round,
    stageKind: x.stage_kind,
    status: x.status,
    homeTeamId: x.home_team_id,
    awayTeamId: x.away_team_id,
    homeTeamName: x.home_team_name,
    awayTeamName: x.away_team_name,
    kickoffWeek: x.kickoff_week ?? null,
    kickoffDay: x.kickoff_day ?? null,
    kickoffTime: x.kickoff_time ?? null,
    dayIndex:
      x.kickoff_week != null && x.kickoff_day != null
        ? absoluteDay(x.kickoff_week, x.kickoff_day)
        : null,
  })) satisfies InjuryMissCandidateDTO[];
  // spec §7.5：按 dayIndex / kickoffTime / id 排序，没有开球的排最后
  items.sort((a, b) => {
    if (a.dayIndex == null && b.dayIndex == null)
      return (a.kickoffTime ?? "").localeCompare(b.kickoffTime ?? "") || a.matchId - b.matchId;
    if (a.dayIndex == null) return 1;
    if (b.dayIndex == null) return -1;
    return (
      a.dayIndex - b.dayIndex ||
      (a.kickoffTime ?? "").localeCompare(b.kickoffTime ?? "") ||
      a.matchId - b.matchId
    );
  });
  return items;
}

// ---------- 组装（纯函数，可单测） ----------

// 按伤停登记 id 取缺阵场：伤停动态已按现役窗口筛人，缺阵场不能再用 injury.team_id 筛
function missesForInjuryIds(db: D1Database, ids: number[]): Promise<D1Result<MissRow>> {
  return db
    .prepare(
      `SELECT im.injury_id, im.match_id, t2.id AS tournament_id, t2.name AS tournament_name,
              m.round, s.kind AS stage_kind, m.status,
              im.source, m.kickoff_week, m.kickoff_day, m.kickoff_time
       FROM injury_miss im
       JOIN injury i ON i.id = im.injury_id
       JOIN match m ON m.id = im.match_id
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t2 ON t2.id = s.tournament_id
       WHERE im.injury_id IN (${ids.map(() => "?").join(",")})
       ORDER BY s.sort_order, m.round, m.slot, m.leg, m.id`
    )
    .bind(...ids)
    .all<MissRow>();
}

/** 单条登记的所有缺阵场（管理端保存/重算后回传的 misses）。 */
export async function listInjuryMissesById(
  db: D1Database,
  injuryId: number
): Promise<AdminInjuryMissDTO[]> {
  const r = await missesForInjuryIds(db, [injuryId]);
  return (r.results ?? []).map(missRowToDTO);
}

// 赛事作用域版：参赛队由 entry 子查询给出（v5.0.3，供 listTournamentTeamInjuries 用）
function missesForTournament(db: D1Database, tournamentId: number): Promise<D1Result<MissRow>> {
  return db
    .prepare(
      `SELECT im.injury_id, im.match_id, t2.id AS tournament_id, t2.name AS tournament_name,
              m.round, s.kind AS stage_kind, m.status,
              im.source, m.kickoff_week, m.kickoff_day, m.kickoff_time
       FROM injury_miss im
       JOIN injury i ON i.id = im.injury_id
       JOIN match m ON m.id = im.match_id
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t2 ON t2.id = s.tournament_id
       WHERE i.team_id IN (SELECT team_id FROM entry WHERE tournament_id = ?)
       ORDER BY s.sort_order, m.round, m.slot, m.leg, m.id`
    )
    .bind(tournamentId)
    .all<MissRow>();
}

function missesAll(db: D1Database): Promise<D1Result<MissRow>> {
  return db
    .prepare(
      `SELECT im.injury_id, im.match_id, t2.id AS tournament_id, t2.name AS tournament_name,
              m.round, s.kind AS stage_kind, m.status,
              im.source, m.kickoff_week, m.kickoff_day, m.kickoff_time
       FROM injury_miss im
       JOIN match m ON m.id = im.match_id
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t2 ON t2.id = s.tournament_id
       ORDER BY s.sort_order, m.round, m.slot, m.leg, m.id`
    )
    .all<MissRow>();
}

function positionLabel(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const attrs = JSON.parse(raw) as Record<string, unknown>;
    if (!attrs || typeof attrs !== "object") return null;
    const group = positionGroupOf({ attrs } as PlayerMeta);
    return group ? POSITION_GROUP_LABEL[group] : null;
  } catch {
    return null;
  }
}

// 原始行 → 组装（导出供单测）；teamNameOf 可注入队名（listActiveInjuries 需要）
export function assembleRaw(
  rows: (InjuryRow & { team_name?: string })[],
  misses: MissRow[],
  teamNameOf?: (r: InjuryRow & { team_name?: string }) => string
): Map<number, AssembledInjury> {
  const byId = new Map<number, AssembledInjury>();
  for (const r of rows) {
    // 队名/队徽优先用受伤时快照（0042）：队后来改名换徽，历史伤停仍显示受伤当时的样子。
    // 没带新列的老查询（listMatchAbsences 等）回退到 join 出来的现行名。
    const teamName = teamNameOf ? teamNameOf(r) : (r.team_name_snapshot ?? r.team_name ?? "");
    const teamLogoUrl = mediaUrl(r.team_logo_key_snapshot ?? r.team_logo_key ?? null);
    // 展示队 = season_end ?? current ?? event（spec §4.3）。不带 display_team_* 列的查询回退到受伤队，
    // 与旧行为一致。
    const displayTeamId = r.display_team_id ?? r.season_end_team_id ?? r.current_team_id ?? r.team_id;
    byId.set(r.id, {
      id: r.id,
      teamId: r.team_id,
      teamName,
      teamLogoUrl,
      displayTeamId,
      displayTeamName: r.display_team_name ?? teamName,
      displayTeamLogoUrl: r.display_team_logo_key !== undefined ? mediaUrl(r.display_team_logo_key) : teamLogoUrl,
      playerId: r.player_id,
      playerName: r.player_name,
      position: positionLabel(r.player_attrs),
      severity: severityOfEventType(r.event_type),
      injuryName: r.injury_name,
      note: r.note,
      createdAt: r.created_at,
      misses: [],
      recoverPercent: 0,
      fromLabel: `${r.from_tournament_name} · 第${r.from_round}轮`,
      fromOpponentName: r.from_opponent_name ?? null,
      fromMinute: r.event_minute ?? null,
      eventId: r.event_id,
      fromMatchId: r.from_match_id,
      outDays: r.out_days ?? null,
      returnDay: r.return_day ?? null,
      calendarSeasonId: r.calendar_season_id ?? null,
      autoExpand: r.auto_expand === 1,
      randomSource: r.random_source ?? null,
      draw: parseDrawJson(r.draw_json),
    });
  }
  for (const m of misses) {
    const inj = byId.get(m.injury_id);
    if (!inj) continue;
    inj.misses.push(missRowToDTO(m));
  }
  for (const inj of byId.values()) {
    const total = inj.misses.length;
    const done = inj.misses.filter((m) => m.status === "finished").length;
    inj.recoverPercent = total === 0 ? 0 : Math.round((done / total) * 100);
  }
  return byId;
}

interface AssembledInjury {
  id: number;
  teamId: number;
  teamName: string;
  teamLogoUrl: string | null;
  displayTeamId: number;
  displayTeamName: string;
  displayTeamLogoUrl: string | null;
  playerId: number;
  playerName: string;
  position: string | null;
  severity: InjurySeverity;
  injuryName: string | null;
  note: string | null;
  createdAt: string;
  misses: AdminInjuryMissDTO[];
  recoverPercent: number;
  fromLabel: string;
  fromOpponentName: string | null;
  fromMinute: number | null;
  eventId: number;
  fromMatchId: number;
  outDays: number | null;
  returnDay: number | null;
  calendarSeasonId: number | null;
  autoExpand: boolean;
  randomSource: "crypto" | "random.org" | null;
  draw: InjuryDrawV2 | null;
}

const EMPTY_CLOCK: TeamSeasonClock = {
  currentDay: null,
  seasonClosed: false,
  hasUnscheduled: false,
  matchCount: 0,
  hasEntry: false,
};

function parseDiffJson(raw: string | null): InjuryRecalcDiff | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as InjuryRecalcDiff) : null;
  } catch {
    return null;
  }
}

/**
 * 列表装饰（spec §10.2）：state 服务端派生、windowBacklog 一次批量查、healConflict 只给手动伤愈。
 * 不对每条登记单独 resolveEventSeason：injuryDay 直接取事件场的 kickoff_week/day。
 */
async function decorateLifecycle(
  db: D1Database,
  dtos: InjuryStatusDTO[],
  rows: Map<number, InjuryRow & { team_name?: string }>,
): Promise<void> {
  const lifecycleTeamId = (
    r: InjuryRow,
    seasonEnd: number | null | undefined,
    current: number | null | undefined,
  ): number => (r.auto_expand === 1 ? (seasonEnd ?? current ?? r.team_id) : r.team_id);
  const pairs: Array<{ teamId: number; seasonId: number }> = [];
  const seenPairs = new Set<string>();
  for (const dto of dtos) {
    const r = rows.get(dto.id);
    if (!r) continue;
    dto.healedAt = r.healed_at ?? null;
    dto.healedSource = r.healed_source ?? null;
    dto.autoHealPaused = r.auto_heal_paused === 1;
    dto.lastRecalcAt = r.last_recalc_at ?? null;
    dto.lastRecalcDiff = parseDiffJson(r.last_recalc_diff ?? null);
    dto.injuryDay =
      r.kickoff_week != null && r.kickoff_day != null
        ? absoluteDay(r.kickoff_week, r.kickoff_day)
        : null;
    if (dto.calendarSeasonId != null) {
      const teamId = lifecycleTeamId(r, r.season_end_team_id, r.current_team_id);
      const key = `${teamId}:${dto.calendarSeasonId}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        pairs.push({ teamId, seasonId: dto.calendarSeasonId });
      }
    }
  }

  const clocks = await loadTeamSeasonClocks(db, pairs);

  const targets: BacklogTarget[] = [];
  for (const dto of dtos) {
    if (
      dto.calendarSeasonId == null ||
      dto.injuryDay == null ||
      dto.returnDay == null ||
      dto.outDays == null
    ) {
      continue;
    }
    const r = rows.get(dto.id);
    if (!r) continue;
    targets.push({
      injuryId: dto.id,
      teamId: lifecycleTeamId(r, r.season_end_team_id, r.current_team_id),
      seasonId: dto.calendarSeasonId,
      eventMatchId: dto.fromMatchId,
      injuryDay: dto.injuryDay,
      returnDay: dto.returnDay,
    });
  }
  const targetIds = new Set(targets.map((t) => t.injuryId));
  let backlogs = new Map<number, InjuryWindowBacklog>();
  if (targets.length > 0) {
    try {
      backlogs = await listInjuryWindowBacklog(db, targets);
    } catch (err) {
      console.warn("injury_list_backlog_failed", err);
    }
  }

  for (const dto of dtos) {
    const r = rows.get(dto.id);
    const teamId = r ? lifecycleTeamId(r, r.season_end_team_id, r.current_team_id) : dto.teamId;
    const clock =
      dto.calendarSeasonId != null
        ? clocks.get(`${teamId}:${dto.calendarSeasonId}`) ?? EMPTY_CLOCK
        : EMPTY_CLOCK;
    const backlog = targetIds.has(dto.id)
      ? backlogs.get(dto.id) ?? { liveMatchIds: [], finishedMatchIds: [] }
      : null;
    dto.currentDay = clock.currentDay;
    dto.windowBacklog = backlog;
    const derived = deriveInjuryState(
      {
        healedAt: dto.healedAt ?? null,
        healedSource: dto.healedSource ?? null,
        injuryDay: dto.injuryDay ?? null,
        outDays: dto.outDays ?? null,
        returnDay: dto.returnDay ?? null,
        autoExpand: dto.autoExpand === true,
        autoHealPaused: dto.autoHealPaused === true,
        legacyLifecycle: r?.legacy_lifecycle === 1,
        misses: dto.misses.map((m) => ({ status: m.status })),
      },
      clock,
      backlog,
    );
    dto.state = derived.state;
    dto.stateReason = derived.reason;
    if (dto.healedSource === "manual") {
      dto.healConflict = await computeInjuryHealConflict(db, {
        id: dto.id,
        teamId,
        eventMatchId: dto.fromMatchId,
        outDays: dto.outDays ?? null,
        returnDay: dto.returnDay ?? null,
      });
    } else {
      dto.healConflict = null;
    }
  }
}

async function assemble(
  db: D1Database,
  rows: (InjuryRow & { team_name?: string })[],
  misses: MissRow[],
  fromLabelOf: (r: InjuryRow) => string,
  teamNameOf?: (r: InjuryRow & { team_name?: string }) => string,
): Promise<InjuryStatusDTO[]> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const dtos = [...assembleRaw(rows, misses, teamNameOf).values()].map((inj) => ({
    id: inj.id,
    teamId: inj.teamId,
    teamName: inj.teamName,
    teamLogoUrl: inj.teamLogoUrl,
    displayTeamId: inj.displayTeamId,
    displayTeamName: inj.displayTeamName,
    displayTeamLogoUrl: inj.displayTeamLogoUrl,
    playerId: inj.playerId,
    playerName: inj.playerName,
    position: inj.position,
    eventId: inj.eventId,
    severity: inj.severity,
    injuryName: inj.injuryName,
    note: inj.note,
    createdAt: inj.createdAt,
    fromMatchId: inj.fromMatchId,
    fromLabel: inj.fromLabel || fromLabelOf(byId.get(inj.id)!),
    fromOpponentName: inj.fromOpponentName,
    fromMinute: inj.fromMinute,
    misses: inj.misses,
    recoverPercent: inj.recoverPercent,
    outDays: inj.outDays,
    returnDay: inj.returnDay,
    calendarSeasonId: inj.calendarSeasonId,
    autoExpand: inj.autoExpand,
    randomSource: inj.randomSource,
    draw: inj.draw,
  }));
  await decorateLifecycle(db, dtos, byId);
  return dtos;
}

function toPublic(inj: AssembledInjury): PublicAbsenceDTO {
  return {
    playerId: inj.playerId,
    playerName: inj.playerName,
    teamId: inj.teamId,
    severity: inj.severity,
    injuryName: inj.injuryName,
    note: inj.note,
    recoverPercent: inj.recoverPercent,
  };
}
