// 赛季级排期 S4：求解器尊重排期钉子（schedule_pin）。
// 钉子只改「哪一天哪一档」，不改窗口归属；求解器把它当不动场写进 fixed，
// 不进 assignments / state，局部搜索碰不到它。钉 vs 钉、钉 vs 不动场的冲突
// 在求解前就以 SeasonPinConflictError 拒绝（路由层映射成 409 钉子冲突）。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyMigrations, createTestD1 } from "./d1";
import { call, post, routeEnvOf } from "./kickoff-season.fixtures";
import { SeasonPinConflictError, scheduleSeason } from "../worker/lib/kickoffSeason";
import type { SeasonPinConflict, SeasonPlacement } from "../worker/lib/kickoffSeason";
import type { SeasonPin } from "../worker/lib/schedulePins";

const iso = "2026-01-01T00:00:00Z";
const OPTS = { segmentIds: [201, 202], seed: 7, steps: 80 };

/** 4 队小夹具：2 个联赛窗口（第 1 轮 2 场 + 第 2 轮 1 场），夏季 top 档池。 */
function solverEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, { upTo: "0045" });
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S10', 31)").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (13, 1, 'S10 | 顶级联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (131, 13, 'round_robin', 1)").run();
  for (const [id, name] of [
    [1, "红队"],
    [2, "蓝队"],
    [3, "黄队"],
    [4, "绿队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 13, ?, ?)").run(900 + id, id, id);
  }
  const slots = JSON.stringify([
    { time: "18:00", cap: 2 },
    { time: "21:00", cap: 2 },
    { time: "23:59", cap: 1 },
  ]);
  const insertPool = sqlite.prepare(
    "INSERT INTO time_pool (season_id, phase, competition, day, slots) VALUES (1, 'summer', 'top', ?, ?)"
  );
  insertPool.run(2, slots);
  insertPool.run(7, slots);

  const insertWindow = sqlite.prepare(
    `INSERT INTO round_window
       (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end, locked_at)
     VALUES (?, 1, 13, 'league', ?, NULL, 1, ?, ?, ?)`
  );
  insertWindow.run(201, 1, 2, 7, null);
  insertWindow.run(202, 2, 1, 7, null);
  sqlite
    .prepare(
      `INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
       VALUES (131, 1, 0, 201, 1), (131, 2, 0, 202, 2)`
    )
    .run();

  const insertMatch = sqlite.prepare(
    `INSERT INTO match
       (id, stage_id, round, slot, home_entry_id, away_entry_id, status,
        kickoff_week, kickoff_day, kickoff_time, kickoff_override, kickoff_reason)
     VALUES (?, 131, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertMatch.run(9001, 1, 1, 901, 902, "pending", null, null, null, 0, null);
  insertMatch.run(9002, 1, 1, 903, 904, "pending", null, null, null, 0, null);
  insertMatch.run(9003, 2, 1, 902, 904, "pending", null, null, null, 0, null);

  return { db: createTestD1(sqlite), env: routeEnvOf(sqlite), sqlite };
}

const pin = (matchId: number, segmentId: number, day: number, time: string): SeasonPin => ({
  matchId,
  segmentId,
  day,
  time,
  note: null,
  createdBy: null,
  createdAt: "",
});

const pinnedPlacement = (placements: SeasonPlacement[], matchId: number) =>
  placements.find((p) => p.matchId === matchId);

async function expectPinConflict(run: Promise<unknown>, conflicts: SeasonPinConflict[]) {
  const err = await run.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(SeasonPinConflictError);
  if (!(err instanceof SeasonPinConflictError)) return;
  expect(err.code).toBe("pin_conflicts");
  expect(err.conflicts).toEqual(conflicts);
}

describe("scheduleSeason 尊重排期钉子", () => {
  it("钉子把待排场次钉进指定档位：进 fixed，不进 assignments", async () => {
    const { db } = solverEnv();
    const r = await scheduleSeason(db, 1, { ...OPTS, pins: [pin(9001, 201, 2, "21:00")] });
    expect(r.candidates).toHaveLength(3);
    for (const c of r.candidates) {
      expect(c.pinnedMatchIds).toEqual([9001]);
      expect(c.assignments.some((a) => a.matchId === 9001)).toBe(false);
      expect(pinnedPlacement(c.fixed, 9001)).toMatchObject({
        matchId: 9001,
        segmentId: 201,
        week: 1,
        day: 2,
        time: "21:00",
        override: false,
        reason: "钉住",
        homeTeamId: 1,
        awayTeamId: 2,
      });
    }
    expect(pinnedPlacement(r.fixed, 9001)).toMatchObject({
      segmentId: 201,
      day: 2,
      time: "21:00",
      reason: "钉住",
    });
  });

  it("两颗钉子抢同一档位：求解前拒绝，reason=duplicate", async () => {
    const { db } = solverEnv();
    await expectPinConflict(
      scheduleSeason(db, 1, {
        ...OPTS,
        pins: [pin(9002, 201, 2, "18:00"), pin(9001, 201, 2, "18:00")],
      }),
      [{ aMatchId: 9001, bMatchId: 9002, segmentId: 201, day: 2, time: "18:00", reason: "duplicate" }]
    );
  });

  it("钉子撞上不动场（已开赛占位）：求解前拒绝，reason=fixed", async () => {
    const { db, sqlite } = solverEnv();
    sqlite
      .prepare("UPDATE match SET status = 'finished', kickoff_week = 1, kickoff_day = 2, kickoff_time = '18:00' WHERE id = 9002")
      .run();
    await expectPinConflict(scheduleSeason(db, 1, { ...OPTS, pins: [pin(9001, 201, 2, "18:00")] }), [
      { aMatchId: 9001, bMatchId: 9002, segmentId: 201, day: 2, time: "18:00", reason: "fixed" },
    ]);
  });

  it("状态不满足的钉子被忽略：已开赛 / 越窗改期 / 已公布段 / 段不符", async () => {
    // 已开赛（且已有真实时刻）：钉子被忽略，场次留在实际时刻
    const a = solverEnv();
    a.sqlite
      .prepare(
        "UPDATE match SET status = 'finished', kickoff_week = 1, kickoff_day = 2, kickoff_time = '18:00' WHERE id = 9002"
      )
      .run();
    const ra = await scheduleSeason(a.db, 1, {
      ...OPTS,
      pins: [pin(9002, 201, 2, "21:00"), pin(9001, 201, 2, "21:00")],
    });
    for (const c of ra.candidates) {
      expect(c.pinnedMatchIds).toEqual([9001]);
      expect(pinnedPlacement(c.fixed, 9002)).toMatchObject({
        segmentId: 201,
        day: 2,
        time: "18:00",
      });
      expect(c.assignments.some((x) => x.matchId === 9002)).toBe(false);
    }

    // 越窗改期（override 且已有开球时刻）
    const b = solverEnv();
    b.sqlite
      .prepare(
        "UPDATE match SET kickoff_week = 1, kickoff_day = 2, kickoff_time = '18:00', kickoff_override = 1, kickoff_reason = '转播' WHERE id = 9002"
      )
      .run();
    const rb = await scheduleSeason(b.db, 1, { ...OPTS, pins: [pin(9002, 201, 2, "21:00")] });
    for (const c of rb.candidates) expect(c.pinnedMatchIds).toEqual([]);

    // 已公布段
    const c = solverEnv();
    c.sqlite.prepare("UPDATE round_window SET locked_at = ? WHERE id = 202").run(iso);
    const rc = await scheduleSeason(c.db, 1, { ...OPTS, pins: [pin(9003, 202, 2, "18:00")] });
    for (const cd of rc.candidates) expect(cd.pinnedMatchIds).toEqual([]);

    // 钉子段和场次实际段不符
    const d = solverEnv();
    const rd = await scheduleSeason(d.db, 1, { ...OPTS, pins: [pin(9001, 202, 2, "18:00")] });
    for (const cd of rd.candidates) expect(cd.pinnedMatchIds).toEqual([]);
  });

  it("pinnedMatchIds 在三套候选上排序去重", async () => {
    const { db } = solverEnv();
    const r = await scheduleSeason(db, 1, {
      ...OPTS,
      // 9002 注入两次（不同档位）：归一化按 matchId 去重，只保留第一次出现的钉子，
      // 否则重复项会进 fixed 并触发 duplicate 冲突。
      pins: [
        pin(9002, 201, 2, "18:00"),
        pin(9001, 201, 2, "21:00"),
        pin(9002, 201, 2, "21:00"),
      ],
    });
    for (const c of r.candidates) expect(c.pinnedMatchIds).toEqual([9001, 9002]);
  });
});

describe("赛季排期钉子：预览/提交链路", () => {
  it("两颗钉子同档：preview 返回 409 钉子冲突（duplicate）", async () => {
    const { env } = solverEnv();
    const put = (matchId: number) =>
      call(env, `/api/admin/seasons/1/schedule/pins/${matchId}`, {
        method: "PUT",
        body: JSON.stringify({ segmentId: 201, day: 2, time: "18:00" }),
      });
    expect((await put(9001)).status).toBe(200);
    expect((await put(9002)).status).toBe(200);

    const res = await post(env, "/api/admin/seasons/1/schedule/preview", OPTS);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string; conflicts: SeasonPinConflict[] };
    expect(body.message).toBe("钉子冲突");
    expect(body.conflicts).toEqual([
      { aMatchId: 9001, bMatchId: 9002, segmentId: 201, day: 2, time: "18:00", reason: "duplicate" },
    ]);
  });

  it("预览后改了钉子，拿旧 key/hash 提交 → 409 预览已过期且不写库", async () => {
    const { env, sqlite } = solverEnv();
    const putPin = (day: number, time: string) =>
      call(env, "/api/admin/seasons/1/schedule/pins/9001", {
        method: "PUT",
        body: JSON.stringify({ segmentId: 201, day, time }),
      });
    expect((await putPin(2, "18:00")).status).toBe(200);

    const preview = await post(env, "/api/admin/seasons/1/schedule/preview", OPTS);
    expect(preview.status).toBe(200);
    const body = (await preview.json()) as {
      candidates: Array<{ key: string; hash: string; pinnedMatchIds: number[] }>;
    };
    const pick = body.candidates[0];
    expect(pick.pinnedMatchIds).toEqual([9001]);

    expect((await putPin(2, "21:00")).status).toBe(200);
    const stale = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: pick.key,
      hash: pick.hash,
      ...OPTS,
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { message: string }).message).toContain("预览已过期");
    expect(
      sqlite
        .prepare(
          "SELECT kickoff_week AS w, kickoff_day AS d, kickoff_time AS t, kickoff_reason AS r FROM match WHERE id = 9001"
        )
        .get()
    ).toEqual({ w: null, d: null, t: null, r: null });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_revision WHERE season_id = 1").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_revision_assignment").get()).toEqual({ n: 0 });
  });

  it("commit 把钉子写进 match.kickoff_*（钉子不在 assignments 里也要落库）", async () => {
    const { env, sqlite } = solverEnv();
    expect(
      (
        await call(env, "/api/admin/seasons/1/schedule/pins/9001", {
          method: "PUT",
          body: JSON.stringify({ segmentId: 201, day: 2, time: "21:00" }),
        })
      ).status
    ).toBe(200);

    const preview = await post(env, "/api/admin/seasons/1/schedule/preview", OPTS);
    expect(preview.status).toBe(200);
    const body = (await preview.json()) as {
      candidates: Array<{ key: string; hash: string }>;
    };
    const pick = body.candidates[0];
    const res = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: pick.key,
      hash: pick.hash,
      ...OPTS,
    });
    const resBody = (await res.json()) as { message?: string; violations?: unknown };
    expect(res.status, JSON.stringify(resBody)).toBe(200);

    expect(
      sqlite
        .prepare(
          "SELECT kickoff_week AS w, kickoff_day AS d, kickoff_time AS t, kickoff_override AS o, kickoff_reason AS r FROM match WHERE id = 9001"
        )
        .get()
    ).toEqual({ w: 1, d: 2, t: "21:00", o: 0, r: "钉住" });
    expect(sqlite.prepare("SELECT match_id, day, time FROM schedule_pin WHERE season_id = 1").all()).toEqual([
      { match_id: 9001, day: 2, time: "21:00" },
    ]);

    // C1 回归：reason 落库后，publish 的 hash 才能和版本对齐，不能永远 409。
    const publish = await post(env, "/api/admin/seasons/1/schedule/publish", {});
    expect(publish.status, JSON.stringify(await publish.clone().json())).toBe(200);
  });

  it("钉子造成的 48h 硬冲突不拦 commit，但保留在 violations 里", async () => {
    const { env } = solverEnv();
    const putPin = (matchId: number, segmentId: number, day: number, time: string) =>
      call(env, `/api/admin/seasons/1/schedule/pins/${matchId}`, {
        method: "PUT",
        body: JSON.stringify({ segmentId, day, time }),
      });
    // 9001 与 9003 都有蓝队，3h 间隔；两场都是钉子。
    expect((await putPin(9001, 201, 2, "18:00")).status).toBe(200);
    expect((await putPin(9003, 202, 2, "21:00")).status).toBe(200);

    const preview = await post(env, "/api/admin/seasons/1/schedule/preview", OPTS);
    expect(preview.status).toBe(200);
    const body = (await preview.json()) as {
      candidates: Array<{
        key: string;
        hash: string;
        violations: Array<{ level: string; reason: string }>;
      }>;
    };
    const pick = body.candidates[0];
    expect(
      pick.violations.some((v) => v.level === "hard" && v.reason.includes("间隔 3.0h < 48h"))
    ).toBe(true);

    const res = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: pick.key,
      hash: pick.hash,
      ...OPTS,
    });
    const resBody = (await res.json()) as {
      message?: string;
      violations: Array<{ level: string; reason: string }>;
    };
    expect(res.status, JSON.stringify(resBody)).toBe(200);
    expect(
      resBody.violations.some((v) => v.level === "hard" && v.reason.includes("间隔 3.0h < 48h"))
    ).toBe(true);
  });

  it("与钉子无关的硬冲突仍然 409", async () => {
    const { env, sqlite } = solverEnv();
    // 9002 已开赛并占住末轮的 23:59；9003 会被排到同一时刻，四队同队 0h 间隔。
    // 依赖固定 seed=7/steps=80 下末轮折叠到 day 7 23:59；换 seed 或改夹具时，
    // 需要保证每个可用档位都能产生「与钉子无关」的硬冲突，否则本用例前提失效。
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', kickoff_week = 1, kickoff_day = 7, kickoff_time = '23:59' WHERE id = 9002"
      )
      .run();
    expect(
      (
        await call(env, "/api/admin/seasons/1/schedule/pins/9001", {
          method: "PUT",
          body: JSON.stringify({ segmentId: 201, day: 2, time: "18:00" }),
        })
      ).status
    ).toBe(200);

    const preview = await post(env, "/api/admin/seasons/1/schedule/preview", OPTS);
    expect(preview.status).toBe(200);
    const body = (await preview.json()) as {
      candidates: Array<{ key: string; hash: string }>;
    };
    const pick = body.candidates[0];
    const res = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: pick.key,
      hash: pick.hash,
      ...OPTS,
    });
    expect(res.status).toBe(409);
    const resBody = (await res.json()) as {
      message: string;
      violations: Array<{ level: string; reason: string }>;
    };
    expect(resBody.message).toContain("硬冲突");
    expect(resBody.violations.some((v) => v.level === "hard" && v.reason.includes("间隔 0.0h"))).toBe(true);
  });

  it("范围外的钉子不参与本次求解：场次不动、钉子保留", async () => {
    const { env, sqlite } = solverEnv();
    expect(
      (
        await call(env, "/api/admin/seasons/1/schedule/pins/9003", {
          method: "PUT",
          body: JSON.stringify({ segmentId: 202, day: 2, time: "18:00" }),
        })
      ).status
    ).toBe(200);

    const opts = { segmentIds: [201], seed: 7, steps: 80 };
    const preview = await post(env, "/api/admin/seasons/1/schedule/preview", opts);
    expect(preview.status).toBe(200);
    const body = (await preview.json()) as {
      candidates: Array<{ key: string; hash: string; pinnedMatchIds: number[] }>;
    };
    const pick = body.candidates[0];
    expect(pick.pinnedMatchIds).toEqual([]);

    const res = await post(env, "/api/admin/seasons/1/schedule/commit", {
      key: pick.key,
      hash: pick.hash,
      ...opts,
    });
    expect(res.status).toBe(200);
    expect(
      sqlite
        .prepare("SELECT kickoff_week AS w, kickoff_day AS d, kickoff_time AS t FROM match WHERE id = 9003")
        .get()
    ).toEqual({ w: null, d: null, t: null });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_pin WHERE season_id = 1 AND match_id = 9003").get()
    ).toEqual({ n: 1 });
  });
});
