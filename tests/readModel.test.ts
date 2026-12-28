import { it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1 } from "./d1";
import {
  readReadModel,
  writeReadModel,
  readReadModelByKey,
  writeReadModelByKey,
  matchesModelKey,
  matchesMetaKey,
  replaceMatchesReadModels,
  deleteTournamentReadModels,
  rebuildReadModel,
  enqueueReadModelRebuild,
} from "../worker/lib/read-model";
import type { Bindings } from "../worker/env";

function fresh() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
}

it("writeReadModel upsert 同 kind+id，readReadModel 返回最新 body", async () => {
  const { db } = fresh();
  await writeReadModel(db, "toplists", 8, '{"v":1}');
  await writeReadModel(db, "toplists", 8, '{"v":2}');
  expect(await readReadModel(db, "toplists", 8)).toBe('{"v":2}');
  expect(await readReadModel(db, "stats", 8)).toBeNull();
});

it("matchesModelKey/matchesMetaKey 按过滤条件拼出精确键", () => {
  expect(matchesModelKey(8, null, null)).toBe("8");
  expect(matchesModelKey(8, 80, null)).toBe("8|s=80");
  expect(matchesModelKey(8, null, 2)).toBe("8|r=2");
  expect(matchesModelKey(8, 80, 2)).toBe("8|s=80|r=2");
  expect(matchesMetaKey(8)).toBe("8|__meta");
});

it("writeReadModelByKey/readReadModelByKey 按 kind+model_key 精确读写", async () => {
  const { db } = fresh();
  await writeReadModelByKey(db, "matches", "8|s=80", "body");
  expect(await readReadModelByKey(db, "matches", "8|s=80")).toBe("body");
  expect(await readReadModelByKey(db, "matches", "8|s=81")).toBeNull();
  expect(await readReadModelByKey(db, "standings", "8|s=80")).toBeNull();
});

it("replaceMatchesReadModels 删除该赛事旧 matches 行后写入新 entries，不波及相邻赛事", async () => {
  const { db } = fresh();
  await writeReadModelByKey(db, "matches", "8", "old-root");
  await writeReadModelByKey(db, "matches", "8|s=999", "old-stage");
  await writeReadModelByKey(db, "matches", "8|__meta", "old-meta");
  await writeReadModelByKey(db, "matches", "81|s=80", "other-tournament");
  await replaceMatchesReadModels(db, 8, [
    { key: "8", body: "new-root" },
    { key: "8|s=80", body: "new-stage" },
  ]);
  expect(await readReadModelByKey(db, "matches", "8|s=999")).toBeNull();
  expect(await readReadModelByKey(db, "matches", "8|__meta")).toBeNull();
  expect(await readReadModelByKey(db, "matches", "8")).toBe("new-root");
  expect(await readReadModelByKey(db, "matches", "8|s=80")).toBe("new-stage");
  expect(await readReadModelByKey(db, "matches", "81|s=80")).toBe("other-tournament");
});

it("deleteTournamentReadModels 清理该赛事 matches 行，保留 9/81 的 matches 行", async () => {
  const { db } = fresh();
  await writeReadModelByKey(db, "matches", "8", "m8");
  await writeReadModelByKey(db, "matches", "8|s=80", "m8s80");
  await writeReadModelByKey(db, "matches", "8|__meta", "m8meta");
  await writeReadModelByKey(db, "matches", "9", "m9");
  await writeReadModelByKey(db, "matches", "9|s=90", "m9s90");
  await writeReadModelByKey(db, "matches", "81|s=80", "m81s80");
  await deleteTournamentReadModels(db, 8);
  expect(await readReadModelByKey(db, "matches", "8")).toBeNull();
  expect(await readReadModelByKey(db, "matches", "8|s=80")).toBeNull();
  expect(await readReadModelByKey(db, "matches", "8|__meta")).toBeNull();
  expect(await readReadModelByKey(db, "matches", "9")).toBe("m9");
  expect(await readReadModelByKey(db, "matches", "9|s=90")).toBe("m9s90");
  expect(await readReadModelByKey(db, "matches", "81|s=80")).toBe("m81s80");
});

it("deleteTournamentReadModels 只清该赛事的三种赛事级行和它的战报行", async () => {
  const { sqlite, db } = fresh();
  // 造两个赛事、各一场比赛：8 -> 800，9 -> 900
  sqlite.exec(`
    INSERT INTO user (id, name, password_hash) VALUES (1, '测试', 'x');
    INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at)
      VALUES (8,1,'甲','round_robin','running',1,'2026-01-01T00:00:00Z'),
             (9,1,'乙','round_robin','running',1,'2026-01-01T00:00:00Z');
    INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (80,8,'round_robin',1),(90,9,'round_robin',1);
    INSERT INTO team (id, org_id, name, created_at) VALUES (10,1,'A','2026-01-01T00:00:00Z'),(11,1,'B','2026-01-01T00:00:00Z');
    INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600,8,10,1),(601,8,11,2),(610,9,10,1),(611,9,11,2);
    INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status)
      VALUES (800,80,1,1,1,600,601,'finished'),(900,90,1,1,1,610,611,'finished');
  `);
  await writeReadModel(db, "standings", 8, "s8");
  await writeReadModel(db, "toplists", 8, "t8");
  await writeReadModel(db, "stats", 8, "x8");
  await writeReadModel(db, "report", 800, '{"report":{}}');
  await writeReadModel(db, "standings", 9, "s9");
  await writeReadModel(db, "report", 900, '{"report":{}}');
  await deleteTournamentReadModels(db, 8);
  expect(await readReadModel(db, "standings", 8)).toBeNull();
  expect(await readReadModel(db, "toplists", 8)).toBeNull();
  expect(await readReadModel(db, "stats", 8)).toBeNull();
  expect(await readReadModel(db, "report", 800)).toBeNull();
  expect(await readReadModel(db, "standings", 9)).toBe("s9");
  expect(await readReadModel(db, "report", 900)).toBe('{"report":{}}');
});

it("rebuildReadModel 赛事级用 standings:<tid>，缺 tid 落 standings:global", () => {
  const seen: string[] = [];
  const stub = {
    idFromName(name: string) {
      seen.push(`id:${name}`);
      return name;
    },
    get(id: string) {
      seen.push(`get:${id}`);
      return {
        fetch(url: string) {
          seen.push(`url:${url}`);
          return Promise.resolve(new Response("{}"));
        },
      };
    },
  };
  const env = { COMPUTE: stub } as unknown as Bindings;

  void rebuildReadModel(env, "rebuild=standings&tid=8");
  void rebuildReadModel(env, "rebuild=stats");

  expect(seen).toEqual([
    "id:standings:8",
    "get:standings:8",
    "url:https://compute.internal/rebuild?rebuild=standings&tid=8",
    "id:standings:global",
    "get:standings:global",
    "url:https://compute.internal/rebuild?rebuild=stats",
  ]);
});

it("enqueueReadModelRebuild 只写 pending 行，不调用 DO", async () => {
  const { db } = fresh();
  const env = {
    DB: db,
    COMPUTE: { idFromName: () => { throw new Error("不应调用 DO"); } },
  } as unknown as Bindings;
  await enqueueReadModelRebuild(env, "rebuild=stats&tid=8");
  const row = await db
    .prepare("SELECT kind, payload, status FROM background_job")
    .first();
  expect(row).toMatchObject({ kind: "read-model", payload: "rebuild=stats&tid=8", status: "pending" });
});

it("没有 COMPUTE 的本地/测试不入队", async () => {
  const { db } = fresh();
  await enqueueReadModelRebuild({ DB: db } as unknown as Bindings, "rebuild=stats&tid=8");
  const row = await db.prepare("SELECT COUNT(*) AS n FROM background_job").first();
  expect(row).toMatchObject({ n: 0 });
});
