import { Hono } from "hono";
import type { AppEnv, Bindings } from "../../env";
import {
  DEFAULT_TOURNAMENT_CONFIG,
  isCompetitionType,
  isKnockoutKind,
  type CompetitionType,
  type DeductionDTO,
  type EntryDTO,
  type PlayerDTO,
  type StageEntryDTO,
  type StageKind,
  type StageRosterState,
  type TournamentDTO,
} from "../../../shared/types";
import { defaultCrossTemplate } from "../../lib/seeding";
import { TOURNAMENT_SQUAD_PLAYERS_SQL } from "../../lib/squad";
import { pushError, pushTeamToClub } from "../../lib/clubSync";
import { BULK_MAX, parseBulkLine } from "../../lib/teamBulk";
import {
  deleteTournamentReadModels,
  enqueueReadModelRebuildSafe,
} from "../../lib/read-model";
import { enqueueFeedRebuild } from "../../lib/feed-control";
import {
  getTiebreakers,
  normalizeTiebreakers,
  readStageStandings,
  attachNextOpponents,
  buildStandingsChainStmts,
  buildStandingsForStagesStmts,
  tiebreakersFromConfigJson,
} from "../../lib/standings";
import {
  findStandingsMismatches,
  listPendingRebuilds,
  runStageRebuildGuard,
} from "../../lib/rebuild-guard";
import { auditStmt } from "../../lib/audit";
import {
  entityKeysForTournament,
  injuryIdsForEntities,
  snapshotTournamentInjuries,
  type EntityKey,
} from "../../lib/injuryTriggers";
import { freezeSeasonEndInjuries } from "../../lib/injuryLifecycle";
import { enqueueTournamentInjuryScan } from "../../lib/injury-scan-triggers";
import { buildStats } from "../../lib/topstats";
import {
  getSuspensionConfig,
  normalizeSuspensionInput,
  computeSuspensions,
  buildToplistsWithSuspension,
} from "../../lib/suspension";
import type { SuspensionConfig } from "../../../shared/types";
import { listTournamentActiveInjuries, listTournamentTeamInjuries } from "../../lib/injury";
import type { RankZoneSettings } from "../../../shared/types";
import {
  parseRankZoneSettings,
  validateRankZoneSettings,
} from "../../../shared/rankZones";
import { parseFairPlayCoeffs, type FairPlayCoeffs } from "../../../shared/fairPlay";
import { fairPlayFromConfigJson } from "../../lib/fairPlay";
import { deleteImage, mediaUrl, saveImage } from "../../lib/media";
import { putDefaultCover } from "../../lib/defaultCover";
import { buildSnapshot, countUnsyncedPlayers } from "../../lib/tournamentSnapshot";
import { requireSuperadmin } from "../../middleware/auth";
import { describeAutofill } from "./schedule";
import { describeAutofills } from "../../lib/autofillHints";
import {
  listStageEntries,
  listStageEntriesForStages,
  stageRosterState,
  stageRosterStates,
} from "../../lib/stageEntry";
import { loadStageRoundDisplay } from "../../lib/stageRoundDisplay";

type Status = TournamentDTO["status"];
const ALLOWED: Record<Status, Status[]> = {
  draft: ["registering"],
  registering: ["draft", "running"],
  running: ["archived"],
  archived: [],
};

const app = new Hono<AppEnv>();

// ---------- 赛事 ----------

app.get("/", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.description, t.format, t.status, t.created_at, t.cover_key,
       t.season_id, t.competition_type, s.name AS season_name,
       (SELECT COUNT(*) FROM entry e WHERE e.tournament_id = t.id) AS entry_count
     FROM tournament t LEFT JOIN season s ON s.id = t.season_id
     ORDER BY t.created_at DESC`
  ).all<{
    id: number;
    name: string;
    description: string | null;
    format: TournamentDTO["format"];
    status: Status;
    created_at: string;
    entry_count: number;
    cover_key: string | null;
    season_id: number | null;
    competition_type: CompetitionType | null;
    season_name: string | null;
  }>();
  const tournaments: TournamentDTO[] = rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    format: r.format,
    status: r.status,
    createdAt: r.created_at,
    entryCount: r.entry_count,
    coverUrl: mediaUrl(r.cover_key),
    seasonId: r.season_id,
    competitionType: r.competition_type,
    seasonName: r.season_name,
  }));
  return c.json({ tournaments });
});

app.post("/", async (c) => {
  const body = await c.req
    .json<{
      name?: string;
      description?: string;
      format?: string;
      seasonId?: unknown;
      competitionType?: unknown;
    }>()
    .catch(() => null);
  const name = body?.name?.trim();
  const format = body?.format as TournamentDTO["format"] | undefined;
  if (!name || name.length > 64) {
    return c.json({ message: "赛事名不能为空，且不超过 64 字" }, 400);
  }
  if (!format || (format !== "custom" && !(format in DEFAULT_TOURNAMENT_CONFIG))) {
    return c.json({ message: "赛制不合法" }, 400);
  }
  // 赛季归属：赛季与类型要么都给、要么都不给；历史赛事可继续无归属
  const hasSeason = body?.seasonId !== undefined && body.seasonId !== null;
  const hasType =
    body?.competitionType !== undefined && body.competitionType !== null;
  if (hasSeason !== hasType) {
    return c.json({ message: "所属赛季与赛事类型必须同时指定" }, 400);
  }
  let seasonId: number | null = null;
  let competitionType: CompetitionType | null = null;
  if (hasSeason && hasType) {
    const sid = body!.seasonId;
    if (typeof sid !== "number" || !Number.isInteger(sid) || sid <= 0) {
      return c.json({ message: "所属赛季不合法" }, 400);
    }
    const season = await c.env.DB.prepare("SELECT id FROM season WHERE id = ?")
      .bind(sid)
      .first();
    if (!season) return c.json({ message: "赛季不存在" }, 400);
    if (!isCompetitionType(body!.competitionType)) {
      return c.json({ message: "赛事类型不合法" }, 400);
    }
    seasonId = sid;
    competitionType = body!.competitionType;
  }
  const cfg = DEFAULT_TOURNAMENT_CONFIG[format] ?? {};
  const r = await c.env.DB.prepare(
    "INSERT INTO tournament (org_id, name, description, format, status, config_json, created_by, season_id, competition_type) VALUES (1, ?, ?, ?, 'draft', ?, ?, ?, ?)"
  )
    .bind(
      name,
      body?.description?.trim() || null,
      format,
      JSON.stringify(cfg),
      c.get("user")!.id,
      seasonId,
      competitionType
    )
    .run();
  const tid = Number(r.meta.last_row_id);

  // 按 format 生成阶段结构；custom = 空白编排，不建任何阶段，由管理员在编排页自建；
  // group_knockout 的小组行一并建好
  const stmts: D1PreparedStatement[] = [];
  const addStage = (kind: string, sortOrder: number, config: unknown) =>
    stmts.push(
      c.env.DB.prepare(
        "INSERT INTO stage (tournament_id, kind, sort_order, config_json) VALUES (?, ?, ?, ?)"
      ).bind(tid, kind, sortOrder, JSON.stringify(config))
    );
  if (format === "custom") {
    // 空白编排：什么都不建
  } else if (format === "single_elim") {
    addStage("elim", 1, cfg);
  } else if (format === "round_robin") {
    addStage("round_robin", 1, cfg);
  } else {
    const gc = cfg as { group_count?: number; qualify_per_group?: number };
    const groupCount = gc.group_count ?? 4;
    const q = gc.qualify_per_group ?? 2;
    const cross = defaultCrossTemplate(groupCount, q);
    addStage("group", 1, { ...cfg, cross });
    addStage("elim", 2, { legs: 1, source: { cross } });
    for (let i = 0; i < groupCount; i++) {
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO "group" (stage_id, name, sort_order)
           SELECT id, ?1, ?2 FROM stage WHERE tournament_id = ?3 AND kind = 'group'`
        ).bind(String.fromCharCode(65 + i), i, tid)
      );
    }
  }
  if (stmts.length > 0) await c.env.DB.batch(stmts);

  // 默认封面：创建时按赛事名生成一次，之后改名不重生成；生成失败不影响建赛
  try {
    const key = await putDefaultCover(c.env, tid, name);
    await c.env.DB.prepare("UPDATE tournament SET cover_key = ? WHERE id = ?").bind(key, tid).run();
  } catch {}

  return c.json({ id: tid }, 201);
});

// 详情：赛事 + 阶段 + 小组 + 报名名单
app.get("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const t = await c.env.DB.prepare(
    `SELECT t.id, t.name, t.description, t.format, t.status, t.created_at, t.cover_key, t.config_json,
       (SELECT COUNT(*) FROM entry e WHERE e.tournament_id = t.id) AS entry_count
     FROM tournament t WHERE t.id = ?`
  )
    .bind(id)
    .first<{
      id: number;
      name: string;
      description: string | null;
      format: TournamentDTO["format"];
      status: Status;
      created_at: string;
      entry_count: number;
      cover_key: string | null;
      config_json: string | null;
    }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);

  const [stages, groups, entries, deductions, tiebreakers] = await Promise.all([
    c.env.DB.prepare(
      "SELECT id, kind, sort_order, name, config_json FROM stage WHERE tournament_id = ? ORDER BY sort_order"
    )
      .bind(id)
      .all<{ id: number; kind: "elim" | "round_robin" | "group" | "qualifier"; sort_order: number; name: string | null; config_json: string }>(),
    c.env.DB.prepare(
      `SELECT g.id, g.stage_id, g.name, g.sort_order FROM "group" g
       JOIN stage s ON s.id = g.stage_id WHERE s.tournament_id = ?
       ORDER BY s.sort_order, g.sort_order`
    )
      .bind(id)
      .all<{ id: number; stage_id: number; name: string; sort_order: number }>(),
    c.env.DB.prepare(
      `SELECT e.id, e.team_id, e.seed, e.group_id,
         (SELECT COALESCE(SUM(d.points), 0) FROM points_deduction d WHERE d.entry_id = e.id) AS points_deducted,
         tm.name AS team_name, tm.logo_key,
         (SELECT COUNT(*) FROM player_team_history h WHERE h.team_id = e.team_id AND h.left_at IS NULL) AS player_count
       FROM entry e JOIN team tm ON tm.id = e.team_id
       WHERE e.tournament_id = ? ORDER BY e.seed`
    )
      .bind(id)
      .all<{
        id: number;
        team_id: number;
        seed: number;
        group_id: number | null;
        points_deducted: number;
        team_name: string;
        logo_key: string | null;
        player_count: number;
      }>(),
    c.env.DB.prepare(
      `SELECT d.id, d.entry_id, d.stage_id, d.points FROM points_deduction d
       JOIN entry e ON e.id = d.entry_id WHERE e.tournament_id = ? ORDER BY d.id`
    )
      .bind(id)
      .all<{ id: number; entry_id: number; stage_id: number | null; points: number }>(),
    getTiebreakers(c.env.DB, id),
  ]);

  const deductionsByEntry = new Map<number, DeductionDTO[]>();
  for (const d of deductions.results ?? []) {
    const list = deductionsByEntry.get(d.entry_id);
    const item: DeductionDTO = { id: d.id, points: d.points, stageId: d.stage_id };
    if (list) list.push(item);
    else deductionsByEntry.set(d.entry_id, [item]);
  }

  const stageRows = stages.results ?? [];

  // 名次取人就绪提示：只读查询，null = 无取人规则/名册已与来源一致/目标是淘汰赛。
  // 提示是只读附加信息：批量一次算完；批量失败回退逐阶段，单阶段失败只跳过该提示
  const hints = new Map<number, string>();
  try {
    const batchHints = await describeAutofills({ DB: c.env.DB }, id, stageRows, tiebreakers);
    for (const [stageId, hint] of batchHints) hints.set(stageId, hint.message);
  } catch (e) {
    console.error("describeAutofills failed", id, e);
    for (const s of stageRows) {
      try {
        const hint = await describeAutofill({ DB: c.env.DB }, id, s.id);
        if (hint) hints.set(s.id, hint.message);
      } catch (e2) {
        console.error("describeAutofill failed", s.id, e2);
      }
    }
  }

  // 名册随详情一次带回（含 withdrawn + 健康度），面板首屏不再 N+1 查 /entries。
  // 与提示同口径：批量失败回退逐阶段，单阶段查询失败只跳过该阶段名册，不让整个详情接口报错
  const rosters = new Map<number, { entries: StageEntryDTO[]; rosterState: StageRosterState }>();
  try {
    const [entriesByStage, stateByStage] = await Promise.all([
      listStageEntriesForStages(
        c.env.DB,
        stageRows.map((s) => s.id),
      ),
      stageRosterStates(c.env.DB, id, stageRows),
    ]);
    for (const s of stageRows) {
      rosters.set(s.id, {
        entries: entriesByStage.get(s.id) ?? [],
        rosterState: stateByStage.get(s.id) ?? "empty",
      });
    }
  } catch (e) {
    console.error("stage roster batch failed", id, e);
    await Promise.all(
      stageRows.map(async (s) => {
        try {
          const [entries, rosterState] = await Promise.all([
            listStageEntries(c.env.DB, s.id),
            stageRosterState(c.env.DB, s.id),
          ]);
          rosters.set(s.id, { entries, rosterState });
        } catch (e2) {
          console.error("stage roster failed", s.id, e2);
        }
      }),
    );
  }

  // 轮次映射随详情带回：赛程/比赛列表的「第 N 轮」要和排期页同口径。
  // 与名册同策略：映射查失败只丢映射，前端回落阶段内轮次，不让详情接口报错。
  const roundDisplay = await loadStageRoundDisplay(c.env.DB, id).catch((e: unknown) => {
    console.error("stage round display failed", id, e);
    return new Map<number, { round: number; displayRound: number | null }[]>();
  });

  const detail = {
    tournament: {
      id: t.id,
      name: t.name,
      description: t.description,
      format: t.format,
      status: t.status,
      createdAt: t.created_at,
      entryCount: t.entry_count,
      coverUrl: mediaUrl(t.cover_key),
    } satisfies TournamentDTO,
    stages: stages.results.map((s) => ({
      id: s.id,
      kind: s.kind,
      sortOrder: s.sort_order,
      name: s.name,
      config: JSON.parse(s.config_json || "{}"),
      autofillHint: hints.get(s.id) ?? null,
      entries: rosters.get(s.id)?.entries,
      rosterState: rosters.get(s.id)?.rosterState,
      roundDisplay: roundDisplay.get(s.id) ?? [],
    })),
    groups: groups.results.map((g) => ({
      id: g.id,
      stageId: g.stage_id,
      name: g.name,
      sortOrder: g.sort_order,
    })),
    entries: entries.results.map(
      (e): EntryDTO => ({
        id: e.id,
        teamId: e.team_id,
        teamName: e.team_name,
        seed: e.seed,
        groupId: e.group_id,
        playerCount: e.player_count,
        pointsDeducted: e.points_deducted,
        deductions: deductionsByEntry.get(e.id) ?? [],
        teamLogoUrl: mediaUrl(e.logo_key),
      })
    ),
    tiebreakers,
    rankZones: parseRankZoneSettings(t.config_json),
    fairPlay: fairPlayFromConfigJson(t.config_json),
  };
  return c.json(detail);
});

// GET /:id/standings：小组/循环阶段的积分榜（已按 积分→净胜→进球→相互战绩 排序）
app.get("/:id/standings", async (c) => {
  const id = Number(c.req.param("id"));
  const standings = await readStageStandings(c.env.DB, id);
  await attachNextOpponents(c.env.DB, id, standings);
  const t = await c.env.DB.prepare("SELECT config_json FROM tournament WHERE id = ?")
    .bind(id)
    .first<{ config_json: string | null }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  return c.json({
    standings,
    rankZones: parseRankZoneSettings(t.config_json),
    tiebreakers: tiebreakersFromConfigJson(t.config_json),
    fairPlay: fairPlayFromConfigJson(t.config_json),
  });
});

// GET /:id/standings-health（v5.8.0）：积分榜体检。
//  - pending：硬信号——某阶段的后续处理（重算/晋级/下一阶段生成）没跑完的欠账；
//  - mismatches：软信号——榜上的 played 与「本阶段完赛场次 + 带入基数」对不上。
//    软信号只用于发现「旧版代码留下的历史不一致」（欠账表是本次才有的），不作为判断依据。
app.get("/:id/standings-health", async (c) => {
  const id = Number(c.req.param("id"));
  const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
    .bind(id)
    .first<{ id: number }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  const [pending, mismatches] = await Promise.all([
    listPendingRebuilds(c.env.DB, id),
    findStandingsMismatches(c.env.DB, id),
  ]);
  return c.json({
    ok: true,
    healthy: pending.length === 0 && mismatches.length === 0,
    pending,
    mismatches,
  });
});

// POST /:id/rebuild-standings（v5.8.0）：一键重算。
// 缺省全赛事（等价于「从头算一遍」），带 stageId 则重算该阶段及其下游。
// 重算成功后把该赛事的欠账标记清掉——债已经还了，别让黄条常亮。
app.post("/:id/rebuild-standings", async (c) => {
  const id = Number(c.req.param("id"));
  const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
    .bind(id)
    .first<{ id: number }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  const body = (await c.req.json<{ stageId?: unknown }>().catch(() => ({}))) as {
    stageId?: unknown;
  };
  const stageId = body.stageId == null ? null : Number(body.stageId);
  if (stageId !== null && !Number.isInteger(stageId)) {
    return c.json({ message: "stageId 应为阶段 ID" }, 400);
  }

  let stmts: D1PreparedStatement[];
  let clearWhere: { sql: string; params: unknown[] };
  if (stageId === null) {
    stmts = await buildStandingsForStagesStmts(c.env.DB, id, [null]);
    clearWhere = { sql: "DELETE FROM rebuild_pending WHERE tournament_id = ?", params: [id] };
  } else {
    const stage = await c.env.DB.prepare(
      "SELECT id, kind, sort_order FROM stage WHERE id = ? AND tournament_id = ?"
    )
      .bind(stageId, id)
      .first<{ id: number; kind: string; sort_order: number }>();
    if (!stage) return c.json({ message: "阶段不存在" }, 404);
    if (isKnockoutKind(stage.kind as StageKind)) {
      return c.json({ message: "淘汰赛阶段没有积分榜" }, 400);
    }
    stmts = await buildStandingsChainStmts(c.env.DB, stageId);
    // 只清「这次重算覆盖到的阶段」的标记：排在它前面的阶段不在覆盖范围内
    clearWhere = {
      sql: `DELETE FROM rebuild_pending WHERE tournament_id = ?
              AND stage_id IN (SELECT id FROM stage WHERE tournament_id = ? AND sort_order >= ?)`,
      params: [id, id, stage.sort_order],
    };
  }
  // 先重算、后销账：反过来一旦批次失败，账已经清了、榜还没修——又回到静默半截状态。
  // 榜语句非空才提交（没算过榜的阶段由 helper 跳过）
  if (stmts.length > 0) await c.env.DB.batch(stmts);
  const cleared = (await c.env.DB.prepare(clearWhere.sql).bind(...clearWhere.params).run()).meta
    .changes ?? 0;
  const detail = { stageId, statements: stmts.length, cleared };
  await c.env.DB.batch([
    auditStmt(c.env.DB, c.get("user")!.id, "standings_rebuild", id, detail, "tournament"),
  ]);
  // 手动重算已经把积分榜写回 D1；再排一次全量重建，让 toplists/stats 也跟上。
  await enqueueReadModelRebuildSafe(c.env, `rebuild=all&tid=${id}`);
  return c.json({ ok: true, statements: stmts.length, cleared });
});

app.patch("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const raw = await c.req.json<unknown>().catch(() => null);
  // JSON 基本类型（数字/字符串/null/数组）也能解析成功，但属性访问语义不对：统一按坏请求拒绝
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return c.json({ message: "请求体不合法" }, 400);
  }
  const body = raw as {
    name?: string;
    description?: string;
    config_json?: Record<string, unknown>;
    tiebreakers?: unknown;
    rankZones?: unknown;
    fairPlay?: unknown;
    seasonId?: unknown;
    competitionType?: unknown;
  };
  const exists = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
    .bind(id)
    .first();
  if (!exists) return c.json({ message: "赛事不存在" }, 404);

  // 赛季归属先校验、后落库：任何一项不合法都不能留下 name/description 等半截修改
  let seasonIdValue: number | null | undefined;
  let competitionTypeValue: CompetitionType | null | undefined;
  if (Object.hasOwn(body, "seasonId")) {
    const v = body.seasonId;
    if (v === null) {
      seasonIdValue = null;
    } else {
      if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
        return c.json({ message: "所属赛季不合法" }, 400);
      }
      const season = await c.env.DB.prepare("SELECT id FROM season WHERE id = ?")
        .bind(v)
        .first();
      if (!season) return c.json({ message: "赛季不存在" }, 400);
      seasonIdValue = v;
    }
  }
  if (Object.hasOwn(body, "competitionType")) {
    const v = body.competitionType;
    if (v !== null && !isCompetitionType(v)) {
      return c.json({ message: "赛事类型不合法" }, 400);
    }
    competitionTypeValue = v;
  }
  // 公平竞赛系数同样先校验、后落库：非法值不能留下 name/tiebreakers 等半截修改
  const fp: FairPlayCoeffs | null | undefined =
    body.fairPlay !== undefined ? parseFairPlayCoeffs(body.fairPlay) : undefined;
  if (fp === null) return c.json({ message: "公平竞赛系数须为 0–99 的整数" }, 400);

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!name || name.length > 64) {
      return c.json({ message: "赛事名不能为空，且不超过 64 字" }, 400);
    }
    await c.env.DB.prepare("UPDATE tournament SET name = ? WHERE id = ?")
      .bind(name, id)
      .run();
    // 读模型 body 不嵌赛事名：standings/toplists/stats 无需重建；公开 feed 条目嵌赛事名
    await enqueueFeedRebuild(c.env, id);
  }
  if (body.description !== undefined) {
    await c.env.DB.prepare(
      "UPDATE tournament SET description = ? WHERE id = ?"
    )
      .bind(body.description.trim() || null, id)
      .run();
  }
  if (body.config_json !== undefined) {
    const sync = await syncStageConfigs(c.env, id, body.config_json);
    if (sync !== true) return c.json({ message: sync }, 400);
  }
  // 同分规则：只动 tournament.config_json.tiebreakers，不经 syncStageConfigs——
  // 它影响排名口径而非赛制，开赛后也允许改
  if (body.tiebreakers !== undefined) {
    const chain = normalizeTiebreakers(body.tiebreakers);
    const row = await c.env.DB.prepare(
      "SELECT config_json FROM tournament WHERE id = ?"
    )
      .bind(id)
      .first<{ config_json: string | null }>();
    if (!row) return c.json({ message: "赛事不存在" }, 404);
    let cfg: Record<string, unknown> = {};
    try {
      cfg = (JSON.parse(row.config_json || "{}") ?? {}) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
    cfg.tiebreakers = chain;
    const upd = await c.env.DB.prepare("UPDATE tournament SET config_json = ? WHERE id = ?")
      .bind(JSON.stringify(cfg), id)
      .run();
    // 同分规则直接决定积分榜排序：standings 读模型必须重建
    if ((upd.meta.changes ?? 0) > 0) {
      await enqueueReadModelRebuildSafe(c.env, `rebuild=standings&tid=${id}`);
      await enqueueFeedRebuild(c.env, id);
    }
  }
  // 排名段标记：只动 tournament.config_json.rankZones / rankZoneStyle，不经 syncStageConfigs——
  // 纯展示配置，开赛后也允许改
  if (body.rankZones !== undefined) {
    const zones = validateRankZoneSettings(body.rankZones);
    if (typeof zones === "string") return c.json({ message: zones }, 400);
    const scopeErr = await checkRankZoneScope(c.env, id, zones.zones);
    if (scopeErr) return c.json({ message: scopeErr }, 400);
    const row = await c.env.DB.prepare(
      "SELECT config_json FROM tournament WHERE id = ?"
    )
      .bind(id)
      .first<{ config_json: string | null }>();
    if (!row) return c.json({ message: "赛事不存在" }, 404);
    let cfg: Record<string, unknown> = {};
    try {
      cfg = (JSON.parse(row.config_json || "{}") ?? {}) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
    cfg.rankZoneStyle = zones.style;
    cfg.rankZones = zones.zones;
    const upd = await c.env.DB.prepare("UPDATE tournament SET config_json = ? WHERE id = ?")
      .bind(JSON.stringify(cfg), id)
      .run();
    // 排名段标记随积分榜下发：standings 读模型必须重建
    if ((upd.meta.changes ?? 0) > 0) {
      await enqueueReadModelRebuildSafe(c.env, `rebuild=standings&tid=${id}`);
    }
  }
  // 公平竞赛系数：只动 tournament.config_json.fairPlay，不经 syncStageConfigs——
  // 它决定积分榜的公平竞赛分与同分排序，开赛后也允许改；校验已在前置块完成
  if (fp !== undefined) {
    const row = await c.env.DB.prepare("SELECT config_json FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ config_json: string | null }>();
    if (!row) return c.json({ message: "赛事不存在" }, 404);
    let cfg: Record<string, unknown> = {};
    try {
      cfg = (JSON.parse(row.config_json || "{}") ?? {}) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
    cfg.fairPlay = fp;
    const upd = await c.env.DB.prepare("UPDATE tournament SET config_json = ? WHERE id = ?")
      .bind(JSON.stringify(cfg), id)
      .run();
    // 公平竞赛分随积分榜/toplists 下发：两者读模型都必须重建
    if ((upd.meta.changes ?? 0) > 0) {
      await enqueueReadModelRebuildSafe(c.env, `rebuild=standings,toplists&tid=${id}`);
    }
  }
  // 已校验的赛季归属统一落库；null 表示解绑
  const metadataStmts: D1PreparedStatement[] = [];
  if (seasonIdValue !== undefined) {
    metadataStmts.push(
      c.env.DB.prepare("UPDATE tournament SET season_id = ? WHERE id = ?").bind(
        seasonIdValue,
        id
      )
    );
  }
  if (competitionTypeValue !== undefined) {
    metadataStmts.push(
      c.env.DB.prepare("UPDATE tournament SET competition_type = ? WHERE id = ?").bind(
        competitionTypeValue,
        id
      )
    );
  }
  if (metadataStmts.length > 0) await c.env.DB.batch(metadataStmts);
  return c.json({ ok: true });
});

// 排名段标记的 scope 引用必须属于本赛事（stage/group 存在性）
async function checkRankZoneScope(
  env: Bindings,
  tid: number,
  zones: RankZoneSettings["zones"]
): Promise<string | null> {
  const stageIds = new Set(
    zones.filter((z) => z.scope.kind === "stage").map((z) => (z.scope as { stageId: number }).stageId)
  );
  const groupIds = new Set(
    zones.filter((z) => z.scope.kind === "group").map((z) => (z.scope as { groupId: number }).groupId)
  );
  for (const sid of stageIds) {
    const row = await env.DB.prepare(
      "SELECT id FROM stage WHERE id = ? AND tournament_id = ?"
    )
      .bind(sid, tid)
      .first();
    if (!row) return "排名段标记引用了不属于本赛事的阶段";
  }
  for (const gid of groupIds) {
    const row = await env.DB.prepare(
      `SELECT g.id FROM "group" g JOIN stage s ON s.id = g.stage_id
       WHERE g.id = ? AND s.tournament_id = ?`
    )
      .bind(gid, tid)
      .first();
    if (!row) return "排名段标记引用了不属于本赛事的小组";
  }
  return null;
}

// 赛制参数改动（legs/loops/组数/出线数）同步到各阶段 config；
// 已有开打或完赛场次时拒绝，避免赛中被改赛制
async function syncStageConfigs(
  env: Bindings,
  tid: number,
  patch: Record<string, unknown>
): Promise<true | string> {
  const t = await env.DB.prepare(
    "SELECT format, config_json FROM tournament WHERE id = ?"
  )
    .bind(tid)
    .first<{ format: TournamentDTO["format"]; config_json: string }>();
  if (!t) return "赛事不存在";
  const started =
    (
      await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM match WHERE stage_id IN
           (SELECT id FROM stage WHERE tournament_id = ?) AND status IN ('live','finished')`
      )
        .bind(tid)
        .first<{ n: number }>()
    )?.n ?? 0;
  if (started > 0) return "已有开打或完赛的场次，不能修改赛制参数";

  const base = JSON.parse(t.config_json || "{}") as Record<string, unknown>;
  const cfg = { ...base, ...patch };
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE tournament SET config_json = ? WHERE id = ?").bind(
      JSON.stringify(cfg),
      tid
    ),
  ];

  // 按阶段类型定向应用可改字段（不再按赛事 format 全量覆盖——
  // 多阶段混搭时改循环赛参数不会污染小组赛配置）
  const KEY_BY_KIND: Record<string, string[]> = {
    elim: ["legs", "final_legs", "third_place"],
    round_robin: ["loops", "secondLoopMode"],
    group: ["group_count", "group_size", "loops", "qualify_per_group", "secondLoopMode"],
  };
  const merge = (existing: string | null, keys: string[]): Record<string, unknown> => {
    const cur = (JSON.parse(existing || "{}") ?? {}) as Record<string, unknown>;
    for (const k of keys) if (k in patch) cur[k] = patch[k];
    return cur;
  };

  const stages = await env.DB.prepare(
    "SELECT id, kind, config_json FROM stage WHERE tournament_id = ?"
  )
    .bind(tid)
    .all<{
      id: number;
      kind: "elim" | "round_robin" | "group" | "qualifier";
      config_json: string | null;
    }>();
  let hasGroup = false;
  // 淘汰赛阶段一旦有了场次，回合制参数就锁死：场次行的 leg 结构是按当时的 legs/final_legs 铺的，
  // 改了配置 DB 与配置会不一致（与前端 ScheduleTab 的锁定同口径；要改先「清除赛程」）
  const elimStages = (stages.results ?? []).filter((s) => s.kind === "elim");
  if (elimStages.length > 0) {
    const counts = await env.DB.prepare(
      `SELECT stage_id, COUNT(*) AS n FROM match
       WHERE stage_id IN (${elimStages.map(() => "?").join(",")}) GROUP BY stage_id`
    )
      .bind(...elimStages.map((s) => s.id))
      .all<{ stage_id: number; n: number }>();
    const withMatches = new Set(
      (counts.results ?? []).filter((r) => r.n > 0).map((r) => r.stage_id)
    );
    for (const st of elimStages) {
      if (!withMatches.has(st.id)) continue;
      const cur = (JSON.parse(st.config_json || "{}") ?? {}) as Record<string, unknown>;
      const changed = KEY_BY_KIND.elim.filter((k) => k in patch && patch[k] !== cur[k]);
      if (changed.length > 0) {
        return "该淘汰赛阶段已有场次，回合制参数已锁定（要改先清除赛程）";
      }
    }
  }
  for (const st of stages.results ?? []) {
    const keys = KEY_BY_KIND[st.kind];
    if (!keys) continue;
    const merged = merge(st.config_json, keys);
    if (st.kind === "group") {
      hasGroup = true;
      // 组数/出线数变化时重算跨组模板（组行重建在下面处理）
      if ("group_count" in patch || "qualify_per_group" in patch) {
        merged.cross = defaultCrossTemplate(
          Number(merged.group_count ?? 4),
          Number(merged.qualify_per_group ?? 2)
        );
      }
    }
    stmts.push(
      env.DB.prepare("UPDATE stage SET config_json = ? WHERE id = ?").bind(
        JSON.stringify(merged),
        st.id
      )
    );
  }
  // 淘汰阶段：赛事有小组赛时其跨组对阵跟随模板（纯 single_elim 没有来源，不动）
  if (hasGroup && "group_count" in patch) {
    const elimStage = await env.DB.prepare(
      "SELECT config_json FROM stage WHERE tournament_id = ? AND kind = 'elim'"
    )
      .bind(tid)
      .first<{ config_json: string | null }>();
    const elimCfg = (JSON.parse(elimStage?.config_json || "{}") ?? {}) as Record<string, unknown>;
    const src = (elimCfg.source ?? {}) as Record<string, unknown>;
    stmts.push(
      env.DB.prepare(
        "UPDATE stage SET config_json = ? WHERE tournament_id = ? AND kind = 'elim'"
      ).bind(
        JSON.stringify({
          ...elimCfg,
          source: {
            ...src,
            cross: defaultCrossTemplate(
              Number(patch.group_count),
              Number(patch.qualify_per_group ?? 2)
            ),
          },
        }),
        tid
      )
    );
  }
  // 组数变化时重建小组行（分组关系一并清空，需重新抽签；该组未开赛场次级联清除）
  if ("group_count" in patch) {
    const groupCount = Number(patch.group_count);
    const oldCount = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM "group" g JOIN stage s ON s.id = g.stage_id
       WHERE s.tournament_id = ? AND s.kind = 'group'`
    )
      .bind(tid)
      .first<{ n: number }>();
    if ((oldCount?.n ?? 0) !== groupCount) {
      const groupStage = await env.DB.prepare(
        "SELECT id FROM stage WHERE tournament_id = ? AND kind = 'group'"
      )
        .bind(tid)
        .first<{ id: number }>();
      if (groupStage) {
        stmts.push(
          env.DB.prepare(
            'UPDATE entry SET group_id = NULL WHERE group_id IN (SELECT id FROM "group" WHERE stage_id = ?)'
          ).bind(groupStage.id)
        );
        stmts.push(
          env.DB.prepare('DELETE FROM "group" WHERE stage_id = ?').bind(groupStage.id)
        );
        for (let i = 0; i < groupCount; i++) {
          stmts.push(
            env.DB.prepare(
              'INSERT INTO "group" (stage_id, name, sort_order) VALUES (?, ?, ?)'
            ).bind(groupStage.id, String.fromCharCode(65 + i), i)
          );
        }
      }
    }
  }
  await env.DB.batch(stmts);
  return true;
}

// 状态机：draft → registering → (draft | running) → archived
app.post("/:id/transition", async (c) => {
  const id = Number(c.req.param("id"));
  const body = await c.req.json<{ to?: string }>().catch(() => null);
  const to = body?.to as Status | undefined;
  const t = await c.env.DB.prepare(
    "SELECT status FROM tournament WHERE id = ?"
  )
    .bind(id)
    .first<{ status: Status }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  if (!to || !ALLOWED[t.status].includes(to)) {
    return c.json({ message: `不能从「${t.status}」切换到「${to ?? "?"}」` }, 400);
  }

  if (to === "archived") {
    // 归档不可逆：快照里冻的是「这些人待过哪些队」，履历还没回填就归档 = 把同步延迟永久写进历史。
    // 这里 fail-closed，等回填覆盖后再归档（409 带缺失人数，前端可提示）。
    const missing = await countUnsyncedPlayers(c.env.DB, id);
    if (missing > 0) {
      return c.json(
        {
          error: "history_incomplete",
          missing,
          message: `还有 ${missing} 名有比赛事件的球员履历未回填，暂不能归档`,
        },
        409
      );
    }
    // batch 前再确认一次状态：并发窗口（别处刚改状态/刚录事件）下宁可重试
    const fresh = await c.env.DB.prepare("SELECT status FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ status: Status }>();
    if (!fresh || fresh.status !== "running") {
      return c.json({ message: "赛事状态已变化，请刷新后重试" }, 409);
    }
    let payload;
    try {
      payload = await buildSnapshot(c.env.DB, id);
    } catch (e) {
      // 快照构建失败不归档，可重试；不能出现「状态已归档但没有快照」
      return c.json(
        { message: `归档快照生成失败：${e instanceof Error ? e.message : String(e)}` },
        500
      );
    }
    // 快照与状态同一次 batch 提交：归档不可逆，不能出现只写一半
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT OR REPLACE INTO tournament_snapshot (tournament_id, payload_json) VALUES (?, ?)"
      ).bind(id, JSON.stringify(payload)),
      c.env.DB.prepare("UPDATE tournament SET status = 'archived' WHERE id = ? AND status = 'running'").bind(id),
    ]);
    // 伤停触发（spec 2026-12-05 §9.1 #18）：归档会改 team.current_season_team_id / 冻结展示队，
    // 所以先在冻结前解析 injuryIds，再冻结赛季末展示队（失败只记日志，不回滚归档），
    // 最后入队 tournament scan；重建与 rebuild=all 都由 scan 收尾，请求内不内联重算。
    let injuryIds: number[] = [];
    let keys: EntityKey[] = [];
    try {
      ({ keys } = await entityKeysForTournament(c.env.DB, id));
      injuryIds = await injuryIdsForEntities(c.env.DB, keys);
    } catch (err) {
      console.warn("injury archive snapshot failed（不阻断归档）", err);
    }
    try {
      await freezeSeasonEndInjuries(c.env.DB, keys);
    } catch (err) {
      console.warn("injury_freeze_failed", err);
    }
    await enqueueTournamentInjuryScan(c.env, {
      tournamentId: id,
      trigger: "tournament_archive",
      actorUserId: c.get("user")?.id ?? null,
      injuryIds,
      readModelQueries: [`rebuild=all&tid=${id}`],
    });
    await enqueueFeedRebuild(c.env, id);
    return c.json({ ok: true });
  }

  if (to === "draft") {
    // 仅 registering → draft：draft 不可公开，先把该赛事的读模型行清掉再改状态。
    // 清行失败就 500 且状态不变——不能留下「状态已回退、公开读还在」的半截。
    try {
      await deleteTournamentReadModels(c.env.DB, id);
    } catch (e) {
      return c.json(
        { message: `读模型清理失败：${e instanceof Error ? e.message : String(e)}` },
        500
      );
    }
  }

  await c.env.DB.prepare("UPDATE tournament SET status = ? WHERE id = ?")
    .bind(to, id)
    .run();
  // 发布即入队重建读模型：registering/running 都是公开可见状态，
  // 由 JobRunnerDO 在后台把 D1 行写出来，请求路径不直调 DO（Free CPU 预算）。
  // 入队失败只记日志，不影响状态切换；前端仍有 503 重试兜底。
  if (to === "registering" || to === "running") {
    await enqueueReadModelRebuildSafe(c.env, `rebuild=all&tid=${id}`);
  }
  // draft 转回后增量重建会按新状态生成空段并刷新 feed/0；其余目标状态同样刷新分段
  await enqueueFeedRebuild(c.env, id);
  return c.json({ ok: true });
});

app.delete("/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const t = await c.env.DB.prepare(
    "SELECT status FROM tournament WHERE id = ?"
  )
    .bind(id)
    .first<{ status: Status }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  if (t.status === "running" || t.status === "archived") {
    return c.json({ message: "进行中或已归档的赛事不能删除，只能归档保留" }, 409);
  }
  // 删除前快照伤停 id：赛事/报名/场次删完后 scan 已解析不出实体，显式 ids 是最后的兜底。
  // 快照失败只记日志，不能挡住删除。
  const injuryIds = await snapshotTournamentInjuries(c.env.DB, id);
  // 读模型行必须在删赛事之前清：战报行靠 match 子查询定位，级联删完就找不到了。
  // 清行失败不删赛事——半删会留下孤儿读模型。
  try {
    await deleteTournamentReadModels(c.env.DB, id);
  } catch (e) {
    return c.json(
      { message: `读模型清理失败：${e instanceof Error ? e.message : String(e)}` },
      500
    );
  }
  await c.env.DB.prepare("DELETE FROM tournament WHERE id = ?").bind(id).run();
  // 入队在删除之后：scan 现解析为空，只按快照 ids 收尾并重建 all（失败不影响已完成的删除）。
  await enqueueTournamentInjuryScan(c.env, {
    tournamentId: id,
    trigger: "tournament_archive",
    actorUserId: c.get("user")?.id ?? null,
    injuryIds,
    readModelQueries: [`rebuild=all&tid=${id}`],
  });
  // 赛事已删：增量重建会把该赛事分段替换为空并从 feed/0 消失
  await enqueueFeedRebuild(c.env, id);
  return c.json({ ok: true });
});

// ---------- 报名 ----------

// 首阶段名册行：与 entry 写入放在同一个 batch，避免「有报名、无名册」的中间态。
// ?1 = tournamentId、?2 = teamId。首阶段按「同赛事没有更早阶段」判定，不写死
// sort_order = 1（未开打的阶段可被删除且删除时不重排 sort_order）。
const INITIAL_ROSTER_SQL = `INSERT OR IGNORE INTO stage_entry (tournament_id, stage_id, entry_id, group_id, entry_source, seed, status)
       SELECT e.tournament_id, s.id, e.id,
              (SELECT g.id FROM "group" g WHERE g.stage_id = s.id AND g.id = e.group_id),
              'initial', e.seed, 'active'
       FROM entry e
       JOIN stage s ON s.tournament_id = e.tournament_id
       WHERE e.tournament_id = ?1 AND e.team_id = ?2
         AND NOT EXISTS (
           SELECT 1 FROM stage s2
           WHERE s2.tournament_id = s.tournament_id AND s2.sort_order < s.sort_order
         )`;

async function guardRegistration(env: Bindings, id: number) {
  const t = await env.DB.prepare(
    "SELECT status FROM tournament WHERE id = ?"
  )
    .bind(id)
    .first<{ status: Status }>();
  if (!t) return { error: "赛事不存在", status: 404 as const };
  if (t.status !== "draft" && t.status !== "registering") {
    return { error: "开赛后不能改动报名名单", status: 409 as const };
  }
  return null;
}

// 单队报名
app.post("/:id/entries", async (c) => {
  const id = Number(c.req.param("id"));
  const guard = await guardRegistration(c.env, id);
  if (guard) return c.json({ message: guard.error }, guard.status);

  const body = await c.req.json<{ teamId?: number }>().catch(() => null);
  const teamId = Number(body?.teamId);
  if (!teamId) return c.json({ message: "请选择球队" }, 400);
  const team = await c.env.DB.prepare("SELECT id FROM team WHERE id = ?")
    .bind(teamId)
    .first();
  if (!team) return c.json({ message: "球队不存在" }, 404);

  const dup = await c.env.DB.prepare(
    "SELECT id FROM entry WHERE tournament_id = ? AND team_id = ?"
  )
    .bind(id, teamId)
    .first();
  if (dup) return c.json({ message: "该球队已在本赛事中" }, 409);

  const seedRow = await c.env.DB.prepare(
    "SELECT COALESCE(MAX(seed), 0) + 1 AS next FROM entry WHERE tournament_id = ?"
  )
    .bind(id)
    .first<{ next: number }>();
  // 报名与首阶段名册写在同一 batch：后一条 INSERT ... SELECT 能看到前一条插入的 entry，
  // 任一条失败整批回滚，不会留下「有报名、无名册」的中间态。
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO entry (tournament_id, team_id, seed) VALUES (?, ?, ?)"
    ).bind(id, teamId, seedRow!.next),
    c.env.DB.prepare(INITIAL_ROSTER_SQL).bind(id, teamId),
  ]);
  await enqueueReadModelRebuildSafe(c.env, `rebuild=toplists,stats&tid=${id}`);
  return c.json({ ok: true }, 201);
});

// 批量报名（v5.0.0）：每行「游戏球队 ID 队名」。
// 队号是真身（= 本仓 team.id = 俱乐部平台 clubs.id），球队库里没有这个 ID 就按它建队
// 并推给俱乐部平台建档；库里已有该 ID 时以库里的队名为准（行里的名字只用于新建）。
app.post("/:id/entries/bulk", async (c) => {
  const id = Number(c.req.param("id"));
  const guard = await guardRegistration(c.env, id);
  if (guard) return c.json({ message: guard.error }, guard.status);

  const body = await c.req.json<{ lines?: unknown }>().catch(() => null);
  const lines = (Array.isArray(body?.lines) ? body.lines.map((l) => String(l).trim()) : []).filter(Boolean);
  if (lines.length === 0) return c.json({ message: "没有可用的行" }, 400);
  if (lines.length > BULK_MAX) return c.json({ message: `一次最多报名 ${BULK_MAX} 支球队` }, 400);

  const skipped: { line: number; reason: string }[] = [];
  const parsed: { id: number; name: string; line: number }[] = [];
  const seenId = new Set<number>();
  const seenName = new Set<string>();
  lines.forEach((line, i) => {
    const n = i + 1;
    const p = parseBulkLine(line);
    if ("error" in p) return void skipped.push({ line: n, reason: p.error });
    if (seenId.has(p.id)) return void skipped.push({ line: n, reason: `本批内 ID #${p.id} 重复` });
    if (seenName.has(p.name)) return void skipped.push({ line: n, reason: `本批内队名「${p.name}」重复` });
    seenId.add(p.id);
    seenName.add(p.name);
    parsed.push({ ...p, line: n });
  });

  const ids = parsed.map((p) => p.id);
  const known = ids.length
    ? (await c.env.DB.prepare(`SELECT id, name FROM team WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<{ id: number; name: string }>()).results
    : [];
  const knownById = new Map(known.map((r) => [r.id, r.name]));

  // 行里的名字与库里不一致：登记照做，但回报出来（改名不联动，别让人以为改掉了）
  const nameMismatch = parsed
    .filter((p) => knownById.has(p.id) && knownById.get(p.id) !== p.name)
    .map((p) => ({ id: p.id, name: knownById.get(p.id)!, input: p.name }));

  // 待建的队：先排掉队名已被别的球队占用的行，否则整批 batch 会因唯一约束一起失败
  const candidates = parsed.filter((p) => !knownById.has(p.id));
  const candNames = candidates.map((p) => p.name);
  const takenNameRows = candNames.length
    ? (await c.env.DB.prepare(`SELECT name FROM team WHERE org_id = 1 AND name IN (${candNames.map(() => "?").join(",")})`).bind(...candNames).all<{ name: string }>()).results
    : [];
  const takenNames = new Set(takenNameRows.map((r) => r.name));
  const toCreate = candidates.filter((p) => {
    if (takenNames.has(p.name)) return void skipped.push({ line: p.line, reason: `队名「${p.name}」已属于另一支球队` }), false;
    return true;
  });

  const createdBy = c.get("user")!.id;
  if (toCreate.length > 0) {
    await c.env.DB.batch(
      toCreate.map((p) =>
        c.env.DB.prepare("INSERT INTO team (id, org_id, name, created_by) VALUES (?, 1, ?, ?)").bind(p.id, p.name, createdBy),
      ),
    );
  }

  const seeded = await c.env.DB.prepare(
    "SELECT team_id FROM entry WHERE tournament_id = ?"
  )
    .bind(id)
    .all<{ team_id: number }>();
  const entered = new Set(seeded.results.map((r) => r.team_id));

  const seedRow = await c.env.DB.prepare(
    "SELECT COALESCE(MAX(seed), 0) AS max FROM entry WHERE tournament_id = ?"
  )
    .bind(id)
    .first<{ max: number }>();
  let seed = seedRow!.max;

  const entryStmts: D1PreparedStatement[] = [];
  const created: number[] = [];
  for (const p of parsed) {
    if (entered.has(p.id)) continue;
    if (!knownById.has(p.id) && !toCreate.some((t) => t.id === p.id)) continue; // 队没建成，报名也跳过
    seed += 1;
    entryStmts.push(
      c.env.DB.prepare("INSERT INTO entry (tournament_id, team_id, seed) VALUES (?, ?, ?)").bind(id, p.id, seed),
    );
    // 名册写入与 entry 同批：任一条失败整批回滚，重试不会再留下「有报名、无名册」的赛事。
    entryStmts.push(c.env.DB.prepare(INITIAL_ROSTER_SQL).bind(id, p.id));
    created.push(p.id);
  }
  if (entryStmts.length > 0) await c.env.DB.batch(entryStmts);
  if (created.length > 0) {
    await enqueueReadModelRebuildSafe(c.env, `rebuild=toplists,stats&tid=${id}`);
  }

  // 新建的队推给俱乐部平台建档（并行；失败只回报，不回滚已建的队与报名）
  const pushed = await Promise.all(
    toCreate.map(async (p) => ({
      id: p.id,
      error: pushError(await pushTeamToClub(c.env, { id: p.id, name: p.name, operator: createdBy })),
    })),
  );

  skipped.sort((a, b) => a.line - b.line);
  return c.json(
    {
      createdEntries: created.length,
      createdTeams: toCreate.length,
      skippedAlready: parsed.filter((p) => entered.has(p.id)).map((p) => p.id),
      skipped,
      nameMismatch,
      clubSyncFailed: pushed.filter((x) => x.error !== null).map((x) => ({ id: x.id, message: x.error })),
    },
    201,
  );
});

// 移除报名（有比赛引用则拒绝）
app.delete("/:id/entries/:entryId", async (c) => {
  const id = Number(c.req.param("id"));
  const entryId = Number(c.req.param("entryId"));
  const guard = await guardRegistration(c.env, id);
  if (guard) return c.json({ message: guard.error }, guard.status);

  const ref = await c.env.DB.prepare(
    "SELECT id FROM match WHERE home_entry_id = ? OR away_entry_id = ? LIMIT 1"
  )
    .bind(entryId, entryId)
    .first();
  if (ref) {
    return c.json({ message: "该球队已有比赛记录，不能移除" }, 409);
  }
  const removed = await c.env.DB.prepare("DELETE FROM entry WHERE id = ? AND tournament_id = ?")
    .bind(entryId, id)
    .run();
  if ((removed.meta.changes ?? 0) > 0) {
    await enqueueReadModelRebuildSafe(c.env, `rebuild=toplists,stats&tid=${id}`);
  }
  return c.json({ ok: true });
});

// 扣分（仅超管）：一条扣分只作用于指定阶段（stageId = null → 全赛事所有积分阶段）。
// 整表替换语义：body.items 就是这支队的全部扣分记录（[] = 清空），同一阶段允许多条。
// 同一赛事可以有多支队各自扣分，互不影响；改完只重算「命中阶段及其下游」。
const MAX_DEDUCTIONS = 20;

// 扣分的重算范围 = affected 的并集；而 rebuild_pending 一行只记一个阶段，所以取
// affected 里最靠前的积分阶段——链重算的覆盖面（该阶段及其下游）正好等于这个并集。
// affected 带 null（全赛事语义）时落到本赛事最早的积分阶段，链重算即全量。
async function resolveRebuildMarkStage(
  db: D1Database,
  tournamentId: number,
  affected: (number | null)[]
): Promise<number | null> {
  if (affected.some((x) => x == null)) {
    const first = await db
      .prepare(
        "SELECT id FROM stage WHERE tournament_id = ? AND kind NOT IN ('elim', 'qualifier') ORDER BY sort_order, id LIMIT 1"
      )
      .bind(tournamentId)
      .first<{ id: number }>();
    return first?.id ?? null;
  }
  const ids = affected.filter((x): x is number => x != null);
  if (ids.length === 0) return null; // 没有任何阶段受影响：不重算、不标记
  const row = await db
    .prepare(
      `SELECT id FROM stage WHERE id IN (${ids.map(() => "?").join(",")})
       ORDER BY sort_order, id LIMIT 1`
    )
    .bind(...ids)
    .first<{ id: number }>();
  return row?.id ?? null;
}

app.patch(
  "/:id/entries/:entryId/deduction",
  requireSuperadmin,
  async (c) => {
    const id = Number(c.req.param("id"));
    const entryId = Number(c.req.param("entryId"));
    const body = await c.req.json<{ items?: unknown }>().catch(() => null);
    if (!Array.isArray(body?.items)) {
      return c.json({ message: "扣分要按记录整表提交（items: [{ points, stageId }]）" }, 400);
    }
    if (body.items.length > MAX_DEDUCTIONS) {
      return c.json({ message: `单支队最多 ${MAX_DEDUCTIONS} 条扣分记录` }, 400);
    }
    const items: { points: number; stageId: number | null }[] = [];
    for (const raw of body.items) {
      const it = (raw ?? {}) as { points?: unknown; stageId?: unknown };
      const points = Number(it.points);
      if (!Number.isInteger(points) || points < 1 || points > 999) {
        return c.json({ message: "扣分必须是 1 到 999 之间的整数（清掉直接删这条记录）" }, 400);
      }
      let stageId: number | null = null;
      if (it.stageId != null) {
        const sid = Number(it.stageId);
        if (!Number.isInteger(sid)) return c.json({ message: "扣分生效阶段不合法" }, 400);
        stageId = sid;
      }
      items.push({ points, stageId });
    }
    const entry = await c.env.DB.prepare(
      "SELECT id FROM entry WHERE id = ? AND tournament_id = ?"
    )
      .bind(entryId, id)
      .first();
    if (!entry) return c.json({ message: "报名不存在" }, 404);

    const stageIds = [...new Set(items.map((it) => it.stageId))].filter(
      (x): x is number => x != null
    );
    if (stageIds.length > 0) {
      const found = await c.env.DB.prepare(
        `SELECT id FROM stage WHERE tournament_id = ? AND kind NOT IN ('elim', 'qualifier')
           AND id IN (${stageIds.map(() => "?").join(",")})`
      )
        .bind(id, ...stageIds)
        .all<{ id: number }>();
      if ((found.results ?? []).length !== stageIds.length) {
        return c.json({ message: "扣分生效阶段必须是本赛事的积分阶段（淘汰赛/资格赛没有积分榜）" }, 400);
      }
    }

    // 旧记录也要参与重算：把某阶段的扣分删掉，那张榜得跟着回涨
    const old = await c.env.DB.prepare(
      "SELECT DISTINCT stage_id FROM points_deduction WHERE entry_id = ?"
    )
      .bind(entryId)
      .all<{ stage_id: number | null }>();
    const affected: (number | null)[] = [
      ...(old.results ?? []).map((r) => r.stage_id),
      ...items.map((it) => it.stageId),
    ];

    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare("DELETE FROM points_deduction WHERE entry_id = ?").bind(entryId),
      ...items.map((it) =>
        c.env.DB.prepare(
          "INSERT INTO points_deduction (entry_id, stage_id, points) VALUES (?, ?, ?)"
        ).bind(entryId, it.stageId, it.points)
      ),
    ];
    // v5.8.0：写入与「该阶段欠一次重算」的标记同批提交，重算失败由自愈守卫兜底。
    // 标记阶段取 affected 里最靠前的积分阶段：链重算的覆盖面与 affected 一致；
    // affected 带 null（全赛事语义）时落到本赛事最早积分阶段，链重算即全量。
    const markStage = await resolveRebuildMarkStage(c.env.DB, id, affected);
    if (markStage === null) {
      // 没有可重算的积分阶段（affected 空，或本赛事没有积分阶段）：照旧只落扣分写入
      await c.env.DB.batch(stmts);
      await enqueueFeedRebuild(c.env, id);
      return c.json({ ok: true });
    }
    await runStageRebuildGuard(
      c.env.DB,
      { stageId: markStage, tournamentId: id, source: "deduction" },
      stmts
    );
    await enqueueFeedRebuild(c.env, id);
    return c.json({ ok: true });
  }
);

// ---------- 榜单与数据统计（复用公开计算；草稿赛事管理端也要能看） ----------
app.get(
  "/:id/toplists",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ id: number }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    return c.json(await buildToplistsWithSuspension(c.env.DB, id));
  }
);

// 伤停动态（榜单 tab 板块）：与公开端同口径，草稿赛事管理端也要能看
app.get(
  "/:id/injuries",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ id: number }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    return c.json({ groups: await listTournamentActiveInjuries(c.env.DB, id) });
  }
);

// ---------- 比赛 tab 的按队数据（v5.0.3） ----------
// 前端原来逐队打 `?teamId=` / `teams/:id`：12~20 队的赛事就是 12~20 次请求（每次一轮往返）。
// 这两个端点一次给齐全部参赛队、按 team_id 分组；行读与逐队调用相当（名单反而更省，
// 少了每队一次的 team 行读取），省下来的是请求数与往返。
// 排序表达式与单队名单逐字一致（都来自 lib/squad），避免优化器静默不用履历索引。
export const TOURNAMENT_TEAM_PLAYERS_SQL = TOURNAMENT_SQUAD_PLAYERS_SQL;

app.get("/:id/team-players", async (c) => {
  const id = Number(c.req.param("id"));
  const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
    .bind(id)
    .first<{ id: number }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  const rows = await c.env.DB.prepare(TOURNAMENT_TEAM_PLAYERS_SQL)
    .bind(id)
    .all<{ id: number; team_id: number; name: string; number: string | null }>();
  const playersByTeam: Record<string, PlayerDTO[]> = {};
  for (const r of rows.results ?? []) {
    (playersByTeam[r.team_id] ??= []).push({ id: r.id, name: r.name, number: r.number });
  }
  return c.json({ playersByTeam });
});

app.get("/:id/team-injuries", async (c) => {
  const id = Number(c.req.param("id"));
  const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
    .bind(id)
    .first<{ id: number }>();
  if (!t) return c.json({ message: "赛事不存在" }, 404);
  return c.json({
    injuriesByTeam: Object.fromEntries(await listTournamentTeamInjuries(c.env.DB, id)),
  });
});

// ---------- 停赛规则 ----------
// GET /:id/suspensions：配置 + 每球员停赛/黄牌累积状态（纯派生实时计算）
app.get(
  "/:id/suspensions",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ id: number }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    const config = await getSuspensionConfig(c.env.DB, id);
    const players = await computeSuspensions(c.env.DB, id, config);
    return c.json({ config, players });
  }
);

// PUT /:id/suspensions：存停赛参数（yellowResetAt 只能由 reset-yellows 写，此处保留原值）
app.put(
  "/:id/suspensions",
  async (c) => {
    const id = Number(c.req.param("id"));
    const body = await c.req.json().catch(() => null);
    const norm = normalizeSuspensionInput(body);
    if (!norm) return c.json({ message: "停赛场数与黄牌阈值须为 0-10 的整数" }, 400);
    const row = await c.env.DB.prepare("SELECT config_json FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ config_json: string | null }>();
    if (!row) return c.json({ message: "赛事不存在" }, 404);
    let cfg: Record<string, unknown> = {};
    try {
      cfg = (JSON.parse(row.config_json || "{}") ?? {}) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
    const prev = (cfg.suspension ?? {}) as Partial<SuspensionConfig>;
    const next: SuspensionConfig = {
      ...norm,
      yellowResetAt: typeof prev.yellowResetAt === "string" ? prev.yellowResetAt : null,
    };
    cfg.suspension = next;
    const upd = await c.env.DB.prepare("UPDATE tournament SET config_json = ? WHERE id = ?")
      .bind(JSON.stringify(cfg), id)
      .run();
    // toplists body 嵌 suspended：停赛参数变更后必须重建
    if ((upd.meta.changes ?? 0) > 0) {
      await enqueueReadModelRebuildSafe(c.env, `rebuild=toplists&tid=${id}`);
      await enqueueFeedRebuild(c.env, id);
    }
    return c.json({ ok: true, config: next });
  }
);

// POST /:id/suspensions/reset-yellows：手动清零黄牌累积——记时间戳锚点，
// 锚点后的黄牌重新计数；已触发的停赛继续执行
app.post(
  "/:id/suspensions/reset-yellows",
  async (c) => {
    const id = Number(c.req.param("id"));
    const row = await c.env.DB.prepare("SELECT config_json FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ config_json: string | null }>();
    if (!row) return c.json({ message: "赛事不存在" }, 404);
    let cfg: Record<string, unknown> = {};
    try {
      cfg = (JSON.parse(row.config_json || "{}") ?? {}) as Record<string, unknown>;
    } catch {
      cfg = {};
    }
    const prev = { ...{ redBan: 2, red2yBan: 1, yellowThreshold: 3 }, ...(cfg.suspension ?? {}) } as SuspensionConfig;
    // 保留毫秒：与 match_event.created_at（毫秒精度）做字典序比较，截秒会同秒内误判先后
    const now = new Date().toISOString();
    cfg.suspension = { ...prev, yellowResetAt: now };
    const upd = await c.env.DB.prepare("UPDATE tournament SET config_json = ? WHERE id = ?")
      .bind(JSON.stringify(cfg), id)
      .run();
    // 黄牌锚点变化会改变 suspended 判定：toplists 必须重建
    if ((upd.meta.changes ?? 0) > 0) {
      await enqueueReadModelRebuildSafe(c.env, `rebuild=toplists&tid=${id}`);
      await enqueueFeedRebuild(c.env, id);
    }
    return c.json({ ok: true, yellowResetAt: now });
  }
);

// GET /:id/audit?matchId=：比赛域审计留痕（开赛/终场/改判/弃权/事件增删），倒序最多 100 条；
// 传 matchId 只看单场（争议场核查的主要用法），不传看整届
app.get(
  "/:id/audit",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ id: number }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    const matchId = Number(c.req.query("matchId")) || null;
    const rows = await c.env.DB.prepare(
      `SELECT a.id, a.action, a.target_id, a.detail_json, a.created_at, u.name AS actor_name
       FROM audit_log a
       JOIN match m ON m.id = a.target_id
       JOIN stage s ON s.id = m.stage_id
       LEFT JOIN user u ON u.id = a.actor_user_id
       WHERE a.target_type = 'match' AND s.tournament_id = ? ${matchId ? "AND a.target_id = ?" : ""}
       ORDER BY a.id DESC
       LIMIT 100`
    )
      .bind(...(matchId ? [id, matchId] : [id]))
      .all<{
        id: number; action: string; target_id: number; detail_json: string | null;
        created_at: string; actor_name: string | null;
      }>();
    const entries = (rows.results ?? []).map((r) => ({
      id: r.id,
      action: r.action,
      targetMatchId: r.target_id,
      actorName: r.actor_name,
      detailJson: r.detail_json,
      createdAt: r.created_at,
    }));
    return c.json({ entries });
  }
);

app.get(
  "/:id/stats",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT id FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ id: number }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    return c.json(await buildStats(c.env.DB, id));
  }
);

// 上传赛事封面：png/jpg/webp ≤1MB；key 版本化，旧对象删除
app.put(
  "/:id/cover",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT cover_key FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ cover_key: string | null }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    const res = await saveImage(c, "tournament", id);
    if (!res.ok) return c.json({ message: res.message }, res.status);
    await c.env.DB.prepare("UPDATE tournament SET cover_key = ? WHERE id = ?").bind(res.key, id).run();
    await deleteImage(c, t.cover_key);
    await enqueueFeedRebuild(c.env, id);
    return c.json({ coverUrl: mediaUrl(res.key) });
  }
);

// 删除封面：清掉自定义图后回到默认模板（按当前赛事名重新生成）
app.delete(
  "/:id/cover",
  async (c) => {
    const id = Number(c.req.param("id"));
    const t = await c.env.DB.prepare("SELECT cover_key, name FROM tournament WHERE id = ?")
      .bind(id)
      .first<{ cover_key: string | null; name: string }>();
    if (!t) return c.json({ message: "赛事不存在" }, 404);
    await c.env.DB.prepare("UPDATE tournament SET cover_key = NULL WHERE id = ?").bind(id).run();
    await deleteImage(c, t.cover_key);
    let coverUrl: string | null = null;
    try {
      const key = await putDefaultCover(c.env, id, t.name);
      await c.env.DB.prepare("UPDATE tournament SET cover_key = ? WHERE id = ?").bind(key, id).run();
      coverUrl = mediaUrl(key);
    } catch {}
    await enqueueFeedRebuild(c.env, id);
    return c.json({ ok: true, coverUrl });
  }
);

export default app;
