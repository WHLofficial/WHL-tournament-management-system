// finish 异步 + 伤停分片迁移（0047/0048）口径测试。
// 真库（node:sqlite + 全部迁移）上钉四件事：
//   1) 四张表与四个索引存在（plan Task 1 Interfaces）
//   2) finish_job 列/默认值与 finish design §4 一致
//   3) finish_job_guard 的组合外键 (stage_id,generation) 指向 finish_job，
//      且 generation 更新/父行删除两个方向都级联（不是只看 DDL 文本）
//   4) injury_recalc_scope 列、默认值与唯一键按 injury design §4.1
import { describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createTestDb, sqlAll, sqlGet } from "./d1";

type Sqlite = DatabaseSync;
type ColumnRow = { name: string };
type FkRow = {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
  on_update: string;
  on_delete: string;
};

const ISO = "2026-12-11T00:00:00.000Z";

function columns(sqlite: Sqlite, table: string): string[] {
  return sqlAll<ColumnRow>(sqlite, `PRAGMA table_info(${table})`).map((r) => r.name);
}

function count(sqlite: Sqlite, sql: string, ...params: Array<string | number>): number {
  return sqlGet<{ n: number }>(sqlite, sql, ...params)?.n ?? 0;
}

// 最小 finish 夹具：用户/球队/赛事/两个阶段/报名/三场比赛。
function seed(sqlite: Sqlite): void {
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role) VALUES (1, '管理员', 'a@example.com', 'x', 'admin')",
    )
    .run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(ISO);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(ISO);
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)",
    )
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (71, 7, 'round_robin', 2)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (800, 70, 1, 1, 500, 501, 'finished')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (801, 70, 1, 2, 501, 500, 'finished')",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (810, 71, 1, 1, 500, 501, 'pending')",
    )
    .run();
}

function insertJob(sqlite: Sqlite, stageId: number, generation = 1): void {
  sqlite
    .prepare(
      "INSERT INTO finish_job (stage_id, tournament_id, generation, created_at, updated_at) VALUES (?, 7, ?, ?, ?)",
    )
    .run(stageId, generation, ISO, ISO);
}

function insertGuard(sqlite: Sqlite, stageId: number, generation: number): void {
  sqlite
    .prepare("INSERT INTO finish_job_guard (stage_id, generation) VALUES (?, ?)")
    .run(stageId, generation);
}

function insertJobMatch(sqlite: Sqlite, stageId: number, generation: number, matchId: number): void {
  sqlite
    .prepare("INSERT INTO finish_job_match (stage_id, generation, match_id, created_at) VALUES (?, ?, ?, ?)")
    .run(stageId, generation, matchId, ISO);
}

describe("0047/0048 迁移：表与索引", () => {
  it("四张表都存在", () => {
    const { sqlite } = createTestDb();
    const rows = sqlAll<{ name: string }>(
      sqlite,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('finish_job','finish_job_match','finish_job_guard','injury_recalc_scope') ORDER BY name",
    );
    expect(rows.map((r) => r.name)).toEqual([
      "finish_job",
      "finish_job_guard",
      "finish_job_match",
      "injury_recalc_scope",
    ]);
  });

  it("finish 三个索引与伤停状态索引都存在，generation 索引是唯一索引", () => {
    const { sqlite } = createTestDb();
    const names = sqlAll<{ name: string }>(
      sqlite,
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_finish_job_status','idx_finish_job_tournament_status','ux_finish_job_generation','idx_injury_recalc_scope_status') ORDER BY name",
    ).map((r) => r.name);
    expect(names).toEqual([
      "idx_finish_job_status",
      "idx_finish_job_tournament_status",
      "idx_injury_recalc_scope_status",
      "ux_finish_job_generation",
    ]);
    const ux = sqlAll<{ name: string; unique: number }>(sqlite, "PRAGMA index_list(finish_job)").find(
      (r) => r.name === "ux_finish_job_generation",
    );
    expect(ux?.unique).toBe(1);
  });
});

describe("0047 finish_job 表口径", () => {
  it("列与 finish design §4 一致", () => {
    const { sqlite } = createTestDb();
    expect(columns(sqlite, "finish_job")).toEqual([
      "stage_id",
      "tournament_id",
      "generation",
      "status",
      "phase",
      "cursor_json",
      "attempts",
      "last_match_id",
      "last_round",
      "last_actor_user_id",
      "last_origin",
      "injury_ids_json",
      "last_error",
      "last_query_count",
      "last_elapsed_ms",
      "injuries_deferred",
      "read_model_pending",
      "injury_recover_attempts",
      "cron_enqueued_at",
      "created_at",
      "updated_at",
    ]);
  });

  it("最小插入取到设计默认值", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 70);
    const row = sqlGet<{
      generation: number;
      status: string;
      phase: string;
      attempts: number;
      injuries_deferred: number;
      read_model_pending: number;
      injury_recover_attempts: number;
    }>(sqlite, "SELECT * FROM finish_job WHERE stage_id = 70");
    expect(row).toMatchObject({
      generation: 1,
      status: "pending",
      phase: "standings",
      attempts: 0,
      injuries_deferred: 0,
      read_model_pending: 1,
      injury_recover_attempts: 0,
    });
  });
});

describe("0047 finish_job_guard 组合外键", () => {
  it("外键指向 finish_job(stage_id,generation)，两个方向都是 CASCADE", () => {
    const { sqlite } = createTestDb();
    const fks = sqlAll<FkRow>(sqlite, "PRAGMA foreign_key_list(finish_job_guard)");
    expect(fks).toHaveLength(2);
    expect(fks.map((r) => r.table)).toEqual(["finish_job", "finish_job"]);
    expect(fks.map((r) => r.from).sort()).toEqual(["generation", "stage_id"]);
    expect(fks.map((r) => r.to).sort()).toEqual(["generation", "stage_id"]);
    for (const fk of fks) {
      expect(fk.on_update).toBe("CASCADE");
      expect(fk.on_delete).toBe("CASCADE");
    }
  });

  it("generation 更新时 guard 与 finish_job_match 跟随到新代", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 70);
    insertGuard(sqlite, 70, 1);
    insertJobMatch(sqlite, 70, 1, 800);

    sqlite.prepare("UPDATE finish_job SET generation = 2, updated_at = ? WHERE stage_id = 70").run(ISO);

    expect(
      sqlGet<{ generation: number }>(sqlite, "SELECT generation FROM finish_job_guard WHERE stage_id = 70")
        ?.generation,
    ).toBe(2);
    expect(
      sqlAll<{ generation: number }>(sqlite, "SELECT generation FROM finish_job_match WHERE stage_id = 70").map(
        (r) => r.generation,
      ),
    ).toEqual([2]);
  });

  it("旧 generation 的写入被外键拒绝（阶段批次 abort 的依据）", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 70);
    insertJob(sqlite, 71, 5);
    sqlite.prepare("UPDATE finish_job SET generation = 2 WHERE stage_id = 70").run();

    // guard：父行只有 (71,5)，(71,4) 不存在
    expect(() => insertGuard(sqlite, 71, 4)).toThrow(/FOREIGN KEY constraint failed/i);
    // finish_job_match：父行已到 generation 2，旧代 1 不能再插入
    expect(() => insertJobMatch(sqlite, 70, 1, 801)).toThrow(/FOREIGN KEY constraint failed/i);
  });

  it("finish_job_match 主键拒绝同阶段同代重复 match", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 70);
    insertJobMatch(sqlite, 70, 1, 800);

    expect(() => insertJobMatch(sqlite, 70, 1, 800)).toThrow(/UNIQUE constraint failed/i);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE stage_id = 70")).toBe(1);
  });

  it("删除 finish_job 级联清掉 guard 与 finish_job_match", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 70);
    insertGuard(sqlite, 70, 1);
    insertJobMatch(sqlite, 70, 1, 800);
    insertJobMatch(sqlite, 70, 1, 801);

    // 正控：先确认子行确实落库，否则删除后的 0 无法证明级联发生过
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_guard WHERE stage_id = 70")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE stage_id = 70")).toBe(2);

    sqlite.prepare("DELETE FROM finish_job WHERE stage_id = 70").run();

    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_guard WHERE stage_id = 70")).toBe(0);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE stage_id = 70")).toBe(0);
  });

  it("删除 stage 经 finish_job.stage_id 级联清掉 job 与 guard", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 71);
    insertGuard(sqlite, 71, 1);

    // 正控：先确认父行与 guard 已落库
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job WHERE stage_id = 71")).toBe(1);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_guard WHERE stage_id = 71")).toBe(1);

    sqlite.prepare("DELETE FROM stage WHERE id = 71").run();

    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job WHERE stage_id = 71")).toBe(0);
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_guard WHERE stage_id = 71")).toBe(0);
  });

  it("删除 match 级联清掉对应的 finish_job_match 行", () => {
    const { sqlite } = createTestDb();
    seed(sqlite);
    insertJob(sqlite, 70);
    insertJobMatch(sqlite, 70, 1, 800);
    insertJobMatch(sqlite, 70, 1, 801);

    // 正控：两行都已落库
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE stage_id = 70")).toBe(2);

    sqlite.prepare("DELETE FROM match WHERE id = 800").run();

    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE match_id = 800")).toBe(0);
    // 未被删除的 match 不受影响
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM finish_job_match WHERE match_id = 801")).toBe(1);
  });
});

describe("0048 injury_recalc_scope 表口径", () => {
  it("列与 injury design §4.1 一致", () => {
    const { sqlite } = createTestDb();
    expect(columns(sqlite, "injury_recalc_scope")).toEqual([
      "id",
      "scope",
      "scope_key",
      "generation",
      "ids_json",
      "cursor",
      "chunk_size",
      "status",
      "attempts",
      "failed_count",
      "skipped_count",
      "last_skipped_code",
      "last_query_count",
      "last_elapsed_ms",
      "trigger",
      "actor_user_id",
      "read_model_queries_json",
      "read_model_enqueued",
      "last_error",
      "created_at",
      "updated_at",
    ]);
  });

  it("最小插入取到设计默认值，trigger/actor_user_id 显式写入原样保留", () => {
    const { sqlite } = createTestDb();
    sqlite
      .prepare(
        "INSERT INTO injury_recalc_scope (scope, scope_key, ids_json, created_at, updated_at) VALUES ('stage', '70', '[1,2]', ?, ?)",
      )
      .run(ISO, ISO);
    const row = sqlGet<{
      generation: number;
      cursor: number;
      chunk_size: number;
      status: string;
      attempts: number;
      failed_count: number;
      skipped_count: number;
      trigger: string;
      read_model_queries_json: string;
      read_model_enqueued: number;
    }>(sqlite, "SELECT * FROM injury_recalc_scope WHERE scope = 'stage'");
    expect(row).toMatchObject({
      generation: 0,
      cursor: 0,
      chunk_size: 2,
      status: "pending",
      attempts: 0,
      failed_count: 0,
      skipped_count: 0,
      trigger: "cron",
      read_model_queries_json: "[]",
      read_model_enqueued: 0,
    });

    // "trigger" 是 SQL 关键字：显式写入的非默认值必须原样保留，不能被默认值吞掉。
    sqlite
      .prepare(
        "INSERT INTO injury_recalc_scope (scope, scope_key, ids_json, \"trigger\", actor_user_id, created_at, updated_at) VALUES ('tournament', '70:9', '[]', 'finish', 42, ?, ?)",
      )
      .run(ISO, ISO);
    const explicit = sqlGet<{ trigger: string; actor_user_id: number }>(
      sqlite,
      "SELECT \"trigger\", actor_user_id FROM injury_recalc_scope WHERE scope = 'tournament' AND scope_key = '70:9'",
    );
    expect(explicit).toMatchObject({ trigger: "finish", actor_user_id: 42 });
  });

  it("UNIQUE(scope,scope_key,generation) 允许同 scope 的不同代", () => {
    const { sqlite } = createTestDb();
    const insert = sqlite.prepare(
      "INSERT INTO injury_recalc_scope (scope, scope_key, generation, ids_json, created_at, updated_at) VALUES ('tournament', '70:1', ?, '[]', ?, ?)",
    );
    insert.run(1, ISO, ISO);
    expect(() => insert.run(1, ISO, ISO)).toThrow(/UNIQUE constraint failed/i);
    insert.run(2, ISO, ISO);
    const gens = sqlAll<{ generation: number }>(
      sqlite,
      "SELECT generation FROM injury_recalc_scope WHERE scope = 'tournament' AND scope_key = '70:1' ORDER BY generation",
    ).map((r) => r.generation);
    expect(gens).toEqual([1, 2]);
  });
});
