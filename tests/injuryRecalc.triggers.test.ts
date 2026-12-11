// T6b1：赛程写操作改走「入队伤停分片扫描」，本文件逐入口钉住 scan 载荷。
// 伤停表只由后台 scan/chunk 收敛，读模型在 scan 终态入队（见 worker/lib/injury-recalc.ts）。
import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import { processBackgroundJobs } from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import { applyMigrations, createTestD1, createTestKV, insertPlayer, sqlAll, sqlGet } from "./d1";

const AUTH = { "Content-Type": "application/json", Cookie: "whl_session=tok-admin" };

type Env = Record<string, unknown>;

// 夹具：8 队（500-507 / 报名 600-607），4 个阶段覆盖 12 个写入入口：
// 700 循环赛（r1 有两场旧赛程）、710 小组赛（A/B 两组）、720 待删除阶段、730 四队单循环（可补全双循环）。
// 9 号赛季 + 800 号窗口把 700/710/720/730 的 1-3 轮都映射到同一窗口，伤停实体可解析。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 31)").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (70, 1, '扫描测试', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  for (let i = 0; i < 8; i += 1) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(500 + i, `队${500 + i}`, iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 70, ?, ?)").run(600 + i, 500 + i, i + 1);
    insertPlayer(sqlite, { id: 9000 + i, teamId: 500 + i, name: `球员${9000 + i}` });
  }
  const stage = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, 70, ?, ?, ?)"
  );
  stage.run(700, "round_robin", 1, '{"loops":1}');
  stage.run(710, "group", 2, '{"group_count":2,"group_size":4,"loops":1}');
  stage.run(720, "round_robin", 3, '{"loops":1}');
  stage.run(730, "round_robin", 4, '{"loops":1}');
  const g = sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (?, 710, ?, ?)');
  g.run(900, "A", 1);
  g.run(901, "B", 2);
  const eg = sqlite.prepare("UPDATE entry SET group_id = ? WHERE id = ?");
  eg.run(900, 600);
  eg.run(900, 601);
  eg.run(901, 602);
  eg.run(901, 603);

  const m = sqlite.prepare(
    "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')"
  );
  m.run(7000, 700, 1, 1, 600, 601);
  m.run(7001, 700, 1, 2, 602, 603);
  m.run(7100, 710, 1, 1, 600, 601);
  m.run(7200, 720, 1, 1, 600, 602);
  // 730：四队完整第一循环（r1 600-601/602-603、r2 600-602/603-601、r3 600-603/601-602）
  m.run(7301, 730, 1, 1, 600, 601);
  m.run(7302, 730, 1, 2, 602, 603);
  m.run(7303, 730, 2, 1, 600, 602);
  m.run(7304, 730, 2, 2, 603, 601);
  m.run(7305, 730, 3, 1, 600, 603);
  m.run(7306, 730, 3, 2, 601, 602);

  sqlite
    .prepare(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (800, 9, 70, 'league', 1, NULL, 1, 1, 7)`
    )
    .run();
  const srw = sqlite.prepare(
    "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, 0, 800, ?)"
  );
  for (const sid of [700, 710, 720, 730]) {
    for (let round = 1; round <= 3; round += 1) srw.run(sid, round, round);
  }
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (9100, 7000, 600, 9000, 'injury_minor', 30, 1)"
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day,
                           calendar_season_id, auto_expand, legacy_lifecycle)
       VALUES (1, 500, 9000, 9100, '脚踝扭伤', 2, 3, 9, 1, 0)`
    )
    .run();

  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]]);
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const request = (env: Env, path: string, init: RequestInit) =>
  app.request(path, { ...init, headers: AUTH }, env);
const post = (env: Env, path: string, body?: unknown) =>
  request(env, path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const put = (env: Env, path: string, body: unknown) =>
  request(env, path, { method: "PUT", body: JSON.stringify(body) });
const patch = (env: Env, path: string, body: unknown) =>
  request(env, path, { method: "PATCH", body: JSON.stringify(body) });
const del = (env: Env, path: string) => request(env, path, { method: "DELETE" });

type JobRow = { id: number; kind: string; payload: string; status: string };
const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT id, kind, payload, status FROM background_job ORDER BY id");
const scans = (sqlite: DatabaseSync) =>
  jobs(sqlite)
    .filter((j) => j.kind === "injury-recalc")
    .map((j) => JSON.parse(j.payload) as Record<string, unknown>)
    .filter((p) => p.phase === "scan");
const readModelJobs = (sqlite: DatabaseSync) =>
  jobs(sqlite)
    .filter((j) => j.kind === "read-model")
    .map((j) => j.payload);

// 入队失败桩：只有 background_job 相关 SQL 抛错，业务写入照常。
function failingEnqueueEnv(env: Env): Env {
  const db = env.DB as D1Database;
  return {
    ...env,
    DB: {
      prepare(sql: string) {
        if (sql.includes("background_job")) throw new Error("模拟入队失败");
        return db.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
    } as unknown as D1Database,
  };
}

// JobRunnerDO 一轮只取一次 pending 列表：scan → chunk → 读模型要分多轮驱动。
async function drain(env: Env) {
  const handlers = createJobHandlers(env as unknown as Bindings);
  for (let i = 0; i < 8; i += 1) {
    await processBackgroundJobs(env.DB as unknown as D1Database, handlers);
  }
}

const stageScan = (stageId: number, trigger: string, queries: string[], injuryIds?: number[]) => ({
  phase: "scan",
  scope: "stage",
  scopeKey: String(stageId),
  generation: 0,
  trigger,
  actorUserId: 1,
  ...(injuryIds ? { injuryIds } : {}),
  stageId,
  readModelQueries: queries,
});

const matchesScan = (matchId: number, trigger: string, queries: string[], injuryIds?: number[]) => ({
  phase: "scan",
  scope: "matches",
  scopeKey: `m:${matchId}`,
  generation: 0,
  trigger,
  actorUserId: 1,
  ...(injuryIds ? { injuryIds } : {}),
  stageId: 700,
  matchIds: [matchId],
  readModelQueries: queries,
});

describe("赛程写操作入队伤停分片扫描（T6b1）", () => {
  it("单循环生成：入队 stage 扫描（含删除前快照的 injuryIds），不再直接入队读模型", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/tournaments/70/stages/700/generate", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ created: 28, rounds: 7 });

    expect(scans(sqlite)).toEqual([
      stageScan(700, "schedule_generate", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("双循环异步任务：消费后入队 stage 扫描，任务完成且无直接读模型", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE stage SET config_json = '{\"loops\":2}' WHERE id = 700").run();
    const res = await post(env, "/api/admin/tournaments/70/stages/700/generate", {});
    expect(res.status).toBe(202);
    // 请求路径只入队 schedule 任务，不直接入队读模型
    expect(readModelJobs(sqlite)).toEqual([]);
    expect(jobs(sqlite).map((j) => j.kind)).toEqual(["schedule"]);

    await drain(env);
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job")?.status).toBe("done");
    expect(scans(sqlite)).toEqual([
      stageScan(700, "schedule_generate", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    // 读模型只能由 scan 终态入队
    expect(readModelJobs(sqlite)).toEqual(["rebuild=toplists,stats&tid=70"]);
  });

  it("小组赛异步任务：消费后入队 stage 扫描", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/tournaments/70/stages/710/generate", {});
    expect(res.status).toBe(202);
    expect(readModelJobs(sqlite)).toEqual([]);
    expect(jobs(sqlite).map((j) => j.kind)).toEqual(["schedule"]);

    await drain(env);
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM schedule_job")?.status).toBe("done");
    expect(scans(sqlite)).toEqual([
      stageScan(710, "schedule_generate", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual(["rebuild=toplists,stats&tid=70"]);
  });

  it("挪组：删除旧对阵后入队 stage 扫描（group_move）", async () => {
    const { env, sqlite } = freshEnv();
    const res = await patch(env, "/api/admin/tournaments/70/stages/710/entries/600/group", { groupId: 901 });
    expect(res.status).toBe(200);

    expect(scans(sqlite)).toEqual([
      stageScan(710, "group_move", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("单场落场：入队 matches 扫描并带 matchIds", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/tournaments/70/stages/700/matches", {
      round: 2,
      homeEntryId: 604,
      awayEntryId: 605,
    });
    expect(res.status).toBe(201);
    const matchId = (await res.json()).id as number;

    expect(scans(sqlite)).toEqual([
      matchesScan(matchId, "schedule_add", ["rebuild=toplists&tid=70"]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("批量落场：入队 stage 扫描（schedule_bulk）且无直接读模型", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/tournaments/70/stages/700/matches/bulk", {
      round: 3,
      pairs: [
        { homeEntryId: 604, awayEntryId: 605 },
        { homeEntryId: 606, awayEntryId: 607 },
      ],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).created).toBe(2);

    expect(scans(sqlite)).toEqual([
      stageScan(700, "schedule_bulk", ["rebuild=toplists,stats&tid=70"]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("整批保存：删除与新增同批提交后入队 stage 扫描，带删除前快照的 injuryIds", async () => {
    const { env, sqlite } = freshEnv();
    const res = await put(env, "/api/admin/tournaments/70/stages/700/matches/batch", {
      adds: [
        { round: 4, homeEntryId: 600, awayEntryId: 604 },
        { round: 4, homeEntryId: 601, awayEntryId: 605 },
      ],
      deleteIds: [7001],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, created: 2, deleted: 1 });

    expect(scans(sqlite)).toEqual([
      stageScan(700, "schedule_bulk", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("删除单场：入队 matches 扫描（schedule_delete），快照保住已删除场次的 injuryIds", async () => {
    const { env, sqlite } = freshEnv();
    const res = await del(env, "/api/admin/tournaments/70/matches/7001");
    expect(res.status).toBe(200);

    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match WHERE id = 7001")?.n).toBe(0);
    expect(scans(sqlite)).toEqual([
      matchesScan(7001, "schedule_delete", ["rebuild=toplists&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("一键清除阶段：入队 stage 扫描（schedule_clear）", async () => {
    const { env, sqlite } = freshEnv();
    const res = await del(env, "/api/admin/tournaments/70/stages/700/matches");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match WHERE stage_id = 700")?.n).toBe(0);

    expect(scans(sqlite)).toEqual([
      stageScan(700, "schedule_clear", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("删除阶段：结构可编辑时入队 stage 扫描（stage_delete）", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE tournament SET status = 'registering' WHERE id = 70").run();
    const res = await del(env, "/api/admin/tournaments/70/stages/720");
    expect(res.status).toBe(200);

    expect(scans(sqlite)).toEqual([
      stageScan(720, "stage_delete", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("补全双循环：入队 stage 扫描（complete_double）", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/tournaments/70/stages/730/complete-double", {});
    expect(res.status).toBe(200);
    expect((await res.json()).created).toBe(6);

    expect(scans(sqlite)).toEqual([
      stageScan(730, "complete_double", ["rebuild=toplists,stats&tid=70"], [1]),
    ]);
    expect(readModelJobs(sqlite)).toEqual([]);
  });

  it("入队失败不回滚也不 500：写成功、无 job、console.warn 记 injury_schedule_scan_failed", async () => {
    const { env, sqlite } = freshEnv();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const res = await post(failingEnqueueEnv(env), "/api/admin/tournaments/70/stages/700/matches", {
        round: 2,
        homeEntryId: 604,
        awayEntryId: 605,
      });
      expect(res.status).toBe(201);
      expect(jobs(sqlite)).toEqual([]);
      expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM match WHERE stage_id = 700")?.n).toBe(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toBe("injury_schedule_scan_failed");
    } finally {
      warn.mockRestore();
    }
  });

  it("scan 跑完后由终态入队读模型（分片链路可被 JobRunnerDO 消费）", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/tournaments/70/stages/700/matches", {
      round: 2,
      homeEntryId: 600,
      awayEntryId: 604,
    });
    expect(res.status).toBe(201);
    const matchId = (await res.json()).id as number;

    await drain(env);
    expect(sqlGet<{ status: string }>(sqlite, "SELECT status FROM injury_recalc_scope")?.status).toBe("done");
    expect(readModelJobs(sqlite)).toEqual(["rebuild=toplists&tid=70"]);
    expect(jobs(sqlite).some((j) => j.kind === "injury-recalc" && j.status === "pending")).toBe(false);
    expect(matchId).toBeGreaterThan(0);
  });
});
