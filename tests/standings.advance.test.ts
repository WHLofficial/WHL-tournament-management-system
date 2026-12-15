// 淘汰赛晋级器回归：两回合必须两 leg 都 finished 才判晋级。
// 线上事故：QF leg1 完赛后，leg2 还是 pending 就被当成 0:0 计入总比分，
// 半决赛被预填成 leg1 胜者（standings.slotWinner 缺 status 判定）。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { buildAdvanceStmts } from "../worker/lib/standings";
import { applyMigrations, createTestD1, sqlAll } from "./d1";

const ISO = "2026-01-01T00:00:00Z";

type Row = {
  round: number;
  slot: number;
  leg: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
};

// 赛事 61 + 4 支队（entry 51..54），单阶段淘汰赛 legs=2
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, 'a', '', 'x', 'admin', 0, 0)"
    )
    .run();
  for (let i = 0; i < 4; i++) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(50 + i, `T${50 + i}`, ISO);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (61, 1, '杯赛', 'single_elim', 'running', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (601, 61, 'elim', 1, ?)")
    .run(JSON.stringify({ legs: 2 }));
  for (let i = 0; i < 4; i++) {
    sqlite
      .prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 61, ?, ?, NULL)")
      .run(51 + i, 50 + i, i + 1);
  }
  return { db: createTestD1(sqlite), sqlite };
}

type MatchSeed = {
  id: number;
  round: number;
  slot: number;
  leg: number | null;
  home: number | null;
  away: number | null;
  scoreHome?: number | null;
  scoreAway?: number | null;
  penHome?: number | null;
  penAway?: number | null;
  status: "pending" | "live" | "finished";
  winner?: number | null;
};

function mkMatch(sqlite: DatabaseSync, m: MatchSeed) {
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id,
                          score_home, score_away, pen_home, pen_away, status, winner_entry_id)
       VALUES (?, 601, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      m.id,
      m.round,
      m.slot,
      m.leg,
      m.home,
      m.away,
      m.scoreHome ?? null,
      m.scoreAway ?? null,
      m.penHome ?? null,
      m.penAway ?? null,
      m.status,
      m.winner ?? null
    );
}

const rowsOf = (sqlite: DatabaseSync, round: number) =>
  sqlAll<Row>(
    sqlite,
    `SELECT round, slot, leg, home_entry_id, away_entry_id FROM match
     WHERE stage_id = 601 AND round = ? ORDER BY slot, leg`,
    round
  );

async function run(db: ReturnType<typeof createTestD1>) {
  const stmts = await buildAdvanceStmts(db, 601);
  if (stmts.length > 0) await db.batch(stmts);
}

describe("晋级器：两回合淘汰赛", () => {
  it("leg1 finished、leg2 pending：不晋级，下一轮保持空槽", async () => {
    const { db, sqlite } = freshEnv();
    // QF1：A(51) 2:1 B(52)，leg2 待打（B 主 A 客）
    mkMatch(sqlite, { id: 1, round: 1, slot: 1, leg: 1, home: 51, away: 52, scoreHome: 2, scoreAway: 1, status: "finished", winner: 51 });
    mkMatch(sqlite, { id: 2, round: 1, slot: 1, leg: 2, home: 52, away: 51, status: "pending" });
    // QF2：C(53) 3:0 D(54)，leg2 待打
    mkMatch(sqlite, { id: 3, round: 1, slot: 2, leg: 1, home: 53, away: 54, scoreHome: 3, scoreAway: 0, status: "finished", winner: 53 });
    mkMatch(sqlite, { id: 4, round: 1, slot: 2, leg: 2, home: 54, away: 53, status: "pending" });
    // SF 骨架
    mkMatch(sqlite, { id: 5, round: 2, slot: 1, leg: 1, home: null, away: null, status: "pending" });
    mkMatch(sqlite, { id: 6, round: 2, slot: 1, leg: 2, home: null, away: null, status: "pending" });

    await run(db);

    expect(rowsOf(sqlite, 2).map((r) => [r.leg, r.home_entry_id, r.away_entry_id])).toEqual([
      [1, null, null],
      [2, null, null],
    ]);
  });

  it("两 leg 都 finished：按总比分晋级（leg2 翻盘时取翻盘方）", async () => {
    const { db, sqlite } = freshEnv();
    // QF1：leg1 A 2:1 B；leg2 B 3:0 A → 总比分 A 2:4 B，B 晋级
    mkMatch(sqlite, { id: 1, round: 1, slot: 1, leg: 1, home: 51, away: 52, scoreHome: 2, scoreAway: 1, status: "finished", winner: 51 });
    mkMatch(sqlite, { id: 2, round: 1, slot: 1, leg: 2, home: 52, away: 51, scoreHome: 3, scoreAway: 0, status: "finished", winner: 52 });
    // QF2：leg1 C 3:0 D；leg2 D 0:1 C → 总比分 C 4:0 D，C 晋级
    mkMatch(sqlite, { id: 3, round: 1, slot: 2, leg: 1, home: 53, away: 54, scoreHome: 3, scoreAway: 0, status: "finished", winner: 53 });
    mkMatch(sqlite, { id: 4, round: 1, slot: 2, leg: 2, home: 54, away: 53, scoreHome: 0, scoreAway: 1, status: "finished", winner: 53 });
    mkMatch(sqlite, { id: 5, round: 2, slot: 1, leg: 1, home: null, away: null, status: "pending" });
    mkMatch(sqlite, { id: 6, round: 2, slot: 1, leg: 2, home: null, away: null, status: "pending" });

    await run(db);

    expect(rowsOf(sqlite, 2).map((r) => [r.leg, r.home_entry_id, r.away_entry_id])).toEqual([
      [1, 52, 53],
      [2, 53, 52],
    ]);
  });

  it("leg2 live：同样不晋级", async () => {
    const { db, sqlite } = freshEnv();
    mkMatch(sqlite, { id: 1, round: 1, slot: 1, leg: 1, home: 51, away: 52, scoreHome: 2, scoreAway: 1, status: "finished", winner: 51 });
    mkMatch(sqlite, { id: 2, round: 1, slot: 1, leg: 2, home: 52, away: 51, scoreHome: 0, scoreAway: 0, status: "live" });
    mkMatch(sqlite, { id: 3, round: 1, slot: 2, leg: 1, home: 53, away: 54, scoreHome: 3, scoreAway: 0, status: "finished", winner: 53 });
    mkMatch(sqlite, { id: 4, round: 1, slot: 2, leg: 2, home: 54, away: 53, status: "pending" });
    mkMatch(sqlite, { id: 5, round: 2, slot: 1, leg: 1, home: null, away: null, status: "pending" });
    mkMatch(sqlite, { id: 6, round: 2, slot: 1, leg: 2, home: null, away: null, status: "pending" });

    await run(db);

    expect(rowsOf(sqlite, 2).every((r) => r.home_entry_id === null && r.away_entry_id === null)).toBe(true);
  });

  it("单场淘汰赛（legs=1）行为不变：完赛即晋级", async () => {
    const { db, sqlite } = freshEnv();
    mkMatch(sqlite, { id: 1, round: 1, slot: 1, leg: null, home: 51, away: 52, scoreHome: 1, scoreAway: 0, status: "finished", winner: 51 });
    mkMatch(sqlite, { id: 2, round: 1, slot: 2, leg: null, home: 53, away: 54, scoreHome: 0, scoreAway: 1, status: "finished", winner: 54 });
    mkMatch(sqlite, { id: 5, round: 2, slot: 1, leg: null, home: null, away: null, status: "pending" });

    await run(db);

    expect(rowsOf(sqlite, 2).map((r) => [r.home_entry_id, r.away_entry_id])).toEqual([[51, 54]]);
  });
});
