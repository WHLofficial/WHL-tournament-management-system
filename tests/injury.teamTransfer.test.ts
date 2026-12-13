// 伤停转会行级回归（spec 2026-12-06 §5）：真实 D1 夹具验证重算后的
// injury_miss 归属、current_team_id 同步、跨赛季守卫与 heal/unheal。
// Task 7 的转会同步/冻结用例继续加在这个文件里。
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import app from "../worker/index";
import type { Bindings } from "../worker/env";
import { runRosterSync } from "../worker/lib/clubRoster";
import {
  applyMigrations,
  createTestD1,
  createTestKV,
  insertPlayer,
  sqlAll,
  sqlGet,
} from "./d1";
import {
  freezeClosedSeasonInjuries,
  freezeSeasonEndInjuries,
  healInjury,
  recalcInjuryLifecycle,
  sweepInjuryLifecycle,
  unhealInjury,
} from "../worker/lib/injuryLifecycle";
import {
  recalcInjuriesForPlayers,
  recalcInjuriesForTournament,
} from "../worker/lib/injuryTriggers";
import { runInjuryRecalcJob } from "../worker/lib/injury-recalc";

afterEach(() => {
  vi.unstubAllGlobals();
});

const iso = "2026-01-01T00:00:00Z";
const NOW = "2026-12-05T08:00:00.000Z";

/**
 * 队 10 红（受伤队 A）、11 蓝（同赛季 B）、12 绿（同赛季 C）、13 黄（未报名赛季 9）。
 * 窗口 [1, 2]：803/807（A 的 w1d2）、804/806（B 的 w1d3）在窗口内，805（w1d5）在窗口外。
 */
function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);
  const insertTeam = sqlite.prepare(
    "INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)",
  );
  insertTeam.run(10, "红队", iso);
  insertTeam.run(11, "蓝队", iso);
  insertTeam.run(12, "绿队", iso);
  insertTeam.run(13, "黄队", iso);
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "张三" });
  insertPlayer(sqlite, { id: 101, teamId: 11, name: "李四" });
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)",
    )
    .run();
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)")
    .run();
  const insertEntry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)",
  );
  insertEntry.run(500, 10, 1);
  insertEntry.run(501, 11, 2);
  insertEntry.run(502, 12, 3);
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
  sqlite
    .prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 7, 'league', 1, NULL, 1, 1, 7)",
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (70, 1, 0, 400, 1)",
    )
    .run();

  const insertMatch = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id,
                        score_home, score_away, status, kickoff_week, kickoff_day, finished_at)
     VALUES (?, 70, 1, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  );
  // 受伤场（事件 900 挂在这里）。
  insertMatch.run(800, 1, 500, 501, 3, 1, "finished", 1, iso);
  insertMatch.run(803, 2, 500, 502, null, null, "pending", 2, null);
  insertMatch.run(807, 3, 500, 502, 2, 0, "finished", 2, iso);
  insertMatch.run(804, 4, 501, 502, null, null, "pending", 3, null);
  insertMatch.run(806, 5, 501, 502, 1, 0, "finished", 3, iso);
  insertMatch.run(805, 6, 500, 501, null, null, "pending", 5, null);

  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)",
    )
    .run();
  // D = 0、N = 2 → 窗口 [1, 2]、R = 3。
  sqlite
    .prepare(
      "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand) VALUES (1, 10, 100, 900, '踝关节扭伤', 2, 3, 9, 1)",
    )
    .run();
  const insertMiss = sqlite.prepare(
    "INSERT INTO injury_miss (injury_id, match_id, source, team_id) VALUES (1, ?, ?, ?)",
  );
  insertMiss.run(803, "auto", 10);
  insertMiss.run(807, "auto", 10);
  insertMiss.run(805, "manual", 10);

  return { sqlite, db: createTestD1(sqlite) };
}

/** 关掉球员 100 在队 10 的开放窗口，并在新队开一条。 */
function transferTo(sqlite: DatabaseSync, teamId: number, at = "2026-11-01T00:00:00.000Z") {
  sqlite
    .prepare("UPDATE player_team_history SET left_at = ? WHERE player_id = 100 AND left_at IS NULL")
    .run(at);
  sqlite
    .prepare(
      "INSERT INTO player_team_history (player_id, team_id, joined_at, source) VALUES (100, ?, ?, 'transfer')",
    )
    .run(teamId, at);
}

interface MissRow {
  match_id: number;
  source: string;
  team_id: number | null;
  status: string;
}

function missRows(sqlite: DatabaseSync): MissRow[] {
  return sqlAll<MissRow>(
    sqlite,
    `SELECT im.match_id, im.source, im.team_id, m.status
       FROM injury_miss im JOIN match m ON m.id = im.match_id
      WHERE im.injury_id = 1
      ORDER BY im.match_id`,
  );
}

interface InjuryRow {
  current_team_id: number | null;
  season_end_team_id: number | null;
  last_recalc_at: string | null;
}

function injuryRow(sqlite: DatabaseSync): InjuryRow {
  return sqlGet<InjuryRow>(
    sqlite,
    "SELECT current_team_id, season_end_team_id, last_recalc_at FROM injury WHERE id = 1",
  )!;
}

const INITIAL_ROWS: MissRow[] = [
  { match_id: 803, source: "auto", team_id: 10, status: "pending" },
  { match_id: 805, source: "manual", team_id: 10, status: "pending" },
  { match_id: 807, source: "auto", team_id: 10, status: "finished" },
];

describe("伤停登记转会后的行级结果", () => {
  it("同赛季转会：旧队 pending 自动行删除，新队 pending 补行，手动/已完赛行保留", async () => {
    const { sqlite, db } = fixture();
    transferTo(sqlite, 11);

    const result = await recalcInjuryLifecycle(db, 1, "manual", NOW);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.added).toEqual([804]);
      expect(result.removed).toEqual([803]);
    }
    expect(missRows(sqlite)).toEqual([
      { match_id: 804, source: "auto", team_id: 11, status: "pending" },
      { match_id: 805, source: "manual", team_id: 10, status: "pending" },
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
    ]);
    expect(injuryRow(sqlite).current_team_id).toBe(11);
  });

  it("转会到未报名本赛季的队：team_season_mismatch，零写入并告警", async () => {
    const { sqlite, db } = fixture();
    transferTo(sqlite, 13);
    const before = injuryRow(sqlite);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await recalcInjuryLifecycle(db, 1, "manual", NOW);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("team_season_mismatch");
      expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
      expect(injuryRow(sqlite)).toEqual(before);
      expect(warn).toHaveBeenCalledWith("injury_team_season_mismatch", {
        injuryId: 1,
        from: 10,
        to: 13,
        seasonId: 9,
      });

      const dry = await recalcInjuryLifecycle(db, 1, "manual", NOW, { dryRun: true });
      expect(dry.ok).toBe(false);
      if (!dry.ok) expect(dry.code).toBe("team_season_mismatch");
      expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    { label: "列已有旧队", initial: 10 as number | null },
    { label: "列为空", initial: null },
  ])("只改履历不落列（$label）：sweep 解析开放窗口并同步 current_team_id", async ({ initial }) => {
    const { sqlite, db } = fixture();
    sqlite.prepare("UPDATE injury SET current_team_id = ? WHERE id = 1").run(initial);
    transferTo(sqlite, 11);

    const result = await sweepInjuryLifecycle(db, NOW, { limit: 80 });

    expect(result.recalculated).toBe(1);
    expect(injuryRow(sqlite).current_team_id).toBe(11);
    expect(missRows(sqlite)).toEqual([
      { match_id: 804, source: "auto", team_id: 11, status: "pending" },
      { match_id: 805, source: "manual", team_id: 10, status: "pending" },
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
    ]);
  });

  it("已冻结：不实时解析开放窗口，旧队缺阵行原样保留", async () => {
    const { sqlite, db } = fixture();
    sqlite
      .prepare("UPDATE injury SET season_end_team_id = 10, current_team_id = 10 WHERE id = 1")
      .run();
    transferTo(sqlite, 11);

    const result = await recalcInjuryLifecycle(db, 1, "player_transfer", NOW);

    expect(result.ok).toBe(true);
    expect(injuryRow(sqlite)).toMatchObject({
      current_team_id: 10,
      season_end_team_id: 10,
    });
    expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
  });

  it("同一场比赛两队都在：保留的旧队 pending 行归属改为有效队", async () => {
    const { sqlite, db } = fixture();
    // 501 vs 500：转会后的队 11 与受伤队 10 都在这场里。
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (808, 70, 1, 7, 501, 500, 'pending', 1, 2)",
      )
      .run();
    sqlite
      .prepare("INSERT INTO injury_miss (injury_id, match_id, source, team_id) VALUES (1, 808, 'auto', 10)")
      .run();
    transferTo(sqlite, 11);

    const result = await recalcInjuryLifecycle(db, 1, "player_transfer", NOW);

    expect(result.ok).toBe(true);
    expect(missRows(sqlite)).toEqual([
      { match_id: 804, source: "auto", team_id: 11, status: "pending" },
      { match_id: 805, source: "manual", team_id: 10, status: "pending" },
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
      { match_id: 808, source: "auto", team_id: 11, status: "pending" },
    ]);
  });

  it("heal → unheal：auto 行恢复到有效队，manual 行恢复受伤队", async () => {
    const { sqlite, db } = fixture();
    transferTo(sqlite, 11);
    expect((await recalcInjuryLifecycle(db, 1, "manual", NOW)).ok).toBe(true);

    const heal = await healInjury(db, 1, NOW);
    expect(heal.ok).toBe(true);
    if (heal.ok) expect(heal.voidedMatchIds).toEqual([804, 805]);
    expect(missRows(sqlite)).toEqual([
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
    ]);

    const unheal = await unhealInjury(db, 1, NOW);
    expect(unheal.ok).toBe(true);
    expect(missRows(sqlite)).toEqual([
      { match_id: 804, source: "auto", team_id: 11, status: "pending" },
      { match_id: 805, source: "manual", team_id: 10, status: "pending" },
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
    ]);
  });

  it("转会后先补记（insertOnly）：只补已完赛行，不改旧队 pending 行归属", async () => {
    const { sqlite, db } = fixture();
    transferTo(sqlite, 11);

    const result = await recalcInjuryLifecycle(db, 1, "backfill_matches", NOW, {
      includeFinished: true,
      insertOnly: true,
    });

    expect(result.ok).toBe(true);
    // 806 是队 11 窗口内的已完赛比赛，补记新增；803 是队 10 的旧 pending 行，
    // 补记不删也不应改挂到队 11（队 11 没参加 803 这场）。
    expect(missRows(sqlite)).toEqual([
      { match_id: 803, source: "auto", team_id: 10, status: "pending" },
      { match_id: 805, source: "manual", team_id: 10, status: "pending" },
      { match_id: 806, source: "auto", team_id: 11, status: "finished" },
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
    ]);
    expect(injuryRow(sqlite).current_team_id).toBe(11);
  });
});

// ---------------------------------------------------------------------------
// Task 7（计划 2026-12-06「转会同步触发与赛季末冻结」）：
// 名册同步钩子、单次触发上限、赛季末冻结、cron 兜底与归档触发。
// ---------------------------------------------------------------------------

/** 带 KV 会话与 CLUB_API_BASE 的 env；fetch 固定回一个名册快照。 */
function syncEnv(sqlite: DatabaseSync, squads: unknown[]): Bindings {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(JSON.stringify({ squads }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  return {
    DB: createTestD1(sqlite),
    KV: createTestKV(
      new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]]),
    ) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
    CLUB_API_BASE: "https://club.example.com",
  } as unknown as Bindings;
}

function squad(clubId: number, players: { id: number; name: string }[]) {
  return {
    clubId,
    clubName: `俱乐部 ${clubId}`,
    players: players.map((p) => ({ fcId: p.id, name: p.name, number: "9" })),
  };
}

/** 同步只入队 scan：像 JobRunnerDO 一样把 pending 的 injury-recalc 逐个跑掉（scan → chunk）。 */
async function drainInjuryScans(env: Bindings, sqlite: DatabaseSync): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    const job = sqlGet<{ id: number; payload: string }>(
      sqlite,
      "SELECT id, payload FROM background_job WHERE kind = 'injury-recalc' AND status = 'pending' ORDER BY id LIMIT 1",
    );
    if (!job) return;
    sqlite.prepare("UPDATE background_job SET status = 'done' WHERE id = ?").run(job.id);
    await runInjuryRecalcJob(env, job.payload);
  }
  throw new Error("伤停扫描未收敛");
}

/**
 * 再挂一条登记（默认手动模式）：伤病事件固定挂在 807（entry 500 / 球员 100）。
 * missMatchId 传 null 表示不写缺阵行。
 */
function addManualInjury(
  sqlite: DatabaseSync,
  opts: {
    id?: number;
    eventId?: number;
    autoExpand?: 0 | 1;
    healedAt?: string | null;
    healedSource?: "auto" | "manual" | null;
    currentTeamId?: number | null;
    outDays?: number | null;
    returnDay?: number | null;
    missMatchId?: number | null;
    missSource?: "auto" | "manual";
  } = {},
) {
  const id = opts.id ?? 2;
  const eventId = opts.eventId ?? 901;
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, 807, 500, 100, 'injury_minor', 20, 1)",
    )
    .run(eventId);
  sqlite
    .prepare(
      `INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day,
                           calendar_season_id, auto_expand, healed_at, healed_source, current_team_id)
       VALUES (?, 10, 100, ?, '膝伤', ?, ?, 9, ?, ?, ?, ?)`,
    )
    .run(
      id,
      eventId,
      opts.outDays ?? null,
      opts.returnDay ?? null,
      opts.autoExpand ?? 0,
      opts.healedAt ?? null,
      opts.healedSource ?? null,
      opts.currentTeamId ?? null,
    );
  if (opts.missMatchId !== null) {
    sqlite
      .prepare(
        "INSERT INTO injury_miss (injury_id, match_id, source, team_id) VALUES (?, ?, ?, 10)",
      )
      .run(id, opts.missMatchId ?? 807, opts.missSource ?? "manual");
  }
}

/** 关闭赛季 9 的联赛：全部比赛完赛 + 赛事归档（球队时钟判定赛季关闭的两个条件）。 */
function closeSeason(sqlite: DatabaseSync) {
  sqlite
    .prepare(
      `UPDATE match SET status = 'finished',
              score_home = COALESCE(score_home, 0),
              score_away = COALESCE(score_away, 0),
              finished_at = COALESCE(finished_at, ?)
        WHERE stage_id = 70`,
    )
    .run(iso);
  sqlite.prepare("UPDATE tournament SET status = 'archived' WHERE id = 7").run();
}

/** 冻结场景底座：自动登记 + 手动登记 + 手动伤愈登记（都属队 10 / 赛季 9），赛季已关闭。 */
function freezeFixture() {
  const { sqlite, db } = fixture();
  sqlite.prepare("UPDATE team SET logo_key = 'team/10.png' WHERE id = 10").run();
  sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
  addManualInjury(sqlite, {
    id: 2,
    eventId: 901,
    autoExpand: 0,
    currentTeamId: 10,
  });
  addManualInjury(sqlite, {
    id: 3,
    eventId: 902,
    autoExpand: 1,
    healedAt: NOW,
    healedSource: "manual",
    currentTeamId: 10,
    outDays: 2,
    returnDay: 3,
    missMatchId: null,
  });
  closeSeason(sqlite);
  return { sqlite, db };
}

interface FrozenRow {
  id: number;
  season_end_team_id: number | null;
  season_end_team_name_snapshot: string | null;
  season_end_team_logo_key_snapshot: string | null;
}

const frozenRows = (sqlite: DatabaseSync) =>
  sqlAll<FrozenRow>(
    sqlite,
    `SELECT id, season_end_team_id, season_end_team_name_snapshot,
            season_end_team_logo_key_snapshot
       FROM injury ORDER BY id`,
  );

describe("Task 7：名册同步触发伤停归属跟随", () => {
  it("A→B 同步：current_team_id 立即跟随，缺阵行等扫描落地后换到新队", async () => {
    const { sqlite } = fixture();
    const env = syncEnv(sqlite, [squad(11, [{ id: 100, name: "张三" }])]);

    const out = await runRosterSync(env);

    expect(out.ok).toBe(true);
    expect(out.touchedPlayerIds).toContain(100);
    expect(injuryRow(sqlite).current_team_id).toBe(11);
    // 请求路径不再内联重算：缺阵行仍是旧归属，等待 players scope 扫描。
    expect(missRows(sqlite)).toEqual(INITIAL_ROWS);

    await drainInjuryScans(env, sqlite);
    expect(missRows(sqlite)).toEqual([
      { match_id: 804, source: "auto", team_id: 11, status: "pending" },
      { match_id: 805, source: "manual", team_id: 10, status: "pending" },
      { match_id: 807, source: "auto", team_id: 10, status: "finished" },
    ]);
  });

  it("A→B→离队：current_team_id 停在 11，缺阵行不动，记 current_team_missing", async () => {
    const { sqlite } = fixture();
    const env = syncEnv(sqlite, [squad(11, [{ id: 100, name: "张三" }])]);
    await runRosterSync(env);
    await drainInjuryScans(env, sqlite);
    expect(injuryRow(sqlite).current_team_id).toBe(11);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await runRosterSync(
        syncEnv(sqlite, [squad(11, [{ id: 101, name: "李四" }])]),
      );
      expect(out.ok).toBe(true);
      expect(injuryRow(sqlite).current_team_id).toBe(11);
      expect(missRows(sqlite)).toEqual([
        { match_id: 804, source: "auto", team_id: 11, status: "pending" },
        { match_id: 805, source: "manual", team_id: 10, status: "pending" },
        { match_id: 807, source: "auto", team_id: 10, status: "finished" },
      ]);
      expect(warn).toHaveBeenCalledWith("current_team_missing", {
        playerIds: [100],
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("手动同步 dryRun：伤停列、缺阵行与履历都不改", async () => {
    const { sqlite } = fixture();
    const env = syncEnv(sqlite, [squad(11, [{ id: 100, name: "张三" }])]);

    const res = await app.request(
      "/api/admin/sync-rosters?dryRun=1",
      { method: "POST", headers: { Cookie: "whl_session=tok-admin" } },
      env,
    );

    expect(res.status).toBe(200);
    const body = await res.json<{ dryRun: boolean; teamMoved: number }>();
    expect(body).toMatchObject({ dryRun: true, teamMoved: 1 });
    expect(injuryRow(sqlite).current_team_id).toBeNull();
    expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
    expect(
      sqlGet(sqlite, "SELECT team_id FROM player_team_history WHERE player_id = 100 AND left_at IS NULL"),
    ).toEqual({ team_id: 10 });
  });

  it("钩子抛错：同步照常 200，只记 injury_transfer_scan_failed", async () => {
    const { sqlite } = fixture();
    const inner = createTestD1(sqlite);
    const env = {
      ...syncEnv(sqlite, [squad(11, [{ id: 100, name: "张三" }, { id: 101, name: "李四" }])]),
      DB: {
        prepare(sql: string) {
          // 让 updateInjuryCurrentTeam 的第一步查询失败；名册同步自身的 SQL 不受影响。
          if (
            sql.trimStart().startsWith("SELECT") &&
            sql.includes("FROM injury") &&
            sql.includes("season_end_team_id IS NULL")
          ) {
            throw new Error("boom");
          }
          return inner.prepare(sql);
        },
        batch: (stmts: D1PreparedStatement[]) => inner.batch(stmts),
      } as unknown as D1Database,
    } as Bindings;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await app.request(
        "/api/admin/sync-rosters",
        { method: "POST", headers: { Cookie: "whl_session=tok-admin" } },
        env,
      );
      expect(res.status).toBe(200);
      expect(warn).toHaveBeenCalledWith("injury_transfer_scan_failed", {
        players: 2,
        error: "boom",
      });
      expect(injuryRow(sqlite).current_team_id).toBeNull();
      expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
    } finally {
      warn.mockRestore();
    }
  });

  it("单次触发上限 50：60 条自动登记报 injuries=60、deferred=10，手动登记不参与", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    for (let id = 2; id <= 60; id += 1) {
      addManualInjury(sqlite, {
        id,
        eventId: 900 + id,
        autoExpand: 1,
        currentTeamId: 10,
        outDays: 2,
        returnDay: 3,
        missMatchId: null,
      });
    }
    addManualInjury(sqlite, {
      id: 70,
      eventId: 970,
      autoExpand: 0,
      currentTeamId: 10,
      missMatchId: null,
    });

    const res = await recalcInjuriesForPlayers(db, [100], "player_transfer", {
      budgetMs: Number.POSITIVE_INFINITY,
    });

    expect(res).toMatchObject({
      injuries: 60,
      processed: 50,
      failed: 0,
      deferred: 10,
    });
  });

  it("手动登记：current_team_id 跟随转会，手动缺阵行仍挂受伤队", async () => {
    const { sqlite } = fixture();
    addManualInjury(sqlite, {
      id: 2,
      eventId: 901,
      autoExpand: 0,
      currentTeamId: 10,
    });

    const out = await runRosterSync(
      syncEnv(sqlite, [squad(11, [{ id: 100, name: "张三" }])]),
    );

    expect(out.ok).toBe(true);
    expect(
      sqlGet(sqlite, "SELECT current_team_id, season_end_team_id FROM injury WHERE id = 2"),
    ).toEqual({ current_team_id: 11, season_end_team_id: null });
    expect(
      sqlGet(sqlite, "SELECT team_id FROM injury_miss WHERE injury_id = 2"),
    ).toEqual({ team_id: 10 });
  });
});

describe("Task 7：赛季末冻结与 cron 兜底", () => {
  it("赛季未关闭不冻结：有 pending 比赛或赛事仍在进行时 season_end_* 保持空", async () => {
    const { sqlite, db } = fixture();
    addManualInjury(sqlite, {
      id: 2,
      eventId: 901,
      autoExpand: 0,
      currentTeamId: 10,
    });
    addManualInjury(sqlite, {
      id: 3,
      eventId: 902,
      autoExpand: 1,
      healedAt: NOW,
      healedSource: "manual",
      currentTeamId: 10,
      outDays: 2,
      returnDay: 3,
      missMatchId: null,
    });

    expect(
      await freezeSeasonEndInjuries(db, [{ teamId: 10, seasonId: 9 }]),
    ).toBe(0);
    expect(await freezeClosedSeasonInjuries(db)).toBe(0);
    expect(frozenRows(sqlite).map((r) => r.season_end_team_id)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("赛季关闭：手动登记与手动伤愈一并冻结快照，重复调用 0 变更", async () => {
    const { sqlite, db } = freezeFixture();

    expect(
      await freezeSeasonEndInjuries(db, [{ teamId: 10, seasonId: 9 }]),
    ).toBe(3);
    expect(frozenRows(sqlite)).toEqual([
      {
        id: 1,
        season_end_team_id: 10,
        season_end_team_name_snapshot: "红队",
        season_end_team_logo_key_snapshot: "team/10.png",
      },
      {
        id: 2,
        season_end_team_id: 10,
        season_end_team_name_snapshot: "红队",
        season_end_team_logo_key_snapshot: "team/10.png",
      },
      {
        id: 3,
        season_end_team_id: 10,
        season_end_team_name_snapshot: "红队",
        season_end_team_logo_key_snapshot: "team/10.png",
      },
    ]);
    expect(
      await freezeSeasonEndInjuries(db, [{ teamId: 10, seasonId: 9 }]),
    ).toBe(0);
  });

  it("冻结后转会：season_end_* 与 current_team_id 都不跟随", async () => {
    const { sqlite, db } = freezeFixture();
    await freezeSeasonEndInjuries(db, [{ teamId: 10, seasonId: 9 }]);

    // 冻结之后再走一次名册同步，让球员 100 真的换到队 11。
    const out = await runRosterSync(
      syncEnv(sqlite, [squad(11, [{ id: 100, name: "张三" }])]),
    );

    expect(out.ok).toBe(true);
    expect(out.summary?.teamMoved).toBe(1);
    expect(
      sqlGet(sqlite, "SELECT current_team_id, season_end_team_id FROM injury WHERE id = 1"),
    ).toEqual({ current_team_id: 10, season_end_team_id: 10 });
  });

  it("冻结后改名换徽：GET /api/admin/injuries 仍用赛季末快照展示", async () => {
    const { sqlite, db } = freezeFixture();
    await freezeSeasonEndInjuries(db, [{ teamId: 10, seasonId: 9 }]);
    sqlite
      .prepare("UPDATE team SET name = '红队改名', logo_key = 'team/10-new.png' WHERE id = 10")
      .run();
    const env = syncEnv(sqlite, []);

    const res = await app.request(
      "/api/admin/injuries",
      { headers: { Cookie: "whl_session=tok-admin" } },
      env,
    );

    expect(res.status).toBe(200);
    const body = await res.json<{
      injuries: {
        id: number;
        displayTeamId: number;
        displayTeamName: string;
        displayTeamLogoUrl?: string | null;
      }[];
    }>();
    expect(body.injuries.find((row) => row.id === 1)).toMatchObject({
      displayTeamId: 10,
      displayTeamName: "红队",
      displayTeamLogoUrl: "/api/media/team/10.png",
    });
  });

  it("赛事归档触发：先冻结展示队快照，再重算自动登记", async () => {
    const { sqlite, db } = freezeFixture();

    const res = await recalcInjuriesForTournament(db, 7, "tournament_archive", {
      budgetMs: Number.POSITIVE_INFINITY,
    });

    expect(res.failed).toBe(0);
    expect(frozenRows(sqlite).map((r) => r.season_end_team_id)).toEqual([
      10,
      10,
      10,
    ]);
    expect(
      sqlGet(sqlite, "SELECT season_end_team_name_snapshot FROM injury WHERE id = 1"),
    ).toEqual({ season_end_team_name_snapshot: "红队" });
  });

  it("cron 兜底顺序：先冻结已关闭赛季再 sweep，遗留形态冻结在受伤队", async () => {
    const { sqlite, db } = fixture();
    // 遗留形态：伤停列停在受伤队，履历已换到 11，赛季随后关闭。
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    transferTo(sqlite, 11);
    closeSeason(sqlite);

    expect(await freezeClosedSeasonInjuries(db)).toBe(1);
    const sweep = await sweepInjuryLifecycle(db, NOW, { limit: 80 });

    expect(sweep.recalculated).toBe(1);
    expect(
      sqlGet(sqlite, "SELECT current_team_id, season_end_team_id FROM injury WHERE id = 1"),
    ).toEqual({ current_team_id: 10, season_end_team_id: 10 });

    // 展示队仍是受伤队（season_end 优先于球员现在的开放窗口）。
    const listRes = await app.request(
      "/api/admin/injuries",
      { headers: { Cookie: "whl_session=tok-admin" } },
      syncEnv(sqlite, []),
    );
    const listBody = await listRes.json<{
      injuries: { id: number; displayTeamId: number }[];
    }>();
    expect(listBody.injuries.find((row) => row.id === 1)?.displayTeamId).toBe(10);

    // 冻结先于扫描入队（冻结决定展示队，扫描后跑就晚了）：cron 拆成 cron-task 后，
    // sweep 入队落在 freeze 任务的 finally 里——冻结失败也要入队。
    const src = readFileSync(
      new URL("../worker/lib/cron-task-runner.ts", import.meta.url),
      "utf8",
    );
    const freezeCall = src.indexOf("await freezeClosedSeasonInjuries(db)");
    const finallyCall = src.indexOf("await runFreezeFinally(env)");
    const sweepCall = src.indexOf("await enqueueInjuryRecalcScan(env,");
    expect(freezeCall).toBeGreaterThanOrEqual(0);
    expect(finallyCall).toBeGreaterThan(freezeCall);
    expect(sweepCall).toBeGreaterThan(finallyCall);
    const finallyHelper = src.slice(src.indexOf("async function runFreezeFinally"));
    expect(finallyHelper).toContain("await enqueueInjuryRecalcScan(env,");
    expect(finallyHelper).toContain('scope: "sweep"');

    // 协调器不再直接跑冻结或入队扫描：这两件事只归 cron-task 执行器。
    const coordinator = readFileSync(new URL("../worker/lib/cron-jobs.ts", import.meta.url), "utf8");
    expect(coordinator).not.toContain("freezeClosedSeasonInjuries");
    expect(coordinator).not.toContain("enqueueInjuryRecalcScan");
  });

  it("同步到未报名本赛季的队：自动与手动登记都被守卫拦住，缺阵行零改动", async () => {
    const { sqlite } = fixture();
    addManualInjury(sqlite, {
      id: 2,
      eventId: 901,
      autoExpand: 0,
      currentTeamId: 10,
    });
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await runRosterSync(
        syncEnv(sqlite, [squad(13, [{ id: 100, name: "张三" }])]),
      );

      expect(out.ok).toBe(true);
      expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
      expect(
        sqlGet(sqlite, "SELECT current_team_id FROM injury WHERE id = 1"),
      ).toEqual({ current_team_id: 10 });
      expect(
        sqlGet(sqlite, "SELECT current_team_id FROM injury WHERE id = 2"),
      ).toEqual({ current_team_id: 10 });
      expect(warn).toHaveBeenCalledWith("injury_team_season_mismatch", {
        injuryId: 1,
        from: 10,
        to: 13,
        seasonId: 9,
      });
      expect(warn).toHaveBeenCalledWith("injury_team_season_mismatch", {
        injuryId: 2,
        from: 10,
        to: 13,
        seasonId: 9,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("cron 对账（a）：开放窗口到 11 时只改 current_team_id，手动缺阵行不动", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    addManualInjury(sqlite, {
      id: 2,
      eventId: 901,
      autoExpand: 0,
      currentTeamId: 10,
    });
    transferTo(sqlite, 11);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await freezeClosedSeasonInjuries(db)).toBe(0);

      expect(
        sqlAll(
          sqlite,
          "SELECT id, current_team_id, season_end_team_id FROM injury ORDER BY id",
        ),
      ).toEqual([
        { id: 1, current_team_id: 11, season_end_team_id: null },
        { id: 2, current_team_id: 11, season_end_team_id: null },
      ]);
      expect(
        sqlGet(sqlite, "SELECT team_id FROM injury_miss WHERE injury_id = 2"),
      ).toEqual({ team_id: 10 });
      expect(log).toHaveBeenCalledWith("injury_current_team_reconcile", {
        players: 1,
        changed: 2,
        blocked: 0,
        missing: 0,
      });
    } finally {
      log.mockRestore();
    }
  });

  it("cron 对账（b）：开放窗口到未报名队时列不动，blocked 计数并逐条告警", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    addManualInjury(sqlite, {
      id: 2,
      eventId: 901,
      autoExpand: 0,
      currentTeamId: 10,
    });
    transferTo(sqlite, 13);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await freezeClosedSeasonInjuries(db)).toBe(0);

      expect(
        sqlAll(sqlite, "SELECT current_team_id FROM injury ORDER BY id").map(
          (row) => row.current_team_id,
        ),
      ).toEqual([10, 10]);
      expect(warn).toHaveBeenCalledWith("injury_team_season_mismatch", {
        injuryId: 1,
        from: 10,
        to: 13,
        seasonId: 9,
      });
      expect(warn).toHaveBeenCalledWith("injury_team_season_mismatch", {
        injuryId: 2,
        from: 10,
        to: 13,
        seasonId: 9,
      });
      expect(log).toHaveBeenCalledWith("injury_current_team_reconcile", {
        players: 1,
        changed: 0,
        blocked: 2,
        missing: 0,
      });
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("cron 对账（c）：赛季已关闭时冻结到展示队，不跟冬窗开放窗口走", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    addManualInjury(sqlite, {
      id: 2,
      eventId: 901,
      autoExpand: 0,
      currentTeamId: 10,
    });
    transferTo(sqlite, 11);
    closeSeason(sqlite);

    expect(await freezeClosedSeasonInjuries(db)).toBe(2);

    expect(
      sqlAll(
        sqlite,
        "SELECT id, current_team_id, season_end_team_id FROM injury ORDER BY id",
      ),
    ).toEqual([
      { id: 1, current_team_id: 10, season_end_team_id: 10 },
      { id: 2, current_team_id: 10, season_end_team_id: 10 },
    ]);
  });

  it("cron 对账（d）：开放窗口关闭后列不变，不逐人告警，只记一条汇总", async () => {
    const { sqlite, db } = fixture();
    sqlite.prepare("UPDATE injury SET current_team_id = 10 WHERE id = 1").run();
    transferTo(sqlite, 11);
    expect(await freezeClosedSeasonInjuries(db)).toBe(0);
    expect(injuryRow(sqlite).current_team_id).toBe(11);

    // 球员彻底离队：开放窗口关掉，不再有「当前队」。
    sqlite
      .prepare(
        "UPDATE player_team_history SET left_at = ? WHERE player_id = 100 AND left_at IS NULL",
      )
      .run("2026-12-01T00:00:00.000Z");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await freezeClosedSeasonInjuries(db)).toBe(0);

      expect(injuryRow(sqlite)).toMatchObject({
        current_team_id: 11,
        season_end_team_id: null,
      });
      expect(
        warn.mock.calls.filter((args) => args[0] === "current_team_missing"),
      ).toHaveLength(0);
      expect(log).toHaveBeenCalledWith("injury_current_team_reconcile", {
        players: 1,
        changed: 0,
        blocked: 0,
        missing: 1,
      });
      expect(missRows(sqlite)).toEqual(INITIAL_ROWS);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
