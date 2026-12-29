// finish phase 执行器（finish design §7）：真库上钉「一个 alarm 一个阶段/一场」、
// 业务写入 + checkpoint + 下一 trigger 同批提交、generation 守卫整批回滚、
// 冲突/预算终态与 cron 单批入队。
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { createTestDb, insertPlayer, sqlAll, sqlGet } from "./d1";
import { buildStandingsForOneStageStmts } from "../worker/lib/standings";
import { runFinishJob } from "../worker/lib/finish-job-runner";
import { createJobHandlers } from "../worker/lib/job-handlers";

const ISO = "2026-01-01T00:00:00.000Z";

function testEnv(db: D1Database, opts: { compute?: boolean } = {}): Bindings {
  const env: Record<string, unknown> = { DB: db };
  if (opts.compute !== false) env.COMPUTE = {} as never;
  return env as unknown as Bindings;
}

type Seed = { sqlite: DatabaseSync; db: D1Database };

/** 四队赛事：teams 10-13 / entries 500-503，表均为全局（rr 阶段参赛集 = 全部报名）。 */
function seedBase(): Seed {
  const { sqlite, db } = createTestDb();
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', 'admin@example.com', 'x', 'admin')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)",
    )
    .run();
  for (const [id, name] of [
    [10, "红队"],
    [11, "蓝队"],
    [12, "黄队"],
    [13, "绿队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (?, 1, ?)").run(id, name);
  }
  for (const [id, team, seed] of [
    [500, 10, 1],
    [501, 11, 2],
    [502, 12, 3],
    [503, 13, 4],
  ] as const) {
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)").run(id, team, seed);
  }
  return { sqlite, db };
}

function addStage(sqlite: DatabaseSync, id: number, kind: string, sort: number, config: unknown = {}): void {
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, 7, ?, ?, ?)")
    .run(id, kind, sort, JSON.stringify(config));
}

type MatchSeed = {
  id: number;
  stageId: number;
  round?: number;
  slot?: number;
  home: number | null;
  away: number | null;
  status?: "pending" | "live" | "finished";
  scoreHome?: number | null;
  scoreAway?: number | null;
  winner?: number | null;
};

function addMatch(sqlite: DatabaseSync, m: MatchSeed): void {
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id,
         score_home, score_away, status, winner_entry_id, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      m.id,
      m.stageId,
      m.round ?? 1,
      m.slot ?? 1,
      m.home,
      m.away,
      m.scoreHome ?? null,
      m.scoreAway ?? null,
      m.status ?? "pending",
      m.winner ?? null,
      m.status === "finished" ? ISO : null,
    );
}

function addStanding(sqlite: DatabaseSync, stageId: number, entryId: number, pts: number): void {
  sqlite
    .prepare(
      `INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga, pen_won, pen_lost)
       VALUES (?, NULL, ?, 0, 0, 0, 0, ?, 0, 0, 0, 0)`,
    )
    .run(stageId, entryId, pts);
}

function addJob(
  sqlite: DatabaseSync,
  o: {
    stageId?: number;
    generation?: number;
    status?: string;
    phase?: string;
    cursor?: string | null;
    injuryIds?: string | null;
    lastOrigin?: string | null;
    lastActorUserId?: number | null;
  } = {},
): void {
  sqlite
    .prepare(
      `INSERT INTO finish_job (
         stage_id, tournament_id, generation, status, phase, cursor_json,
         last_actor_user_id, last_origin, injury_ids_json, created_at, updated_at
       ) VALUES (?, 7, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.stageId ?? 70,
      o.generation ?? 1,
      o.status ?? "pending",
      o.phase ?? "standings",
      o.cursor ?? null,
      o.lastActorUserId ?? null,
      o.lastOrigin ?? null,
      o.injuryIds ?? null,
      ISO,
      ISO,
    );
}

function addTriggerMatch(sqlite: DatabaseSync, stageId: number, generation: number, matchId: number): void {
  sqlite
    .prepare("INSERT INTO finish_job_match (stage_id, generation, match_id, created_at) VALUES (?, ?, ?, ?)")
    .run(stageId, generation, matchId, ISO);
}

/** 比赛 → (team, season) 的解析需要 stage_round_window → round_window.season_id。 */
function addWindow(sqlite: DatabaseSync, stageId: number, round = 1): void {
  sqlite.prepare("INSERT OR IGNORE INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 7, 'league', 1, NULL, 1, 1, 7)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, 0, 400, ?)",
    )
    .run(stageId, round, round);
}

function addInjury(sqlite: DatabaseSync, id: number, teamId: number, playerId: number, eventId: number): void {
  sqlite
    .prepare(
      `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day,
         calendar_season_id, auto_expand, current_team_id)
       VALUES (?, ?, ?, ?, '踝关节扭伤', 2, 3, 9, 1, NULL)`,
    )
    .run(id, teamId, playerId, eventId);
}

type JobRecord = {
  stage_id: number;
  generation: number;
  status: string;
  phase: string;
  cursor_json: string | null;
  attempts: number;
  last_error: string | null;
  injury_ids_json: string | null;
  injuries_deferred: number;
  read_model_pending: number;
  last_query_count: number | null;
  last_elapsed_ms: number | null;
  cron_enqueued_at: string | null;
};

function jobRow(sqlite: DatabaseSync, stageId = 70): JobRecord {
  const row = sqlGet<JobRecord>(sqlite, "SELECT * FROM finish_job WHERE stage_id = ?", stageId);
  if (!row) throw new Error("finish_job 不存在");
  return row;
}

function count(sqlite: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  return sqlGet<{ n: number }>(sqlite, sql, ...params)?.n ?? 0;
}

function jobs(sqlite: DatabaseSync): Array<{ kind: string; payload: string }> {
  return sqlAll(sqlite, "SELECT kind, payload FROM background_job ORDER BY id");
}

function finishTriggers(sqlite: DatabaseSync): string[] {
  return jobs(sqlite)
    .filter((j) => j.kind === "finish")
    .map((j) => j.payload);
}

/** 第一次 batch 前把 generation 顶掉（模拟请求路径在 phase 读完之后重新终场）。 */
function bumpGenerationOnBatch(db: D1Database, sqlite: DatabaseSync): D1Database {
  let bumped = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: unknown[]) => {
          if (!bumped) {
            bumped = true;
            sqlite
              .prepare(
                "UPDATE finish_job SET generation = 2, status = 'pending', cursor_json = NULL WHERE stage_id = 70",
              )
              .run();
          }
          return (target.batch as (s: unknown[]) => Promise<unknown>)(stmts);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}

/** 第一次 batch 抛基础设施错误（模拟 D1 抖动，非 budget）。 */
function failFirstBatch(db: D1Database): D1Database {
  let failed = false;
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: unknown[]) => {
          if (!failed) {
            failed = true;
            throw new Error("d1 boom");
          }
          return (target.batch as (s: unknown[]) => Promise<unknown>)(stmts);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as D1Database;
}

describe("buildStandingsForOneStageStmts", () => {
  it("只重算本阶段，不展开下游", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addStage(sqlite, 71, "round_robin", 2);
    addMatch(sqlite, { id: 800, stageId: 70, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1 });
    // 下游已有旧榜：本阶段重算不能碰它
    addStanding(sqlite, 71, 500, 99);

    await db.batch(await buildStandingsForOneStageStmts(db, 70));

    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 70")).toBe(4);
    expect(sqlAll<{ pts: number }>(sqlite, "SELECT pts FROM standing WHERE stage_id = 71")).toEqual([{ pts: 99 }]);
  });

  it("无报名且无榜行的空阶段返回 []；淘汰/资格赛阶段返回清理快照语句", async () => {
    const { sqlite, db } = createTestDb();
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', 'a@example.com', 'x', 'admin')")
      .run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)",
      )
      .run();
    addStage(sqlite, 75, "round_robin", 1);
    expect(await buildStandingsForOneStageStmts(db, 75)).toEqual([]);

    sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (10, 1, '红队')").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
    addStage(sqlite, 76, "elim", 2);
    addMatch(sqlite, { id: 800, stageId: 76, home: 500, away: null, status: "finished", scoreHome: 3, scoreAway: 0 });
    // 淘汰/资格赛阶段没有积分榜，但重算必须顺带清理该阶段遗留的排名快照
    sqlite
      .prepare(
        `INSERT INTO standing_rank_snapshot
           (tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
            rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted)
         VALUES (7, 76, 0, 1, 500, 10, 1, 0, 0, 0, 0, 0, 0, 0, 0)`
      )
      .run();
    const elimStmts = await buildStandingsForOneStageStmts(db, 76);
    expect(elimStmts).toHaveLength(1);
    await db.batch(elimStmts);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing_rank_snapshot WHERE stage_id = 76")).toBe(0);

    addStage(sqlite, 77, "qualifier", 3);
    expect(await buildStandingsForOneStageStmts(db, 77)).toHaveLength(1);
  });
});

describe("standings phase", () => {
  it("一个 alarm 只重算一个阶段；游标推进后进入 autofill", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addStage(sqlite, 71, "round_robin", 2);
    addMatch(sqlite, { id: 800, stageId: 70, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1 });
    addJob(sqlite, { stageId: 70, phase: "standings" });

    await runFinishJob(testEnv(db), "70:1:standings");

    let job = jobRow(sqlite);
    expect(job.phase).toBe("standings");
    expect(job.status).toBe("pending");
    expect(JSON.parse(String(job.cursor_json))).toEqual({ stageIds: [70, 71], index: 1 });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 70")).toBe(4);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 71")).toBe(0);
    // 下一 phase 的 trigger 与业务写入同批落库
    expect(finishTriggers(sqlite)).toEqual(["70:1:standings"]);

    await runFinishJob(testEnv(db), "70:1:standings");

    job = jobRow(sqlite);
    expect(job.phase).toBe("autofill");
    expect(job.cursor_json).toBeNull();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 71")).toBe(4);
    expect(finishTriggers(sqlite)).toEqual(["70:1:standings", "70:1:autofill"]);
  });

  it("淘汰阶段跳过积分榜直接进 advance", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 72, "elim", 2);
    addMatch(sqlite, { id: 800, stageId: 72, home: 500, away: 501, status: "finished", scoreHome: 2, scoreAway: 0, winner: 500 });
    addJob(sqlite, { stageId: 72, phase: "standings" });

    await runFinishJob(testEnv(db), "72:1:standings");

    expect(jobRow(sqlite, 72)).toMatchObject({ phase: "advance", status: "pending" });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 72")).toBe(0);
    expect(finishTriggers(sqlite)).toEqual(["72:1:advance"]);
  });
});

describe("generation 守卫", () => {
  it("phase 读完后 generation 被顶掉：整批回滚，旧榜与场次都不动", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addMatch(sqlite, { id: 800, stageId: 70, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1 });
    addStanding(sqlite, 70, 500, 42);
    addJob(sqlite, { stageId: 70, phase: "standings" });

    await runFinishJob(testEnv(bumpGenerationOnBatch(db, sqlite)), "70:1:standings");

    // 业务写入没有落库
    expect(sqlAll<{ entry_id: number; pts: number }>(sqlite, "SELECT entry_id, pts FROM standing WHERE stage_id = 70")).toEqual(
      [{ entry_id: 500, pts: 42 }],
    );
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM match WHERE id = 800")).toEqual({ status: "finished" });
    // 新 generation 的 job 不被旧一批改写
    expect(jobRow(sqlite)).toMatchObject({ generation: 2, phase: "standings", status: "pending", cursor_json: null });
    expect(finishTriggers(sqlite)).toEqual([]);
  });

  it("payload generation/phase 不匹配、终态任务都是幂等 no-op", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addJob(sqlite, { stageId: 70, generation: 2, phase: "standings" });

    await runFinishJob(testEnv(db), "70:1:standings");
    expect(jobRow(sqlite)).toMatchObject({ generation: 2, phase: "standings", status: "pending" });

    await runFinishJob(testEnv(db), "70:2:reports");
    expect(jobRow(sqlite)).toMatchObject({ phase: "standings", status: "pending" });

    sqlite.prepare("UPDATE finish_job SET status = 'done', phase = 'done' WHERE stage_id = 70").run();
    await runFinishJob(testEnv(db), "70:2:done");
    expect(jobRow(sqlite)).toMatchObject({ phase: "done", status: "done" });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM background_job")).toBe(0);
  });

  it("基础设施错误：attempts +1、退回 pending 并重排当前 phase", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addJob(sqlite, { stageId: 70, phase: "standings" });

    await runFinishJob(testEnv(failFirstBatch(db)), "70:1:standings");

    expect(jobRow(sqlite)).toMatchObject({ phase: "standings", status: "pending", attempts: 1 });
    expect(finishTriggers(sqlite)).toEqual(["70:1:standings"]);
  });
});

describe("advance phase", () => {
  it("下游已开打且需换人：conflict 终态，match 保持 finished", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 72, "elim", 1);
    addMatch(sqlite, { id: 800, stageId: 72, slot: 1, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1, winner: 500 });
    addMatch(sqlite, { id: 801, stageId: 72, slot: 2, home: 502, away: 503, status: "finished", scoreHome: 2, scoreAway: 0, winner: 502 });
    // 决赛已开打，但主客已不是晋级结果（502/500 反了）
    addMatch(sqlite, { id: 802, stageId: 72, round: 2, slot: 1, home: 502, away: 500, status: "live", scoreHome: 1, scoreAway: 0 });
    addJob(sqlite, { stageId: 72, phase: "advance" });

    await runFinishJob(testEnv(db), "72:1:advance");

    expect(jobRow(sqlite, 72)).toMatchObject({
      phase: "advance",
      status: "conflict",
      last_error: "后续场次已开打，晋级对阵无法更新",
    });
    expect(sqlGet<{ home_entry_id: number; away_entry_id: number; status: string }>(
      sqlite,
      "SELECT home_entry_id, away_entry_id, status FROM match WHERE id = 802",
    )).toEqual({ home_entry_id: 502, away_entry_id: 500, status: "live" });
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM match WHERE id = 800")).toEqual({ status: "finished" });
    expect(finishTriggers(sqlite)).toEqual([]);
  });
});

describe("autofill phase", () => {
  it("没有下游可填：直接进 reports（不走 cron）", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addStage(sqlite, 71, "round_robin", 2);
    addMatch(sqlite, { id: 800, stageId: 70, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1 });
    addJob(sqlite, { stageId: 70, phase: "autofill" });

    await runFinishJob(testEnv(db), "70:1:autofill");

    expect(jobRow(sqlite)).toMatchObject({ phase: "reports", status: "pending", cursor_json: null });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM match WHERE stage_id = 71")).toBe(0);
    expect(jobs(sqlite).filter((j) => j.kind === "injury-recalc")).toEqual([]);
  });

  it("重建下游：DELETE+INSERT 落地、旧名册并入 injury_ids、不重算下游榜", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addStage(sqlite, 71, "round_robin", 2, { source: { take: 2 } });
    addMatch(sqlite, { id: 800, stageId: 70, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1 });
    addStanding(sqlite, 70, 500, 3);
    addStanding(sqlite, 70, 501, 0);
    // 目标阶段旧名册（502/503）与取人结果（500/501）不同 → 清空重建
    addMatch(sqlite, { id: 820, stageId: 71, home: 502, away: 503, status: "pending" });
    addStanding(sqlite, 71, 502, 99);
    addWindow(sqlite, 70, 1);
    addWindow(sqlite, 71, 1);
    insertPlayer(sqlite, { id: 100, teamId: 10, name: "红前锋" });
    insertPlayer(sqlite, { id: 102, teamId: 12, name: "黄前锋" });
    sqlite
      .prepare(
        "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 20, 1)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 500, 102, 'injury_minor', 21, 1)",
      )
      .run();
    addInjury(sqlite, 1, 10, 100, 900);
    addInjury(sqlite, 2, 12, 102, 901);
    addJob(sqlite, { stageId: 70, phase: "autofill" });

    await runFinishJob(testEnv(db), "70:1:autofill");

    const job = jobRow(sqlite);
    expect(job.phase).toBe("restat");
    expect(JSON.parse(String(job.cursor_json))).toEqual({ stageIds: [71], index: 0 });
    // 当前名册（70）+ 被替换目标旧名册（71）解析出的伤停 id 并集
    expect(JSON.parse(String(job.injury_ids_json))).toEqual([1, 2]);
    const rebuilt = sqlAll<{ home_entry_id: number; away_entry_id: number }>(
      sqlite,
      "SELECT home_entry_id, away_entry_id FROM match WHERE stage_id = 71",
    );
    expect(rebuilt).toHaveLength(1);
    expect([rebuilt[0].home_entry_id, rebuilt[0].away_entry_id].sort()).toEqual([500, 501]);
    // autofill 不动下游榜：旧哨兵还在（restat 才重算）
    expect(sqlAll<{ pts: number }>(sqlite, "SELECT pts FROM standing WHERE stage_id = 71")).toEqual([{ pts: 99 }]);
    expect(finishTriggers(sqlite)).toEqual(["70:1:restat"]);
  });

  it("淘汰阶段（或阶段缺失语义）不跑 autofill，直接进 reports", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 72, "elim", 1);
    addJob(sqlite, { stageId: 72, phase: "autofill" });

    await runFinishJob(testEnv(db), "72:1:autofill");

    expect(jobRow(sqlite, 72)).toMatchObject({ phase: "reports", status: "pending" });
    expect(finishTriggers(sqlite)).toEqual(["72:1:reports"]);
  });
});

describe("restat phase", () => {
  it("一个 alarm 重算一个目标阶段，不展开下游", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addStage(sqlite, 71, "round_robin", 2);
    addStage(sqlite, 74, "round_robin", 3);
    addStanding(sqlite, 71, 500, 99);
    addStanding(sqlite, 74, 500, 88);
    addJob(sqlite, { stageId: 70, phase: "restat", cursor: JSON.stringify({ stageIds: [71, 74], index: 0 }) });

    await runFinishJob(testEnv(db), "70:1:restat");

    let job = jobRow(sqlite);
    expect(job.phase).toBe("restat");
    expect(JSON.parse(String(job.cursor_json))).toEqual({ stageIds: [71, 74], index: 1 });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 71 AND pts = 99")).toBe(0);
    expect(sqlAll<{ pts: number }>(sqlite, "SELECT pts FROM standing WHERE stage_id = 74")).toEqual([{ pts: 88 }]);

    await runFinishJob(testEnv(db), "70:1:restat");

    job = jobRow(sqlite);
    expect(job.phase).toBe("reports");
    expect(job.cursor_json).toBeNull();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 74 AND pts = 88")).toBe(0);
    expect(finishTriggers(sqlite)).toEqual(["70:1:restat", "70:1:reports"]);
  });
});

describe("reports phase", () => {
  it("一次 alarm 重建一场触发场战报，body 为 {report}，finish_job_match 保留", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addMatch(sqlite, { id: 800, stageId: 70, slot: 1, home: 500, away: 501, status: "finished", scoreHome: 2, scoreAway: 1 });
    addMatch(sqlite, { id: 801, stageId: 70, slot: 2, home: 501, away: 500, status: "finished", scoreHome: 1, scoreAway: 1 });
    addStanding(sqlite, 70, 500, 4);
    addStanding(sqlite, 70, 501, 1);
    addJob(sqlite, { stageId: 70, phase: "reports" });
    addTriggerMatch(sqlite, 70, 1, 800);
    addTriggerMatch(sqlite, 70, 1, 801);

    await runFinishJob(testEnv(db), "70:1:reports");

    let job = jobRow(sqlite);
    expect(job.phase).toBe("reports");
    expect(JSON.parse(String(job.cursor_json))).toEqual({ matchIds: [800, 801], index: 1 });
    const first = sqlGet<{ body: string }>(
      sqlite,
      "SELECT body FROM public_read_model WHERE kind = 'report' AND model_key = '800'",
    );
    expect(first).toBeTruthy();
    const parsed = JSON.parse(String(first!.body)) as { report: { matchId: number } };
    expect(Object.keys(parsed)).toEqual(["report"]);
    expect(parsed.report.matchId).toBe(800);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE stage_id = 70 AND generation = 1")).toBe(2);

    await runFinishJob(testEnv(db), "70:1:reports");

    job = jobRow(sqlite);
    expect(job.phase).toBe("cron");
    expect(job.cursor_json).toBeNull();
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM public_read_model WHERE kind = 'report'")).toBe(2);
    expect(finishTriggers(sqlite)).toEqual(["70:1:reports", "70:1:cron"]);
  });
});

describe("cron phase", () => {
  it("伤停 scan + standings/stats 入队 + done checkpoint 同批；per-match purge 走 waitUntil", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addMatch(sqlite, { id: 800, stageId: 70, slot: 1, home: 500, away: 501, status: "finished", scoreHome: 2, scoreAway: 1 });
    addMatch(sqlite, { id: 801, stageId: 70, slot: 2, home: 501, away: 500, status: "finished", scoreHome: 1, scoreAway: 1 });
    addJob(sqlite, {
      stageId: 70,
      phase: "cron",
      injuryIds: "[5,6]",
      lastOrigin: "https://whl.example",
      lastActorUserId: 9,
    });
    addTriggerMatch(sqlite, 70, 1, 800);
    addTriggerMatch(sqlite, 70, 1, 801);

    const waitUntil = vi.fn();
    await runFinishJob(testEnv(db), "70:1:cron", { waitUntil });

    expect(jobRow(sqlite)).toMatchObject({
      phase: "done",
      status: "done",
      injuries_deferred: 1,
      read_model_pending: 1,
      cursor_json: null,
      injury_ids_json: "[5,6]",
    });
    expect(jobRow(sqlite).cron_enqueued_at).toBeTruthy();

    const rows = jobs(sqlite);
    const scans = rows.filter((j) => j.kind === "injury-recalc");
    expect(scans).toHaveLength(1);
    expect(JSON.parse(scans[0].payload)).toEqual({
      phase: "scan",
      scope: "tournament",
      generation: 1,
      trigger: "finish",
      actorUserId: 9,
      injuryIds: [5, 6],
      stageId: 70,
      tournamentId: 7,
      readModelQueries: ["rebuild=toplists&tid=7"],
    });
    expect(rows.filter((j) => j.kind === "read-model").map((j) => j.payload)).toEqual([
      "rebuild=standings,stats&tid=7",
      "rebuild=feed&tid=7",
    ]);
    // 每个触发场各自 purge，互不拖累
    expect(waitUntil).toHaveBeenCalledTimes(2);
    expect(finishTriggers(sqlite)).toEqual([]);
  });

  it("没有 COMPUTE 时不排 read-model，read_model_pending 保持 1", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addJob(sqlite, { stageId: 70, phase: "cron" });

    await runFinishJob(testEnv(db, { compute: false }), "70:1:cron");

    expect(jobRow(sqlite)).toMatchObject({ status: "done", read_model_pending: 1 });
    expect(jobs(sqlite).filter((j) => j.kind === "read-model")).toEqual([]);
    expect(jobs(sqlite).filter((j) => j.kind === "injury-recalc")).toHaveLength(1);
  });

  it("源码里没有 waitUntil(runFinishJob) 兜底", () => {
    const src = readFileSync(new URL("../worker/lib/finish-job-runner.ts", import.meta.url), "utf8");
    expect(src).not.toContain("waitUntil(runFinishJob");
  });
});

describe("phase 预算", () => {
  it("超过 28 条查询：terminal failed，业务写入一条都不落", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addMatch(sqlite, { id: 800, stageId: 70, home: 500, away: 501, status: "finished", scoreHome: 3, scoreAway: 1 });
    addStanding(sqlite, 70, 500, 3);
    addStanding(sqlite, 70, 501, 0);
    // 6 个下游候选都指向同一来源（fromStage=70），每个候选 ~6 条读，必然超过 28 条
    for (let i = 0; i < 6; i++) {
      addStage(sqlite, 71 + i, "round_robin", 2 + i, { source: { take: 2, fromStage: 70 } });
    }
    addJob(sqlite, { stageId: 70, phase: "autofill" });

    await runFinishJob(testEnv(db), "70:1:autofill");

    expect(jobRow(sqlite)).toMatchObject({ phase: "autofill", status: "failed", last_error: "terminal:phase_budget_exceeded" });
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM match WHERE stage_id BETWEEN 71 AND 76")).toBe(0);
    expect(finishTriggers(sqlite)).toEqual([]);
  });
});

describe("handler 注册", () => {
  it("createJobHandlers(env).finish 直接驱动 runner", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "round_robin", 1);
    addStage(sqlite, 71, "round_robin", 2);
    addJob(sqlite, { stageId: 70, phase: "standings" });

    const handlers = createJobHandlers(testEnv(db));
    await handlers.finish("70:1:standings");

    expect(jobRow(sqlite).phase).toBe("standings");
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM standing WHERE stage_id = 70")).toBe(4);
  });
});

// T8 Free canary：小组终场是最容易踩「非 elim 但分组」差异的一条链。用 handler 逐 alarm
// 推进到 done，同时钉住每个 checkpoint 的 query/elapsed 预算与战报落库。
describe("Free canary（T8）", () => {
  it("小组终场：handler 逐 phase 到 done，group 榜隔离，query ≤28、elapsed ≤25s，战报落库", async () => {
    const { sqlite, db } = seedBase();
    addStage(sqlite, 70, "group", 1, { group_count: 2, group_size: 2, qualify_per_group: 1 });
    const g = sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (?, 70, ?, ?)');
    g.run(900, "A", 1);
    g.run(901, "B", 2);
    const setGroup = sqlite.prepare("UPDATE entry SET group_id = ? WHERE id = ?");
    setGroup.run(900, 500);
    setGroup.run(900, 501);
    setGroup.run(901, 502);
    setGroup.run(901, 503);
    addMatch(sqlite, {
      id: 800,
      stageId: 70,
      slot: 1,
      home: 500,
      away: 501,
      status: "finished",
      scoreHome: 2,
      scoreAway: 1,
      winner: 500,
    });
    addMatch(sqlite, { id: 801, stageId: 70, slot: 2, home: 502, away: 503 });
    addJob(sqlite, { stageId: 70, phase: "standings", lastOrigin: "finish", lastActorUserId: 1 });
    addTriggerMatch(sqlite, 70, 1, 800);
    addWindow(sqlite, 70);

    const handlers = createJobHandlers(testEnv(db));
    const phases: string[] = [];
    for (let i = 0; i < 12 && jobRow(sqlite).status !== "done"; i++) {
      const job = jobRow(sqlite);
      phases.push(job.phase);
      await handlers.finish(`70:${job.generation}:${job.phase}`);
      const after = jobRow(sqlite);
      expect(after.status, `phase ${job.phase}`).not.toBe("failed");
      expect(after.last_query_count, `phase ${job.phase} queries`).toBeLessThanOrEqual(28);
      expect(after.last_elapsed_ms, `phase ${job.phase} elapsed`).toBeLessThanOrEqual(25_000);
    }

    expect(phases).toEqual(["standings", "autofill", "reports", "cron"]);
    expect(jobRow(sqlite)).toMatchObject({
      status: "done",
      phase: "done",
      injuries_deferred: 1,
      read_model_pending: 1,
    });
    expect(
      sqlAll<{ group_id: number; entry_id: number }>(
        sqlite,
        "SELECT group_id, entry_id FROM standing WHERE stage_id = 70 ORDER BY group_id, entry_id",
      ),
    ).toEqual([
      { group_id: 900, entry_id: 500 },
      { group_id: 900, entry_id: 501 },
      { group_id: 901, entry_id: 502 },
      { group_id: 901, entry_id: 503 },
    ]);
    const report = sqlGet<{ body: string }>(
      sqlite,
      "SELECT body FROM public_read_model WHERE kind = 'report' AND model_key = '800'",
    );
    expect(report).toBeTruthy();
    expect((JSON.parse(String(report!.body)) as { report: { matchId: number } }).report.matchId).toBe(800);
    // cron 只排伤停 scan、standings/stats 与 feed 分段重建；toplists 由伤停 scope 完成后再排。
    expect(jobs(sqlite).map((j) => [j.kind, j.payload])).toEqual([
      ["finish", "70:1:autofill"],
      ["finish", "70:1:reports"],
      ["finish", "70:1:cron"],
      ["injury-recalc", expect.stringContaining('"phase":"scan"')],
      ["read-model", "rebuild=standings,stats&tid=7"],
      ["read-model", "rebuild=feed&tid=7"],
    ]);
  });
});
