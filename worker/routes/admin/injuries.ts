// 伤停登记路由：登记必须挂一次伤病事件（injury_minor / injury_major），
// 勾选缺阵比赛（可跨赛事、不限于未开赛——支持补录）。出阵不拦截，登记只是记录。
// 删伤病事件前必须先撤登记（spec 2026-12-05 §10.8，scoring.ts 会 409 injury_exists_in_event）。
// 伤停日历（spec 2026-12-05 §5）——登记可带 out_days/return_day，缺阵两模式：
//   auto   = 服务端按「同赛季 + 开球日落在 [D+1, D+N]（D < day < R，R=D+N+1）」展开；
//   manual = 手勾（跨赛事/补录），不自动增删。
import { Hono } from "hono";
import type { AppEnv, Bindings } from "../../env";
import { auditStmt } from "../../lib/audit";
import {
  listAllInjuries,
  listInjuryMissesById,
  listRegistrableInjuryEvents,
  listTeamInjuries,
  listTeamMissCandidates,
} from "../../lib/injury";
import {
  absoluteDay,
  loadOpenTeamId,
  planAutoExpansion,
  resolveEventSeason,
} from "../../lib/injuryCalendar";
import { durationPolicyOf } from "../../lib/injuryDraw";
import { enqueueFeedForChanges } from "../../lib/injury-recalc";
import {
  healInjury,
  loadInjuryLifecycleSnapshot,
  loadTeamSeasonClocks,
  recalcInjuryLifecycle,
  unhealInjury,
} from "../../lib/injuryLifecycle";
import {
  RandomSourceUnavailableError,
  drawInjuryWithRandomSource,
  type RandomSourceEnv,
} from "../../lib/randomSource";
import { enqueueReadModelRebuildSafe } from "../../lib/read-model";
import { enqueueFeedRebuild } from "../../lib/feed-control";
import {
  INJURY_CATALOG_VERSION,
  INJURY_HARD_MAX_OUT_DAYS,
  INJURY_MAX_OUT_DAYS,
  InjuryCatalogGapError,
  findInjuryCatalog,
  severityOfEventType,
} from "../../../shared/injuries";
import type {
  InjuryCalendarReason,
  InjuryCandidatesResp,
  InjuryConfigResp,
  InjuryDrawV2,
  InjuryEventCandidatesResp,
  InjuryRandomSource,
  InjuryRecalcResp,
  InjuryRollResp,
  InjurySaveResp,
  InjuryStatusDTO,
} from "../../../shared/types";

const app = new Hono<AppEnv>();

type InjuryEventRef = {
  id: number;
  entry_id: number;
  player_id: number | null;
  type: string;
  match_id: number;
  team_id: number;
  team_name: string | null;
  team_logo_key: string | null;
};

const EVENT_NOT_FOUND = "伤病事件不存在（只支持 injury_minor / injury_major）";

async function loadInjuryEvent(
  db: D1Database,
  eventId: number
): Promise<InjuryEventRef | null> {
  return db
    .prepare(
      `SELECT me.id, me.entry_id, me.player_id, me.type, me.match_id,
              e.team_id, t.name AS team_name, t.logo_key AS team_logo_key,
              m.stage_id, s.tournament_id
       FROM match_event me
       JOIN entry e ON e.id = me.entry_id
       JOIN team t ON t.id = e.team_id
       JOIN match m ON m.id = me.match_id
       JOIN stage s ON s.id = m.stage_id
       WHERE me.id = ? AND me.type IN ('injury_minor', 'injury_major')`
    )
    .bind(eventId)
    .first<InjuryEventRef>();
}

/** 挂靠比赛已完赛才返回赛事 id：live/pending 的伤停不进读模型（与事件触发同一口径）。 */
async function tournamentIdOfFinishedMatch(
  db: D1Database,
  matchId: number
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT s.tournament_id AS tid
       FROM match m JOIN stage s ON s.id = m.stage_id
       WHERE m.id = ? AND m.status = 'finished'`
    )
    .bind(matchId)
    .first<{ tid: number }>();
  return row?.tid ?? null;
}

/** 任意状态的比赛都解析赛事 id（feed 触发不看完赛与否）。 */
async function tournamentIdOfMatch(db: D1Database, matchId: number): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT s.tournament_id AS tid
       FROM match m JOIN stage s ON s.id = m.stage_id
       WHERE m.id = ?`
    )
    .bind(matchId)
    .first<{ tid: number }>();
  return row?.tid ?? null;
}

/** 伤停变更成功后的 feed 分段重建触发：解析不到赛事/入队失败只记日志，绝不改变成功响应。 */
async function enqueueInjuryFeed(
  env: Bindings,
  db: D1Database,
  matchId: number | null
): Promise<void> {
  if (matchId == null) return;
  try {
    const tid = await tournamentIdOfMatch(db, matchId);
    if (tid != null) await enqueueFeedRebuild(env, tid);
  } catch (e) {
    console.error("feed enqueue failed:", e instanceof Error ? e.message : e);
  }
}

/** heal/unheal 的登记在变更前还有效：先取挂靠比赛，变更后再解析赛事。 */
async function loadInjuryMatchId(db: D1Database, injuryId: number): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT me.match_id AS mid FROM injury i
       JOIN match_event me ON me.id = i.event_id WHERE i.id = ?`
    )
    .bind(injuryId)
    .first<{ mid: number }>();
  return row?.mid ?? null;
}

/**
 * 伤停变更后的读模型触发：只有挂靠比赛已完赛才入队 toplists。
 * 入队失败只记日志（safe helper），不改变已经成功的写入响应。
 */
async function enqueueInjuryReadModels(
  env: Bindings,
  db: D1Database,
  matchId: number | null
): Promise<void> {
  if (matchId == null) return;
  const tid = await tournamentIdOfFinishedMatch(db, matchId);
  if (tid != null)
    await enqueueReadModelRebuildSafe(env, `rebuild=toplists&tid=${tid}`);
}

/** 手勾模式的日历信息：只做「尽量算」，解析不到就留空（不阻断保存）。 */
async function manualCalendar(
  db: D1Database,
  eventMatchId: number,
  outDays: number | null
): Promise<{ returnDay: number | null; seasonId: number | null }> {
  const res = await resolveEventSeason(db, eventMatchId);
  if (!res) return { returnDay: null, seasonId: null };
  const returnDay =
    outDays != null && res.kickoffWeek != null && res.kickoffDay != null
      ? absoluteDay(res.kickoffWeek, res.kickoffDay) + outDays + 1
      : null;
  return { returnDay, seasonId: res.seasonId };
}

type FieldIssue = { status: 400 | 422; code?: string; message: string };

/** out_days：整数 1..53；非整数 400，越界 422（spec §7.2）。 */
function parseOutDays(raw: unknown): { value: number | null } | FieldIssue {
  if (raw == null) return { value: null };
  if (typeof raw !== "number" || !Number.isInteger(raw))
    return { status: 400, code: "out_days_invalid", message: "伤停天数必须是整数" };
  if (raw < 1 || raw > INJURY_MAX_OUT_DAYS)
    return {
      status: 422,
      code: "out_days_out_of_range",
      message: `伤停天数必须在 1–${INJURY_MAX_OUT_DAYS} 天之间`,
    };
  return { value: raw };
}

function parseAutoExpand(raw: unknown): { value: boolean | null } | FieldIssue {
  if (raw == null) return { value: null };
  if (typeof raw !== "boolean")
    return { status: 400, message: "autoExpand 必须是布尔值" };
  return { value: raw };
}

function parseRandomSource(raw: unknown): { value: InjuryRandomSource | null } | FieldIssue {
  if (raw == null) return { value: null };
  if (raw !== "crypto" && raw !== "random.org")
    return { status: 400, message: "randomSource 只能是 crypto 或 random.org" };
  return { value: raw };
}

const DRAW_KEYS = [
  "v",
  "catalogVersion",
  "maxOutDays",
  "durationPolicy",
  "durationFirst",
  "durationSecond",
  "durationTicket",
  "durationBucket",
  "nameTicket",
  "nameTotal",
  "namePoolCount",
  "fallback",
  "randomOrg",
] as const;

/** draw：只收 v=2 的已知字段，≤4KB（spec §7.2/§7.7）。 */
function parseDraw(raw: unknown): { value: InjuryDrawV2 | null } | { message: string } {
  if (raw == null) return { value: null };
  if (typeof raw !== "object" || Array.isArray(raw))
    return { message: "draw 元数据格式无效" };
  const src = raw as Record<string, unknown>;
  if (src.v !== 2) return { message: "draw 只接受 v=2 的元数据" };
  const picked: Record<string, unknown> = {};
  for (const k of DRAW_KEYS) if (k in src) picked[k] = src[k];
  if (JSON.stringify(picked).length > 4096)
    return { message: "draw 元数据不能超过 4KB" };
  return { value: picked as unknown as InjuryDrawV2 };
}

/**
 * 伤名校验：（新名才要求）active 目录与 out_days 区间。
 * 旧记录保持原名时不要求重新匹配，也不校验档位/区间（legacy 名，spec §7.2/§11.4）。
 * 伤名不按事件档位过滤（spec §4.5/§8.1）。
 */
function injuryNameIssue(
  name: string | null,
  outDays: number | null,
  isLegacyName: boolean
): FieldIssue | null {
  if (!name) return null;
  if (isLegacyName) return null;
  const item = findInjuryCatalog(name);
  if (!item)
    return { status: 400, code: "injury_name_invalid", message: "伤病名不在名库中，请从列表选择" };
  if (!item.active)
    return { status: 400, code: "injury_name_invalid", message: "该伤病名已停用，请重新选择" };
  if (outDays != null && (outDays < item.minDays || outDays > item.maxDays))
    return {
      status: 422,
      code: "injury_range_mismatch",
      message: `伤停 ${outDays} 天与「${name}」的 ${item.minDays}–${item.maxDays} 天区间不符`,
    };
  return null;
}

const REASON_MESSAGE: Record<InjuryCalendarReason, string> = {
  season_mapping_missing: "该场比赛没有赛季映射，无法自动展开缺阵",
  kickoff_missing: "该场比赛还没有开球周/日，无法自动展开缺阵",
};

function reasonBody(reason: InjuryCalendarReason) {
  return { message: REASON_MESSAGE[reason], code: reason };
}

function missInsertByEventStmt(
  db: D1Database,
  eventId: number,
  matchId: number,
  source: "auto" | "manual",
  teamId: number
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO injury_miss (injury_id, match_id, source, team_id) VALUES ((SELECT id FROM injury WHERE event_id = ?), ?, ?, ?)"
    )
    .bind(eventId, matchId, source, teamId);
}

// GET /injuries?teamId=：登记列表。带 teamId → 该队（球队页）；不带 → 全部（集中管理页）
app.get("/", async (c) => {
  const q = c.req.query("teamId");
  if (q != null && q !== "") {
    const teamId = Number(q);
    if (!Number.isInteger(teamId) || teamId <= 0)
      return c.json({ message: "teamId 不合法" }, 400);
    const injuries = await listTeamInjuries(c.env.DB, teamId);
    return c.json({ injuries } satisfies { injuries: InjuryStatusDTO[] });
  }
  const injuries = await listAllInjuries(c.env.DB);
  return c.json({ injuries } satisfies { injuries: InjuryStatusDTO[] });
});

// GET /injuries/events：已记伤病事件但还没有登记的事件（集中页的「待登记」清单）
app.get("/events", async (c) => {
  const events = await listRegistrableInjuryEvents(c.env.DB);
  return c.json({ events } satisfies InjuryEventCandidatesResp);
});

type InjuryTeamRow = {
  team_id: number;
  current_team_id: number | null;
  season_end_team_id: number | null;
};

/** 展示队：赛季末冻结队 ?? 当前队 ?? 受伤队（design §3/§4.3）。 */
function displayTeamIdOfRow(row: InjuryTeamRow): number {
  return row.season_end_team_id ?? row.current_team_id ?? row.team_id;
}

// GET /injuries/candidates?injuryId= / ?eventId= / ?teamId=：该队可勾选为缺阵的比赛（跨赛事、含已完赛）
// injuryId 是已有登记的口径：自动登记按展示队、手动登记按受伤队（plan Task 8）；
// eventId 是 UI spec §6.1 新建登记的口径；teamId 保留给旧行内表单调用方。
app.get("/candidates", async (c) => {
  const injuryIdRaw = c.req.query("injuryId");
  const eventIdRaw = c.req.query("eventId");
  let teamId: number;
  if (injuryIdRaw != null && injuryIdRaw !== "") {
    const injuryId = Number(injuryIdRaw);
    if (!Number.isInteger(injuryId) || injuryId <= 0)
      return c.json({ message: "injuryId 不合法" }, 400);
    const row = await c.env.DB.prepare(
      `SELECT i.team_id, i.auto_expand, i.current_team_id, i.season_end_team_id
       FROM injury i WHERE i.id = ?`
    )
      .bind(injuryId)
      .first<InjuryTeamRow & { auto_expand: number }>();
    if (!row) return c.json({ message: "登记不存在", code: "injury_not_found" }, 404);
    // 转会后的自动登记跟展示队；手动登记的缺阵行归属受伤队（plan Task 8）。
    teamId = row.auto_expand === 1 ? displayTeamIdOfRow(row) : row.team_id;
  } else if (eventIdRaw != null && eventIdRaw !== "") {
    const eventId = Number(eventIdRaw);
    if (!Number.isInteger(eventId) || eventId <= 0)
      return c.json({ message: "eventId 不合法" }, 400);
    const ev = await loadInjuryEvent(c.env.DB, eventId);
    if (!ev) return c.json({ message: EVENT_NOT_FOUND, code: "event_not_found" }, 404);
    teamId = ev.team_id;
  } else {
    teamId = Number(c.req.query("teamId"));
    if (!Number.isInteger(teamId) || teamId <= 0)
      return c.json({ message: "缺少 injuryId、eventId 或 teamId" }, 400);
  }
  const candidates = await listTeamMissCandidates(c.env.DB, teamId);
  return c.json({ candidates } satisfies InjuryCandidatesResp);
});

// GET /injuries/config：抽选上限/时长策略/名库版本（客户端不得硬编码 53/84）
// windowVersion=2 表示服务端返回的 return_day 已是 R = D + out_days + 1（spec §10.1）。
app.get("/config", (c) => {
  return c.json({
    maxOutDays: INJURY_MAX_OUT_DAYS,
    hardMaxOutDays: INJURY_HARD_MAX_OUT_DAYS,
    durationPolicy: durationPolicyOf(INJURY_MAX_OUT_DAYS),
    catalogVersion: INJURY_CATALOG_VERSION,
    windowVersion: 2,
    window: { start: "D+1", end: "D+N", return: "D+N+1" },
    autoHealGraceDays: 1,
  } satisfies InjuryConfigResp);
});

// POST /injuries/roll：抽一次伤病（时长 + 伤名），只预览不写库（spec §7.1）。
// { eventId, avoidInjuryName? } → InjuryRollResp
app.post("/roll", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    eventId?: number;
    avoidInjuryName?: string | null;
  } | null;
  if (!body || !Number.isInteger(body.eventId) || body.eventId! <= 0)
    return c.json({ message: "缺少伤病事件 eventId" }, 400);

  const ev = await loadInjuryEvent(c.env.DB, body.eventId!);
  if (!ev) return c.json({ message: EVENT_NOT_FOUND, code: "event_not_found" }, 404);
  const severity = severityOfEventType(ev.type as "injury_minor" | "injury_major");
  const avoid =
    typeof body.avoidInjuryName === "string" ? body.avoidInjuryName.trim() || undefined : undefined;

  let drawn;
  try {
    drawn = await drawInjuryWithRandomSource(c.env as RandomSourceEnv, {
      severity,
      maxOutDays: INJURY_MAX_OUT_DAYS,
      avoidInjuryName: avoid,
    });
  } catch (e) {
    if (e instanceof InjuryCatalogGapError)
      return c.json(
        { message: "伤病名库数据不完整，本次抽选无法完成", code: "catalog_gap" },
        500
      );
    if (e instanceof RandomSourceUnavailableError)
      return c.json({ message: e.message, code: "random_source_unavailable" }, 503);
    throw e;
  }

  const plan = await planAutoExpansion(c.env.DB, {
    eventMatchId: ev.match_id,
    teamId: ev.team_id,
    outDays: drawn.result.outDays,
  });

  return c.json({
    eventId: ev.id,
    severity,
    maxOutDays: INJURY_MAX_OUT_DAYS,
    durationPolicy: durationPolicyOf(drawn.result.draw.maxOutDays),
    injuryName: drawn.result.injuryName,
    outDays: drawn.result.outDays,
    source: drawn.source,
    fallback: drawn.fallback,
    ...(drawn.fallbackReason ? { fallbackReason: drawn.fallbackReason } : {}),
    draw: drawn.result.draw,
    calendar: plan.ok ? plan.calendar : null,
    autoEligible: plan.ok,
    reason: plan.ok ? null : plan.reason,
    misses: plan.ok ? plan.misses : [],
  } satisfies InjuryRollResp);
});

// POST /injuries：新建登记
// { eventId, playerId, injuryName?, note?, missMatchIds?[], outDays?, autoExpand?, randomSource?, draw? }
app.post("/", async (c) => {
  const body = (await c.req.json().catch(() => null)) as {
    eventId?: number;
    playerId?: number;
    injuryName?: string | null;
    note?: string | null;
    missMatchIds?: number[];
    outDays?: unknown;
    autoExpand?: unknown;
    randomSource?: unknown;
    draw?: unknown;
  } | null;
  if (!body || !Number.isInteger(body.eventId) || body.eventId! <= 0)
    return c.json({ message: "缺少伤病事件 eventId" }, 400);
  // 字段类型先兜住：非字符串/非数组（客户端乱传）当空处理，别让 .trim()/filter 抛 500
  const note = typeof body.note === "string" ? body.note.trim() || null : null;
  if (note && note.length > 200) return c.json({ message: "备注最多 200 字" }, 400);
  const missIds = Array.isArray(body.missMatchIds)
    ? body.missMatchIds.filter((x) => Number.isInteger(x) && x > 0)
    : [];
  if (new Set(missIds).size !== missIds.length)
    return c.json({ message: "缺阵比赛不能重复勾选" }, 400);

  const outDaysParsed = parseOutDays(body.outDays);
  if ("status" in outDaysParsed) return c.json(outDaysParsed, outDaysParsed.status);
  const autoParsed = parseAutoExpand(body.autoExpand);
  if ("status" in autoParsed) return c.json(autoParsed, autoParsed.status);
  const sourceParsed = parseRandomSource(body.randomSource);
  if ("status" in sourceParsed) return c.json(sourceParsed, sourceParsed.status);
  const drawParsed = parseDraw(body.draw);
  if ("message" in drawParsed) return c.json({ message: drawParsed.message }, 400);

  const outDays = outDaysParsed.value;
  const autoExpand = autoParsed.value === true;
  const randomSource = sourceParsed.value;
  const draw = drawParsed.value;
  if (draw && !randomSource)
    return c.json({ message: "提供 draw 时必须同时提供 randomSource" }, 400);

  const ev = await loadInjuryEvent(c.env.DB, body.eventId!);
  if (!ev) return c.json({ message: EVENT_NOT_FOUND, code: "event_not_found" }, 404);

  // 球员取事件上记的人；事件没记球员时必须补传（事件记的是谁，伤就是谁的）
  if (body.playerId != null && body.playerId !== ev.player_id)
    return c.json({ message: "球员与伤病事件记录的球员不一致，请先修正事件" }, 400);
  const playerId = ev.player_id ?? body.playerId ?? null;
  if (!playerId) return c.json({ message: "伤病事件未记录球员，请先在事件里补上球员" }, 400);

  const name = typeof body.injuryName === "string" ? body.injuryName.trim() || null : null;
  const nameIssue = injuryNameIssue(name, outDays, false);
  if (nameIssue) return c.json(nameIssue, nameIssue.status);

  // 已挂登记拒绝重复建（一个事件一条登记）
  const dup = await c.env.DB.prepare("SELECT id FROM injury WHERE event_id = ?")
    .bind(ev.id)
    .first<{ id: number }>();
  if (dup) return c.json({ message: "该伤病事件已建过登记，请直接编辑", code: "injury_exists" }, 409);

  // 校验勾选的比赛：必须都是该队参加的比赛（跨赛事允许，任意状态允许；
  // away 可为 NULL 的未编排场用 LEFT JOIN 兜住）
  if (missIds.length) {
    const ok = await c.env.DB.prepare(
      `SELECT m.id FROM match m
       JOIN entry e1 ON e1.id = m.home_entry_id
       LEFT JOIN entry e2 ON e2.id = m.away_entry_id
       WHERE m.id IN (${missIds.map(() => "?").join(",")})
         AND (e1.team_id = ? OR e2.team_id = ?)`
    )
      .bind(...missIds, ev.team_id, ev.team_id)
      .all<{ id: number }>();
    const found = new Set((ok.results ?? []).map((r) => r.id));
    const bad = missIds.filter((x) => !found.has(x));
    if (bad.length) return c.json({ message: `比赛 ${bad.join(", ")} 不是该队的比赛` }, 400);
  }

  // 展开模式：自动由服务端重算（spec §9.1 #1：窗口内 pending/live/finished 全量快照）；
  // 手动保留手勾（可跨赛事/补录）
  let returnDay: number | null = null;
  let calendarSeasonId: number | null = null;
  if (autoExpand) {
    if (missIds.length)
      return c.json(
        { message: "自动展开不能同时手选缺阵比赛", code: "auto_manual_conflict" },
        400
      );
    if (outDays == null)
      return c.json(
        { message: "自动展开需要提供伤停天数 outDays", code: "out_days_missing" },
        400
      );
    const res = await resolveEventSeason(c.env.DB, ev.match_id);
    if (!res || res.reason || res.seasonId == null || res.kickoffWeek == null || res.kickoffDay == null)
      return c.json(reasonBody(res?.reason ?? "season_mapping_missing"), 422);
    returnDay = absoluteDay(res.kickoffWeek, res.kickoffDay) + outDays + 1;
    calendarSeasonId = res.seasonId;
  } else {
    const cal = await manualCalendar(c.env.DB, ev.match_id, outDays);
    returnDay = cal.returnDay;
    calendarSeasonId = cal.seasonId;
  }

  // 创建时的赛季守卫（spec 2026-12-06 §4.2 / 全局约束）：把 current_team_id 定成开放队之前，
  // 登记赛季非空时开放队必须在赛季里有 entry；不满足就落事件队，创建照常成功。
  // 新建行没有旧值可比，判定基准永远是事件队。
  let currentTeamId = ev.team_id;
  let teamMismatch: { from: number; to: number; seasonId: number } | null = null;
  const openTeamId = await loadOpenTeamId(c.env.DB, playerId);
  if (openTeamId != null && openTeamId !== ev.team_id) {
    if (calendarSeasonId == null) {
      currentTeamId = openTeamId;
    } else {
      const clocks = await loadTeamSeasonClocks(c.env.DB, [
        { teamId: openTeamId, seasonId: calendarSeasonId },
      ]);
      if (clocks.get(`${openTeamId}:${calendarSeasonId}`)?.hasEntry === true) {
        currentTeamId = openTeamId;
      } else {
        teamMismatch = { from: ev.team_id, to: openTeamId, seasonId: calendarSeasonId };
      }
    }
  }

  const batch: D1PreparedStatement[] = [
    c.env.DB
      .prepare(
        `INSERT INTO injury (team_id, team_name_snapshot, team_logo_key_snapshot, current_team_id,
                             player_id, event_id, injury_name, note, created_by,
                             out_days, return_day, calendar_season_id, auto_expand, random_source, draw_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        ev.team_id,
        ev.team_name,
        ev.team_logo_key,
        currentTeamId,
        playerId,
        ev.id,
        name,
        note,
        c.get("user")!.id,
        outDays,
        returnDay,
        calendarSeasonId,
        autoExpand ? 1 : 0,
        randomSource,
        draw ? JSON.stringify(draw) : null
      ),
  ];
  const createAudit = (autoMissMatchIds: number[]) =>
    auditStmt(c.env.DB, c.get("user")!.id, "injury_create", ev.match_id, {
      eventId: ev.id,
      playerId,
      teamId: ev.team_id,
      injuryName: name,
      missMatchIds: autoExpand ? autoMissMatchIds : missIds,
      outDays,
      autoExpand,
      randomSource,
      ...(draw ? { draw } : {}),
    });
  if (!autoExpand) {
    batch.push(createAudit(missIds));
    for (const mid of missIds) {
      batch.push(missInsertByEventStmt(c.env.DB, ev.id, mid, "manual", ev.team_id));
    }
  }
  try {
    await c.env.DB.batch(batch);
  } catch (e) {
    // 上面的 dup 预检挡不住并发双提交，event_id 唯一索引（0022）兜底：撞上就当重复登记处理
    if (String(e).includes("UNIQUE constraint failed"))
      return c.json({ message: "该伤病事件已建过登记，请直接编辑", code: "injury_exists" }, 409);
    throw e;
  }
  const created = await c.env.DB.prepare("SELECT id FROM injury WHERE event_id = ?")
    .bind(ev.id)
    .first<{ id: number }>();
  const id = created?.id ?? 0;
  // 守卫半途拦下的信息在读到登记 id 之后记（INSERT 之前没有 id）：
  // 形态与 updateInjuryCurrentTeam / 重算的 injury_team_season_mismatch 一致。
  if (teamMismatch && id) {
    console.warn("injury_team_season_mismatch", {
      injuryId: id,
      from: teamMismatch.from,
      to: teamMismatch.to,
      seasonId: teamMismatch.seasonId,
    });
  }
  let reopened = false;
  if (id && autoExpand) {
    // 首轮快照：窗口内 pending/live/finished 全插（§9.1 #1）。重算异常只告警，
    // 不能让登记创建 500，更不能丢掉 injury_create 审计；缺阵行交给 sweep 收敛。
    let outcome: Awaited<ReturnType<typeof recalcInjuryLifecycle>> | null = null;
    try {
      outcome = await recalcInjuryLifecycle(
        c.env.DB,
        id,
        "create",
        new Date().toISOString(),
        { includeFinished: true, clearPause: true, actorUserId: c.get("user")!.id }
      );
    } catch (err) {
      console.warn("injury_create_snapshot_threw", id, err);
    }
    if (outcome && !outcome.ok)
      console.warn("injury_create_snapshot_failed", id, outcome.code);
    else if (outcome) reopened = outcome.unhealed === true;
    // 自动模式的缺阵集合要等重算才知道，审计放在重算之后写（带实际 added）
    await c.env.DB.batch([createAudit(outcome?.ok ? outcome.added : [])]);
  }
  const misses = id ? await listInjuryMissesById(c.env.DB, id) : [];
  const snapshot = id ? await loadInjuryLifecycleSnapshot(c.env.DB, id) : null;
  // 登记写入成功（含自动展开的首轮快照）后才入队；batch 抛错不会走到这里。
  await enqueueInjuryReadModels(c.env, c.env.DB, ev.match_id);
  await enqueueInjuryFeed(c.env, c.env.DB, ev.match_id);
  return c.json({
    ok: true,
    id,
    misses,
    ...(reopened ? { reopened: true } : {}),
    ...(snapshot
      ? {
          state: snapshot.state,
          stateReason: snapshot.stateReason,
          windowBacklog: snapshot.windowBacklog,
        }
      : {}),
  } satisfies InjurySaveResp);
});

// PUT /injuries/:id：编辑登记（换伤病名/备注/重勾缺阵；事件挂靠不可改——误挂就删掉重建）
app.put("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as {
    injuryName?: string | null;
    note?: string | null;
    missMatchIds?: number[];
    outDays?: unknown;
    autoExpand?: unknown;
    randomSource?: unknown;
    draw?: unknown;
  } | null;
  if (!body) return c.json({ message: "请求体无效" }, 400);
  const note = typeof body.note === "string" ? body.note.trim() || null : null;
  if (note && note.length > 200) return c.json({ message: "备注最多 200 字" }, 400);
  const missIds = Array.isArray(body.missMatchIds)
    ? body.missMatchIds.filter((x) => Number.isInteger(x) && x > 0)
    : [];
  if (new Set(missIds).size !== missIds.length)
    return c.json({ message: "缺阵比赛不能重复勾选" }, 400);

  const outDaysParsed = parseOutDays(body.outDays);
  if ("status" in outDaysParsed) return c.json(outDaysParsed, outDaysParsed.status);
  const autoParsed = parseAutoExpand(body.autoExpand);
  if ("status" in autoParsed) return c.json(autoParsed, autoParsed.status);
  // §8.4/§6.4：只有管理员显式保存「自动模式」才清暂停；省略 autoExpand 的普通编辑不清。
  const explicitAuto = autoParsed.value === true;
  const sourceParsed = parseRandomSource(body.randomSource);
  if ("status" in sourceParsed) return c.json(sourceParsed, sourceParsed.status);
  const drawParsed = parseDraw(body.draw);
  if ("message" in drawParsed) return c.json({ message: drawParsed.message }, 400);

  const row = await c.env.DB.prepare(
    `SELECT i.id, i.team_id, i.event_id, i.injury_name, i.out_days, i.return_day, i.auto_expand,
            i.random_source, i.draw_json, i.healed_at, i.healed_source, i.auto_heal_paused,
            i.heal_snapshot, i.current_team_id, i.season_end_team_id,
            me.type AS event_type, me.match_id
     FROM injury i
     JOIN match_event me ON me.id = i.event_id
     WHERE i.id = ?`
  )
    .bind(id)
    .first<{
      id: number;
      team_id: number;
      event_id: number;
      injury_name: string | null;
      out_days: number | null;
      return_day: number | null;
      auto_expand: number;
      random_source: string | null;
      draw_json: string | null;
      healed_at: string | null;
      healed_source: string | null;
      auto_heal_paused: number;
      heal_snapshot: string | null;
      current_team_id: number | null;
      season_end_team_id: number | null;
      event_type: string;
      match_id: number;
    }>();
  if (!row) return c.json({ message: "登记不存在" }, 404);

  const name = typeof body.injuryName === "string" ? body.injuryName.trim() || null : null;
  // 未改名的旧记录允许 legacy 名（spec §7.2）
  const isLegacyName = name != null && name === row.injury_name;
  const missProvided = Array.isArray(body.missMatchIds);
  // 模式判定（spec §10.6.1）
  let autoExpand: boolean;
  let ignoredMissMatchIds = false;
  if (autoParsed.value === true) {
    if (missProvided)
      return c.json(
        { message: "自动展开不能同时手选缺阵比赛", code: "auto_manual_conflict" },
        400
      );
    autoExpand = true;
  } else if (autoParsed.value === false) {
    autoExpand = false;
  } else if (row.auto_expand === 1) {
    autoExpand = true;
    ignoredMissMatchIds = missProvided;
  } else {
    autoExpand = false;
  }
  const outDays = outDaysParsed.value ?? row.out_days;
  const randomSource = sourceParsed.value ?? (row.random_source as InjuryRandomSource | null);
  let storedDraw: InjuryDrawV2 | null = null;
  if (row.draw_json) {
    try {
      storedDraw = JSON.parse(row.draw_json) as InjuryDrawV2;
    } catch {
      storedDraw = null; // 旧脏数据当没有，不让编辑整页 500
    }
  }
  const draw = drawParsed.value ?? storedDraw;
  if (draw && !randomSource)
    return c.json({ message: "提供 draw 时必须同时提供 randomSource" }, 400);

  const nameIssue = injuryNameIssue(name, outDays, isLegacyName);
  if (nameIssue) return c.json(nameIssue, nameIssue.status);

  // 转会后的登记：受伤队与展示队（赛季末冻结队 ?? 当前队 ?? 受伤队）的比赛都可保留/重勾，
  // 否则抽屉按展示队列出的候选会被这里一律 400 拒掉（finding 2026-12-07）。
  // 同时记下每场的缺阵归属：展示队参赛 → 展示队，否则受伤队（手动行归属表）。
  const displayTeamId = displayTeamIdOfRow(row);
  const missTeamById = new Map<number, number>();
  if (missIds.length) {
    const ok = await c.env.DB.prepare(
      `SELECT m.id,
              CASE WHEN e1.team_id = ? OR COALESCE(e2.team_id, 0) = ? THEN 1 ELSE 0 END AS display_participates
       FROM match m
       JOIN entry e1 ON e1.id = m.home_entry_id
       LEFT JOIN entry e2 ON e2.id = m.away_entry_id
       WHERE m.id IN (${missIds.map(() => "?").join(",")})
         AND (e1.team_id IN (?, ?) OR COALESCE(e2.team_id, 0) IN (?, ?))`
    )
      .bind(displayTeamId, displayTeamId, ...missIds, row.team_id, displayTeamId, row.team_id, displayTeamId)
      .all<{ id: number; display_participates: number }>();
    const found = new Set((ok.results ?? []).map((r) => r.id));
    for (const r of ok.results ?? []) {
      missTeamById.set(r.id, r.display_participates === 1 ? displayTeamId : row.team_id);
    }
    const bad = missIds.filter((x) => !found.has(x));
    if (bad.length)
      return c.json(
        {
          message: `比赛 ${bad.join(", ")} 不是该队（受伤队或当前展示队）的比赛`,
          code: "injury_miss_team_mismatch",
          invalidMatchIds: bad,
        },
        400
      );
  }

  const existingRows = await c.env.DB.prepare(
    "SELECT match_id, source FROM injury_miss WHERE injury_id = ?"
  )
    .bind(id)
    .all<{ match_id: number; source: string }>();
  const existing = existingRows.results ?? [];
  const existingIds = existing.map((r) => r.match_id).sort((a, b) => a - b);
  const sortedMissIds = [...missIds].sort((a, b) => a - b);
  // 已伤愈登记：提交的缺阵集合真的变了才重开（spec §10.6.1）
  const sameSet =
    !missProvided ||
    (existingIds.length === sortedMissIds.length &&
      existingIds.every((v, i) => v === sortedMissIds[i]));
  const reopen = row.healed_at != null && missProvided && !ignoredMissMatchIds && !sameSet;
  const reopenSets = reopen
    ? {
        healedAt: null,
        healedSource: null,
        paused: autoExpand ? 0 : row.auto_heal_paused,
        snapshot: null,
      }
    : null;

  // §10.6.1：非重开路径完全不碰 healed_at/healed_source/auto_heal_paused/heal_snapshot。
  // 读后写前若被并发 heal，写回旧值会清掉伤愈与快照（§3.2 不变量 11）。
  const reopenSet = reopenSets
      ? ", healed_at = ?, healed_source = ?, auto_heal_paused = ?, heal_snapshot = ?"
      : "";
  const reopenBinds = reopenSets
    ? [reopenSets.healedAt, reopenSets.healedSource, reopenSets.paused, reopenSets.snapshot]
    : [];
  let returnDay: number | null = null;
  let calendarSeasonId: number | null = null;
  if (autoExpand) {
    if (outDays == null)
      return c.json(
        { message: "自动展开需要提供伤停天数 outDays", code: "out_days_missing" },
        400
      );
    const res = await resolveEventSeason(c.env.DB, row.match_id);
    if (!res || res.reason || res.seasonId == null || res.kickoffWeek == null || res.kickoffDay == null)
      return c.json(reasonBody(res?.reason ?? "season_mapping_missing"), 422);
    returnDay = absoluteDay(res.kickoffWeek, res.kickoffDay) + outDays + 1;
    calendarSeasonId = res.seasonId;
    // §8.10 手动 → 自动：先提交清理 batch（失败则 500 且不切 auto_expand）
    if (row.auto_expand === 0) {
      const dayExpr = "((m.kickoff_week - 1) * 7 + (m.kickoff_day - 1))";
      const inWindow = `m.status = 'pending' AND m.kickoff_week IS NOT NULL AND m.kickoff_day IS NOT NULL AND ${dayExpr} > ? AND ${dayExpr} < ?`;
      const outside = `m.status = 'pending' AND (m.kickoff_week IS NULL OR m.kickoff_day IS NULL OR NOT (${dayExpr} > ? AND ${dayExpr} < ?))`;
      const injuryDay = returnDay - outDays - 1;
      const adopted = await c.env.DB
        .prepare(
          `UPDATE injury_miss SET source = 'auto'
            WHERE injury_id = ? AND source = 'manual'
              AND match_id IN (SELECT m.id FROM match m WHERE ${inWindow})`
        )
        .bind(id, injuryDay, returnDay)
        .run();
      const deleted = await c.env.DB
        .prepare(
          `DELETE FROM injury_miss
            WHERE injury_id = ? AND source = 'manual'
              AND match_id IN (SELECT m.id FROM match m WHERE ${outside})`
        )
        .bind(id, injuryDay, returnDay)
        .run();
      const keptRows = await c.env.DB.prepare(
        `SELECT COUNT(*) AS n FROM injury_miss WHERE injury_id = ? AND source = 'manual'`
      )
        .bind(id)
        .first<{ n: number }>();
      await c.env.DB.batch([
        auditStmt(c.env.DB, c.get("user")!.id, "injury_mode_change", row.match_id, {
          injuryId: id,
          from: "manual",
          to: "auto",
          manualAdopted: adopted.meta.changes ?? 0,
          manualDeleted: deleted.meta.changes ?? 0,
          manualKept: keptRows?.n ?? 0,
        }),
      ]);
    }

    await c.env.DB.batch([
      c.env.DB
        .prepare(
          `UPDATE injury
              SET injury_name = ?, note = ?, out_days = ?, return_day = ?, calendar_season_id = ?,
                  auto_expand = 1, random_source = ?, draw_json = ?${reopenSet}
            WHERE id = ?`
        )
        .bind(
          name,
          note,
          outDays,
          returnDay,
          calendarSeasonId,
          randomSource,
          draw ? JSON.stringify(draw) : null,
          ...reopenBinds,
          id
        ),
      auditStmt(c.env.DB, c.get("user")!.id, "injury_update", row.match_id, {
        injuryId: id,
        before: { injuryName: row.injury_name, outDays: row.out_days, autoExpand: row.auto_expand === 1, returnDay: row.return_day },
        after: { injuryName: name, note, outDays, autoExpand: true, returnDay, ignoredMissMatchIds },
      }),
    ]);
    const outcome = await recalcInjuryLifecycle(
      c.env.DB,
      id,
      "update",
      new Date().toISOString(),
      { clearPause: explicitAuto, actorUserId: c.get("user")!.id }
    );
    if (!outcome.ok) console.warn("injury_update_recalc_failed", id, outcome.code);
    await enqueueInjuryReadModels(c.env, c.env.DB, row.match_id);
    await enqueueInjuryFeed(c.env, c.env.DB, row.match_id);
    const misses = await listInjuryMissesById(c.env.DB, id);
    const snapshot = await loadInjuryLifecycleSnapshot(c.env.DB, id);
    return c.json({
      ok: true,
      id,
      misses,
      reopened: reopen,
      ...(ignoredMissMatchIds ? { ignoredMissMatchIds: true } : {}),
      ...(snapshot
        ? {
            state: snapshot.state,
            stateReason: snapshot.stateReason,
            windowBacklog: snapshot.windowBacklog,
          }
        : {}),
    } satisfies InjurySaveResp);
  }

  const cal = await manualCalendar(c.env.DB, row.match_id, outDays);
  returnDay = cal.returnDay;
  calendarSeasonId = cal.seasonId;

  const batch: D1PreparedStatement[] = [
    c.env.DB
      .prepare(
        `UPDATE injury
            SET injury_name = ?, note = ?, out_days = ?, return_day = ?, calendar_season_id = ?,
                auto_expand = 0, random_source = ?, draw_json = ?${reopenSet}
          WHERE id = ?`
      )
      .bind(
        name,
        note,
        outDays,
        returnDay,
        calendarSeasonId,
        randomSource,
        draw ? JSON.stringify(draw) : null,
        ...reopenBinds,
        id
      ),
  ];
  if (missProvided) {
    batch.push(c.env.DB.prepare("DELETE FROM injury_miss WHERE injury_id = ?").bind(id));
    for (const mid of missIds) {
      batch.push(
        c.env.DB
          .prepare("INSERT INTO injury_miss (injury_id, match_id, source, team_id) VALUES (?, ?, 'manual', ?)")
          .bind(id, mid, missTeamById.get(mid) ?? row.team_id)
      );
    }
  } else {
    batch.push(
      c.env.DB.prepare("UPDATE injury_miss SET source = 'manual' WHERE injury_id = ?").bind(id)
    );
  }
  batch.push(
    auditStmt(c.env.DB, c.get("user")!.id, "injury_update", row.match_id, {
      injuryId: id,
      before: { injuryName: row.injury_name, outDays: row.out_days, autoExpand: row.auto_expand === 1, returnDay: row.return_day },
      after: {
        injuryName: name,
        note,
        missMatchIds: missProvided ? missIds : existingIds,
        outDays,
        autoExpand: false,
        returnDay,
        ignoredMissMatchIds,
      },
    })
  );
  if (reopen) {
    batch.push(
      auditStmt(c.env.DB, c.get("user")!.id, "injury_reopen", row.match_id, {
        injuryId: id,
        previousHealedAt: row.healed_at,
        previousHealedSource: row.healed_source,
        missMatchIds: missIds,
      })
    );
  }
  await c.env.DB.batch(batch);
  await enqueueInjuryReadModels(c.env, c.env.DB, row.match_id);
  await enqueueInjuryFeed(c.env, c.env.DB, row.match_id);
  const misses = await listInjuryMissesById(c.env.DB, id);
  const snapshot = await loadInjuryLifecycleSnapshot(c.env.DB, id);
  return c.json({
    ok: true,
    id,
    misses,
    reopened: reopen,
    ...(snapshot
      ? {
          state: snapshot.state,
          stateReason: snapshot.stateReason,
          windowBacklog: snapshot.windowBacklog,
        }
      : {}),
  } satisfies InjurySaveResp);
});

// POST /injuries/:id/recalc：按事件当前开球日 + 存量 out_days 重算自动展开（spec §10.3）
// body { dryRun?: boolean }；服务负责增删/守卫/伤愈，路由只做参数与错误码映射。
app.post("/:id/recalc", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ message: "登记 ID 不合法" }, 400);
  const body = (await c.req.json().catch(() => null)) as { dryRun?: unknown } | null;
  if (body != null && body.dryRun != null && typeof body.dryRun !== "boolean")
    return c.json({ message: "dryRun 必须是布尔值" }, 400);
  const dryRun = body?.dryRun === true;
  // 赛事归属必须在重算写入前解析，用于成功后触发 feed 分段重建；dryRun 不写库也不触发。
  const matchId = dryRun ? null : await loadInjuryMatchId(c.env.DB, id);

  const outcome = await recalcInjuryLifecycle(
    c.env.DB,
    id,
    "manual",
    new Date().toISOString(),
    { dryRun, clearPause: !dryRun, actorUserId: c.get("user")!.id }
  );
  if (!outcome.ok) {
    const status =
      outcome.code === "injury_not_found"
        ? 404
        : outcome.code === "not_auto" || outcome.code === "injury_healed"
          ? 409
          : outcome.code === "out_days_missing"
            ? 400
            : 422;
    return c.json(
      {
        message: outcome.message,
        code: outcome.code,
        ...(outcome.state ? { state: outcome.state, stateReason: outcome.stateReason } : {}),
        ...(outcome.healConflict ? { healConflict: outcome.healConflict } : {}),
        ...(outcome.windowBacklog ? { windowBacklog: outcome.windowBacklog } : {}),
      },
      status
    );
  }
  if (!dryRun) {
    const changedMatches = new Set<number>(outcome.added);
    for (const mid of outcome.removed) changedMatches.add(mid);
    if (matchId != null) changedMatches.add(matchId);
    await enqueueFeedForChanges(c.env, changedMatches, new Set());
  }
  const misses = await listInjuryMissesById(c.env.DB, id);
  return c.json({
    ok: true,
    injuryId: id,
    added: outcome.added,
    removed: outcome.removed,
    misses,
    returnDay: outcome.returnDay,
    state: outcome.state,
    stateReason: outcome.stateReason,
    injuryDay: outcome.injuryDay,
    currentDay: outcome.currentDay,
    skipped: outcome.skipped,
    unhealed: outcome.unhealed,
    healed: outcome.healed,
    partial: outcome.partial,
    healConflict: outcome.healConflict,
    windowBacklog: outcome.windowBacklog,
    dryRun,
    lastRecalcAt: outcome.lastRecalcAt,
  } satisfies InjuryRecalcResp);
});

// POST /injuries/:id/backfill：把窗口内已完赛比赛补记为缺阵（spec §10.3.1，只增不删）
app.post("/:id/backfill", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ message: "登记 ID 不合法" }, 400);
  const body = (await c.req.json().catch(() => null)) as { confirm?: unknown } | null;
  if (body?.confirm !== true)
    return c.json(
      { message: "补记已完赛比赛需要确认", code: "confirm_required" },
      400
    );
  const row = await c.env.DB.prepare(
    `SELECT i.id, i.auto_expand, i.healed_at, me.match_id
     FROM injury i JOIN match_event me ON me.id = i.event_id WHERE i.id = ?`
  )
    .bind(id)
    .first<{ id: number; auto_expand: number; healed_at: string | null; match_id: number }>();
  if (!row) return c.json({ message: "登记不存在", code: "injury_not_found" }, 404);
  if (row.auto_expand !== 1)
    return c.json({ message: "该登记不是自动展开模式，无法补记缺阵", code: "not_auto" }, 409);
  if (row.healed_at != null)
    return c.json({ message: "登记已伤愈，请先撤销伤愈再补记", code: "injury_healed" }, 409);

  const outcome = await recalcInjuryLifecycle(
    c.env.DB,
    id,
    "backfill_matches",
    new Date().toISOString(),
    { includeFinished: true, insertOnly: true, actorUserId: c.get("user")!.id }
  );
  if (!outcome.ok) {
    const status =
      outcome.code === "injury_not_found"
        ? 404
        : outcome.code === "not_auto" || outcome.code === "injury_healed"
          ? 409
          : outcome.code === "out_days_missing"
            ? 400
            : 422;
    return c.json(
      {
        message: outcome.message,
        code: outcome.code,
        ...(outcome.state ? { state: outcome.state, stateReason: outcome.stateReason } : {}),
        ...(outcome.healConflict ? { healConflict: outcome.healConflict } : {}),
        ...(outcome.windowBacklog ? { windowBacklog: outcome.windowBacklog } : {}),
      },
      status
    );
  }
  if (!outcome.dryRun) {
    const changedMatches = new Set<number>([row.match_id, ...outcome.added, ...outcome.removed]);
    await enqueueFeedForChanges(c.env, changedMatches, new Set());
  }
  const misses = await listInjuryMissesById(c.env.DB, id);
  return c.json({
    ok: true,
    injuryId: id,
    added: outcome.added,
    removed: [],
    misses,
    returnDay: outcome.returnDay,
    state: outcome.state,
    stateReason: outcome.stateReason,
    injuryDay: outcome.injuryDay,
    currentDay: outcome.currentDay,
    skipped: outcome.skipped,
    unhealed: false,
    healed: false,
    partial: outcome.partial,
    healConflict: outcome.healConflict,
    windowBacklog: outcome.windowBacklog,
    dryRun: false,
    lastRecalcAt: outcome.lastRecalcAt,
  } satisfies InjuryRecalcResp);
});

// POST /injuries/:id/heal：手动伤愈（spec §10.4）。任意模式可 heal；快照作废 pending 行。
app.post("/:id/heal", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ message: "登记 ID 不合法" }, 400);
  const body = (await c.req.json().catch(() => null)) as { note?: unknown } | null;
  const note = typeof body?.note === "string" ? body.note.trim() || undefined : undefined;
  if (note && note.length > 200) return c.json({ message: "备注最多 200 字" }, 400);

  const matchId = await loadInjuryMatchId(c.env.DB, id);
  const outcome = await healInjury(c.env.DB, id, new Date().toISOString(), {
    note,
    actorUserId: c.get("user")!.id,
  });
  if (!outcome.ok)
    return c.json({ message: outcome.message, code: outcome.code }, outcome.code === "injury_not_found" ? 404 : 409);
  await enqueueInjuryReadModels(c.env, c.env.DB, matchId);
  await enqueueInjuryFeed(c.env, c.env.DB, matchId);
  return c.json(outcome, 200);
});

// POST /injuries/:id/unheal：撤销伤愈（spec §10.5），恢复快照内的缺阵行
app.post("/:id/unheal", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id) || id <= 0) return c.json({ message: "登记 ID 不合法" }, 400);

  const matchId = await loadInjuryMatchId(c.env.DB, id);
  const outcome = await unhealInjury(c.env.DB, id, new Date().toISOString(), {
    actorUserId: c.get("user")!.id,
  });
  if (!outcome.ok)
    return c.json({ message: outcome.message, code: outcome.code }, outcome.code === "injury_not_found" ? 404 : 409);
  await enqueueInjuryReadModels(c.env, c.env.DB, matchId);
  await enqueueInjuryFeed(c.env, c.env.DB, matchId);
  return c.json(outcome, 200);
});

// DELETE /injuries/:id：撤销登记（误登即撤；缺阵勾选与登记一起消失）
app.delete("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await c.env.DB.prepare(
    `SELECT i.id, i.event_id, i.player_id, me.match_id
     FROM injury i JOIN match_event me ON me.id = i.event_id WHERE i.id = ?`
  )
    .bind(id)
    .first<{ id: number; event_id: number; player_id: number | null; match_id: number }>();
  if (!row) return c.json({ message: "登记不存在" }, 404);
  // tid 必须在删除前解析：删除后 injury→event 的挂靠链就断了。
  // 一次查询同时拿到赛事与比赛状态：finished 触发 toplists，任意状态都触发 feed。
  const target = await c.env.DB.prepare(
    `SELECT s.tournament_id AS tid, m.status AS status
       FROM match m JOIN stage s ON s.id = m.stage_id WHERE m.id = ?`
  )
    .bind(row.match_id)
    .first<{ tid: number; status: string }>();
  const feedTid = target?.tid ?? null;
  const tid = target?.status === "finished" ? target.tid : null;
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM injury WHERE id = ?").bind(id),
    auditStmt(c.env.DB, c.get("user")!.id, "injury_delete", row.match_id, {
      injuryId: id,
      eventId: row.event_id,
      playerId: row.player_id,
    }),
  ]);
  if (tid != null)
    await enqueueReadModelRebuildSafe(c.env, `rebuild=toplists&tid=${tid}`);
  if (feedTid != null) await enqueueFeedRebuild(c.env, feedTid);
  return c.json({ ok: true });
});

export default app;
