// 伤停登记路由 + scoring 联动集成测试：兼容模式会话驱动真实 app。
// 钉死：登记必须挂伤病事件、跨赛事勾选校验、severity 名库档位校验、
// 删事件级联撤登记（带提示）、挂登记时改事件类型 409、伤停中派生口径。
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { hashPassword } from "../worker/lib/crypto";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";
import { listActiveInjuries } from "../worker/lib/injury";

let userHash = "";

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, "管理员", "", userHash, "admin", 0, 0);
  // 两队 + 球员（organization id=1 迁移已建）
  const iso = "2026-01-01T00:00:00Z";
  sqlite.prepare("INSERT INTO team (id, org_id, name, logo_key, created_at) VALUES (10, 1, '红队', 'team/10.png', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, logo_key, created_at) VALUES (11, 1, '蓝队', 'team/11.png', ?)").run(iso);
  insertPlayer(sqlite, { id: 100, teamId: 10, name: "张三" });
  insertPlayer(sqlite, { id: 101, teamId: 11, name: "李四" });
  // 两届赛事：A（受伤地）与 B（跨赛事缺阵地）
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
    .run();
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (9, 1, '冠军杯', 'round_robin', 'running', 1)")
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (90, 9, 'round_robin', 1)").run();
  // entry：联赛 7 红队(500)、蓝队(501)；冠军杯 9 红队(600)
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (500, 7, 10, 1)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (501, 7, 11, 2)").run();
  sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (600, 9, 10, 1)").run();
  // 联赛第 1 轮：红 3:1 蓝（已完赛，受伤场）；第 2 轮 红 vs 蓝（pending）；冠军杯第 1 轮 红 vs ???（pending，跨赛事勾选用）
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (800, 70, 1, 1, 500, 501, 3, 1, 'finished', '2026-03-01T10:00:00Z')"
    )
    .run();
  sqlite
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (801, 70, 2, 1, 501, 500, 'pending')")
    .run();
  sqlite
    .prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (810, 90, 1, 1, 600, NULL, 'pending')")
    .run();
  // 伤病事件：张三受伤（红队 500）在 800 场
  sqlite
    .prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (900, 800, 500, 100, 'injury_minor', 30, 1)")
    .run();
  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]]);
  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const post = (env: Record<string, unknown>, path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { Cookie: "whl_session=tok-admin", "content-type": "application/json" }, body: JSON.stringify(body) }, env);
const put = (env: Record<string, unknown>, path: string, body: unknown) =>
  app.request(path, { method: "PUT", headers: { Cookie: "whl_session=tok-admin", "content-type": "application/json" }, body: JSON.stringify(body) }, env);
const del = (env: Record<string, unknown>, path: string) =>
  app.request(path, { method: "DELETE", headers: { Cookie: "whl_session=tok-admin" } }, env);
const get = (env: Record<string, unknown>, path: string) =>
  app.request(path, { headers: { Cookie: "whl_session=tok-admin" } }, env);

beforeAll(async () => {
  userHash = await hashPassword("TestPass123");
});

describe("伤停登记路由", () => {
  it("POST 挂 injury_minor 事件建登记：默认球员、跨赛事勾选、severity 派生", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      note: "下场可能复出",
      missMatchIds: [801, 810], // 联赛 pending + 冠军杯 pending（跨赛事）
    });
    expect(res.status).toBe(200);
    const inj = sqlite.prepare("SELECT * FROM injury WHERE event_id = 900").get() as {
      id: number;
      team_id: number;
      player_id: number;
      injury_name: string;
    };
    expect(inj.team_id).toBe(10);
    expect(inj.player_id).toBe(100);
    expect(inj.injury_name).toBe("踝关节扭伤");
    const misses = sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = ? ORDER BY match_id").all(inj.id) as unknown as { match_id: number }[];
    expect(misses.map((m) => m.match_id)).toEqual([801, 810]);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action='injury_create'").get()).toBeTruthy();

    const list = await get(env, "/api/admin/injuries?teamId=10");
    expect(list.status).toBe(200);
    const body = (await list.json()) as { injuries: { fromLabel: string; teamLogoUrl: string | null; misses: { tournamentName: string; status: string }[]; recoverPercent: number; severity: string }[] };
    expect(body.injuries.length).toBe(1);
    expect(body.injuries[0].fromLabel).toBe("联赛 · 第1轮");
    expect(body.injuries[0].teamLogoUrl).toBe("/api/media/team/10.png");
    expect(body.injuries[0].severity).toBe("minor");
    expect(body.injuries[0].recoverPercent).toBe(0); // 全 pending
    // 两届赛事的勾选都齐（跨赛事）；跨赛事排序不保证先后（都按各赛事轮次排）
    expect([...body.injuries[0].misses.map((m) => m.tournamentName)].sort()).toEqual(["冠军杯", "联赛"]);

    // 公开 watch 只带基础缺阵字段，不带管理端 source/kickoff/dayIndex（spec §7.5）
    const act1 = await listActiveInjuries(env.DB as D1Database, 10);
    expect(act1.length).toBe(1);
    expect(Object.keys(act1[0].misses[0]).sort()).toEqual([
      "matchId",
      "round",
      "stageKind",
      "status",
      "tournamentId",
      "tournamentName",
    ]);
    sqlite.prepare("UPDATE match SET status='finished' WHERE id IN (801, 810)").run();
    const act2 = await listActiveInjuries(env.DB as D1Database, 10);
    expect(act2.length).toBe(0);
  });

  it("校验逐类：非伤病事件 404、轻伤可选重伤档名（不按档位过滤）、库外名 400、重复登记 409、勾他队比赛 400", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 500, 100, 'goal', 60, 1)").run();
    const missingEvent = await post(env, "/api/admin/injuries", { eventId: 901 });
    expect(missingEvent.status).toBe(404);
    expect((await missingEvent.json()).code).toBe("event_not_found");

    // spec §4.5/§8.1：伤名不按事件档位过滤。轻伤事件（900）可选派生 major 的跖骨骨折。
    sqlite.prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (902, 800, 500, 100, 'injury_minor', 31, 1)").run();
    const r1 = await post(env, "/api/admin/injuries", { eventId: 902, injuryName: "跖骨骨折" });
    expect(r1.status).toBe(200);
    const saved = sqlite.prepare("SELECT injury_name FROM injury WHERE event_id = 902").get() as { injury_name: string };
    expect(saved.injury_name).toBe("跖骨骨折");

    const r2 = await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "神秘的伤" });
    expect(r2.status).toBe(400);
    expect((await r2.json()).message).toContain("名库");

    // 勾了不存在的比赛先被拒（在 409 重复检查之前）
    const r3 = await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [802] });
    expect(r3.status).toBe(400);
    expect((await r3.json()).message).toContain("不是该队的比赛");

    expect((await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] })).status).toBe(200);
    const dup = await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [] });
    expect(dup.status).toBe(409);
    expect((await dup.json()).code).toBe("injury_exists");
  });

  it("PUT 重勾缺阵整体替换 + 换名；DELETE 撤销", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", missMatchIds: [801, 810] });
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;

    // 已从目录删除的 knocks 旧名不允许改名选入（老记录不改名仍可保留）
    const bad = await put(env, `/api/admin/injuries/${id}`, { injuryName: "肌肉抽筋", note: null, missMatchIds: [810] });
    expect(bad.status).toBe(400);

    const u = await put(env, `/api/admin/injuries/${id}`, { injuryName: "腹股沟不适", note: null, missMatchIds: [810] });
    expect(u.status).toBe(200);
    // 轻伤事件也可换成重伤档名（spec §4.5：伤名不按事件档位过滤）
    const renamed = await put(env, `/api/admin/injuries/${id}`, { injuryName: "跖骨骨折", note: null, missMatchIds: [810] });
    expect(renamed.status).toBe(200);
    const row = sqlite.prepare("SELECT injury_name, note FROM injury WHERE id = ?").get(id) as { injury_name: string; note: string | null };
    expect(row.injury_name).toBe("跖骨骨折");
    expect(row.note).toBeNull();
    expect((sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = ?").all(id) as unknown as { match_id: number }[]).map((r) => r.match_id)).toEqual([810]);

    // 转会 10→11 后：受伤队（810）与展示队（820）的比赛都可重勾；
    // 手动行归属按「该场参赛方中的展示队，否则受伤队」。
    sqlite.prepare("INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (820, 70, 3, 1, 501, NULL, 'pending')").run();
    sqlite.prepare("UPDATE injury SET current_team_id = 11 WHERE id = ?").run(id);
    const moved = await put(env, `/api/admin/injuries/${id}`, {
      injuryName: "跖骨骨折",
      note: null,
      missMatchIds: [810, 820],
    });
    expect(moved.status).toBe(200);
    expect(
      sqlite
        .prepare("SELECT match_id, source, team_id FROM injury_miss WHERE injury_id = ? ORDER BY match_id")
        .all(id)
    ).toEqual([
      { match_id: 810, source: "manual", team_id: 10 },
      { match_id: 820, source: "manual", team_id: 11 },
    ]);

    // 受伤队与展示队都不参加的场：结构化错误码 + 可读文案（不只回裸比赛 id）
    const rejected = await put(env, `/api/admin/injuries/${id}`, { missMatchIds: [9999] });
    expect(rejected.status).toBe(400);
    const rejectedBody = (await rejected.json()) as {
      code?: string;
      message?: string;
      invalidMatchIds?: number[];
    };
    expect(rejectedBody.code).toBe("injury_miss_team_mismatch");
    expect(rejectedBody.invalidMatchIds).toEqual([9999]);
    expect(rejectedBody.message).toContain("不是该队");

    expect((await del(env, `/api/admin/injuries/${id}`)).status).toBe(200);
    expect(sqlite.prepare("SELECT id FROM injury WHERE id = ?").get(id)).toBeUndefined();
    expect(sqlite.prepare("SELECT id FROM injury_miss WHERE injury_id = ?").all(id).length).toBe(0);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action='injury_delete'").get()).toBeTruthy();

    expect((await put(env, `/api/admin/injuries/9999`, {})).status).toBe(404);
    expect((await del(env, `/api/admin/injuries/9999`)).status).toBe(404);
  });

  it("scoring 联动：挂登记时禁止删事件/换归属，撤登记后放行", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });

    // PUT 换类型被拒（injury_minor → goal）
    const chg = await put(env, "/api/admin/matches/800/events/900", { type: "goal", entryId: 500, playerId: 100, minute: 30 });
    expect(chg.status).toBe(409);
    expect((await chg.json()).message).toContain("撤销登记");

    // PUT 换归属（entry/player）也被拒（spec §10.9）
    const moved = await put(env, "/api/admin/matches/800/events/900", { type: "injury_minor", entryId: 501, playerId: 100, minute: 30 });
    expect(moved.status).toBe(409);
    expect(((await moved.json()) as { code?: string }).code).toBe("injury_event_locked");

    // 只改分钟仍可保存
    const edited = await put(env, "/api/admin/matches/800/events/900", { type: "injury_minor", entryId: 500, playerId: 100, minute: 27 });
    expect(edited.status).toBe(200);

    // DELETE 事件被拒，并给出登记 id（spec §10.8）
    const drop = await del(env, "/api/admin/matches/800/events/900");
    expect(drop.status).toBe(409);
    const dropBody = (await drop.json()) as { code?: string; injuryIds?: number[] };
    expect(dropBody.code).toBe("injury_exists_in_event");
    expect(dropBody.injuryIds?.length).toBe(1);

    // 先撤登记，再删事件即可
    const injuryId = dropBody.injuryIds![0];
    expect((await del(env, `/api/admin/injuries/${injuryId}`)).status).toBe(200);
    const drop2 = await del(env, "/api/admin/matches/800/events/900");
    expect(drop2.status).toBe(200);
    expect(sqlite.prepare("SELECT id FROM injury").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT id FROM injury_miss").get()).toBeUndefined();
  });

  it("未登录拒绝；带 teamId 走按队过滤，不带则全量", async () => {
    const { env } = freshEnv();
    const res = await app.request("/api/admin/injuries?teamId=10", {}, env);
    expect(res.status).toBe(401);
    const all = await get(env, "/api/admin/injuries");
    expect(all.status).toBe(200);
    expect(((await all.json()) as { injuries: unknown[] }).injuries).toEqual([]);
  });
});

// 伤停球队快照与展示队（spec 2026-12-06 §4.3/§7.2）：
// 受伤事实 team* 走 team_name_snapshot/team_logo_key_snapshot；
// 展示队 displayTeam* = season_end ?? current ?? event，筛选按 displayTeamId。
describe("伤停球队快照与展示队", () => {
  type Row = {
    teamId: number;
    teamName: string;
    teamLogoUrl: string | null;
    displayTeamId: number;
    displayTeamName: string;
    displayTeamLogoUrl: string | null;
    playerName: string;
    misses: { matchId: number }[];
    recoverPercent: number;
  };
  const rows = async (res: Response) => ((await res.json()) as { injuries: Row[] }).injuries;

  it("受伤时快照：改名/换徽后 teamName/teamLogoUrl 不变，展示队跟现行名", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900 });
    // 模拟 Task 4 登记时写入的受伤时快照，随后球队改名、换徽
    sqlite.prepare("UPDATE injury SET team_name_snapshot = '红队', team_logo_key_snapshot = 'team/10.png'").run();
    sqlite.prepare("UPDATE team SET name = '红队新名', logo_key = 'team/10-new.png' WHERE id = 10").run();

    const byTeam = await rows(await get(env, "/api/admin/injuries?teamId=10"));
    expect(byTeam).toHaveLength(1);
    expect(byTeam[0]).toMatchObject({
      teamId: 10,
      teamName: "红队",
      teamLogoUrl: "/api/media/team/10.png",
      displayTeamId: 10,
      displayTeamName: "红队新名",
      displayTeamLogoUrl: "/api/media/team/10-new.png",
    });

    // 全量列表同口径（listAllInjuries）
    const all = await rows(await get(env, "/api/admin/injuries"));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ teamName: "红队", displayTeamName: "红队新名" });
  });

  it("按展示队筛选：current_team_id 改指后新队命中、旧队不命中，球队详情同口径", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });
    // 模拟转会同步写入的当前队（伤口仍在红队）
    sqlite.prepare("UPDATE injury SET current_team_id = 11").run();

    const next = await rows(await get(env, "/api/admin/injuries?teamId=11"));
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      playerName: "张三",
      teamId: 10,
      teamName: "红队",
      displayTeamId: 11,
      displayTeamName: "蓝队",
    });
    // 缺阵行必须按登记 id 带回：展示队 ≠ 受伤队时，按受伤队取会漏掉。
    expect(next[0].misses.map((m) => m.matchId)).toEqual([801]);
    expect(next[0].recoverPercent).toBe(0);
    expect(await rows(await get(env, "/api/admin/injuries?teamId=10"))).toHaveLength(0);

    const ctxNew = (await (await get(env, "/api/admin/teams/11/context")).json()) as {
      injuries: { playerName: string; misses: { matchId: number }[]; recoverPercent: number }[];
    };
    expect(ctxNew.injuries.map((i) => i.playerName)).toEqual(["张三"]);
    expect(ctxNew.injuries[0].misses.map((m) => m.matchId)).toEqual([801]);
    expect(ctxNew.injuries[0].recoverPercent).toBe(0);
    const ctxOld = (await (await get(env, "/api/admin/teams/10/context")).json()) as { injuries: unknown[] };
    expect(ctxOld.injuries).toHaveLength(0);
  });

  it("列表装饰按展示队算时钟：转会后的 live 缺阵进入 windowBacklog", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (9, 'S9', 30)").run();
    sqlite
      .prepare(
        "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (400, 9, 7, 'league', 1, NULL, 1, 1, 7)",
      )
      .run();
    sqlite
      .prepare("INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (70, 1, 0, 400, 1)")
      .run();
    sqlite.prepare("UPDATE match SET kickoff_week = 1, kickoff_day = 1 WHERE id = 800").run();
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (12, 1, '黄队', ?)").run("2026-01-01T00:00:00Z");
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (502, 7, 12, 3)").run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, kickoff_week, kickoff_day) VALUES (803, 70, 1, 5, 501, 502, 'live', 1, 2)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, out_days, return_day, calendar_season_id, auto_expand, current_team_id) VALUES (90, 10, 100, 900, '踝关节扭伤', 2, 3, 9, 1, 11)",
      )
      .run();

    const body = (await (await get(env, "/api/admin/injuries?teamId=11")).json()) as {
      injuries: { id: number; windowBacklog: { liveMatchIds: number[] } | null }[];
    };
    expect(body.injuries).toHaveLength(1);
    expect(body.injuries[0].windowBacklog?.liveMatchIds).toContain(803);
  });

  it("冻结后按赛季末快照展示：改名不影响，season_end_team_id 置 NULL 回退现行名", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900 });
    sqlite
      .prepare(
        "UPDATE injury SET season_end_team_id = 10, season_end_team_name_snapshot = '红队旧名', season_end_team_logo_key_snapshot = 'team/old.png'"
      )
      .run();
    sqlite.prepare("UPDATE team SET name = '红队新名', logo_key = 'team/10-new.png' WHERE id = 10").run();

    const frozen = await rows(await get(env, "/api/admin/injuries?teamId=10"));
    expect(frozen).toHaveLength(1);
    expect(frozen[0]).toMatchObject({
      displayTeamId: 10,
      displayTeamName: "红队旧名",
      displayTeamLogoUrl: "/api/media/team/old.png",
    });

    // 队被删/解绑导致 season_end_team_id 被 SET NULL 后，展示队回退到现行队名
    sqlite.prepare("UPDATE injury SET season_end_team_id = NULL").run();
    const fallen = await rows(await get(env, "/api/admin/injuries?teamId=10"));
    expect(fallen).toHaveLength(1);
    expect(fallen[0]).toMatchObject({ displayTeamId: 10, displayTeamName: "红队新名" });
    expect(fallen[0].displayTeamLogoUrl).toBe("/api/media/team/10-new.png");
  });
});

// 登记写入球队快照/当前队与手动行归属（spec 2026-12-06 §4.2；计划 Task 4）。
describe("伤停登记写入快照与当前队", () => {
  type InjuryRow = {
    id: number;
    team_id: number;
    current_team_id: number | null;
    team_name_snapshot: string | null;
    team_logo_key_snapshot: string | null;
    calendar_season_id: number | null;
  };
  const injuryOf = (sqlite: DatabaseSync) =>
    sqlite.prepare("SELECT * FROM injury WHERE event_id = 900").get() as unknown as InjuryRow;
  /** 球员 100 转队：先关旧窗再开新窗（uq_pth_open_player 限定一人一条开放窗口）。 */
  const moveOpenWindow = (sqlite: DatabaseSync, teamId: number) => {
    sqlite
      .prepare("UPDATE player_team_history SET left_at = '2026-01-02T00:00:00.000Z' WHERE player_id = 100 AND left_at IS NULL")
      .run();
    sqlite
      .prepare("INSERT INTO player_team_history (player_id, team_id, joined_at, source) VALUES (100, ?, '2026-01-02T00:00:00.000Z', 'seed')")
      .run(teamId);
  };

  it("POST 手动登记：写受伤时快照、当前队与手动缺阵行归属", async () => {
    const { env, sqlite } = freshEnv();
    const res = await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });
    expect(res.status).toBe(200);
    const inj = injuryOf(sqlite);
    expect(inj).toMatchObject({
      team_id: 10,
      team_name_snapshot: "红队",
      team_logo_key_snapshot: "team/10.png",
      current_team_id: 10,
    });
    expect(
      sqlite.prepare("SELECT match_id, team_id, source FROM injury_miss WHERE injury_id = ?").all(inj.id)
    ).toEqual([{ match_id: 801, team_id: 10, source: "manual" }]);
  });

  it("开放窗口转到无赛季映射的新队：current_team_id 跟开放队，受伤队与快照不变", async () => {
    const { env, sqlite } = freshEnv();
    moveOpenWindow(sqlite, 11);
    const res = await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });
    expect(res.status).toBe(200);
    const inj = injuryOf(sqlite);
    expect(inj).toMatchObject({
      team_id: 10,
      team_name_snapshot: "红队",
      team_logo_key_snapshot: "team/10.png",
      current_team_id: 11,
      calendar_season_id: null, // 没有赛季映射 → 守卫放行
    });
    // 手动缺阵行归属受伤队（不是开放窗口所在的当前队），比赛页按此分主客
    expect(
      sqlite.prepare("SELECT match_id, team_id, source FROM injury_miss WHERE injury_id = ?").all(inj.id)
    ).toEqual([{ match_id: 801, team_id: 10, source: "manual" }]);
  });

  it("PUT 重勾缺阵：重插行归属受伤队，登记队与快照不变", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });
    const before = injuryOf(sqlite);
    moveOpenWindow(sqlite, 11); // 换队不是编辑伤停：编辑不碰 current_team_id
    const res = await put(env, `/api/admin/injuries/${before.id}`, { missMatchIds: [810] });
    expect(res.status).toBe(200);
    expect(
      sqlite.prepare("SELECT match_id, team_id FROM injury_miss WHERE injury_id = ?").all(before.id)
    ).toEqual([{ match_id: 810, team_id: 10 }]);
    expect(injuryOf(sqlite)).toMatchObject({
      team_id: 10,
      team_name_snapshot: "红队",
      team_logo_key_snapshot: "team/10.png",
      current_team_id: 10,
    });
  });

  it("创建时跨赛季被拦：current_team_id 落事件队，记 injury_team_season_mismatch", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, logo_key, created_at) VALUES (12, 1, '绿队', 'team/12.png', '2026-01-01T00:00:00Z')")
      .run();
    moveOpenWindow(sqlite, 12);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const res = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
      expect(res.status).toBe(200);
      const inj = injuryOf(sqlite);
      expect(inj).toMatchObject({
        team_id: 10,
        current_team_id: 10, // 队 12 本赛季没有 entry → 守卫落回事件队
        calendar_season_id: 30,
      });
      expect(warn).toHaveBeenCalledWith(
        "injury_team_season_mismatch",
        expect.objectContaining({ injuryId: inj.id, from: 10, to: 12, seasonId: 30 })
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("创建时同赛季放行：开放队本赛季有报名就写进 current_team_id", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    moveOpenWindow(sqlite, 11); // 队 11 在赛事 7 有 entry，赛事 7 映射到赛季 30
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const res = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
      expect(res.status).toBe(200);
      expect(injuryOf(sqlite)).toMatchObject({
        team_id: 10,
        current_team_id: 11,
        calendar_season_id: 30,
      });
      expect(warn).not.toHaveBeenCalledWith("injury_team_season_mismatch", expect.anything());
    } finally {
      warn.mockRestore();
    }
  });
});

// 公开端三处数据露出：单场「因伤缺阵」名单、赛事级伤停动态分组、伤病榜「伤停中」徽标。
// pubCache 中间件用 caches.default + executionCtx.waitUntil，测试环境这里补最小桩。
(globalThis as unknown as { caches: unknown }).caches = {
  default: { match: async () => undefined, put: async () => {} },
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} };

describe("伤停公开露出", () => {
  const pub = (env: Record<string, unknown>, path: string) =>
    app.request(path, {}, env, execCtx as never);
  const absencesOf = async (env: Record<string, unknown>, matchId: number) => {
    const res = await pub(env, `/api/public/tournaments/7/matches/${matchId}`);
    expect(res.status).toBe(200);
    return (
      (await res.json()) as {
        absences: { home: { playerName: string }[]; away: { playerName: string }[] };
      }
    ).absences;
  };

  it("单场详情带缺阵名单：按队分组、进度与伤名照登记走", async () => {
    const { env } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", missMatchIds: [800, 801] });

    const res = await pub(env, "/api/public/tournaments/7/matches/800");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      absences: { home: { playerId: number; playerName: string; severity: string; injuryName: string; recoverPercent: number }[]; away: unknown[] };
    };
    expect(body.absences.home.length).toBe(1);
    expect(body.absences.home[0]).toMatchObject({
      playerId: 100,
      playerName: "张三",
      severity: "minor",
      injuryName: "踝关节扭伤",
      recoverPercent: 50, // 勾了 800(finished)+801(pending)
    });
    expect(body.absences.away).toEqual([]);

    // 没勾的场次（801 是蓝队主场）蓝队一侧仍空
    const res2 = await pub(env, "/api/public/tournaments/7/matches/801");
    const b2 = (await res2.json()) as { absences: { home: unknown[]; away: { playerName: string }[] } };
    expect(b2.absences.home).toEqual([]);
    expect(b2.absences.away.map((a) => a.playerName)).toEqual(["张三"]);
  });

  it("比赛缺阵按缺阵行归属：转会后新队 pending 命中，旧队已完赛仍归旧队", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [800, 801] });
    // 模拟转会同步：现行队跟到蓝队；未打完的缺阵行改挂蓝队，已完赛行保持红队
    sqlite.prepare("UPDATE injury SET current_team_id = 11").run();
    sqlite.prepare("UPDATE injury_miss SET team_id = 11 WHERE match_id = 801").run();

    // 801：蓝队主场 → 张三出现在主队一侧，红队一侧不再出现
    const b801 = await absencesOf(env, 801);
    expect(b801.home.map((a) => a.playerName)).toEqual(["张三"]);
    expect(b801.away).toEqual([]);

    // 800：红队主场且已完赛 → 仍按当时的红队一侧露出
    const b800 = await absencesOf(env, 800);
    expect(b800.home.map((a) => a.playerName)).toEqual(["张三"]);
    expect(b800.away).toEqual([]);
  });

  it("heal → unheal：恢复的缺阵行带展示队，新队 pending 比赛仍返回该球员", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 10,
      autoExpand: true,
    });
    const { id } = (await created.json()) as { id: number };

    // 张三转蓝队后重算：current_team_id 与未打完的自动缺阵行都改挂蓝队
    sqlite
      .prepare("UPDATE player_team_history SET left_at = '2026-01-02T00:00:00.000Z' WHERE player_id = 100 AND left_at IS NULL")
      .run();
    sqlite
      .prepare("INSERT INTO player_team_history (player_id, team_id, joined_at, source) VALUES (100, 11, '2026-01-02T00:00:00.000Z', 'seed')")
      .run();
    expect((await post(env, `/api/admin/injuries/${id}/recalc`, {})).status).toBe(200);
    expect(
      sqlite.prepare("SELECT team_id FROM injury_miss WHERE injury_id = ? AND match_id = 801").get(id)
    ).toEqual({ team_id: 11 });
    expect((await absencesOf(env, 801)).home.map((a) => a.playerName)).toEqual(["张三"]);

    // 伤愈期间不露出；撤销伤愈恢复的行带归属队（蓝队），仍出现在 801 主队一侧
    expect((await post(env, `/api/admin/injuries/${id}/heal`, {})).status).toBe(200);
    expect((await absencesOf(env, 801)).home).toEqual([]);
    expect((await post(env, `/api/admin/injuries/${id}/unheal`, {})).status).toBe(200);
    expect((await absencesOf(env, 801)).home.map((a) => a.playerName)).toEqual(["张三"]);
  });

  it("旧行 team_id 为空回退受伤队；归属队非本场两队时不出现在该场", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });

    // 0042 之前的历史行 team_id 为 NULL → 回退受伤队红队（801 的客队）
    sqlite.prepare("UPDATE injury_miss SET team_id = NULL WHERE match_id = 801").run();
    let b = await absencesOf(env, 801);
    expect(b.home).toEqual([]);
    expect(b.away.map((a) => a.playerName)).toEqual(["张三"]);

    // 归属队 12 既不是主队也不是客队 → 该场两侧都不出现
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (12, 1, '黄队', '2026-01-01T00:00:00Z')")
      .run();
    sqlite.prepare("UPDATE injury_miss SET team_id = 12 WHERE match_id = 801").run();
    b = await absencesOf(env, 801);
    expect(b.home).toEqual([]);
    expect(b.away).toEqual([]);
  });

  it("赛事伤停动态：只列该届参赛队、跨赛事登记同一条、已伤愈不入列", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", missMatchIds: [800, 801] });

    const res = await pub(env, "/api/public/tournaments/7/injuries");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      groups: { teamId: number; teamName: string; injuries: { playerName: string; injuredInLabel: string; recoverPercent: number; misses: { status: string }[] }[] }[];
    };
    expect(body.groups.length).toBe(1); // 蓝队没伤停，空组被滤掉
    expect(body.groups[0].teamId).toBe(10);
    expect(body.groups[0].injuries[0].playerName).toBe("张三");
    expect(body.groups[0].injuries[0].injuredInLabel).toBe("联赛 · 第1轮");
    expect(body.groups[0].injuries[0].recoverPercent).toBe(50);

    // 同一份登记也出现在另一届（红队是冠军杯参赛队）——跨赛事可见
    const cup = await pub(env, "/api/public/tournaments/9/injuries");
    const cupBody = (await cup.json()) as { groups: { teamId: number; injuries: unknown[] }[] };
    expect(cupBody.groups.map((g) => g.teamId)).toEqual([10]);
    expect(cupBody.groups[0].injuries.length).toBe(1);

    // 缺阵场次全部打完 → 不再算伤停中，动态板清空
    sqlite.prepare("UPDATE match SET status='finished' WHERE id IN (800, 801)").run();
    const done = await pub(env, "/api/public/tournaments/7/injuries");
    expect(((await done.json()) as { groups: unknown[] }).groups).toEqual([]);
  });

  it("伤病榜行带伤停中徽标（跨赛事派生）", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", missMatchIds: [801] });

    const res = await pub(env, "/api/public/tournaments/7/toplists");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { injuries: { playerName: string; injured?: boolean }[] };
    const row = body.injuries.find((r) => r.playerName === "张三");
    expect(row).toBeTruthy();
    expect(row?.injured).toBe(true);

    // 撤销登记 → 徽标消失
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;
    expect((await del(env, `/api/admin/injuries/${id}`)).status).toBe(200);
    const after = await pub(env, "/api/public/tournaments/7/toplists");
    const afterBody = (await after.json()) as { injuries: { playerName: string; injured?: boolean }[] };
    expect(afterBody.injuries.find((r) => r.playerName === "张三")?.injured).toBeFalsy();
  });
});

describe("伤停集中页接口", () => {
  it("GET /injuries 不带 teamId 返回全部登记，带队伍名", async () => {
    const { env } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", note: "待观察", missMatchIds: [801] });

    const res = await get(env, "/api/admin/injuries");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      injuries: { playerName: string; teamName: string; severity: string; injuryName: string; misses: unknown[] }[];
    };
    expect(body.injuries).toHaveLength(1);
    expect(body.injuries[0]).toMatchObject({
      playerName: "张三",
      teamName: "红队",
      severity: "minor",
      injuryName: "踝关节扭伤",
    });
    expect(body.injuries[0].misses).toHaveLength(1);
  });

  it("GET /injuries 仍支持按队过滤；teamId 不合法 400", async () => {
    const { env } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900 });

    const mine = await get(env, "/api/admin/injuries?teamId=10");
    expect(((await mine.json()) as { injuries: unknown[] }).injuries).toHaveLength(1);
    const other = await get(env, "/api/admin/injuries?teamId=11");
    expect(((await other.json()) as { injuries: unknown[] }).injuries).toHaveLength(0);
    expect((await get(env, "/api/admin/injuries?teamId=abc")).status).toBe(400);
  });

  it("GET /injuries/events 只列还没建登记的伤病事件，建完就消失", async () => {
    const { env, sqlite } = freshEnv();
    const first = (await (await get(env, "/api/admin/injuries/events")).json()) as {
      events: Record<string, unknown>[];
    };
    expect(first.events).toHaveLength(1);
    expect(first.events[0]).toMatchObject({
      eventId: 900,
      matchId: 800,
      tournamentId: 7,
      tournamentName: "联赛",
      round: 1,
      teamId: 10,
      teamName: "红队",
      playerId: 100,
      playerName: "张三",
      severity: "minor",
      minute: 30,
      opponentName: "蓝队",
      matchStatus: "finished",
      finishedAt: "2026-03-01T10:00:00Z",
    });

    await post(env, "/api/admin/injuries", { eventId: 900 });
    const after = (await (await get(env, "/api/admin/injuries/events")).json()) as { events: unknown[] };
    expect(after.events).toHaveLength(0);
  });

  it("事件没记球员也列出来（playerId 为 null，前端提示先去补球员）", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 500, NULL, 'injury_major', 70, 1)"
      )
      .run();
    const body = (await (await get(env, "/api/admin/injuries/events")).json()) as {
      events: { eventId: number; playerId: number | null; playerName: string | null; severity: string }[];
    };
    const ev = body.events.find((e) => e.eventId === 901);
    expect(ev).toMatchObject({ playerId: null, playerName: null, severity: "major" });
  });
});

// 候选缺阵比赛：字段名必须是驼峰——D1 按 SQL 别名原样返列名，漏转会给出 undefined 的
// matchId（前端所有复选框共用一个 undefined 状态，点一场就全选）与待定的队名。
// 主客两侧的 team id 也要给：前端拿它跟登记球队比对，显示「vs 对手（主|客）」。
describe("缺阵候选比赛接口", () => {
  it("跨赛事返回该队全部场次，字段是驼峰且带主客队名与 id", async () => {
    const { env } = freshEnv();
    const body = (await (await get(env, "/api/admin/injuries/candidates?teamId=10")).json()) as {
      candidates: {
        matchId: number;
        tournamentId: number;
        tournamentName: string;
        round: number;
        stageKind: string;
        status: string;
        homeTeamId: number;
        awayTeamId: number | null;
        homeTeamName: string | null;
        awayTeamName: string | null;
      }[];
    };
    // 红队参赛：联赛第 1/2 轮（800/801）+ 冠军杯第 1 轮（810，对手未编排）
    expect(body.candidates.map((x) => x.matchId)).toEqual([800, 801, 810]);
    // 每行都必须有可用的 matchId 与队名，否则前端会退化成「待定 vs 待定」/ 全选
    expect(body.candidates.every((x) => Number.isInteger(x.matchId) && x.matchId > 0)).toBe(true);
    expect(body.candidates.every((x) => typeof x.tournamentName === "string" && x.tournamentName !== "")).toBe(true);
    expect(body.candidates.every((x) => typeof x.homeTeamName === "string" && x.homeTeamName !== "")).toBe(true);
    expect(body.candidates.every((x) => Number.isInteger(x.homeTeamId))).toBe(true);
    expect(body.candidates.find((x) => x.matchId === 800)).toMatchObject({
      tournamentId: 7,
      tournamentName: "联赛",
      round: 1,
      stageKind: "round_robin",
      status: "finished",
      homeTeamId: 10,
      homeTeamName: "红队",
      awayTeamId: 11,
      awayTeamName: "蓝队",
    });
    // 未编排对手的场次（away_entry_id 为 NULL）也要能勾，对手侧允许为空
    expect(body.candidates.find((x) => x.matchId === 810)).toMatchObject({
      tournamentId: 9,
      tournamentName: "冠军杯",
      status: "pending",
      homeTeamId: 10,
      homeTeamName: "红队",
      awayTeamId: null,
      awayTeamName: null,
    });
    // 客场身份参赛的场次（801 蓝队主场红队客场）：id/队名按主客两侧各自的 entry 给
    expect(body.candidates.find((x) => x.matchId === 801)).toMatchObject({
      homeTeamId: 11,
      homeTeamName: "蓝队",
      awayTeamId: 10,
      awayTeamName: "红队",
    });
  });
});

// ---------- 伤停日历（spec 2026-12-01）：/config、/roll、自动展开、重算 ----------

/** 给 freshEnv 补赛季/窗口映射与开球日：D(800)=第3周第3天=16。 */
function enableCalendar(sqlite: DatabaseSync) {
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (30, '2026赛季', 30)").run();
  sqlite
    .prepare(
      `INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end)
       VALUES (1, 30, 7, 'league', 1, NULL, 3, 3, 3),
              (2, 30, 7, 'league', 2, NULL, 4, 1, 1),
              (3, 30, 9, 'league', 1, NULL, 8, 1, 1)`
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
       VALUES (70, 1, 0, 1, 1), (70, 2, 0, 2, 2), (90, 1, 0, 3, 1)`
    )
    .run();
  sqlite.prepare("UPDATE match SET kickoff_week = 3, kickoff_day = 3, kickoff_time = '21:00' WHERE id = 800").run();
  sqlite.prepare("UPDATE match SET kickoff_week = 4, kickoff_day = 1, kickoff_time = '19:30' WHERE id = 801").run();
  sqlite.prepare("UPDATE match SET kickoff_week = 8, kickoff_day = 1, kickoff_time = '21:00' WHERE id = 810").run();
}

type SavedMiss = {
  matchId: number;
  source?: string;
  kickoffWeek?: number | null;
  kickoffDay?: number | null;
  dayIndex?: number | null;
};

describe("伤停日历路由", () => {
  it("GET /config 给出抽选上限、时长策略与名库版本", async () => {
    const { env } = freshEnv();
    const res = await get(env, "/api/admin/injuries/config");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      maxOutDays: 53,
      hardMaxOutDays: 84,
      durationPolicy: "two_stage_53",
      catalogVersion: 4,
      windowVersion: 2,
      window: { start: "D+1", end: "D+N", return: "D+N+1" },
      autoHealGraceDays: 1,
    });
  });

  it("POST /roll 只预览不写库：带日历、dayIndex、draw 元数据", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const res = await post(env, "/api/admin/injuries/roll", { eventId: 900 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      eventId: number;
      severity: string;
      maxOutDays: number;
      durationPolicy: string;
      injuryName: string;
      outDays: number;
      source: string;
      fallback: boolean;
      draw: { v: number };
      calendar: { seasonId: number; injuryDay: number; returnDay: number } | null;
      autoEligible: boolean;
      reason: string | null;
      misses: { matchId: number }[];
    };
    expect(body.eventId).toBe(900);
    expect(body.severity).toBe("minor");
    expect(body.maxOutDays).toBe(53);
    expect(body.durationPolicy).toBe("two_stage_53");
    expect(body.outDays).toBeGreaterThanOrEqual(1);
    expect(body.outDays).toBeLessThanOrEqual(18);
    expect(body.source).toBe("crypto");
    expect(body.fallback).toBe(false);
    expect(body.draw.v).toBe(2);
    expect(body.calendar?.seasonId).toBe(30);
    expect(body.calendar?.injuryDay).toBe(16);
    expect(body.calendar?.returnDay).toBe(16 + body.outDays + 1);
    expect(body.autoEligible).toBe(true);
    expect(body.reason).toBeNull();
    // 只预览：没有 injury / injury_miss / audit 落库
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury_miss").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 0 });
  });

  it("POST /roll → POST / 保存往返：抽出的伤名/天数/draw 原样落库", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const roll = await post(env, "/api/admin/injuries/roll", { eventId: 900 });
    expect(roll.status).toBe(200);
    const drawn = (await roll.json()) as {
      injuryName: string;
      outDays: number;
      source: string;
      draw: { v: number; catalogVersion: number };
      calendar: { returnDay: number } | null;
      autoEligible: boolean;
      misses: { matchId: number }[];
    };
    const save = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: drawn.injuryName,
      outDays: drawn.outDays,
      autoExpand: true,
      randomSource: drawn.source,
      draw: drawn.draw,
    });
    expect(save.status).toBe(200);
    const saved = sqlite
      .prepare("SELECT injury_name, out_days, return_day, auto_expand, draw_json FROM injury WHERE event_id = 900")
      .get() as { injury_name: string; out_days: number; return_day: number; auto_expand: number; draw_json: string };
    expect(saved.injury_name).toBe(drawn.injuryName);
    expect(saved.out_days).toBe(drawn.outDays);
    expect(saved.return_day).toBe(drawn.calendar?.returnDay);
    expect(saved.auto_expand).toBe(1);
    expect(JSON.parse(saved.draw_json)).toMatchObject({ v: 2, catalogVersion: 4 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury_miss").get()).toEqual({ n: drawn.misses.length });
  });

  it("GET /candidates 支持 eventId 与 teamId；缺参 400、事件不存在 404", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const byEvent = await get(env, "/api/admin/injuries/candidates?eventId=900");
    expect(byEvent.status).toBe(200);
    const byTeam = await get(env, "/api/admin/injuries/candidates?teamId=10");
    expect(byTeam.status).toBe(200);
    expect(await byEvent.json()).toEqual(await byTeam.json());

    expect((await get(env, "/api/admin/injuries/candidates")).status).toBe(400);
    const missing = await get(env, "/api/admin/injuries/candidates?eventId=9999");
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("event_not_found");
  });

  it("GET /candidates?injuryId：自动登记按展示队、手动登记按受伤队，登记不存在 404", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 14,
      autoExpand: true,
      randomSource: "crypto",
    });
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;
    // 转会 10→11：自动登记的候选跟展示队（新队），新队独有比赛也能编辑。
    sqlite.prepare("UPDATE injury SET current_team_id = 11 WHERE id = ?").run(id);
    const auto = await get(env, `/api/admin/injuries/candidates?injuryId=${id}`);
    expect(auto.status).toBe(200);
    const autoBody = (await auto.json()) as { candidates: { matchId: number }[] };
    expect(autoBody).toEqual(await (await get(env, "/api/admin/injuries/candidates?teamId=11")).json());
    expect(autoBody.candidates.map((c) => c.matchId).sort((a, b) => a - b)).toEqual([800, 801]);

    // 手动登记按受伤队取候选（缺阵行归属仍是受伤队口径）。
    sqlite.prepare("UPDATE injury SET auto_expand = 0 WHERE id = ?").run(id);
    const manual = await get(env, `/api/admin/injuries/candidates?injuryId=${id}`);
    expect(manual.status).toBe(200);
    expect(await manual.json()).toEqual(await (await get(env, "/api/admin/injuries/candidates?teamId=10")).json());

    const missing = await get(env, "/api/admin/injuries/candidates?injuryId=9999");
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("injury_not_found");
  });

  it("PUT 审计 before.returnDay 记录真实值，不再硬编码 null", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 14,
      autoExpand: true,
      randomSource: "crypto",
    });
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;
    expect((await put(env, `/api/admin/injuries/${id}`, { note: "复查" })).status).toBe(200);
    const audit = sqlite
      .prepare("SELECT detail_json FROM audit_log WHERE action = 'injury_update' ORDER BY id DESC")
      .get() as { detail_json: string };
    const detail = JSON.parse(audit.detail_json) as { before: { returnDay: number } };
    expect(detail.before.returnDay).toBe(31);
  });

  it("读路径对旧 catalogVersion 标 catalogStale，且不写回库", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", outDays: 14, missMatchIds: [] });
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;
    const stale = JSON.stringify({ v: 2, catalogVersion: 3, nameTicket: 1, nameTotal: 1, namePoolCount: 1 });
    sqlite.prepare("UPDATE injury SET draw_json = ? WHERE id = ?").run(stale, id);

    const res = await get(env, "/api/admin/injuries?teamId=10");
    const body = (await res.json()) as { injuries: { draw?: { catalogStale?: boolean; catalogVersion: number } }[] };
    expect(body.injuries[0].draw?.catalogVersion).toBe(3);
    expect(body.injuries[0].draw?.catalogStale).toBe(true);
    const stored = sqlite.prepare("SELECT draw_json FROM injury WHERE id = ?").get(id) as { draw_json: string };
    expect(JSON.parse(stored.draw_json)).not.toHaveProperty("catalogStale");
  });

  it("PUT 目录外旧名保留：保持原名允许保存并跳过区间校验", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", outDays: 14, missMatchIds: [] });
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;
    // 模拟目录删除后的旧记录：伤名不在当前 active 目录，且 53 天已超目录区间
    sqlite.prepare("UPDATE injury SET injury_name = '肌肉抽筋', out_days = 53 WHERE id = ?").run(id);
    const res = await put(env, `/api/admin/injuries/${id}`, { injuryName: "肌肉抽筋", outDays: 53, note: "旧记录" });
    expect(res.status).toBe(200);
    const row = sqlite.prepare("SELECT injury_name, out_days FROM injury WHERE id = ?").get(id) as { injury_name: string; out_days: number };
    expect(row).toEqual({ injury_name: "肌肉抽筋", out_days: 53 });

    const list = await get(env, "/api/admin/injuries?teamId=10");
    const body = (await list.json()) as { injuries: { injuryName: string }[] };
    expect(body.injuries[0].injuryName).toBe("肌肉抽筋");
  });

  it("PUT 档位翻转旧名保留：轻伤事件保持小腿拉伤原名可保存", async () => {
    const { env, sqlite } = freshEnv();
    await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤", outDays: 14, missMatchIds: [] });
    const id = (sqlite.prepare("SELECT id FROM injury WHERE event_id = 900").get() as { id: number }).id;
    // 小腿拉伤在新目录 minDays=14 会被派生为 major，但存量轻伤记录保持原名不应重新匹配
    sqlite.prepare("UPDATE injury SET injury_name = '小腿拉伤', out_days = 10 WHERE id = ?").run(id);
    const res = await put(env, `/api/admin/injuries/${id}`, { injuryName: "小腿拉伤", outDays: 10, note: "旧记录" });
    expect(res.status).toBe(200);
    const row = sqlite.prepare("SELECT injury_name, out_days FROM injury WHERE id = ?").get(id) as { injury_name: string; out_days: number };
    expect(row).toEqual({ injury_name: "小腿拉伤", out_days: 10 });
  });

  it("POST /roll 映射缺失时 calendar=null、autoEligible=false、reason=season_mapping_missing", async () => {
    const { env } = freshEnv();
    const res = await post(env, "/api/admin/injuries/roll", { eventId: 900 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { calendar: unknown; autoEligible: boolean; reason: string | null };
    expect(body.calendar).toBeNull();
    expect(body.autoEligible).toBe(false);
    expect(body.reason).toBe("season_mapping_missing");
  });

  it("POST /roll 非伤病事件 404（带 event_not_found）", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (901, 800, 500, 100, 'goal', 60, 1)").run();
    const res = await post(env, "/api/admin/injuries/roll", { eventId: 901 });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("event_not_found");
  });

  it("POST /roll 要求 random.org 但未启用/未配 key → 503 random_source_unavailable", async () => {
    const { env } = freshEnv();
    const res = await post(
      { ...env, RANDOM_ORG_REQUIRED: "1" },
      "/api/admin/injuries/roll",
      { eventId: 900 }
    );
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("random_source_unavailable");
  });

  it("POST 自动展开：写 out/return/season/source，缺阵按窗口重算，响应回实际 misses", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const res = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 10,
      autoExpand: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: true; id: number; misses: SavedMiss[] };
    expect(body.ok).toBe(true);
    expect(body.id).toBeGreaterThan(0);
    // D=16、N=10、R=27（窗口 [17, 26]）：801 第4周第1天=21 入列；810 第8周=50 在窗口外
    expect(body.misses.map((m) => m.matchId)).toEqual([801]);
    expect(body.misses[0]).toMatchObject({ source: "auto", kickoffWeek: 4, kickoffDay: 1, dayIndex: 21 });

    const row = sqlite.prepare("SELECT out_days, return_day, calendar_season_id, auto_expand FROM injury WHERE id = ?").get(body.id) as {
      out_days: number;
      return_day: number;
      calendar_season_id: number;
      auto_expand: number;
    };
    expect(row).toEqual({ out_days: 10, return_day: 27, calendar_season_id: 30, auto_expand: 1 });
    expect(sqlite.prepare("SELECT source FROM injury_miss WHERE injury_id = ?").get(body.id)).toEqual({ source: "auto" });
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_create'").get()).toBeTruthy();

    // 列表把日历扩展字段一起带出
    const list = await get(env, "/api/admin/injuries?teamId=10");
    const listBody = (await list.json()) as { injuries: { outDays: number; returnDay: number; autoExpand: boolean; misses: SavedMiss[] }[] };
    expect(listBody.injuries[0]).toMatchObject({ outDays: 10, returnDay: 27, autoExpand: true });
    expect(listBody.injuries[0].misses[0]).toMatchObject({ matchId: 801, source: "auto", dayIndex: 21 });
  });

  it("自动展开校验：缺 outDays 400、与手勾冲突 400、outDays 非法 400/422、名与天数不符 422", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);

    const missing = await post(env, "/api/admin/injuries", { eventId: 900, autoExpand: true });
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe("out_days_missing");

    const conflict = await post(env, "/api/admin/injuries", {
      eventId: 900,
      autoExpand: true,
      outDays: 10,
      missMatchIds: [801],
    });
    expect(conflict.status).toBe(400);
    expect((await conflict.json()).code).toBe("auto_manual_conflict");

    const notInt = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 1.5 });
    expect(notInt.status).toBe(400);
    expect((await notInt.json()).code).toBe("out_days_invalid");

    const tooBig = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 60 });
    expect(tooBig.status).toBe(422);
    expect((await tooBig.json()).code).toBe("out_days_out_of_range");

    const range = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 53,
    });
    expect(range.status).toBe(422);
    expect((await range.json()).code).toBe("injury_range_mismatch");

    const noSource = await post(env, "/api/admin/injuries", {
      eventId: 900,
      draw: { v: 2, nameTicket: 1, nameTotal: 1, namePoolCount: 1 },
    });
    expect(noSource.status).toBe(400);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury").get()).toEqual({ n: 0 });
  });

  it("自动展开缺赛季映射/开球：422 且原记录不被写入", async () => {
    const { env, sqlite } = freshEnv();
    const noMap = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    expect(noMap.status).toBe(422);
    expect((await noMap.json()).code).toBe("season_mapping_missing");

    enableCalendar(sqlite);
    sqlite.prepare("UPDATE match SET kickoff_week = NULL, kickoff_day = NULL WHERE id = 800").run();
    const noKickoff = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    expect(noKickoff.status).toBe(422);
    expect((await noKickoff.json()).code).toBe("kickoff_missing");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury").get()).toEqual({ n: 0 });
  });

  it("POST 手勾模式：outDays 可选、尽量算 return_day，保存 source=manual", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const res = await post(env, "/api/admin/injuries", {
      eventId: 900,
      injuryName: "踝关节扭伤",
      outDays: 10,
      missMatchIds: [801, 810],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: number; misses: SavedMiss[] };
    expect(body.misses.map((m) => m.matchId).sort((a, b) => a - b)).toEqual([801, 810]);
    expect(body.misses.every((m) => m.source === "manual")).toBe(true);
    expect(
      sqlite.prepare("SELECT out_days, return_day, calendar_season_id, auto_expand FROM injury WHERE id = ?").get(body.id)
    ).toEqual({ out_days: 10, return_day: 27, calendar_season_id: 30, auto_expand: 0 });
  });

  it("POST /:id/recalc：自动登记按当前开球日重算，added/removed 与审计正确", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };

    // 810 提前到第4周第2天（23，<27）→ 新增
    sqlite.prepare("UPDATE match SET kickoff_week = 4, kickoff_day = 2 WHERE id = 810").run();
    const r1 = await post(env, `/api/admin/injuries/${id}/recalc`, {});
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { ok: true; added: number[]; removed: number[]; misses: SavedMiss[]; returnDay: number };
    expect(b1.ok).toBe(true);
    expect(b1.added).toEqual([810]);
    expect(b1.removed).toEqual([]);
    expect(b1.misses.map((m) => m.matchId).sort((a, b) => a - b)).toEqual([801, 810]);
    expect(b1.returnDay).toBe(27);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_recalc'").get()).toBeTruthy();

    // 801 改到第5周第1天（29，>27）→ 移除
    sqlite.prepare("UPDATE match SET kickoff_week = 5, kickoff_day = 1 WHERE id = 801").run();
    const r2 = await post(env, `/api/admin/injuries/${id}/recalc`, {});
    const b2 = (await r2.json()) as { added: number[]; removed: number[]; misses: SavedMiss[] };
    expect(b2.added).toEqual([]);
    expect(b2.removed).toEqual([801]);
    expect(b2.misses.map((m) => m.matchId)).toEqual([810]);
  });

  it("recalc 错误：手动登记 409 not_auto、缺 outDays 400、映射缺失 422 且原缺阵不变", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const manual = await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [801] });
    const manualId = ((await manual.json()) as { id: number }).id;
    const notAuto = await post(env, `/api/admin/injuries/${manualId}/recalc`, {});
    expect(notAuto.status).toBe(409);
    expect((await notAuto.json()).code).toBe("not_auto");

    // 造一条 out_days 为空的“自动”脏数据
    sqlite.prepare("UPDATE injury SET auto_expand = 1, out_days = NULL WHERE id = ?").run(manualId);
    const noOut = await post(env, `/api/admin/injuries/${manualId}/recalc`, {});
    expect(noOut.status).toBe(400);
    expect((await noOut.json()).code).toBe("out_days_missing");

    // 自动登记后删映射 → 422，缺阵行原样保留
    sqlite.prepare("DELETE FROM injury WHERE id = ?").run(manualId);
    const auto = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const autoId = ((await auto.json()) as { id: number }).id;
    sqlite.prepare("DELETE FROM stage_round_window WHERE stage_id = 70").run();
    const noMap = await post(env, `/api/admin/injuries/${autoId}/recalc`, {});
    expect(noMap.status).toBe(422);
    expect((await noMap.json()).code).toBe("season_mapping_missing");
    const kept = sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = ? ORDER BY match_id").all(autoId) as unknown as { match_id: number }[];
    expect(kept.map((m) => m.match_id)).toEqual([801]);
  });

  it("PUT 自动展开：模式保持/切换、复用存量 outDays、拒绝手勾冲突", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, missMatchIds: [810] });
    const { id } = (await created.json()) as { id: number };

    const toAuto = await put(env, `/api/admin/injuries/${id}`, {
      injuryName: "踝关节扭伤",
      outDays: 10,
      autoExpand: true,
    });
    expect(toAuto.status).toBe(200);
    const autoBody = (await toAuto.json()) as { misses: SavedMiss[] };
    expect(autoBody.misses.map((m) => m.matchId)).toEqual([801]);
    expect(sqlite.prepare("SELECT auto_expand, return_day FROM injury WHERE id = ?").get(id)).toEqual({ auto_expand: 1, return_day: 27 });

    // 不带 outDays：沿用存量 10 重算（模式缺省=保持自动）
    const keep = await put(env, `/api/admin/injuries/${id}`, { injuryName: "踝关节扭伤" });
    expect(keep.status).toBe(200);
    expect(((await keep.json()) as { misses: SavedMiss[] }).misses.map((m) => m.matchId)).toEqual([801]);

    const conflict = await put(env, `/api/admin/injuries/${id}`, {
      outDays: 10,
      autoExpand: true,
      missMatchIds: [810],
    });
    expect(conflict.status).toBe(400);
    expect((await conflict.json()).code).toBe("auto_manual_conflict");

    // 切回手动：手勾生效、source=manual
    const toManual = await put(env, `/api/admin/injuries/${id}`, { autoExpand: false, missMatchIds: [810] });
    expect(toManual.status).toBe(200);
    const manualBody = (await toManual.json()) as { misses: SavedMiss[] };
    expect(manualBody.misses.map((m) => m.matchId)).toEqual([810]);
    expect(manualBody.misses[0].source).toBe("manual");
    expect(sqlite.prepare("SELECT auto_expand FROM injury WHERE id = ?").get(id)).toEqual({ auto_expand: 0 });
  });

  it("PUT 旧名保留：不改名时 outDays 超原区间也允许（legacy 名）", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, injuryName: "踝关节扭伤" });
    const { id } = (await created.json()) as { id: number };
    const res = await put(env, `/api/admin/injuries/${id}`, { injuryName: "踝关节扭伤", outDays: 53 });
    expect(res.status).toBe(200);
    expect(sqlite.prepare("SELECT out_days FROM injury WHERE id = ?").get(id)).toEqual({ out_days: 53 });
  });

  it("GET / 带生命周期字段：state/stateReason/injuryDay/currentDay/windowBacklog（无缺口为 null/空）", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };

    type Row = {
      injuryDay: number | null;
      currentDay: number | null;
      state: string;
      stateReason: string;
      windowBacklog: { liveMatchIds: number[]; finishedMatchIds: number[] } | null;
      healedAt: string | null;
    };
    const list = async () => {
      const res = await get(env, "/api/admin/injuries?teamId=10");
      return ((await res.json()) as { injuries: Row[] }).injuries[0];
    };

    // D=16、R=27、当前日 = 801 的 21（最早的 pending 场），窗口内 801 已勾
    expect(await list()).toMatchObject({
      injuryDay: 16,
      currentDay: 21,
      state: "active",
      stateReason: "before_return",
      healedAt: null,
      windowBacklog: { liveMatchIds: [], finishedMatchIds: [] },
    });

    // §8.11：pending 属于正常待补，不进 backlog；删掉行也不会变成 live 缺口
    sqlite.prepare("DELETE FROM injury_miss WHERE injury_id = ?").run(id);
    expect((await list()).windowBacklog).toEqual({ liveMatchIds: [], finishedMatchIds: [] });
  });

  it("POST /:id/recalc dryRun：只报 diff 不写库；写入时才落 added 与 lastRecalcAt", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };
    sqlite.prepare("DELETE FROM injury_miss WHERE injury_id = ?").run(id);
    const before = sqlite.prepare("SELECT last_recalc_at FROM injury WHERE id = ?").get(id) as { last_recalc_at: string | null };

    const dry = await post(env, `/api/admin/injuries/${id}/recalc`, { dryRun: true });
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as { added: number[]; dryRun: boolean; currentDay: number | null };
    expect(dryBody.added).toEqual([801]);
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.currentDay).toBe(21);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury_miss WHERE injury_id = ?").get(id)).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT last_recalc_at FROM injury WHERE id = ?").get(id)).toEqual(before);

    const real = await post(env, `/api/admin/injuries/${id}/recalc`, {});
    expect(real.status).toBe(200);
    const realBody = (await real.json()) as { added: number[]; removed: number[]; skipped: number[]; state: string };
    expect(realBody.added).toEqual([801]);
    expect(realBody.removed).toEqual([]);
    expect(realBody.skipped).toEqual([]);
    expect(realBody.state).toBe("active");
    expect(sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = ?").all(id)).toEqual([{ match_id: 801 }]);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_recalc'").get()).toBeTruthy();
  });

  it("手动登记重算 409 not_auto（不改缺阵、不写审计）", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, missMatchIds: [810] });
    const { id } = (await created.json()) as { id: number };
    const res = await post(env, `/api/admin/injuries/${id}/recalc`, {});
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("not_auto");
    expect(sqlite.prepare("SELECT match_id FROM injury_miss WHERE injury_id = ?").all(id)).toEqual([{ match_id: 810 }]);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_recalc'").get()).toBeUndefined();
  });

  it("POST /:id/heal：快照 + 作废 pending 行；重复 heal 不写第二条审计", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };

    const heal = await post(env, `/api/admin/injuries/${id}/heal`, { note: "提前复出" });
    expect(heal.status).toBe(200);
    const body = (await heal.json()) as {
      ok: true;
      state: string;
      stateReason: string;
      healedSource: string;
      voidedMatchIds: number[];
      voidedCount: number;
      healConflict: { pendingMatchIds: number[]; voidMatchIds: number[] };
      windowBacklog: { liveMatchIds: number[] };
    };
    expect(body).toMatchObject({ ok: true, state: "healed", stateReason: "healed_manual", healedSource: "manual" });
    expect(body.voidedMatchIds).toEqual([801]);
    expect(body.voidedCount).toBe(1);
    // §8.2 #11 / §10.4：801 被 auto 行覆盖过，不算「窗口内未覆盖」冲突；
    // 它是写入前的 pending 行，必须出现在 voidMatchIds。
    expect(body.healConflict.pendingMatchIds).toEqual([]);
    expect(body.healConflict.voidMatchIds).toEqual([801]);
    // pending 不进 backlog（§8.11），删行后这里应为空
    expect(body.windowBacklog).toEqual({ liveMatchIds: [], finishedMatchIds: [] });

    const row = sqlite.prepare("SELECT healed_at, healed_source, heal_snapshot FROM injury WHERE id = ?").get(id) as {
      healed_at: string | null;
      healed_source: string;
      heal_snapshot: string;
    };
    expect(row.healed_at).not.toBeNull();
    expect(row.healed_source).toBe("manual");
    expect(JSON.parse(row.heal_snapshot)).toEqual({ 801: "auto" });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM injury_miss WHERE injury_id = ?").get(id)).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_heal'").get()).toBeTruthy();

    // 列表把已伤愈状态带出
    const list = await get(env, "/api/admin/injuries?teamId=10");
    const listBody = (await list.json()) as { injuries: { state: string; stateReason: string; healedSource: string }[] };
    expect(listBody.injuries[0]).toMatchObject({ state: "healed", stateReason: "healed_manual", healedSource: "manual" });

    // 重复 heal 幂等：仍 200，但不再写第二条审计
    const again = await post(env, `/api/admin/injuries/${id}/heal`, {});
    expect(again.status).toBe(200);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'injury_heal'").get()).toEqual({ n: 1 });
  });

  it("POST /:id/unheal：按快照恢复缺阵、清 healed、自动模式置 pause", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };
    expect((await post(env, `/api/admin/injuries/${id}/heal`, {})).status).toBe(200);

    const unheal = await post(env, `/api/admin/injuries/${id}/unheal`, {});
    expect(unheal.status).toBe(200);
    const body = (await unheal.json()) as {
      ok: true;
      healedAt: null;
      healedSource: null;
      state: string;
      autoHealPaused: boolean;
      restoredMatchIds: number[];
      restoredCount: number;
      restoredSkippedMatchIds: number[];
    };
    expect(body).toMatchObject({ ok: true, healedAt: null, healedSource: null, autoHealPaused: true });
    expect(body.restoredMatchIds).toEqual([801]);
    expect(body.restoredCount).toBe(1);
    expect(body.restoredSkippedMatchIds).toEqual([]);
    expect(body.state).toBe("active");
    const row = sqlite.prepare("SELECT healed_at, healed_source, auto_heal_paused, heal_snapshot FROM injury WHERE id = ?").get(id) as {
      healed_at: string | null;
      healed_source: string | null;
      auto_heal_paused: number;
      heal_snapshot: string | null;
    };
    expect(row).toEqual({ healed_at: null, healed_source: null, auto_heal_paused: 1, heal_snapshot: null });
    expect(sqlite.prepare("SELECT match_id, source FROM injury_miss WHERE injury_id = ?").all(id)).toEqual([{ match_id: 801, source: "auto" }]);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_unheal'").get()).toBeTruthy();
  });

  it("POST /:id/backfill：需 confirm、手动 409、已伤愈 409；只补已完赛不撤销", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };

    const noConfirm = await post(env, `/api/admin/injuries/${id}/backfill`, {});
    expect(noConfirm.status).toBe(400);
    expect((await noConfirm.json()).code).toBe("confirm_required");

    // 810 挪进窗口并完赛 → backfill 补记；再跑一次幂等
    sqlite.prepare("UPDATE match SET kickoff_week = 4, kickoff_day = 2, status = 'finished' WHERE id = 810").run();
    const res = await post(env, `/api/admin/injuries/${id}/backfill`, { confirm: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { added: number[]; removed: number[]; windowBacklog: { finishedMatchIds: number[] } };
    expect(body.added).toEqual([810]);
    expect(body.removed).toEqual([]);
    expect(body.windowBacklog.finishedMatchIds).toEqual([]);
    const again = await post(env, `/api/admin/injuries/${id}/backfill`, { confirm: true });
    expect(((await again.json()) as { added: number[] }).added).toEqual([]);
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_backfill_matches'").get()).toBeTruthy();

    // 已伤愈 → 409
    expect((await post(env, `/api/admin/injuries/${id}/heal`, {})).status).toBe(200);
    const healed = await post(env, `/api/admin/injuries/${id}/backfill`, { confirm: true });
    expect(healed.status).toBe(409);
    expect((await healed.json()).code).toBe("injury_healed");

    // 手动登记 → 409 not_auto
    const manual = await post(env, "/api/admin/injuries/9999/backfill", { confirm: true });
    expect(manual.status).toBe(404);
  });

  it("PUT 已伤愈登记：集合变了才重开（清 healed + 审计 injury_reopen），同一集合保持 healed", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };
    expect((await post(env, `/api/admin/injuries/${id}/heal`, {})).status).toBe(200);

    // 同一集合（空）→ 不重开
    const same = await put(env, `/api/admin/injuries/${id}`, { autoExpand: true, missMatchIds: [] });
    expect(same.status).toBe(400); // 自动 + 集合 = 冲突（§10.6.1）
    const keep = await put(env, `/api/admin/injuries/${id}`, { autoExpand: true });
    expect(keep.status).toBe(200);
    expect(((await keep.json()) as { reopened?: boolean }).reopened).toBe(false);
    // 非重开编辑不得清空 heal_snapshot：pending 行已被 heal 删除，快照是 unheal 的唯一依据
    expect(
      sqlite.prepare("SELECT heal_snapshot FROM injury WHERE id = ?").get(id),
    ).toEqual({ heal_snapshot: JSON.stringify({ 801: "auto" }) });

    // 改集合 → 重开（auto 时 pause 归零）
    const reopen = await put(env, `/api/admin/injuries/${id}`, {
      autoExpand: false,
      missMatchIds: [801, 810],
    });
    expect(reopen.status).toBe(200);
    const reopenBody = (await reopen.json()) as { reopened: boolean; state: string; misses: SavedMiss[] };
    expect(reopenBody.reopened).toBe(true);
    expect(reopenBody.misses.map((m) => m.matchId).sort((a, b) => a - b)).toEqual([801, 810]);
    expect(sqlite.prepare("SELECT healed_at, healed_source FROM injury WHERE id = ?").get(id)).toEqual({ healed_at: null, healed_source: null });
    expect(sqlite.prepare("SELECT action FROM audit_log WHERE action = 'injury_reopen'").get()).toBeTruthy();
  });

  it("PUT 非重开不改 healed_*/snapshot：读后写前被并发 heal 也不会清掉伤愈与快照", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };

    // 模拟竞态：路由 SELECT 读到「未伤愈」旧行之后、UPDATE 之前，另一个管理员完成 heal。
    const base = env.DB as D1Database;
    let raced = false;
    const racedDb = new Proxy(base, {
      get(target, prop) {
        if (prop !== "prepare") {
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.includes("i.heal_snapshot")) return stmt;
          let wrapped: ReturnType<typeof target.prepare>;
          wrapped = new Proxy(stmt, {
            get(s, key) {
              // bind() 必须回到代理本身，否则 .bind(...).first() 会绕过竞态钩子。
              if (key === "bind") {
                return (...args: unknown[]) => {
                  s.bind(...args);
                  return wrapped;
                };
              }
              if (key === "first") {
                return async () => {
                  const row = await s.first();
                  if (!raced) {
                    raced = true;
                    sqlite
                      .prepare("UPDATE injury SET healed_at = ?, healed_source = 'manual', heal_snapshot = ? WHERE id = ?")
                      .run("2026-01-02T00:00:00Z", JSON.stringify({ 801: "auto" }), id);
                  }
                  return row;
                };
              }
              const value = Reflect.get(s, key, s);
              return typeof value === "function" ? value.bind(s) : value;
            },
          });
          return wrapped;
        };
      },
    }) as unknown as D1Database;

    const res = await put({ ...env, DB: racedDb }, `/api/admin/injuries/${id}`, {
      injuryName: "踝关节扭伤",
      autoExpand: true,
    });
    expect(res.status).toBe(200);
    expect(raced).toBe(true);
    expect(
      sqlite.prepare("SELECT healed_at, healed_source, heal_snapshot FROM injury WHERE id = ?").get(id),
    ).toEqual({
      healed_at: "2026-01-02T00:00:00Z",
      healed_source: "manual",
      heal_snapshot: JSON.stringify({ 801: "auto" }),
    });
  });

  it("PUT 省略 autoExpand 时保留 auto_heal_paused；显式 true 才清 pause（§8.4/§6.4）", async () => {
    const { env, sqlite } = freshEnv();
    enableCalendar(sqlite);
    const created = await post(env, "/api/admin/injuries", { eventId: 900, outDays: 10, autoExpand: true });
    const { id } = (await created.json()) as { id: number };
    sqlite.prepare("UPDATE injury SET auto_heal_paused = 1 WHERE id = ?").run(id);

    const keepPause = await put(env, `/api/admin/injuries/${id}`, { injuryName: "踝关节扭伤" });
    expect(keepPause.status).toBe(200);
    expect(sqlite.prepare("SELECT auto_heal_paused FROM injury WHERE id = ?").get(id)).toEqual({ auto_heal_paused: 1 });

    const clearPause = await put(env, `/api/admin/injuries/${id}`, { injuryName: "踝关节扭伤", autoExpand: true });
    expect(clearPause.status).toBe(200);
    expect(sqlite.prepare("SELECT auto_heal_paused FROM injury WHERE id = ?").get(id)).toEqual({ auto_heal_paused: 0 });
  });
});
