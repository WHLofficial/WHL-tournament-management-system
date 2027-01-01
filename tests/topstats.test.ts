// 射手榜口径：总进球含点球，同球数点球少的排前（buildToplists 直连断言）。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, insertPlayer } from "./d1";
import { buildToplists } from "../worker/lib/topstats";

function freshSqlite() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  const iso = "2026-01-01T00:00:00Z";
  sqlite.prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(iso);
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "张三" });
  insertPlayer(sqlite, { id: 101, teamId: 11, name: "李四" });
  insertPlayer(sqlite, { id: 102, teamId: 10, name: "王五" });
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (800, 70, 1, 1, 500, 501, 4, 3, 'finished', ?)")
    .run(iso);
  const ev = (id: number, entryId: number, playerId: number, type: string) =>
    sqlite
      .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, 800, ?, ?, ?, 10, 1)")
      .run(id, entryId, playerId, type);
  // 张三：运动战 2 + 点球 1 = 3；李四：3 球全是点球；王五：1 个运动战进球
  ev(900, 500, 100, "goal");
  ev(901, 500, 100, "goal");
  ev(902, 500, 100, "pen_goal");
  ev(903, 501, 101, "pen_goal");
  ev(904, 501, 101, "pen_goal");
  ev(905, 501, 101, "pen_goal");
  ev(906, 500, 102, "goal");
  return sqlite;
}

function freshDb() {
  return createTestD1(freshSqlite());
}

// n 个不同球员各进 1 球（都在红队，id 1000..1000+n-1）
function freshWithGoalEvents(n: number) {
  const sqlite = freshSqlite();
  sqlite.exec("DELETE FROM match_event");
  sqlite.exec("DELETE FROM player_team_history");
  sqlite.exec("DELETE FROM player");
  const insEvent = sqlite.prepare(
    "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, 800, 500, ?, 'goal', 10, 1)"
  );
  for (let i = 0; i < n; i++) {
    const pid = 1000 + i;
    insertPlayer(sqlite, { id: pid, teamId: 10, name: `球员${i}` });
    insEvent.run(5000 + i, pid);
  }
  return sqlite;
}

// 球队牌榜测试底：清掉原有进球事件，并补三支有牌球队（绿/黄/白）
function freshCardsSqlite() {
  const sqlite = freshSqlite();
  sqlite.exec("DELETE FROM match_event");
  const iso = "2026-01-01T00:00:00Z";
  const addTeam = (teamId: number, name: string, entryId: number, playerId: number) => {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(teamId, name, iso);
    insertPlayer(sqlite, { id: playerId, teamId, name: `${name}球员` });
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)").run(entryId, teamId, teamId - 9);
  };
  addTeam(12, "绿队", 502, 103);
  addTeam(13, "黄队", 503, 104);
  addTeam(14, "白队", 504, 105);
  return sqlite;
}

// 给指定场次（默认 800）的球队插入一条牌事件：playerId 用于 red_2y 同场同人排除
function addCardEvent(
  sqlite: DatabaseSync,
  id: number,
  entryId: number,
  playerId: number,
  type: string,
  matchId = 800
) {
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, ?, ?, ?, ?, 10, 1)"
    )
    .run(id, matchId, entryId, playerId, type);
}

// 记录每次 prepare 的 SQL 与 bind 参数个数：钉死「主查询不查现役队、现役队只走批量 IN」的结构
function recordingDb(sqlite: DatabaseSync) {
  const real = createTestD1(sqlite);
  const statements: { sql: string; binds: number }[] = [];
  const db = {
    prepare(sql: string) {
      const entry = { sql, binds: 0 };
      statements.push(entry);
      const stmt = real.prepare(sql);
      return {
        bind(...args: unknown[]) {
          entry.binds = args.length;
          return stmt.bind(...args);
        },
      };
    },
  } as unknown as D1Database;
  return { db, statements };
}

describe("射手榜：点球口径", () => {
  it("count 含点球、penGoals 单独给出（字段形状也要对）", async () => {
    const lists = await buildToplists(freshDb(), 7);
    const byName = new Map(lists.scorers.map((r) => [r.playerName, r]));
    expect(byName.get("张三")).toMatchObject({ teamName: "红队", count: 3, penGoals: 1 });
    expect(byName.get("李四")).toMatchObject({ teamName: "蓝队", count: 3, penGoals: 3 });
    expect(byName.get("王五")).toMatchObject({ count: 1, penGoals: 0 });
    // 蛇形行转驼峰漏了就会静默 undefined——逐行断言字段形状
    expect(lists.scorers.every((r) => Number.isInteger(r.penGoals))).toBe(true);
  });

  it("同球数点球少的排前：3(1) 在 3(3) 之前，进球少的在最后", async () => {
    const lists = await buildToplists(freshDb(), 7);
    expect(lists.scorers.map((r) => [r.playerName, r.count, r.penGoals])).toEqual([
      ["张三", 3, 1],
      ["李四", 3, 3],
      ["王五", 1, 0],
    ]);
  });
});

describe("榜单现役队名：批量查询与旧的现役口径一致", () => {
  it("转会/助攻/无现役窗口：队名跟开放窗口，离队显示 '-'", async () => {
    const sqlite = freshSqlite();
    // 张三：红队 → 蓝队（关旧窗、开新窗）
    sqlite
      .prepare("UPDATE player_team_history SET left_at = '2026-02-01T00:00:00Z' WHERE player_id = 100 AND left_at IS NULL")
      .run();
    sqlite
      .prepare(
        "INSERT INTO player_team_history (player_id, team_id, joined_at, source) VALUES (100, 11, '2026-02-01T00:00:00Z', 'transfer')"
      )
      .run();
    // 王五：已离队（无 left_at IS NULL 的开放窗口）
    sqlite
      .prepare("UPDATE player_team_history SET left_at = '2026-02-01T00:00:00Z' WHERE player_id = 102 AND left_at IS NULL")
      .run();
    const ev = sqlite.prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, assist_player_id, type, minute, created_by) VALUES (?, 800, 500, ?, ?, 'goal', 20, 1)"
    );
    // 王五进球、张三助攻：离队进球者 "-"，助攻者按现役队（蓝队，而非事件所属红队）
    ev.run(907, 102, 100);
    // 张三进球、王五助攻：转会进球者按现役队蓝队，离队助攻者 "-"
    ev.run(908, 100, 102);

    const lists = await buildToplists(createTestD1(sqlite), 7);
    const scorer = new Map(lists.scorers.map((r) => [r.playerId, r]));
    const assist = new Map(lists.assists.map((r) => [r.playerId, r]));
    expect(scorer.get(100)).toMatchObject({ teamName: "蓝队", count: 4 });
    expect(scorer.get(101)).toMatchObject({ teamName: "蓝队", count: 3 });
    expect(scorer.get(102)).toMatchObject({ teamName: "-", count: 2 });
    expect(assist.get(100)).toMatchObject({ teamName: "蓝队", count: 1 });
    expect(assist.get(102)).toMatchObject({ teamName: "-", count: 1 });
  });

  it("查询数不随事件数增长：60 个不同球员的进球事件固定 4 条 SQL", async () => {
    const sqlite = freshWithGoalEvents(60);
    const { db, statements } = recordingDb(sqlite);

    const lists = await buildToplists(db, 7);

    expect(lists.scorers).toHaveLength(60);
    expect(lists.scorers.every((r) => r.teamName === "红队")).toBe(true);
    // 状态 1 + 事件 1 + 现役队（60 人 ≤ 90 一批）1 + 完赛 1 = 4
    expect(statements).toHaveLength(4);
    // 事件主查询不内嵌 player_team_history（旧的关联子查询实现会在这里挂）
    const eventSql = statements.filter((s) => s.sql.includes("ap.name AS assist_name"));
    expect(eventSql).toHaveLength(1);
    expect(eventSql[0].sql).not.toContain("player_team_history");
    // 现役队查询只有一条批量 IN（60 人一批）
    expect(
      statements.filter((s) => s.sql.includes("player_team_history") && s.sql.includes("IN ("))
    ).toHaveLength(1);
  });

  it("101 个有事件球员按 90 人分批：两批 bind 90 + 11（均 ≤ 100），固定 5 条 SQL", async () => {
    const sqlite = freshWithGoalEvents(101);
    const { db, statements } = recordingDb(sqlite);

    const lists = await buildToplists(db, 7);

    expect(lists.scorers).toHaveLength(101);
    expect(lists.scorers.every((r) => r.teamName === "红队")).toBe(true);
    // 101 人 → 90 + 11 两批；状态 1 + 事件 1 + 现役队 2 + 完赛 1 = 5
    expect(statements).toHaveLength(5);
    const eventSql = statements.filter((s) => s.sql.includes("ap.name AS assist_name"));
    expect(eventSql).toHaveLength(1);
    expect(eventSql[0].sql).not.toContain("player_team_history");
    const batchTeamSql = statements.filter(
      (s) => s.sql.includes("player_team_history") && s.sql.includes("IN (")
    );
    expect(batchTeamSql).toHaveLength(2);
    // 两批 bind 数：90（D1 上限 100 留余量）+ 11
    expect(batchTeamSql.map((s) => s.binds)).toEqual([90, 11]);
    expect(Math.max(...statements.map((s) => s.binds))).toBe(90);
  });

  it("无事件时不出榜单、不发现役队查询：固定 3 条 SQL", async () => {
    const sqlite = freshWithGoalEvents(0);
    const { db, statements } = recordingDb(sqlite);

    const lists = await buildToplists(db, 7);

    expect(lists.scorers).toEqual([]);
    // 状态 1 + 事件 1 + 完赛 1 = 3；没有球员 id 就不出现役队查询
    expect(statements).toHaveLength(3);
    expect(statements.some((s) => s.sql.includes("player_team_history"))).toBe(false);
  });
});

describe("球队红黄牌榜：公平竞赛积分", () => {
  it("每项含 fairPlay = 黄牌*1 + 红牌*2，按公平竞赛分降序、同分红牌多者前", async () => {
    const sqlite = freshCardsSqlite();
    // 红队：5 黄（5 分）；蓝队：1 红（2 分）；绿队：3 黄 + 1 红（5 分，与红队同分但红牌多）
    for (let i = 0; i < 5; i++) addCardEvent(sqlite, 910 + i, 500, 100, "yellow");
    addCardEvent(sqlite, 920, 501, 101, "red");
    for (let i = 0; i < 3; i++) addCardEvent(sqlite, 921 + i, 502, 103, "yellow");
    addCardEvent(sqlite, 924, 502, 103, "red");

    const lists = await buildToplists(createTestD1(sqlite), 7);

    expect(lists.cardsTeams.map((r) => [r.teamName, r.yellows, r.reds, r.fairPlay])).toEqual([
      ["绿队", 3, 1, 5], // 同 5 分，红牌 1 > 0 排前
      ["红队", 5, 0, 5],
      ["蓝队", 0, 1, 2],
    ]);
    expect(lists.cardsTeams.every((r) => r.fairPlay === r.yellows * 1 + r.reds * 2)).toBe(true);
    // 无牌球队（黄队/白队）仍被过滤掉
    expect(lists.cardsTeams).toHaveLength(3);
  });

  it("读取赛事 config_json 系数（黄 3 红 5）且不增加 SQL 次数", async () => {
    const sqlite = freshCardsSqlite();
    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 7")
      .run(JSON.stringify({ fairPlay: { yellow: 3, red: 5 } }));
    // 红队 2 黄 = 6 分；蓝队 1 红 = 5 分；默认系数下两队同为 2 分（红牌多的蓝队会排前）
    addCardEvent(sqlite, 930, 500, 100, "yellow");
    addCardEvent(sqlite, 931, 500, 100, "yellow");
    addCardEvent(sqlite, 932, 501, 101, "red");

    const { db, statements } = recordingDb(sqlite);
    const lists = await buildToplists(db, 7);

    expect(lists.cardsTeams.map((r) => [r.teamName, r.fairPlay])).toEqual([
      ["红队", 6],
      ["蓝队", 5],
    ]);
    // 状态 1 + 事件 1 + 现役队 1 + 完赛 1 = 4；config_json 随 tournament 主查询取出
    expect(statements).toHaveLength(4);
    const tournamentSql = statements.filter((s) => s.sql.includes("FROM tournament WHERE id = ?"));
    expect(tournamentSql).toHaveLength(1);
    expect(tournamentSql[0].sql).toContain("config_json");
  });

  it("同分时依次按红牌、黄牌、队名排序", async () => {
    const sqlite = freshCardsSqlite();
    // 黄牌系数 0、红牌系数 2：同分且红牌相同时由黄牌多者在前
    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 7")
      .run(JSON.stringify({ fairPlay: { yellow: 0, red: 2 } }));
    // 红队 3 黄 1 红；蓝队 1 黄 1 红；黄队/绿队各 1 红：四队同为 2 分、1 红
    addCardEvent(sqlite, 940, 500, 100, "yellow");
    addCardEvent(sqlite, 941, 500, 100, "yellow");
    addCardEvent(sqlite, 942, 500, 100, "yellow");
    addCardEvent(sqlite, 943, 500, 100, "red");
    addCardEvent(sqlite, 944, 501, 101, "yellow");
    addCardEvent(sqlite, 945, 501, 101, "red");
    addCardEvent(sqlite, 946, 503, 104, "red");
    addCardEvent(sqlite, 947, 502, 103, "red");

    const lists = await buildToplists(createTestD1(sqlite), 7);

    // 黄队（huang）与绿队（lv）同红黄牌，按中文队名排序
    expect(lists.cardsTeams.map((r) => [r.teamName, r.yellows, r.reds, r.fairPlay])).toEqual([
      ["红队", 3, 1, 2],
      ["蓝队", 1, 1, 2],
      ["黄队", 0, 1, 2],
      ["绿队", 0, 1, 2],
    ]);
  });

  it("red_2y 同场黄牌不计入球队黄牌，跨场黄牌仍计", async () => {
    const sqlite = freshCardsSqlite();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (801, 70, 2, 1, 500, 501, 'pending')"
      )
      .run();
    // 红队 100：场 800 黄 + red_2y（同场黄不计），场 801 再吃 1 黄（跨场仍计）
    addCardEvent(sqlite, 950, 500, 100, "yellow", 800);
    addCardEvent(sqlite, 951, 500, 100, "red_2y", 800);
    addCardEvent(sqlite, 952, 500, 100, "yellow", 801);
    addCardEvent(sqlite, 953, 501, 101, "yellow", 800);

    const lists = await buildToplists(createTestD1(sqlite), 7);

    expect(lists.cardsTeams).toEqual([
      { teamId: 10, teamName: "红队", yellows: 1, reds: 1, fairPlay: 3 },
      { teamId: 11, teamName: "蓝队", yellows: 1, reds: 0, fairPlay: 1 },
    ]);
  });
});
