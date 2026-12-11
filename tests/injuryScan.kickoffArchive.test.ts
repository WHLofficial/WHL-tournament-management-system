// T6b2：开球/赛季/归档/删除从内联重算改走 injury-recalc scan 的聚焦测试。
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";
import { call as seasonCall, post as seasonPost } from "./kickoff-season.fixtures";
import { poolRows } from "../worker/lib/kickoffCalendar";
import {
  enqueueMatchesInjuryScans,
  enqueueTournamentInjuryScan,
} from "../worker/lib/injury-scan-triggers";
import { parseInjuryRecalcPayload } from "../worker/lib/injury-recalc";
import { processBackgroundJobs } from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import type { Bindings } from "../worker/env";

const ISO = "2026-01-01T00:00:00Z";

function baseEnv(sqlite: DatabaseSync): Record<string, unknown> {
  return {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
}

function seedAdmin(sqlite: DatabaseSync) {
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)",
    )
    .run();
}

function payloads(sqlite: DatabaseSync) {
  return (
    sqlite
      .prepare("SELECT kind, payload, status FROM background_job ORDER BY id")
      .all() as unknown as Array<{ kind: string; payload: string; status: string }>
  ).map((row) => ({
    ...row,
    // 只解析 scan 的 JSON；read-model 的 payload 是查询串。
    payload: row.payload.startsWith("{") ? JSON.parse(row.payload) : row.payload,
  }));
}

async function drainInjuryJobs(env: Record<string, unknown>, sqlite: DatabaseSync) {
  for (let i = 0; i < 20; i += 1) {
    const pending = sqlite
      .prepare("SELECT COUNT(*) AS n FROM background_job WHERE kind = 'injury-recalc' AND status = 'pending'")
      .get() as { n: number };
    if (pending.n === 0) return;
    await processBackgroundJobs(env.DB as unknown as D1Database, createJobHandlers(env as unknown as Bindings), {
      onlyKinds: ["injury-recalc"],
    });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("matches scan 入队", () => {
  it("按 200 个 match id 拆 scan，id 去重排序，读模型原样带在每条 payload", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const env = baseEnv(sqlite);
    const ids = Array.from({ length: 201 }, (_, i) => 500 - i);
    await enqueueMatchesInjuryScans(env, {
      matchIds: [...ids, 500],
      trigger: "kickoff_commit",
      actorUserId: 7,
      readModelQueries: ["rebuild=toplists,stats&tid=9"],
    });
    const queued = payloads(sqlite);
    expect(queued).toHaveLength(2);
    expect(queued.every((row) => row.kind === "injury-recalc")).toBe(true);
    expect(queued[0].payload).toMatchObject({
      scope: "matches",
      generation: 0,
      trigger: "kickoff_commit",
      actorUserId: 7,
      readModelQueries: ["rebuild=toplists,stats&tid=9"],
    });
    const first = queued[0].payload.matchIds as number[];
    const second = queued[1].payload.matchIds as number[];
    expect(first).toHaveLength(200);
    expect(second).toEqual([500]);
    expect(first[0]).toBe(300);
    expect(first[first.length - 1]).toBe(499);
    expect([...first, ...second]).toEqual(ids.sort((a, b) => a - b));
  });
});

describe("tournament scan 的归档触发器", () => {
  it("archive 与 tournament_archive 都允许不带 stageId（normalizeDescriptor 修复）", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const env = baseEnv(sqlite);
    await enqueueTournamentInjuryScan(env, {
      tournamentId: 9,
      trigger: "archive",
      injuryIds: [1],
      readModelQueries: ["rebuild=all&tid=9"],
    });
    await enqueueTournamentInjuryScan(env, {
      tournamentId: 9,
      trigger: "tournament_archive",
      injuryIds: [],
      readModelQueries: ["rebuild=all&tid=9"],
    });
    const queued = payloads(sqlite);
    expect(queued).toHaveLength(2);
    for (const job of queued) {
      expect(job.payload).not.toHaveProperty("stageId");
      const parsed = parseInjuryRecalcPayload(JSON.stringify(job.payload));
      expect(parsed.phase).toBe("scan");
      if (parsed.phase === "scan") {
        expect(parsed.descriptor.scope).toBe("tournament");
        expect(parsed.descriptor.tournamentId).toBe(9);
      }
    }
    expect(queued.map((job) => job.payload.trigger)).toEqual(["archive", "tournament_archive"]);
  });
});

function singleSeasonEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  seedAdmin(sqlite);
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (13, 1, 'S9 | 顶级联赛', 'round_robin', 'running', 1, ?)",
    )
    .run(ISO);
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (131, 13, 'round_robin', 1)").run();
  for (const [id, name] of [
    [1, "红队"],
    [2, "蓝队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, ISO);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 13, ?, ?)").run(900 + id, id, id);
  }
  const insertPool = sqlite.prepare(
    "INSERT INTO time_pool (season_id, phase, competition, day, slots) VALUES (1, ?, ?, ?, ?)",
  );
  for (const row of poolRows()) insertPool.run(row.phase, row.competition, row.day, JSON.stringify(row.slots));
  sqlite
    .prepare(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (10, 1, 13, 'league', 11, NULL, 12, 6, 7)`,
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (131, 11, 0, 10, 11)")
    .run();
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status)
       VALUES (1, 131, 11, 1, 901, 902, 'pending')`,
    )
    .run();
  return { env: baseEnv(sqlite), sqlite };
}

describe("赛季提交的单赛事读模型", () => {
  it("赛季只归属一个赛事时 scan 带 rebuild=toplists,stats&tid=13", async () => {
    const { env, sqlite } = singleSeasonEnv();
    const previewRes = await seasonPost(env, "/api/admin/seasons/1/schedule/preview");
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { candidates: Array<{ key: string; hash: string }> };
    const pick = preview.candidates[0];

    const res = await seasonPost(env, "/api/admin/seasons/1/schedule/commit", {
      key: pick.key,
      hash: pick.hash,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const queued = payloads(sqlite).filter((row) => row.kind === "injury-recalc");
    expect(queued).toHaveLength(1);
    expect(queued[0].payload).toMatchObject({
      scope: "matches",
      trigger: "season_commit",
      readModelQueries: ["rebuild=toplists,stats&tid=13"],
    });
  });
});

describe("删除赛事前的伤停快照", () => {
  it("draft 赛事删除后入队 tournament scan，带删除前 injuryIds 且消费不因赛事消失失败", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    seedAdmin(sqlite);
    sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (3, 'S3', 31)").run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (31, 1, '待删赛事', 'single_elim', 'draft', 1, ?)",
      )
      .run(ISO);
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (310, 31, 'elim', 1, '{\"legs\":1}')")
      .run();
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (41, 1, '一队', ?)").run(ISO);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (2001, 31, 41, 1)").run();
    insertPlayer(sqlite, { id: 4101, teamId: 41, name: "甲" });
    sqlite.prepare("UPDATE player SET history_synced_at = ? WHERE id = 4101").run(ISO);
    sqlite
      .prepare(
        `INSERT INTO match (id, stage_id, round, slot, home_entry_id, status)
         VALUES (3100, 310, 1, 1, 2001, 'finished')`,
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (5001, 3100, 2001, 4101, 'injury_minor', 10, 1)",
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand, legacy_lifecycle)
         VALUES (1, 41, 4101, 5001, '脚踝扭伤', 2, 3, 3, 1, 0)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
         VALUES (301, 3, 31, 'league', 1, NULL, 1, 1, 7)`,
      )
      .run();
    sqlite
      .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (310, 1, 0, 301, 1)")
      .run();
    const env = baseEnv(sqlite);

    const del = await seasonCall(env, "/api/admin/tournaments/31", { method: "DELETE" });
    expect(del.status, await del.clone().text()).toBe(200);
    expect(sqlite.prepare("SELECT id FROM tournament WHERE id = 31").get()).toBeUndefined();
    const queued = payloads(sqlite).filter((row) => row.kind === "injury-recalc");
    expect(queued).toHaveLength(1);
    expect(queued[0].payload).toMatchObject({
      scope: "tournament",
      trigger: "tournament_archive",
      tournamentId: 31,
      injuryIds: [1],
      readModelQueries: ["rebuild=all&tid=31"],
    });

    await drainInjuryJobs(env, sqlite);
    const statuses = payloads(sqlite).filter((row) => row.kind === "injury-recalc").map((row) => row.status);
    expect(statuses.every((status) => status === "done")).toBe(true);
  });
});
