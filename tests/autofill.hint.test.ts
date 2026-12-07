import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV } from "./d1";
import { buildStandingsChainStmts } from "../worker/lib/standings";
import { runStageRebuildGuard } from "../worker/lib/rebuild-guard";
import { describeAutofill } from "../worker/routes/admin/schedule";

const ISO = "2026-03-01T00:00:00Z";
const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
type Env = Record<string, unknown>;

// 与 tests/autofill.plan.test.ts 的 s9Env 同构；这里只需要 GET 详情与 describeAutofill。
// 赛事 9：8 队 90..97 / 报名 900..907 / 阶段 90 预赛、91 冲刺(1-4)、92 挑战(5-8)。
// 预赛 28 场全部完赛，home 恒赢 1-0，因此名次就是报名顺序 900..907。
function s9Env() {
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
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

async function guardRejudge(env: Env) {
  const { buildAutoFillPlan } = await import("../worker/routes/admin/schedule");
  await runStageRebuildGuard(
    env.DB as D1Database,
    { stageId: 90, tournamentId: 9, source: "scoring" },
    [],
    { autoFill: buildAutoFillPlan }
  );
}

describe("describeAutofill", () => {
  it("来源未完赛：waiting，还差 1 场", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE match SET status = 'pending' WHERE id = 9000").run();
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 91);
    expect(hint?.state).toBe("waiting");
    expect(hint?.message).toContain("还差 1 场");
  });

  it("来源收官且目标未生成：ready，可取 4 队", async () => {
    const { env } = s9Env();
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 91);
    expect(hint?.state).toBe("ready");
    expect(hint?.message).toContain("可取 4 队");
  });

  it("名册已与来源一致：null", async () => {
    const { env } = s9Env();
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const { buildAutoFillPlan } = await import("../worker/routes/admin/schedule");
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    await (env.DB as D1Database).batch(plan.stmts);
    expect(await describeAutofill(env as { DB: D1Database }, 9, 91)).toBeNull();
  });

  it("目标阶段是淘汰赛：不提示", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (93, 9, 'elim', 4, '附加赛', ?)"
    ).run(JSON.stringify({ source: { from: 2, to: 3, fromStage: 91 } }));
    expect(await describeAutofill(env as { DB: D1Database }, 9, 93)).toBeNull();
  });

  it("来源改判但目标未跟上：stale", async () => {
    const { env, sqlite } = s9Env();
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    // 先正常生成
    const { buildAutoFillPlan } = await import("../worker/routes/admin/schedule");
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    await (env.DB as D1Database).batch(plan.stmts);
    // 改判但不重建
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 91);
    expect(hint?.state).toBe("stale");
    expect(hint?.message).toContain("名册待重建");
  });

  it("区间越界：blocked，带上取不到第 N 名", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = 92")
      .run(JSON.stringify({ source: { from: 9, to: 10, fromStage: 90 } }));
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 92);
    expect(hint?.state).toBe("blocked");
    expect(hint?.message).toContain("取不到第 9");
  });

  it("可取队伍不足 2 支：blocked", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = 92")
      .run(JSON.stringify({ source: { from: 1, to: 1, fromStage: 90 } }));
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 92);
    expect(hint?.state).toBe("blocked");
    expect(hint?.message).toContain("不足 2 支");
  });

  it("来源还没有赛程：blocked", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("DELETE FROM match WHERE stage_id = 90").run();
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 91);
    expect(hint?.state).toBe("blocked");
    expect(hint?.message).toContain("还没有赛程");
  });

  it("管理端详情带 autofillHint", async () => {
    const { env, sqlite } = s9Env();
    sqlite.prepare("UPDATE match SET status = 'pending' WHERE id = 9000").run();
    const res = await app.request("/api/admin/tournaments/9", { headers: AUTH }, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stages: Array<{ id: number; autofillHint: string | null }> };
    expect(body.stages.find((s) => s.id === 91)?.autofillHint).toContain("还差");
  });

  it("改判后目标已有开打场次：stale，需手动重算", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    sqlite.prepare(
      "UPDATE match SET status = 'live' WHERE id = (SELECT MIN(id) FROM match WHERE stage_id = 91)"
    ).run();
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 91);
    expect(hint).toEqual({ state: "stale", message: "来源赛果已变，但已有开打/已排期场次，需手动重算" });
  });

  it("没有取人规则：null", async () => {
    const { env } = s9Env();
    expect(await describeAutofill(env as { DB: D1Database }, 9, 90)).toBeNull();
  });

  it("改判后来源阶段有场次开打：waiting，还差 1 场", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    sqlite.prepare(
      "UPDATE match SET status = 'live' WHERE id = (SELECT MIN(id) FROM match WHERE stage_id = 90)"
    ).run();
    const hint = await describeAutofill(env as { DB: D1Database }, 9, 91);
    expect(hint?.state).toBe("waiting");
    expect(hint?.message).toContain("还差 1 场");
  });
});
