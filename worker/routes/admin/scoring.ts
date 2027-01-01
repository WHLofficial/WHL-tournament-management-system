import { Hono } from "hono";
import type { AppEnv, Bindings } from "../../env";
import { requirePermission } from "../../middleware/auth";
import { firstRoundSizeError, type ManualRow } from "../../lib/manualBracket";
import { publicTournamentUrls, purgePublicUrls } from "../../lib/public-cache";
import { enqueueReadModelRebuild, enqueueReadModelRebuildSafe } from "../../lib/read-model";
import { enqueueFeedRebuild } from "../../lib/feed-control";
import { getSuspensionConfig } from "../../lib/suspension";
import { fetchMatchLineup, LineupError } from "../../lib/lineup";
import { loadLineupDiff } from "../../lib/lineupDiff";
import { auditStmt } from "../../lib/audit";
import {
  ASSIST_METHODS,
  GOAL_METHODS,
  METHOD_LABEL,
  type AssistMethod,
  type GoalMethod,
} from "../../../shared/methods";
import { isKnockoutKind, type MatchEventDTO, type MatchEventType, type MatchLineupDTO } from "../../../shared/types";
import { BYE_NOTE } from "../../../shared/matchNotes";

const app = new Hono<AppEnv>();
// 比分录入 ≡ 旧 requireAdmin（tour.match.manage，行为等价）
app.use("*", requirePermission("tour.match.manage"));

class HttpError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
  }
}

const fail = (c: { json: Function }, status: number, message: string) =>
  c.json({ message }, status);

type MatchRow = {
  id: number;
  stage_id: number;
  round: number;
  slot: number;
  home_entry_id: number | null;
  away_entry_id: number | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  status: "pending" | "live" | "finished";
  winner_entry_id: number | null;
  note: string | null;
  walkover_side: string | null;
  finished_at: string | null;
};

type MatchCtx = {
  m: MatchRow;
  stageKind: "elim" | "round_robin" | "group" | "qualifier";
  tournamentId: number;
};

// 一条 JOIN 拿全上下文：比赛 + 阶段类型 + 赛事状态。原先 loadMatch → assertNotArchived
// →（终场还要再查一次 stage）三连串行往返压成 1 个；归档守卫顺路做掉。
async function loadMatchCtx(db: D1Database, matchId: number): Promise<MatchCtx> {
  const row = await db
    .prepare(
      `SELECT m.*, s.kind AS stage_kind, s.tournament_id, t.status AS tournament_status
       FROM match m
       JOIN stage s ON s.id = m.stage_id
       JOIN tournament t ON t.id = s.tournament_id
       WHERE m.id = ?`
    )
    .bind(matchId)
    .first<
      MatchRow & {
        stage_kind: MatchCtx["stageKind"];
        tournament_id: number;
        tournament_status: string;
      }
    >();
  if (!row) throw new HttpError(404, "比赛不存在");
  if (row.tournament_status === "archived") throw new HttpError(400, "赛事已归档，比分已锁定");
  return { m: row, stageKind: row.stage_kind, tournamentId: row.tournament_id };
}

// 淘汰赛结构闸门（资格赛按同一套树结构校验）：每棵树首轮场次数不是 2 的幂时后续轮次尚未铺开，
// 开打入口一律拒绝。资格赛同一阶段有多棵树，必须按 tree_no 分组计数，不能把整阶段相加。
async function assertBracketReady(db: D1Database, ctx: MatchCtx) {
  if (!isKnockoutKind(ctx.stageKind)) return;
  const rows =
    (
      await db
        .prepare(
          `SELECT id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no
           FROM match WHERE stage_id = ? AND round = 1 ORDER BY tree_no, slot, leg`
        )
        .bind(ctx.m.stage_id)
        .all<ManualRow & { tree_no: number | null }>()
    ).results ?? [];
  if (rows.length === 0) {
    const err = firstRoundSizeError([]);
    if (err) throw new HttpError(409, err);
  }
  const byTree = new Map<number, ManualRow[]>();
  for (const row of rows) {
    const tree = row.tree_no ?? 0;
    const group = byTree.get(tree);
    if (group) group.push(row);
    else byTree.set(tree, [row]);
  }
  for (const [tree, group] of byTree) {
    const err = firstRoundSizeError(group);
    if (err) throw new HttpError(409, tree === 0 ? err : `资格赛第 ${tree} 棵树：${err}`);
  }
}

/**
 * 已完赛场的事件补录/修正会改变射手榜、纪律与战报，牌数变化还会影响公平竞赛分，
 * 入队重建 toplists/stats/report/standings。live/pending 不调用：只有完赛数据进读模型。
 *
 * best-effort：入队失败只记日志——事件/比分已经落库，读模型是派生数据，
 * 不能因为 D1 入队出错把成功的写入变成 500。
 */
async function enqueueEventReadModels(env: Bindings, tid: number, mid: number): Promise<void> {
  try {
    await enqueueReadModelRebuild(
      env,
      `rebuild=toplists,stats,report,standings&tid=${tid}&mid=${mid}`
    );
  } catch (e) {
    console.error("read-model enqueue failed:", e instanceof Error ? e.message : e);
  }
}

const LIVE_SCORE_SQL = `SELECT entry_id,
        SUM(CASE WHEN type IN ('goal', 'pen_goal') THEN 1 ELSE 0 END) AS scored,
        SUM(CASE WHEN type = 'own_goal' THEN 1 ELSE 0 END) AS og
 FROM match_event
 WHERE match_id = ? GROUP BY entry_id`;
type ScoreRow = { entry_id: number; scored: number | null; og: number | null };

function scoreFromRows(m: MatchRow, rows: ScoreRow[]): { home: number; away: number } {
  let home = 0;
  let away = 0;
  for (const r of rows) {
    if (r.entry_id === m.home_entry_id) {
      home += r.scored ?? 0;
      away += r.og ?? 0;
    } else if (r.entry_id === m.away_entry_id) {
      away += r.scored ?? 0;
      home += r.og ?? 0;
    }
  }
  return { home, away };
}

// live 期间的实时比分：进球类事件累计，乌龙球计入对方（终场确认才落 score 列）
async function liveScore(
  db: D1Database,
  m: MatchRow
): Promise<{ home: number; away: number }> {
  const res = await db.prepare(LIVE_SCORE_SQL).bind(m.id).all<ScoreRow>();
  return scoreFromRows(m, res.results ?? []);
}

// POST /start：pending → live
app.post("/:id/start", async (c) => {
  const id = Number(c.req.param("id"));
  try {
    const ctx = await loadMatchCtx(c.env.DB, id);
    const m = ctx.m;
    await assertBracketReady(c.env.DB, ctx);
    if (m.note === BYE_NOTE) return fail(c, 400, "轮空场无需开赛");
    if (m.home_entry_id == null || m.away_entry_id == null)
      return fail(c, 400, "对阵双方尚未确定，无法开赛");
    if (m.status !== "pending") return fail(c, 400, "仅待开打的比赛可以开赛");
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE match SET status = 'live' WHERE id = ?").bind(id),
      auditStmt(c.env.DB, c.get("user")!.id, "match_start", id, null),
    ]);
    await enqueueReadModelRebuildSafe(c.env, `rebuild=matches&tid=${ctx.tournamentId}`);
    await enqueueFeedRebuild(c.env, ctx.tournamentId);
    return c.json({ ok: true });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// POST /finish：终场确认（唯一的比分收敛点）。
// pending 可快速报分；live 确认终场（比分取事件累计或传入覆盖）；finished 重报即改判；
// 传 walkoverSide 即弃权判负（单方 0:3 / 双方 0:0，可带备注；改判回普通比分自动清弃权）。
// 终场写入与 finish_job（generation+1 + standings trigger）同一批提交后立即 202：
// 积分/晋级/伤停/读模型都由 JobRunnerDO 的 phase 继续，请求路径不再同步重算。
app.post("/:id/finish", async (c) => {
  const id = Number(c.req.param("id"));
  const body = (await c.req.json().catch(() => ({}))) as {
    scoreHome?: number;
    scoreAway?: number;
    penHome?: number;
    penAway?: number;
    walkoverSide?: string;
    walkoverNote?: string;
    winnerEntryId?: number;
  };
  try {
    const ctx = await loadMatchCtx(c.env.DB, id);
    const m = ctx.m;
    await assertBracketReady(c.env.DB, ctx);
    if (m.note === BYE_NOTE) return fail(c, 400, "轮空场无需报分");
    if (m.home_entry_id == null || m.away_entry_id == null)
      return fail(c, 400, "对阵双方尚未确定，无法报分");

    const woRaw = body.walkoverSide ?? "";
    const walkoverSide =
      woRaw === "home" || woRaw === "away" || woRaw === "both" ? woRaw : null;
    if (woRaw && !walkoverSide) return fail(c, 400, "弃权方必须是 home / away / both");

    let scoreHome: number;
    let scoreAway: number;
    let penHome: number | null = null;
    let penAway: number | null = null;
    let winner: number | null = null;
    let nextNote: string | null = null;

    if (walkoverSide) {
      // 弃权：比分固定（单方 0:3 / 双方 0:0）、不录点球，跳过淘汰赛平局点球校验
      const woNote = body.walkoverNote?.trim().slice(0, 60) || null;
      if (walkoverSide === "both") {
        scoreHome = 0;
        scoreAway = 0;
        nextNote = woNote ?? "双方弃权";
      } else {
        scoreHome = walkoverSide === "home" ? 0 : 3;
        scoreAway = walkoverSide === "home" ? 3 : 0;
        nextNote = woNote ?? (walkoverSide === "home" ? "主队弃权" : "客队弃权");
      }
      // 淘汰赛双弃权必须指定晋级方（两回合对局晋级由总比分/点球决定，不在此指定）
      if (walkoverSide === "both" && ctx.stageKind === "elim") {
        const slotRows = await c.env.DB.prepare(
          "SELECT COUNT(*) AS n FROM match WHERE stage_id = ? AND round = ? AND slot = ?"
        )
          .bind(m.stage_id, m.round, m.slot)
          .first<{ n: number }>();
        if ((slotRows?.n ?? 0) === 1) {
          const wid = body.winnerEntryId;
          if (wid !== m.home_entry_id && wid !== m.away_entry_id)
            return fail(c, 400, "双方弃权的淘汰赛必须指定晋级方");
          winner = wid;
        }
      }
      if (walkoverSide === "home") winner = m.away_entry_id;
      else if (walkoverSide === "away") winner = m.home_entry_id;
    } else {
      let sh = body.scoreHome;
      let sa = body.scoreAway;
      if (sh == null || sa == null) {
        if (m.status === "finished")
          return fail(c, 400, "改判请传入完整终场比分");
        const events = await liveScore(c.env.DB, m);
        sh = events.home;
        sa = events.away;
      }
      scoreHome = sh;
      scoreAway = sa;
      penHome = body.penHome ?? null;
      penAway = body.penAway ?? null;

      // 淘汰赛平局必须有非平的点球比分（legs=2 的单回合平局除外）
      if (scoreHome === scoreAway) {
        if (penHome != null && penAway != null && penHome === penAway)
          return fail(c, 400, "点球比分不能相同");
        if (penHome == null || penAway == null) {
          if (ctx.stageKind === "elim") {
            const slotRows = await c.env.DB.prepare(
              "SELECT COUNT(*) AS n FROM match WHERE stage_id = ? AND round = ? AND slot = ?"
            )
              .bind(m.stage_id, m.round, m.slot)
              .first<{ n: number }>();
            if ((slotRows?.n ?? 0) === 1) {
              return fail(c, 400, "淘汰赛平局需录入点球比分才能定晋级");
            }
          }
        }
      }
      winner =
        scoreHome > scoreAway
          ? m.home_entry_id
          : scoreAway > scoreHome
            ? m.away_entry_id
            : penHome != null && penAway != null && penHome !== penAway
              ? penHome > penAway
                ? m.home_entry_id
                : m.away_entry_id
              : null;
      // 普通报分/改判落在弃权场上即清除弃权标记与备注
      nextNote = m.walkover_side ? null : m.note;
    }

    const action =
      walkoverSide
        ? "match_walkover"
        : m.status === "finished"
          ? "match_rescore"
          : "match_finish";
    const auditDetail = {
      old: {
        status: m.status,
        scoreHome: m.score_home,
        scoreAway: m.score_away,
        penHome: m.pen_home,
        penAway: m.pen_away,
        walkoverSide: m.walkover_side || null,
      },
      new: {
        scoreHome,
        scoreAway,
        penHome,
        penAway,
        walkoverSide,
        note: nextNote,
        winnerEntryId: winner,
      },
    };

    const user = c.get("user")!;
    const now = new Date().toISOString();
    const origin = new URL(c.req.url).origin;

    // 终场写入 + 该阶段新一轮结算排队，一次 batch 提交：
    // 不会出现「比赛已完赛但没人结算」，也不会出现「任务已排但比分没落」。
    // 旧 generation 的 phase 由 finish_job_guard 整批回滚，旧 pending trigger 在此作废。
    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE match SET score_home = ?, score_away = ?, pen_home = ?, pen_away = ?,
         winner_entry_id = ?, walkover_side = ?, note = ?,
         status = 'finished', finished_at = ?, updated_at = ?
         WHERE id = ?`
      ).bind(scoreHome, scoreAway, penHome, penAway, winner, walkoverSide ?? "", nextNote, now, now, id),
      c.env.DB.prepare(
        `INSERT INTO finish_job
           (stage_id,tournament_id,generation,status,phase,cursor_json,
            last_match_id,last_round,last_actor_user_id,last_origin,injury_ids_json,last_error,
            injuries_deferred,read_model_pending,injury_recover_attempts,cron_enqueued_at,created_at,updated_at)
         VALUES(?,?,1,'pending','standings',NULL,?,?,?,?,NULL,NULL,0,1,0,NULL,?,?)
         ON CONFLICT(stage_id) DO UPDATE SET
           generation = finish_job.generation + 1,
           status='pending', phase='standings', cursor_json=NULL,
           last_match_id=excluded.last_match_id,
           last_round=excluded.last_round,
           last_actor_user_id=excluded.last_actor_user_id,
           last_origin=excluded.last_origin,
           injury_ids_json=NULL, attempts=0, last_error=NULL,
           injuries_deferred=0, read_model_pending=1, injury_recover_attempts=0,
           cron_enqueued_at=NULL, updated_at=excluded.updated_at`
      ).bind(m.stage_id, ctx.tournamentId, id, m.round, user.id, origin, now, now),
      // 本阶段触发终场的场次清单（reports/cron phase 按它逐个出报、purge）；
      // generation 变更时旧行由组合外键 ON UPDATE CASCADE 带过来。
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO finish_job_match(stage_id,generation,match_id,created_at)
         SELECT stage_id,generation,?,? FROM finish_job WHERE stage_id=?`
      ).bind(id, now, m.stage_id),
      // 同一阶段只保留最新 generation 的 pending trigger：先作废旧 trigger，再插新的。
      c.env.DB.prepare(
        `UPDATE background_job SET status = 'done', finished_at = ?
          WHERE kind = 'finish' AND status = 'pending' AND payload LIKE ? || ':%'`
      ).bind(now, String(m.stage_id)),
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO background_job(kind,payload,status,attempts,created_at)
         SELECT 'finish', CAST(stage_id AS TEXT)||':'||CAST(generation AS TEXT)||':standings',
                'pending',0,?
          FROM finish_job WHERE stage_id=?`
      ).bind(now, m.stage_id),
      auditStmt(c.env.DB, user.id, action, id, auditDetail),
    ];
    await c.env.DB.batch(statements);
    // 已完赛比赛的改判/弃权改判直接重排 feed 分段；首次终场/弃权由 finish cron phaseCron 入队
    if (m.status === "finished") await enqueueFeedRebuild(c.env, ctx.tournamentId);

    // 提交后才读最终 generation（并发的另一次终场可能已经把它顶高）
    const job = await c.env.DB.prepare(
      "SELECT generation FROM finish_job WHERE stage_id = ?"
    )
      .bind(m.stage_id)
      .first<{ generation: number }>();
    if (!job) throw new Error("finish_job 未写入");

    // 公开缓存 purge 仍是 best-effort：不阻塞受理，未配 token/zone 时 purgePublicUrls no-op
    const urls = publicTournamentUrls(origin, ctx.tournamentId, id, m.stage_id, m.round);
    const purge = purgePublicUrls(c.env, urls).catch(() => {});
    try {
      c.executionCtx.waitUntil(purge);
    } catch {
      // app.request 测试环境没有 executionCtx；purge 是 best-effort，不影响受理
    }

    return c.json(
      {
        ok: true,
        accepted: true,
        finish: {
          stageId: m.stage_id,
          generation: job.generation,
          status: "pending",
          phase: "standings",
          winner,
        },
      },
      202
    );
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// POST /events：live 期间录事件实时累计比分；完赛后可补录/删改事件（只动事件流，比分列不变）
const EVENT_TYPES = [
  "goal",
  "pen_goal",
  "pen_miss",
  "own_goal",
  "injury_minor",
  "injury_major",
  "yellow",
  "red",
] as const;

app.post("/:id/events", async (c) => {
  const id = Number(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as {
    type?: string;
    entryId?: number;
    playerId?: number | null;
    assistPlayerId?: number | null;
    method?: string | null;
    assist_method?: string | null;
    minute?: number | null;
  } | null;
  if (!body?.type || !EVENT_TYPES.includes(body.type as (typeof EVENT_TYPES)[number]))
    return fail(c, 400, "事件类型必须是 goal / pen_goal / pen_miss / own_goal / injury_minor / injury_major / yellow / red");
  if (body.entryId == null) return fail(c, 400, "缺少所属球队 entryId");
  if (body.minute != null && (body.minute < 0 || body.minute > 300))
    return fail(c, 400, "分钟数应在 0-300 之间");
  try {
    // 读波并行：比赛上下文、球员归属、红黄牌计数互不依赖（都由请求体决定），
    // 原先最多 7 个串行读往返压成 1 波；裁决仍按原优先级在 JS 里做
    const pids = [body.playerId, body.assistPlayerId].filter(
      (p): p is number => p != null,
    );
    const wantCards =
      (body.type === "yellow" || body.type === "red") && body.playerId != null;
    const [ctx, owned, card] = await Promise.all([
      loadMatchCtx(c.env.DB, id),
      pids.length
        ? c.env.DB.prepare(
            `SELECT p.id FROM player p
             JOIN player_team_history h ON h.player_id = p.id AND h.left_at IS NULL
             JOIN entry e ON e.team_id = h.team_id
             WHERE e.id = ? AND p.id IN (${pids.map(() => "?").join(",")})`
          )
            .bind(body.entryId, ...pids)
            .all<{ id: number }>()
        : Promise.resolve(null),
      wantCards
        ? c.env.DB.prepare(
            `SELECT SUM(CASE WHEN type IN ('red', 'red_2y') THEN 1 ELSE 0 END) AS reds,
                    SUM(CASE WHEN type = 'yellow' THEN 1 ELSE 0 END) AS yellows
             FROM match_event WHERE match_id = ? AND player_id = ?`
          )
            .bind(id, body.playerId)
            .first<{ reds: number | null; yellows: number | null }>()
        : Promise.resolve(null),
    ]);
    const m = ctx.m;
    if (m.status === "pending") return fail(c, 400, "比赛还没开打，开赛后才能录事件");
    if (body.entryId !== m.home_entry_id && body.entryId !== m.away_entry_id)
      return fail(c, 400, "该球队不在本场对阵中");
    // 球员归属校验：射手/助攻必须属于该参赛队（entry.team_id 关联球员的现役履历窗口）
    const ownedIds = new Set((owned?.results ?? []).map((r) => r.id));
    if (body.playerId != null && !ownedIds.has(body.playerId))
      return fail(c, 400, "进球球员不属于该球队");
    if (body.assistPlayerId != null && !ownedIds.has(body.assistPlayerId))
      return fail(c, 400, "助攻球员不属于该球队");
    const wantsAssist = body.assistPlayerId != null;
    if (wantsAssist && body.type !== "goal" && body.type !== "pen_goal")
      return fail(c, 400, "只有进球和点球进球可以记助攻");
    if (wantsAssist && body.playerId == null)
      return fail(c, 400, "记助攻需要先选择进球球员");
    if (wantsAssist && body.assistPlayerId === body.playerId)
      return fail(c, 400, "助攻球员不能和进球球员是同一人");

    // 进球方式 / 助攻方式（词表真源 shared/methods.ts，与迁移 0038 的列 CHECK 一致）：
    // 两列仅运动战进球（goal）可带值；solo 与 free_kick（直接打门）不记助攻；
    // assist_method 仅在选了助攻人时允许；取值只能命中词表枚举，禁自由文本
    const method = body.method ?? null;
    const assistMethod = body.assist_method ?? null;
    if (method != null && body.type !== "goal")
      return fail(c, 400, "只有进球可以记进球方式");
    if (assistMethod != null && body.type !== "goal")
      return fail(c, 400, "只有进球可以记助攻方式");
    if (
      (method === "solo" || method === "free_kick") &&
      (wantsAssist || assistMethod != null)
    )
      return fail(c, 400, `${METHOD_LABEL.solo}与${METHOD_LABEL.free_kick}不记助攻`);
    if (assistMethod != null && !wantsAssist)
      return fail(c, 400, "记助攻方式需要先选择助攻球员");
    if (method != null && !(GOAL_METHODS as readonly string[]).includes(method))
      return fail(c, 400, `进球方式必须是 ${GOAL_METHODS.join(" / ")}`);
    if (assistMethod != null && !(ASSIST_METHODS as readonly string[]).includes(assistMethod))
      return fail(c, 400, `助攻方式必须是 ${ASSIST_METHODS.join(" / ")}`);

    // 纪律记录：已被罚下的球员本场不能再吃牌（更正请先删红牌事件）；
    // 第二张黄牌自动转存为两黄变一红（red_2y 只由系统生成，不在录入白名单）。
    // 停赛提醒不在这里做——那需要全量重放整届赛事，前端事件表单已用已拉取的停赛数据做提交前警告。
    let eventType: MatchEventType = body.type as MatchEventType;
    let notice: string | null = null;
    if (card) {
      if ((card.reds ?? 0) >= 1)
        return fail(c, 400, "该球员本场已被罚下，如需更正请先删除红牌事件");
      if (body.type === "yellow" && (card.yellows ?? 0) >= 1) {
        eventType = "red_2y";
        // 停赛档位只在真触发两黄变一红时才查（罕见路径），常规录事件零开销
        const sc = await getSuspensionConfig(c.env.DB, ctx.tournamentId);
        notice = `第 2 张黄牌已自动记录为两黄变一红（停赛 ${sc.red2yBan} 场）`;
      }
    }

    // 写入 batch：INSERT + 审计（+ live 时尾随实时比分查询——batch 内语句顺序执行、
    // 同一事务，尾 SELECT 能读到刚插入的行），一个往返全办完
    const live = m.status === "live";
    const batch: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `INSERT INTO match_event (match_id, entry_id, player_id, assist_player_id, type, method, assist_method, minute, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        id,
        body.entryId,
        body.playerId ?? null,
        body.assistPlayerId ?? null,
        eventType,
        method,
        assistMethod,
        body.minute ?? null,
        c.get("user")!.id,
      ),
      auditStmt(c.env.DB, c.get("user")!.id, "event_create", id, {
        type: eventType,
        entryId: body.entryId,
        playerId: body.playerId ?? null,
        assistPlayerId: body.assistPlayerId ?? null,
        method,
        assist_method: assistMethod,
        minute: body.minute ?? null,
        ...(eventType !== body.type ? { red2y: true } : {}),
      }),
    ];
    if (live) batch.push(c.env.DB.prepare(LIVE_SCORE_SQL).bind(id));
    const batchRes = await c.env.DB.batch(batch);
    const extras: Record<string, string> = {};
    if (notice) extras.notice = notice;
    if (m.status === "finished") await enqueueEventReadModels(c.env, ctx.tournamentId, id);
    else await enqueueReadModelRebuildSafe(c.env, `rebuild=matches&tid=${ctx.tournamentId}`);
    await enqueueFeedRebuild(c.env, ctx.tournamentId);
    if (live) {
      const score = scoreFromRows(m, (batchRes[2].results ?? []) as ScoreRow[]);
      return c.json({ ok: true, scoreHome: score.home, scoreAway: score.away, ...extras });
    }
    // 完赛后的补录不改比分列，返回当前比分即可
    return c.json({
      ok: true,
      scoreHome: m.score_home ?? 0,
      scoreAway: m.score_away ?? 0,
      ...extras,
    });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// DELETE /events/:eventId：删误录事件（live 中删除进球后实时比分随之回退；终场后仅作补录修正）
app.delete("/:id/events/:eventId", async (c) => {
  const id = Number(c.req.param("id"));
  const eventId = Number(c.req.param("eventId"));
  try {
    // 比赛上下文与事件行互不依赖，并行发
    const [ctx, ev] = await Promise.all([
      loadMatchCtx(c.env.DB, id),
      c.env.DB.prepare(
        "SELECT id, entry_id, player_id, type, minute FROM match_event WHERE id = ? AND match_id = ?"
      )
        .bind(eventId, id)
        .first<{
          id: number;
          entry_id: number;
          player_id: number | null;
          type: string;
          minute: number | null;
        }>(),
    ]);
    const m = ctx.m;
    if (!ev) return fail(c, 404, "事件不存在");
    // 伤病事件挂着伤停登记：不允许静默级联删除，先让管理员在伤停管理里撤销（spec §10.8）
    if (ev.type === "injury_minor" || ev.type === "injury_major") {
      const inj = await c.env.DB.prepare("SELECT id FROM injury WHERE event_id = ?")
        .bind(eventId)
        .all<{ id: number }>();
      const injuryIds = (inj.results ?? []).map((r) => r.id);
      if (injuryIds.length)
        return c.json(
          {
            message: "该伤病事件已建伤停登记，请先在伤停管理里撤销登记再删除事件",
            code: "injury_exists_in_event",
            injuryIds,
          },
          409
        );
    }
    // 删除 + 审计（+ live 时尾随实时比分查询）一个 batch 办完；完赛补录修正不需要比分
    const live = m.status === "live";
    const batch: D1PreparedStatement[] = [
      c.env.DB.prepare("DELETE FROM match_event WHERE id = ?").bind(eventId),
      auditStmt(c.env.DB, c.get("user")!.id, "event_delete", id, {
        eventId: ev.id,
        type: ev.type,
        entryId: ev.entry_id,
        playerId: ev.player_id,
        minute: ev.minute,
      }),
    ];
    if (live) batch.push(c.env.DB.prepare(LIVE_SCORE_SQL).bind(id));
    const batchRes = await c.env.DB.batch(batch);
    let scoreHome: number | null = m.score_home;
    let scoreAway: number | null = m.score_away;
    if (live) {
      const score = scoreFromRows(m, (batchRes[2].results ?? []) as ScoreRow[]);
      scoreHome = score.home;
      scoreAway = score.away;
    }
    if (m.status === "finished") await enqueueEventReadModels(c.env, ctx.tournamentId, id);
    else await enqueueReadModelRebuildSafe(c.env, `rebuild=matches&tid=${ctx.tournamentId}`);
    await enqueueFeedRebuild(c.env, ctx.tournamentId);
    return c.json({ ok: true, scoreHome, scoreAway });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// PUT /events/:eventId：编辑已录事件（复用录入校验；牌类纪律计数排除自身行，
// 否则保留原球员的黄牌编辑会把自己数进去，误触发两黄变一红）
app.put("/:id/events/:eventId", async (c) => {
  const id = Number(c.req.param("id"));
  const eventId = Number(c.req.param("eventId"));
  const body = (await c.req.json().catch(() => null)) as {
    type?: string;
    entryId?: number;
    playerId?: number | null;
    assistPlayerId?: number | null;
    method?: string | null;
    assist_method?: string | null;
    minute?: number | null;
  } | null;
  if (!body?.type || !EVENT_TYPES.includes(body.type as (typeof EVENT_TYPES)[number]))
    return fail(c, 400, "事件类型必须是 goal / pen_goal / pen_miss / own_goal / injury_minor / injury_major / yellow / red");
  if (body.entryId == null) return fail(c, 400, "缺少所属球队 entryId");
  if (body.minute != null && (body.minute < 0 || body.minute > 300))
    return fail(c, 400, "分钟数应在 0-300 之间");
  try {
    const pids = [body.playerId, body.assistPlayerId].filter(
      (p): p is number => p != null,
    );
    const wantCards =
      (body.type === "yellow" || body.type === "red") && body.playerId != null;
    const [ctx, ev, owned, card] = await Promise.all([
      loadMatchCtx(c.env.DB, id),
      c.env.DB.prepare(
        "SELECT id, entry_id, player_id, assist_player_id, type, method, assist_method, minute FROM match_event WHERE id = ? AND match_id = ?"
      )
        .bind(eventId, id)
        .first<{
          id: number;
          entry_id: number;
          player_id: number | null;
          assist_player_id: number | null;
          type: string;
          method: string | null;
          assist_method: string | null;
          minute: number | null;
        }>(),
      pids.length
        ? c.env.DB.prepare(
            `SELECT p.id FROM player p
             JOIN player_team_history h ON h.player_id = p.id AND h.left_at IS NULL
             JOIN entry e ON e.team_id = h.team_id
             WHERE e.id = ? AND p.id IN (${pids.map(() => "?").join(",")})`
          )
            .bind(body.entryId, ...pids)
            .all<{ id: number }>()
        : Promise.resolve(null),
      wantCards
        ? c.env.DB.prepare(
            `SELECT SUM(CASE WHEN type IN ('red', 'red_2y') THEN 1 ELSE 0 END) AS reds,
                    SUM(CASE WHEN type = 'yellow' THEN 1 ELSE 0 END) AS yellows
             FROM match_event WHERE match_id = ? AND player_id = ? AND id != ?`
          )
            .bind(id, body.playerId, eventId)
            .first<{ reds: number | null; yellows: number | null }>()
        : Promise.resolve(null),
    ]);
    if (!ev) return fail(c, 404, "事件不存在");
    // 伤病事件挂了伤停登记：不许换类型（severity 派生自事件类型）、不许换归属（entry/player）。
    // 需要改就先去伤停管理撤销登记（spec §10.9）。
    let linkedInjuryId: number | null = null;
    if (ev.type === "injury_minor" || ev.type === "injury_major") {
      const inj = await c.env.DB.prepare("SELECT id FROM injury WHERE event_id = ?")
        .bind(eventId)
        .first<{ id: number }>();
      linkedInjuryId = inj?.id ?? null;
    }
    if (linkedInjuryId != null) {
      if (body.type !== ev.type)
        return fail(c, 409, "该事件挂着伤停登记，请先在伤停管理里撤销登记再改类型");
      if (
        body.entryId !== ev.entry_id ||
        (body.playerId ?? null) !== (ev.player_id ?? null)
      )
        return c.json(
          {
            message: "该事件挂着伤停登记，只能改分钟/备注等字段；换球队或球员需先撤销登记",
            code: "injury_event_locked",
            injuryIds: [linkedInjuryId],
          },
          409
        );
    }
    const m = ctx.m;
    if (m.status === "pending") return fail(c, 400, "比赛还没开打，开赛后才能编辑事件");
    if (body.entryId !== m.home_entry_id && body.entryId !== m.away_entry_id)
      return fail(c, 400, "该球队不在本场对阵中");
    const ownedIds = new Set((owned?.results ?? []).map((r) => r.id));
    if (body.playerId != null && !ownedIds.has(body.playerId))
      return fail(c, 400, "进球球员不属于该球队");
    if (body.assistPlayerId != null && !ownedIds.has(body.assistPlayerId))
      return fail(c, 400, "助攻球员不属于该球队");
    const wantsAssist = body.assistPlayerId != null;
    if (wantsAssist && body.type !== "goal" && body.type !== "pen_goal")
      return fail(c, 400, "只有进球和点球进球可以记助攻");
    if (wantsAssist && body.playerId == null)
      return fail(c, 400, "记助攻需要先选择进球球员");
    if (wantsAssist && body.assistPlayerId === body.playerId)
      return fail(c, 400, "助攻球员不能和进球球员是同一人");

    // 与 POST 相同的进球方式 / 助攻方式校验（规则与词表见 POST；编辑是补录方式的主路径）
    const method = body.method ?? null;
    const assistMethod = body.assist_method ?? null;
    if (method != null && body.type !== "goal")
      return fail(c, 400, "只有进球可以记进球方式");
    if (assistMethod != null && body.type !== "goal")
      return fail(c, 400, "只有进球可以记助攻方式");
    if (
      (method === "solo" || method === "free_kick") &&
      (wantsAssist || assistMethod != null)
    )
      return fail(c, 400, `${METHOD_LABEL.solo}与${METHOD_LABEL.free_kick}不记助攻`);
    if (assistMethod != null && !wantsAssist)
      return fail(c, 400, "记助攻方式需要先选择助攻球员");
    if (method != null && !(GOAL_METHODS as readonly string[]).includes(method))
      return fail(c, 400, `进球方式必须是 ${GOAL_METHODS.join(" / ")}`);
    if (assistMethod != null && !(ASSIST_METHODS as readonly string[]).includes(assistMethod))
      return fail(c, 400, `助攻方式必须是 ${ASSIST_METHODS.join(" / ")}`);

    // 与 POST 相同的纪律裁决，但计数已排除自身行
    let eventType: MatchEventType = body.type as MatchEventType;
    let notice: string | null = null;
    if (card) {
      if ((card.reds ?? 0) >= 1)
        return fail(c, 400, "该球员本场已被罚下，如需更正请先删除红牌事件");
      if (body.type === "yellow" && (card.yellows ?? 0) >= 1) {
        eventType = "red_2y";
        const sc = await getSuspensionConfig(c.env.DB, ctx.tournamentId);
        notice = `第 2 张黄牌已自动记录为两黄变一红（停赛 ${sc.red2yBan} 场）`;
      }
    }

    // UPDATE + 审计（+ live 时尾随实时比分查询）一个 batch 办完；完赛编辑不改比分列
    const live = m.status === "live";
    const batch: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE match_event
         SET entry_id = ?, player_id = ?, assist_player_id = ?, type = ?, method = ?, assist_method = ?, minute = ?
         WHERE id = ?`
      ).bind(
        body.entryId,
        body.playerId ?? null,
        body.assistPlayerId ?? null,
        eventType,
        method,
        assistMethod,
        body.minute ?? null,
        eventId,
      ),
      auditStmt(c.env.DB, c.get("user")!.id, "event_update", id, {
        eventId,
        before: {
          type: ev.type,
          entryId: ev.entry_id,
          playerId: ev.player_id,
          assistPlayerId: ev.assist_player_id,
          method: ev.method,
          assist_method: ev.assist_method,
          minute: ev.minute,
        },
        after: {
          type: eventType,
          entryId: body.entryId,
          playerId: body.playerId ?? null,
          assistPlayerId: body.assistPlayerId ?? null,
          method,
          assist_method: assistMethod,
          minute: body.minute ?? null,
          ...(eventType !== body.type ? { red2y: true } : {}),
        },
      }),
    ];
    if (live) batch.push(c.env.DB.prepare(LIVE_SCORE_SQL).bind(id));
    const batchRes = await c.env.DB.batch(batch);
    const extras: Record<string, string> = {};
    if (notice) extras.notice = notice;
    if (m.status === "finished") await enqueueEventReadModels(c.env, ctx.tournamentId, id);
    else await enqueueReadModelRebuildSafe(c.env, `rebuild=matches&tid=${ctx.tournamentId}`);
    await enqueueFeedRebuild(c.env, ctx.tournamentId);
    if (live) {
      const score = scoreFromRows(m, (batchRes[2].results ?? []) as ScoreRow[]);
      return c.json({ ok: true, scoreHome: score.home, scoreAway: score.away, ...extras });
    }
    return c.json({
      ok: true,
      scoreHome: m.score_home ?? 0,
      scoreAway: m.score_away ?? 0,
      ...extras,
    });
  } catch (e) {
    if (e instanceof HttpError) return fail(c, e.status, e.message);
    throw e;
  }
});

// GET /:id/events：事件列表（管理端展示用）
app.get("/:id/events", async (c) => {
  const id = Number(c.req.param("id"));
  const res = await c.env.DB.prepare(
    `SELECT e.id, e.entry_id, e.player_id, e.assist_player_id, e.type, e.method, e.assist_method, e.minute, e.created_at
     FROM match_event e WHERE e.match_id = ? ORDER BY e.id`
  )
    .bind(id)
    .all();
  const rows = (res.results ?? []) as Array<{
    id: number;
    entry_id: number;
    player_id: number | null;
    assist_player_id: number | null;
    type: MatchEventType;
    method: GoalMethod | null;
    assist_method: AssistMethod | null;
    minute: number | null;
    created_at: string;
  }>;
  const events: MatchEventDTO[] = rows.map((r) => ({
    id: r.id,
    matchId: id,
    entryId: r.entry_id,
    playerId: r.player_id,
    assistPlayerId: r.assist_player_id,
    type: r.type,
    method: r.method,
    assistMethod: r.assist_method,
    minute: r.minute,
    createdAt: r.created_at,
  }));
  return c.json({ events });
});

// GET /:id/lineup：双方提交的战术阵容。管理员备案可见，无比赛状态门槛（公开端开赛后才放行）
// 附带双方战术码备案；公开端 lineup 不返回码
app.get("/:id/lineup", async (c) => {
  const mid = Number(c.req.param("id"));
  let lineup: MatchLineupDTO;
  let subs: { team_id: number; code: string }[];
  try {
    const [l, rows] = await Promise.all([
      fetchMatchLineup(c.env.DB, mid, false),
      c.env.DB.prepare(`SELECT team_id, code FROM tactic_submission WHERE match_id = ?`)
        .bind(mid)
        .all<{ team_id: number; code: string }>(),
    ]);
    lineup = l;
    subs = rows.results ?? [];
  } catch (e) {
    if (e instanceof LineupError) return fail(c, e.status, e.message);
    throw e;
  }
  const codeOf = (tid: number | null | undefined) =>
    tid == null ? "" : (subs.find((r) => r.team_id === tid)?.code ?? "");
  // 较上场差异：主客互不依赖，并行发；该侧没交阵容就没有可比对象，给 null
  const [homeDiff, awayDiff] = await Promise.all([
    lineup.home
      ? loadLineupDiff(c.env.DB, mid, lineup.home, codeOf(lineup.home.teamId))
      : Promise.resolve(null),
    lineup.away
      ? loadLineupDiff(c.env.DB, mid, lineup.away, codeOf(lineup.away.teamId))
      : Promise.resolve(null),
  ]);
  return c.json({
    ...lineup,
    homeCode: codeOf(lineup.home?.teamId),
    awayCode: codeOf(lineup.away?.teamId),
    homeDiff,
    awayDiff,
  });
});

export default app;
