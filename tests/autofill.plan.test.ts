import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";
import { buildStandingsChainStmts, buildStandingsForStagesStmts } from "../worker/lib/standings";
import { runStageRebuildGuard } from "../worker/lib/rebuild-guard";
import { auditStmt } from "../worker/lib/audit";
import { buildAutoFillPlan } from "../worker/routes/admin/schedule";
import { processBackgroundJobs } from "../worker/lib/background-jobs";
import { createJobHandlers } from "../worker/lib/job-handlers";
import type { Bindings } from "../worker/env";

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

// 在 s9Env 上补伤停日历：赛季 9 的窗口 400 映射到预赛（90）、冲刺组（91）与后续轮（93），
// 重建前的快照靠 91 的映射把旧名册 entry 903 解析成 (team 93, season 9)。
function s9InjuryEnv() {
  const { env, sqlite } = s9Env();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
  sqlite.prepare(
    "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 9, 'league', 1, NULL, 1, 1, 7)"
  ).run();
  // 预赛（90）映射赛季：事件场次在 90，重算要从它解析出赛事日历
  sqlite.prepare(
    "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (90, 1, 0, 400, 1)"
  ).run();
  // 冲刺组（91）映射赛季：重建前快照要靠它把 entry 903 解析成 (team 93, season 9)
  sqlite.prepare(
    "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (91, 1, 0, 400, 1)"
  ).run();
  // 重建范围外的后续阶段（93，未配置取人规则 → 排期跳过）：留一场伤停窗口内的待赛，
  // 重算才知道伤停上下文仍有效、并真的写一条 injury_recalc 审计
  sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (93, 9, 'round_robin', 4, '后续轮', '{}')"
  ).run();
  sqlite.prepare(
    "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (93, 1, 0, 400, 1)"
  ).run();
  sqlite.prepare(
    "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (9200, 93, 1, 1, 903, 900, 'pending', 1, 2)"
  ).run();
  insertPlayer(sqlite, { id: 9300, teamId: 93, name: "P9300" });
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

  it("目标已开打：跳过并给出 target_started", async () => {
    const { env, sqlite } = s9Env({ targetMatches: true });
    sqlite.prepare("UPDATE match SET status = 'live' WHERE stage_id = 91").run();
    const plan = await readyPlan(env);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("target_started");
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

async function guardRejudge(env: Env) {
  await runStageRebuildGuard(
    env.DB as D1Database,
    { stageId: 90, tournamentId: 9, source: "scoring" },
    [],
    { autoFill: buildAutoFillPlan }
  );
}

// 把 903 vs 904 的胜者改成 904（away），名次 4/5 互换，两个下游名册都变
function flipBoundary(sqlite: DatabaseSync) {
  const flip = sqlite.prepare(
    "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
  ).get() as { id: number };
  sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?")
    .run(flip.id);
}

describe("runStageRebuildGuard：replacedStageIds", () => {
  it("两个下游都按新名次重建 → [91, 92]", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    flipBoundary(sqlite);
    const guard = await runStageRebuildGuard(
      env.DB as D1Database,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      { autoFill: buildAutoFillPlan }
    );
    expect(guard.followUpOk).toBe(true);
    expect(guard.replacedStageIds).toEqual([91, 92]);
  });

  it("一个下游已排期不碰、另一个重建 → [92]", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    sqlite
      .prepare("UPDATE match SET kickoff_week = 3 WHERE stage_id = 91 AND id = (SELECT MIN(id) FROM match WHERE stage_id = 91)")
      .run();
    flipBoundary(sqlite);
    const guard = await runStageRebuildGuard(
      env.DB as D1Database,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      { autoFill: buildAutoFillPlan }
    );
    expect(guard.replacedStageIds).toEqual([92]);
  });

  it("首次生成与 already_current 都不算重建 → 无重建阶段", async () => {
    const { env } = s9Env();
    const mark = { stageId: 90, tournamentId: 9, source: "scoring" as const };
    const first = await runStageRebuildGuard(env.DB as D1Database, mark, [], {
      autoFill: buildAutoFillPlan,
    });
    // 字段只在真正重建过下游时出现；首次生成保持原结果形状
    expect(first.replacedStageIds).toBeUndefined();
    const again = await runStageRebuildGuard(env.DB as D1Database, mark, [], {
      autoFill: buildAutoFillPlan,
    });
    expect(again.followUpOk).toBe(true);
    expect(again.replacedStageIds).toBeUndefined();
  });
});

function seedInjury(sqlite: DatabaseSync) {
  const evMatch = sqlite.prepare(
    "SELECT id FROM match WHERE stage_id = 90 AND (home_entry_id = 903 OR away_entry_id = 903) LIMIT 1"
  ).get() as { id: number };
  // 事件场次的周次/日给出伤停窗口起点：day 0 受伤、out_days 2 → 归期 day 3
  sqlite.prepare("UPDATE match SET kickoff_week = 1, kickoff_day = 1 WHERE id = ?").run(evMatch.id);
  // 伤病事件挂在预赛（90）的完赛场次上：重建只删下游场次，事件不会被级联删掉
  sqlite.prepare(
    "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (9500, ?, 903, 9300, 'injury_minor', 10, 1)"
  ).run(evMatch.id);
  sqlite.prepare(
    "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand) VALUES (1, 93, 9300, 9500, '踝关节扭伤', 2, 3, 9, 1)"
  ).run();
}

function countInjuryRecalc(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'injury_recalc'").get();
}

async function drainInjuryJobs(env: Env, sqlite: DatabaseSync) {
  const run = () =>
    processBackgroundJobs(env.DB as unknown as D1Database, createJobHandlers(env as unknown as Bindings), {
      onlyKinds: ["injury-recalc"],
    });
  for (let i = 0; i < 20; i += 1) {
    const pending = sqlite
      .prepare("SELECT COUNT(*) AS n FROM background_job WHERE kind = 'injury-recalc' AND status = 'pending'")
      .get() as { n: number };
    if (pending.n === 0) return;
    await run();
  }
}

describe("runStageRebuildGuard：重建后伤停重算", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    // 未映射的轮次会 warn（快照/重算都会打）：行为已由断言覆盖，这里只静音输出
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("重建前快照留住离队球队的伤停登记：按快照 id 入队 stage scan，消费后重算一次", async () => {
    const { env, sqlite } = s9InjuryEnv();
    await guardRejudge(env); // 首轮生成 91/92；91 的旧名册是 900-903
    seedInjury(sqlite);
    flipBoundary(sqlite);

    const res = await runStageRebuildGuard(
      env.DB as D1Database,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      { autoFill: buildAutoFillPlan }
    );
    expect(res.replacedStageIds).toEqual([91, 92]);
    // 快照在重建前拍下：91 的旧名册含 team 93，92 没有 93 的伤停
    expect(res.replacedStages).toEqual([
      { stageId: 91, injuryIds: [1] },
      { stageId: 92, injuryIds: [] },
    ]);
    // 请求内不重算；每个被替换阶段一条 stage scan
    expect(countInjuryRecalc(sqlite)).toEqual({ n: 0 });
    const queued = sqlite
      .prepare("SELECT payload FROM background_job WHERE kind = 'injury-recalc' ORDER BY id")
      .all() as unknown as Array<{ payload: string }>;
    expect(queued.map((row) => JSON.parse(row.payload))).toMatchObject([
      { scope: "stage", stageId: 91, trigger: "bracket_change", injuryIds: [1] },
      { scope: "stage", stageId: 92, trigger: "bracket_change", injuryIds: [] },
    ]);
    await drainInjuryJobs(env, sqlite);
    expect(countInjuryRecalc(sqlite)).toEqual({ n: 1 });
    // 钉住实际效果：窗口内仍在 93 的下游待赛（9200）被记为自动缺阵
    expect(sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = 1").all()).toEqual([
      { match_id: 9200 },
    ]);
  });

  it("restat 失败重试：首次快照不丢，伤停重算与审计仍各一次", async () => {
    const { env, sqlite } = s9InjuryEnv();
    await guardRejudge(env);
    seedInjury(sqlite);
    // 让旧 91 有一场已完赛并落榜：restat 批次才有内容可失败（否则 restat 为空，走不到重试）
    const oldMatch = sqlite.prepare("SELECT MIN(id) AS id FROM match WHERE stage_id = 91").get() as { id: number };
    sqlite.prepare(
      "UPDATE match SET status='finished', score_home=1, score_away=0, winner_entry_id=home_entry_id, finished_at=? WHERE id=?"
    ).run(ISO, oldMatch.id);
    const db = env.DB as D1Database;
    await db.batch(await buildStandingsForStagesStmts(db, 9, [91]));
    sqlite.prepare(
      "UPDATE match SET status='pending', score_home=NULL, score_away=NULL, winner_entry_id=NULL, finished_at=NULL WHERE id=?"
    ).run(oldMatch.id);
    flipBoundary(sqlite);

    const realBatch = db.batch.bind(db);
    let calls = 0;
    (db as unknown as { batch: (stmts: unknown[]) => Promise<unknown> }).batch = async (stmts: unknown[]) => {
      calls++;
      // 第 4 次 batch 是 restat：重建批次（第 3 次）已提交，restat 失败一次后重试
      if (calls === 4) throw new Error("restat failed once");
      return realBatch(stmts as Parameters<typeof realBatch>[0]);
    };

    const res = await runStageRebuildGuard(
      db,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      { autoFill: buildAutoFillPlan }
    );
    expect(res.replacedStageIds).toEqual([91, 92]);
    // 主写入 + 首段榜 + 重建 + 失败的 restat + 重试首段榜 + 销账。
    // 伤停重算改走后台 scan，不再占一次 batch。
    expect(calls).toBe(6);
    expect(countInjuryRecalc(sqlite)).toEqual({ n: 0 });
    await drainInjuryJobs(env, sqlite);
    expect(countInjuryRecalc(sqlite)).toEqual({ n: 1 });
  });

  it("首次生成（没有重建）不重算伤停", async () => {
    const { env, sqlite } = s9InjuryEnv();
    seedInjury(sqlite); // 首次生成之前就已有伤停登记
    await guardRejudge(env);
    expect(countInjuryRecalc(sqlite)).toEqual({ n: 0 });
  });
});

describe("buildAutoFillPlan：改判重建", () => {
  it("下游未排期：改判末轮后按新名次重建，旧场次被清掉", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    // 900-903 进 91、904-907 进 92
    const before91 = sqlite.prepare("SELECT home_entry_id, away_entry_id FROM match WHERE stage_id = 91").all();
    expect(before91).toHaveLength(6);

    // 把 903 vs 904 的胜者从 903（home）改成 904（away）
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?")
      .run(flip.id);

    // 先让榜跟上，再调计划（模拟守卫第一段）
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const rebuilt = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    expect(rebuilt.filled).toEqual([
      { stageId: 91, poolSize: 4, replaced: true },
      { stageId: 92, poolSize: 4, replaced: true },
    ]);
    await (env.DB as D1Database).batch(rebuilt.stmts);

    const ids91 = sqlite.prepare("SELECT DISTINCT entry_id FROM (SELECT home_entry_id AS entry_id FROM match WHERE stage_id = 91 UNION SELECT away_entry_id FROM match WHERE stage_id = 91) ORDER BY entry_id").all();
    expect(ids91.map((r: any) => r.entry_id)).toEqual([900, 901, 902, 904]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = 91").get()).toEqual({ n: 6 });
  });

  it("目标只有 pending 但已排期：不重建，给出 target_scheduled", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    sqlite.prepare("UPDATE match SET kickoff_week = 3 WHERE stage_id = 91 AND id = (SELECT MIN(id) FROM match WHERE stage_id = 91)").run();
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("target_scheduled");
    // 场次原样保留
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = 91").get()).toEqual({ n: 6 });
  });

  it("目标只有 pending 但被手动改期（kickoff_override）：不重建，给出 target_scheduled", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    sqlite.prepare("UPDATE match SET kickoff_override = 1 WHERE stage_id = 91 AND id = (SELECT MIN(id) FROM match WHERE stage_id = 91)").run();
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);
    const db = env.DB as D1Database;
    await db.batch(await buildStandingsChainStmts(db, 90));
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    expect(plan.filled.map((f) => f.stageId)).toEqual([92]);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("target_scheduled");
    // 场次原样保留
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = 91").get()).toEqual({ n: 6 });
  });

  it("批次中途失败：旧名册原地保留，没有半批写入", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    const db = env.DB as D1Database;
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);
    await db.batch(await buildStandingsChainStmts(db, 90));
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    const bad = db.prepare("INSERT INTO does_not_exist (id) VALUES (1)");
    await expect(db.batch([...plan.stmts, bad])).rejects.toThrow();
    // 旧名册原地保留，没有半批写入
    const ids91 = sqlite.prepare("SELECT DISTINCT entry_id FROM (SELECT home_entry_id AS entry_id FROM match WHERE stage_id = 91 UNION SELECT away_entry_id FROM match WHERE stage_id = 91) ORDER BY entry_id").all();
    expect(ids91.map((r: any) => r.entry_id)).toEqual([900, 901, 902, 903]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = 91").get()).toEqual({ n: 6 });
  });

  it("参赛集合没变：already_current，不重复洗牌", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    const before = sqlite.prepare("SELECT id, home_entry_id, away_entry_id FROM match WHERE stage_id = 91 ORDER BY id").all();
    await (env.DB as D1Database).batch(await buildStandingsChainStmts(env.DB as D1Database, 90));
    const plan = await buildAutoFillPlan(env as { DB: D1Database }, 9, 90);
    expect(plan.skipped.find((s) => s.stageId === 91)?.reason).toBe("already_current");
    expect(sqlite.prepare("SELECT id, home_entry_id, away_entry_id FROM match WHERE stage_id = 91 ORDER BY id").all()).toEqual(before);
  });

  it("重建后第三段清掉旧榜行：91 的 standing 只剩新名册", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    // 让 91 先有一张「旧榜」：finish 一场 → 建榜 → 再重置为 pending
    const oldMatch = sqlite.prepare("SELECT MIN(id) AS id FROM match WHERE stage_id = 91").get() as { id: number };
    sqlite.prepare(
      "UPDATE match SET status='finished', score_home=1, score_away=0, winner_entry_id=home_entry_id, finished_at=? WHERE id=?"
    ).run(ISO, oldMatch.id);
    const db = env.DB as D1Database;
    await db.batch(await buildStandingsForStagesStmts(db, 9, [91]));
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM standing WHERE stage_id = 91").get()).toEqual({ n: 4 });
    sqlite.prepare(
      "UPDATE match SET status='pending', score_home=NULL, score_away=NULL, winner_entry_id=NULL, finished_at=NULL WHERE id=?"
    ).run(oldMatch.id);

    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);
    await runStageRebuildGuard(
      db,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      { autoFill: buildAutoFillPlan }
    );
    const ids = sqlite.prepare("SELECT entry_id FROM standing WHERE stage_id = 91 ORDER BY entry_id").all();
    expect(ids.map((r: any) => r.entry_id)).toEqual([900, 901, 902, 904]);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM standing WHERE stage_id = 91").get()).toEqual({ n: 4 });
  });

  it("重建时 onAutoGenerated 只回调一次（restat 批次不重复触发）", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    const oldMatch = sqlite.prepare("SELECT MIN(id) AS id FROM match WHERE stage_id = 91").get() as { id: number };
    sqlite.prepare(
      "UPDATE match SET status='finished', score_home=1, score_away=0, winner_entry_id=home_entry_id, finished_at=? WHERE id=?"
    ).run(ISO, oldMatch.id);
    const db = env.DB as D1Database;
    await db.batch(await buildStandingsForStagesStmts(db, 9, [91]));
    sqlite.prepare(
      "UPDATE match SET status='pending', score_home=NULL, score_away=NULL, winner_entry_id=NULL, finished_at=NULL WHERE id=?"
    ).run(oldMatch.id);
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);

    const onAutoGenerated = vi.fn();
    const res = await runStageRebuildGuard(
      db,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      { autoFill: buildAutoFillPlan, onAutoGenerated }
    );
    expect(res.replacedStageIds).toEqual([91, 92]);
    expect(onAutoGenerated).toHaveBeenCalledTimes(1);
  });

  it("重建批次已提交、restat 失败重试：仍上报 replacedStageIds 且审计只写一次", async () => {
    const { env, sqlite } = s9Env();
    await guardRejudge(env);
    const oldMatch = sqlite.prepare("SELECT MIN(id) AS id FROM match WHERE stage_id = 91").get() as { id: number };
    sqlite.prepare(
      "UPDATE match SET status='finished', score_home=1, score_away=0, winner_entry_id=home_entry_id, finished_at=? WHERE id=?"
    ).run(ISO, oldMatch.id);
    const db = env.DB as D1Database;
    await db.batch(await buildStandingsForStagesStmts(db, 9, [91]));
    sqlite.prepare(
      "UPDATE match SET status='pending', score_home=NULL, score_away=NULL, winner_entry_id=NULL, finished_at=NULL WHERE id=?"
    ).run(oldMatch.id);
    const flip = sqlite.prepare(
      "SELECT id FROM match WHERE stage_id = 90 AND home_entry_id = 903 AND away_entry_id = 904"
    ).get() as { id: number };
    sqlite.prepare("UPDATE match SET winner_entry_id = 904, score_home = 0, score_away = 1 WHERE id = ?").run(flip.id);

    // 第 4 次 batch 是 restat：重建批次（第 3 次）已提交，restat 失败一次后重试
    const realBatch = db.batch.bind(db);
    let calls = 0;
    (db as unknown as { batch: (stmts: unknown[]) => Promise<unknown> }).batch = async (stmts: unknown[]) => {
      calls++;
      if (calls === 4) throw new Error("restat failed once");
      return realBatch(stmts as Parameters<typeof realBatch>[0]);
    };

    const res = await runStageRebuildGuard(
      db,
      { stageId: 90, tournamentId: 9, source: "scoring" },
      [],
      {
        autoFill: buildAutoFillPlan,
        autoBatchExtra: ({ replacedStageIds }) =>
          replacedStageIds.length === 0
            ? []
            : [auditStmt(db, 1, "stage_autofill_rebuild", 9000, { stageIds: replacedStageIds })],
      }
    );
    expect(res.replacedStageIds).toEqual([91, 92]);
    // 主写入 + 首段榜 + 重建 + 失败的 restat + 重试首段 + 重试 restat
    expect(calls).toBe(6);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'stage_autofill_rebuild'").get()
    ).toEqual({ n: 1 });
  });
});
