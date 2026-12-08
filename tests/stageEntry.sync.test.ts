import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";

const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
type Env = Record<string, unknown>;

type StageEntryRow = {
  tournament_id: number;
  stage_id: number;
  entry_id: number;
  group_id: number | null;
  entry_source: string;
  seed: number;
  status: string;
};

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)",
    )
    .run();
  const iso = "2026-01-01T00:00:00Z";
  for (const [id, name] of [
    [10, "红队"],
    [11, "蓝队"],
    [12, "黄队"],
    [13, "绿队"],
    [14, "青队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, iso);
  }
  const tournament = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', 'registering', 1, ?)",
  );
  tournament.run(7, "无阶段赛", iso);
  tournament.run(8, "已有首阶段赛", iso);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (80, 8, 'round_robin', 1)")
    .run();

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const post = (env: Env, path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: AUTH, body: JSON.stringify(body) }, env);
const del = (env: Env, path: string) => app.request(path, { method: "DELETE", headers: AUTH }, env);

const entriesOfStage = (sqlite: DatabaseSync, stageId: number) =>
  sqlAll<StageEntryRow>(
    sqlite,
    "SELECT tournament_id, stage_id, entry_id, group_id, entry_source, seed, status FROM stage_entry WHERE stage_id = ? ORDER BY entry_id",
    stageId,
  );

describe("报名/建第一阶段时同步首阶段名册", () => {
  it("单队报名：同一批次写入首阶段 initial 行；重复报名 409 不动名册", async () => {
    const { env, sqlite } = freshEnv();

    const res = await post(env, "/api/admin/tournaments/8/entries", { teamId: 10 });
    expect(res.status).toBe(201);

    const entry = sqlGet<{ id: number; seed: number }>(
      sqlite,
      "SELECT id, seed FROM entry WHERE tournament_id = 8 AND team_id = 10",
    );
    expect(entry).toBeDefined();
    expect(entriesOfStage(sqlite, 80)).toEqual([
      {
        tournament_id: 8,
        stage_id: 80,
        entry_id: entry!.id,
        group_id: null,
        entry_source: "initial",
        seed: entry!.seed,
        status: "active",
      },
    ]);

    const dup = await post(env, "/api/admin/tournaments/8/entries", { teamId: 10 });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { message: string }).message).toBe("该球队已在本赛事中");
    expect(entriesOfStage(sqlite, 80)).toHaveLength(1);
  });

  it("批量报名：新报队伍补齐首阶段 initial 行；删除报名级联清名册", async () => {
    const { env, sqlite } = freshEnv();
    for (const teamId of [10, 11]) {
      expect((await post(env, "/api/admin/tournaments/8/entries", { teamId })).status).toBe(201);
    }
    expect(entriesOfStage(sqlite, 80)).toHaveLength(2);

    const bulk = await post(env, "/api/admin/tournaments/8/entries/bulk", {
      lines: ["12 黄队", "13 绿队", "14 青队"],
    });
    expect(bulk.status).toBe(201);
    expect(((await bulk.json()) as { createdEntries: number }).createdEntries).toBe(3);

    const rows = entriesOfStage(sqlite, 80);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.entry_source === "initial" && r.status === "active")).toBe(true);
    const entries = sqlAll<{ id: number; seed: number }>(
      sqlite,
      "SELECT id, seed FROM entry WHERE tournament_id = 8 ORDER BY id",
    );
    expect(rows.map((r) => [r.entry_id, r.seed])).toEqual(entries.map((e) => [e.id, e.seed]));

    const first = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM entry WHERE tournament_id = 8 AND team_id = 10",
    );
    expect((await del(env, `/api/admin/tournaments/8/entries/${first!.id}`)).status).toBe(200);
    expect(entriesOfStage(sqlite, 80)).toHaveLength(4);
    expect(sqlGet(sqlite, "SELECT 1 FROM stage_entry WHERE entry_id = ?", first!.id)).toBeUndefined();
  });

  it("建第一阶段：补上已报名队伍的 initial 行；后续阶段不自动补", async () => {
    const { env, sqlite } = freshEnv();

    expect((await post(env, "/api/admin/tournaments/7/entries", { teamId: 10 })).status).toBe(201);
    const entry = sqlGet<{ id: number; seed: number }>(
      sqlite,
      "SELECT id, seed FROM entry WHERE tournament_id = 7 AND team_id = 10",
    );
    expect(sqlAll(sqlite, "SELECT 1 FROM stage_entry WHERE tournament_id = 7")).toHaveLength(0);

    const created = await post(env, "/api/admin/tournaments/7/stages", { kind: "round_robin", loops: 2 });
    expect(created.status).toBe(201);
    const { stageId } = (await created.json()) as { stageId: number };
    expect(entriesOfStage(sqlite, stageId)).toEqual([
      {
        tournament_id: 7,
        stage_id: stageId,
        entry_id: entry!.id,
        group_id: null,
        entry_source: "initial",
        seed: entry!.seed,
        status: "active",
      },
    ]);

    const second = await post(env, "/api/admin/tournaments/7/stages", { kind: "round_robin", loops: 2 });
    expect(second.status).toBe(201);
    const secondId = ((await second.json()) as { stageId: number }).stageId;
    expect(entriesOfStage(sqlite, secondId)).toHaveLength(0);
    expect(entriesOfStage(sqlite, stageId)).toHaveLength(1);
  });

  it("原首阶段被删后，新报名补到最早幸存阶段（不依赖 sort_order = 1）", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (81, 8, 'round_robin', 2)")
      .run();
    expect((await del(env, "/api/admin/tournaments/8/stages/80")).status).toBe(200);

    expect((await post(env, "/api/admin/tournaments/8/entries", { teamId: 12 })).status).toBe(201);
    expect(entriesOfStage(sqlite, 81)).toHaveLength(1);
    expect(entriesOfStage(sqlite, 81)[0].entry_source).toBe("initial");

    expect(
      (await post(env, "/api/admin/tournaments/8/entries/bulk", { lines: ["13 绿队"] })).status,
    ).toBe(201);
    expect(entriesOfStage(sqlite, 81)).toHaveLength(2);
  });

  it("无阶段赛事批量报名：报名只写 entry，建第一阶段时补 initial 名册", async () => {
    const { env, sqlite } = freshEnv();

    const bulk = await post(env, "/api/admin/tournaments/7/entries/bulk", {
      lines: ["10 红队", "11 蓝队"],
    });
    expect(bulk.status).toBe(201);
    expect(((await bulk.json()) as { createdEntries: number }).createdEntries).toBe(2);
    expect(sqlAll(sqlite, "SELECT 1 FROM stage_entry WHERE tournament_id = 7")).toHaveLength(0);

    const created = await post(env, "/api/admin/tournaments/7/stages", { kind: "round_robin", loops: 2 });
    expect(created.status).toBe(201);
    const { stageId } = (await created.json()) as { stageId: number };
    const rows = entriesOfStage(sqlite, stageId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.entry_source === "initial")).toBe(true);
  });

  it("删阶段级联清名册", async () => {
    const { env, sqlite } = freshEnv();
    for (const teamId of [10, 11]) {
      expect((await post(env, "/api/admin/tournaments/8/entries", { teamId })).status).toBe(201);
    }
    expect(entriesOfStage(sqlite, 80)).toHaveLength(2);

    expect((await del(env, "/api/admin/tournaments/8/stages/80")).status).toBe(200);
    expect(sqlAll(sqlite, "SELECT 1 FROM stage_entry WHERE stage_id = 80")).toHaveLength(0);
  });

  it("建第一阶段名册写入失败：整批回滚 stage", async () => {
    const { env, sqlite } = freshEnv();
    for (const teamId of [10, 11, 12]) {
      expect((await post(env, "/api/admin/tournaments/7/entries", { teamId })).status).toBe(201);
    }
    sqlite.exec("DROP TABLE stage_entry");

    const created = await post(env, "/api/admin/tournaments/7/stages", { kind: "round_robin", loops: 2 });
    expect(created.status).toBe(500);
    expect(
      sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage WHERE tournament_id = 7")!.n,
    ).toBe(0);
  });
});
