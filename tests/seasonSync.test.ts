import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, createTestD1 } from "./d1";
import {
  fetchClubSeasonPayload,
  syncClubSeason,
  syncClubSeasonFromApi,
  type ClubSeasonPayload,
} from "../worker/lib/seasonSync";

function db() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite.prepare("INSERT INTO user (id,name,password_hash) VALUES (1,'tester','x')").run();
  sqlite.prepare("INSERT INTO season (id,name,weeks,club_season,status) VALUES (1,'S9',30,9,'running')").run();
  sqlite.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (1,1,'S9 | 顶级联赛','round_robin','running',1)").run();
  sqlite.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (4,1,'S10 | 冠军杯','group_knockout','draft',1)").run();
  return sqlite;
}

function emptyDb() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite.prepare("INSERT INTO user (id,name,password_hash) VALUES (1,'tester','x')").run();
  return sqlite;
}

const payload = {
  all: [{ season: 9, status: "settled" as const }, { season: 10, status: "preparing" as const }],
  latest: {
    season: { season: 10, status: "preparing" as const },
    tournaments: [
      { id: 1, tournamentId: 10, competitionType: "league_premier" },
      { id: 2, tournamentId: 11, competitionType: "league_second" },
      { id: 3, tournamentId: 12, competitionType: "champions_cup" },
    ],
  },
};

describe("syncClubSeason", () => {
  it("updates S9 to settled and creates S10 while adopting the existing cup", async () => {
    const sqlite = db();
    const r = await syncClubSeason(createTestD1(sqlite), payload);
    expect(r.skipped).toBeUndefined();
    expect(sqlite.prepare("SELECT status FROM season WHERE id=1").get()).toEqual({ status: "settled" });
    const s10 = sqlite.prepare("SELECT id,weeks,status,club_season FROM season WHERE club_season=10").get() as any;
    expect(s10).toMatchObject({ weeks: 30, status: "preparing", club_season: 10 });
    expect(sqlite.prepare("SELECT season_id,competition_type FROM tournament WHERE id=4").get()).toEqual({ season_id: s10.id, competition_type: "champions_cup" });
    expect(r.adoptedTournamentIds).toEqual([4]);
  });

  it("does not create a settled season that never existed in Tour", async () => {
    const r = await syncClubSeason(createTestD1(db()), { all: [], latest: { season: { season: 11, status: "settled" }, tournaments: [] } });
    expect(r.skipped).toBe("settled-without-tour-season");
    expect(r.createdSeason).toBeUndefined();
  });

  it("still syncs history when Club has no latest season", async () => {
    const sqlite = db();
    const r = await syncClubSeason(createTestD1(sqlite), {
      all: [{ season: 9, status: "settled" }],
      latest: { season: null, tournaments: [] },
    } as ClubSeasonPayload);
    expect(r.skipped).toBe("no-club-season");
    expect(r.updatedSeasons).toBe(1);
    expect(sqlite.prepare("SELECT status FROM season WHERE id=1").get()).toEqual({ status: "settled" });
  });

  it("is idempotent: a second run creates nothing and adopts nothing", async () => {
    const sqlite = db();
    const d1 = createTestD1(sqlite);
    await syncClubSeason(d1, payload);
    const before = sqlite.prepare("SELECT COUNT(*) AS n FROM season").get() as { n: number };
    const r = await syncClubSeason(d1, payload);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM season").get()).toEqual(before);
    expect(r.adoptedTournamentIds).toEqual([]);
    expect(r.createdSeason).toBeUndefined();
    expect(sqlite.prepare("SELECT status FROM season WHERE id=1").get()).toEqual({ status: "settled" });
    // 已同步的赛季不能被重置回 Club 的旧状态以外的值；weeks 保持不变。
    expect(sqlite.prepare("SELECT weeks FROM season WHERE club_season=10").get()).toEqual({ weeks: 30 });
  });

  it("binds an existing season by name without overwriting its weeks", async () => {
    const sqlite = db();
    sqlite.prepare("INSERT INTO season (id,name,weeks) VALUES (9,'S10',30)").run();
    const r = await syncClubSeason(createTestD1(sqlite), {
      all: [{ season: 10, status: "preparing" }],
      latest: { season: { season: 10, status: "preparing" }, tournaments: [] },
    } as ClubSeasonPayload);
    expect(r.createdSeason).toBeUndefined();
    expect(sqlite.prepare("SELECT club_season,status,weeks FROM season WHERE id=9").get()).toEqual({
      club_season: 10,
      status: "preparing",
      weeks: 30,
    });
  });

  it("reports invalid bindings and never re-homes a tournament bound elsewhere", async () => {
    const sqlite = db();
    // 名字命中 S10 但已属于 S9：只报告，不改绑定。
    sqlite.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by,season_id) VALUES (6,1,'S10 | 次级联赛','round_robin','draft',1,1)").run();
    const r = await syncClubSeason(createTestD1(sqlite), {
      all: [{ season: 10, status: "preparing" }],
      latest: {
        season: { season: 10, status: "preparing" },
        tournaments: [
          { id: 1, tournamentId: 99, competitionType: "league_premier" },
          { id: 2, tournamentId: 4, competitionType: "friendly" },
        ],
      },
    } as unknown as ClubSeasonPayload);
    expect(r.issues.some((i) => i.includes("99"))).toBe(true);
    expect(r.issues.some((i) => i.includes("friendly"))).toBe(true);
    expect(r.issues.some((i) => i.includes("6"))).toBe(true);
    expect(sqlite.prepare("SELECT season_id FROM tournament WHERE id=6").get()).toEqual({ season_id: 1 });
    // 类型非法时仍按名字回填，不写入非法值。
    expect(sqlite.prepare("SELECT competition_type FROM tournament WHERE id=4").get()).toEqual({ competition_type: "champions_cup" });
  });

  it("defaults to 31 weeks when Tour has no prior season", async () => {
    const sqlite = emptyDb();
    const r = await syncClubSeason(createTestD1(sqlite), {
      all: [{ season: 10, status: "preparing" }],
      latest: { season: { season: 10, status: "preparing" }, tournaments: [] },
    } as ClubSeasonPayload);
    expect(r.createdSeason).toBe(10);
    expect(sqlite.prepare("SELECT weeks FROM season WHERE club_season=10").get()).toEqual({ weeks: 31 });
  });

  it("reports mismatch and wrongSeason without writing the bound tournament", async () => {
    const sqlite = db();
    sqlite.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by,season_id,competition_type) VALUES (7,1,'S9 | 顶级联赛 常规赛','round_robin','running',1,1,'league_premier')").run();
    const r = await syncClubSeason(createTestD1(sqlite), {
      all: [{ season: 10, status: "preparing" }],
      latest: {
        season: { season: 10, status: "preparing" },
        tournaments: [{ id: 1, tournamentId: 7, competitionType: "league_second" }],
      },
    } as ClubSeasonPayload);
    expect(r.issues.some((i) => i.includes("wrongSeason"))).toBe(true);
    expect(r.issues.some((i) => i.includes("mismatch"))).toBe(true);
    expect(sqlite.prepare("SELECT season_id,competition_type FROM tournament WHERE id=7").get()).toEqual({
      season_id: 1,
      competition_type: "league_premier",
    });
  });
});

describe("fetchClubSeasonPayload", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns an empty payload without CLUB_API_BASE", async () => {
    expect(await fetchClubSeasonPayload({})).toEqual({ all: [], latest: { season: null, tournaments: [] } });
  });

  it("fetches both endpoints and parses the payload", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      if (url.endsWith("/api/seasons")) {
        return Response.json({ seasons: [{ season: 10, status: "preparing" }] });
      }
      return Response.json({
        season: { season: 10, status: "preparing" },
        tournaments: [{ id: 1, tournamentId: 10, competitionType: "league_premier" }],
      });
    });
    const out = await fetchClubSeasonPayload({ CLUB_API_BASE: "https://club.example/" });
    expect(calls.sort()).toEqual(["https://club.example/api/seasons", "https://club.example/api/seasons/latest"]);
    expect(out.all).toEqual([{ season: 10, status: "preparing" }]);
    expect(out.latest).toEqual({
      season: { season: 10, status: "preparing" },
      tournaments: [{ id: 1, tournamentId: 10, competitionType: "league_premier" }],
    });
  });

  it("throws on a non-200 response", async () => {
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503 }));
    await expect(fetchClubSeasonPayload({ CLUB_API_BASE: "https://club.example" })).rejects.toThrow(/503/);
  });
});

describe("syncClubSeasonFromApi", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("skips without CLUB_API_BASE", async () => {
    const sqlite = db();
    const r = await syncClubSeasonFromApi({ DB: createTestD1(sqlite) });
    expect(r.skipped).toBe("no-club");
  });

  it("fetches then writes into D1", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/api/seasons")
        ? Response.json({ seasons: [{ season: 9, status: "settled" }, { season: 10, status: "preparing" }] })
        : Response.json({ season: { season: 10, status: "preparing" }, tournaments: [] }),
    );
    const sqlite = db();
    const r = await syncClubSeasonFromApi({ DB: createTestD1(sqlite), CLUB_API_BASE: "https://club.example" });
    expect(r.createdSeason).toBe(10);
    expect(sqlite.prepare("SELECT status FROM season WHERE id=1").get()).toEqual({ status: "settled" });
  });
});
