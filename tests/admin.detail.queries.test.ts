// 管理端赛事详情查询合并（Task 3）：
// - GET /api/admin/tournaments/:id 的 stages[].entries / rosterState / autofillHint / roundDisplay
//   与旧逐阶段路径（describeAutofill / listStageEntries / stageRosterState / loadStageRoundDisplay）
//   逐字段一致；
// - 批量路径下总 prepare() 次数 ≤18（合并前同夹具约 40+）；
// - 批量辅助查询抛错时回退逐阶段路径，响应结构与内容不变。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import app from "../worker/index";
import type { StageDTO, TournamentDetailDTO } from "../shared/types";
import { applyMigrations, createTestD1, createTestKV } from "./d1";
import { buildStandingsChainStmts } from "../worker/lib/standings";
import { describeAutofill } from "../worker/routes/admin/schedule";
import { listStageEntries, stageRosterState } from "../worker/lib/stageEntry";
import { loadStageRoundDisplay } from "../worker/lib/stageRoundDisplay";

const ISO = "2026-03-01T00:00:00Z";
const AUTH = { Cookie: "whl_session=tok-admin" };
type Env = Record<string, unknown>;

// s9 同构夹具（4 阶段 / 3 个来源配置）：
// 8 队 90..97 / 报名 900..907 / 阶段 90 预赛、91 冲刺组(1-4)、92 挑战组(5-8)、93 排位组(1-4 ← 91)。
// 预赛 28 场全部完赛（home 恒赢 1-0）→ 积分榜 8 队按种子序；91/92 就绪待生成，93 的来源 91 尚无赛程。
// 名册：90 有 8 条 initial、91/92 各 4 条 range、93 空 → rosterState 分别为 ok/ok/ok/empty。
// 轮次映射：90 第 1 轮 → 第 1 轮，91 第 1 轮 → 第 15 轮，92/93 无映射。
async function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'superadmin', 0, 0)",
    )
    .run();
  for (let i = 0; i < 8; i++) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(90 + i, `T${90 + i}`, ISO);
  }
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (9, 1, 'S9', 'round_robin', 'running', 1, ?)",
    )
    .run(ISO);
  const st = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, 9, 'round_robin', ?, ?, ?)",
  );
  st.run(90, 1, "预赛", "{}");
  st.run(91, 2, "冲刺组", JSON.stringify({ source: { from: 1, to: 4 } }));
  st.run(92, 3, "挑战组", JSON.stringify({ source: { from: 5, to: 8, fromStage: 90 } }));
  st.run(93, 4, "排位组", JSON.stringify({ source: { from: 1, to: 4, fromStage: 91 } }));

  const entry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 9, ?, ?, NULL)",
  );
  for (let i = 0; i < 8; i++) entry.run(900 + i, 90 + i, i + 1);

  let mid = 9000;
  for (let i = 0; i < 8; i++) {
    for (let j = i + 1; j < 8; j++) {
      sqlite
        .prepare(
          `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status,
                              winner_entry_id, note, walkover_side, score_home, score_away, finished_at)
           VALUES (?, 90, 1, ?, NULL, ?, ?, 'finished', ?, NULL, '', 1, 0, ?)`,
        )
        .run(mid++, j, 900 + i, 900 + j, 900 + i, ISO);
    }
  }

  const se = sqlite.prepare(
    "INSERT INTO stage_entry (tournament_id, stage_id, entry_id, entry_source, seed, status) VALUES (9, ?, ?, ?, ?, 'active')",
  );
  for (let i = 0; i < 8; i++) se.run(90, 900 + i, "initial", i + 1);
  for (let i = 0; i < 4; i++) se.run(91, 900 + i, "range", i + 1);
  for (let i = 0; i < 4; i++) se.run(92, 904 + i, "range", i + 1);

  sqlite
    .prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 9, 'league', 1, NULL, 1, 1, 7)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (90, 1, 0, 400, 1)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (91, 1, 0, 400, 15)",
    )
    .run();

  const baseDb = createTestD1(sqlite);
  await baseDb.batch(await buildStandingsChainStmts(baseDb, 90));
  return { sqlite, baseDb };
}

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
}

function getDetail(db: D1Database) {
  return app.request("/api/admin/tournaments/9", { headers: AUTH }, makeEnv(db));
}

const stageOf = (body: TournamentDetailDTO, id: number): StageDTO =>
  body.stages.find((s) => s.id === id)!;

// 详情里的四个阶段字段逐一与旧逐阶段辅助函数结果对照。
async function expectParity(body: TournamentDetailDTO, db: D1Database) {
  const roundDisplay = await loadStageRoundDisplay(db, 9);
  for (const stage of body.stages) {
    const hint = await describeAutofill({ DB: db }, 9, stage.id);
    expect(stage.autofillHint, `stage ${stage.id} autofillHint`).toBe(hint?.message ?? null);
    expect(stage.entries, `stage ${stage.id} entries`).toEqual(
      await listStageEntries(db, stage.id),
    );
    expect(stage.rosterState, `stage ${stage.id} rosterState`).toBe(
      await stageRosterState(db, stage.id),
    );
    expect(stage.roundDisplay, `stage ${stage.id} roundDisplay`).toEqual(
      roundDisplay.get(stage.id) ?? [],
    );
  }
}

describe("管理端赛事详情批量读取（Task 3）", () => {
  it("名册/健康度/提示/轮次映射与旧逐阶段路径一致", async () => {
    const { baseDb } = await freshEnv();
    const res = await getDetail(baseDb);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TournamentDetailDTO;

    expect(body.stages.map((s) => s.id)).toEqual([90, 91, 92, 93]);
    expect(stageOf(body, 90).autofillHint).toBeNull();
    expect(stageOf(body, 91).autofillHint).toBe("来源已收官，可取 4 队，点「自动生成赛程」");
    expect(stageOf(body, 92).autofillHint).toBe("来源已收官，可取 4 队，点「自动生成赛程」");
    expect(stageOf(body, 93).autofillHint).toBe("来源阶段还没有赛程");

    expect(stageOf(body, 90).entries).toHaveLength(8);
    expect(stageOf(body, 91).entries).toHaveLength(4);
    expect(stageOf(body, 92).entries).toHaveLength(4);
    expect(stageOf(body, 93).entries).toEqual([]);
    expect(stageOf(body, 90).rosterState).toBe("ok");
    expect(stageOf(body, 91).rosterState).toBe("ok");
    expect(stageOf(body, 92).rosterState).toBe("ok");
    expect(stageOf(body, 93).rosterState).toBe("empty");

    expect(stageOf(body, 90).roundDisplay).toEqual([{ round: 1, displayRound: 1 }]);
    expect(stageOf(body, 91).roundDisplay).toEqual([{ round: 1, displayRound: 15 }]);
    expect(stageOf(body, 92).roundDisplay).toEqual([]);
    expect(stageOf(body, 93).roundDisplay).toEqual([]);

    await expectParity(body, baseDb);
  });

  it("总 prepare() 次数不超过 18", async () => {
    const { baseDb } = await freshEnv();
    let prepareCount = 0;
    const sqls: string[] = [];
    const countingDb = {
      prepare(sql: string) {
        prepareCount += 1;
        sqls.push(sql);
        return baseDb.prepare(sql);
      },
      batch(statements: D1PreparedStatement[]) {
        return baseDb.batch(statements);
      },
    } as unknown as D1Database;

    const res = await getDetail(countingDb);
    expect(res.status).toBe(200);
    const body = (await res.json()) as TournamentDetailDTO;
    await expectParity(body, baseDb);

    // 合并前同夹具约 40+ 次；批量路径实测 15 次，上限 18 防每阶段查询回潮。
    expect(prepareCount, `prepared statements:\n${sqls.join("\n---\n")}`).toBeLessThanOrEqual(18);
  });

  it("批量查询抛错时回退逐阶段路径，响应与正常路径一致", async () => {
    const { baseDb } = await freshEnv();
    const baselineRes = await getDetail(baseDb);
    expect(baselineRes.status).toBe(200);
    const baseline = (await baselineRes.json()) as TournamentDetailDTO;

    // 只拦批量专用 SQL：describeAutofills 的来源状态 GROUP BY、批量名册 IN 查询。
    const failingDb = {
      prepare(sql: string) {
        if (/GROUP BY stage_id, status/i.test(sql) || /se\.stage_id IN \(/i.test(sql)) {
          throw new Error("batch query down");
        }
        return baseDb.prepare(sql);
      },
    } as unknown as D1Database;

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await getDetail(failingDb);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(baseline);
      const messages = errSpy.mock.calls.map(([m]) => String(m));
      expect(messages.some((m) => /describeAutofills/i.test(m))).toBe(true);
      expect(messages.some((m) => /roster/i.test(m))).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });
});
