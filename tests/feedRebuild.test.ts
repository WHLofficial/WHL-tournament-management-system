// Task 4：ComputeDO 的 feed 分段重建模式与增量失败重试。
// 真实 D1 fixture（两个 running 赛事 + 若干 finished/event），验证 full / tid / top / weekly / retry
// 各模式、seeded 守卫与 feed/0 top50 刷新，以及 runReadModelJob 失败后入队 retry=1 的边界。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { Bindings } from "../worker/env";
import type { FeedItemDTO } from "../shared/news";
import { rebuildReadModel } from "../worker/lib/read-model";
import { runReadModelJob } from "../worker/lib/read-model-job";
import { getFeedMeta, listTopFeedItems } from "../worker/lib/feed-store";
import { applyMigrations, createTestD1, sqlAll } from "./d1";
import { computeDo, createDoCtx, type FakeDoCtx, type FixtureEnv } from "./readModelFixtures";

const feedSpy = vi.hoisted(() => ({
  buildTournamentFeedItems: vi.fn(),
  actual: null as typeof import("../worker/lib/feedNews") | null,
}));

vi.mock("../worker/lib/feedNews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/lib/feedNews")>();
  feedSpy.actual = actual;
  feedSpy.buildTournamentFeedItems.mockImplementation(actual.buildTournamentFeedItems);
  return { ...actual, buildTournamentFeedItems: feedSpy.buildTournamentFeedItems };
});

import {
  buildFeed,
  buildWeekly,
  shanghaiMonday,
  weeklyToFeedItem,
} from "../worker/lib/feedNews";

const ISO = "2026-01-01T00:00:00Z";

type SeedFixture = {
  sqlite: DatabaseSync;
  env: FixtureEnv;
  ctx: FakeDoCtx;
  store: Map<string, string>;
};

// 每赛事 perTournament 场已完赛（各 1 条 match 条目 + 1 个进球事件），另留一场 pending 让该轮不齐轮；
// 完赛时间落在本周（上海周一 12:00Z 起步），保证 weekly 段有内容。
function seedFixture(perTournament = 30, tids = [7, 8]): SeedFixture {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)",
    )
    .run();

  const monday = shanghaiMonday(new Date());
  const baseMs = Date.parse(`${monday}T12:00:00Z`);

  for (const tid of tids) {
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', 'running', 1, ?)",
      )
      .run(tid, `联赛${tid}`, ISO);
    const stageId = tid * 10;
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, 'round_robin', 1, '小组赛')")
      .run(stageId, tid);
    for (let i = 0; i < perTournament; i++) {
      const teamA = tid * 1000 + i * 2;
      const teamB = teamA + 1;
      sqlite
        .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
        .run(teamA, `队${teamA}`, ISO);
      sqlite
        .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
        .run(teamB, `队${teamB}`, ISO);
      const entryA = tid * 10000 + i * 2;
      const entryB = entryA + 1;
      sqlite
        .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)")
        .run(entryA, tid, teamA, i * 2 + 1);
      sqlite
        .prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)")
        .run(entryB, tid, teamB, i * 2 + 2);
      const matchId = tid * 1000 + i;
      const ts = new Date(baseMs + (tid * 100 + i) * 60_000).toISOString();
      sqlite
        .prepare(
          `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id,
             score_home, score_away, status, finished_at)
           VALUES (?, ?, 1, ?, ?, ?, 1, 0, 'finished', ?)`,
        )
        .run(matchId, stageId, i + 1, entryA, entryB, ts);
      const playerId = tid * 1000 + i + 5000;
      sqlite
        .prepare("INSERT INTO player (id, name, number, created_at) VALUES (?, ?, '9', ?)")
        .run(playerId, `射手${playerId}`, ISO);
      sqlite
        .prepare(
          "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by, created_at) VALUES (?, ?, ?, ?, 'goal', 10, 1, ?)",
        )
        .run(tid * 1000 + i + 7000, matchId, entryA, playerId, ts);
    }
    // 留一场未开赛，保证该轮「不齐轮」→ 不生成 recap 条
    const entryA0 = tid * 10000;
    sqlite
      .prepare(
        `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status)
         VALUES (?, ?, 1, ?, ?, ?, 'pending')`,
      )
      .run(tid * 1000 + 999, stageId, perTournament + 1, entryA0, entryA0 + 1);
  }

  const env: FixtureEnv = { DB: createTestD1(sqlite), queue: [], bindings: {} };
  const { ctx, store } = createDoCtx();
  return { sqlite, env, ctx, store };
}

const doFetch = (doInstance: ReturnType<typeof computeDo>, query: string) =>
  doInstance.fetch(new Request(`https://compute.internal/rebuild?${query}`));

function feedRow(sqlite: DatabaseSync): { items: FeedItemDTO[] } | null {
  const row = sqlite
    .prepare("SELECT body FROM public_read_model WHERE kind = 'feed' AND model_key = '0'")
    .get() as { body: string } | undefined;
  return row ? (JSON.parse(row.body) as { items: FeedItemDTO[] }) : null;
}

function segmentRows(sqlite: DatabaseSync) {
  return sqlAll<{ segment: string; body: string; updated_at: string }>(
    sqlite,
    "SELECT segment, body, updated_at FROM feed_item ORDER BY segment, id",
  );
}

function segmentBodies(sqlite: DatabaseSync, segment: string): string[] {
  return sqlAll<{ body: string }>(
    sqlite,
    "SELECT body FROM feed_item WHERE segment = ? ORDER BY at DESC, id ASC",
    segment,
  ).map((r) => r.body);
}

// 第 4/7 条用例需要在已 seeded 后造一条新完赛：把 7 的 pending 场 7999 改为 finished。
function finishPendingMatch(sqlite: DatabaseSync, tsIso: string): void {
  sqlite
    .prepare("UPDATE match SET status = 'finished', score_home = 2, score_away = 1, finished_at = ? WHERE id = 7999")
    .run(tsIso);
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by, created_at) VALUES (999999, 7999, 70000, 12000, 'goal', 10, 1, ?)",
    )
    .run(tsIso);
}

beforeEach(() => {
  feedSpy.buildTournamentFeedItems.mockClear();
});

describe("ComputeDO rebuild=feed 各模式", () => {
  it("未 seeded 全量：写两赛事段 + weekly、seeded/weekly_week/seed_attempts/weekly_attempts 重置，feed/0 与 buildFeed 顺序一致且镜像同内容", async () => {
    const fx = seedFixture();
    fx.sqlite
      .prepare(
        "INSERT INTO feed_meta (key, value) VALUES ('seed_attempts', '3'), ('seed_last_attempt_at', '2026-01-01T00:00:00Z'), ('weekly_attempts', '5') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run();
    const doInstance = computeDo(fx.env, fx.ctx);

    const res = await doFetch(doInstance, "rebuild=feed");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed" });

    const segments = sqlAll<{ segment: string }>(
      fx.sqlite,
      "SELECT DISTINCT segment FROM feed_item ORDER BY segment",
    ).map((r) => r.segment);
    expect(segments).toEqual(["tournament:7", "tournament:8", "weekly"]);

    const meta = await getFeedMeta(fx.env.DB);
    expect(meta.seeded).toBe("1");
    expect(meta.weekly_week).toBe(shanghaiMonday(new Date()));
    expect(meta.seed_attempts).toBe("0");
    expect(meta.seed_last_attempt_at).toBe("");
    expect(meta.weekly_attempts).toBe("0");

    const row = feedRow(fx.sqlite);
    expect(row).not.toBeNull();
    expect(row!.items).toHaveLength(50);
    expect(row!.items).toEqual(await listTopFeedItems(fx.env.DB, 50));
    const built = await buildFeed(fx.env.DB, { limit: 50 });
    expect(row!.items.map((i) => i.id)).toEqual(built.map((i) => i.id));
    expect(JSON.parse(fx.store.get("read:feed:0")!)).toEqual(row);
  });

  it("已 seeded 且 feed/0 可用：无 force 跳过不写不构建；force=1 才重建", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);
    expect((await doFetch(doInstance, "rebuild=feed")).status).toBe(200);

    const before = segmentRows(fx.sqlite);
    const rowBefore = feedRow(fx.sqlite);
    feedSpy.buildTournamentFeedItems.mockClear();

    const res = await doFetch(doInstance, "rebuild=feed");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed", skipped: true });
    expect(feedSpy.buildTournamentFeedItems).not.toHaveBeenCalled();
    expect(segmentRows(fx.sqlite)).toEqual(before);
    expect(feedRow(fx.sqlite)).toEqual(rowBefore);

    const forced = await doFetch(doInstance, "rebuild=feed&force=1");
    expect(forced.status).toBe(200);
    expect(await forced.json()).toMatchObject({ ok: true, rebuild: "feed" });
    expect(feedSpy.buildTournamentFeedItems).toHaveBeenCalled();
  });

  it("未 seeded 的 tid/weekly/top 模式：不写 feed_item 与 feed/0，返回 ok+skipped", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);

    for (const query of ["rebuild=feed&tid=7", "rebuild=feed&weekly=1", "rebuild=feed&top=1"]) {
      const res = await doFetch(doInstance, query);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed", skipped: true });
    }
    expect(sqlAll(fx.sqlite, "SELECT * FROM feed_item")).toHaveLength(0);
    expect(feedRow(fx.sqlite)).toBeNull();
    expect(feedSpy.buildTournamentFeedItems).not.toHaveBeenCalled();
    expect((await getFeedMeta(fx.env.DB)).seeded).toBeUndefined();
  });

  it("已 seeded 的 tid 增量：只重建 tournament:7，weekly 与 feed/0 刷新，tournament:8 段不变", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);
    expect((await doFetch(doInstance, "rebuild=feed")).status).toBe(200);

    fx.sqlite.prepare("UPDATE feed_meta SET value = '2020-01-06' WHERE key = 'weekly_week'").run();
    fx.sqlite.prepare("DELETE FROM feed_meta WHERE key = 'weekly_attempts'").run();
    const seg7Before = sqlAll<{ body: string; updated_at: string }>(
      fx.sqlite,
      "SELECT body, updated_at FROM feed_item WHERE segment = 'tournament:7' ORDER BY id",
    );
    const seg8Before = sqlAll<{ body: string; updated_at: string }>(
      fx.sqlite,
      "SELECT body, updated_at FROM feed_item WHERE segment = 'tournament:8' ORDER BY id",
    );
    feedSpy.buildTournamentFeedItems.mockClear();

    // 晚于夹具里全部完赛时间，确保新条目进入 feed/0 top 50。
    const ts = new Date(Date.parse(`${shanghaiMonday(new Date())}T12:00:00Z`) + 86_400_000).toISOString();
    finishPendingMatch(fx.sqlite, ts);

    const res = await doFetch(doInstance, "rebuild=feed&tid=7");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed", tid: 7 });

    expect(feedSpy.buildTournamentFeedItems).toHaveBeenCalledTimes(1);
    expect(feedSpy.buildTournamentFeedItems).toHaveBeenCalledWith(fx.env.DB, 7);

    const seg8After = sqlAll<{ body: string; updated_at: string }>(
      fx.sqlite,
      "SELECT body, updated_at FROM feed_item WHERE segment = 'tournament:8' ORDER BY id",
    );
    expect(seg8After).toEqual(seg8Before);

    const seg7After = sqlAll<{ body: string; updated_at: string }>(
      fx.sqlite,
      "SELECT body, updated_at FROM feed_item WHERE segment = 'tournament:7' ORDER BY id",
    );
    expect(seg7After).not.toEqual(seg7Before);
    const expectedSeg7 = await feedSpy.actual!.buildTournamentFeedItems(fx.env.DB, 7);
    expect(new Set(seg7After.map((r) => r.body))).toEqual(new Set(expectedSeg7.map((i) => JSON.stringify(i))));
    expect(expectedSeg7.some((i) => i.id === "match:7999")).toBe(true);

    const expectedWeekly = weeklyToFeedItem(await buildWeekly(fx.env.DB));
    expect(expectedWeekly).not.toBeNull();
    expect(segmentBodies(fx.sqlite, "weekly")).toEqual([JSON.stringify(expectedWeekly)]);

    const meta = await getFeedMeta(fx.env.DB);
    expect(meta.weekly_week).toBe(shanghaiMonday(new Date()));
    expect(meta.weekly_attempts).toBe("0");

    const row = feedRow(fx.sqlite)!;
    expect(row.items).toEqual(await listTopFeedItems(fx.env.DB, 50));
    expect(row.items.map((i) => i.id)).toContain("match:7999");
  });

  it("top=1：只刷新 feed/0，不调用 buildTournamentFeedItems；feed/0 缺失时可从 top 50 生成", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);
    expect((await doFetch(doInstance, "rebuild=feed")).status).toBe(200);

    fx.sqlite.prepare("DELETE FROM public_read_model WHERE kind = 'feed' AND model_key = '0'").run();
    const segmentsBefore = segmentRows(fx.sqlite);
    feedSpy.buildTournamentFeedItems.mockClear();

    const res = await doFetch(doInstance, "rebuild=feed&top=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed" });
    expect(feedSpy.buildTournamentFeedItems).not.toHaveBeenCalled();
    expect(segmentRows(fx.sqlite)).toEqual(segmentsBefore);

    const top = await listTopFeedItems(fx.env.DB, 50);
    expect(feedRow(fx.sqlite)!.items).toEqual(top);
    expect(top).toHaveLength(50);
    expect(JSON.parse(fx.store.get("read:feed:0")!)).toEqual({ items: top });

    // 已有 feed/0 时也覆盖为最新 top50（人为写入过期内容）
    fx.sqlite
      .prepare("UPDATE public_read_model SET body = ? WHERE kind = 'feed' AND model_key = '0'")
      .run(JSON.stringify({ items: [] }));
    const res2 = await doFetch(doInstance, "rebuild=feed&top=1");
    expect(res2.status).toBe(200);
    expect(feedRow(fx.sqlite)!.items).toEqual(top);
    expect(feedSpy.buildTournamentFeedItems).not.toHaveBeenCalled();
  });

  it("weekly=1：只替换 weekly 段并刷新 top50，更新 weekly_week 与 weekly_attempts", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);
    expect((await doFetch(doInstance, "rebuild=feed")).status).toBe(200);

    fx.sqlite.prepare("DELETE FROM feed_item WHERE segment = 'weekly'").run();
    fx.sqlite
      .prepare("INSERT INTO feed_item (id, segment, at, body) VALUES ('weekly:stale', 'weekly', '2099-01-01T00:00:00Z', ?)")
      .run(JSON.stringify({ id: "weekly:stale", kind: "weekly", at: "2099-01-01T00:00:00Z", title: "stale", body: "stale" }));
    fx.sqlite.prepare("UPDATE feed_meta SET value = '2020-01-06' WHERE key = 'weekly_week'").run();
    fx.sqlite
      .prepare("INSERT INTO feed_meta (key, value) VALUES ('weekly_attempts', '3') ON CONFLICT(key) DO UPDATE SET value = '3'")
      .run();
    const tournamentSegments = sqlAll<{ body: string; updated_at: string }>(
      fx.sqlite,
      "SELECT body, updated_at FROM feed_item WHERE segment LIKE 'tournament:%' ORDER BY segment, id",
    );
    feedSpy.buildTournamentFeedItems.mockClear();

    const res = await doFetch(doInstance, "rebuild=feed&weekly=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed" });
    expect(feedSpy.buildTournamentFeedItems).not.toHaveBeenCalled();

    const expected = weeklyToFeedItem(await buildWeekly(fx.env.DB));
    expect(expected).not.toBeNull();
    expect(segmentBodies(fx.sqlite, "weekly")).toEqual([JSON.stringify(expected)]);
    expect(
      sqlAll<{ body: string; updated_at: string }>(
        fx.sqlite,
        "SELECT body, updated_at FROM feed_item WHERE segment LIKE 'tournament:%' ORDER BY segment, id",
      ),
    ).toEqual(tournamentSegments);

    const meta = await getFeedMeta(fx.env.DB);
    expect(meta.weekly_week).toBe(shanghaiMonday(new Date()));
    expect(meta.weekly_attempts).toBe("0");
    expect(feedRow(fx.sqlite)!.items).toEqual(await listTopFeedItems(fx.env.DB, 50));
  });

  it("tid 带 retry=1 与无 retry 行为一致，且不额外写任务", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);
    expect((await doFetch(doInstance, "rebuild=feed")).status).toBe(200);

    const ts = `${shanghaiMonday(new Date())}T14:30:00Z`;
    finishPendingMatch(fx.sqlite, ts);

    const res = await doFetch(doInstance, "rebuild=feed&tid=7&retry=1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "feed", tid: 7 });

    const expected = await feedSpy.actual!.buildTournamentFeedItems(fx.env.DB, 7);
    expect(segmentBodies(fx.sqlite, "tournament:7")).toEqual(expected.map((i) => JSON.stringify(i)));
    expect(expected.some((i) => i.id === "match:7999")).toBe(true);
    expect(sqlAll(fx.sqlite, "SELECT * FROM background_job")).toHaveLength(0);
  });

  it("feed 不能与其他重建种类组合：400 feed rebuild must be used alone", async () => {
    const fx = seedFixture();
    const doInstance = computeDo(fx.env, fx.ctx);
    const res = await doFetch(doInstance, "rebuild=feed,standings&tid=7");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, message: "feed rebuild must be used alone" });
  });
});

function failingCompute(): { idFromName: (name: string) => string; get: () => { fetch: () => Promise<Response> } } {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => Response.json({ ok: false, error: "boom" }, { status: 500 }) }),
  };
}

describe("runReadModelJob 增量失败重试", () => {
  it("rebuild=feed&tid=7 抛错前写入一条 retry=1；retry=1 失败不再写；全量失败不写", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const env = { DB: createTestD1(sqlite), COMPUTE: failingCompute() } as unknown as Bindings;

    await expect(runReadModelJob(env, "rebuild=feed&tid=7")).rejects.toThrow(
      /read-model rebuild failed: 500/,
    );
    expect(
      sqlAll<{ kind: string; payload: string; status: string }>(
        sqlite,
        "SELECT kind, payload, status FROM background_job ORDER BY id",
      ),
    ).toEqual([{ kind: "read-model", payload: "rebuild=feed&tid=7&retry=1", status: "pending" }]);

    await expect(runReadModelJob(env, "rebuild=feed&tid=7&retry=1")).rejects.toThrow(
      /read-model rebuild failed: 500/,
    );
    expect(sqlAll(sqlite, "SELECT * FROM background_job")).toHaveLength(1);

    await expect(runReadModelJob(env, "rebuild=feed")).rejects.toThrow(
      /read-model rebuild failed: 500/,
    );
    expect(sqlAll<{ payload: string }>(sqlite, "SELECT payload FROM background_job")).toEqual([
      { payload: "rebuild=feed&tid=7&retry=1" },
    ]);
  });

  it("非 feed 失败不写 feed 增量重试", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const env = { DB: createTestD1(sqlite), COMPUTE: failingCompute() } as unknown as Bindings;

    await expect(runReadModelJob(env, "rebuild=standings&tid=7")).rejects.toThrow(
      /read-model rebuild failed: 500/,
    );
    expect(sqlAll(sqlite, "SELECT * FROM background_job")).toHaveLength(0);
  });

  it("成功路径不写重试任务", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    const env = {
      DB: createTestD1(sqlite),
      COMPUTE: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: async () => Response.json({ ok: true }) }),
      },
    } as unknown as Bindings;
    await expect(runReadModelJob(env, "rebuild=feed&tid=7")).resolves.toBeUndefined();
    expect(sqlAll(sqlite, "SELECT * FROM background_job")).toHaveLength(0);
  });
});

describe("rebuildReadModel feed DO 路由", () => {
  it("所有 feed 模式固定路由到 standings:global；赛事级仍按 standings:${tid}", async () => {
    const seen: string[] = [];
    const env = {
      COMPUTE: {
        idFromName(name: string) {
          seen.push(`id:${name}`);
          return name;
        },
        get(id: string) {
          seen.push(`get:${id}`);
          return {
            fetch(url: string) {
              seen.push(`url:${url}`);
              return Promise.resolve(Response.json({ ok: true }));
            },
          };
        },
      },
    } as unknown as Bindings;

    const feedQueries = [
      "rebuild=feed&tid=7",
      "rebuild=feed",
      "rebuild=feed&weekly=1",
      "rebuild=feed&top=1",
      "rebuild=feed&tid=7&retry=1",
    ];
    for (const query of feedQueries) {
      const pending = rebuildReadModel(env, query);
      expect(pending).not.toBeNull();
      await pending;
    }
    const standingsPending = rebuildReadModel(env, "rebuild=standings&tid=7");
    expect(standingsPending).not.toBeNull();
    await standingsPending;

    expect(seen.filter((s) => s.startsWith("id:"))).toEqual([
      "id:standings:global",
      "id:standings:global",
      "id:standings:global",
      "id:standings:global",
      "id:standings:global",
      "id:standings:7",
    ]);
    expect(seen.filter((s) => s.startsWith("url:"))).toEqual([
      ...feedQueries.map((q) => `url:https://compute.internal/rebuild?${q}`),
      "url:https://compute.internal/rebuild?rebuild=standings&tid=7",
    ]);
  });
});
