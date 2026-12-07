import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, createTestKV } from "./d1";
import { buildStandingsChainStmts } from "../worker/lib/standings";
import { buildAutoFillPlan } from "../worker/routes/admin/schedule";

const ISO = "2026-03-01T00:00:00Z";
type Env = Record<string, unknown>;

// 赛事 9：8 队 90..97 / 报名 900..907 / 阶段 90 预赛、91 冲刺(1-4)、92 挑战(5-8)。
// 预赛 28 场全部完赛，home 恒赢 1-0，因此名次就是报名顺序 900..907。
function s9Env(opts: { targetMatches?: boolean } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite.prepare(
    "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'superadmin', 0, 0)"
  ).run();
  for (let i = 0; i < 8; i++) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(90 + i, `T${90 + i}`, ISO);
  }
  sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (9, 1, 'S9', 'round_robin', 'running', 1, ?)"
  ).run(ISO);
  const st = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, 9, ?, ?, ?, ?)"
  );
  st.run(90, "round_robin", 1, "预赛", "{}");
  st.run(91, "round_robin", 2, "冲刺组", JSON.stringify({ source: { from: 1, to: 4 } }));
  st.run(92, "round_robin", 3, "挑战组", JSON.stringify({ source: { from: 5, to: 8, fromStage: 90 } }));
  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 9, ?, ?, NULL)"
  );
  for (let i = 0; i < 8; i++) e.run(900 + i, 90 + i, i + 1);

  let mid = 9000;
  for (let i = 0; i < 8; i++) {
    for (let j = i + 1; j < 8; j++) {
      sqlite.prepare(
        `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status,
                            winner_entry_id, note, walkover_side, score_home, score_away, finished_at)
         VALUES (?, 90, 1, ?, NULL, ?, ?, 'finished', ?, NULL, '', 1, 0, ?)`
      ).run(mid++, j, 900 + i, 900 + j, 900 + i, ISO);
    }
  }
  if (opts.targetMatches) {
    sqlite.prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status,
                          winner_entry_id, note, walkover_side)
       VALUES (9100, 91, 1, 1, NULL, 900, 901, 'pending', NULL, NULL, '')`
    ).run();
  }
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

async function readyPlan(env: Env) {
  await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
  return buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
}

describe("buildAutoFillPlan：结构化原因", () => {
  it("来源未完赛：不写场次，给出 source_unfinished", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE match SET status = 'pending' WHERE id = 9000").run();
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    expect(plan.stmts).toHaveLength(0);
    expect(plan.filled).toHaveLength(0);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("source_unfinished");
  });

  it("目标已有场次：跳过并给出 target_has_matches", async () => {
    const { env } = s9Env({ targetMatches: true });
    const plan = await readyPlan(env);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("target_has_matches");
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
  });

  it("未配置取人规则：跳过并给出 no_source，其他下游照常生成", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET config_json = '{}' WHERE id = 91").run();
    const plan = await readyPlan(env);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("no_source");
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
  });

  it("取人来源不存在或不在本阶段之前：给出 not_trigger", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = 91")
      .run(JSON.stringify({ source: { from: 1, to: 4, fromStage: 999 } }));
    const plan = await readyPlan(env);
    const skip = plan.skipped.find((s) => s.stageId === 91);
    expect(skip?.reason).toBe("not_trigger");
    expect(skip?.message).toBe("取人来源阶段不存在或不在本阶段之前");
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
  });

  it("来源存在但不是本次刚收官的阶段：not_trigger 给出另一条文案", async () => {
    // 92 的来源是 90（存在且更早），但本次触发来自 prev=91
    const { env } = s9Env();
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 91);
    const skip = plan.skipped.find((s) => s.stageId === 92);
    expect(skip?.reason).toBe("not_trigger");
    expect(skip?.message).toBe("取人来源不是本次刚收官的阶段");
  });

  it("目标是淘汰赛：跳过并给出 target_elim，不写 91 的场次", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET kind = 'elim' WHERE id = 91").run();
    const plan = await readyPlan(env);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("target_elim");
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
    await (env as { DB: D1Database }).DB.batch(plan.stmts);
    const rows = sqlite.prepare(
      "SELECT stage_id, COUNT(*) AS n FROM match WHERE stage_id IN (91, 92) GROUP BY stage_id ORDER BY stage_id"
    ).all();
    expect(rows).toEqual([{ stage_id: 92, n: 6 }]);
  });

  it("取到的队伍不足 2 支：跳过并给出 pool_too_small", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = 91")
      .run(JSON.stringify({ source: { from: 1, to: 1, fromStage: 90 } }));
    const plan = await readyPlan(env);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("pool_too_small");
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
  });

  it("取人区间越界：source_error 带上 takeRangePool 的中文原因", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = 92")
      .run(JSON.stringify({ source: { from: 9, to: 10, fromStage: 90 } }));
    const plan = await readyPlan(env);
    const skip = plan.skipped.find((s) => s.stageId === 92);
    expect(skip?.reason).toBe("source_error");
    expect(skip?.message).toContain("取不到第 9");
  });

  it("并行下游复用同一次未完赛计数：同一来源阶段只查一次", async () => {
    const { env } = s9Env();
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const base = env.DB as D1Database;
    const sqls: string[] = [];
    const counting = {
      prepare(sql: string) {
        sqls.push(sql);
        return base.prepare(sql);
      },
    };
    await buildAutoFillPlan({ DB: counting as unknown as D1Database }, 9, 90);
    expect(sqls.filter((s) => s.includes("status != 'finished'"))).toHaveLength(1);
  });

  it("正常路径：两个并行下游各自 6 场，filled 带 poolSize，批次可执行", async () => {
    const { env, sqlite } = s9Env();
    const plan = await readyPlan(env);
    expect(plan.skipped).toHaveLength(0);
    expect(plan.filled).toEqual([
      { stageId: 91, poolSize: 4, replaced: false },
      { stageId: 92, poolSize: 4, replaced: false },
    ]);
    expect(plan.stmts).toHaveLength(12);
    await (env as { DB: D1Database }).DB.batch(plan.stmts);
    const rows = sqlite.prepare(
      "SELECT stage_id, COUNT(*) AS n FROM match WHERE stage_id IN (91, 92) GROUP BY stage_id ORDER BY stage_id"
    ).all();
    expect(rows).toEqual([
      { stage_id: 91, n: 6 },
      { stage_id: 92, n: 6 },
    ]);
  });
});
