// feed 分段重建（Task 2）：共享赛事段构建器 buildTournamentFeedItems 与周报条目构造 weeklyToFeedItem。
// 口径：单赛事段逐条等于全局 buildFeed 去掉 weekly；无全局 50 条截断；所有查询按赛事过滤
// （红牌/改判/综述/伤情/叙事都只能看到本赛事）；周报条目由同一 builder 产出。
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { applyMigrations, createTestD1 } from "./d1";
import { fetchTournamentFinishedDesc } from "../worker/lib/context";
import {
  buildFeed,
  buildTournamentFeedItems,
  buildWeekly,
  shanghaiMonday,
  weeklyToFeedItem,
} from "../worker/lib/feedNews";
import { listTopFeedItems, replaceFeedSegment } from "../worker/lib/feed-store";

const ISO = "2020-01-01T00:00:00Z";

function fresh(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  return { sqlite, db: createTestD1(sqlite) };
}

function addUser(sqlite: DatabaseSync, id = 1): void {
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, '', 'x', 'admin', 0, 0)",
    )
    .run(id, `用户${id}`);
}

function addTeam(sqlite: DatabaseSync, id: number, name: string): void {
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, ISO);
}

function addPlayer(sqlite: DatabaseSync, id: number, name: string): void {
  sqlite.prepare("INSERT INTO player (id, name, number, created_at) VALUES (?, ?, '9', ?)").run(id, name, ISO);
}

function addTournament(sqlite: DatabaseSync, id: number, name: string, status = "running"): void {
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 1, ?)",
    )
    .run(id, name, status, ISO);
}

function addStage(sqlite: DatabaseSync, id: number, tournamentId: number, name: string | null = null): void {
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, 'round_robin', 1, ?)")
    .run(id, tournamentId, name);
}

function addEntry(sqlite: DatabaseSync, id: number, tournamentId: number, teamId: number, seed: number): void {
  sqlite
    .prepare("INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, NULL)")
    .run(id, tournamentId, teamId, seed);
}

type MatchSeed = {
  id: number;
  stageId: number;
  round?: number;
  slot?: number;
  home: number;
  away: number;
  scoreHome?: number;
  scoreAway?: number;
  status?: "pending" | "live" | "finished";
  walkoverSide?: string | null;
  note?: string | null;
  finishedAt?: string | null;
};

function addMatch(sqlite: DatabaseSync, m: MatchSeed): void {
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id,
         score_home, score_away, status, walkover_side, note, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      m.id,
      m.stageId,
      m.round ?? 1,
      m.slot ?? 1,
      m.home,
      m.away,
      m.scoreHome ?? 0,
      m.scoreAway ?? 0,
      m.status ?? "finished",
      m.walkoverSide ?? "",
      m.note ?? null,
      m.finishedAt ?? null,
    );
}

type EventSeed = {
  id: number;
  matchId: number;
  entryId: number;
  playerId: number;
  type: string;
  minute?: number | null;
  createdAt?: string;
};

function addEvent(sqlite: DatabaseSync, e: EventSeed): void {
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    )
    .run(e.id, e.matchId, e.entryId, e.playerId, e.type, e.minute ?? null, e.createdAt ?? ISO);
}

function addStanding(
  sqlite: DatabaseSync,
  stageId: number,
  entryId: number,
  v: { played: number; won: number; drawn: number; lost: number; pts: number; gf: number; ga: number },
): void {
  sqlite
    .prepare(
      "INSERT INTO standing (stage_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(stageId, entryId, v.played, v.won, v.drawn, v.lost, v.pts, v.gf, v.ga);
}

// 单赛事完整夹具：2 轮循环赛（4 场完赛）+ 进球/红牌/重伤/改判/积分榜。
// 覆盖 match / streak / milestone / discipline / rescore / recap / injury，总条目 < 50。
function richDb(): { sqlite: DatabaseSync; db: D1Database } {
  const { sqlite, db } = fresh();
  addUser(sqlite);
  addTeam(sqlite, 100, "甲队");
  addTeam(sqlite, 101, "乙队");
  addTeam(sqlite, 102, "丙队");
  addTeam(sqlite, 103, "丁队");
  addPlayer(sqlite, 200, "甲前锋");
  addPlayer(sqlite, 201, "乙前锋");
  addPlayer(sqlite, 202, "丙射手");
  addPlayer(sqlite, 203, "丁前锋");
  addTournament(sqlite, 1, "联赛一");
  addStage(sqlite, 10, 1);
  addEntry(sqlite, 1000, 1, 100, 1);
  addEntry(sqlite, 1001, 1, 101, 2);
  addEntry(sqlite, 1002, 1, 102, 3);
  addEntry(sqlite, 1003, 1, 103, 4);

  addMatch(sqlite, {
    id: 1001, stageId: 10, round: 1, slot: 1, home: 1000, away: 1001,
    scoreHome: 2, scoreAway: 0, finishedAt: "2020-01-05T10:00:00Z",
  });
  addMatch(sqlite, {
    id: 1002, stageId: 10, round: 1, slot: 2, home: 1002, away: 1003,
    scoreHome: 2, scoreAway: 1, finishedAt: "2020-01-05T12:00:00Z",
  });
  addMatch(sqlite, {
    id: 1003, stageId: 10, round: 2, slot: 1, home: 1000, away: 1002,
    scoreHome: 3, scoreAway: 0, finishedAt: "2020-01-12T10:00:00Z",
  });
  addMatch(sqlite, {
    id: 1004, stageId: 10, round: 2, slot: 2, home: 1001, away: 1003,
    scoreHome: 1, scoreAway: 1, finishedAt: "2020-01-12T12:00:00Z",
  });

  // 1001: 甲 2:0 乙（200 梅开二度）
  addEvent(sqlite, { id: 5001, matchId: 1001, entryId: 1000, playerId: 200, type: "goal", minute: 10, createdAt: "2020-01-05T10:01:00Z" });
  addEvent(sqlite, { id: 5002, matchId: 1001, entryId: 1000, playerId: 200, type: "goal", minute: 55, createdAt: "2020-01-05T10:02:00Z" });
  // 1002: 丙 2:1 丁
  addEvent(sqlite, { id: 5003, matchId: 1002, entryId: 1002, playerId: 202, type: "goal", minute: 20, createdAt: "2020-01-05T12:01:00Z" });
  addEvent(sqlite, { id: 5004, matchId: 1002, entryId: 1002, playerId: 202, type: "goal", minute: 44, createdAt: "2020-01-05T12:02:00Z" });
  addEvent(sqlite, { id: 5005, matchId: 1002, entryId: 1003, playerId: 203, type: "goal", minute: 70, createdAt: "2020-01-05T12:03:00Z" });
  // 1003: 甲 3:0 丙（200 帽子戏法，甲连续两场零封 → streak）
  addEvent(sqlite, { id: 5006, matchId: 1003, entryId: 1000, playerId: 200, type: "goal", minute: 5, createdAt: "2020-01-12T10:01:00Z" });
  addEvent(sqlite, { id: 5007, matchId: 1003, entryId: 1000, playerId: 200, type: "goal", minute: 30, createdAt: "2020-01-12T10:02:00Z" });
  addEvent(sqlite, { id: 5008, matchId: 1003, entryId: 1000, playerId: 200, type: "goal", minute: 60, createdAt: "2020-01-12T10:03:00Z" });
  // 1004: 乙 1:1 丁
  addEvent(sqlite, { id: 5009, matchId: 1004, entryId: 1001, playerId: 201, type: "goal", minute: 15, createdAt: "2020-01-12T12:01:00Z" });
  addEvent(sqlite, { id: 5010, matchId: 1004, entryId: 1003, playerId: 203, type: "goal", minute: 80, createdAt: "2020-01-12T12:02:00Z" });
  // 红牌（live/finished 都出条）与重伤事件（整轮完赛后出 injury 条）
  addEvent(sqlite, { id: 5100, matchId: 1001, entryId: 1001, playerId: 201, type: "red", minute: 70, createdAt: "2020-01-05T10:30:00Z" });
  addEvent(sqlite, { id: 5101, matchId: 1001, entryId: 1001, playerId: 201, type: "injury_major", minute: null, createdAt: "2020-01-05T10:35:00Z" });

  sqlite
    .prepare(
      `INSERT INTO audit_log (id, actor_user_id, action, target_type, target_id, detail_json, created_at)
       VALUES (700, 1, 'match_rescore', 'match', 1001, ?, ?)`,
    )
    .run(
      JSON.stringify({ old: { scoreHome: 1, scoreAway: 0 }, new: { scoreHome: 2, scoreAway: 0 } }),
      "2020-01-06T00:00:00Z",
    );

  addStanding(sqlite, 10, 1000, { played: 2, won: 2, drawn: 0, lost: 0, pts: 6, gf: 5, ga: 0 });
  addStanding(sqlite, 10, 1001, { played: 2, won: 0, drawn: 1, lost: 1, pts: 1, gf: 1, ga: 3 });
  addStanding(sqlite, 10, 1002, { played: 2, won: 1, drawn: 0, lost: 1, pts: 3, gf: 2, ga: 4 });
  addStanding(sqlite, 10, 1003, { played: 2, won: 0, drawn: 1, lost: 1, pts: 1, gf: 2, ga: 3 });

  return { sqlite, db };
}

// 批量赛事夹具：每赛事 perTournament 场完赛（各自独立球队/球员），每场 1 条 match 条目；
// 另留一场 pending 让该轮不齐轮（不出 recap 条），无进球里程碑/连胜纪录。
function manyItemsDb(
  perTournament: number,
  tids: number[],
): { sqlite: DatabaseSync; db: D1Database } {
  const { sqlite, db } = fresh();
  addUser(sqlite);
  for (const tid of tids) {
    const stageId = tid * 10;
    addTournament(sqlite, tid, `联赛${tid}`);
    addStage(sqlite, stageId, tid);
    for (let i = 0; i < perTournament; i++) {
      const teamA = tid * 1000 + i * 2;
      const teamB = teamA + 1;
      addTeam(sqlite, teamA, `队${teamA}`);
      addTeam(sqlite, teamB, `队${teamB}`);
      const entryA = tid * 10000 + i * 2;
      const entryB = entryA + 1;
      addEntry(sqlite, entryA, tid, teamA, i * 2 + 1);
      addEntry(sqlite, entryB, tid, teamB, i * 2 + 2);
      const matchId = tid * 1000 + i;
      const ts = new Date(Date.UTC(2020, 0, 1, 0, i, 0)).toISOString();
      addMatch(sqlite, {
        id: matchId, stageId, round: 1, slot: i + 1, home: entryA, away: entryB,
        scoreHome: 1, scoreAway: 0, status: "finished", finishedAt: ts,
      });
      const playerId = tid * 1000 + i + 5000;
      addPlayer(sqlite, playerId, `射手${playerId}`);
      addEvent(sqlite, {
        id: tid * 1000 + i + 7000, matchId, entryId: entryA, playerId,
        type: "goal", minute: 10, createdAt: ts,
      });
    }
    // 留一场未开赛，保证该轮「不齐轮」→ 不生成 recap 条
    addMatch(sqlite, {
      id: tid * 1000 + 999, stageId, round: 1, slot: perTournament + 1,
      home: tid * 10000, away: tid * 10000 + 1, status: "pending", finishedAt: null,
    });
  }
  return { sqlite, db };
}

describe("feed 分段构建（Task 2）", () => {
  it("buildTournamentFeedItems 只出赛事 1 的各类条目，且不含 weekly", async () => {
    const { db } = richDb();
    const items = await buildTournamentFeedItems(db, 1);

    expect(items.length).toBeGreaterThan(0);
    const allowed = /^(match|leader|streak|milestone|discipline|rescore|recap|injury):/;
    for (const item of items) {
      expect(item.tournamentId).toBe(1);
      expect(item.kind).not.toBe("weekly");
      expect(item.id).toMatch(allowed);
    }
    expect(items.some((i) => i.id === "discipline:5100")).toBe(true);
    expect(items.some((i) => i.id === "rescore:700")).toBe(true);
    expect(items.some((i) => i.kind === "recap")).toBe(true);
    expect(items.some((i) => i.kind === "injury")).toBe(true);
    expect(items.some((i) => i.kind === "match")).toBe(true);
    expect(items.some((i) => i.kind === "milestone")).toBe(true);
    expect(items.some((i) => i.kind === "streak")).toBe(true);
  });

  it("单赛事夹具：段条目与全局 buildFeed(limit:50) 去掉 weekly 后深相等", async () => {
    const { db } = richDb();
    const items = await buildTournamentFeedItems(db, 1);
    const global = await buildFeed(db, { limit: 50 });

    // 夹具非 weekly 条目 < 50，保证全局输出未触发 cap 截断
    expect(global.length).toBeLessThan(50);
    expect(items).toEqual(global.filter((i) => i.kind !== "weekly"));
  });

  it("buildTournamentFeedItems 不做全局 50 条截断（>50 条 fixture 全量返回）", async () => {
    const { db } = manyItemsDb(60, [1]);
    const items = await buildTournamentFeedItems(db, 1);

    expect(items.length).toBe(60);
    expect(new Set(items.map((i) => i.id)).size).toBe(60);
    const global = await buildFeed(db, { limit: 50 });
    expect(global.length).toBe(50);
  });

  it("两赛事共 60 条：分段写入后 listTopFeedItems(50) 与 buildFeed(limit:50) 的 id 顺序一致", async () => {
    const { db } = manyItemsDb(30, [1, 2]);
    const seg1 = await buildTournamentFeedItems(db, 1);
    const seg2 = await buildTournamentFeedItems(db, 2);
    expect(seg1.length).toBe(30);
    expect(seg2.length).toBe(30);

    await replaceFeedSegment(db, "tournament:1", seg1);
    await replaceFeedSegment(db, "tournament:2", seg2);

    const top = await listTopFeedItems(db, 50);
    const built = await buildFeed(db, { limit: 50 });
    expect(top.length).toBe(50);
    expect(built.length).toBe(50);
    expect(top.map((i) => i.id)).toEqual(built.map((i) => i.id));
  });

  it("weeklyToFeedItem(buildWeekly) 与 buildFeed 的 weekly 条目深相等；无比赛周返回 null", async () => {
    const { sqlite, db } = fresh();
    addUser(sqlite);
    addTeam(sqlite, 10, "甲队");
    addTeam(sqlite, 11, "乙队");
    addPlayer(sqlite, 900, "甲前锋");
    addTournament(sqlite, 1, "联赛");
    addStage(sqlite, 10, 1);
    addEntry(sqlite, 500, 1, 10, 1);
    addEntry(sqlite, 501, 1, 11, 2);
    const now = new Date().toISOString();
    addMatch(sqlite, {
      id: 800, stageId: 10, round: 1, slot: 1, home: 500, away: 501,
      scoreHome: 2, scoreAway: 1, status: "finished", finishedAt: now,
    });
    addEvent(sqlite, { id: 1, matchId: 800, entryId: 500, playerId: 900, type: "goal", minute: 12, createdAt: now });

    const weekly = await buildWeekly(db);
    expect(weekly.played).toBe(1);
    const item = weeklyToFeedItem(weekly);
    expect(item).not.toBeNull();
    const feed = await buildFeed(db, { limit: 50 });
    const weeklyInFeed = feed.find((i) => i.kind === "weekly");
    expect(weeklyInFeed).toBeDefined();
    expect(item).toEqual(weeklyInFeed);
    // before 不晚于周报时刻时不出周报条
    expect(weeklyToFeedItem(weekly, { before: item!.at! })).toBeNull();

    // 无比赛周：空库周报 played=0 → null
    const empty = fresh();
    addUser(empty.sqlite);
    addTournament(empty.sqlite, 1, "空赛事");
    addStage(empty.sqlite, 10, 1);
    expect(weeklyToFeedItem(await buildWeekly(empty.db))).toBeNull();
  });

  it("fetchTournamentFinishedDesc 返回该赛事 finished（含弃权/轮空），按 finished_at DESC, id DESC", async () => {
    const { sqlite, db } = fresh();
    addUser(sqlite);
    addTeam(sqlite, 10, "甲队");
    addTeam(sqlite, 11, "乙队");
    addTournament(sqlite, 1, "联赛一");
    addStage(sqlite, 10, 1);
    addEntry(sqlite, 500, 1, 10, 1);
    addEntry(sqlite, 501, 1, 11, 2);
    addMatch(sqlite, {
      id: 101, stageId: 10, home: 500, away: 501, scoreHome: 1, scoreAway: 0,
      finishedAt: "2020-01-02T00:00:00Z",
    });
    addMatch(sqlite, {
      id: 102, stageId: 10, home: 501, away: 500, scoreHome: 0, scoreAway: 0,
      finishedAt: "2020-01-02T00:00:00Z",
    });
    addMatch(sqlite, {
      id: 103, stageId: 10, home: 500, away: 501, scoreHome: 3, scoreAway: 0,
      walkoverSide: "away", finishedAt: "2020-01-03T00:00:00Z",
    });
    addMatch(sqlite, {
      id: 104, stageId: 10, home: 500, away: 501, scoreHome: 0, scoreAway: 0,
      note: "轮空", finishedAt: "2020-01-04T00:00:00Z",
    });
    addMatch(sqlite, {
      id: 105, stageId: 10, home: 500, away: 501, scoreHome: 0, scoreAway: 0,
      status: "live", finishedAt: "2020-01-05T00:00:00Z",
    });

    // 其它赛事与草稿赛事的完赛场不得混入
    addTournament(sqlite, 2, "联赛二");
    addStage(sqlite, 20, 2);
    addEntry(sqlite, 600, 2, 10, 1);
    addEntry(sqlite, 601, 2, 11, 2);
    addMatch(sqlite, {
      id: 201, stageId: 20, home: 600, away: 601, scoreHome: 1, scoreAway: 0,
      finishedAt: "2020-01-06T00:00:00Z",
    });
    addTournament(sqlite, 3, "草稿赛事", "draft");
    addStage(sqlite, 30, 3);
    addEntry(sqlite, 700, 3, 10, 1);
    addEntry(sqlite, 701, 3, 11, 2);
    addMatch(sqlite, {
      id: 301, stageId: 30, home: 700, away: 701, scoreHome: 1, scoreAway: 0,
      finishedAt: "2020-01-07T00:00:00Z",
    });

    const rows = await fetchTournamentFinishedDesc(db, 1);
    expect(rows.map((r) => r.id)).toEqual([104, 103, 102, 101]);
    expect(rows.find((r) => r.id === 103)?.walkoverSide).toBe("away");
    expect(rows.find((r) => r.id === 104)?.note).toBe("轮空");
    expect(await fetchTournamentFinishedDesc(db, 3)).toEqual([]);
  });

  it("只有 live 红牌（无 finished）的赛事：段构建仍出 discipline，全局 buildFeed 也包含，且按 tid 过滤", async () => {
    const { sqlite, db } = fresh();
    addUser(sqlite);
    addTeam(sqlite, 10, "甲队");
    addTeam(sqlite, 11, "乙队");
    addPlayer(sqlite, 900, "甲前锋");
    addPlayer(sqlite, 901, "乙后卫");
    addTournament(sqlite, 1, "联赛一");
    addStage(sqlite, 10, 1);
    addEntry(sqlite, 500, 1, 10, 1);
    addEntry(sqlite, 501, 1, 11, 2);
    addMatch(sqlite, {
      id: 801, stageId: 10, round: 1, slot: 1, home: 500, away: 501,
      scoreHome: 1, scoreAway: 0, status: "finished", finishedAt: "2020-01-01T00:00:00Z",
    });

    addTournament(sqlite, 2, "联赛二");
    addStage(sqlite, 20, 2);
    addEntry(sqlite, 600, 2, 10, 1);
    addEntry(sqlite, 601, 2, 11, 2);
    addMatch(sqlite, {
      id: 901, stageId: 20, round: 1, slot: 1, home: 600, away: 601,
      scoreHome: 0, scoreAway: 0, status: "live", finishedAt: null,
    });
    addEvent(sqlite, {
      id: 950, matchId: 901, entryId: 601, playerId: 901, type: "red", minute: 20,
      createdAt: "2020-02-01T00:00:00Z",
    });

    const t2 = await buildTournamentFeedItems(db, 2);
    expect(t2).toHaveLength(1);
    expect(t2[0].id).toBe("discipline:950");
    expect(t2[0].tournamentId).toBe(2);

    const t1 = await buildTournamentFeedItems(db, 1);
    expect(t1.some((i) => i.id === "discipline:950")).toBe(false);

    const global = await buildFeed(db, { limit: 50 });
    expect(global.some((i) => i.id === "discipline:950" && i.tournamentId === 2)).toBe(true);
  });

  it("shanghaiMonday 按上海口径归一化到周一", () => {
    expect(shanghaiMonday(new Date("2026-12-27T10:00:00Z"))).toBe("2026-12-21");
  });
});
