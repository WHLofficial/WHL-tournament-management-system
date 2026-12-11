// 赛季元数据 API：列表 / 改周数 / 手动同步 Club 赛季。
// 写窗口与克隆/生成的接口在 tests/seasonWindows.routes.test.ts、tests/seasonClone.routes.test.ts。
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, freshSeasonEnv, patch, post } from "./seasonFollow.fixtures";

type SeasonDto = {
  id: number;
  name: string;
  weeks: number;
  status: string;
  clubSeason: number | null;
  clubSyncedAt: string | null;
  tournamentCount: number;
};

describe("GET /api/admin/seasons", () => {
  it("lists seasons with club status and tournament count", async () => {
    const { env } = freshSeasonEnv();
    const r = await call(env, "/api/admin/seasons");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { seasons: SeasonDto[] };
    expect(body.seasons).toHaveLength(1);
    expect(body.seasons[0]).toMatchObject({
      id: 1,
      name: "S9",
      weeks: 31,
      status: "running",
      clubSeason: 9,
      clubSyncedAt: null,
      tournamentCount: 1,
    });
  });

  it("keeps /seasons/current intact", async () => {
    const { env } = freshSeasonEnv();
    const r = await call(env, "/api/admin/seasons/current");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: 1, name: "S9", weeks: 31 });
  });
});

describe("PATCH /api/admin/seasons/:id", () => {
  it("rejects weeks below the largest window week", async () => {
    const { env } = freshSeasonEnv(); // 有一个 week=12 的窗口
    const r = await patch(env, "/api/admin/seasons/1", { weeks: 11 });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { message: string }).message).toContain("第 12 周");
  });

  it("updates weeks when the value still covers every window", async () => {
    const { env, sqlite } = freshSeasonEnv();
    const r = await patch(env, "/api/admin/seasons/1", { weeks: 13 });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(sqlite.prepare("SELECT weeks FROM season WHERE id = 1").get()).toEqual({ weeks: 13 });
  });

  it("rejects a settled season", async () => {
    const { env, sqlite } = freshSeasonEnv();
    sqlite.prepare("UPDATE season SET status = 'settled' WHERE id = 1").run();
    const r = await patch(env, "/api/admin/seasons/1", { weeks: 13 });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { message: string }).message).toContain("赛季已结算");
    expect(sqlite.prepare("SELECT weeks FROM season WHERE id = 1").get()).toEqual({ weeks: 31 });
  });

  it("rejects weeks outside 1..52 and non-integers", async () => {
    const { env } = freshSeasonEnv();
    for (const weeks of [0, 53, 12.5, "13"]) {
      const r = await patch(env, "/api/admin/seasons/1", { weeks });
      expect(r.status, `weeks=${String(weeks)}`).toBe(400);
    }
  });

  it("returns 404 for an unknown season", async () => {
    const { env } = freshSeasonEnv();
    const r = await patch(env, "/api/admin/seasons/999", { weeks: 13 });
    expect(r.status).toBe(404);
  });
});

describe("POST /api/admin/seasons/sync", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("skips without CLUB_API_BASE", async () => {
    const { env } = freshSeasonEnv();
    const r = await post(env, "/api/admin/seasons/sync");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ skipped: "no-club", message: "未配置 CLUB_API_BASE" });
  });

  it("creates the latest Club season in D1", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/api/seasons")
        ? Response.json({ seasons: [{ season: 9, status: "settled" }, { season: 10, status: "preparing" }] })
        : Response.json({ season: { season: 10, status: "preparing" }, tournaments: [] })
    );
    const { env, sqlite } = freshSeasonEnv();
    (env as { CLUB_API_BASE?: string }).CLUB_API_BASE = "https://club.example";

    const r = await post(env, "/api/admin/seasons/sync");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { createdSeason?: number; skipped?: string };
    expect(body.skipped).toBeUndefined();
    expect(body.createdSeason).toBe(10);
    expect(
      sqlite.prepare("SELECT name, weeks, status, club_season FROM season WHERE club_season = 10").get()
    ).toEqual({ name: "S10", weeks: 31, status: "preparing", club_season: 10 });
    expect(sqlite.prepare("SELECT status FROM season WHERE id = 1").get()).toEqual({ status: "settled" });
  });

  it("returns 502 when the Club platform is unreachable", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("boom");
    });
    const { env } = freshSeasonEnv();
    (env as { CLUB_API_BASE?: string }).CLUB_API_BASE = "https://club.example";

    const r = await post(env, "/api/admin/seasons/sync");
    expect(r.status).toBe(502);
    expect(((await r.json()) as { message: string }).message).toContain("俱乐部平台暂不可用");
  });
});
