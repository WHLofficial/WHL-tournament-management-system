// ComputeDO 的读模型重建分支 + 公开读不碰 waitUntil 的回归。
// 口径（2026-12 读模型扩展 Task 3b）：
//   rebuild=all      三件套批量写 D1 + DO storage，mid 存在再补单场战报；
//   rebuild=report   只写该场战报，未完赛/不存在 404 且不落行；
//   rebuild=reports  只遍历完赛场，pending 跳过并计入 skipped；
//   rebuild=active   只遍历 registering/running 赛事的赛事级三件套，不写战报；
//   公开读未命中     只写一行 pending background_job 并 503，请求路径不调用 DO、不挂 waitUntil。
import { describe, it, expect, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { readReadModel } from "../worker/lib/read-model";
import { buildStandingsForStagesStmts } from "../worker/lib/standings";
import { sqlAll } from "./d1";
import { computeDo, freshEnv } from "./readModelFixtures";

type JobRow = { kind: string; payload: string; status: string };

const jobs = (sqlite: DatabaseSync): JobRow[] =>
  sqlAll<JobRow>(sqlite, "SELECT kind, payload, status FROM background_job ORDER BY id");

const execCtx = (waitUntil: ReturnType<typeof vi.fn>) =>
  ({ waitUntil, passThroughOnException: () => {} }) as never;

describe("ComputeDO 读模型重建", () => {
  it("rebuild=all 写 standings/toplists/stats/report 并保留 DO storage", async () => {
    const { env, sqlite, store, ctx } = freshEnv();
    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 8")
      .run(JSON.stringify({ fairPlay: { yellow: 3, red: 4 } }));
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=all&tid=8&mid=800"),
    );

    expect(res.status).toBe(200);
    // kinds 只有赛事级三件套；单场战报由 report 布尔位表达。
    expect(await res.json()).toMatchObject({
      ok: true,
      rebuild: "all",
      kinds: ["standings", "toplists", "stats"],
      report: true,
    });

    type StandingRow = {
      entryId: number;
      teamName: string;
      pts: number;
      goalsFor: number;
      goalsAgainst: number;
      fairPlay: number;
    };
    const standingsBody = JSON.parse((await readReadModel(env.DB, "standings", 8))!) as {
      standings: { groups: { rows: StandingRow[] }[] }[];
      fairPlay: { yellow: number; red: number };
    };
    expect(standingsBody.fairPlay).toEqual({ yellow: 3, red: 4 });
    // 单阶段循环赛：body.standings 只有阶段 80 一块；600/601 的行在 groups[].rows。
    expect(standingsBody.standings).toHaveLength(1);
    const standings = standingsBody.standings.flatMap((stage) =>
      stage.groups.flatMap((group) => group.rows),
    );
    expect(standings).toHaveLength(2);
    expect(standings.find((r) => r.entryId === 600)).toMatchObject({
      teamName: "甲队",
      pts: 3,
      goalsFor: 2,
      goalsAgainst: 1,
      fairPlay: 0,
    });
    expect(standings.find((r) => r.entryId === 601)).toMatchObject({
      teamName: "乙队",
      pts: 0,
      goalsFor: 1,
      goalsAgainst: 2,
      fairPlay: 0,
    });

    const toplists = JSON.parse((await readReadModel(env.DB, "toplists", 8))!) as {
      scorers: { playerId: number; count: number }[];
    };
    expect(toplists.scorers.length).toBeGreaterThan(0);
    expect(toplists.scorers.find((s) => s.playerId === 900)?.count).toBe(2);

    const stats = JSON.parse((await readReadModel(env.DB, "stats", 8))!) as {
      goals: { total: number };
    };
    expect(stats.goals.total).toBe(3);

    const report = JSON.parse((await readReadModel(env.DB, "report", 800))!) as {
      report: { scoreHome: number; scoreAway: number };
    };
    expect(report.report).toMatchObject({ scoreHome: 2, scoreAway: 1 });

    for (const key of ["read:standings:8", "read:toplists:8", "read:stats:8", "read:report:800"]) {
      expect(store.has(key)).toBe(true);
    }
    expect(jobs(sqlite)).toEqual([]);
  });

  it("rebuild=all 的 standings 读模型包含快照 rankTrend 并保留 nextOpponent overlay", async () => {
    const { env, sqlite, ctx } = freshEnv();
    // 阶段 80 两场都完赛（800 已完赛 2:1；801 改为 600 1:0 胜），并补一场 pending 第 2 轮供 overlay。
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', score_home = 1, score_away = 0, winner_entry_id = 600, finished_at = '2026-02-02T00:00:00Z' WHERE id = 801",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, note) VALUES (802, 80, 2, 1, NULL, 600, 601, 'pending', NULL)",
      )
      .run();
    await env.DB.batch(await buildStandingsForStagesStmts(env.DB, 8, [80]));

    const doInstance = computeDo(env, ctx);
    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=all&tid=8&mid=800"),
    );
    expect(res.status).toBe(200);

    type TrendPoint = {
      round: number;
      displayRound: number | null;
      rank: number;
      played: number;
      pts: number;
      goalDiff: number;
    };
    type Row = {
      entryId: number;
      teamName: string;
      rankTrend?: TrendPoint[];
      nextOpponent?: { teamId: number; teamName: string; teamLogoUrl: string | null } | null;
    };
    type StandingsBody = { standings: { groups: { rows: Row[] }[] }[] };

    const modelBody = JSON.parse((await readReadModel(env.DB, "standings", 8))!) as StandingsBody;
    const rows = modelBody.standings.flatMap((stage) =>
      stage.groups.flatMap((group) => group.rows),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Array.isArray(row.rankTrend)).toBe(true);
    }
    // 600 两胜：2:1 + 1:0 → pts 6，gf 3，ga 1，gd +2，round 1 快照排第 1。
    expect(rows.find((r) => r.entryId === 600)?.rankTrend).toEqual([
      { round: 1, displayRound: null, rank: 1, played: 2, pts: 6, goalDiff: 2 },
    ]);

    const pubRes = await app.request("/api/public/tournaments/8/standings", {}, env);
    expect(pubRes.status).toBe(200);
    const pubBody = (await pubRes.json()) as StandingsBody;
    const pubRows = pubBody.standings.flatMap((stage) =>
      stage.groups.flatMap((group) => group.rows),
    );
    const pub600 = pubRows.find((r) => r.entryId === 600)!;
    expect(pub600.rankTrend).toEqual([
      { round: 1, displayRound: null, rank: 1, played: 2, pts: 6, goalDiff: 2 },
    ]);
    expect(pub600.nextOpponent).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
  });

  it("rebuild=report 只写单场战报，不碰赛事级三件套", async () => {
    const { env, store, ctx } = freshEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=report&mid=800"),
    );

    expect(res.status).toBe(200);
    expect(await readReadModel(env.DB, "report", 800)).not.toBeNull();
    const report = JSON.parse((await readReadModel(env.DB, "report", 800))!) as {
      report: { scoreHome: number; scoreAway: number };
    };
    expect(report.report).toMatchObject({ scoreHome: 2, scoreAway: 1 });
    expect(await readReadModel(env.DB, "standings", 8)).toBeNull();
    expect(await readReadModel(env.DB, "toplists", 8)).toBeNull();
    expect(await readReadModel(env.DB, "stats", 8)).toBeNull();
    expect([...store.keys()]).toEqual(["read:report:800"]);
  });

  it("rebuild=report 对 pending 场返回 404 且不落行", async () => {
    const { env, store, ctx } = freshEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=report&mid=801"),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, reason: "not_finished" });
    expect(await readReadModel(env.DB, "report", 801)).toBeNull();
    expect([...store.keys()]).toEqual([]);
  });

  it("rebuild=all 遇到 pending 场只跳过战报，赛事三件套照写", async () => {
    const { env, store, ctx } = freshEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=all&tid=8&mid=801"),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "all", report: false });
    expect(await readReadModel(env.DB, "standings", 8)).not.toBeNull();
    expect(await readReadModel(env.DB, "toplists", 8)).not.toBeNull();
    expect(await readReadModel(env.DB, "stats", 8)).not.toBeNull();
    expect(await readReadModel(env.DB, "report", 801)).toBeNull();
    expect([...store.keys()].sort()).toEqual(["read:standings:8", "read:stats:8", "read:toplists:8"]);
  });

  it("rebuild=reports 只为完赛场成文，pending 场跳过", async () => {
    const { env, ctx } = freshEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=reports&tid=8"),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "reports", tid: 8, built: 1, skipped: 0 });
    expect(await readReadModel(env.DB, "report", 800)).not.toBeNull();
    expect(await readReadModel(env.DB, "report", 801)).toBeNull();
  });

  it("rebuild=active 只重建进行中赛事的 standings/toplists/stats", async () => {
    const { env, ctx } = freshEnv();
    const doInstance = computeDo(env, ctx);

    const res = await doInstance.fetch(
      new Request("https://compute.internal/rebuild?rebuild=active&kinds=standings,toplists,stats"),
    );

    expect(res.status).toBe(200);
    // 归档赛事 9 被 status 过滤掉，只重建进行中的赛事 8。
    expect(await res.json()).toMatchObject({ ok: true, rebuild: "active", tournaments: [8] });
    for (const kind of ["standings", "toplists", "stats"] as const) {
      expect(await readReadModel(env.DB, kind, 8)).not.toBeNull();
      expect(await readReadModel(env.DB, kind, 9)).toBeNull();
    }
    expect(await readReadModel(env.DB, "report", 800)).toBeNull();
    expect(await readReadModel(env.DB, "report", 801)).toBeNull();
  });
});

describe("公开读未命中的 waitUntil 回归", () => {
  it("503 只入队一行 pending job，请求路径不调用 DO、不挂 waitUntil", async () => {
    const { env, sqlite } = freshEnv();
    const idFromName = vi.fn(() => {
      throw new Error("请求路径不应调用 DO");
    });
    env.COMPUTE = { idFromName };
    const waitUntil = vi.fn();

    const res = await app.request(
      "/api/public/tournaments/8/standings",
      {},
      env,
      execCtx(waitUntil),
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(idFromName).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
    expect(jobs(sqlite)).toEqual([
      { kind: "read-model", payload: "rebuild=standings&tid=8", status: "pending" },
    ]);
  });
});
