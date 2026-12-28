// ComputeDO 的 matches 重建与自动耦合（plan 2026-12-27 Task 3）：
//   rebuild=matches&tid=8 写全量/按 stage/按 round/按 stage+round/meta，不写 DO storage；
//   all/active 与赛事级三件套（含显式 matches 组合）都在同一请求内刷新 matches 且只建一次；
//   report 不触发；重建原子替换旧键；不存在 404、draft 仍可构建（公开可见性交给路由）。
import { describe, it, expect } from "vitest";
import {
  matchesMetaKey,
  matchesModelKey,
  readReadModel,
  readReadModelByKey,
} from "../worker/lib/read-model";
import { computeDo, freshEnv } from "./readModelFixtures";

type MatchEvent = { minute: number | null };
type MatchRow = { id: number; events: MatchEvent[] };
type MatchesBody = { matches: MatchRow[] };

const rebuild = (env: Parameters<typeof computeDo>[0], ctx: Parameters<typeof computeDo>[1], query: string) =>
  computeDo(env, ctx).fetch(new Request(`https://compute.internal/rebuild?${query}`));

const matchesOf = async (db: D1Database, key: string): Promise<MatchesBody> =>
  JSON.parse((await readReadModelByKey(db, "matches", key))!) as MatchesBody;

describe("ComputeDO rebuild=matches", () => {
  it("rebuild=matches&tid=8 写全量/按 stage/按 round/按 stage+round/meta，不写 DO storage", async () => {
    const { env, store, ctx } = freshEnv();
    const res = await rebuild(env, ctx, "rebuild=matches&tid=8");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      rebuild: string;
      tid: number;
      keys: number;
      bytes: number;
      wallMs: number;
    };
    expect(body).toMatchObject({ ok: true, rebuild: "matches", tid: 8, keys: 4 });
    expect(typeof body.bytes).toBe("number");
    expect(typeof body.wallMs).toBe("number");

    const all = await matchesOf(env.DB, matchesModelKey(8, null, null));
    expect(all.matches.map((m) => m.id)).toEqual([800, 801]);
    for (const m of all.matches) expect(m.events).toEqual([]);

    for (const key of [
      matchesModelKey(8, 80, null),
      matchesModelKey(8, null, 1),
      matchesModelKey(8, 80, 1),
    ]) {
      const filtered = await matchesOf(env.DB, key);
      expect(filtered.matches.map((m) => m.id)).toEqual([800, 801]);
      const match800 = filtered.matches.find((m) => m.id === 800)!;
      expect(match800.events.map((e) => e.minute)).toEqual([12, 40, 55]);
    }

    expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).toBe(
      '{"stages":[80],"rounds":[1],"stageRounds":[[80,1]]}',
    );
    expect([...store.keys()]).toEqual([]);
  });

  it("rebuild=all&tid=8&mid=800 保留 kinds/report 并附带 matches 汇总", async () => {
    const { env, ctx } = freshEnv();
    const res = await rebuild(env, ctx, "rebuild=all&tid=8&mid=800");

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      matches?: { keys: number; bytes: number; wallMs: number };
    };
    expect(body).toMatchObject({
      ok: true,
      rebuild: "all",
      kinds: ["standings", "toplists", "stats"],
      report: true,
      matches: { keys: 4 },
    });
    expect(typeof body.matches?.bytes).toBe("number");
    expect(typeof body.matches?.wallMs).toBe("number");
    expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).not.toBeNull();
  });

  it("rebuild=active 同时重建赛事 8 的 matches，不碰归档赛事 9，不写 matches storage", async () => {
    const { env, store, ctx } = freshEnv();
    const res = await rebuild(
      env,
      ctx,
      "rebuild=active&kinds=standings,toplists,stats",
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      rebuild: "active",
      tournaments: [8],
      kinds: ["standings", "toplists", "stats"],
      matches: { keys: 4 },
    });
    expect(await readReadModelByKey(env.DB, "matches", "8")).not.toBeNull();
    expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).not.toBeNull();
    expect(await readReadModelByKey(env.DB, "matches", "9")).toBeNull();
    expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(9))).toBeNull();
    expect([...store.keys()].sort()).toEqual([
      "read:standings:8",
      "read:stats:8",
      "read:toplists:8",
    ]);
  });

  it("自动耦合：toplists,stats 与 standings 都刷新 matches；report 不触发", async () => {
    {
      const { env, ctx } = freshEnv();
      const res = await rebuild(env, ctx, "rebuild=toplists,stats&tid=8");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ matches: { keys: 4 } });
      expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).not.toBeNull();
    }
    {
      const { env, ctx } = freshEnv();
      const res = await rebuild(env, ctx, "rebuild=standings&tid=8");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ matches: { keys: 4 } });
      expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).not.toBeNull();
    }
    {
      const { env, ctx } = freshEnv();
      const res = await rebuild(env, ctx, "rebuild=report&mid=800");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { matches?: unknown };
      expect(body.matches).toBeUndefined();
      expect(await readReadModelByKey(env.DB, "matches", "8")).toBeNull();
      expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).toBeNull();
    }
  });

  it("重建原子替换旧键：预置的 8|s=999 被删除", async () => {
    const { env, sqlite, ctx } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO public_read_model (kind, model_key, body) VALUES ('matches', '8|s=999', 'old')",
      )
      .run();

    const res = await rebuild(env, ctx, "rebuild=matches&tid=8");

    expect(res.status).toBe(200);
    expect(await readReadModelByKey(env.DB, "matches", "8|s=999")).toBeNull();
    expect(await readReadModelByKey(env.DB, "matches", "8|s=80")).not.toBeNull();
  });

  it("不存在的赛事 404 not_found", async () => {
    const { env, ctx } = freshEnv();
    const res = await rebuild(env, ctx, "rebuild=matches&tid=999");

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: "not_found" });
  });

  it("draft 赛事仍可 rebuild=matches（公开可见性由路由把关）", async () => {
    const { env, sqlite, ctx } = freshEnv();
    const iso = "2026-02-01T00:00:00Z";
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'draft', 1, ?)",
      )
      .run(10, "草稿赛事", "round_robin", iso);
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)")
      .run(100, 10, "round_robin", 1, "循环赛");
    const entry = sqlite.prepare(
      "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)",
    );
    entry.run(1000, 10, 10, 1, null);
    entry.run(1001, 10, 11, 2, null);
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status) VALUES (?, ?, ?, ?, NULL, ?, ?, 'pending')",
      )
      .run(1000, 100, 1, 1, 1000, 1001);

    const res = await rebuild(env, ctx, "rebuild=matches&tid=10");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "matches", tid: 10, keys: 4 });
    const root = await matchesOf(env.DB, "10");
    expect(root.matches.map((m) => m.id)).toEqual([1000]);
    expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(10))).toBe(
      '{"stages":[100],"rounds":[1],"stageRounds":[[100,1]]}',
    );
  });

  it("显式混合 rebuild=standings,matches&tid=8 同时写 standings 与 matches", async () => {
    const { env, store, ctx } = freshEnv();
    const res = await rebuild(env, ctx, "rebuild=standings,matches&tid=8");

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      rebuild: "standings,matches",
      tid: 8,
      kinds: ["standings", "matches"],
      matches: { keys: 4 },
    });
    expect(await readReadModel(env.DB, "standings", 8)).not.toBeNull();
    expect(await readReadModelByKey(env.DB, "matches", "8")).not.toBeNull();
    expect(await readReadModelByKey(env.DB, "matches", matchesMetaKey(8))).not.toBeNull();
    expect([...store.keys()]).toEqual(["read:standings:8"]);
  });
});
