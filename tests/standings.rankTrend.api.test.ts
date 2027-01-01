// 积分榜逐轮趋势（rankTrend）：worker/lib/standings.ts 的读取挂载与公开/管理路由响应。
// 钉三件事：
//   1) readStageStandings 为每行挂 rankTrend：轮次升序、displayRound 取 MAX、无映射 null、无快照 []
//   2) 公开与管理积分榜响应都返回 rankTrend
//   3) overlayNextOnStandingsBody 保留 rankTrend（JSON round-trip 不丢）
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { readStageStandings, overlayNextOnStandingsBody } from "../worker/lib/standings";
import { applyMigrations, createTestD1, createTestKV } from "./d1";
import type { StageStandingDTO, StandingRowDTO, StandingTrendPointDTO } from "../shared/types";

const AUTH = { Cookie: "whl_session=tok-super", "Content-Type": "application/json" };

const TREND_610: StandingTrendPointDTO[] = [
  { round: 1, displayRound: 17, rank: 2, played: 1, pts: 0, goalDiff: -2 },
  { round: 2, displayRound: null, rank: 1, played: 2, pts: 3, goalDiff: 1 },
];

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);

  const iso = "2026-02-01T00:00:00Z";
  const teams: [number, string][] = [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
    [14, "戊队"],
    [15, "己队"],
  ];
  for (const [id, name] of teams) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
    )
    .run(9, "杯赛", "group_knockout", iso);
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)").run(
    81,
    9,
    "group",
    1,
    "小组赛"
  );
  const g = sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (?, 81, ?, ?)');
  g.run(900, "A 组", 1);
  g.run(901, "B 组", 2);

  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)"
  );
  const groupOf = [900, 900, 901, 901, null, null];
  [10, 11, 12, 13, 14, 15].forEach((teamId, i) => e.run(610 + i, 9, teamId, i + 1, groupOf[i]));

  const standing = sqlite.prepare(
    "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  standing.run(81, 900, 610, 2, 1, 0, 1, 3, 4, 3);
  standing.run(81, 900, 611, 2, 1, 1, 0, 4, 3, 1);
  standing.run(81, 901, 612, 2, 0, 2, 0, 2, 2, 2);
  standing.run(81, 901, 613, 2, 0, 1, 1, 1, 1, 2);
  standing.run(81, null, 614, 0, 0, 0, 0, 0, 0, 0);
  standing.run(81, null, 615, 0, 0, 0, 0, 0, 0, 0);

  // 轮次窗口：stage_round=1 的 leg=1/leg=2 分别映射 display_round 16/17，MAX=17；stage_round=2 不映射。
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S1', 20)").run();
  const rw = sqlite.prepare(
    "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  rw.run(1, 1, 9, "group", 1, 1, 1, 1, 1);
  rw.run(2, 1, 9, "group", 1, 2, 2, 1, 1);
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, ?, ?, ?)"
    )
    .run(81, 1, 1, 1, 16);
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, ?, ?, ?)"
    )
    .run(81, 1, 2, 2, 17);

  const snap = sqlite.prepare(
    "INSERT INTO standing_rank_snapshot (tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  // 故意先插 round 2 再插 round 1，钉住按轮次升序返回。
  snap.run(9, 81, 900, 2, 610, 10, 1, 2, 1, 0, 1, 4, 3, 3, 0); // gd +1
  snap.run(9, 81, 900, 1, 610, 10, 2, 1, 0, 0, 1, 1, 3, 0, 0); // gd -2
  snap.run(9, 81, 900, 1, 611, 11, 1, 1, 1, 0, 0, 2, 0, 3, 0); // gd +2
  // 612/613/614/615 无快照 → []

  const kv = new Map([["sess:tok-super", JSON.stringify({ userId: 1 })]]);
  const env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv),
    MEDIA: {},
    ASSETS: {},
  };
  return { env, sqlite, db: env.DB };
}

const allRows = (standings: StageStandingDTO[]): StandingRowDTO[] =>
  standings.flatMap((st) => st.groups.flatMap((g) => g.rows));

const findRow = (standings: StageStandingDTO[], entryId: number): StandingRowDTO => {
  const row = allRows(standings).find((r) => r.entryId === entryId);
  if (!row) throw new Error(`entry ${entryId} 不在积分榜响应中`);
  return row;
};

const baseRow = (over: Partial<StandingRowDTO> = {}): StandingRowDTO => ({
  entryId: 610,
  teamId: 10,
  teamName: "甲队",
  teamLogoUrl: null,
  seed: 1,
  played: 2,
  won: 1,
  drawn: 0,
  lost: 1,
  goalsFor: 4,
  goalsAgainst: 3,
  penWon: 0,
  penLost: 0,
  pts: 3,
  pointsDeducted: 0,
  carriedPts: 0,
  fairPlay: 0,
  rank: 1,
  ...over,
});

describe("积分榜 rankTrend 读取与响应", () => {
  it("readStageStandings 为每行挂 rankTrend：轮次升序、displayRound 取 MAX、无映射 null、无快照 []", async () => {
    const { db } = freshEnv();
    const out = await readStageStandings(db, 9);

    const row610 = findRow(out, 610);
    expect(row610.rankTrend).toEqual(TREND_610);
    expect(row610.rankTrend).toEqual([
      { round: 1, displayRound: 17, rank: 2, played: 1, pts: 0, goalDiff: -2 },
      { round: 2, displayRound: null, rank: 1, played: 2, pts: 3, goalDiff: 1 },
    ]);

    const row611 = findRow(out, 611);
    expect(row611.rankTrend).toEqual([
      { round: 1, displayRound: 17, rank: 1, played: 1, pts: 3, goalDiff: 2 },
    ]);

    for (const entryId of [612, 613, 614, 615]) {
      const row = findRow(out, entryId);
      expect(Array.isArray(row.rankTrend)).toBe(true);
      expect(row.rankTrend).toEqual([]);
    }

    for (const row of allRows(out)) {
      expect(Array.isArray(row.rankTrend)).toBe(true);
    }
  });

  it("公开与管理积分榜响应均返回 rankTrend", async () => {
    const { env } = freshEnv();

    const pubRes = await app.request("/api/public/tournaments/9/standings", {}, env);
    expect(pubRes.status).toBe(200);
    const pubBody = (await pubRes.json()) as { standings: StageStandingDTO[] };
    expect(findRow(pubBody.standings, 610).rankTrend).toEqual(TREND_610);
    expect(findRow(pubBody.standings, 612).rankTrend).toEqual([]);

    const adminRes = await app.request("/api/admin/tournaments/9/standings", { headers: AUTH }, env);
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as { standings: StageStandingDTO[] };
    expect(findRow(adminBody.standings, 610).rankTrend).toEqual(TREND_610);
    expect(findRow(adminBody.standings, 612).rankTrend).toEqual([]);
  });

  it("overlayNextOnStandingsBody 保留 rankTrend", async () => {
    const { db, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, walkover_side, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(900, 81, 1, 1, null, 610, 611, "pending", "", null);

    const body = JSON.stringify({
      standings: [
        {
          stageId: 81,
          kind: "group",
          name: "小组赛",
          sortOrder: 1,
          carry: null,
          groups: [
            {
              groupId: 900,
              name: "A 组",
              rows: [baseRow({ rankTrend: TREND_610 })],
            },
          ],
        },
      ],
    });

    const out = await overlayNextOnStandingsBody(db, 9, body);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!) as { standings: StageStandingDTO[] };
    const row = findRow(parsed.standings, 610);
    expect(row.rankTrend).toEqual(TREND_610);
    expect(row.nextOpponent).toEqual({ teamId: 11, teamName: "乙队", teamLogoUrl: null });
  });

  it("小组阶段每组返回 rankDomainMax=本组行数、rankTrendOverall=false（含 null 组）", async () => {
    const { db } = freshEnv();
    const out = await readStageStandings(db, 9);
    expect(out.map((s) => s.stageId)).toEqual([81]);
    const stage = out[0];
    const group900 = stage.groups.find((g) => g.groupId === 900);
    const group901 = stage.groups.find((g) => g.groupId === 901);
    const groupNull = stage.groups.find((g) => g.groupId === null);
    expect(group900).toBeTruthy();
    expect(group901).toBeTruthy();
    expect(groupNull).toBeTruthy();
    for (const g of [group900!, group901!, groupNull!]) {
      expect(g.rows).toHaveLength(2);
      expect(g.rankDomainMax).toBe(2);
      expect(g.rankTrendOverall).toBe(false);
    }
  });
});
