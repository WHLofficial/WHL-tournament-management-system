// 0046 迁移：资格赛（qualifier）阶段种类 + 窗口 stream + match.tree_no。
//
// 0046 必须重建 stage / round_window（SQLite 改不了 CHECK），两张表被 15 张表以
// ON DELETE CASCADE 引用，重建期间任何一步漏快照都会**静默删数据**。所以这里不只验
// 「新值能插进去」，还要在存量数据上重放 0046，钉住「受影响表行数逐张不变」。
//
// 【与 task-1-brief 的偏差】brief 的 Step 1 是在 applyMigrations(db) 之后直接插数据；
// 要断言迁移前后行数不变，必须先造出 0045 时点的存量库（applyMigrations upTo: "0045"），
// 再单独执行 0046 文件，这也是 tests/roundWindowStageMapping.migration.test.ts 的做法。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyMigrations, sqlAll, sqlGet } from "./d1";

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));

// 会被 0046 的重建牵连、且 0046 承诺「行数不变」的表。前 15 张在 DROP 父表时走级联，
// 后 3 张（entry / schedule_revision_assignment / motm_vote）父行仍在、但引用关系
// 会被 SET NULL 或被 NO ACTION 拦住，必须靠快照单独修复。
const AFFECTED_TABLES = [
  "stage",
  "round_window",
  '"group"',
  "match",
  "standing",
  "points_deduction",
  "match_event",
  "injury",
  "injury_miss",
  "tactic_submission",
  "motm_vote",
  "lineup_proxy_grant",
  "stage_entry",
  "stage_round_window",
  "schedule_pin",
  "schedule_snapshot",
  "entry",
  "schedule_revision_assignment",
] as const;

function dbBefore0046(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, { upTo: "0045" });
  return sqlite;
}

// 存量形态：18 张表各至少 1 行；points_deduction 额外多一条 stage_id IS NULL 的
// 全局扣分，它不随 DROP stage 级联，是回灌主键冲突的真实触发点。
// entry.group_id / schedule_revision_assignment.segment_id 会被 SET NULL 需回填，
// motm_vote.match_id 是唯一 NO ACTION、必须在 DROP 前清空再插回，其余走级联。
function seedExistingData(sqlite: DatabaseSync): void {
  sqlite.exec(`
    INSERT INTO user (id, name, password_hash) VALUES (1, 'owner', 'x'), (2, 'voter', 'x');
    INSERT INTO team (id, org_id, name) VALUES (1, 1, 'T');
    INSERT INTO player (id, name) VALUES (1, 'P');
    INSERT INTO tournament (id, org_id, name, format, status, created_by)
      VALUES (1, 1, 'Q', 'round_robin', 'running', 1);
    INSERT INTO season (id, name, weeks) VALUES (1, 'S', 10);
    INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (10, 1, 'elim', 1, 'Q1');
    INSERT INTO "group" (id, stage_id, name) VALUES (40, 10, 'A');
    INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (50, 1, 1, 1, 40);
    INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
      VALUES (20, 1, 1, 'playoff', 1, NULL, 1, 6, 7);
    INSERT INTO match (id, stage_id, round, slot) VALUES (30, 10, 1, 1);
    INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id) VALUES (10, 1, 0, 20);
    INSERT INTO stage_entry (id, tournament_id, stage_id, entry_id, group_id, entry_source, seed)
      VALUES (1, 1, 10, 50, 40, 'initial', 0);
    INSERT INTO standing (id, stage_id, group_id, entry_id, played) VALUES (1, 10, 40, 50, 1);
    INSERT INTO points_deduction (id, entry_id, stage_id, points) VALUES (1, 50, 10, 3);
    INSERT INTO points_deduction (id, entry_id, stage_id, points) VALUES (2, 50, NULL, 2);
    INSERT INTO match_event (id, match_id, entry_id, player_id, type, created_by) VALUES (1, 30, 50, 1, 'goal', 1);
    INSERT INTO injury (id, team_id, player_id, event_id) VALUES (1, 1, 1, 1);
    INSERT INTO injury_miss (id, injury_id, match_id) VALUES (1, 1, 30);
    INSERT INTO tactic_submission (id, match_id, team_id, slots_json) VALUES (1, 30, 1, '[]');
    INSERT INTO motm_vote (id, match_id, user_id, player_id) VALUES (1, 30, 2, 1);
    INSERT INTO lineup_proxy_grant (id, match_id, team_id, grantee_user_id, granted_by) VALUES (1, 30, 1, 2, 1);
    INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time) VALUES (1, 30, 20, 6, '21:00');
    INSERT INTO schedule_snapshot (id, window_id, payload) VALUES (1, 20, '{}');
    INSERT INTO schedule_revision (id, season_id, revision, hash) VALUES (1, 1, 1, 'h');
    INSERT INTO schedule_revision_assignment (revision_id, season_id, segment_id, match_id, match_key, week, day, time)
      VALUES (1, 1, 20, 30, 'k', 1, 6, '21:00');
  `);
}

function tableCounts(sqlite: DatabaseSync): Record<string, number> {
  return Object.fromEntries(
    AFFECTED_TABLES.map((t) => [t, sqlGet<{ n: number }>(sqlite, `SELECT COUNT(*) AS n FROM ${t}`)!.n]),
  );
}

function run0046(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(dir + "0046_qualifier.sql", "utf8"));
}

describe("0046 qualifier schema", () => {
  it("rebuilds stage / round_window without losing a single child row", () => {
    const db = dbBefore0046();
    seedExistingData(db);
    const before = tableCounts(db);
    // 每张表都有数据，行数不变才说明快照回灌真的生效（空表上断言等于没断言）。
    expect(Object.values(before).every((n) => n > 0)).toBe(true);

    run0046(db);

    expect(tableCounts(db)).toEqual(before);
    // 全局扣分（stage_id IS NULL）不能因重建丢失
    expect(
      sqlGet<{ stage_id: number | null; points: number }>(
        db,
        "SELECT stage_id, points FROM points_deduction WHERE id=2",
      ),
    ).toEqual({ stage_id: null, points: 2 });
    expect(sqlAll(db, "PRAGMA foreign_key_check")).toEqual([]);
    expect(sqlGet<{ integrity_check: string }>(db, "PRAGMA integrity_check")!.integrity_check).toBe("ok");
    // 迁移结束不留 *_bak 快照表
    expect(
      sqlAll<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type IN ('table','index')")
        .map((r) => r.name)
        .filter((n) => n.endsWith("_bak")),
    ).toEqual([]);
    // DROP TABLE 会带走旧索引，重建的三条必须补回来
    for (const idx of [
      "ux_round_window",
      "idx_round_window_tournament",
      "idx_stage_tournament",
      "idx_match_stage_tree",
    ]) {
      expect(
        sqlGet<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='index' AND name=?", idx),
      ).toBeTruthy();
    }
    // 两处 ON DELETE SET NULL 的引用被补回
    expect(sqlGet<{ group_id: number | null }>(db, "SELECT group_id FROM entry WHERE id=50")!.group_id).toBe(40);
    expect(
      sqlGet<{ segment_id: number | null }>(
        db,
        "SELECT segment_id FROM schedule_revision_assignment WHERE revision_id=1 AND match_id=30",
      )!.segment_id,
    ).toBe(20);
    // stage.name 来自 0008，重建时不能丢（旧写法会把整列删掉）
    expect(sqlGet<{ name: string | null }>(db, "SELECT name FROM stage WHERE id=10")!.name).toBe("Q1");
    // 既有场次不受影响，tree_no 默认 NULL
    expect(sqlGet<{ tree_no: number | null }>(db, "SELECT tree_no FROM match WHERE id=30")!.tree_no).toBeNull();
  });

  it("accepts qualifier stage kind and stream, adds match.tree_no", () => {
    const db = new DatabaseSync(":memory:");
    applyMigrations(db);
    // applyMigrations 会开 FK 强制：tournament.created_by 指向 user，先把 owner 造出来。
    db.prepare("INSERT INTO user (id, name, password_hash) VALUES (1,'q-owner','x')").run();
    db.prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (1,1,'Q','round_robin','running',1)").run();
    db.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (10,1,'qualifier',1)").run();
    db.prepare("INSERT INTO season (id, name, weeks) VALUES (1,'S',10)").run();
    db.prepare("INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (20,1,1,'qualifier',1,NULL,1,6,7)").run();
    db.prepare("INSERT INTO match (id, stage_id, round, slot, tree_no) VALUES (30,10,1,1,2)").run();
    expect((db.prepare("SELECT tree_no FROM match WHERE id=30").get() as { tree_no: number }).tree_no).toBe(2);
    expect(() => db.prepare("INSERT INTO stage (id,tournament_id,kind,sort_order) VALUES (11,1,'bogus',2)").run()).toThrow();
    expect(() =>
      db.prepare("INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (21,1,1,'bogus',1,NULL,1,6,7)").run(),
    ).toThrow();
  });
});
