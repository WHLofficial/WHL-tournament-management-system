import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, sqlAll } from "./d1";
import { qualifierShape } from "../worker/lib/qualifier";
import {
  buildQualifierAdvanceStmts,
  layoutQualifierShells,
  rebuildQualifierStmts,
  type QualifierRow,
  type QualifierSlot,
} from "../worker/lib/qualifierBracket";
import { firstRoundSizeError } from "../worker/lib/manualBracket";
import { AdvancerError } from "../worker/lib/standings";
import { BYE_NOTE } from "../shared/matchNotes";

// 资格赛分树的落库纯函数：布局空壳、首轮重建、树内晋级。
// 每棵树单独一轮淘汰（轮空行沿用 note='轮空' + winner 预填），树与树之间互不影响。

const STAGE = 10;

// 建一场最小资格赛：1 个用户、1 个赛事、1 个 qualifier 阶段、n 支队伍/报名（entry id = team id = 1..n）。
function setupStage(sqlite: DatabaseSync, entryCount: number): void {
  sqlite.prepare("INSERT INTO user (id, name, password_hash) VALUES (1, 'admin', 'x')").run();
  sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (1, 1, 'Q', 'single_elim', 'running', 1)"
  ).run();
  sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (?, 1, 'qualifier', 1, '{}')"
  ).run(STAGE);
  const team = sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (?, 1, ?)");
  const entry = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 1, ?, ?)");
  for (let i = 1; i <= entryCount; i++) {
    team.run(i, `T${i}`);
    entry.run(i, i, i);
  }
}

function readRows(sqlite: DatabaseSync): QualifierRow[] {
  return sqlAll<QualifierRow>(
    sqlite,
    `SELECT id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no
     FROM match WHERE stage_id = ? ORDER BY tree_no, round, slot, leg`,
    STAGE
  );
}

async function applyStmts(stmts: D1PreparedStatement[]): Promise<void> {
  for (const stmt of stmts) await stmt.run();
}

// 每棵树的全部首轮槽位一次落满（按树的大小，前若干槽实打、末尾槽轮空），按 entry 顺序铺。
function desiredFor(n: number, q: number): QualifierSlot[] {
  const shape = qualifierShape(n, q);
  const out: QualifierSlot[] = [];
  let team = 1;
  for (const tree of shape.trees) {
    const realMatches = tree.slotsRound1 - tree.byes;
    for (let slot = 1; slot <= tree.slotsRound1; slot++) {
      if (slot <= realMatches) {
        out.push({ tree: tree.tree, slot, home: team, away: team + 1 });
        team += 2;
      } else {
        out.push({ tree: tree.tree, slot, home: team, away: null });
        team += 1;
      }
    }
  }
  return out;
}

describe("qualifier bracket", () => {
  it("2→1：单场即决赛，不铺后续空壳；空阶段晋级器返回空", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 2);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(2, 1);
    expect(shape.trees[0].rounds).toBe(1);
    expect(layoutQualifierShells(shape, 1)).toHaveLength(0);
    expect(await buildQualifierAdvanceStmts(db, STAGE, shape)).toHaveLength(0);

    await applyStmts(rebuildQualifierStmts(db, STAGE, shape, 1, [{ tree: 1, slot: 1, home: 1, away: 2 }], []));
    const rows = readRows(sqlite);
    expect(rows).toHaveLength(1);
    expect([rows[0].round, rows[0].slot, rows[0].home_entry_id, rows[0].away_entry_id]).toEqual([1, 1, 1, 2]);
    expect(await buildQualifierAdvanceStmts(db, STAGE, shape)).toHaveLength(0);
  });

  it("6→2：每棵树只有一张 R2 决赛空壳，且只铺 round>=2", () => {
    const shape = qualifierShape(6, 2);
    expect(shape.trees.map((t) => [t.size, t.rounds, t.slotsRound1])).toEqual([
      [3, 2, 2],
      [3, 2, 2],
    ]);
    const shells = layoutQualifierShells(shape, 1);
    expect(shells.map((s) => `${s.tree_no}:${s.round}:${s.slot}`)).toEqual(["1:2:1", "2:2:1"]);
    expect(shells.every((s) => s.round >= 2)).toBe(true);
    expect(shells.every((s) => s.home === null && s.away === null)).toBe(true);
  });

  it("10→2：4+6 两棵树，后续空壳 = 总场次 - 首轮实打场次，最深 3 轮", () => {
    const shape = qualifierShape(10, 2);
    expect(shape.trees.map((t) => [t.tree, t.size, t.rounds, t.slotsRound1])).toEqual([
      [1, 4, 2, 2],
      [2, 6, 3, 4],
    ]);
    const shells = layoutQualifierShells(shape, 1);
    const firstRoundSlots = shape.trees.reduce((n, t) => n + t.slotsRound1, 0);
    const byes = shape.trees.reduce((n, t) => n + t.byes, 0);
    expect(firstRoundSlots - byes).toBe(4);
    expect(shells.length).toBe(shape.totalMatches - (firstRoundSlots - byes));
    expect(shells.length).toBe(4);
    expect(Math.max(...shells.map((s) => s.round))).toBe(3);
    expect(shells.filter((s) => s.tree_no === 1)).toHaveLength(1);
    expect(shells.filter((s) => s.tree_no === 2)).toHaveLength(3);
  });

  it("3→1：首轮胜负 + 轮空都晋级进决赛", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 3);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(3, 1);
    sqlite
      .prepare(
        `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(STAGE, 1, 1, 1, 2, null, "pending", null, 1);
    sqlite
      .prepare(
        `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(STAGE, 1, 2, 3, null, 3, "pending", BYE_NOTE, 1);
    sqlite
      .prepare(
        `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(STAGE, 2, 1, null, null, null, "pending", null, 1);
    sqlite
      .prepare("UPDATE match SET status = 'finished', score_home = 1, score_away = 0, winner_entry_id = 1 WHERE round = 1 AND slot = 1")
      .run();

    await applyStmts(await buildQualifierAdvanceStmts(db, STAGE, shape));
    const final = sqlite
      .prepare("SELECT home_entry_id, away_entry_id FROM match WHERE round = 2 AND slot = 1")
      .get() as { home_entry_id: number; away_entry_id: number };
    expect([final.home_entry_id, final.away_entry_id].sort()).toEqual([1, 3]);
  });

  it("重建 6→2：首轮 4 行（2 场对阵 + 2 个轮空），重复调用幂等，改槽位原地更新", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 6);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(6, 2);

    const desired = desiredFor(6, 2);
    await applyStmts(rebuildQualifierStmts(db, STAGE, shape, 1, desired, []));

    let rows = readRows(sqlite);
    const firstRound = rows.filter((r) => r.round === 1);
    expect(firstRound).toHaveLength(4);
    expect(firstRound.filter((r) => r.note === BYE_NOTE && r.winner_entry_id != null)).toHaveLength(2);
    expect(firstRound.filter((r) => r.home_entry_id != null && r.away_entry_id != null)).toHaveLength(2);
    expect(rows.filter((r) => r.round === 2)).toHaveLength(2);
    expect(rows.every((r) => r.tree_no === 1 || r.tree_no === 2)).toBe(true);

    // 幂等：同一份 desired 再来一次，不产生任何语句/重复行
    expect(rebuildQualifierStmts(db, STAGE, shape, 1, desired, readRows(sqlite))).toHaveLength(0);

    // 模拟晋级器已把决赛预填（改落位后应被清空）
    sqlite.prepare("UPDATE match SET home_entry_id = 1, away_entry_id = 3 WHERE tree_no = 1 AND round = 2 AND slot = 1").run();
    const slotOneId = sqlite
      .prepare("SELECT id FROM match WHERE tree_no = 1 AND round = 1 AND slot = 1")
      .get() as { id: number };

    // 树 1 两个槽互换：1 vs 2 / 3 轮空 → 1 vs 3 / 2 轮空
    const swapped = desired.map((slot) =>
      slot.tree === 1 ? { ...slot, home: slot.slot === 1 ? 1 : 2, away: slot.slot === 1 ? 3 : null } : slot
    );
    await applyStmts(rebuildQualifierStmts(db, STAGE, shape, 1, swapped, readRows(sqlite)));

    rows = readRows(sqlite);
    expect(rows.filter((r) => r.round === 1)).toHaveLength(4);
    const updated = rows.find((r) => r.round === 1 && r.tree_no === 1 && r.slot === 1)!;
    expect(updated.id).toBe(slotOneId.id); // 形状没变 → 原地 UPDATE，保住 match.id
    expect([updated.home_entry_id, updated.away_entry_id]).toEqual([1, 3]);
    const bye = rows.find((r) => r.round === 1 && r.tree_no === 1 && r.slot === 2)!;
    expect([bye.home_entry_id, bye.away_entry_id, bye.winner_entry_id, bye.note]).toEqual([2, null, 2, BYE_NOTE]);
    const final = rows.find((r) => r.tree_no === 1 && r.round === 2 && r.slot === 1)!;
    expect([final.home_entry_id, final.away_entry_id]).toEqual([null, null]); // 预填被清，等晋级器重算
    // 清壳之后再跑一次重建仍幂等
    expect(rebuildQualifierStmts(db, STAGE, shape, 1, swapped, readRows(sqlite))).toHaveLength(0);
  });

  it("重建 10→2：4+6 两棵树落满首轮，每队恰好出现一次", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 10);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(10, 2);

    await applyStmts(rebuildQualifierStmts(db, STAGE, shape, 1, desiredFor(10, 2), []));
    const rows = readRows(sqlite);
    const firstRound = rows.filter((r) => r.round === 1);
    const byes = firstRound.filter((r) => r.note === BYE_NOTE);
    const matches = rows.filter((r) => r.note !== BYE_NOTE);

    expect(rows).toHaveLength(10); // 3 + 7 行 = 8 场实打 + 2 个轮空
    expect(firstRound).toHaveLength(6);
    expect(byes).toHaveLength(2);
    expect(matches).toHaveLength(shape.totalMatches); // 8 = 总场次（每个轮空省一场）
    const teams = firstRound.flatMap((r) => [r.home_entry_id, r.away_entry_id]).filter((id): id is number => id != null);
    expect(teams.slice().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(rows.filter((r) => r.tree_no === 1)).toHaveLength(3);
    expect(rows.filter((r) => r.tree_no === 2)).toHaveLength(7);
  });

  it("两回合：轮空照样晋级，leg2 主客对调，决赛有 leg1/leg2", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 3);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(3, 1);
    const desired: QualifierSlot[] = [
      { tree: 1, slot: 1, home: 1, away: 2 },
      { tree: 1, slot: 2, home: 3, away: null },
    ];

    await applyStmts(rebuildQualifierStmts(db, STAGE, shape, 2, desired, []));
    let rows = readRows(sqlite);
    const leg1 = rows.find((r) => r.round === 1 && r.slot === 1 && r.leg === 1)!;
    const leg2 = rows.find((r) => r.round === 1 && r.slot === 1 && r.leg === 2)!;
    expect([leg1.home_entry_id, leg1.away_entry_id]).toEqual([1, 2]);
    expect([leg2.home_entry_id, leg2.away_entry_id]).toEqual([2, 1]);
    const bye = rows.find((r) => r.round === 1 && r.slot === 2)!;
    expect(bye.leg).toBeNull();
    expect([bye.home_entry_id, bye.note]).toEqual([3, BYE_NOTE]);
    expect(rows.filter((r) => r.round === 2).map((r) => r.leg)).toEqual([1, 2]);

    // 两回合总比分 3:0（leg1 2:0，leg2 客队再进 1 球）
    sqlite.prepare("UPDATE match SET status='finished', score_home=2, score_away=0, winner_entry_id=1 WHERE round=1 AND slot=1 AND leg=1").run();
    sqlite.prepare("UPDATE match SET status='finished', score_home=0, score_away=1, winner_entry_id=1 WHERE round=1 AND slot=1 AND leg=2").run();
    await applyStmts(await buildQualifierAdvanceStmts(db, STAGE, shape));

    rows = readRows(sqlite);
    const final1 = rows.find((r) => r.round === 2 && r.slot === 1 && r.leg === 1)!;
    const final2 = rows.find((r) => r.round === 2 && r.slot === 1 && r.leg === 2)!;
    expect([final1.home_entry_id, final1.away_entry_id]).toEqual([1, 3]);
    expect([final2.home_entry_id, final2.away_entry_id]).toEqual([3, 1]);
    // 幂等：已一致时不再产出语句
    expect(await buildQualifierAdvanceStmts(db, STAGE, shape)).toHaveLength(0);
  });

  it("晋级只改 pending；已开打的决赛对阵冲突时抛 AdvancerError", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 3);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(3, 1);
    sqlite.prepare(
      `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no)
       VALUES (?, 1, 1, 1, 2, 1, 'finished', NULL, 1)`
    ).run(STAGE);
    sqlite.prepare(
      `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no)
       VALUES (?, 1, 2, 3, NULL, 3, 'pending', ?, 1)`
    ).run(STAGE, BYE_NOTE);
    sqlite.prepare(
      `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no)
       VALUES (?, 2, 1, 2, 3, NULL, 'live', NULL, 1)`
    ).run(STAGE);

    await expect(buildQualifierAdvanceStmts(db, STAGE, shape)).rejects.toBeInstanceOf(AdvancerError);
  });

  it("开打闸门：14→3 按树分组校验，不被全阶段合计误伤", () => {
    const shape = qualifierShape(14, 3);
    expect(shape.trees.map((t) => [t.tree, t.size, t.byes])).toEqual([
      [1, 4, 0],
      [2, 4, 0],
      [3, 6, 2],
    ]);
    // 14→3 的三棵树首轮各 2 场实打（4、4、6 队；6 队那棵有 2 个轮空）。轮空不是场次，
    // 全阶段合计 6 场、不是 2 的幂：旧的整体校验会误拒，按 tree_no 分组后每组都是 2。
    // 纯函数入参把 6 场按全阶段连续编号（真实落位每棵树从 1 编号），这样「合计 6 场」
    // 才在 round1Placements 的去重口径下成立，测试锁的是分组行为本身。
    const rows: QualifierRow[] = [];
    let slot = 1;
    let team = 1;
    for (const tree of shape.trees) {
      for (let i = 0; i < 2; i++) {
        rows.push({
          id: slot,
          round: 1,
          slot: slot++,
          leg: null,
          home_entry_id: team++,
          away_entry_id: team++,
          winner_entry_id: null,
          status: "pending",
          note: null,
          tree_no: tree.tree,
        });
      }
    }
    expect(rows).toHaveLength(6);

    const byTree = new Map<number, QualifierRow[]>();
    for (const row of rows) {
      const group = byTree.get(row.tree_no);
      if (group) group.push(row);
      else byTree.set(row.tree_no, [row]);
    }
    expect([...byTree.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3]);
    for (const [tree, group] of byTree) {
      expect(firstRoundSizeError(group), `第 ${tree} 棵树`).toBeNull();
    }
    expect(firstRoundSizeError(rows)).not.toBeNull();
  });

  it("旧树残留：shape 外的 pending 行被删，非 pending 行保留", async () => {
    const sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite);
    setupStage(sqlite, 6);
    const db = createTestD1(sqlite);
    const shape = qualifierShape(6, 2);

    const insert = (treeNo: number, round: number, status: "pending" | "finished") =>
      sqlite
        .prepare(
          `INSERT INTO match (stage_id, round, slot, home_entry_id, away_entry_id, winner_entry_id, status, tree_no)
           VALUES (?, ?, 1, 5, 6, ?, ?, ?)`
        )
        .run(STAGE, round, status === "finished" ? 5 : null, status, treeNo);
    insert(3, 1, "pending"); // 旧树残留
    insert(3, 2, "finished"); // 已完赛的旧树行：不许删
    insert(4, 1, "pending");

    await applyStmts(rebuildQualifierStmts(db, STAGE, shape, 1, desiredFor(6, 2), readRows(sqlite)));

    const rows = readRows(sqlite);
    expect(rows.some((r) => r.tree_no === 4)).toBe(false);
    const stale = rows.filter((r) => r.tree_no === 3);
    expect(stale).toHaveLength(1);
    expect(stale[0].status).toBe("finished");
    expect(rows.filter((r) => r.round === 1 && (r.tree_no === 1 || r.tree_no === 2))).toHaveLength(4);
  });
});
