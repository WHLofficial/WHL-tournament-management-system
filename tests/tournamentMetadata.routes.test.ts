// 赛事元数据 API（Task 4）：创建 / 列表 / PATCH 的 seasonId + competitionType。
// 夹具复用 tests/seasonFollow.fixtures.ts（S9 + 赛事 13 已绑定），本文件补一个 S10。
import { describe, expect, it } from "vitest";
import type { TournamentDTO } from "../shared/types";
import { call, freshSeasonEnv, patch, post } from "./seasonFollow.fixtures";

type ListResp = { tournaments: TournamentDTO[] };

function freshEnv() {
  const ctx = freshSeasonEnv();
  // S10：准备期赛季，供创建与 PATCH 绑定使用
  ctx.sqlite
    .prepare(
      "INSERT INTO season (id, name, weeks, club_season, status) VALUES (2, 'S10', 31, 10, 'preparing')"
    )
    .run();
  return ctx;
}

describe("POST /api/admin/tournaments 赛季与类型", () => {
  it("creates a tournament with season and type", async () => {
    const { env, sqlite } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "S10 | 顶级联赛",
      format: "round_robin",
      seasonId: 2,
      competitionType: "league_premier",
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { id: number };
    expect(body.id).toBeGreaterThan(0);
    expect(
      sqlite
        .prepare("SELECT season_id, competition_type FROM tournament WHERE id = ?")
        .get(body.id)
    ).toEqual({ season_id: 2, competition_type: "league_premier" });
  });

  it("rejects a type without a season", async () => {
    const { env, sqlite } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "无赛季杯",
      format: "custom",
      competitionType: "league_premier",
    });
    expect(r.status).toBe(400);
    expect(
      sqlite.prepare("SELECT id FROM tournament WHERE name = ?").get("无赛季杯")
    ).toBeUndefined();
  });

  it("rejects a season without a type", async () => {
    const { env } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "无类型联赛",
      format: "custom",
      seasonId: 2,
    });
    expect(r.status).toBe(400);
  });

  it("rejects an unknown season", async () => {
    const { env } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "错赛季",
      format: "custom",
      seasonId: 999,
      competitionType: "league_premier",
    });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { message: string }).message).toContain("赛季");
  });

  it("rejects an invalid competition type", async () => {
    const { env } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "错类型",
      format: "custom",
      seasonId: 2,
      competitionType: "friendly",
    });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { message: string }).message).toContain("类型");
  });

  it("keeps old create calls without metadata working", async () => {
    const { env, sqlite } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "老式赛事",
      format: "custom",
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { id: number };
    expect(
      sqlite
        .prepare("SELECT season_id, competition_type FROM tournament WHERE id = ?")
        .get(body.id)
    ).toEqual({ season_id: null, competition_type: null });
  });

  it("treats explicit nulls as absent on create", async () => {
    const { env, sqlite } = freshEnv();
    const r = await post(env, "/api/admin/tournaments", {
      name: "空归属赛事",
      format: "custom",
      seasonId: null,
      competitionType: null,
    });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { id: number };
    expect(
      sqlite
        .prepare("SELECT season_id, competition_type FROM tournament WHERE id = ?")
        .get(body.id)
    ).toEqual({ season_id: null, competition_type: null });
  });
});

describe("GET /api/admin/tournaments 赛季字段", () => {
  it("lists seasonId, competitionType and seasonName", async () => {
    const { env, sqlite } = freshEnv();
    // 0049 之前的历史赛事：没有赛季也没有类型
    sqlite
      .prepare(
        `INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at)
         VALUES (14, 1, '老杯赛', 'single_elim', 'archived', 1, '2025-01-01T00:00:00Z')`
      )
      .run();
    const r = await call(env, "/api/admin/tournaments");
    expect(r.status).toBe(200);
    const body = (await r.json()) as ListResp;
    expect(body.tournaments.find((t) => t.id === 13)).toMatchObject({
      seasonId: 1,
      competitionType: "league_premier",
      seasonName: "S9",
    });
    expect(body.tournaments.find((t) => t.id === 14)).toMatchObject({
      seasonId: null,
      competitionType: null,
      seasonName: null,
    });
  });
});

describe("PATCH /api/admin/tournaments/:id 赛季与类型", () => {
  it("sets season and type", async () => {
    const { env, sqlite } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/13", {
      seasonId: 2,
      competitionType: "champions_cup",
    });
    expect(r.status).toBe(200);
    expect(
      sqlite.prepare("SELECT season_id, competition_type FROM tournament WHERE id = 13").get()
    ).toEqual({ season_id: 2, competition_type: "champions_cup" });
  });

  it("updates only the provided column", async () => {
    const { env, sqlite } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/13", {
      competitionType: "super_cup",
    });
    expect(r.status).toBe(200);
    expect(
      sqlite.prepare("SELECT season_id, competition_type FROM tournament WHERE id = 13").get()
    ).toEqual({ season_id: 1, competition_type: "super_cup" });
  });

  it("unbinds the season with null", async () => {
    const { env, sqlite } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/13", { seasonId: null });
    expect(r.status).toBe(200);
    expect(
      sqlite.prepare("SELECT season_id FROM tournament WHERE id = 13").get()
    ).toEqual({ season_id: null });
  });

  it("unbinds the competition type with null", async () => {
    const { env, sqlite } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/13", {
      competitionType: null,
    });
    expect(r.status).toBe(200);
    expect(
      sqlite.prepare("SELECT competition_type FROM tournament WHERE id = 13").get()
    ).toEqual({ competition_type: null });
  });

  it("validates metadata before writing other fields", async () => {
    const { env, sqlite } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/13", {
      name: "改名",
      seasonId: 999,
    });
    expect(r.status).toBe(400);
    expect(
      sqlite.prepare("SELECT name FROM tournament WHERE id = 13").get()
    ).toEqual({ name: "S9 | 顶级联赛" });
  });

  it("rejects a non-object body with 400", async () => {
    const { env } = freshEnv();
    for (const body of [123, "hello", [1, 2], null]) {
      const r = await patch(env, "/api/admin/tournaments/13", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("rejects an invalid season or type", async () => {
    const { env } = freshEnv();
    for (const body of [
      { seasonId: 999 },
      { seasonId: 2.5 },
      { seasonId: "2" },
      { competitionType: "friendly" },
    ]) {
      const r = await patch(env, "/api/admin/tournaments/13", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("returns 404 for an unknown tournament", async () => {
    const { env } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/999", { seasonId: 2 });
    expect(r.status).toBe(404);
  });

  it("returns 404 for an unknown tournament even without metadata", async () => {
    const { env } = freshEnv();
    const r = await patch(env, "/api/admin/tournaments/999", { name: "改名" });
    expect(r.status).toBe(404);
  });
});
