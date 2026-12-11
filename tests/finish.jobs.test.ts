// finish 任务原语（finish design §4/§7.1）：payload 解析、finish_job 读面、
// generation 守卫与 phase checkpoint。这里只验证语句形状和 SQLite 上的真实语义。
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  buildFinishCheckpointStmt,
  buildFinishJobGuardStmt,
  parseFinishPayload,
  readFinishJob,
  type FinishJobRow,
} from "../worker/lib/finish-jobs";
import { createTestDb, sqlGet } from "./d1";

const OLD_TIME = "2026-12-11T00:00:00.000Z";

const normalize = (sql: string): string => sql.replace(/\s+/g, " ").trim();

type FakeStmt = {
  _sql: string;
  _args: unknown[];
  bind: (...values: unknown[]) => FakeStmt;
  first: () => Promise<unknown>;
  all: () => Promise<unknown>;
  run: () => Promise<unknown>;
  raw: () => Promise<unknown>;
};

function captureD1() {
  const make = (sql: string, args: unknown[]): FakeStmt => ({
    _sql: sql,
    _args: args,
    bind: (...values) => make(sql, values),
    first: async () => null,
    all: async () => ({ results: [] }),
    run: async () => ({ meta: { changes: 1 } }),
    raw: async () => [],
  });
  return { db: { prepare: (sql: string) => make(sql, []) } as unknown as D1Database };
}

function seedTournamentStage(sqlite: DatabaseSync): void {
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
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)")
    .run();
}

function insertJob(
  sqlite: DatabaseSync,
  overrides: { generation?: number; status?: string; phase?: string; attempts?: number } = {},
): void {
  sqlite
    .prepare(
      `INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, attempts, created_at, updated_at)
       VALUES (70, 7, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      overrides.generation ?? 1,
      overrides.status ?? "pending",
      overrides.phase ?? "standings",
      overrides.attempts ?? 0,
      OLD_TIME,
      OLD_TIME,
    );
}

type JobRecord = {
  phase: string;
  status: string;
  attempts: number;
  cursor_json: string | null;
  last_match_id: number | null;
  updated_at: string;
};

function getJob(sqlite: DatabaseSync): JobRecord {
  const row = sqlGet<JobRecord>(sqlite, "SELECT * FROM finish_job WHERE stage_id = 70");
  if (!row) throw new Error("finish_job 未插入");
  return row;
}

describe("parseFinishPayload", () => {
  it("接受全部 phase 与正整数字段", () => {
    const phases = ["standings", "advance", "autofill", "restat", "reports", "cron", "done"] as const;
    for (const phase of phases) {
      expect(parseFinishPayload(`12:3:${phase}`)).toEqual({ stageId: 12, generation: 3, phase });
    }
  });

  const invalidPayloads = [
    "",
    "12",
    "12:3",
    "12:3:standings:extra",
    "12:3:",
    ":3:standings",
    "12::standings",
    "a:3:standings",
    "12:b:standings",
    "12:3:unknown",
    "12:3:STANDINGS",
    "0:3:standings",
    "12:0:standings",
    "-1:3:standings",
    "12:-3:standings",
    "1.5:3:standings",
    "12:3.5:standings",
    "+12:3:standings",
    " 12:3:standings",
    "12:3:standings ",
    // payload 是完成任务的唯一键，非规范写法会绕过去重，必须拒绝
    "012:3:standings",
    "12:03:standings",
    "99999999999999999999:1:standings",
  ];

  it.each(invalidPayloads)("非法 payload %s 抛 invalid_finish_payload", (payload) => {
    expect(() => parseFinishPayload(payload)).toThrowError("invalid_finish_payload");
  });
});

describe("readFinishJob", () => {
  it("按 camelCase 映射全部字段，不存在时返回 null", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    sqlite
      .prepare(
        `INSERT INTO finish_job (
           stage_id, tournament_id, generation, status, phase, cursor_json, attempts,
           last_match_id, last_round, last_actor_user_id, last_origin, injury_ids_json,
           last_error, last_query_count, last_elapsed_ms, injuries_deferred,
           read_model_pending, injury_recover_attempts, cron_enqueued_at, created_at, updated_at
         ) VALUES (70, 7, 2, 'running', 'autofill', '{"filled":[71]}', 1,
                   800, 3, 9, 'admin', '[5,6]',
                   'boom', 7, 1234, 1,
                   0, 2, ?, ?, ?)`,
      )
      .run(OLD_TIME, OLD_TIME, OLD_TIME);

    const expected: FinishJobRow = {
      stageId: 70,
      tournamentId: 7,
      generation: 2,
      status: "running",
      phase: "autofill",
      cursorJson: '{"filled":[71]}',
      attempts: 1,
      lastMatchId: 800,
      lastRound: 3,
      lastActorUserId: 9,
      lastOrigin: "admin",
      injuryIdsJson: "[5,6]",
      lastError: "boom",
      lastQueryCount: 7,
      lastElapsedMs: 1234,
      injuriesDeferred: 1,
      readModelPending: 0,
      injuryRecoverAttempts: 2,
      cronEnqueuedAt: OLD_TIME,
      createdAt: OLD_TIME,
      updatedAt: OLD_TIME,
    };

    expect(await readFinishJob(db, 70)).toEqual(expected);
    expect(await readFinishJob(db, 999)).toBeNull();
  });
});

describe("buildFinishJobGuardStmt", () => {
  it("使用设计规定的 upsert 语句并绑定 (stageId,generation)", () => {
    const { db } = captureD1();
    const stmt = buildFinishJobGuardStmt(db, 70, 3) as unknown as FakeStmt;

    expect(normalize(stmt._sql)).toBe(
      "INSERT INTO finish_job_guard(stage_id,generation) VALUES(?,?) ON CONFLICT(stage_id) DO UPDATE SET generation=excluded.generation",
    );
    expect(stmt._args).toEqual([70, 3]);
  });

  it("作为 batch 第一条时，新 generation 随整批生效", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { generation: 2 });

    await db.batch([
      buildFinishJobGuardStmt(db, 70, 2),
      db.prepare("UPDATE finish_job SET phase = 'advance' WHERE stage_id = 70"),
    ]);

    expect(sqlGet(sqlite, "SELECT * FROM finish_job_guard WHERE stage_id = 70")).toEqual({
      stage_id: 70,
      generation: 2,
    });
    expect(getJob(sqlite).phase).toBe("advance");
  });

  it("旧 generation 的守卫会让整批回滚", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { generation: 3 });
    await db.batch([buildFinishJobGuardStmt(db, 70, 3)]);

    await expect(
      db.batch([
        buildFinishJobGuardStmt(db, 70, 2),
        db.prepare("UPDATE finish_job SET phase = 'advance' WHERE stage_id = 70"),
      ]),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    expect(getJob(sqlite).phase).toBe("standings");
    expect(sqlGet<{ generation: number }>(sqlite, "SELECT generation FROM finish_job_guard WHERE stage_id = 70"))
      .toMatchObject({ generation: 3 });
  });
});

describe("buildFinishCheckpointStmt", () => {
  it("SQL 只更新当前 generation/phase，且只命中 pending/running", () => {
    const { db } = captureD1();
    const stmt = buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 3, phase: "standings" },
      "advance",
    ) as unknown as FakeStmt;
    const sql = normalize(stmt._sql);

    expect(sql).toContain("UPDATE finish_job SET phase = ?, status = ?, attempts = 0, updated_at = ?");
    expect(sql).toContain("WHERE stage_id = ? AND generation = ? AND phase = ? AND status IN ('pending','running')");
    expect(stmt._args[0]).toBe("advance");
    expect(stmt._args[1]).toBe("pending");
    expect(stmt._args.slice(-3)).toEqual([70, 3, "standings"]);
    expect(stmt._args).toHaveLength(6); // phase/status/updated_at + 3 个 where 参数
  });

  it("nextPhase 为 done 时直接标记 done", () => {
    const { db } = captureD1();
    const stmt = buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "reports" },
      "done",
    ) as unknown as FakeStmt;

    expect(normalize(stmt._sql)).toContain("UPDATE finish_job SET phase = ?, status = ?, attempts = 0");
    expect(stmt._args[0]).toBe("done");
    expect(stmt._args[1]).toBe("done");
  });

  it("失败 checkpoint 增加 attempts 并写入 failed", () => {
    const { db } = captureD1();
    const stmt = buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "standings",
      { status: "failed", lastError: "boom" },
    ) as unknown as FakeStmt;
    const sql = normalize(stmt._sql);

    expect(sql).toContain("attempts = attempts + 1");
    expect(sql).not.toContain("attempts = 0");
    expect(stmt._args[1]).toBe("failed");
    expect(sql).toContain("last_error = ?");
    expect(stmt._args).toContain("boom");
  });

  it("patch 的字段按列名逐个绑定，未提供的字段不写", () => {
    const { db } = captureD1();
    const stmt = buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "autofill",
      {
        cursorJson: '{"index":1}',
        lastMatchId: 800,
        lastRound: 3,
        lastActorUserId: 9,
        lastOrigin: "admin",
        injuryIdsJson: "[5]",
        lastError: null,
        lastQueryCount: 7,
        lastElapsedMs: 1234,
        injuriesDeferred: 1,
        readModelPending: 0,
        cronEnqueuedAt: null,
      },
    ) as unknown as FakeStmt;
    const sql = normalize(stmt._sql);

    for (const column of [
      "cursor_json = ?",
      "last_match_id = ?",
      "last_round = ?",
      "last_actor_user_id = ?",
      "last_origin = ?",
      "injury_ids_json = ?",
      "last_error = ?",
      "last_query_count = ?",
      "last_elapsed_ms = ?",
      "injuries_deferred = ?",
      "read_model_pending = ?",
      "cron_enqueued_at = ?",
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).not.toContain("tournament_id = ?");
    expect(stmt._args).toContain('{"index":1}');
    expect(stmt._args).toContain(800);
    expect(stmt._args).toContain(null);
  });

  it("patch 显式 attempts 时覆盖默认的重置/自增", () => {
    const { db } = captureD1();
    const stmt = buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "standings",
      { attempts: 7 },
    ) as unknown as FakeStmt;

    expect(normalize(stmt._sql)).toContain("attempts = ?");
    expect(normalize(stmt._sql)).not.toContain("attempts = attempts + 1");
    expect(stmt._args).toContain(7);
  });

  it("成功推进后重置 attempts、写 nextPhase 并刷新 updated_at", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { attempts: 2 });

    await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "advance",
      { cursorJson: '{"stageIds":[70],"index":0}', lastMatchId: 800 },
    ).run();

    const row = getJob(sqlite);
    expect(row).toMatchObject({
      phase: "advance",
      status: "pending",
      attempts: 0,
      cursor_json: '{"stageIds":[70],"index":0}',
      last_match_id: 800,
    });
    expect(row.updated_at).not.toBe(OLD_TIME);
  });

  it("运行中的任务推进时回到 pending", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { status: "running", attempts: 1 });

    await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "reports",
    ).run();

    expect(getJob(sqlite)).toMatchObject({ phase: "reports", status: "pending", attempts: 0 });
  });

  it("done phase 标记 done", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { status: "running" });

    await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "done",
    ).run();

    expect(getJob(sqlite)).toMatchObject({ phase: "done", status: "done", attempts: 0 });
  });

  it("旧 generation 不触碰任务行", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { generation: 2, status: "running" });

    const result = await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "advance",
    ).run();

    expect(result.meta.changes).toBe(0);
    expect(getJob(sqlite)).toMatchObject({ phase: "standings", status: "running" });
  });

  it("phase 不匹配时不触碰任务行", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { generation: 1, phase: "standings", status: "running" });

    const result = await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "advance" },
      "reports",
    ).run();

    expect(result.meta.changes).toBe(0);
    expect(getJob(sqlite)).toMatchObject({ phase: "standings", status: "running" });
  });

  it.each(["failed", "conflict"])("%s 状态的任务行永远不会被覆盖", async (status) => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { status });

    const result = await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "advance",
    ).run();

    expect(result.meta.changes).toBe(0);
    expect(getJob(sqlite)).toMatchObject({ phase: "standings", status });
  });

  it("失败 checkpoint 在真实库上自增 attempts 并记录错误", async () => {
    const { sqlite, db } = createTestDb();
    seedTournamentStage(sqlite);
    insertJob(sqlite, { status: "running", attempts: 1 });

    await buildFinishCheckpointStmt(
      db,
      { stageId: 70, generation: 1, phase: "standings" },
      "standings",
      { status: "failed", lastError: "boom" },
    ).run();

    expect(getJob(sqlite)).toMatchObject({ phase: "standings", status: "failed", attempts: 2 });
    expect(
      sqlGet<{ last_error: string }>(sqlite, "SELECT last_error FROM finish_job WHERE stage_id = 70"),
    ).toMatchObject({ last_error: "boom" });
  });
});
