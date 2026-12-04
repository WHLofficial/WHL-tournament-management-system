// 伤停登记路由：登记必须挂一次伤病事件（injury_minor / injury_major），
// 勾选缺阵比赛（可跨赛事、不限于未开赛——支持补录）。出阵不拦截，登记只是记录。
// 删伤病事件 → 登记随 FK 级联消失（误录语义，见 scoring.ts 的删事件提示）。
// 伤停日历（spec 2026-12-01）——登记可带 out_days/return_day，缺阵两模式：
//   auto   = 服务端按「同赛季 + 开球日落在 (D, D+out_days)」展开；
//   manual = 手勾（跨赛事/补录），不自动增删。
import { Hono } from "hono";
import type { AppEnv } from "../../env";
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
  planAutoExpansion,
  resolveEventSeason,
} from "../../lib/injuryCalendar";
import { durationPolicyOf } from "../../lib/injuryDraw";
import {
  RandomSourceUnavailableError,
  drawInjuryWithRandomSource,
  type RandomSourceEnv,
} from "../../lib/randomSource";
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
};

const EVENT_NOT_FOUND = "伤病事件不存在（只支持 injury_minor / injury_major）";

async function loadInjuryEvent(
  db: D1Database,
  eventId: number
): Promise<InjuryEventRef | null> {
  return db
    .prepare(
      `SELECT me.id, me.entry_id, me.player_id, me.type, me.match_id,
              e.team_id, m.stage_id, s.tournament_id
       FROM match_event me
       JOIN entry e ON e.id = me.entry_id
       JOIN match m ON m.id = me.match_id
       JOIN stage s ON s.id = m.stage_id
       WHERE me.id = ? AND me.type IN ('injury_minor', 'injury_major')`
    )
    .bind(eventId)
    .first<InjuryEventRef>();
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
      ? absoluteDay(res.kickoffWeek, res.kickoffDay) + outDays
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
  source: "auto" | "manual"
): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO injury_miss (injury_id, match_id, source) VALUES ((SELECT id FROM injury WHERE event_id = ?), ?, ?)"
    )
    .bind(eventId, matchId, source);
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

// GET /injuries/candidates?eventId= 或 ?teamId=：该队可勾选为缺阵的比赛（跨赛事、含已完赛）
// eventId 是 UI spec §6.1 的口径；teamId 保留给旧行内表单调用方。
app.get("/candidates", async (c) => {
  const eventIdRaw = c.req.query("eventId");
  let teamId: number;
  if (eventIdRaw != null && eventIdRaw !== "") {
    const eventId = Number(eventIdRaw);
    if (!Number.isInteger(eventId) || eventId <= 0)
      return c.json({ message: "eventId 不合法" }, 400);
    const ev = await loadInjuryEvent(c.env.DB, eventId);
    if (!ev) return c.json({ message: EVENT_NOT_FOUND, code: "event_not_found" }, 404);
    teamId = ev.team_id;
  } else {
    teamId = Number(c.req.query("teamId"));
    if (!Number.isInteger(teamId) || teamId <= 0)
      return c.json({ message: "缺少 eventId 或 teamId" }, 400);
  }
  const candidates = await listTeamMissCandidates(c.env.DB, teamId);
  return c.json({ candidates } satisfies InjuryCandidatesResp);
});

// GET /injuries/config：抽选上限/时长策略/名库版本（客户端不得硬编码 53/84）
app.get("/config", (c) => {
  return c.json({
    maxOutDays: INJURY_MAX_OUT_DAYS,
    hardMaxOutDays: INJURY_HARD_MAX_OUT_DAYS,
    durationPolicy: durationPolicyOf(INJURY_MAX_OUT_DAYS),
    catalogVersion: INJURY_CATALOG_VERSION,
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

  // 展开模式：自动由服务端重算；手动保留手勾（可跨赛事/补录）
  let returnDay: number | null = null;
  let calendarSeasonId: number | null = null;
  let autoMissIds: number[] = [];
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
    const plan = await planAutoExpansion(c.env.DB, {
      eventMatchId: ev.match_id,
      teamId: ev.team_id,
      outDays,
    });
    if (!plan.ok) return c.json(reasonBody(plan.reason), 422);
    returnDay = plan.calendar.returnDay;
    calendarSeasonId = plan.calendar.seasonId;
    autoMissIds = plan.misses.map((m) => m.matchId);
  } else {
    const cal = await manualCalendar(c.env.DB, ev.match_id, outDays);
    returnDay = cal.returnDay;
    calendarSeasonId = cal.seasonId;
  }

  const batch: D1PreparedStatement[] = [
    c.env.DB
      .prepare(
        `INSERT INTO injury (team_id, player_id, event_id, injury_name, note, created_by,
                             out_days, return_day, calendar_season_id, auto_expand, random_source, draw_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        ev.team_id,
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
    auditStmt(c.env.DB, c.get("user")!.id, "injury_create", ev.match_id, {
      eventId: ev.id,
      playerId,
      teamId: ev.team_id,
      injuryName: name,
      missMatchIds: autoExpand ? autoMissIds : missIds,
      outDays,
      autoExpand,
      randomSource,
      ...(draw ? { draw } : {}),
    }),
  ];
  const missRows = autoExpand
    ? autoMissIds.map((mid) => ({ mid, source: "auto" as const }))
    : missIds.map((mid) => ({ mid, source: "manual" as const }));
  for (const m of missRows) {
    batch.push(missInsertByEventStmt(c.env.DB, ev.id, m.mid, m.source));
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
  const misses = id ? await listInjuryMissesById(c.env.DB, id) : [];
  return c.json({ ok: true, id, misses } satisfies InjurySaveResp);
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
  const sourceParsed = parseRandomSource(body.randomSource);
  if ("status" in sourceParsed) return c.json(sourceParsed, sourceParsed.status);
  const drawParsed = parseDraw(body.draw);
  if ("message" in drawParsed) return c.json({ message: drawParsed.message }, 400);

  const row = await c.env.DB.prepare(
    `SELECT i.id, i.team_id, i.event_id, i.injury_name, i.out_days, i.return_day, i.auto_expand,
            i.random_source, i.draw_json, me.type AS event_type, me.match_id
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
      event_type: string;
      match_id: number;
    }>();
  if (!row) return c.json({ message: "登记不存在" }, 404);

  const name = typeof body.injuryName === "string" ? body.injuryName.trim() || null : null;
  // 未改名的旧记录允许 legacy 名（spec §7.2）
  const isLegacyName = name != null && name === row.injury_name;
  const autoExpand = autoParsed.value ?? row.auto_expand === 1;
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

  if (missIds.length) {
    const ok = await c.env.DB.prepare(
      `SELECT m.id FROM match m
       JOIN entry e1 ON e1.id = m.home_entry_id
       LEFT JOIN entry e2 ON e2.id = m.away_entry_id
       WHERE m.id IN (${missIds.map(() => "?").join(",")})
         AND (e1.team_id = ? OR e2.team_id = ?)`
    )
      .bind(...missIds, row.team_id, row.team_id)
      .all<{ id: number }>();
    const found = new Set((ok.results ?? []).map((r) => r.id));
    const bad = missIds.filter((x) => !found.has(x));
    if (bad.length) return c.json({ message: `比赛 ${bad.join(", ")} 不是该队的比赛` }, 400);
  }

  let returnDay: number | null = null;
  let calendarSeasonId: number | null = null;
  let nextMisses: { mid: number; source: "auto" | "manual" }[] = [];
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
    const plan = await planAutoExpansion(c.env.DB, {
      eventMatchId: row.match_id,
      teamId: row.team_id,
      outDays,
    });
    if (!plan.ok) return c.json(reasonBody(plan.reason), 422);
    returnDay = plan.calendar.returnDay;
    calendarSeasonId = plan.calendar.seasonId;
    nextMisses = plan.misses.map((m) => ({ mid: m.matchId, source: "auto" as const }));
  } else {
    const cal = await manualCalendar(c.env.DB, row.match_id, outDays);
    returnDay = cal.returnDay;
    calendarSeasonId = cal.seasonId;
    nextMisses = missIds.map((mid) => ({ mid, source: "manual" as const }));
  }

  const batch: D1PreparedStatement[] = [
    c.env.DB
      .prepare(
        `UPDATE injury
            SET injury_name = ?, note = ?, out_days = ?, return_day = ?, calendar_season_id = ?,
                auto_expand = ?, random_source = ?, draw_json = ?
          WHERE id = ?`
      )
      .bind(
        name,
        note,
        outDays,
        returnDay,
        calendarSeasonId,
        autoExpand ? 1 : 0,
        randomSource,
        draw ? JSON.stringify(draw) : null,
        id
      ),
    c.env.DB.prepare("DELETE FROM injury_miss WHERE injury_id = ?").bind(id),
    auditStmt(c.env.DB, c.get("user")!.id, "injury_update", row.match_id, {
      injuryId: id,
      before: { injuryName: row.injury_name, outDays: row.out_days, autoExpand: row.auto_expand === 1, returnDay: row.return_day },
      after: {
        injuryName: name,
        note,
        missMatchIds: nextMisses.map((m) => m.mid),
        outDays,
        autoExpand,
        returnDay,
      },
    }),
  ];
  for (const m of nextMisses) {
    batch.push(
      c.env.DB
        .prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (?, ?, ?)")
        .bind(id, m.mid, m.source)
    );
  }
  await c.env.DB.batch(batch);
  const misses = await listInjuryMissesById(c.env.DB, id);
  return c.json({ ok: true, id, misses } satisfies InjurySaveResp);
});

// POST /injuries/:id/recalc：按事件当前开球日 + 存量 out_days 重算自动展开（spec §7.4）
app.post("/:id/recalc", async (c) => {
  const id = Number(c.req.param("id"));
  const row = await c.env.DB.prepare(
    `SELECT i.id, i.team_id, i.event_id, i.out_days, i.auto_expand, me.match_id
     FROM injury i JOIN match_event me ON me.id = i.event_id WHERE i.id = ?`
  )
    .bind(id)
    .first<{
      id: number;
      team_id: number;
      event_id: number;
      out_days: number | null;
      auto_expand: number;
      match_id: number;
    }>();
  if (!row) return c.json({ message: "登记不存在" }, 404);
  if (row.auto_expand !== 1)
    return c.json({ message: "该登记不是自动展开模式，无法重算", code: "not_auto" }, 409);
  if (row.out_days == null)
    return c.json(
      { message: "该登记缺少伤停天数，请先补全", code: "out_days_missing" },
      400
    );

  const plan = await planAutoExpansion(c.env.DB, {
    eventMatchId: row.match_id,
    teamId: row.team_id,
    outDays: row.out_days,
  });
  if (!plan.ok) return c.json(reasonBody(plan.reason), 422);

  const oldRows = await c.env.DB.prepare(
    "SELECT match_id FROM injury_miss WHERE injury_id = ?"
  )
    .bind(id)
    .all<{ match_id: number }>();
  const before = new Set((oldRows.results ?? []).map((r) => r.match_id));
  const after = new Set(plan.misses.map((m) => m.matchId));
  const added = [...after].filter((x) => !before.has(x));
  const removed = [...before].filter((x) => !after.has(x));
  const returnDay = plan.calendar.returnDay;

  const batch: D1PreparedStatement[] = [
    c.env.DB.prepare("UPDATE injury SET return_day = ?, calendar_season_id = ? WHERE id = ?")
      .bind(returnDay, plan.calendar.seasonId, id),
    c.env.DB.prepare("DELETE FROM injury_miss WHERE injury_id = ? AND source = 'auto'").bind(id),
    auditStmt(c.env.DB, c.get("user")!.id, "injury_recalc", row.match_id, {
      injuryId: id,
      before: [...before],
      after: [...after],
      added,
      removed,
      returnDay,
    }),
  ];
  for (const m of plan.misses) {
    batch.push(
      c.env.DB
        .prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (?, ?, 'auto')")
        .bind(id, m.matchId)
    );
  }
  await c.env.DB.batch(batch);
  const misses = await listInjuryMissesById(c.env.DB, id);
  return c.json({ ok: true, added, removed, misses, returnDay } satisfies InjuryRecalcResp);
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
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM injury WHERE id = ?").bind(id),
    auditStmt(c.env.DB, c.get("user")!.id, "injury_delete", row.match_id, {
      injuryId: id,
      eventId: row.event_id,
      playerId: row.player_id,
    }),
  ]);
  return c.json({ ok: true });
});

export default app;
