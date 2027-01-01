// 0053 迁移：standing.fair_play 列 + 存量回填（默认黄 1 红 2）。
//
// 【与 task-1-brief 的偏差】brief 写的是 better-sqlite3，但仓库没有该依赖且
// 不允许新增依赖；现有迁移测试统一用 Node 内置 node:sqlite（DatabaseSync），
// 本文件沿用 node:sqlite。最小表按 brief 的三张表（standing / match / match_event）
// 单独建库执行 0053，另加一条全量 applyMigrations 的 smoke 断言真实 schema 可迁移。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { applyMigrations } from "./d1";

const migrationPath = fileURLToPath(new URL("../migrations/0053_standing_fair_play.sql", import.meta.url));

function createMinimalDb(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE standing (
      id INTEGER PRIMARY KEY,
      stage_id INTEGER NOT NULL,
      entry_id INTEGER NOT NULL
    );
    CREATE TABLE match (
      id INTEGER PRIMARY KEY,
      stage_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT
    );
    CREATE TABLE match_event (
      id INTEGER PRIMARY KEY,
      match_id INTEGER NOT NULL,
      entry_id INTEGER NOT NULL,
      player_id INTEGER,
      type TEXT NOT NULL
    );
  `);
  return sqlite;
}

function runMigration(sqlite: DatabaseSync): void {
  sqlite.exec(readFileSync(migrationPath, "utf8"));
}

describe("0053 standing.fair_play 迁移", () => {
  it("最小库：加列、默认 0、按默认 1/2 回填且有牌口径一致", () => {
    const sqlite = createMinimalDb();
    // 存量行：entry 100（黄 + red_2y = 3）、entry 200（黄 + 红 = 3）、entry 300（仅其他阶段事件，stage 10 无牌 = 0）
    sqlite.exec(`
      INSERT INTO standing (id, stage_id, entry_id) VALUES
        (1, 10, 100),
        (2, 10, 200),
        (3, 10, 300);
      INSERT INTO match (id, stage_id, status, note) VALUES
        (11, 10, 'finished', NULL),
        (12, 10, 'finished', ''),
        (13, 10, 'pending', NULL),
        (14, 10, 'finished', '轮空'),
        (15, 99, 'finished', NULL);

      -- entry 100，已完成非轮空比赛 11：
      --   1 张普通黄牌（player 1）= 1 分
      --   player 2 同场 yellow + red_2y：yellow 不计黄，red_2y 计红 = 2 分
      --   合计 3 分
      INSERT INTO match_event (id, match_id, entry_id, player_id, type) VALUES
        (101, 11, 100, 1, 'yellow'),
        (102, 11, 100, 2, 'yellow'),
        (103, 11, 100, 2, 'red_2y');

      -- entry 200，已完成非轮空比赛 12：1 黄 + 1 红 = 3 分
      INSERT INTO match_event (id, match_id, entry_id, player_id, type) VALUES
        (201, 12, 200, 3, 'yellow'),
        (202, 12, 200, 4, 'red');

      -- 以下全部不应计入：
      -- 未完成比赛 13 的红牌
      INSERT INTO match_event (id, match_id, entry_id, player_id, type) VALUES
        (301, 13, 100, 5, 'red');
      -- 轮空比赛 14 的红牌
      INSERT INTO match_event (id, match_id, entry_id, player_id, type) VALUES
        (302, 14, 100, 6, 'red');
      -- 其他阶段比赛 15 的红牌（entry 300 在 stage 10 的 standing 不应计入）
      INSERT INTO match_event (id, match_id, entry_id, player_id, type) VALUES
        (303, 15, 300, 7, 'red');
      -- 非牌事件（进球）不计
      INSERT INTO match_event (id, match_id, entry_id, player_id, type) VALUES
        (304, 11, 100, 8, 'goal');
    `);

    runMigration(sqlite);

    const cols = sqlite.prepare("PRAGMA table_info(standing)").all() as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const fp = cols.find((c) => c.name === "fair_play");
    expect(fp).toBeDefined();
    if (!fp) throw new Error("standing 缺少 fair_play 列");
    expect(fp.notnull).toBe(1);
    expect(fp.dflt_value).toBe("0");

    const rows = sqlite.prepare("SELECT id, fair_play FROM standing ORDER BY id").all() as Array<{
      id: number;
      fair_play: number;
    }>;
    expect(rows).toEqual([
      { id: 1, fair_play: 3 },
      { id: 2, fair_play: 3 },
      { id: 3, fair_play: 0 },
    ]);

    // 迁移后新插入的行默认 0
    sqlite.exec("INSERT INTO standing (id, stage_id, entry_id) VALUES (4, 10, 400)");
    expect(
      (sqlite.prepare("SELECT fair_play FROM standing WHERE id = 4").get() as { fair_play: number }).fair_play
    ).toBe(0);
  });

  it("空库（无 standing 行）执行迁移不报错且列存在", () => {
    const sqlite = createMinimalDb();
    expect(() => runMigration(sqlite)).not.toThrow();
    const cols = (sqlite.prepare("PRAGMA table_info(standing)").all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    expect(cols).toContain("fair_play");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM standing").get()).toEqual({ n: 0 });
  });

  it("全量现有迁移在全新库上可执行到 0053", () => {
    const sqlite = new DatabaseSync(":memory:");
    expect(() => applyMigrations(sqlite)).not.toThrow();
    const cols = (sqlite.prepare("PRAGMA table_info(standing)").all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    expect(cols).toContain("fair_play");
  });
});
