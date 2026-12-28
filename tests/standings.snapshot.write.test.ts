// 积分榜重算链路同批写入排名快照（Task 2）：
// worker/lib/standings.ts 的 computeStageStandings / buildStandingsForOneStageStmts /
// buildStandingsForStagesStmts 在重算 standing 的同一条 batch 里维护 standing_rank_snapshot。
// 钉五件事：
//   1) 单阶段重算写入连续完整轮次快照（含轮空队），重复执行幂等，轮次不再完整时清理旧快照
//   2) 阶段改为 elim/qualifier 时清理旧快照；buildStandingsForStagesStmts 空 targets 也清理
//   3) 级联重算与单阶段重算写出相同快照，standing 仍按原规则落库
//   4) 快照排序使用赛事 tiebreakers 配置（h2h 按截至当轮的交锋生效）
//   5) 快照 INSERT 按每 6 行分块（90 参数/句），超过 100 参数场景仍完整写库
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, sqlAll, sqlGet } from "./d1";
import { BYE_NOTE } from "../shared/matchNotes";
import {
  buildStandingsForOneStageStmts,
  buildStandingsForStagesStmts,
  readStandings,
} from "../worker/lib/standings";

const ISO = "2026-02-01T00:00:00Z";

// 赛事 8：阶段 80 循环赛 / 82 淘汰赛 / 83 排名赛；报名 600.. 对应球队 10..
function makeDb(entryCount: number) {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);
  for (let i = 0; i < entryCount; i++) {
    const teamId = 10 + i;
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(teamId, `队${teamId}`, ISO);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
    )
    .run(8, "联赛", "round_robin", ISO);
  const s = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)"
  );
  s.run(80, 8, "round_robin", 1, "循环赛");
  s.run(82, 8, "elim", 2, "淘汰赛");
  s.run(83, 8, "round_robin", 3, "排名赛");
  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)"
  );
  for (let i = 1; i <= entryCount; i++) e.run(599 + i, 8, 9 + i, i, null);
  return { sqlite, db: createTestD1(sqlite) };
}

let nextMatchId = 800;
type MatchSpec = {
  round: number;
  home: number | null;
  away: number | null;
  status?: "pending" | "live" | "finished";
  scoreHome?: number | null;
  scoreAway?: number | null;
  note?: string | null;
};

function addMatch(sqlite: DatabaseSync, stageId: number, spec: MatchSpec): number {
  const id = nextMatchId++;
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id,
         score_home, score_away, status, winner_entry_id, note, walkover_side)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL, ?, '')`
    )
    .run(
      id,
      stageId,
      spec.round,
      spec.home,
      spec.away,
      spec.scoreHome ?? null,
      spec.scoreAway ?? null,
      spec.status ?? "pending",
      spec.note ?? null
    );
  return id;
}

const finished = (
  round: number,
  home: number,
  away: number,
  sh: number,
  sa: number
): MatchSpec => ({ round, home, away, status: "finished", scoreHome: sh, scoreAway: sa });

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

// 排除自增 id（DELETE+INSERT 后 id 会变），按轮次/名次稳定排序
const snapshotRows = (sqlite: DatabaseSync, stageId = 80): SnapshotDbRow[] =>
  sqlAll<SnapshotDbRow>(
    sqlite,
    `SELECT tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
            rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted
     FROM standing_rank_snapshot WHERE stage_id = ?
     ORDER BY stage_round, rank, entry_id`,
    stageId
  );

const snapshotCount = (sqlite: DatabaseSync, stageId = 80): number =>
  sqlGet<{ n: number }>(
    sqlite,
    "SELECT COUNT(*) AS n FROM standing_rank_snapshot WHERE stage_id = ?",
    stageId
  )!.n;

describe("积分榜重算：同批写入与清理排名快照", () => {
  it("buildStandingsForOneStageStmts 写入每轮快照、含轮空/进行中规则且幂等", async () => {
    const { sqlite, db } = makeDb(6);
    addMatch(sqlite, 80, finished(1, 600, 601, 2, 0));
    addMatch(sqlite, 80, finished(1, 602, 603, 1, 0));
    addMatch(sqlite, 80, finished(1, 604, 605, 0, 0));
    // 第 2 轮：两场真实完赛 + 一场轮空 pending（轮空不阻塞）
    addMatch(sqlite, 80, finished(2, 600, 602, 1, 0));
    addMatch(sqlite, 80, finished(2, 601, 603, 1, 1));
    addMatch(sqlite, 80, { round: 2, home: 605, away: null, status: "pending", note: BYE_NOTE });
    // 第 3 轮只有一场 pending 真实场次 → 不生成第 3 轮
    addMatch(sqlite, 80, { round: 3, home: 600, away: 601, status: "pending" });

    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    const first = snapshotRows(sqlite);
    expect(first).toHaveLength(12); // 2 轮 × 6 队（轮空队也在内）
    expect([...new Set(first.map((r) => r.stage_round))]).toEqual([1, 2]);
    for (const round of [1, 2]) {
      expect(
        first
          .filter((r) => r.stage_round === round)
          .map((r) => r.entry_id)
          .sort((a, b) => a - b)
      ).toEqual([600, 601, 602, 603, 604, 605]);
    }
    // 第 1 轮：600 净胜 +2 头名、602 第 2；0 分里 603(-1) 高于 601(-2)；
    // 604/605 同为 1 分 0 净胜 0 进球，h2h 打平后按种子位 604 在前
    expect(
      first.filter((r) => r.stage_round === 1).map((r) => [r.entry_id, r.rank])
    ).toEqual([
      [600, 1],
      [602, 2],
      [604, 3],
      [605, 4],
      [603, 5],
      [601, 6],
    ]);
    // 第 2 轮：600 两胜 6 分、602 3 分；604/605 仍按种子位排在 603/601 前
    expect(
      first.filter((r) => r.stage_round === 2).map((r) => [r.entry_id, r.rank])
    ).toEqual([
      [600, 1],
      [602, 2],
      [604, 3],
      [605, 4],
      [603, 5],
      [601, 6],
    ]);
    const r2Leader = first.find((r) => r.stage_round === 2 && r.entry_id === 600);
    expect(r2Leader).toMatchObject({
      tournament_id: 8,
      group_key: 0,
      team_id: 10,
      played: 2,
      won: 2,
      drawn: 0,
      lost: 0,
      goals_for: 3,
      goals_against: 0,
      pts: 6,
      points_deducted: 0,
    });

    // 幂等：再跑一次完全相同（不重复、不残留）
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    expect(snapshotRows(sqlite)).toEqual(first);

    // 第 2 轮某场退回 pending → 只剩第 1 轮，第 2 轮旧快照被删
    const r2Match = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM match WHERE stage_id = 80 AND round = 2 AND home_entry_id = 600 AND away_entry_id = 602"
    )!;
    sqlite.prepare("UPDATE match SET status = 'pending' WHERE id = ?").run(r2Match.id);
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    const after = snapshotRows(sqlite);
    expect(after).toHaveLength(6);
    expect(after.every((r) => r.stage_round === 1)).toBe(true);
  });

  it("阶段改为 elim/qualifier 时清理旧快照", async () => {
    const { sqlite, db } = makeDb(4);
    addMatch(sqlite, 80, finished(1, 600, 601, 2, 0));
    addMatch(sqlite, 80, finished(1, 602, 603, 0, 0));
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    expect(snapshotCount(sqlite)).toBe(4);

    sqlite.prepare("UPDATE stage SET kind = 'elim' WHERE id = 80").run();
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    expect(snapshotCount(sqlite)).toBe(0);

    // 恢复循环赛并重建快照
    sqlite.prepare("UPDATE stage SET kind = 'round_robin' WHERE id = 80").run();
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    expect(snapshotCount(sqlite)).toBe(4);

    // 改为资格赛，buildStandingsForStagesStmts 即使 targets 为空也要清理
    sqlite.prepare("UPDATE stage SET kind = 'qualifier' WHERE id = 80").run();
    await db.batch(await buildStandingsForStagesStmts(db, 8, []));
    expect(snapshotCount(sqlite)).toBe(0);

    // 纯淘汰赛赛事：没有任何积分阶段可算，仍返回 1 条赛事级清理语句并删掉旧快照
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
      )
      .run(9, "纯淘汰赛", "single_elim", ISO);
    const knockoutStage = sqlite.prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, 9, ?, ?, ?)"
    );
    knockoutStage.run(90, "elim", 1, "半决赛");
    knockoutStage.run(91, "qualifier", 2, "资格赛");
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 9, ?, ?, NULL)")
      .run(700, 10, 1);
    const knockoutSnapshot = sqlite.prepare(
      `INSERT INTO standing_rank_snapshot
         (tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
          rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted)
       VALUES (?, ?, 0, 1, 700, 10, 1, 0, 0, 0, 0, 0, 0, 0, 0)`
    );
    knockoutSnapshot.run(9, 90);
    knockoutSnapshot.run(9, 91);
    const allKnockoutStmts = await buildStandingsForStagesStmts(db, 9, []);
    expect(allKnockoutStmts).toHaveLength(1);
    await db.batch(allKnockoutStmts);
    expect(snapshotCount(sqlite, 90)).toBe(0);
    expect(snapshotCount(sqlite, 91)).toBe(0);
  });

  it("阶段级快照清理按唯一索引前导列带 tournament_id 谓词", async () => {
    const { sqlite, db } = makeDb(2);
    addMatch(sqlite, 80, finished(1, 600, 601, 1, 0));
    const deleteSqls: string[] = [];
    const trackedDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/DELETE\s+FROM\s+standing_rank_snapshot/i.test(sql)) deleteSqls.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;
    const stageDelete = /WHERE\s+tournament_id\s*=\s*\?\s+AND\s+stage_id\s*=\s*\?/i;

    await trackedDb.batch(await buildStandingsForOneStageStmts(trackedDb, 80));
    expect(deleteSqls).toHaveLength(1);
    expect(deleteSqls[0]).toMatch(stageDelete);

    sqlite.prepare("UPDATE stage SET kind = 'elim' WHERE id = 80").run();
    deleteSqls.length = 0;
    await trackedDb.batch(await buildStandingsForOneStageStmts(trackedDb, 80));
    expect(deleteSqls).toHaveLength(1);
    expect(deleteSqls[0]).toMatch(stageDelete);
  });

  it("buildStandingsForStagesStmts 级联重算同时写快照，且与单阶段结果一致", async () => {
    const seedFull = (sqlite: DatabaseSync) => {
      addMatch(sqlite, 80, finished(1, 600, 601, 2, 0));
      addMatch(sqlite, 80, finished(1, 602, 603, 1, 1));
      addMatch(sqlite, 80, finished(1, 604, 605, 0, 1));
      addMatch(sqlite, 80, finished(2, 600, 602, 1, 0));
      addMatch(sqlite, 80, finished(2, 601, 603, 1, 0));
      addMatch(sqlite, 80, finished(2, 605, 604, 1, 1));
    };

    const cascaded = makeDb(6);
    seedFull(cascaded.sqlite);
    await cascaded.db.batch(await buildStandingsForStagesStmts(cascaded.db, 8, [80]));

    const single = makeDb(6);
    seedFull(single.sqlite);
    await single.db.batch(await buildStandingsForOneStageStmts(single.db, 80));

    const cascadedSnaps = snapshotRows(cascaded.sqlite);
    expect(cascadedSnaps).toHaveLength(12);
    expect(cascadedSnaps).toEqual(snapshotRows(single.sqlite));

    // standing 表仍按原规则写入（原有积分/战绩/排名）
    const standingRows = sqlAll<{
      entry_id: number;
      played: number;
      won: number;
      drawn: number;
      lost: number;
      pts: number;
      gf: number;
      ga: number;
    }>(
      cascaded.sqlite,
      `SELECT entry_id, played, won, drawn, lost, pts, gf, ga
       FROM standing WHERE stage_id = 80 ORDER BY entry_id`
    );
    expect(standingRows).toEqual([
      { entry_id: 600, played: 2, won: 2, drawn: 0, lost: 0, pts: 6, gf: 3, ga: 0 },
      { entry_id: 601, played: 2, won: 1, drawn: 0, lost: 1, pts: 3, gf: 1, ga: 2 },
      { entry_id: 602, played: 2, won: 0, drawn: 1, lost: 1, pts: 1, gf: 1, ga: 2 },
      { entry_id: 603, played: 2, won: 0, drawn: 1, lost: 1, pts: 1, gf: 1, ga: 2 },
      { entry_id: 604, played: 2, won: 0, drawn: 1, lost: 1, pts: 1, gf: 1, ga: 2 },
      { entry_id: 605, played: 2, won: 1, drawn: 1, lost: 0, pts: 4, gf: 2, ga: 1 },
    ]);
    expect((await readStandings(cascaded.db, 80)).map((r) => r.entryId)).toEqual([
      600, 605, 601, 602, 603, 604,
    ]);
  });

  it("快照排序使用赛事 tiebreakers 配置（h2h 按轮次生效）", async () => {
    const { sqlite, db } = makeDb(3);
    addMatch(sqlite, 80, finished(1, 601, 600, 1, 0));
    addMatch(sqlite, 80, { round: 1, home: 602, away: null, status: "pending", note: BYE_NOTE });
    addMatch(sqlite, 80, finished(2, 600, 602, 1, 0));
    addMatch(sqlite, 80, { round: 2, home: 601, away: null, status: "pending", note: BYE_NOTE });
    addMatch(sqlite, 80, finished(3, 600, 601, 1, 0));

    const roundRanks = (rows: SnapshotDbRow[], round: number) =>
      rows
        .filter((r) => r.stage_round === round)
        .map((r) => [r.entry_id, r.rank]);
    const leaderOf = (rows: SnapshotDbRow[], round: number) =>
      rows
        .filter((r) => r.stage_round === round)
        .sort((a, b) => a.rank - b.rank)
        .map((r) => r.entry_id);

    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 8")
      .run('{"tiebreakers":["h2h"]}');
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    let rows = snapshotRows(sqlite);
    // 截至第 2 轮 601/600 同积 3 分：h2h 小循环 601 胜 600 占优
    expect(leaderOf(rows, 2)).toEqual([601, 600, 602]);
    expect(roundRanks(rows, 2)).toEqual([
      [601, 1],
      [600, 2],
      [602, 3],
    ]);
    expect(roundRanks(rows, 3)).toEqual([
      [600, 1],
      [601, 2],
      [602, 3],
    ]);

    // 关闭同分规则（哨兵 none）→ 第 2 轮回到种子位兜底，第 3 轮仍 600 第一
    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 8")
      .run('{"tiebreakers":["none"]}');
    await db.batch(await buildStandingsForOneStageStmts(db, 80));
    rows = snapshotRows(sqlite);
    expect(roundRanks(rows, 2)).toEqual([
      [600, 1],
      [601, 2],
      [602, 3],
    ]);
    expect(leaderOf(rows, 3)[0]).toBe(600);
  });

  it("超过 100 参数时快照 INSERT 分块仍完整写库", async () => {
    const { sqlite, db } = makeDb(12);
    for (let pair = 0; pair < 6; pair++) {
      addMatch(sqlite, 80, finished(1, 600 + pair * 2, 601 + pair * 2, 2, 0));
    }
    for (let pair = 0; pair < 6; pair++) {
      addMatch(sqlite, 80, finished(2, 601 + pair * 2, 600 + pair * 2, 1, 0));
    }

    const insertSqls: string[] = [];
    const trackedDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (/INSERT\s+INTO\s+standing_rank_snapshot/i.test(sql)) insertSqls.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    await trackedDb.batch(await buildStandingsForOneStageStmts(trackedDb, 80));

    const all = snapshotRows(sqlite);
    expect(all).toHaveLength(24); // 2 轮 × 12 队
    expect(all.filter((r) => r.stage_round === 1)).toHaveLength(12);
    expect(all.filter((r) => r.stage_round === 2)).toHaveLength(12);
    // 每句 6 行 × 15 列 = 90 参数 ≤ 100，24 行需要 4 条 INSERT
    expect(insertSqls).toHaveLength(4);
  });

  it("最后完整轮次快照与 standing 一致：record 带入 + 扣分 + 小组分桶", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    sqlite
      .prepare(
        "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(1, "超管", "", "x", "superadmin", 0, 0);
    for (let i = 0; i < 4; i++) {
      sqlite
        .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
        .run(10 + i, `队${10 + i}`, ISO);
    }
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
      )
      .run(20, "带入杯", "group_knockout", ISO);
    const stageStmt = sqlite.prepare(
      "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, 20, ?, ?, ?, ?)"
    );
    stageStmt.run(70, "round_robin", 1, "预赛", "{}");
    stageStmt.run(
      71,
      "round_robin",
      2,
      "复赛",
      JSON.stringify({ carry: { mode: "record", multiplier: 0.5 } })
    );
    stageStmt.run(72, "group", 3, "小组赛", "{}");
    const groupStmt = sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (?, 72, ?, ?)');
    groupStmt.run(900, "A 组", 1);
    groupStmt.run(901, "B 组", 2);
    const entryStmt = sqlite.prepare(
      "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 20, ?, ?, ?)"
    );
    [600, 601, 602, 603].forEach((entryId, i) => {
      entryStmt.run(entryId, 10 + i, i + 1, i < 2 ? 900 : 901);
    });

    // 预赛（阶段 70）：600 2-0 601；602 3-0 603 → 带入基数 600/602 各 3 分，×0.5 四舍五入为 2 分
    addMatch(sqlite, 70, finished(1, 600, 601, 2, 0));
    addMatch(sqlite, 70, finished(1, 602, 603, 3, 0));
    // 复赛（阶段 71）：2 轮完整；record 带入（×0.5）+ 阶段级扣 600 1 分
    addMatch(sqlite, 71, finished(1, 601, 603, 2, 1));
    addMatch(sqlite, 71, finished(1, 600, 602, 1, 1));
    addMatch(sqlite, 71, finished(2, 602, 601, 1, 0));
    addMatch(sqlite, 71, finished(2, 600, 603, 2, 0));
    sqlite
      .prepare("INSERT INTO points_deduction (entry_id, stage_id, points) VALUES (?, ?, ?)")
      .run(600, 71, 1);
    // 小组赛（阶段 72）：A/B 组各一场完赛，名次按组重置、group_key 取组 id
    addMatch(sqlite, 72, finished(1, 600, 601, 1, 0));
    addMatch(sqlite, 72, finished(1, 603, 602, 1, 0));

    const db = createTestD1(sqlite);
    await db.batch(await buildStandingsForStagesStmts(db, 20, [null]));

    type BoardShape = {
      entryId: number;
      teamId: number;
      groupKey: number;
      rank: number;
      played: number;
      won: number;
      drawn: number;
      lost: number;
      goalsFor: number;
      goalsAgainst: number;
      pts: number;
      pointsDeducted: number;
    };
    const compareLastRound = async (stageId: number, kind: "group" | "round_robin") => {
      const lastRound = sqlGet<{ r: number }>(
        sqlite,
        "SELECT MAX(stage_round) AS r FROM standing_rank_snapshot WHERE stage_id = ?",
        stageId
      )!.r;
      const snaps: BoardShape[] = snapshotRows(sqlite, stageId)
        .filter((r) => r.stage_round === lastRound)
        .map((r) => ({
          entryId: r.entry_id,
          teamId: r.team_id,
          groupKey: r.group_key,
          rank: r.rank,
          played: r.played,
          won: r.won,
          drawn: r.drawn,
          lost: r.lost,
          goalsFor: r.goals_for,
          goalsAgainst: r.goals_against,
          pts: r.pts,
          pointsDeducted: r.points_deducted,
        }));
      const board: BoardShape[] = (await readStandings(db, stageId)).map((r) => ({
        entryId: r.entryId,
        teamId: r.teamId,
        groupKey: kind === "group" ? (r.groupId ?? 0) : 0,
        rank: r.rank,
        played: r.played,
        won: r.won,
        drawn: r.drawn,
        lost: r.lost,
        goalsFor: r.goalsFor,
        goalsAgainst: r.goalsAgainst,
        pts: r.pts,
        pointsDeducted: r.pointsDeducted,
      }));
      const order = (a: BoardShape, b: BoardShape) =>
        a.groupKey - b.groupKey || a.rank - b.rank || a.entryId - b.entryId;
      return { lastRound, snaps: snaps.sort(order), board: board.sort(order) };
    };

    const rr = await compareLastRound(71, "round_robin");
    expect(rr.lastRound).toBe(2);
    expect(rr.snaps).toEqual([
      { entryId: 602, teamId: 12, groupKey: 0, rank: 1, played: 3, won: 2, drawn: 1, lost: 0, goalsFor: 5, goalsAgainst: 1, pts: 6, pointsDeducted: 0 },
      { entryId: 600, teamId: 10, groupKey: 0, rank: 2, played: 3, won: 2, drawn: 1, lost: 0, goalsFor: 5, goalsAgainst: 1, pts: 5, pointsDeducted: 1 },
      { entryId: 601, teamId: 11, groupKey: 0, rank: 3, played: 3, won: 1, drawn: 0, lost: 2, goalsFor: 2, goalsAgainst: 4, pts: 3, pointsDeducted: 0 },
      { entryId: 603, teamId: 13, groupKey: 0, rank: 4, played: 3, won: 0, drawn: 0, lost: 3, goalsFor: 1, goalsAgainst: 7, pts: 0, pointsDeducted: 0 },
    ]);
    expect(rr.board).toEqual(rr.snaps);

    const grp = await compareLastRound(72, "group");
    expect(grp.lastRound).toBe(1);
    expect(grp.snaps).toEqual([
      { entryId: 600, teamId: 10, groupKey: 900, rank: 1, played: 1, won: 1, drawn: 0, lost: 0, goalsFor: 1, goalsAgainst: 0, pts: 3, pointsDeducted: 0 },
      { entryId: 601, teamId: 11, groupKey: 900, rank: 2, played: 1, won: 0, drawn: 0, lost: 1, goalsFor: 0, goalsAgainst: 1, pts: 0, pointsDeducted: 0 },
      { entryId: 603, teamId: 13, groupKey: 901, rank: 1, played: 1, won: 1, drawn: 0, lost: 0, goalsFor: 1, goalsAgainst: 0, pts: 3, pointsDeducted: 0 },
      { entryId: 602, teamId: 12, groupKey: 901, rank: 2, played: 1, won: 0, drawn: 0, lost: 1, goalsFor: 0, goalsAgainst: 1, pts: 0, pointsDeducted: 0 },
    ]);
    expect(grp.board).toEqual(grp.snaps);
  });
});
