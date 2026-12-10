// 0039 §4：stage_round_window 读取路径钉板。
//   - DAO（getStageRoundWindowMap / getWindowStageIds / listStageRoundWindows）对 S9 的形状；
//   - segmentIdForMatch 走映射后：S9 233 场全部拿到窗口，映射不到是 hard violation 而不是 500；
//   - GET /seasons/:id/schedule 返回 stageRoundWindows；
//   - 旧窗口接口（list / drill / 单场改期 409）在映射口径下保持兼容；
//   - 评审修复钉板：stage 整体无映射行/整季零映射时场次必须仍进总览并逐场 hard（不能静默消失），
//     commit 闸门拦得住空候选；0039 迁移没跑（缺表）时路由回 503 指引而不是 500。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  getStageRoundWindowMap,
  getWindowStageIds,
  listStageRoundWindows,
  stageRoundKey,
} from "../worker/lib/kickoffSeason";
import { poolRows, stageWindowMappingSql } from "../worker/lib/kickoffCalendar";
import { applyMigrations, createTestD1, sqlAll, sqlGet } from "./d1";
import { call, post, routeEnvOf } from "./kickoff-season.fixtures";
import { S9_MATCHES, seedS9 } from "./s9Schedule.fixtures";

function s9Db() {
  const sqlite = new DatabaseSync(":memory:");
  seedS9(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
}

function s9Env() {
  const sqlite = new DatabaseSync(":memory:");
  seedS9(sqlite);
  return { sqlite, env: routeEnvOf(sqlite), db: createTestD1(sqlite) };
}

type StageRoundWindowDto = {
  stageId: number;
  stageRound: number;
  leg: number;
  windowId: number;
  displayRound: number | null;
};

type ScheduleOverview = {
  counts: { segments: number; matches: number; scheduled: number; unmatched: number };
  stageRoundWindows: StageRoundWindowDto[];
  unmatchedMatchIds: number[];
  violations: Array<{ matchId: number; level: string; reason: string }>;
};

describe("0039 §4 映射读取", () => {
  it("getStageRoundWindowMap：58 行，S9 233 场 (stage, round, leg) 全部命中", async () => {
    const { db } = s9Db();
    const map = await getStageRoundWindowMap(db, 1);
    expect(map.size).toBe(58);
    // 抽查各赛事的关键行
    expect(map.get(stageRoundKey(1, 22, 0))).toBe(22);
    expect(map.get(stageRoundKey(2, 14, 0))).toBe(36);
    expect(map.get(stageRoundKey(3, 1, 0))).toBe(37);
    expect(map.get(stageRoundKey(4, 6, 0))).toBe(42);
    expect(map.get(stageRoundKey(5, 1, 1))).toBe(43);
    expect(map.get(stageRoundKey(5, 1, 2))).toBe(44);
    expect(map.get(stageRoundKey(6, 3, 0))).toBe(47);
    expect(map.get(stageRoundKey(7, 1, 1))).toBe(48);
    expect(map.get(stageRoundKey(7, 2, 2))).toBe(51);
    expect(map.get(stageRoundKey(7, 3, 0))).toBe(52);
    // 233 场的组合逐个查表：一场都不许落到映射外
    const missing = S9_MATCHES.filter((m) => !map.has(stageRoundKey(m.stageId, m.round, m.leg)));
    expect(missing).toEqual([]);
  });

  it("getWindowStageIds：决赛阶段窗口同挂 stage3/4，附加赛只挂 stage5", async () => {
    const { db } = s9Db();
    for (let id = 37; id <= 42; id += 1) {
      expect(await getWindowStageIds(db, id)).toEqual([3, 4]);
    }
    expect(await getWindowStageIds(db, 1)).toEqual([1]);
    expect(await getWindowStageIds(db, 36)).toEqual([2]);
    expect(await getWindowStageIds(db, 43)).toEqual([5]);
    expect(await getWindowStageIds(db, 45)).toEqual([6]);
    expect(await getWindowStageIds(db, 48)).toEqual([7]);
  });

  it("GET /seasons/1/schedule：stageRoundWindows 58 行，次级决赛阶段 display 15..20，附加赛 display 留空", async () => {
    const { env } = s9Env();
    const res = await call(env, "/api/admin/seasons/1/schedule");
    expect(res.status).toBe(200);
    const body = (await res.json()) as ScheduleOverview;

    expect(body.counts).toMatchObject({ segments: 52, matches: 233, scheduled: 0, unmatched: 0 });
    expect(body.violations).toEqual([]);
    expect(body.unmatchedMatchIds).toEqual([]);

    const rows = body.stageRoundWindows;
    expect(rows).toHaveLength(58);
    const byKey = new Map(rows.map((r) => [`${r.stageId}:${r.stageRound}:${r.leg}`, r]));
    // stage3/4：同挂 37..42 六个窗口，display_round 表达成 15..20
    for (let r = 1; r <= 6; r += 1) {
      expect(byKey.get(`3:${r}:0`)).toMatchObject({ windowId: 36 + r, displayRound: r + 14 });
      expect(byKey.get(`4:${r}:0`)).toMatchObject({ windowId: 36 + r, displayRound: r + 14 });
    }
    // stage5：两腿挂 43/44（窗口 round=0），display 留空
    expect(byKey.get("5:1:1")).toMatchObject({ windowId: 43, displayRound: null });
    expect(byKey.get("5:1:2")).toMatchObject({ windowId: 44, displayRound: null });
    // stage7：五个 (round, leg) 组合各挂一窗
    expect(byKey.get("7:1:1")).toMatchObject({ windowId: 48, displayRound: 1 });
    expect(byKey.get("7:1:2")).toMatchObject({ windowId: 49, displayRound: 1 });
    expect(byKey.get("7:2:1")).toMatchObject({ windowId: 50, displayRound: 2 });
    expect(byKey.get("7:2:2")).toMatchObject({ windowId: 51, displayRound: 2 });
    expect(byKey.get("7:3:0")).toMatchObject({ windowId: 52, displayRound: 3 });
  });

  it("映射不到窗口：未排/已排都是 hard violation（不是 500），单场改期 409", async () => {
    const { env, sqlite } = s9Env();
    // stage1 里塞两场 round=99（无映射）：900 未排、901 已排
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, leg) VALUES (900, 1, 99, 1, NULL), (901, 1, 99, 2, NULL)"
      )
      .run();
    sqlite
      .prepare("UPDATE match SET kickoff_week = 5, kickoff_day = 6, kickoff_time = '20:00' WHERE id = 901")
      .run();

    const res = await call(env, "/api/admin/seasons/1/schedule");
    expect(res.status).toBe(200);
    const body = (await res.json()) as ScheduleOverview;
    const unmapped = body.violations.filter((v) => v.reason === "该场次没有窗口映射");
    // 已排的 901 从 placements 报、未排的 900 从 matches 补，各一条不重复
    expect(unmapped).toEqual([
      { matchId: 901, level: "hard", reason: "该场次没有窗口映射" },
      { matchId: 900, level: "hard", reason: "该场次没有窗口映射" },
    ]);
    expect(body.unmatchedMatchIds).toContain(901);
    expect(body.counts.matches).toBe(235);

    // PATCH 901（有时刻的场次改期）：窗口扫描查不到映射 → 409，不能 500
    const patch = await call(env, "/api/admin/tournaments/1/matches/901/kickoff", {
      method: "PATCH",
      body: JSON.stringify({ week: 5, day: 6, time: "20:00" }),
    });
    expect(patch.status).toBe(409);
    expect(((await patch.json()) as { message: string }).message).toBe("该场次没有排期窗口");
  });

  it("stage3/4 共享窗口有真实比赛：总览/下钻/赛季 commit 都走映射", async () => {
    const { env, sqlite } = s9Env();
    // seedS9 不带 time_pool；本用例需要真的跑一次 preview，补默认池子。
    const insPool = sqlite.prepare(
      "INSERT INTO time_pool (season_id, phase, competition, day, slots) VALUES (1, ?, ?, ?, ?)"
    );
    for (const row of poolRows()) insPool.run(row.phase, row.competition, row.day, JSON.stringify(row.slots));
    // stage3/4 各两场，共用窗口 37。给它们真实主客队，避免被当成“对手未定”跳过。
    const insTeam = sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (?, 1, ?)");
    const insEntry = sqlite.prepare(
      "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 2, ?, ?)"
    );
    for (let i = 1; i <= 8; i += 1) {
      insTeam.run(100 + i, `共享窗口队${i}`);
      insEntry.run(200 + i, 100 + i, i);
    }
    const insMatch = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id) VALUES (?, ?, 1, ?, ?, ?)"
    );
    insMatch.run(300, 3, 1, 201, 202);
    insMatch.run(301, 3, 2, 203, 204);
    insMatch.run(302, 4, 1, 205, 206);
    insMatch.run(303, 4, 2, 207, 208);

    const overview = (await (await call(env, "/api/admin/seasons/1/schedule")).json()) as ScheduleOverview;
    expect(overview.counts.matches).toBe(237);
    expect(overview.violations.filter((v) => v.reason === "该场次没有窗口映射")).toEqual([]);

    const drill = await call(env, "/api/admin/tournaments/2/windows/37/schedule");
    expect(drill.status).toBe(200);
    const plan = (await drill.json()) as { matches: Array<{ matchId: number }> };
    expect(plan.matches.map((m) => m.matchId).sort((a, b) => a - b)).toEqual([300, 301, 302, 303]);

    const previewRes = await post(env, "/api/admin/seasons/1/schedule/preview");
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as {
      candidates: Array<{
        key: string;
        hash: string;
        assignments: Array<{ matchId: number }>;
      }>;
    };
    const candidate = preview.candidates[0]!;
    const sharedIds = new Set([300, 301, 302, 303]);
    expect(candidate.assignments.filter((a) => sharedIds.has(a.matchId))).toHaveLength(4);

    const commit = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: candidate.key,
      hash: candidate.hash,
    });
    expect(commit.status).toBe(200);
  });

  it("旧窗口接口兼容：清单/下钻在映射口径下照常出数；清单逐窗带 stageRoundMapping", async () => {
    const { env } = s9Env();

    // 顶级：22 窗，每窗 6 场；映射行 displayRound=round
    const topList = ((await (await call(env, "/api/admin/tournaments/1/windows")).json()) as {
      windows: Array<{ id: number; matchCount: number; stageRoundMapping?: { displayRound: number | null } }>;
    }).windows;
    expect(topList).toHaveLength(22);
    for (const w of topList) expect(w.matchCount).toBe(6);
    expect(topList[0]!.stageRoundMapping).toEqual({ displayRound: 1 });
    expect(topList[21]!.stageRoundMapping).toEqual({ displayRound: 22 });

    // 次级：22 窗（14 预赛 + 6 决赛阶段 + 2 附加赛）；决赛阶段窗口目前没比赛
    const subList = ((await (await call(env, "/api/admin/tournaments/2/windows")).json()) as {
      windows: Array<{ id: number; matchCount: number; stageRoundMapping?: { displayRound: number | null } }>;
    }).windows;
    expect(subList).toHaveLength(22);
    const byId = new Map(subList.map((w) => [w.id, w]));
    for (let id = 23; id <= 36; id += 1) expect(byId.get(id)!.matchCount).toBe(4);
    for (let id = 37; id <= 42; id += 1) expect(byId.get(id)!.matchCount).toBe(0);
    expect(byId.get(43)!.matchCount).toBe(1);
    expect(byId.get(44)!.matchCount).toBe(1);

    // 0039 §4.4：清单逐窗带映射 displayRound——决赛阶段 37→15、42→20（stage3/4 共享，MIN 一致）、
    // 附加赛 43/44 明确 null（前端据此不显示轮次数字）、预赛 23→1
    expect(byId.get(23)!.stageRoundMapping).toEqual({ displayRound: 1 });
    expect(byId.get(37)!.stageRoundMapping).toEqual({ displayRound: 15 });
    expect(byId.get(42)!.stageRoundMapping).toEqual({ displayRound: 20 });
    expect(byId.get(43)!.stageRoundMapping).toEqual({ displayRound: null });
    expect(byId.get(44)!.stageRoundMapping).toEqual({ displayRound: null });

    // 下钻 stage3 的窗口 37：没有场次，仍是正常 200
    const drill = await call(env, "/api/admin/tournaments/2/windows/37/schedule");
    expect(drill.status).toBe(200);
    const plan = (await drill.json()) as { matches: unknown[] };
    expect(plan.matches).toEqual([]);
  });

  it("评审 HIGH：stage 整体没有映射行——场次照常进总览并逐场 hard，不能静默消失", async () => {
    const { env, sqlite } = s9Env();
    // 模拟 stage 重建后映射行被级联删掉：stage6（杯赛小组）一行映射都不剩
    sqlite.exec("DELETE FROM stage_round_window WHERE stage_id = 6");

    const res = await call(env, "/api/admin/seasons/1/schedule");
    expect(res.status).toBe(200);
    const body = (await res.json()) as ScheduleOverview;
    // 30 场一个都不能少：映射表缺 stage6 不代表它的比赛不存在
    expect(body.counts).toMatchObject({ segments: 52, matches: 233, unmatched: 0 });
    const unmapped = body.violations.filter((v) => v.reason === "该场次没有窗口映射");
    expect(unmapped).toHaveLength(30);
    const stage6Ids = new Set(sqlAll<{ id: number }>(sqlite, "SELECT id FROM match WHERE stage_id = 6").map((r) => r.id));
    expect(unmapped.every((v) => stage6Ids.has(v.matchId))).toBe(true);
  });

  it("评审 HIGH：整季零映射——总览 233 条 hard，preview 候选全带硬伤，commit 被闸门拦住", async () => {
    const { env, sqlite } = s9Env();
    sqlite.exec("DELETE FROM stage_round_window");

    const overviewRes = await call(env, "/api/admin/seasons/1/schedule");
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as ScheduleOverview;
    expect(overview.counts).toMatchObject({ matches: 233 });
    expect(overview.violations.filter((v) => v.reason === "该场次没有窗口映射")).toHaveLength(233);

    const preview = await post(env, "/api/admin/seasons/1/schedule/preview");
    expect(preview.status).toBe(200);
    const plan = (await preview.json()) as {
      candidates: Array<{ key: string; hash: string; metrics: { hard: number } }>;
    };
    expect(plan.candidates).toHaveLength(3);
    expect(plan.candidates.every((cd) => cd.metrics.hard === 233)).toBe(true);

    // 同参重跑路径也一样拦：提交 A 候选 → 409 存在硬冲突，一条 revision 都不许落
    const commit = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: "A",
      hash: plan.candidates[0].hash,
    });
    expect(commit.status).toBe(409);
    const err = (await commit.json()) as {
      message: string;
      violations: Array<{ level: string; reason: string }>;
    };
    expect(err.message).toBe("存在硬冲突，不能提交");
    expect(err.violations).toHaveLength(233);
    expect(err.violations.every((v) => v.level === "hard" && v.reason === "该场次没有窗口映射")).toBe(true);
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM schedule_revision").n).toBe(0);
  });
});

describe("0039 迁移未就绪（库停在 0038）", () => {
  it("评审 MEDIUM：缺 stage_round_window 时排期路由回 503 + 修复指引，不是 500", async () => {
    const sqlite = new DatabaseSync(":memory:");
    // 仿 tests/d1.ts 的 applyMigrations，但只跑 < 0039 的文件：stage_round_window 还没建
    const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
    sqlite.exec("PRAGMA foreign_keys = ON");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql") && f < "0039").sort()) {
      sqlite.exec(readFileSync(dir + file, "utf8"));
    }
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
      )
      .run();
    sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)").run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (1, 1, 'S9 | 顶级联赛', 'round_robin', 'running', 1)"
      )
      .run();
    // 至少一个窗口：windows 清单才会走到 loadWindowMatches 的缺表 JOIN
    sqlite
      .prepare(
        "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (10, 1, 1, 'league', 1, NULL, 5, 6, 7)"
      )
      .run();
    const env = routeEnvOf(sqlite);

    const season = await call(env, "/api/admin/seasons/1/schedule");
    expect(season.status).toBe(503);
    const seasonBody = (await season.json()) as { error: string; message: string };
    expect(seasonBody.error).toBe("migration_pending");
    expect(seasonBody.message).toContain("0039_round_window_stage_mapping.sql");

    const windows = await call(env, "/api/admin/tournaments/1/windows");
    expect(windows.status).toBe(503);
    expect(((await windows.json()) as { error: string }).error).toBe("migration_pending");
  });
});

// 0046：资格赛窗口由阶段创建时映射（不在 CSV 赛历里），按 round/leg 直出，
// 与 league 的 round 偏移、elim 的 stage_round=1 都不同。
describe("stageWindowMappingSql · qualifier", () => {
  it("只取 qualifier stream，保留两回合 leg，display_round 等于 round", () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, 'A', '', 'x', 'admin', 0, 0)"
      )
      .run();
    sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S', 10)").run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (1, 1, 'Cup', 'custom', 'draft', 1)"
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (9, 1, 'qualifier', 1, '{\"legs\":2,\"qualifyCount\":2}')"
      )
      .run();
    const win = sqlite.prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, 1, 1, ?, ?, ?, ?, 6, 7)"
    );
    win.run(30, "qualifier", 1, 1, 1);
    win.run(31, "qualifier", 1, 2, 2);
    win.run(32, "qualifier", 2, null, 3);
    win.run(33, "league", 1, null, 1);

    const stmts = stageWindowMappingSql(9, 1, "qualifier", false);
    expect(stmts).toHaveLength(1);
    for (const sql of stmts) sqlite.exec(sql);

    expect(
      sqlAll(
        sqlite,
        "SELECT stage_round, leg, window_id, display_round FROM stage_round_window WHERE stage_id = 9 ORDER BY stage_round, leg"
      )
    ).toEqual([
      { stage_round: 1, leg: 1, window_id: 30, display_round: 1 },
      { stage_round: 1, leg: 2, window_id: 31, display_round: 1 },
      { stage_round: 2, leg: 0, window_id: 32, display_round: 2 },
    ]);
  });
});
