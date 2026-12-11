// 管理端阶段名册 API（P1 Task 3）：
// GET 读名册 + 健康度；POST 手动加（整批校验、重复跳过、有场次锁定）；
// DELETE 手动移除（阶段有任意场次即锁定；manual/backfill 硬删，其余软移除 withdrawn）。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import app from "../worker/index";
import type { StageEntryDTO } from "../shared/types";
import { applyMigrations, createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";

type Env = Record<string, unknown>;

type RosterRow = {
  entry_id: number;
  group_id: number | null;
  entry_source: string;
  seed: number;
  status: string;
};

type RosterResponse = {
  entries: StageEntryDTO[];
  rosterState: string;
};

// 赛事 7：阶段 70（首阶段，报名 500-503 的 initial 行）、阶段 71（后续阶段，空名册）。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  const iso = "2026-01-01T00:00:00Z";
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (2, '教练', '', 'x', 'coach', 0, 0)",
    )
    .run();
  for (const [id, name] of [
    [10, "红队"],
    [11, "蓝队"],
    [12, "黄队"],
    [13, "绿队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '名册赛', 'round_robin', 'registering', 1, ?)",
    )
    .run(iso);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)")
    .run();
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (71, 7, 'round_robin', 2)")
    .run();
  const entry = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)");
  entry.run(500, 10, 1);
  entry.run(501, 11, 2);
  entry.run(502, 12, 3);
  entry.run(503, 13, 4);
  const initial = sqlite.prepare(
    "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (7, 70, ?, 'initial', ?, 'active')",
  );
  initial.run(500, 1);
  initial.run(501, 2);
  initial.run(502, 3);
  initial.run(503, 4);

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(
      new Map([
        ["sess:tok-admin", JSON.stringify({ userId: 1 })],
        ["sess:tok-coach", JSON.stringify({ userId: 2 })],
      ]),
    ),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const auth = (token: string) => ({ Cookie: `whl_session=${token}` });

const get = (env: Env, path: string, token: string | null = "tok-admin") =>
  app.request(path, token ? { headers: auth(token) } : {}, env);

const post = (env: Env, path: string, body: unknown, token: string | null = "tok-admin") =>
  app.request(
    path,
    {
      method: "POST",
      headers: { ...(token ? auth(token) : {}), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );

const del = (env: Env, path: string, token: string | null = "tok-admin") =>
  app.request(path, { method: "DELETE", headers: token ? auth(token) : {} }, env);

const rosterRows = (sqlite: DatabaseSync, stageId: number) =>
  sqlAll<RosterRow>(
    sqlite,
    "SELECT entry_id, group_id, entry_source, seed, status FROM stage_entry WHERE stage_id = ? ORDER BY entry_id",
    stageId,
  );

const addMatch = (sqlite: DatabaseSync, id: number, stageId: number, home: number, away: number) =>
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, ?, 1, 1, ?, ?, 'pending')",
    )
    .run(id, stageId, home, away);

describe("管理端阶段名册 API", () => {
  it("GET 返回名册与健康度：首阶段 ok、后续空阶段 empty", async () => {
    const { env } = freshEnv();

    const first = await get(env, "/api/admin/tournaments/7/stages/70/entries");
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as RosterResponse;
    expect(firstBody.rosterState).toBe("ok");
    expect(
      firstBody.entries.map((e) => [e.entryId, e.teamName, e.seed, e.entrySource, e.status]),
    ).toEqual([
      [500, "红队", 1, "initial", "active"],
      [501, "蓝队", 2, "initial", "active"],
      [502, "黄队", 3, "initial", "active"],
      [503, "绿队", 4, "initial", "active"],
    ]);

    const second = await get(env, "/api/admin/tournaments/7/stages/71/entries");
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ entries: [], rosterState: "empty" });
  });

  it("POST 手动加队：写入 manual 行、seed 按阶段 max+1；重复加返回已在本阶段名册", async () => {
    const { env, sqlite } = freshEnv();

    const added = await post(env, "/api/admin/tournaments/7/stages/71/entries", {
      entryIds: [500, 501],
    });
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual({ added: [500, 501], skipped: [] });
    expect(rosterRows(sqlite, 71)).toEqual([
      { entry_id: 500, group_id: null, entry_source: "manual", seed: 1, status: "active" },
      { entry_id: 501, group_id: null, entry_source: "manual", seed: 2, status: "active" },
    ]);

    const dup = await post(env, "/api/admin/tournaments/7/stages/71/entries", {
      entryIds: [500, 501],
    });
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({
      added: [],
      skipped: [
        { entryId: 500, reason: "已在本阶段名册" },
        { entryId: 501, reason: "已在本阶段名册" },
      ],
    });
    expect(rosterRows(sqlite, 71)).toHaveLength(2);
  });

  it("POST 报名不属于赛事 → 400 报名不存在，整批不写", async () => {
    const { env, sqlite } = freshEnv();

    const res = await post(env, "/api/admin/tournaments/7/stages/71/entries", {
      entryIds: [500, 599],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("报名不存在");
    expect(rosterRows(sqlite, 71)).toHaveLength(0);
  });

  it("DELETE 手动行硬删；行不存在返回 404", async () => {
    const { env, sqlite } = freshEnv();
    expect(
      (
        await post(env, "/api/admin/tournaments/7/stages/71/entries", {
          entryIds: [500, 501],
        })
      ).status,
    ).toBe(200);

    const removed = await del(env, "/api/admin/tournaments/7/stages/71/entries/500");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ ok: true });
    expect(rosterRows(sqlite, 71)).toEqual([
      { entry_id: 501, group_id: null, entry_source: "manual", seed: 2, status: "active" },
    ]);

    const again = await del(env, "/api/admin/tournaments/7/stages/71/entries/500");
    expect(again.status).toBe(404);
    expect(((await again.json()) as { message: string }).message).toBe("该队不在本阶段名册中");
  });

  it("DELETE 非手动行软移除：行保留且 status=withdrawn", async () => {
    const { env, sqlite } = freshEnv();

    const res = await del(env, "/api/admin/tournaments/7/stages/70/entries/500");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, withdrawn: true });

    const body = (await (await get(env, "/api/admin/tournaments/7/stages/70/entries")).json()) as RosterResponse;
    const row = body.entries.find((e) => e.entryId === 500);
    expect(row).toBeDefined();
    expect(row!.status).toBe("withdrawn");
    expect(row!.entrySource).toBe("initial");
  });

  it("POST 复活 withdrawn 行：回到 active、来源转 manual、seed 取 max+1", async () => {
    const { env, sqlite } = freshEnv();
    expect((await del(env, "/api/admin/tournaments/7/stages/70/entries/500")).status).toBe(200);

    const revived = await post(env, "/api/admin/tournaments/7/stages/70/entries", {
      entryIds: [500],
    });
    expect(revived.status).toBe(200);
    expect(await revived.json()).toEqual({ added: [500], skipped: [] });
    expect(
      sqlGet<RosterRow>(
        sqlite,
        "SELECT entry_id, group_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 AND entry_id = 500",
      ),
    ).toEqual({ entry_id: 500, group_id: null, entry_source: "manual", seed: 5, status: "active" });
    expect(
      ((await (await get(env, "/api/admin/tournaments/7/stages/70/entries")).json()) as RosterResponse)
        .rosterState,
    ).toBe("ok");
  });

  it("POST 同批重复 entryId 只加一次，重复项进 skipped", async () => {
    const { env, sqlite } = freshEnv();

    const res = await post(env, "/api/admin/tournaments/7/stages/71/entries", {
      entryIds: [500, 500],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      added: [500],
      skipped: [{ entryId: 500, reason: "已在本阶段名册" }],
    });
    expect(rosterRows(sqlite, 71)).toEqual([
      { entry_id: 500, group_id: null, entry_source: "manual", seed: 1, status: "active" },
    ]);
  });

  it("POST 手动加只复制本阶段的 group_id：别阶段的 group 归零、本阶段的保留", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare(`INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (720, 70, 'A', 1)`).run();
    sqlite.prepare(`INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (721, 71, 'B', 1)`).run();
    // entry.group_id 是赛事级历史值：500 指向前一阶段的 720，501 指向目标阶段的 721。
    sqlite.prepare("UPDATE entry SET group_id = 720 WHERE id = 500").run();
    sqlite.prepare("UPDATE entry SET group_id = 721 WHERE id = 501").run();

    const res = await post(env, "/api/admin/tournaments/7/stages/71/entries", {
      entryIds: [500, 501],
    });
    expect(res.status).toBe(200);
    expect(rosterRows(sqlite, 71)).toEqual([
      { entry_id: 500, group_id: null, entry_source: "manual", seed: 1, status: "active" },
      { entry_id: 501, group_id: 721, entry_source: "manual", seed: 2, status: "active" },
    ]);
  });

  it("POST 复活 withdrawn 行时也不复制别阶段的 group_id", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare(`INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (721, 71, 'B', 1)`).run();
    sqlite.prepare("UPDATE entry SET group_id = 721 WHERE id = 502").run();
    expect((await del(env, "/api/admin/tournaments/7/stages/70/entries/502")).status).toBe(200);

    const revived = await post(env, "/api/admin/tournaments/7/stages/70/entries", {
      entryIds: [502],
    });
    expect(revived.status).toBe(200);
    expect(
      sqlGet<RosterRow>(
        sqlite,
        "SELECT entry_id, group_id, entry_source, seed, status FROM stage_entry WHERE stage_id = 70 AND entry_id = 502",
      ),
    ).toEqual({ entry_id: 502, group_id: null, entry_source: "manual", seed: 5, status: "active" });
  });

  it("DELETE 阶段已有场次（该队也参与）→ 409 阶段锁定", async () => {
    const { env, sqlite } = freshEnv();
    addMatch(sqlite, 900, 70, 500, 501);

    const res = await del(env, "/api/admin/tournaments/7/stages/70/entries/500");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe(
      "该阶段已有场次，不能调整名册",
    );
    expect(
      sqlGet<{ status: string }>(sqlite, "SELECT status FROM stage_entry WHERE stage_id = 70 AND entry_id = 500")
        ?.status,
    ).toBe("active");
  });

  it("DELETE 阶段已有场次但该队没上场 → 409，名册行原样保留（阶段级冻结）", async () => {
    const { env, sqlite } = freshEnv();
    addMatch(sqlite, 900, 70, 500, 501);

    const res = await del(env, "/api/admin/tournaments/7/stages/70/entries/502");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe(
      "该阶段已有场次，不能调整名册",
    );
    expect(rosterRows(sqlite, 70)).toHaveLength(4);
    expect(
      sqlGet<{ status: string }>(sqlite, "SELECT status FROM stage_entry WHERE stage_id = 70 AND entry_id = 502")
        ?.status,
    ).toBe("active");
  });

  it("POST 阶段已有任意场次 → 409（R12）", async () => {
    const { env, sqlite } = freshEnv();
    addMatch(sqlite, 900, 70, 500, 501);

    const res = await post(env, "/api/admin/tournaments/7/stages/70/entries", {
      entryIds: [502],
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe(
      "该阶段已有场次，不能调整名册",
    );
  });

  it("未登录 401；无管理权限 403", async () => {
    const { env } = freshEnv();

    const anon = await get(env, "/api/admin/tournaments/7/stages/70/entries", null);
    expect(anon.status).toBe(401);

    const coach = await get(env, "/api/admin/tournaments/7/stages/70/entries", "tok-coach");
    expect(coach.status).toBe(403);
  });
});

// T4b：结算中（finish_job pending/running）时名册写被赛事级闸门挡住，停稳后放行。
describe("管理端阶段名册 API：赛事级结算闸门", () => {
  const seedFinishJob = (sqlite: DatabaseSync, status = "pending") =>
    sqlite
      .prepare(
        "INSERT INTO finish_job (stage_id, tournament_id, generation, status, phase, created_at, updated_at) VALUES (70, 7, 1, ?, 'standings', ?, ?)"
      )
      .run(status, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");

  it("结算中加队/移人 409 stage_settling；done 后加队回到 200", async () => {
    const { env, sqlite } = freshEnv();
    seedFinishJob(sqlite);

    const add = await post(env, "/api/admin/tournaments/7/stages/71/entries", { entryIds: [500] });
    expect(add.status).toBe(409);
    expect(await add.json()).toEqual({ error: "stage_settling" });

    const remove = await del(env, "/api/admin/tournaments/7/stages/70/entries/501");
    expect(remove.status).toBe(409);
    expect(await remove.json()).toEqual({ error: "stage_settling" });

    // 名册原样不动
    expect(rosterRows(sqlite, 70)).toHaveLength(4);
    expect(rosterRows(sqlite, 71)).toHaveLength(0);

    sqlite.prepare("UPDATE finish_job SET status = 'done' WHERE stage_id = 70").run();
    const ok = await post(env, "/api/admin/tournaments/7/stages/71/entries", { entryIds: [500] });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ added: [500], skipped: [] });
  });
});
