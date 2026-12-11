// finish 异步任务（T4a）：终场接口只写 match + finish_job 入队并 202，
// 状态查询/人工重试/伤停重算入口都在 worker/routes/admin/finish-jobs.ts。
// 这里钉请求侧的契约（202 / generation / 唯一 trigger / 状态字段 / retry 语义），
// phase 内部的积分重算细节由 finish.phases.test.ts 覆盖。
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";

type Env = Record<string, unknown>;

type MatchState = {
  status: string;
  score_home: number | null;
  score_away: number | null;
  winner_entry_id: number | null;
  finished_at: string | null;
};

type FinishJobState = {
  stage_id: number;
  tournament_id: number;
  generation: number;
  status: string;
  phase: string;
  cursor_json: string | null;
  attempts: number;
  last_match_id: number | null;
  last_round: number | null;
  last_actor_user_id: number | null;
  last_origin: string | null;
  injury_ids_json: string | null;
  last_error: string | null;
  last_query_count: number | null;
  last_elapsed_ms: number | null;
  injuries_deferred: number;
  read_model_pending: number;
  injury_recover_attempts: number;
  cron_enqueued_at: string | null;
  created_at: string;
  updated_at: string;
};

// 赛事 7：循环赛阶段 70（两场首轮）+ 淘汰赛阶段 72（两场首轮 + 决赛壳场）
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);

  const iso = "2026-01-01T00:00:00Z";
  for (const [id, name] of [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  const s = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, 7, ?, ?, ?)"
  );
  s.run(70, "round_robin", 1, "循环赛");
  s.run(72, "elim", 2, "淘汰赛");

  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 7, ?, ?, NULL)"
  );
  e.run(500, 10, 1);
  e.run(501, 11, 2);
  e.run(502, 12, 3);
  e.run(503, 13, 4);

  const m = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 'pending', NULL, NULL, '')`
  );
  m.run(800, 70, 1, 1, 500, 501);
  m.run(801, 70, 1, 2, 502, 503);
  m.run(810, 72, 1, 1, 500, 501);
  m.run(811, 72, 1, 2, 502, 503);
  m.run(812, 72, 2, 1, null, null);

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const SESSION = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
const post = (env: Env, path: string, body: unknown = {}) =>
  app.request(path, { method: "POST", headers: SESSION, body: JSON.stringify(body) }, env);
const get = (env: Env, path: string) => app.request(path, { headers: SESSION }, env);
const finish = (env: Env, matchId: number, body: Record<string, unknown>) =>
  post(env, `/api/admin/matches/${matchId}/finish`, body);

const matchOf = (sqlite: DatabaseSync, id: number) =>
  sqlGet<MatchState>(sqlite, "SELECT * FROM match WHERE id = ?", id)!;
const jobOf = (sqlite: DatabaseSync, stageId: number) =>
  sqlGet<FinishJobState>(sqlite, "SELECT * FROM finish_job WHERE stage_id = ?", stageId);
const finishTriggers = (sqlite: DatabaseSync, status = "pending") =>
  sqlAll<{ payload: string }>(
    sqlite,
    "SELECT payload FROM background_job WHERE kind = 'finish' AND status = ? ORDER BY id",
    status
  ).map((row) => row.payload);
const finishJobMatches = (sqlite: DatabaseSync, stageId: number, generation: number) =>
  sqlAll<{ match_id: number }>(
    sqlite,
    "SELECT match_id FROM finish_job_match WHERE stage_id = ? AND generation = ? ORDER BY match_id",
    stageId,
    generation
  ).map((row) => row.match_id);
const lastAudit = (sqlite: DatabaseSync, matchId: number) =>
  sqlGet<{ action: string }>(sqlite, "SELECT action FROM audit_log WHERE target_id = ? ORDER BY id DESC LIMIT 1", matchId);

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("finish 异步任务：终场 202 受理", () => {
  it("pending 快速报分：同一批写 match + finish_job + trigger，请求不碰积分榜", async () => {
    const { env, sqlite } = freshEnv();
    const res = await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      ok: true,
      accepted: true,
      finish: { stageId: 70, generation: 1, status: "pending", phase: "standings", winner: 500 },
    });

    expect(matchOf(sqlite, 800)).toMatchObject({
      status: "finished",
      score_home: 2,
      score_away: 1,
      winner_entry_id: 500,
    });
    expect(jobOf(sqlite, 70)).toMatchObject({
      generation: 1,
      status: "pending",
      phase: "standings",
      tournament_id: 7,
      last_match_id: 800,
      last_round: 1,
      last_actor_user_id: 1,
      last_origin: "http://localhost",
      injuries_deferred: 0,
      read_model_pending: 1,
      injury_recover_attempts: 0,
    });
    expect(finishJobMatches(sqlite, 70, 1)).toEqual([800]);
    expect(finishTriggers(sqlite)).toEqual(["70:1:standings"]);
    expect(lastAudit(sqlite, 800)?.action).toBe("match_finish");
    expect(sqlAll(sqlite, "SELECT id FROM standing WHERE stage_id = 70")).toHaveLength(0);
    expect(sqlAll(sqlite, "SELECT id FROM background_job WHERE kind = 'read-model'")).toHaveLength(0);
  });

  it("已完赛改判：generation+1、旧 pending trigger 作废、finish_job_match 累积本阶段场次", async () => {
    const { env, sqlite } = freshEnv();
    // 800 先完赛（用 SQL 预置，模拟上一轮已完成的终场）
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', score_home = 1, score_away = 0, winner_entry_id = 500, finished_at = ? WHERE id = 800"
      )
      .run("2026-01-01T00:00:00.000Z");

    await finish(env, 801, { scoreHome: 2, scoreAway: 1 }); // gen 1：只带 801
    expect(finishJobMatches(sqlite, 70, 1)).toEqual([801]);

    const res = await finish(env, 800, { scoreHome: 0, scoreAway: 3 }); // 改判 → gen 2
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      ok: true,
      accepted: true,
      finish: { stageId: 70, generation: 2, status: "pending", phase: "standings", winner: 501 },
    });
    expect(jobOf(sqlite, 70)?.generation).toBe(2);
    expect(finishTriggers(sqlite, "done")).toEqual(["70:1:standings"]);
    expect(finishTriggers(sqlite)).toEqual(["70:2:standings"]);
    // 旧 generation 的场次由 FK ON UPDATE CASCADE 带过来，新场次再补一行
    expect(finishJobMatches(sqlite, 70, 2)).toEqual([800, 801]);
    expect(lastAudit(sqlite, 800)?.action).toBe("match_rescore");
  });

  it("同阶段连续两场终场：只一行 finish_job，generation 递增，trigger 指向最新 generation", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    await finish(env, 801, { scoreHome: 2, scoreAway: 1 });

    expect(sqlAll(sqlite, "SELECT stage_id FROM finish_job WHERE stage_id = 70")).toHaveLength(1);
    expect(jobOf(sqlite, 70)?.generation).toBe(2);
    expect(finishTriggers(sqlite, "done")).toEqual(["70:1:standings"]);
    expect(finishTriggers(sqlite)).toEqual(["70:2:standings"]);
    expect(finishJobMatches(sqlite, 70, 2)).toEqual([800, 801]);
  });

  it("批次失败（审计写炸）：整批回滚，终场与任务都不落库", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.exec(
      "CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'forced'); END"
    );

    const res = await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    expect(res.status).toBe(500);
    expect(matchOf(sqlite, 800)).toMatchObject({
      status: "pending",
      score_home: null,
      score_away: null,
      winner_entry_id: null,
      finished_at: null,
    });
    expect(jobOf(sqlite, 70)).toBeUndefined();
    expect(sqlAll(sqlite, "SELECT match_id FROM finish_job_match")).toHaveLength(0);
    expect(finishTriggers(sqlite)).toHaveLength(0);
  });
});

describe("finish 异步任务：状态查询", () => {
  it("按比赛查：无 job → status none；终场后返回完整 job 字段", async () => {
    const { env, sqlite } = freshEnv();
    const none = await get(env, "/api/admin/matches/800/finish-status");
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ ok: true, stageId: 70, status: "none" });

    await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    const job = jobOf(sqlite, 70)!;
    const res = await get(env, "/api/admin/matches/800/finish-status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      stageId: 70,
      tournamentId: 7,
      generation: 1,
      status: "pending",
      phase: "standings",
      attempts: 0,
      regenerated: false,
      rebuiltStageIds: [],
      conflict: null,
      injuriesDeferred: false,
      readModelPending: true,
      lastError: null,
      lastQueryCount: null,
      lastElapsedMs: null,
      lastMatchId: 800,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
    });

    const missing = await get(env, "/api/admin/matches/9999/finish-status");
    expect(missing.status).toBe(404);
    expect((await missing.json()).message).toBe("比赛不存在");
  });

  it("按阶段查 + 赛事列表：只列 pending/running/failed/conflict，按 updated_at 倒序", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 800, { scoreHome: 2, scoreAway: 1 });

    // 另造一个失败 job（更新时间更晚，列表应排第一）和一个 done job（必须被过滤）
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (73, 7, 'group', 3, '小组赛')").run();
    sqlite
      .prepare(
        `INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, attempts, last_error, created_at, updated_at)
         VALUES (72, 7, 3, 'failed', 'standings', 2, 'boom', ?, ?)`
      )
      .run("2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z");
    sqlite
      .prepare(
        `INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, created_at, updated_at)
         VALUES (73, 7, 1, 'done', 'done', ?, ?)`
      )
      .run("2099-01-02T00:00:00.000Z", "2099-01-02T00:00:00.000Z");

    const byStage = await get(env, "/api/admin/stages/70/finish-job");
    expect(byStage.status).toBe(200);
    expect((await byStage.json()) as object).toMatchObject({
      ok: true,
      stageId: 70,
      tournamentId: 7,
      generation: 1,
      status: "pending",
      phase: "standings",
    });
    const stageMissing = await get(env, "/api/admin/stages/999/finish-job");
    expect(stageMissing.status).toBe(404);
    expect((await stageMissing.json()).message).toBe("阶段不存在");

    const list = await get(env, "/api/admin/tournaments/7/finish-jobs");
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      ok: true,
      jobs: [
        {
          stageId: 72,
          stageName: "淘汰赛",
          generation: 3,
          status: "failed",
          phase: "standings",
          attempts: 2,
          lastError: "boom",
          injuriesDeferred: false,
          readModelPending: true,
          lastQueryCount: null,
          lastElapsedMs: null,
          updatedAt: "2099-01-01T00:00:00.000Z",
        },
        {
          stageId: 70,
          stageName: "循环赛",
          generation: 1,
          status: "pending",
          phase: "standings",
          attempts: 0,
          lastError: null,
          injuriesDeferred: false,
          readModelPending: true,
          lastQueryCount: null,
          lastElapsedMs: null,
          updatedAt: jobOf(sqlite, 70)!.updated_at,
        },
      ],
    });
  });
});

describe("finish 异步任务：人工干预", () => {
  it("retry：failed → generation+1 / pending / standings，并排新 trigger；非 failed 409", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    sqlite.prepare("UPDATE finish_job SET status = 'failed', attempts = 3, last_error = 'boom' WHERE stage_id = 70").run();
    // 真实失败路径里 70:1 的 trigger 已被 JobRunnerDO 消费掉；测试里补上这一步
    sqlite
      .prepare("UPDATE background_job SET status = 'done', finished_at = ? WHERE payload = '70:1:standings'")
      .run("2026-01-01T00:00:00.000Z");

    const res = await post(env, "/api/admin/stages/70/finish-job/retry");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      ok: true,
      finish: { stageId: 70, generation: 2, status: "pending", phase: "standings" },
    });
    expect(jobOf(sqlite, 70)).toMatchObject({
      generation: 2,
      status: "pending",
      phase: "standings",
      cursor_json: null,
      attempts: 0,
      last_error: null,
      injuries_deferred: 0,
      read_model_pending: 1,
      injury_recover_attempts: 0,
      cron_enqueued_at: null,
    });
    expect(finishTriggers(sqlite)).toEqual(["70:2:standings"]);

    const again = await post(env, "/api/admin/stages/70/finish-job/retry");
    expect(again.status).toBe(409);
    expect((await again.json()).message).toBe("仅失败的任务可以重试");

    sqlite.prepare("UPDATE finish_job SET status = 'conflict' WHERE stage_id = 70").run();
    const conflict = await post(env, "/api/admin/stages/70/finish-job/retry");
    expect(conflict.status).toBe(409);

    const missingStage = await post(env, "/api/admin/stages/999/finish-job/retry");
    expect(missingStage.status).toBe(404);
    expect((await missingStage.json()).message).toBe("阶段不存在");
    const noJob = await post(env, "/api/admin/stages/72/finish-job/retry");
    expect(noJob.status).toBe(404);
    expect((await noJob.json()).message).toBe("该阶段暂无结算任务");
  });

  it("retry-injuries：injuries_deferred=1 才可重排，入队 tournament 扫描；不清理标记", async () => {
    const { env, sqlite } = freshEnv();
    const iso = "2026-01-01T00:00:00.000Z";
    sqlite
      .prepare(
        `INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, injury_ids_json,
                                 injuries_deferred, read_model_pending, created_at, updated_at)
         VALUES (70, 7, 1, 'done', 'done', '[901,902]', 1, 1, ?, ?)`
      )
      .run(iso, iso);
    sqlite
      .prepare(
        `INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, injuries_deferred, created_at, updated_at)
         VALUES (72, 7, 1, 'done', 'done', 0, ?, ?)`
      )
      .run(iso, iso);

    const res = await post(env, "/api/admin/stages/70/finish-job/retry-injuries");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(jobOf(sqlite, 70)).toMatchObject({ injury_recover_attempts: 1, injuries_deferred: 1 });

    const scans = sqlAll<{ payload: string }>(
      sqlite,
      "SELECT payload FROM background_job WHERE kind = 'injury-recalc' AND status = 'pending'"
    );
    expect(scans).toHaveLength(1);
    expect(JSON.parse(scans[0].payload)).toEqual({
      phase: "scan",
      scope: "tournament",
      generation: 1,
      trigger: "manual",
      actorUserId: 1,
      injuryIds: [901, 902],
      stageId: 70,
      tournamentId: 7,
      readModelQueries: ["rebuild=toplists&tid=7"],
    });

    const notDeferred = await post(env, "/api/admin/stages/72/finish-job/retry-injuries");
    expect(notDeferred.status).toBe(409);
    expect((await notDeferred.json()).message).toBe("该阶段没有待重算的伤停");

    const missingStage = await post(env, "/api/admin/stages/999/finish-job/retry-injuries");
    expect(missingStage.status).toBe(404);
    expect((await missingStage.json()).message).toBe("阶段不存在");
  });

  it("scoring.ts 不再同步调用 runFinishJob/runStageRebuildGuard", () => {
    const src = readFileSync(new URL("../worker/routes/admin/scoring.ts", import.meta.url), "utf8");
    expect(src).not.toContain("runFinishJob");
    expect(src).not.toContain("runStageRebuildGuard");
  });
});
