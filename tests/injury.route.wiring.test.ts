// §14.4 #8-#12 / §14.7 #8：逐入口运行时接线测试——赛程写成功后，同一请求返回前伤停派生数据已收敛。
// 完整 18 条 §9.1 触发矩阵（含只做源码接线断言的入口）见 tests/injury.trigger.matrix.test.ts。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { hashPassword } from "../worker/lib/crypto";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";
import { processBackgroundJobs } from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import type { Bindings } from "../worker/env";
import * as injuryTriggers from "../worker/lib/injuryTriggers";

let userHash = "";

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', ?, 'admin', 0, 0)")
    .run(userHash);
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (3, 'S3', 31)").run();
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (21, 1, 'S3 联赛', 'single_elim', 'running', 1, ?)")
    .run(iso);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (210, 21, 'elim', 1, '{\"legs\":1}')")
    .run();
  for (const [id, name] of [
    [21, "一队"],
    [22, "二队"],
    [23, "三队"],
    [24, "四队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 21, ?, ?)").run(2000 + id, id, id - 20);
  }
  insertPlayer(sqlite, { id: 2101, teamId: 21, name: "甲" });
  sqlite.prepare("UPDATE player SET history_synced_at = ? WHERE id = 2101").run(iso);
  const m = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, score_home, score_away,
                        kickoff_week, kickoff_day, kickoff_time)
     VALUES (?, 210, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  m.run(2100, 1, 2021, 2022, "finished", 2, 0, 1, 1, "12:00");
  m.run(2101, 2, 2021, 2023, "pending", null, null, 1, 2, "12:30");
  m.run(2102, 3, 2024, 2021, "pending", null, null, 2, 3, "14:00");
  m.run(2103, 4, 2023, 2024, "pending", null, null, 2, 4, "14:00");
  sqlite
    .prepare(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (300, 3, 21, 'league', 1, NULL, 1, 1, 7)`,
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (210, 1, 0, 300, 1)")
    .run();
  const pool = sqlite.prepare("INSERT INTO time_pool (season_id, phase, competition, day, slots) VALUES (3, 'autumn', 'top', ?, ?)");
  for (let day = 1; day <= 7; day += 1) {
    pool.run(day, JSON.stringify([{ time: "12:30", cap: 1 }, { time: "14:00", cap: 1 }]));
  }
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (9001, 2100, 2021, 2101, 'injury_minor', 30, 1)")
    .run();
  sqlite
    .prepare(
      `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day,
                           calendar_season_id, auto_expand, legacy_lifecycle)
       VALUES (1, 21, 2101, 9001, '脚踝扭伤', 2, 3, 3, 1, 0)`,
    )
    .run();
  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]]);
  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const call = (env: Record<string, unknown>, path: string, init?: RequestInit) =>
  app.request(path, { ...init, headers: { "Content-Type": "application/json", Cookie: "whl_session=tok-admin" } }, env);
const post = (env: Record<string, unknown>, path: string, body?: unknown) =>
  call(env, path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const patch = (env: Record<string, unknown>, path: string, body: unknown) =>
  call(env, path, { method: "PATCH", body: JSON.stringify(body) });
const put = (env: Record<string, unknown>, path: string, body: unknown) =>
  call(env, path, { method: "PUT", body: JSON.stringify(body) });

const missIds = (sqlite: DatabaseSync, injuryId = 1) =>
  (sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = ? ORDER BY match_id").all(injuryId) as unknown as { match_id: number }[]).map((r) => r.match_id);

const runQueue = (env: Record<string, unknown>) =>
  processBackgroundJobs(env.DB as unknown as D1Database, createJobHandlers(env as unknown as Bindings), {
    onlyKinds: ["injury-recalc"],
  });

const queuedJobs = (sqlite: DatabaseSync) =>
  sqlite
    .prepare("SELECT kind, payload, status FROM background_job ORDER BY id")
    .all() as unknown as Array<{ kind: string; payload: string; status: string }>;

// scan 只负责建 scope 并排第一个 chunk；后续 chunk 是独立任务，按 alarm 轮次消费。
async function drainInjuryJobs(env: Record<string, unknown>, sqlite: DatabaseSync) {
  for (let i = 0; i < 20; i += 1) {
    const pending = sqlite
      .prepare("SELECT COUNT(*) AS n FROM background_job WHERE kind = 'injury-recalc' AND status = 'pending'")
      .get() as { n: number };
    if (pending.n === 0) return;
    await runQueue(env);
  }
}

// 2101 是第 2 轮；夹具只为第 1 轮铺了窗口，matches scan 解析赛季需要它。
function addRoundTwoWindow(sqlite: DatabaseSync) {
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (210, 2, 0, 300, 2)",
    )
    .run();
}

beforeAll(async () => {
  userHash = await hashPassword("TestPass123");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("伤停触发路由接线（§14.4 #8-#12、§14.7 #8）", () => {
  it("PATCH 单场改期：请求内只入队 kickoff_patch scan，消费后缺阵行收敛", async () => {
    const { env, sqlite } = freshEnv();
    addRoundTwoWindow(sqlite);
    sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (1, 2101, 'auto')").run();

    const res = await patch(env, "/api/admin/tournaments/21/matches/2101/kickoff", {
      week: 2,
      day: 3,
      time: "14:00",
      reason: "测试改期",
    });
    expect(res.status).toBe(200);
    // T6b2：请求路径不再内联重算，返回时缺阵行仍是旧值
    expect(missIds(sqlite)).toEqual([2101]);
    const queued = queuedJobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe("injury-recalc");
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      scope: "matches",
      trigger: "kickoff_patch",
      matchIds: [2101],
    });

    await drainInjuryJobs(env, sqlite);
    expect(missIds(sqlite)).toEqual([]);
  });

  it("PATCH 清空开球时刻：请求内只入队 kickoff_clear scan，消费后缺阵行收敛", async () => {
    const { env, sqlite } = freshEnv();
    addRoundTwoWindow(sqlite);
    sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (1, 2101, 'auto')").run();

    const res = await patch(env, "/api/admin/tournaments/21/matches/2101/kickoff", {});
    expect(res.status).toBe(200);
    expect(missIds(sqlite)).toEqual([2101]);
    const queued = queuedJobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      scope: "matches",
      trigger: "kickoff_clear",
      matchIds: [2101],
    });

    await drainInjuryJobs(env, sqlite);
    expect(missIds(sqlite)).toEqual([]);
  });

  it("PUT /slots 整批保存后入队 stage 扫描（bracket_change），不再请求内重算", async () => {
    const { env, sqlite } = freshEnv();
    // 首轮只留两场且对位合法（伤停夹具里 team21 重复出场的 2102/2103 只用于窗口测试）。
    sqlite.prepare("DELETE FROM match WHERE id IN (2102, 2103)").run();
    sqlite.prepare("UPDATE match SET away_entry_id = 2023 WHERE id = 2101").run();

    const res = await put(env, "/api/admin/tournaments/21/stages/210/slots", {
      slots: [
        { homeEntryId: 2021, awayEntryId: 2022 },
        { homeEntryId: 2023, awayEntryId: 2024 },
      ],
    });
    expect(res.status).toBe(200);
    const jobs = sqlite
      .prepare("SELECT kind, payload FROM background_job ORDER BY id")
      .all() as unknown as { kind: string; payload: string }[];
    expect(jobs.map((j) => j.kind)).toEqual(["injury-recalc"]);
    expect(JSON.parse(jobs[0].payload)).toMatchObject({
      phase: "scan",
      scope: "stage",
      scopeKey: "210",
      generation: 0,
      trigger: "bracket_change",
      actorUserId: 1,
      stageId: 210,
      readModelQueries: ["rebuild=toplists,stats&tid=21"],
    });
  });

  it("scan 消费失败不挡已返回的赛程写入（§9.4）", async () => {
    const { env, sqlite } = freshEnv();
    addRoundTwoWindow(sqlite);
    sqlite.prepare("INSERT INTO injury_miss (injury_id, match_id, source) VALUES (1, 2101, 'auto')").run();
    const lifecycle = await import("../worker/lib/injuryLifecycle");
    vi.spyOn(lifecycle, "recalcInjuryLifecycle").mockRejectedValue(new Error("boom"));

    const res = await patch(env, "/api/admin/tournaments/21/matches/2101/kickoff", {
      week: 2,
      day: 3,
      time: "14:00",
      reason: "测试改期",
    });
    expect(res.status).toBe(200);
    await drainInjuryJobs(env, sqlite);
    // 单条重算异常被 chunk 吞掉并计入 failed 统计：缺阵行保持旧值，后台任务照常收尾
    expect(missIds(sqlite)).toEqual([2101]);
    expect(
      queuedJobs(sqlite)
        .filter((job) => job.kind === "injury-recalc")
        .every((job) => job.status === "done"),
    ).toBe(true);
  });

  it("50 条自动登记不再在请求内重算：只入队一条 scan（§14.4 #11）", async () => {
    const { env, sqlite } = freshEnv();
    const ev = sqlite.prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, 2100, 2021, 2101, 'injury_minor', ?, 1)",
    );
    const ins = sqlite.prepare(
      `INSERT INTO injury (team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand, legacy_lifecycle)
       VALUES (21, 2101, ?, '脚踝扭伤', 2, 3, 3, 1, 0)`,
    );
    for (let i = 0; i < 50; i += 1) {
      const eventId = 9100 + i;
      ev.run(eventId, 40 + i);
      ins.run(eventId);
    }

    const res = await patch(env, "/api/admin/tournaments/21/matches/2101/kickoff", {
      week: 1,
      day: 2,
      time: "12:30",
      reason: "预算测试",
    });
    expect(res.status).toBe(200);
    // 请求路径零重算：51 条伤停都还没算过，只留下一条 matches scan
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury WHERE last_recalc_at IS NOT NULL").get()).toEqual({ n: 0 });
    const queued = queuedJobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe("injury-recalc");
    expect(JSON.parse(queued[0].payload)).toMatchObject({ scope: "matches", trigger: "kickoff_patch" });
  });

  it("赛事归档只入队 tournament_archive scan（含删除前快照 ids）", async () => {
    const { env, sqlite } = freshEnv();

    const res = await post(env, "/api/admin/tournaments/21/transition", { to: "archived" });
    if (res.status !== 200) throw new Error(`archive ${res.status}: ${await res.text()}`);
    expect(res.status).toBe(200);
    const queued = queuedJobs(sqlite);
    expect(queued).toHaveLength(1);
    expect(queued[0].kind).toBe("injury-recalc");
    expect(JSON.parse(queued[0].payload)).toMatchObject({
      scope: "tournament",
      trigger: "tournament_archive",
      tournamentId: 21,
      injuryIds: [1],
      readModelQueries: ["rebuild=all&tid=21"],
    });
  });

  it("赛季排期 archive / publish 不触发伤停重算（§14.7 #8）", async () => {
    const { env: env2, sqlite } = freshEnv();
    sqlite.prepare("DELETE FROM match WHERE id IN (2100, 2102, 2103)").run();
    sqlite.prepare("UPDATE match SET kickoff_week = 1, kickoff_day = 3, kickoff_time = '12:00' WHERE id = 2101").run();
    const matches = vi.spyOn(injuryTriggers, "recalcInjuriesForMatches");
    const stages = vi.spyOn(injuryTriggers, "recalcInjuriesForStage");
    const tournaments = vi.spyOn(injuryTriggers, "recalcInjuriesForTournament");

    const archived = await post(env2, "/api/admin/seasons/3/schedule/archive");
    expect(archived.status).toBe(200);
    const published = await post(env2, "/api/admin/seasons/3/schedule/publish", { revision: 1 });
    if (published.status !== 200) throw new Error(`publish ${published.status}: ${await published.text()}`);
    expect(published.status).toBe(200);

    expect(matches).not.toHaveBeenCalled();
    expect(stages).not.toHaveBeenCalled();
    expect(tournaments).not.toHaveBeenCalled();
  });
});
