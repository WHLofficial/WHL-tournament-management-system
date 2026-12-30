import { Hono } from "hono";
import type { AppEnv } from "../env";
import { rateLimit } from "../lib/ratelimit";
import {
  fetchMatchLineup,
  fetchTeamMatchLineup,
  LineupError,
  normalizeAssign,
  parseAssignJson,
  validateAssign,
  validateLineupSlots,
  writeLineup,
  writeLineupStmt,
} from "../lib/lineup";
import { AuthApiError, authBindTeam, boundAccounts, boundTeamId, teamMembers } from "../lib/authClient";
import { requirePermission, requirePwChanged } from "../middleware/auth";
import { computeSuspensions, parseSuspensionConfig } from "../lib/suspension";
import { listActiveInjuries } from "../lib/injury";
import { SQUAD_PLAYERS_SQL, squadOwnedCountSql } from "../lib/squad";
import { auditStmt } from "../lib/audit";
import {
  accountNames,
  findGrantForGrantee,
  findGrantForTeam,
  getGranteeSession,
  listGranteeSessionRows,
  listGranteeSessions,
  toGranteeSessions,
} from "../lib/lineupProxy";
import { loadPlayerMeta, trimPlayerMetaForPool } from "../lib/playerMeta";
import { mediaUrl } from "../lib/media";
import {
  getTiebreakers,
  readStandings,
  readStageTrendWithLineage,
  readTournamentForm,
  type StageTrendLineage,
  type StandRow,
} from "../lib/standings";
import { ordinal, positionGroupOf } from "../../shared/roster";
import { BUILDUPS, FORMS, decodeFut25, decodeFut26 } from "../../shared/tactics";
import type {
  CoachMeSeasonMatchDTO,
  CoachMeSeasonResp,
  CoachPlayerSeasonStatDTO,
  CoachPlayerStatsResp,
  CoachStatusPlayerDTO,
  CoachStatusResp,
  LineupSubmitBody,
  PlayerMeta,
  ProxyBoardResp,
  TacticArchiveDTO,
} from "../../shared/types";
import { BYE_NOTE } from "../../shared/matchNotes";

// 教练侧：凭认证码绑定球队 + 我的球队。一账号一队；解绑只走管理员接口。
// v1.0.0：绑定真源在 auth 库（team_binding），本仓只读派生（AUTH_DB）。
const app = new Hono<AppEnv>();

// 教练侧全部端点旧判定 = 仅登录 + 未锁定（观众号也持 tour.team.bind，锁定在 /bind 内拦截）
app.use("*", requirePermission("tour.team.bind", "user"));
app.use("*", requirePwChanged);

app.post("/bind", async (c) => {
  const user = c.get("user")!;
  // 观众号锁定：放限流前，不烧失败次数
  if (user.locked) {
    return c.json({ message: "你的账号暂不能绑定球队，请联系管理员解锁" }, 403);
  }
  // 按 IP 限尝试次数：10 分钟窗口 5 次（正常输入一次就成功，够防爆破）
  const ip = c.req.header("CF-Connecting-IP") ?? "local";
  const ok = await rateLimit(c.env, `bindfail:${ip}`, 5, 600);
  if (!ok) {
    return c.json({ message: "尝试太频繁，请 10 分钟后再来" }, 429);
  }

  const body = await c.req.json<{ code?: string }>().catch(() => null);
  const code = body?.code?.trim().toUpperCase();
  if (!code || code.length !== 8) {
    return c.json({ message: "认证码格式不对，应为 8 位字母数字" }, 400);
  }

  // v1.0.0：绑定真源在 auth（team_binding），烧码经机器通道写认证中心；
  // 一次性码、一账号一队并发闸、审计全在 auth 单事务内完成。
  try {
    const { teamId } = await authBindTeam(c.env, { code, accountId: user.id, via: "tour" });
    return c.json({ ok: true, teamId });
  } catch (e) {
    if (e instanceof AuthApiError) {
      if (e.code === "invalid_code") return c.json({ message: "认证码无效或已过期" }, 400);
      if (e.code === "already_bound") return c.json({ message: "该账号已经绑定了球队，解绑需联系管理员" }, 409);
      return c.json({ message: "认证中心暂不可用，请稍后再试" }, 502);
    }
    throw e;
  }
});

// 名册条目挂 meta 的口径只此一处：查得到（且裁剪后不空）才加字段，查不到不加空壳 ——
// 前端按「有 meta 才渲染属性行，没有就写无数据」降级，两种状态都能对上。
function poolPlayer(
  p: { id: number; name: string; number: string | null },
  metas: Map<number, PlayerMeta>,
): { id: number; name: string; number: string | null; meta?: PlayerMeta } {
  const raw = metas.get(p.id);
  const meta = raw ? trimPlayerMetaForPool(raw) : undefined;
  return meta
    ? { id: p.id, name: p.name, number: p.number, meta }
    : { id: p.id, name: p.name, number: p.number };
}

// 本队名单（抽成函数供 /me/team 与教练首屏聚合 /bootstrap 共用）
async function buildMeTeam(env: AppEnv["Bindings"], tm: number) {
  // 首波四条互不依赖（队名/名单/成员/参赛记录）并行发；player_meta 依赖球员 id，留在下一跳
  const [team, players, members, entries] = await Promise.all([
    env.DB.prepare("SELECT id, name, logo_key FROM team WHERE id = ?")
      .bind(tm)
      .first<{ id: number; name: string; logo_key: string | null }>(),
    env.DB.prepare(SQUAD_PLAYERS_SQL)
      .bind(tm)
      .all<{ id: number; name: string; number: string | null }>(),
    teamMembers(env, tm),
    env.DB.prepare(
      `SELECT e.id, t.name AS tournament_name, t.status, g.name AS group_name, e.seed
       FROM entry e
       JOIN tournament t ON t.id = e.tournament_id
       LEFT JOIN "group" g ON g.id = e.group_id
       WHERE e.team_id = ? ORDER BY t.created_at DESC`
    )
      .bind(tm)
      .all<{
        id: number;
        tournament_name: string;
        status: string;
        group_name: string | null;
        seed: number;
      }>(),
  ]);
  // FC26 数据（属性 / 徽章 / 身高）随名册一起下发：编排队长与定位球时，候选行要显示属性 pill
  // 与金银徽章，而阵容还没提交过的人只能从这里拿（阵容 DTO 只覆盖已提交/已指派的人）。
  // 拿到 id 才查得了，所以排在名单查询之后；一次 IN 查询，坏表/无数据在 loadPlayerMeta 内降级。
  const metas = await loadPlayerMeta(env.DB, players.results.map((p) => p.id));
  return {
    id: team?.id ?? tm,
    name: team?.name ?? "",
    logoUrl: mediaUrl(team?.logo_key ?? null),
    players: players.results.map((p) => ({
      ...poolPlayer(p, metas),
      positionGroup: positionGroupOf(metas.get(p.id)),
    })),
    members: members.map((m) => ({
      id: m.userId,
      name: m.name,
      joinedAt: m.joinedAt,
    })),
    entries: entries.results.map((e) => ({
      id: e.id,
      tournamentName: e.tournament_name,
      status: e.status,
      groupName: e.group_name,
      seed: e.seed,
    })),
  };
}

// 我的球队（未绑定时 team 为 null）
app.get("/me/team", async (c) => {
  const user = c.get("user")!;
  const tm = await boundTeamId(c.env, user.id);
  if (!tm) return c.json({ team: null });
  return c.json({ team: await buildMeTeam(c.env, tm) });
});

// 教练侧写入口约定：阵容提交是唯一的教练写赛事数据端点（一赛一队一份，重复提交覆盖）。
// 可见性：赛前仅管理员可见（备案）；开赛（live）后公开。教练回显只看得到自己那份，看不到对手的。

async function teamIdOf(env: AppEnv["Bindings"], userId: number): Promise<number | null> {
  return boundTeamId(env, userId);
}

// 导出给 tests/d1-read-plan.test.ts 跑 EXPLAIN QUERY PLAN 用
export const COACH_ME_MATCHES_SQL = `SELECT m.id, m.round, m.leg, m.note,
       m.kickoff_week, m.kickoff_day, m.kickoff_time,
       t.id AS tournament_id, t.name AS tournament_name,
       s.name AS stage_name, s.kind AS stage_kind,
       he.team_id AS home_tid, ae.team_id AS away_tid,
       ht.name AS home_team_name, at.name AS away_team_name,
       ts.id AS sub_id, g.id AS grant_id
     FROM match m
     JOIN stage s ON s.id = m.stage_id
     JOIN tournament t ON t.id = s.tournament_id
     LEFT JOIN entry he ON he.id = m.home_entry_id
     LEFT JOIN entry ae ON ae.id = m.away_entry_id
     LEFT JOIN team ht ON ht.id = he.team_id
     LEFT JOIN team at ON at.id = ae.team_id
     LEFT JOIN tactic_submission ts ON ts.match_id = m.id AND ts.team_id = ?
     LEFT JOIN lineup_proxy_grant g ON g.id = (SELECT MIN(g2.id) FROM lineup_proxy_grant g2
       WHERE g2.match_id = m.id AND g2.team_id = ? AND g2.revoked_at IS NULL)
     WHERE m.status = 'pending' AND t.status != 'draft'
       AND (m.note IS NULL OR m.note != '${BYE_NOTE}')
       AND (m.home_entry_id IN (SELECT id FROM entry WHERE team_id = ?)
            OR m.away_entry_id IN (SELECT id FROM entry WHERE team_id = ?))
     ORDER BY (m.kickoff_week IS NULL), m.kickoff_week, m.kickoff_day, m.kickoff_time,
              t.created_at DESC, s.sort_order, m.round, m.slot`;

// 本队待开的比赛（抽成函数供 /me/matches 与教练首屏聚合 /bootstrap 共用）
async function buildMeMatches(db: D1Database, teamId: number) {
  const rows = await db
    .prepare(COACH_ME_MATCHES_SQL)
    .bind(teamId, teamId, teamId, teamId)
    .all<{
      id: number;
      round: number;
      leg: number | null;
      kickoff_week: number | null;
      kickoff_day: number | null;
      kickoff_time: string | null;
      tournament_id: number;
      tournament_name: string;
      stage_name: string | null;
      stage_kind: "elim" | "round_robin" | "group" | "qualifier";
      home_tid: number | null;
      away_tid: number | null;
      home_team_name: string | null;
      away_team_name: string | null;
      sub_id: number | null;
      grant_id: number | null;
    }>();
  return (rows.results ?? []).map((r) => {
    const side: "home" | "away" = r.home_tid === teamId ? "home" : "away";
    return {
      id: r.id,
      tournamentId: r.tournament_id,
      tournamentName: r.tournament_name,
      stageName: r.stage_name,
      stageKind: r.stage_kind,
      round: r.round,
      leg: r.leg,
      side,
      opponentName: side === "home" ? r.away_team_name : r.home_team_name,
      submitted: r.sub_id !== null,
      // 本场本队的阵容已授权别人代打：本队教练此时交不了，板上要说清缘由
      proxyGranted: r.grant_id !== null,
      kickoffWeek: r.kickoff_week,
      kickoffDay: r.kickoff_day,
      kickoffTime: r.kickoff_time,
    };
  });
}

// 本队待开的比赛：选一场提交阵容用。轮空场排除（没有对阵意义）
app.get("/me/matches", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ matches: [] });
  return c.json({ matches: await buildMeMatches(c.env.DB, teamId) });
});

// 某队在某赛事下的停赛清单（口径与录入端一致）。战术板的「本队状态」与代打板都要用，
// 唯一差别只是传进来的 teamId 是谁，故抽出来共用。
async function suspensionSliceOf(
  db: D1Database,
  teamId: number,
  tid: number,
  configJson: string | null,
): Promise<{ yellowThreshold: number; players: CoachStatusPlayerDTO[] }> {
  const cfg = parseSuspensionConfig(configJson);
  // 只重放本队：多队赛事里别队的牌与本队口径无关
  const all = await computeSuspensions(db, tid, cfg, teamId);
  const players = all
    .filter((p) => p.teamId === teamId && (p.remaining > 0 || p.yellows > 0))
    .map((p) => ({
      playerId: p.playerId,
      playerName: p.playerName,
      remaining: p.remaining,
      yellows: p.yellows,
    }))
    .sort((a, b) => b.remaining - a.remaining || b.yellows - a.yellows || a.playerId - b.playerId);
  return { yellowThreshold: cfg.yellowThreshold, players };
}

// 本队伤停/停赛概览：战术板上的状态提示（只读；全部只提示不拦截）。
// 停赛按赛事算（红黄牌在赛事内独立累计，故板上要能切赛事）；伤停跨赛事，不随赛事变。
// 导出给 tests/d1-read-plan.test.ts 跑 EXPLAIN QUERY PLAN 用
export const COACH_DEFAULT_TOURNAMENT_SQL = `SELECT t.id AS tournament_id
       FROM match m
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t ON t.id = s.tournament_id
       LEFT JOIN entry he ON he.id = m.home_entry_id
       LEFT JOIN entry ae ON ae.id = m.away_entry_id
       WHERE m.status = 'pending' AND t.status NOT IN ('draft', 'archived')
         AND (m.note IS NULL OR m.note != '${BYE_NOTE}')
         AND (m.home_entry_id IN (SELECT id FROM entry WHERE team_id = ?)
              OR m.away_entry_id IN (SELECT id FROM entry WHERE team_id = ?))
       ORDER BY (m.kickoff_week IS NULL), m.kickoff_week,
                (m.kickoff_day IS NULL), m.kickoff_day,
                (m.kickoff_time IS NULL), m.kickoff_time,
                s.sort_order, m.round, m.slot,
                t.created_at DESC, t.id DESC, m.id LIMIT 1`;

app.get("/me/status", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  const empty: CoachStatusResp = {
    tournaments: [],
    tournamentId: null,
    yellowThreshold: 0,
    players: [],
    injuries: [],
  };
  if (!teamId) return c.json(empty);

  // 本队可看的赛事（已报名、且赛事已发布，草稿不暴露）、默认赛事、本队伤停三者的 SQL 互不依赖，
  // 一批并行取；config_json 顺带查出，省掉单独读停赛口径的那次往返。
  const [rows, next, injuries] = await Promise.all([
    c.env.DB.prepare(
      `SELECT t.id AS tournament_id, t.name, t.config_json
       FROM entry e JOIN tournament t ON t.id = e.tournament_id
       WHERE e.team_id = ? AND t.status != 'draft'
       ORDER BY t.created_at DESC, t.id DESC`,
    )
      .bind(teamId)
      .all<{ tournament_id: number; name: string; config_json: string | null }>(),
    // 默认赛事：本队最近一场待开比赛所在赛事（口径同 /me/matches）；没有待开比赛就取最新赛事
    c.env.DB.prepare(COACH_DEFAULT_TOURNAMENT_SQL)
      .bind(teamId, teamId)
      .first<{ tournament_id: number }>(),
    listActiveInjuries(c.env.DB, teamId),
  ]);
  const rowsAll = rows.results ?? [];
  const tournaments = rowsAll.map((r) => ({ tournamentId: r.tournament_id, name: r.name }));
  const defTid = next?.tournament_id ?? tournaments[0]?.tournamentId ?? null;
  const list = tournaments.map((t) => ({ ...t, default: t.tournamentId === defTid }));

  // 传入的赛事不属于本队就静默回落默认（教练手改 URL 也不该看到别队赛事）
  const want = Number(c.req.query("tournamentId"));
  const tid = list.some((t) => t.tournamentId === want) ? want : defTid;
  if (tid == null) return c.json({ ...empty, tournaments: list, injuries });

  const cfgJson = rowsAll.find((r) => r.tournament_id === tid)?.config_json ?? null;
  const slice = await suspensionSliceOf(c.env.DB, teamId, tid, cfgJson);

  const resp: CoachStatusResp = {
    tournaments: list,
    tournamentId: tid,
    yellowThreshold: slice.yellowThreshold,
    players: slice.players,
    injuries,
  };
  return c.json(resp);
});

// 球员本赛季数据走 club 只读聚合：前端只认一个 BFF，不逐个球员打 club。
// club 端点按 fc_id 查（tour player.id 与 fc_id 同键），返回 seasons[].total。
const PLAYER_STATS_TTL_SECONDS = 600;
const PLAYER_STATS_DEGRADED_TTL_SECONDS = 60;
const PLAYER_STAT_CACHE_PREFIX = "cache:coach-player-stat:v1";
const CLUB_FETCH_TIMEOUT_MS = 5000;

function clubApiBase(env: AppEnv["Bindings"]): string | null {
  const base = env.CLUB_API_BASE?.trim().replace(/\/+$/, "");
  return base || null;
}

async function fetchClubJson<T>(url: string): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLUB_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function clubSeasonOf(env: AppEnv["Bindings"], requested: number | null): Promise<number | null> {
  if (requested) return requested;
  const cacheKey = "cache:club-current-season";
  try {
    const cached = await env.KV.get<number>(cacheKey, "json");
    if (typeof cached === "number" && Number.isInteger(cached)) return cached;
  } catch {
    /* KV 不可用就走实时查询 */
  }
  const base = clubApiBase(env);
  if (base) {
    const current = await fetchClubJson<{ season?: { season?: number } }>(`${base}/api/seasons/current`);
    const season = current?.season?.season;
    if (typeof season === "number" && Number.isInteger(season)) {
      try {
        await env.KV.put(cacheKey, JSON.stringify(season), { expirationTtl: 300 });
      } catch {
        /* 缓存写失败不影响本次响应 */
      }
      return season;
    }
  }
  // club 不可达时退回 tour 自己的赛季名（S9 -> 9），保证页面仍能显示名册，只是统计会降级。
  const row = await env.DB.prepare("SELECT name FROM season ORDER BY id DESC LIMIT 1").first<{ name: string }>();
  const m = /^S(\d+)$/i.exec(row?.name ?? "");
  return m ? Number(m[1]) : null;
}

type PlayerSeasonStat = { position: string | null; stats: CoachPlayerSeasonStatDTO | null };

// 返回 null 表示接口失败/基础配置缺失；成功但无赛季 total 返回 { position, stats: null }。
async function playerSeasonStatOf(
  env: AppEnv["Bindings"],
  playerId: number,
  season: number | null,
): Promise<PlayerSeasonStat | null> {
  const base = clubApiBase(env);
  if (!base || season == null) return null;
  const cacheKey = `${PLAYER_STAT_CACHE_PREFIX}:${season}:${playerId}`;
  try {
    const cached = await env.KV.get<PlayerSeasonStat>(cacheKey, "json");
    if (cached && typeof cached === "object" && "stats" in cached) return cached;
  } catch {
    /* KV 不可用就回源 club */
  }
  type ClubTotal = {
    appearances?: number;
    goals?: number;
    assists?: number;
    yellow?: number;
    red?: number;
    ratingCount?: number;
    avgRating?: number | null;
    cleanSheets?: number;
    saves?: number;
  };
  type ClubSeason = { season?: number; total?: ClubTotal };
  type ClubRoot = {
    player?: { position?: string | null };
    seasons?: ClubSeason[];
  };
  type ClubPayload = ClubRoot & {
    // 兼容旧测试/旧版 club 的 { result: ... } 包层
    result?: ClubRoot;
  };
  const payload = await fetchClubJson<ClubPayload>(`${base}/api/players/${playerId}/matches`);
  if (payload == null) return null;
  // 真实 club 响应是顶层 { player, seasons, matches }；旧/测试可能是 { result: ... }。
  const root = payload.result ?? payload;
  const position = root?.player?.position ?? null;
  const total = root?.seasons?.find((s) => s.season === season)?.total;
  // total 缺失也要带上 position：门将列（零封/扑救）靠它决定语义，stats 仍为 null 表级降级。
  let result: PlayerSeasonStat;
  if (!total) {
    result = { position, stats: null };
  } else {
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    result = {
      position,
      stats: {
        appearances: num(total.appearances),
        goals: num(total.goals),
        assists: num(total.assists),
        yellow: num(total.yellow),
        red: num(total.red),
        ratingCount: num(total.ratingCount),
        avgRating:
          typeof total.avgRating === "number" && Number.isFinite(total.avgRating) ? total.avgRating : null,
        cleanSheets: num(total.cleanSheets),
        saves: num(total.saves),
      },
    };
  }
  try {
    // 成功结果（含 no-data）才写单球员缓存；失败不写，避免把短时故障固化 600s。
    await env.KV.put(cacheKey, JSON.stringify(result), { expirationTtl: PLAYER_STATS_TTL_SECONDS });
  } catch {
    /* 缓存写失败不影响本次响应 */
  }
  return result;
}

app.get("/me/player-stats", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ message: "请先绑定球队" }, 403);
  if (!(await rateLimit(c.env, `pstats:${user.id}`, 30, 60))) {
    return c.json({ message: "刷新太频繁，请稍后再试" }, 429);
  }

  const rawSeason = Number(c.req.query("season"));
  const requested = Number.isInteger(rawSeason) && rawSeason > 0 ? rawSeason : null;
  const season = await clubSeasonOf(c.env, requested);
  const cacheKey = `cache:coach-player-stats:v2:${teamId}:${season ?? "unknown"}`;
  try {
    const cached = await c.env.KV.get<CoachPlayerStatsResp>(cacheKey, "json");
    if (cached) return c.json(cached);
  } catch {
    /* KV 不可用就当没缓存，不阻断页面 */
  }

  const players = await c.env.DB.prepare(SQUAD_PLAYERS_SQL)
    .bind(teamId)
    .all<{ id: number; name: string; number: string | null }>();
  const rows = players.results ?? [];
  const fetched = await mapLimit(rows, 6, (p) => playerSeasonStatOf(c.env, p.id, season));
  const stats = rows.map((p, i) => {
    const r = fetched[i];
    return {
      playerId: p.id,
      name: p.name,
      number: p.number,
      position: r?.position ?? null,
      stats: r?.stats ?? null,
    };
  });
  const clubReady = clubApiBase(c.env) != null && season != null;
  // 只有真正的接口失败/基础配置缺失才短缓存；成功但无 total 的降级不算失败。
  const fetchFailed = !clubReady || fetched.some((r) => r === null);
  const degraded = !clubReady || stats.some((p) => p.stats === null);
  const resp: CoachPlayerStatsResp = { season, players: stats, degraded };
  try {
    await c.env.KV.put(cacheKey, JSON.stringify(resp), {
      expirationTtl: fetchFailed ? PLAYER_STATS_DEGRADED_TTL_SECONDS : PLAYER_STATS_TTL_SECONDS,
    });
  } catch {
    /* 缓存写失败不影响本次响应 */
  }
  return c.json(resp);
});

// ---------- 本队赛季（MyTeam 工作台 B/C 共用，只读） ----------
// spec §6.3：无 KV；entry + 场次 + 积分榜 + 阶段兜底四组查询。summary 优先积分榜，
// 淘汰赛（或积分榜暂无该队行）回落本队完赛聚合，不逐场查询。
const COACH_ME_SEASON_ENTRY_SQL = `SELECT e.id AS entry_id, t.id AS tournament_id,
       t.name AS tournament_name, t.status AS tournament_status,
       tm.id AS team_id, tm.name AS team_name, tm.logo_key AS team_logo_key
     FROM entry e
     JOIN tournament t ON t.id = e.tournament_id
     JOIN team tm ON tm.id = e.team_id
     WHERE e.team_id = ? AND e.tournament_id = ? AND t.status != 'draft'
     LIMIT 1`;

const COACH_ME_SEASON_LATEST_ENTRY_SQL = `SELECT e.id AS entry_id, t.id AS tournament_id,
       t.name AS tournament_name, t.status AS tournament_status,
       tm.id AS team_id, tm.name AS team_name, tm.logo_key AS team_logo_key
     FROM entry e
     JOIN tournament t ON t.id = e.tournament_id
     JOIN team tm ON tm.id = e.team_id
     WHERE e.team_id = ? AND t.status NOT IN ('draft', 'archived')
     ORDER BY t.created_at DESC, e.id DESC
     LIMIT 1`;

type SeasonEntryRow = {
  entry_id: number;
  tournament_id: number;
  tournament_name: string;
  tournament_status: string;
  team_id: number;
  team_name: string;
  team_logo_key: string | null;
};

// 阶段兜底：本队还没有任何场次（赛程未生成）时，仍按 spec §6.3 给「第一个非淘汰阶段」。
// 资格赛没有积分榜，同样不进这个兜底（spec §5.6）。
const COACH_ME_SEASON_FIRST_STAGE_SQL = `SELECT id, name, kind, sort_order
     FROM stage
     WHERE tournament_id = ? AND kind NOT IN ('elim', 'qualifier')
     ORDER BY sort_order, id
     LIMIT 1`;

type SeasonFirstStageRow = {
  id: number;
  name: string | null;
  kind: "round_robin" | "group";
  sort_order: number;
};

// 导出给 tests/d1-read-plan.test.ts 跑 EXPLAIN QUERY PLAN 用。
// 本队 entry 走 IN 子查询（保 idx_match_home/away 命中），赛事经 stage 子查询收窄，避免 match 全表 OR。
export const COACH_ME_SEASON_MATCHES_SQL = `SELECT m.id, m.round, m.leg, m.note, m.walkover_side,
       m.score_home, m.score_away, m.pen_home, m.pen_away, m.status, m.winner_entry_id,
       m.kickoff_week, m.kickoff_day, m.kickoff_time,
       s.id AS stage_id, s.name AS stage_name, s.kind AS stage_kind, s.sort_order,
       t.id AS tournament_id, t.name AS tournament_name, t.status AS tournament_status,
       he.id AS home_eid, ae.id AS away_eid,
       ht.id AS home_tid, ht.name AS home_team_name, ht.logo_key AS home_logo_key,
       at.id AS away_tid, at.name AS away_team_name, at.logo_key AS away_logo_key,
       ts.id AS sub_id, g.id AS grant_id
     FROM match m
     JOIN stage s ON s.id = m.stage_id
     JOIN tournament t ON t.id = s.tournament_id
     LEFT JOIN entry he ON he.id = m.home_entry_id
     LEFT JOIN entry ae ON ae.id = m.away_entry_id
     LEFT JOIN team ht ON ht.id = he.team_id
     LEFT JOIN team at ON at.id = ae.team_id
     LEFT JOIN tactic_submission ts ON ts.match_id = m.id AND ts.team_id = ?
     LEFT JOIN lineup_proxy_grant g ON g.id = (SELECT MIN(g2.id) FROM lineup_proxy_grant g2
       WHERE g2.match_id = m.id AND g2.team_id = ? AND g2.revoked_at IS NULL)
     WHERE (m.home_entry_id IN (SELECT id FROM entry WHERE team_id = ?)
            OR m.away_entry_id IN (SELECT id FROM entry WHERE team_id = ?))
       AND t.status NOT IN ('draft', 'archived')
     ORDER BY (m.kickoff_week IS NULL), m.kickoff_week, m.kickoff_day, m.kickoff_time,
              s.sort_order, m.round, m.leg, m.id`;

type SeasonMatchRow = {
  id: number;
  round: number;
  leg: number | null;
  note: string | null;
  walkover_side: string | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  status: "pending" | "live" | "finished";
  winner_entry_id: number | null;
  kickoff_week: number | null;
  kickoff_day: number | null;
  kickoff_time: string | null;
  stage_id: number;
  stage_name: string | null;
  stage_kind: "elim" | "round_robin" | "group" | "qualifier";
  sort_order: number;
  tournament_id: number;
  tournament_name: string;
  tournament_status: string;
  home_eid: number | null;
  away_eid: number | null;
  home_tid: number | null;
  home_team_name: string | null;
  home_logo_key: string | null;
  away_tid: number | null;
  away_team_name: string | null;
  away_logo_key: string | null;
  sub_id: number | null;
  grant_id: number | null;
};

function seasonMatchOf(r: SeasonMatchRow, teamId: number): CoachMeSeasonMatchDTO {
  // 同一球队在不同赛事有不同 entry：主客必须按 team_id 判，不能拿默认赛事的 entry_id 比。
  const home = r.home_tid === teamId;
  const side: "home" | "away" = home ? "home" : "away";
  const oppEntryId = home ? r.away_eid : r.home_eid;
  const oppTid = home ? r.away_tid : r.home_tid;
  const oppName = home ? r.away_team_name : r.home_team_name;
  const oppLogoKey = home ? r.away_logo_key : r.home_logo_key;
  const opponent =
    oppEntryId != null && oppTid != null && oppName != null
      ? { teamId: oppTid, name: oppName, logoUrl: mediaUrl(oppLogoKey) }
      : null;

  const wo = r.walkover_side;
  const walkover: "home" | "away" | "both" | null =
    wo === "home" || wo === "away" || wo === "both" ? wo : null;

  const scoreFor = home ? r.score_home : r.score_away;
  const scoreAgainst = home ? r.score_away : r.score_home;
  const penFor = home ? r.pen_home : r.pen_away;
  const penAgainst = home ? r.pen_away : r.pen_home;

  let result: "W" | "D" | "L" | null = null;
  if (r.status === "finished") {
    if (walkover === "both") {
      // 双弃权：双方各记负但不判胜负，UI 只显「双弃权」
      result = null;
    } else if (walkover != null) {
      result = walkover === side ? "L" : "W";
    } else if (r.winner_entry_id != null) {
      // 点球/加时等无法用比分表达的胜负由 winner_entry_id 表达；跨赛事 entry 不同，
      // 只把它折算到主/客边，再与当前球队的 side 比。
      const winnerSide = r.winner_entry_id === r.home_eid ? "home" : "away";
      result = winnerSide === side ? "W" : "L";
    } else {
      const sf = scoreFor ?? 0;
      const sa = scoreAgainst ?? 0;
      result = sf === sa ? "D" : sf > sa ? "W" : "L";
    }
  }

  return {
    id: r.id,
    tournamentId: r.tournament_id,
    tournamentName: r.tournament_name,
    stageId: r.stage_id,
    stageName: r.stage_name,
    stageKind: r.stage_kind,
    round: r.round,
    leg: r.leg,
    kickoffWeek: r.kickoff_week,
    kickoffDay: r.kickoff_day,
    kickoffTime: r.kickoff_time,
    status: r.status,
    side,
    isBye: r.note === BYE_NOTE,
    opponent,
    scoreFor,
    scoreAgainst,
    penFor,
    penAgainst,
    result,
    walkoverSide: walkover,
    lineupSubmitted: r.sub_id !== null,
    proxyGranted: r.grant_id !== null,
  };
}

type SeasonStageMeta = { name: string | null; kind: "elim" | "round_robin" | "group" | "qualifier"; sortOrder: number };

async function buildMeSeason(
  env: AppEnv["Bindings"],
  entry: SeasonEntryRow,
): Promise<NonNullable<CoachMeSeasonResp["season"]>> {
  const [matchRes, firstStage] = await Promise.all([
    env.DB.prepare(COACH_ME_SEASON_MATCHES_SQL)
      .bind(entry.team_id, entry.team_id, entry.team_id, entry.team_id)
      .all<SeasonMatchRow>(),
    env.DB.prepare(COACH_ME_SEASON_FIRST_STAGE_SQL)
      .bind(entry.tournament_id)
      .first<SeasonFirstStageRow>(),
  ]);
  const rows = matchRes.results ?? [];
  const allMatches = rows.map((r) => seasonMatchOf(r, entry.team_id));
  // 默认赛事只负责下一场卡、赛季状态与摘要；赛程/近期比赛取全赛事。
  const matches = allMatches.filter((m) => m.tournamentId === entry.tournament_id);

  // 阶段元数据随场次一起带回；本队场次为空时用第一个非淘汰阶段兜底（赛程未生成也有阶段名/赛制）
  const stageMeta = new Map<number, SeasonStageMeta>();
  for (const r of rows) {
    if (!stageMeta.has(r.stage_id)) {
      stageMeta.set(r.stage_id, { name: r.stage_name, kind: r.stage_kind, sortOrder: r.sort_order });
    }
  }
  if (firstStage && !stageMeta.has(firstStage.id)) {
    stageMeta.set(firstStage.id, {
      name: firstStage.name,
      kind: firstStage.kind,
      sortOrder: firstStage.sort_order,
    });
  }
  const firstNonElim = firstStage?.id ?? null;

  // 轮空不参与「下一场/接下来五场/最近五场」；只留在 matches 里供完整赛程显示
  const upcoming = matches.filter((m) => m.status === "pending" && !m.isBye);
  const nextMatch = upcoming[0] ?? null;
  const nextMatches = upcoming.slice(0, 5);
  const finished = matches.filter((m) => m.status === "finished" && !m.isBye);
  const recentMatches = finished.slice(-5).reverse();

  const allUpcoming = allMatches.filter((m) => m.status === "pending" && !m.isBye);
  const allNextMatches = allUpcoming.slice(0, 5);
  const allFinished = allMatches.filter((m) => m.status === "finished" && !m.isBye);
  const allRecentMatches = allFinished.slice(-5).reverse();

  // 阶段口径：下一场 → 最近一场完赛 → 第一个非淘汰阶段（都取自本队场次）
  const stageId = nextMatch?.stageId ?? recentMatches[0]?.stageId ?? firstNonElim;
  const meta = stageId != null ? stageMeta.get(stageId) : undefined;
  const stageKind = meta?.kind ?? null;
  const stageName = meta?.name ?? null;
  const stageLabel =
    stageName ??
    (stageKind === "group"
      ? "小组赛"
      : stageKind === "round_robin"
        ? "联赛阶段"
        : stageKind === "elim"
          ? "淘汰赛"
          : stageKind === "qualifier"
            ? "资格赛"
            : "赛程");

  // 积分榜优先（只覆盖 group/round_robin）；淘汰赛或榜上无本队行 → 本队完赛聚合。
  // 只读目标阶段：同分规则/近况/榜行都按 stageId 收窄，不再全赛事逐阶段扇出。
  let standings: StandRow[] = [];
  let trendLineage: StageTrendLineage | null = null;
  if (stageId != null && (stageKind === "group" || stageKind === "round_robin")) {
    const [chain, formMap] = await Promise.all([
      getTiebreakers(env.DB, entry.tournament_id),
      readTournamentForm(env.DB, entry.tournament_id),
    ]);
    const [rows, lineage] = await Promise.all([
      readStandings(env.DB, stageId, chain),
      readStageTrendWithLineage(env.DB, entry.tournament_id, stageId),
    ]);
    trendLineage = lineage;
    standings = rows;
    for (const row of standings) {
      row.form = formMap.get(row.entryId) ?? [];
      row.rankTrend = lineage.pointsByEntry.get(row.entryId) ?? [];
    }
  }
  const standingRow = standings.find((row) => row.entryId === entry.entry_id);
  const opponentRow =
    nextMatch?.opponent != null
      ? standings.find((row) => row.teamId === nextMatch.opponent!.teamId)
      : undefined;
  if (nextMatch && opponentRow) {
    nextMatch.opponentRecord = {
      won: opponentRow.won,
      drawn: opponentRow.drawn,
      lost: opponentRow.lost,
    };
  }

  // 纵轴域：小组按本组行数（null 组也按 null===null 统计，不采用 helper 的阶段级行数）；
  // 循环赛用 carry 链根域（无链时阶段行数）。计算不到（≤0）省略。
  let rankDomainMax: number | undefined;
  if (standingRow) {
    const domain =
      stageKind === "group"
        ? standings.filter((r) => r.groupId === standingRow.groupId).length
        : (trendLineage?.rankDomainMax ?? standings.length);
    if (domain > 0) rankDomainMax = domain;
  }
  const summary: NonNullable<CoachMeSeasonResp["season"]>["summary"] = standingRow
    ? {
        played: standingRow.played,
        won: standingRow.won,
        drawn: standingRow.drawn,
        lost: standingRow.lost,
        goalsFor: standingRow.goalsFor,
        goalsAgainst: standingRow.goalsAgainst,
        goalDiff: standingRow.goalsFor - standingRow.goalsAgainst,
        points: standingRow.pts,
        rank: standingRow.rank,
        rankLabel: ordinal(standingRow.rank),
        stageName,
        form: standingRow.form ?? [],
        rankTrend: standingRow.rankTrend ?? [],
        ...(rankDomainMax != null ? { rankDomainMax } : {}),
        rankTrendOverall: stageKind === "group" ? false : (trendLineage?.rankTrendOverall ?? false),
      }
    : (() => {
        const won = finished.filter((m) => m.result === "W").length;
        const drawn = finished.filter((m) => m.result === "D").length;
        const goalsFor = finished.reduce((n, m) => n + (m.scoreFor ?? 0), 0);
        const goalsAgainst = finished.reduce((n, m) => n + (m.scoreAgainst ?? 0), 0);
        return {
          played: finished.length,
          won,
          drawn,
          // 双弃权 result 为 null：双方各记负（与 formLetterOf 同口径）
          lost: finished.length - won - drawn,
          goalsFor,
          goalsAgainst,
          goalDiff: goalsFor - goalsAgainst,
          points: null,
          rank: null,
          rankLabel: null,
          stageName,
          form: recentMatches
            // 双弃权在 seasonMatchOf 里 result=null，但榜上 form 口径双方都记 L；
            // 回落路径也补成 L，避免同一场在两套 summary 里给出不同近况。
            .map((m) => m.result ?? (m.walkoverSide === "both" ? "L" : null))
            .filter((r): r is "W" | "D" | "L" => r !== null)
            .slice(0, 5)
            .reverse(),
          rankTrend: [],
        };
      })();

  return {
    tournamentId: entry.tournament_id,
    tournamentName: entry.tournament_name,
    tournamentStatus: entry.tournament_status,
    entryId: entry.entry_id,
    stageId,
    stageName,
    stageKind,
    stageLabel,
    team: {
      id: entry.team_id,
      name: entry.team_name,
      logoUrl: mediaUrl(entry.team_logo_key),
    },
    summary,
    matches,
    nextMatch,
    recentMatches,
    nextMatches,
    allMatches,
    allRecentMatches,
    allNextMatches,
  };
}

// 本队当前赛季（B/C 共用）。tournamentId 显式指定时必须在本队报名范围且赛事非草稿，
// 否则 404 —— 教练手改 URL 也看不到别队/草稿赛事。
app.get("/me/season", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) {
    const empty: CoachMeSeasonResp = { season: null };
    return c.json(empty);
  }

  const raw = c.req.query("tournamentId");
  const explicit = raw != null && raw.trim() !== "" ? Number(raw) : null;
  if (explicit != null && (!Number.isInteger(explicit) || explicit <= 0)) {
    return c.json({ message: "赛事不存在" }, 404);
  }

  let entry: SeasonEntryRow | null = null;
  if (explicit != null) {
    entry = await c.env.DB.prepare(COACH_ME_SEASON_ENTRY_SQL)
      .bind(teamId, explicit)
      .first<SeasonEntryRow>();
    if (!entry) return c.json({ message: "赛事不存在" }, 404);
  } else {
    // 默认：本队最近一场待开比赛所在赛事（口径同 /me/status、/me/matches）；
    // 没有待开比赛就取最新报名赛事（非草稿）；再没有 → season:null。
    const next = await c.env.DB.prepare(COACH_DEFAULT_TOURNAMENT_SQL)
      .bind(teamId, teamId)
      .first<{ tournament_id: number }>();
    if (next) {
      entry = await c.env.DB.prepare(COACH_ME_SEASON_ENTRY_SQL)
        .bind(teamId, next.tournament_id)
        .first<SeasonEntryRow>();
    }
    if (!entry) {
      entry = await c.env.DB.prepare(COACH_ME_SEASON_LATEST_ENTRY_SQL)
        .bind(teamId)
        .first<SeasonEntryRow>();
    }
    if (!entry) {
      const empty: CoachMeSeasonResp = { season: null };
      return c.json(empty);
    }
  }

  const resp: CoachMeSeasonResp = { season: await buildMeSeason(c.env, entry) };
  return c.json(resp);
});

// 我在某场比赛已提交的阵容（提交面板回显；只回自己那份，对手的赛前看不到）
app.get("/matches/:mid/lineup", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ lineup: null });
  const mid = Number(c.req.param("mid"));
  let lineup;
  try {
    lineup = await fetchTeamMatchLineup(c.env.DB, mid, teamId, false);
  } catch (e) {
    if (e instanceof LineupError) return c.json({ message: e.message }, e.status);
    throw e;
  }
  return c.json({ lineup });
});

// 提交/覆盖阵容：比赛须属于本队且未开打；球员必须都在本队名单里
app.put("/matches/:mid/lineup", async (c) => {
  const user = c.get("user")!;
  if (user.locked) return c.json({ message: "你的账号暂不能提交阵容，请联系管理员解锁" }, 403);
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ message: "请先绑定球队再提交阵容" }, 403);
  const ip = c.req.header("CF-Connecting-IP") ?? "local";
  if (!(await rateLimit(c.env, `tsub:${ip}:${user.id}`, 10, 60))) {
    return c.json({ message: "提交太频繁，请一分钟后再试" }, 429);
  }

  const body = await c.req.json<LineupSubmitBody>().catch(() => null);
  if (!body || typeof body.form !== "string" || !Array.isArray(body.slots)) {
    return c.json({ message: "请求格式不对" }, 400);
  }
  const code = typeof body.code === "string" ? body.code.trim().slice(0, 512) : "";
  let slots;
  try {
    slots = validateLineupSlots(body.form, body.slots);
  } catch (e) {
    if (e instanceof LineupError) return c.json({ message: e.message }, e.status);
    throw e;
  }

  const mid = Number(c.req.param("mid"));
  const m = await c.env.DB.prepare(
    `SELECT m.status, he.team_id AS home_tid, ae.team_id AS away_tid
     FROM match m
     LEFT JOIN entry he ON he.id = m.home_entry_id
     LEFT JOIN entry ae ON ae.id = m.away_entry_id
     WHERE m.id = ?`,
  )
    .bind(mid)
    .first<{
      status: "pending" | "live" | "finished";
      home_tid: number | null;
      away_tid: number | null;
    }>();
  if (!m || (m.home_tid !== teamId && m.away_tid !== teamId)) {
    return c.json({ message: "比赛不存在或不属于你的球队" }, 404);
  }
  if (m.status !== "pending") {
    return c.json({ message: "比赛已开打，阵容已锁定" }, 409);
  }
  // 本场本队的阵容已授权别人代打时，本队教练让位（撤销后立刻恢复）
  const ceded = await findGrantForTeam(c.env.DB, mid, teamId);
  if (ceded && ceded.granteeUserId !== user.id) {
    return c.json({ message: "本场阵容已授权他人代打，你暂不能提交" }, 403);
  }

  const ids = [...new Set(slots.map((s) => s.player_id))];
  const owned = await c.env.DB.prepare(squadOwnedCountSql(ids.length))
    .bind(teamId, ...ids)
    .first<{ n: number }>();
  if (owned?.n !== ids.length) {
    return c.json({ message: "名单里有不属于你球队的球员，请回战术板重选" }, 400);
  }
  let assign;
  try {
    assign = await validateAssign(c.env.DB, teamId, body.assign);
  } catch (e) {
    if (e instanceof LineupError) return c.json({ message: e.message }, e.status);
    throw e;
  }

  await writeLineup(c.env.DB, {
    matchId: mid,
    teamId,
    userId: user.id,
    form: body.form,
    slots,
    code,
    assign,
  });
  return c.json({ ok: true });
});

// —— 阵容代打：管理员把「某场某队的阵容提交权」临时授给别的教练（migration 0023）——

// 我在哪些场次被授权代打。开赛或撤销后自动从清单里消失，前端据此显示身份切换器。
app.get("/proxy/sessions", async (c) => {
  const user = c.get("user")!;
  const acct = accountNames(await boundAccounts(c.env));
  const sessions = await listGranteeSessions(c.env.DB, user.id, acct);
  return c.json({ sessions });
});

// 教练首屏聚合端点（v5.0.2）：战术板首屏原本 4 个 effect 各发一次请求
// （本队名单 / 战术存档 / 待选比赛 / 代打授权），四段的队伍归属与账号名取自同一组 auth 查询，
// 合成一个端点后这几跳只算一次，前端首屏请求从 4 降到 1。
// 段间口径与 /me/team、/tactics、/me/matches、/proxy/sessions 完全一致（共用同一批构造器，不重抄）。
app.get("/bootstrap", async (c) => {
  const user = c.get("user")!;
  // 先并行拿绑定队与代打 session 行；没有代打时不必拉全生态账号列表来解析姓名
  const [tm, sessionRows] = await Promise.all([
    boundTeamId(c.env, user.id),
    listGranteeSessionRows(c.env.DB, user.id),
  ]);
  const sessionsP =
    sessionRows.length > 0
      ? boundAccounts(c.env).then((rows) => toGranteeSessions(sessionRows, accountNames(rows)))
      : Promise.resolve([]);
  const [team, tactics, matches, sessions] = await Promise.all([
    tm ? buildMeTeam(c.env, tm) : Promise.resolve(null),
    tm ? buildTactics(c.env.DB, tm) : Promise.resolve([]),
    tm ? buildMeMatches(c.env.DB, tm) : Promise.resolve([]),
    sessionsP,
  ]);
  return c.json({ team, tactics, matches, sessions });
});

// 代打板取数：目标队的名单、伤停、停赛与已提交阵容一次取全（口径与 /me/team、/me/status 完全一致，
// 只把 teamId 换成被代打的那支队，这样战术板的校验与提示无需另写一套）
app.get("/proxy/:mid/board", async (c) => {
  const user = c.get("user")!;
  const mid = Number(c.req.param("mid"));
  if (!Number.isInteger(mid)) return c.json({ message: "比赛不存在" }, 404);

  const acct = accountNames(await boundAccounts(c.env));
  const session = await getGranteeSession(c.env.DB, mid, user.id, acct);
  if (!session) return c.json({ message: "这场没有你的代打授权" }, 403);

  const [players, injuries, lineup, slice] = await Promise.all([
    c.env.DB.prepare(SQUAD_PLAYERS_SQL)
      .bind(session.teamId)
      .all<{ id: number; name: string; number: string | null }>(),
    listActiveInjuries(c.env.DB, session.teamId),
    fetchMatchLineup(c.env.DB, mid, false),
    (async () => {
      const t = await c.env.DB.prepare("SELECT config_json FROM tournament WHERE id = ?")
        .bind(session.tournamentId)
        .first<{ config_json: string | null }>();
      return suspensionSliceOf(c.env.DB, session.teamId, session.tournamentId, t?.config_json ?? null);
    })(),
  ]);

  const mine =
    lineup.home?.teamId === session.teamId
      ? lineup.home
      : lineup.away?.teamId === session.teamId
        ? lineup.away
        : null;
  // 代打板的名册也带 FC26 数据（口径与 /bootstrap 的 team.players 一致）：代打者排阵容时
  // 编的是别人队，目标队阵容可能压根没交过，没有这份 meta 候选行就整列「无数据」。
  const metas = await loadPlayerMeta(c.env.DB, players.results.map((p) => p.id));
  const status: CoachStatusResp = {
    // 赛事被授权锁死在这一场，选择器只留这一个，避免板上切赛事切了个寂寞
    tournaments: [{ tournamentId: session.tournamentId, name: session.tournamentName, default: true }],
    tournamentId: session.tournamentId,
    yellowThreshold: slice.yellowThreshold,
    players: slice.players,
    injuries,
  };
  const body: ProxyBoardResp = {
    session,
    players: players.results.map((p) => poolPlayer(p, metas)),
    status,
    lineup: mine,
  };
  return c.json(body);
});

// 代打提交：替被代打队交本场阵容。写 proxy_grant_id 留痕，审计与写入同一批。
app.put("/proxy/:mid/lineup", async (c) => {
  const user = c.get("user")!;
  if (user.locked) return c.json({ message: "你的账号暂不能提交阵容，请联系管理员解锁" }, 403);
  const ip = c.req.header("CF-Connecting-IP") ?? "local";
  if (!(await rateLimit(c.env, `tsub:${ip}:${user.id}`, 10, 60))) {
    return c.json({ message: "提交太频繁，请一分钟后再试" }, 429);
  }

  const mid = Number(c.req.param("mid"));
  if (!Number.isInteger(mid)) return c.json({ message: "比赛不存在" }, 404);
  // 授权先于报文校验：没这份授权，报文再规范也无权交
  const grant = await findGrantForGrantee(c.env.DB, mid, user.id);
  if (!grant) return c.json({ message: "这场没有你的代打授权" }, 403);

  const body = await c.req.json<LineupSubmitBody>().catch(() => null);
  if (!body || typeof body.form !== "string" || !Array.isArray(body.slots)) {
    return c.json({ message: "请求格式不对" }, 400);
  }
  const code = typeof body.code === "string" ? body.code.trim().slice(0, 512) : "";
  let slots;
  try {
    slots = validateLineupSlots(body.form, body.slots);
  } catch (e) {
    if (e instanceof LineupError) return c.json({ message: e.message }, e.status);
    throw e;
  }

  // 球员归属按被代打队判：代打者交的必须是目标队的在册球员
  const ids = [...new Set(slots.map((s) => s.player_id))];
  const owned = await c.env.DB.prepare(squadOwnedCountSql(ids.length))
    .bind(grant.teamId, ...ids)
    .first<{ n: number }>();
  if (owned?.n !== ids.length) {
    return c.json({ message: "名单里有不属于该球队的球员，请回战术板重选" }, 400);
  }
  // 指派按被代打队判（不是代打者自己的队），否则合法提交会被判 400
  let assign;
  try {
    assign = await validateAssign(c.env.DB, grant.teamId, body.assign);
  } catch (e) {
    if (e instanceof LineupError) return c.json({ message: e.message }, e.status);
    throw e;
  }

  await c.env.DB.batch([
    writeLineupStmt(c.env.DB, {
      matchId: mid,
      teamId: grant.teamId,
      userId: user.id,
      form: body.form,
      slots,
      code,
      assign,
      proxyGrantId: grant.id,
    }),
    auditStmt(c.env.DB, user.id, "lineup_proxy_submit", mid, {
      teamId: grant.teamId,
      grantId: grant.id,
    }),
  ]);
  return c.json({ ok: true });
});

// —— 战术存档：tactic 表（团队共享，单队上限 20 条）。存当前战术码 + 人员分配映射，载入整板回填 ——

const TACTIC_CAP = 20;

function parseRoster(raw: string): Record<string, string> {
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (typeof val === "string") out[k.slice(0, 8)] = val.slice(0, 32);
    }
    return out;
  } catch {
    return {};
  }
}

// 战术存档列表（抽成函数供 /tactics 与教练首屏聚合 /bootstrap 共用）
async function buildTactics(db: D1Database, teamId: number): Promise<TacticArchiveDTO[]> {
  const rows = await db
    .prepare(
      `SELECT id, code, form, buildup, line_height, note, roster_json, assign_json, created_at
     FROM tactic WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ${TACTIC_CAP}`,
    )
    .bind(teamId)
    .all<{
      id: number;
      code: string;
      form: string;
      buildup: string;
      line_height: number;
      note: string | null;
      roster_json: string;
      assign_json: string;
      created_at: string;
    }>();
  return rows.results.map((r) => ({
    id: r.id,
    code: r.code,
    form: r.form,
    buildup: r.buildup,
    lineHeight: r.line_height,
    note: r.note ?? "",
    roster: parseRoster(r.roster_json),
    assign: parseAssignJson(r.assign_json),
    createdAt: r.created_at,
  }));
}

app.get("/tactics", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ tactics: [] });
  return c.json({ tactics: await buildTactics(c.env.DB, teamId) });
});

app.post("/tactics", async (c) => {
  const user = c.get("user")!;
  if (user.locked) return c.json({ message: "你的账号暂不能存档，请联系管理员解锁" }, 403);
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ message: "请先绑定球队再存档" }, 403);
  const ip = c.req.header("CF-Connecting-IP") ?? "local";
  if (!(await rateLimit(c.env, `tarc:${ip}:${user.id}`, 10, 60))) {
    return c.json({ message: "操作太频繁，请一分钟后再试" }, 429);
  }

  const body = await c.req
    .json<{
      note?: string;
      code?: string;
      form?: string;
      buildup?: string;
      lineHeight?: number;
      roster?: Record<string, unknown>;
      assign?: Record<string, unknown>;
    }>()
    .catch(() => null);
  const code = typeof body?.code === "string" ? body.code.trim().replace(/\s+/g, "") : "";
  if (code.length !== 11 && code.length !== 12) {
    return c.json({ message: "战术码格式不对" }, 400);
  }
  try {
    if (code.length === 12) decodeFut26(code);
    else decodeFut25(code);
  } catch {
    return c.json({ message: "战术码无效，不能存档" }, 400);
  }
  const form = typeof body?.form === "string" ? body.form : "";
  if (!FORMS.some((f) => f.value === form)) {
    return c.json({ message: "阵型不合法" }, 400);
  }
  const buildup = typeof body?.buildup === "string" ? body.buildup : "";
  if (!BUILDUPS.includes(buildup as never)) {
    return c.json({ message: "组织风格不合法" }, 400);
  }
  const lineHeight = Number(body?.lineHeight);
  if (!Number.isInteger(lineHeight) || lineHeight < 1 || lineHeight > 100) {
    return c.json({ message: "防线高度不合法" }, 400);
  }
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 32) : "";
  const rosterIn = body?.roster;
  if (rosterIn !== undefined && (rosterIn === null || typeof rosterIn !== "object" || Array.isArray(rosterIn))) {
    return c.json({ message: "人员分配格式不对" }, 400);
  }
  const roster: Record<string, string> = {};
  if (rosterIn) {
    for (const [k, v] of Object.entries(rosterIn)) {
      if (typeof v === "string" && v) roster[k.slice(0, 8)] = v.slice(0, 32);
      if (Object.keys(roster).length >= 24) break;
    }
  }
  // 指派随存档存一份：跨场复用回填用。存档是草稿本，不做球员归属校验（可存代打目标队的人）
  let assign;
  try {
    assign = normalizeAssign(body?.assign);
  } catch (e) {
    if (e instanceof LineupError) return c.json({ message: e.message }, e.status);
    throw e;
  }

  const full = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM tactic WHERE team_id = ?")
    .bind(teamId)
    .first<{ n: number }>();
  if ((full?.n ?? 0) >= TACTIC_CAP) {
    return c.json({ message: `存档已满（${TACTIC_CAP} 条），请先删除旧的` }, 400);
  }

  await c.env.DB.prepare(
    `INSERT INTO tactic (team_id, created_by, code, form, buildup, line_height, note, roster_json, assign_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      teamId,
      user.id,
      code,
      form,
      buildup,
      lineHeight,
      note || null,
      JSON.stringify(roster),
      JSON.stringify(assign),
    )
    .run();
  return c.json({ ok: true });
});

app.delete("/tactics/:id", async (c) => {
  const user = c.get("user")!;
  const teamId = await teamIdOf(c.env, user.id);
  if (!teamId) return c.json({ message: "请先绑定球队" }, 403);
  const id = Number(c.req.param("id"));
  const res = await c.env.DB.prepare("DELETE FROM tactic WHERE id = ? AND team_id = ?")
    .bind(id, teamId)
    .run();
  if ((res.meta.changes ?? 0) !== 1) return c.json({ message: "存档不存在" }, 404);
  return c.json({ ok: true });
});

export default app;
