// 排名快照回填的可测试规划层（Task 4）：
// 回填不重算 standing，只复用 worker/lib/standings.ts 的纯计算函数规划快照 SQL。
// 钉三件事：
//   1) planStageSnapshotSql 与 buildRankSnapshotRows / worker 写入路径结果逐字段一致
//      （完整轮次、轮空、带入、扣分）
//   2) buildBackfillSql 按 tournament 先删旧快照再重插，只输出 standing_rank_snapshot 语句且幂等
//   3) 只读赛果：未完成轮次截断、BYE pending 不阻塞轮次
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, sqlAll, sqlGet } from "./d1";
import { BYE_NOTE } from "../shared/matchNotes";
import {
  buildRankSnapshotRows,
  buildStandingsForOneStageStmts,
  type SnapshotEntryRow,
  type SnapshotMatchRow,
  type StageTotals,
} from "../worker/lib/standings";
import {
  buildBackfillSql,
  planStageSnapshotSql,
  type BackfillStageInput,
  type SnapshotSql,
} from "../scripts/lib/standingsBackfill";

const ISO = "2026-02-01T00:00:00Z";

function makeSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);
  return sqlite;
}

function addTeam(sqlite: DatabaseSync, id: number): void {
  sqlite
    .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
    .run(id, `队${id}`, ISO);
}

function addTournament(sqlite: DatabaseSync, id: number, configJson: string | null = null): void {
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, config_json) VALUES (?, 1, ?, ?, 'running', 1, ?, ?)"
    )
    .run(id, `赛事${id}`, "round_robin", ISO, configJson ?? "{}");
}

function addStage(
  sqlite: DatabaseSync,
  id: number,
  tournamentId: number,
  kind: string,
  sortOrder: number,
  configJson: string | null = null
): void {
  sqlite
    .prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(id, tournamentId, kind, sortOrder, `阶段${id}`, configJson ?? "{}");
}

function addEntry(
  sqlite: DatabaseSync,
  id: number,
  tournamentId: number,
  teamId: number,
  seed: number,
  groupId: number | null = null
): void {
  sqlite
    .prepare(
      "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)"
    )
    .run(id, tournamentId, teamId, seed, groupId);
}

let nextMatchId = 1;

function addMatch(sqlite: DatabaseSync, stageId: number, m: SnapshotMatchRow): void {
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id,
         score_home, score_away, status, winner_entry_id, note, walkover_side, pen_home, pen_away)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    )
    .run(
      nextMatchId++,
      stageId,
      m.round,
      m.home_entry_id,
      m.away_entry_id,
      m.score_home,
      m.score_away,
      m.status,
      m.note,
      m.walkover_side ?? "",
      m.pen_home,
      m.pen_away
    );
}

function finished(round: number, home: number, away: number, sh: number, sa: number): SnapshotMatchRow {
  return {
    round,
    status: "finished",
    note: null,
    home_entry_id: home,
    away_entry_id: away,
    score_home: sh,
    score_away: sa,
    pen_home: null,
    pen_away: null,
    walkover_side: null,
  };
}

function pending(round: number, home: number, away: number): SnapshotMatchRow {
  return {
    round,
    status: "pending",
    note: null,
    home_entry_id: home,
    away_entry_id: away,
    score_home: null,
    score_away: null,
    pen_home: null,
    pen_away: null,
    walkover_side: null,
  };
}

function bye(round: number, home: number, status: "pending" | "finished" = "pending"): SnapshotMatchRow {
  return {
    round,
    status,
    note: BYE_NOTE,
    home_entry_id: home,
    away_entry_id: null,
    score_home: null,
    score_away: null,
    pen_home: null,
    pen_away: null,
    walkover_side: null,
  };
}

type SnapshotDbRow = {
  tournament_id: number;
  stage_id: number;
  group_key: number;
  stage_round: number;
  entry_id: number;
  team_id: number;
  rank: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goals_for: number;
  goals_against: number;
  pts: number;
  points_deducted: number;
};

function snapshotRows(sqlite: DatabaseSync, stageId?: number): SnapshotDbRow[] {
  const where = stageId == null ? "" : "WHERE stage_id = ?";
  return sqlAll<SnapshotDbRow>(
    sqlite,
    `SELECT tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
            rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted
     FROM standing_rank_snapshot ${where}
     ORDER BY tournament_id, stage_id, stage_round, entry_id`,
    ...(stageId == null ? [] : [stageId])
  );
}

function runStatements(sqlite: DatabaseSync, statements: SnapshotSql[]): void {
  for (const stmt of statements) {
    sqlite.prepare(stmt.sql).run(...stmt.params);
  }
}

describe("standing rank snapshot backfill", () => {
  it("planStageSnapshotSql 复用纯计算：完整轮次/轮空/带入/扣分与写入路径一致", async () => {
    // A. 4 队 2 轮 + 第 3 轮仅轮空（pending）：轮次 [1,2]，8 行
    const sqlite = makeSqlite();
    const tournamentId = 30;
    const stageId = 300;
    addTournament(sqlite, tournamentId);
    addStage(sqlite, stageId, tournamentId, "round_robin", 1);
    const entryIds = [900, 901, 902, 903];
    for (let i = 0; i < entryIds.length; i++) {
      addTeam(sqlite, 500 + i);
      addEntry(sqlite, entryIds[i], tournamentId, 500 + i, i + 1);
    }
    const entries: SnapshotEntryRow[] = entryIds.map((id, i) => ({
      id,
      team_id: 500 + i,
      group_id: null,
      seed: i + 1,
    }));
    const matches: SnapshotMatchRow[] = [
      finished(1, 900, 901, 2, 0),
      finished(1, 902, 903, 1, 1),
      finished(2, 901, 902, 0, 1),
      finished(2, 900, 903, 3, 0),
      bye(3, 903),
    ];
    for (const m of matches) addMatch(sqlite, stageId, m);

    const input: BackfillStageInput = {
      tournamentId,
      stageId,
      kind: "round_robin",
      sortOrder: 1,
      configJson: null,
      stages: [{ id: stageId, kind: "round_robin", sort_order: 1, config_json: "{}" }],
      entries,
      matches,
      deducts: new Map(),
    };
    const chain: ("gd" | "gf" | "h2h")[] = ["gd", "gf", "h2h"];
    const plan = planStageSnapshotSql(input, chain);
    expect(plan.rounds).toEqual([1, 2]);
    expect(plan.rows).toBe(8);

    runStatements(sqlite, plan.statements);
    const expected = buildRankSnapshotRows({
      stageId,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain,
    })
      .map((r): SnapshotDbRow => ({
        tournament_id: tournamentId,
        stage_id: r.stageId,
        group_key: r.groupKey,
        stage_round: r.stageRound,
        entry_id: r.entryId,
        team_id: r.teamId,
        rank: r.rank,
        played: r.played,
        won: r.won,
        drawn: r.drawn,
        lost: r.lost,
        goals_for: r.goalsFor,
        goals_against: r.goalsAgainst,
        pts: r.pts,
        points_deducted: r.pointsDeducted,
      }))
      .sort(
        (a, b) =>
          a.stage_round - b.stage_round ||
          a.entry_id - b.entry_id ||
          a.tournament_id - b.tournament_id
      );
    expect(snapshotRows(sqlite, stageId)).toEqual(expected);

    // B. 带入（record × 0.5）+ 阶段扣分/全局扣分：与 worker buildStandingsForOneStageStmts 写入结果一致
    const sqlite2 = makeSqlite();
    const tid2 = 31;
    const srcStage = 310;
    const dstStage = 311;
    addTournament(sqlite2, tid2);
    addStage(sqlite2, srcStage, tid2, "round_robin", 1, "{}");
    addStage(
      sqlite2,
      dstStage,
      tid2,
      "round_robin",
      2,
      JSON.stringify({ carry: { mode: "record", multiplier: 0.5 } })
    );
    const entryIds2 = [910, 911, 912, 913];
    for (let i = 0; i < entryIds2.length; i++) {
      addTeam(sqlite2, 510 + i);
      addEntry(sqlite2, entryIds2[i], tid2, 510 + i, i + 1);
    }
    const sourceStandingRows: NonNullable<BackfillStageInput["sourceStandingRows"]> = [
      { entry_id: 910, played: 1, won: 1, drawn: 0, lost: 0, gf: 2, ga: 0, pts: 3 },
      { entry_id: 911, played: 1, won: 0, drawn: 1, lost: 0, gf: 1, ga: 1, pts: 1 },
      { entry_id: 912, played: 1, won: 0, drawn: 1, lost: 0, gf: 1, ga: 1, pts: 1 },
      { entry_id: 913, played: 1, won: 0, drawn: 0, lost: 1, gf: 0, ga: 2, pts: 0 },
    ];
    for (const r of sourceStandingRows) {
      sqlite2
        .prepare(
          `INSERT INTO standing (stage_id, entry_id, played, won, drawn, lost, pts, gf, ga)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(srcStage, r.entry_id, r.played, r.won, r.drawn, r.lost, r.pts, r.gf, r.ga);
    }
    const matches2: SnapshotMatchRow[] = [
      finished(1, 910, 911, 1, 0),
      finished(1, 912, 913, 2, 2),
      finished(2, 911, 912, 0, 1),
      finished(2, 910, 913, 1, 1),
    ];
    for (const m of matches2) addMatch(sqlite2, dstStage, m);
    sqlite2
      .prepare("INSERT INTO points_deduction (entry_id, stage_id, points) VALUES (?, ?, ?)")
      .run(910, dstStage, 1);
    sqlite2
      .prepare("INSERT INTO points_deduction (entry_id, stage_id, points) VALUES (?, ?, ?)")
      .run(911, null, 1);

    const db2 = createTestD1(sqlite2);
    const workerStmts = await buildStandingsForOneStageStmts(db2, dstStage);
    await db2.batch(workerStmts);
    const workerSnapshot = snapshotRows(sqlite2, dstStage);
    expect(workerSnapshot.length).toBe(8);

    const stages2: BackfillStageInput["stages"] = [
      { id: srcStage, kind: "round_robin", sort_order: 1, config_json: "{}" },
      {
        id: dstStage,
        kind: "round_robin",
        sort_order: 2,
        config_json: JSON.stringify({ carry: { mode: "record", multiplier: 0.5 } }),
      },
    ];
    const input2: BackfillStageInput = {
      tournamentId: tid2,
      stageId: dstStage,
      kind: "round_robin",
      sortOrder: 2,
      configJson: null,
      stages: stages2,
      entries: entryIds2.map((id, i) => ({
        id,
        team_id: 510 + i,
        group_id: null,
        seed: i + 1,
      })),
      matches: matches2,
      sourceStandingRows,
      deducts: new Map([
        [910, 1],
        [911, 1],
      ]),
    };
    const plan2 = planStageSnapshotSql(input2, chain);
    expect(plan2.rounds).toEqual([1, 2]);
    expect(plan2.rows).toBe(8);

    sqlite2.exec(`DELETE FROM standing_rank_snapshot WHERE stage_id = ${dstStage}`);
    runStatements(sqlite2, plan2.statements);
    expect(snapshotRows(sqlite2, dstStage)).toEqual(workerSnapshot);

    // computedSourceTotals 优先路径：与 sourceStandingRows 组装结果一致
    const computed = new Map<number, StageTotals>(
      sourceStandingRows.map((r) => [
        r.entry_id,
        {
          raw: r.pts,
          played: r.played,
          won: r.won,
          drawn: r.drawn,
          lost: r.lost,
          gf: r.gf,
          ga: r.ga,
        },
      ])
    );
    const plan2Computed = planStageSnapshotSql(
      {
        ...input2,
        sourceStandingRows: undefined,
        computedSourceTotals: computed,
      },
      chain
    );
    expect(plan2Computed.statements).toEqual(plan2.statements);
  });

  it("buildBackfillSql 幂等：按 tournament DELETE 旧快照后重插，只输出快照语句", () => {
    const sqlite = makeSqlite();

    // 赛事 30：2 队 1 轮 -> 2 行
    addTournament(sqlite, 30);
    addStage(sqlite, 300, 30, "round_robin", 1);
    addTeam(sqlite, 610);
    addTeam(sqlite, 611);
    addEntry(sqlite, 910, 30, 610, 1);
    addEntry(sqlite, 911, 30, 611, 2);
    const matches30: SnapshotMatchRow[] = [finished(1, 910, 911, 1, 0)];
    for (const m of matches30) addMatch(sqlite, 300, m);

    // 赛事 31：3 队 2 轮（每轮 1 场 + 1 轮空）-> 6 行
    addTournament(sqlite, 31);
    addStage(sqlite, 310, 31, "round_robin", 1);
    addTeam(sqlite, 620);
    addTeam(sqlite, 621);
    addTeam(sqlite, 622);
    addEntry(sqlite, 920, 31, 620, 1);
    addEntry(sqlite, 921, 31, 621, 2);
    addEntry(sqlite, 922, 31, 622, 3);
    const matches31: SnapshotMatchRow[] = [
      finished(1, 920, 921, 1, 0),
      bye(1, 922),
      finished(2, 921, 922, 0, 1),
      bye(2, 920),
    ];
    for (const m of matches31) addMatch(sqlite, 310, m);

    // 预置旧快照（round 99），回填应先按 tournament 清掉
    sqlite
      .prepare(
        `INSERT INTO standing_rank_snapshot
          (tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
           rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted)
         VALUES (31, 310, 0, 99, 920, 620, 1, 0, 0, 0, 0, 0, 0, 0, 0)`
      )
      .run();

    const input30: BackfillStageInput = {
      tournamentId: 30,
      stageId: 300,
      kind: "round_robin",
      sortOrder: 1,
      configJson: null,
      stages: [{ id: 300, kind: "round_robin", sort_order: 1, config_json: "{}" }],
      entries: [
        { id: 910, team_id: 610, group_id: null, seed: 1 },
        { id: 911, team_id: 611, group_id: null, seed: 2 },
      ],
      matches: matches30,
      deducts: new Map(),
    };
    const input31: BackfillStageInput = {
      tournamentId: 31,
      stageId: 310,
      kind: "round_robin",
      sortOrder: 1,
      configJson: null,
      stages: [{ id: 310, kind: "round_robin", sort_order: 1, config_json: "{}" }],
      entries: [
        { id: 920, team_id: 620, group_id: null, seed: 1 },
        { id: 921, team_id: 621, group_id: null, seed: 2 },
        { id: 922, team_id: 622, group_id: null, seed: 3 },
      ],
      matches: matches31,
      deducts: new Map(),
    };

    const built = buildBackfillSql([input30, input31]);
    expect(built.summary).toEqual([
      { tournamentId: 30, stageId: 300, rounds: 1, rows: 2 },
      { tournamentId: 31, stageId: 310, rounds: 2, rows: 6 },
    ]);
    expect(built.sql.filter((s) => s === "DELETE FROM standing_rank_snapshot WHERE tournament_id = 30")).toHaveLength(1);
    expect(built.sql.filter((s) => s === "DELETE FROM standing_rank_snapshot WHERE tournament_id = 31")).toHaveLength(1);
    for (const stmt of built.sql) {
      expect(stmt).toMatch(/^(DELETE FROM standing_rank_snapshot WHERE tournament_id = \d+|INSERT INTO standing_rank_snapshot \()/);
      expect(stmt).not.toMatch(/\b(INSERT INTO|DELETE FROM|UPDATE)\s+standing\b(?!_)/);
    }

    for (const stmt of built.sql) sqlite.exec(stmt);
    const first = snapshotRows(sqlite);
    expect(first).toHaveLength(8);
    expect(first.some((r) => r.stage_round === 99)).toBe(false);
    expect(first.filter((r) => r.tournament_id === 30)).toHaveLength(2);
    expect(first.filter((r) => r.tournament_id === 31)).toHaveLength(6);
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM standing")?.n).toBe(0);

    // 再执行一次：结果不变
    for (const stmt of built.sql) sqlite.exec(stmt);
    expect(snapshotRows(sqlite)).toEqual(first);
  });

  it("回填只读赛果：未完成轮次与 BYE pending 行为与写入路径一致", async () => {
    // A. 第 2 轮有 pending 真实比赛 -> 只回填第 1 轮
    const sqlite = makeSqlite();
    addTournament(sqlite, 40);
    addStage(sqlite, 400, 40, "round_robin", 1);
    const entryIds = [930, 931, 932, 933];
    for (let i = 0; i < entryIds.length; i++) {
      addTeam(sqlite, 630 + i);
      addEntry(sqlite, entryIds[i], 40, 630 + i, i + 1);
    }
    addStage(sqlite, 401, 40, "round_robin", 2);

    const matchesPending: SnapshotMatchRow[] = [
      finished(1, 930, 931, 2, 1),
      finished(1, 932, 933, 0, 0),
      finished(2, 931, 932, 1, 0),
      pending(2, 930, 933),
      finished(3, 930, 932, 4, 0),
    ];
    for (const m of matchesPending) addMatch(sqlite, 400, m);
    const entries: SnapshotEntryRow[] = entryIds.map((id, i) => ({
      id,
      team_id: 630 + i,
      group_id: null,
      seed: i + 1,
    }));
    const stages: BackfillStageInput["stages"] = [
      { id: 400, kind: "round_robin", sort_order: 1, config_json: "{}" },
      { id: 401, kind: "round_robin", sort_order: 2, config_json: "{}" },
    ];
    const inputPending: BackfillStageInput = {
      tournamentId: 40,
      stageId: 400,
      kind: "round_robin",
      sortOrder: 1,
      configJson: null,
      stages,
      entries,
      matches: matchesPending,
      deducts: new Map(),
    };
    const planPending = planStageSnapshotSql(inputPending, ["gd", "gf", "h2h"]);
    expect(planPending.rounds).toEqual([1]);
    expect(planPending.rows).toBe(4);

    // B. 第 2 轮：1 场 finished 真实比赛 + 1 个 pending BYE -> 第 2 轮算完整
    const matchesBye: SnapshotMatchRow[] = [
      finished(1, 930, 931, 1, 0),
      finished(1, 932, 933, 2, 2),
      finished(2, 930, 931, 3, 0),
      bye(2, 932),
    ];
    for (const m of matchesBye) addMatch(sqlite, 401, m);
    const inputBye: BackfillStageInput = {
      tournamentId: 40,
      stageId: 401,
      kind: "round_robin",
      sortOrder: 2,
      configJson: null,
      stages,
      entries,
      matches: matchesBye,
      deducts: new Map(),
    };
    const planBye = planStageSnapshotSql(inputBye, ["gd", "gf", "h2h"]);
    expect(planBye.rounds).toEqual([1, 2]);
    expect(planBye.rows).toBe(8);

    // 与 worker 写入路径一致
    const db = createTestD1(sqlite);
    const workerStmts = await buildStandingsForOneStageStmts(db, 401);
    await db.batch(workerStmts);
    const workerRounds = sqlAll<{ stage_round: number }>(
      sqlite,
      "SELECT DISTINCT stage_round FROM standing_rank_snapshot WHERE stage_id = 401 ORDER BY stage_round"
    ).map((r) => r.stage_round);
    expect(workerRounds).toEqual(planBye.rounds);
  });

  it("planStageSnapshotSql 透传 cardEvents 与 fairPlayCoeffs：与 buildRankSnapshotRows 一致", () => {
    const sqlite = makeSqlite();
    addTournament(sqlite, 41);
    addStage(sqlite, 410, 41, "round_robin", 1);
    const entryIds = [940, 941];
    for (let i = 0; i < entryIds.length; i++) {
      addTeam(sqlite, 640 + i);
      addEntry(sqlite, entryIds[i], 41, 640 + i, i + 1);
    }
    const entries: SnapshotEntryRow[] = entryIds.map((id, i) => ({
      id,
      team_id: 640 + i,
      group_id: null,
      seed: i + 1,
    }));
    const matches = [finished(1, 940, 941, 0, 0)];
    for (const m of matches) addMatch(sqlite, 410, m);

    const base: BackfillStageInput = {
      tournamentId: 41,
      stageId: 410,
      kind: "round_robin",
      sortOrder: 1,
      configJson: null,
      stages: [{ id: 410, kind: "round_robin", sort_order: 1, config_json: "{}" }],
      entries,
      matches,
      deducts: new Map(),
    };
    const cardEvents = [
      { matchId: 1, round: 1, entryId: 940, playerId: 11, type: "red" },
      { matchId: 1, round: 1, entryId: 941, playerId: 12, type: "yellow" },
    ];
    const ranksOf = (input: BackfillStageInput) => {
      const plan = planStageSnapshotSql(input, ["gd", "gf", "h2h"]);
      return plan.statements.flatMap((st) => {
        const out: number[][] = [];
        // 列序：tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, ...
        for (let i = 0; i < st.params.length; i += 15) {
          out.push([st.params[i + 3] as number, st.params[i + 4] as number, st.params[i + 6] as number]);
        }
        return out;
      });
    };

    // 无牌事件：保持种子位顺序
    expect(ranksOf(base)).toEqual([
      [1, 940, 1],
      [1, 941, 2],
    ]);

    // 默认系数：941 黄牌 fp=1 反超 940 红牌 fp=2
    const withCards = ranksOf({ ...base, cardEvents });
    expect(withCards).toEqual([
      [1, 941, 1],
      [1, 940, 2],
    ]);
    const expected = buildRankSnapshotRows({
      stageId: 410,
      kind: "round_robin",
      entries,
      matches,
      carry: null,
      deducts: new Map(),
      chain: ["gd", "gf", "h2h"],
      cardEvents,
    }).map((r) => [r.stageRound, r.entryId, r.rank]);
    expect(withCards).toEqual(expected);

    // 自定义系数 yellow=5, red=1：940 红牌 fp=1 反超 941 黄牌 fp=5
    expect(ranksOf({ ...base, cardEvents, fairPlayCoeffs: { yellow: 5, red: 1 } })).toEqual([
      [1, 940, 1],
      [1, 941, 2],
    ]);
  });
});
