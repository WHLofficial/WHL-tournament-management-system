// 赛季级排期：解释落位（POST /seasons/:id/schedule/explain）。
// 口径：只在内存里做「假设性落位」再跑 auditSeason，不写库、不留审计；
// blockers 只算与本场直接相关的违规（matchId / relatedMatchId），以及本场所在档位的容量违规（matchId 0）；
// alternatives 只给本段档位池里的真实 slot，且只按本场违规计数排序。
//
// 夹具（6 段、1 个夏季 top 档池）：
//   第 1 轮窗口 201（第 1 天-第 3 天）：101 红蓝 第 1 天 18:00（已排），105 已开打同档；
//   第 2 轮窗口 202（第 1 天-第 3 天）：102 红黄 第 2 天 18:00（待解释）；
//   第 3 轮窗口 203（第 1 天-第 3 天）：103/104 同队只隔 24h —— 与本场无关的既有硬冲突；
//   第 4 轮窗口 204 没有场次（只用来把 203 从「末轮」摘出去）；
//   第 5 轮窗口 205：#107/#108 已占满第 1 天 18:00（cap 2），#109 用来验容量冲突；
//   第 6 轮窗口 206 没有场次（只用来把 205 从「末轮」摘出去）。
//   106 双方未定（第 2 轮），107-109 用独立球队（9-14）避免引入同队间隔噪音。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SeasonExplain } from "../worker/lib/kickoffSeason";
import { applyMigrations } from "./d1";
import { call, routeEnvOf } from "./kickoff-season.fixtures";

type Sqlite = DatabaseSync;

const iso = "2026-01-01T00:00:00Z";

/** 解释落位的小夹具：档池 5 个 slot（第 1/2/3 天），另带一处与本场无关的既有硬冲突。 */
function explainEnv(): { env: Record<string, unknown>; sqlite: Sqlite } {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (13, 1, 'S9 | 顶级联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (131, 13, 'round_robin', 1)").run();
  for (const [id, name] of [
    [1, "红队"],
    [2, "蓝队"],
    [3, "黄队"],
    [4, "绿队"],
    [5, "青队"],
    [6, "橙队"],
    [7, "紫队"],
    [8, "白队"],
    [9, "灰队"],
    [10, "棕队"],
    [11, "粉队"],
    [12, "金队"],
    [13, "银队"],
    [14, "铜队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 13, ?, ?)").run(900 + id, id, id);
  }

  // 第 2 天的 21:00 故意写两条重复 slot：alternatives 必须按 day|time 去重。
  const day1 = JSON.stringify([
    { time: "18:00", cap: 2 },
    { time: "21:00", cap: 2 },
  ]);
  const day2 = JSON.stringify([
    { time: "18:00", cap: 2 },
    { time: "21:00", cap: 2 },
    { time: "21:00", cap: 2 },
  ]);
  const day3 = JSON.stringify([{ time: "21:00", cap: 2 }]);
  // 第 4 天在池子里但不在段窗口（1–3）内：不能出现在 alternatives 里
  const day4 = JSON.stringify([{ time: "18:00", cap: 2 }]);
  const insertPool = sqlite.prepare(
    "INSERT INTO time_pool (season_id, phase, competition, day, slots) VALUES (1, 'summer', 'top', ?, ?)"
  );
  insertPool.run(1, day1);
  insertPool.run(2, day2);
  insertPool.run(3, day3);
  insertPool.run(4, day4);

  const insertWindow = sqlite.prepare(
    `INSERT INTO round_window
       (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
     VALUES (?, 1, 13, 'league', ?, NULL, 1, 1, 3)`
  );
  for (const [id, round] of [
    [201, 1],
    [202, 2],
    [203, 3],
    [204, 4],
    [205, 5],
    [206, 6],
  ] as const) {
    insertWindow.run(id, round);
  }
  sqlite
    .prepare(
      `INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
       VALUES (131, 1, 0, 201, 1), (131, 2, 0, 202, 2), (131, 3, 0, 203, 3), (131, 4, 0, 204, 4),
              (131, 5, 0, 205, 5), (131, 6, 0, 206, 6)`
    )
    .run();

  const insertMatch = sqlite.prepare(
    `INSERT INTO match
       (id, stage_id, round, slot, home_entry_id, away_entry_id, status,
        kickoff_week, kickoff_day, kickoff_time, kickoff_override, kickoff_reason)
     VALUES (?, 131, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`
  );
  // 101 与 102 同主队（红队），第 1 天 18:00 → 第 2 天 18:00 只隔 24h（hard）
  insertMatch.run(101, 1, 1, 901, 902, "pending", 1, 1, "18:00");
  insertMatch.run(102, 2, 1, 901, 903, "pending", 1, 2, "18:00");
  // 与本场无关的既有硬冲突：103/104 同队（绿队）只隔 24h
  insertMatch.run(103, 3, 1, 904, 905, "pending", 1, 1, "18:00");
  insertMatch.run(104, 3, 2, 904, 906, "pending", 1, 2, "18:00");
  // 已开打场次：explain 要 400
  insertMatch.run(105, 1, 2, 907, 908, "finished", 1, 1, "18:00");
  // 双方未定：explain 要 400
  insertMatch.run(106, 2, 2, null, null, "pending", null, null, null);
  // 205 第 1 天 18:00 已占满（cap 2）；109 用独立球队，容量是本场唯一违规
  insertMatch.run(107, 5, 1, 909, 910, "pending", 1, 1, "18:00");
  insertMatch.run(108, 5, 2, 911, 912, "pending", 1, 1, "18:00");
  insertMatch.run(109, 5, 3, 913, 914, "pending", 1, 2, "18:00");

  return { env: routeEnvOf(sqlite), sqlite };
}

const postExplain = (env: Record<string, unknown>, body: unknown) =>
  call(env, "/api/admin/seasons/1/schedule/explain", {
    method: "POST",
    body: JSON.stringify(body),
  });

const explain = async (env: Record<string, unknown>, body: unknown): Promise<SeasonExplain> => {
  const res = await postExplain(env, body);
  expect(res.status).toBe(200);
  return (await res.json()) as SeasonExplain;
};

const auditCount = (sqlite: Sqlite) =>
  (sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;

describe("赛季落位解释：explainSeasonPlacement", () => {
  it("同队只隔 24h 的假设落位：blockers 带该场（matchId 或 relatedMatchId）", async () => {
    const { env } = explainEnv();
    const r = await explain(env, { matchId: 102, segmentId: 202, day: 2, time: "18:00" });
    expect(r.locked).toBe(false);
    expect(r.blockers).toContainEqual(
      expect.objectContaining({
        matchId: 102,
        relatedMatchId: 101,
        level: "hard",
        teamId: 1,
      })
    );
    expect(r.blockers.some((v) => v.matchId === 102 || v.relatedMatchId === 102)).toBe(true);
  });

  it("alternatives 都是段内池子 slot、去重，按 hard/soft/report 升序，且只统计本场违规", async () => {
    const { env } = explainEnv();
    const r = await explain(env, { matchId: 102, segmentId: 202, day: 2, time: "18:00" });

    // 池子里第 2 天 18:00 是被解释的 slot 本身，要跳过 → 4 个候选
    expect(r.alternatives).toHaveLength(4);
    // 第 4 天在池子里但在段窗口外（1–3）：候选只给段内档位
    expect(r.alternatives.some((a) => a.day === 4)).toBe(false);
    expect(r.alternatives.map((a) => `${a.day}@${a.time}`)).toEqual([
      "3@21:00",
      "1@18:00",
      "1@21:00",
      "2@21:00",
    ]);
    // 返回的都是真实 slot（没有编造时刻、没有重复 day|time）
    const pool: Record<string, string[]> = {
      "1@18:00": ["18:00"],
      "1@21:00": ["21:00"],
      "2@18:00": ["18:00"],
      "2@21:00": ["21:00"],
      "3@21:00": ["21:00"],
    };
    for (const a of r.alternatives) {
      expect(a.segmentId).toBe(202);
      expect(a.time).toMatch(/^\d{2}:\d{2}$/);
      expect(pool[`${a.day}@${a.time}`]).toContain(a.time);
    }
    // R33：第 3 天 21:00 与本场只差 51h（两连主免 soft，落 report），
    // 若把 103/104 的既有硬冲突算进来，这里会变成 hard=1。
    expect(r.alternatives[0]).toEqual({
      segmentId: 202,
      day: 3,
      time: "21:00",
      counts: { hard: 0, soft: 0, report: 1 },
    });
    const hards = r.alternatives.map((a) => a.counts.hard);
    expect(hards).toEqual([...hards].sort((x, y) => x - y));
  });

  it("已公布段：locked=true、alternatives=[]，blockers 照常；非法时刻仍然 400", async () => {
    const { env, sqlite } = explainEnv();
    sqlite
      .prepare("UPDATE round_window SET locked_at = '2026-11-01T00:00:00Z' WHERE id = 202")
      .run();

    const locked = await explain(env, { matchId: 102, segmentId: 202, day: 2, time: "18:00" });
    expect(locked.locked).toBe(true);
    expect(locked.alternatives).toEqual([]);
    expect(locked.blockers.some((v) => v.matchId === 102 || v.relatedMatchId === 102)).toBe(true);

    // R32：段已公布也要先校验 slot，非法时刻回 400 而不是假 explain
    const bad = await postExplain(env, { matchId: 102, segmentId: 202, day: 2, time: "03:00" });
    expect(bad.status).toBe(400);
  });

  it("段外时刻 / 段外天数 400（day 1..7 且在段窗口内）", async () => {
    const { env } = explainEnv();
    const outOfPool = await postExplain(env, { matchId: 102, segmentId: 202, day: 2, time: "03:00" });
    expect(outOfPool.status).toBe(400);
    expect(((await outOfPool.json()) as { message: string }).message).toContain("可开球");

    // 窗口只开第 1–3 天，第 4 天在 1..7 内但越窗
    const outOfWindow = await postExplain(env, { matchId: 102, segmentId: 202, day: 4, time: "21:00" });
    expect(outOfWindow.status).toBe(400);
    expect(((await outOfWindow.json()) as { message: string }).message).toContain("排期段");

    // day 仍是 1..7（R37：不是 0..7）
    for (const day of [0, 8]) {
      const res = await postExplain(env, { matchId: 102, segmentId: 202, day, time: "18:00" });
      expect(res.status, `day=${day}`).toBe(400);
    }
  });

  it("已开打场次 400；场次不存在 404；段号对不上 / 双方未定 400", async () => {
    const { env } = explainEnv();
    const finished = await postExplain(env, { matchId: 105, segmentId: 201, day: 1, time: "18:00" });
    expect(finished.status).toBe(400);
    expect(((await finished.json()) as { message: string }).message).toContain("待排");

    const missing = await postExplain(env, { matchId: 9999, segmentId: 202, day: 2, time: "18:00" });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { message: string }).message).toContain("不存在");

    const wrongSegment = await postExplain(env, { matchId: 102, segmentId: 201, day: 2, time: "18:00" });
    expect(wrongSegment.status).toBe(400);
    expect(((await wrongSegment.json()) as { message: string }).message).toContain("不属于");

    const noTeams = await postExplain(env, { matchId: 106, segmentId: 202, day: 2, time: "21:00" });
    expect(noTeams.status).toBe(400);
    expect(((await noTeams.json()) as { message: string }).message).toContain("双方球队");
  });

  it("请求体形状非法一律 400（matchId/segmentId 整数、day 1..7、严格 HH:MM）", async () => {
    const { env } = explainEnv();
    const badBodies: unknown[] = [
      { matchId: "102", segmentId: 202, day: 2, time: "18:00" },
      { matchId: 102.5, segmentId: 202, day: 2, time: "18:00" },
      { matchId: 0, segmentId: 202, day: 2, time: "18:00" },
      { matchId: 102, segmentId: "202", day: 2, time: "18:00" },
      { matchId: 102, segmentId: 202.5, day: 2, time: "18:00" },
      { matchId: 102, segmentId: 202, day: 2.5, time: "18:00" },
      { matchId: 102, segmentId: 202, day: 2, time: "9:00" },
      { matchId: 102, segmentId: 202, day: 2, time: "24:00" },
      { matchId: 102, segmentId: 202, day: 2, time: "18:60" },
      { matchId: 102, segmentId: 202, day: 2, time: 1800 },
    ];
    for (const body of badBodies) {
      const res = await postExplain(env, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const path = "/api/admin/seasons/1/schedule/explain";
    for (const [label, body] of [
      ["malformed", "{not json"],
      ["array", "[]"],
      ["null", "null"],
      ["empty", ""],
    ] as const) {
      const res = await call(env, path, { method: "POST", body });
      expect(res.status, label).toBe(400);
    }
  });

  it("段内档位已满：blockers 带容量冲突（matchId 0），同档候选 counts.hard ≥ 1", async () => {
    const { env } = explainEnv();
    // 109 的原档（205 第 2 天 18:00）没占满：容量冲突不算它的
    const clean = await explain(env, { matchId: 109, segmentId: 205, day: 2, time: "18:00" });
    expect(clean.blockers).toEqual([]);

    // 205 第 1 天 18:00 已被 107/108 占满（cap 2）：落进去是容量硬冲突
    const full = await explain(env, { matchId: 109, segmentId: 205, day: 1, time: "18:00" });
    expect(full.blockers).toContainEqual(
      expect.objectContaining({
        matchId: 0,
        segmentId: 205,
        day: 1,
        time: "18:00",
        level: "hard",
      })
    );

    // 同一档作为候选不能算「干净」：容量硬冲突要计进 counts
    const alt = await explain(env, { matchId: 109, segmentId: 205, day: 2, time: "18:00" });
    const sameSlot = alt.alternatives.find((a) => a.day === 1 && a.time === "18:00");
    expect(sameSlot).toBeDefined();
    expect(sameSlot?.counts.hard).toBeGreaterThanOrEqual(1);
  });

  it("赛季不存在 404（seasonNotFound 分支）", async () => {
    const { env } = explainEnv();
    const res = await call(env, "/api/admin/seasons/999/schedule/explain", {
      method: "POST",
      body: JSON.stringify({ matchId: 102, segmentId: 202, day: 2, time: "18:00" }),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { message: string }).message).toBe("赛季不存在");
  });

  it("只读：explain 不写库、不留审计", async () => {
    const { env, sqlite } = explainEnv();
    await explain(env, { matchId: 102, segmentId: 202, day: 2, time: "18:00" });
    await explain(env, { matchId: 102, segmentId: 202, day: 3, time: "21:00" });

    expect(auditCount(sqlite)).toBe(0);
    expect(
      sqlite
        .prepare("SELECT kickoff_week, kickoff_day, kickoff_time, kickoff_reason FROM match WHERE id = 102")
        .get()
    ).toEqual({ kickoff_week: 1, kickoff_day: 2, kickoff_time: "18:00", kickoff_reason: null });
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_pin").get() as { n: number }).n).toBe(0);
  });
});
