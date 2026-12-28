// 公开赛程列表共享构建器：loadPublicMatchData / renderPublicMatches / listPublicMatches /
// isPublicMatchQueryInMeta —— 从 /matches 抽出的同口径行、事件、占位与元信息。
import { describe, it, expect } from "vitest";
import { createTestDb, insertPlayer } from "./d1";
import {
  loadPublicMatchData,
  renderPublicMatches,
  listPublicMatches,
  isPublicMatchQueryInMeta,
  type PublicMatchFilter,
} from "../worker/lib/public-matches";

const ISO = "2026-01-01T00:00:00Z";

// 赛事 8（running）：阶段 80（round_robin：round 1/2）与 81（elim：round 1）；
// 800 live（主队 600 / 客队 601，甲射手 10 分钟进球）、801 pending、810 pending。
function freshEnv() {
  const { sqlite, db } = createTestDb();
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (60, 1, '主队', ?)").run(ISO);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (61, 1, '客队', ?)").run(ISO);
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (8, 1, '测试联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(ISO);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (80, 8, 'round_robin', 1, '第一循环')")
    .run();
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (81, 8, 'elim', 2, '淘汰赛')")
    .run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600, 8, 60, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (601, 8, 61, 2)").run();

  const mkMatch = (
    id: number,
    stage: number,
    round: number,
    slot: number,
    home: number,
    away: number,
    status: string
  ) =>
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(id, stage, round, slot, home, away, status);
  mkMatch(800, 80, 1, 1, 600, 601, "live");
  mkMatch(801, 80, 2, 1, 601, 600, "pending");
  mkMatch(810, 81, 1, 1, 601, 600, "pending");

  insertPlayer(sqlite, { id: 1, teamId: 60, name: "甲射手" });
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (1, 800, 600, 1, 'goal', 10, 1)"
    )
    .run();

  return { db };
}

const FULL: PublicMatchFilter = { stageId: null, round: null };

describe("公开赛程列表共享构建器", () => {
  it("loadPublicMatchData：全部行按 sort_order/round/slot 排序，meta 去重升序", async () => {
    const { db } = freshEnv();
    const data = await loadPublicMatchData(db, 8);
    expect(data.rows.map((r) => r.id)).toEqual([800, 801, 810]);
    expect(data.meta).toEqual({
      stages: [80, 81],
      rounds: [1, 2],
      stageRounds: [
        [80, 1],
        [80, 2],
        [81, 1],
      ],
    });
  });

  it("无过滤：events 一律为空，live 比分按事件计算", async () => {
    const { db } = freshEnv();
    const { matches } = await listPublicMatches(db, 8, FULL);
    expect(matches.map((m) => m.id)).toEqual([800, 801, 810]);
    expect(matches.every((m) => Array.isArray(m.events) && m.events.length === 0)).toBe(true);
    const live = matches.find((m) => m.id === 800)!;
    expect(live.status).toBe("live");
    expect(live.scoreHome).toBe(1);
    expect(live.scoreAway).toBe(0);
  });

  it("按 stageId 过滤：事件随 stageId 非空下发", async () => {
    const { db } = freshEnv();
    const { matches } = await listPublicMatches(db, 8, { stageId: 80, round: null });
    expect(matches.map((m) => m.id)).toEqual([800, 801]);
    expect(matches.find((m) => m.id === 800)!.events).toEqual([
      {
        id: 1,
        type: "goal",
        minute: 10,
        side: "home",
        playerName: "甲射手",
        assistPlayerName: null,
      },
    ]);
    expect(matches.find((m) => m.id === 801)!.events).toEqual([]);
  });

  it("按 round 过滤：事件随 round 非空下发", async () => {
    const { db } = freshEnv();
    const { matches } = await listPublicMatches(db, 8, { stageId: null, round: 1 });
    expect(matches.map((m) => m.id)).toEqual([800, 810]);
    expect(matches.find((m) => m.id === 800)!.events).toHaveLength(1);
    expect(matches.find((m) => m.id === 810)!.events).toEqual([]);
  });

  it("stageId + round 同时过滤：只回交集场次", async () => {
    const { db } = freshEnv();
    const { matches } = await listPublicMatches(db, 8, { stageId: 80, round: 2 });
    expect(matches.map((m) => m.id)).toEqual([801]);
    expect(matches[0].events).toEqual([]);
  });

  it("isPublicMatchQueryInMeta：全量/合法 stage/round/组合为 true，不存在的 stage/round/pair 为 false", async () => {
    const { db } = freshEnv();
    const { meta } = await loadPublicMatchData(db, 8);
    const cases: [PublicMatchFilter, boolean][] = [
      [{ stageId: null, round: null }, true],
      [{ stageId: 80, round: null }, true],
      [{ stageId: 81, round: null }, true],
      [{ stageId: null, round: 1 }, true],
      [{ stageId: null, round: 2 }, true],
      [{ stageId: 80, round: 1 }, true],
      [{ stageId: 80, round: 2 }, true],
      [{ stageId: 81, round: 1 }, true],
      [{ stageId: 99, round: null }, false],
      [{ stageId: null, round: 3 }, false],
      [{ stageId: 81, round: 2 }, false],
      [{ stageId: 99, round: 1 }, false],
    ];
    for (const [filter, expected] of cases) {
      expect(isPublicMatchQueryInMeta(meta, filter), JSON.stringify(filter)).toBe(expected);
    }
  });

  it("listPublicMatches 与 renderPublicMatches(loadPublicMatchData) 深度相等", async () => {
    const { db } = freshEnv();
    const filters: PublicMatchFilter[] = [
      FULL,
      { stageId: 80, round: null },
      { stageId: null, round: 1 },
      { stageId: 80, round: 2 },
      { stageId: 81, round: 1 },
    ];
    for (const filter of filters) {
      const data = await loadPublicMatchData(db, 8);
      expect(await listPublicMatches(db, 8, filter)).toEqual(renderPublicMatches(data, filter));
    }
  });
});
