// finish_job 超时判死（T7）：alarm 中途崩掉/被杀时任务行会停在 running，
// 之后每次 alarm 都会因为 `status='running'` 的幂等检查永远跳过它。
// reaper 只把「超时且仍在 running」的行置 failed/stale；pending（排队）、
// 新鲜 running 与终态行一律不动，也不删行（保留现场供人工排查）。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { reapStaleFinishJobs } from "../worker/lib/finish-jobs";
import { createTestDb, sqlAll, sqlGet } from "./d1";

const CUTOFF = "2026-12-11T12:00:00.000Z";
const OLD = "2026-12-11T11:59:00.000Z";
const FRESH = "2026-12-11T12:01:00.000Z";

function seedTournament(sqlite: DatabaseSync): void {
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(OLD);
}

function insertFinishJob(
  sqlite: DatabaseSync,
  stageId: number,
  status: string,
  updatedAt: string,
): void {
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, 7, 'round_robin', 1)")
    .run(stageId);
  sqlite
    .prepare(
      `INSERT INTO finish_job
         (stage_id, tournament_id, generation, status, phase, attempts, last_error, created_at, updated_at)
       VALUES (?, 7, 1, ?, 'standings', 1, NULL, ?, ?)`,
    )
    .run(stageId, status, OLD, updatedAt);
}

const statusOf = (sqlite: DatabaseSync, stageId: number) =>
  sqlGet<{
    status: string;
    phase: string;
    attempts: number;
    last_error: string | null;
    updated_at: string;
  }>(
    sqlite,
    "SELECT status, phase, attempts, last_error, updated_at FROM finish_job WHERE stage_id = ?",
    stageId,
  );

describe("reapStaleFinishJobs", () => {
  it("只把超时的 running 行置 failed/stale：pending、新鲜 running、终态都不动", async () => {
    const { db, sqlite } = createTestDb();
    seedTournament(sqlite);
    insertFinishJob(sqlite, 70, "running", OLD); // 崩溃残留 → 判死
    insertFinishJob(sqlite, 71, "pending", OLD); // 排队中，可能下一秒就被领取 → 不动
    insertFinishJob(sqlite, 72, "running", FRESH); // 刚被领取，仍在跑 → 不动
    insertFinishJob(sqlite, 73, "done", OLD);
    insertFinishJob(sqlite, 74, "failed", OLD);
    insertFinishJob(sqlite, 75, "conflict", OLD);

    const reaped = await reapStaleFinishJobs(db, CUTOFF);

    expect(reaped).toBe(1);
    expect(statusOf(sqlite, 70)).toMatchObject({
      status: "failed",
      phase: "standings",
      attempts: 1,
      last_error: "stale",
    });
    expect(statusOf(sqlite, 70)?.updated_at).not.toBe(OLD);
    expect(statusOf(sqlite, 71)).toMatchObject({
      status: "pending",
      last_error: null,
      updated_at: OLD,
    });
    expect(statusOf(sqlite, 72)).toMatchObject({ status: "running", updated_at: FRESH });
    expect(statusOf(sqlite, 73)?.status).toBe("done");
    expect(statusOf(sqlite, 74)?.status).toBe("failed");
    expect(statusOf(sqlite, 75)?.status).toBe("conflict");
    // 不删行：六条任务行全部保留现场。
    expect(
      sqlAll<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM finish_job")[0]?.n,
    ).toBe(6);
  });

  it("没有超时的 running 行时返回 0，不误改任何行", async () => {
    const { db, sqlite } = createTestDb();
    seedTournament(sqlite);
    insertFinishJob(sqlite, 70, "pending", OLD);
    insertFinishJob(sqlite, 71, "running", FRESH);
    const before = sqlAll<Record<string, unknown>>(sqlite, "SELECT * FROM finish_job ORDER BY stage_id");

    const reaped = await reapStaleFinishJobs(db, CUTOFF);

    expect(reaped).toBe(0);
    expect(sqlAll<Record<string, unknown>>(sqlite, "SELECT * FROM finish_job ORDER BY stage_id")).toEqual(
      before,
    );
  });
});
