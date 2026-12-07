// 终场收敛点：worker/routes/admin/scoring.ts 的 POST /:id/start 与 POST /:id/finish。
// 全站比分只有这一个写入口（pending 快速报分 / live 确认终场 / finished 改判 / 弃权判负），
// 且它同时是积分重算与淘汰晋级的触发器，所以这里钉三层一致性：
//   1) 入参校验（轮空、对阵未定、改判必须给完整比分、平局点球、双弃权指定晋级方）
//   2) 落库结果（比分/点球/winner/walkover_side/note/finished_at）
//   3) 派生结果（standing 重建、下游对阵回填）与失败时的一致性（晋级冲突 409 回滚终场）
import { describe, it, expect, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { ASSIST_METHODS, GOAL_METHODS } from "../shared/methods";
import { applyMigrations, createTestD1, createTestKV, insertPlayer, sqlAll, sqlGet } from "./d1";

type Env = Record<string, unknown>;

type MatchState = {
  status: string;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  winner_entry_id: number | null;
  walkover_side: string;
  note: string | null;
  finished_at: string | null;
};

type StandState = {
  played: number;
  won: number;
  drawn: number;
  lost: number;
  pts: number;
  gf: number;
  ga: number;
  pen_won: number;
  pen_lost: number;
};

// 赛事 7：循环赛阶段 70（含一场轮空、一场对阵未定）+ 淘汰赛阶段 72（两场首轮 + 决赛壳场）
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "管理员", "", "x", "admin", 0, 0);

  const iso = "2026-01-01T00:00:00Z";
  for (const [id, name] of [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(id, name, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (7, 1, '联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  const s = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, 7, ?, ?, ?)"
  );
  s.run(70, "round_robin", 1, "循环赛");
  s.run(72, "elim", 2, "淘汰赛");

  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 7, ?, ?, NULL)"
  );
  e.run(500, 10, 1);
  e.run(501, 11, 2);
  e.run(502, 12, 3);
  e.run(503, 13, 4);

  const m = sqlite.prepare(
    `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, '')`
  );
  m.run(800, 70, 1, 1, 500, 501, "pending", null, null);
  m.run(801, 70, 1, 2, 502, 503, "pending", null, null);
  m.run(802, 70, 2, 1, 500, null, "pending", 500, "轮空");
  m.run(803, 70, 2, 2, null, null, "pending", null, null);
  m.run(810, 72, 1, 1, 500, 501, "pending", null, null);
  m.run(811, 72, 1, 2, 502, 503, "pending", null, null);
  m.run(812, 72, 2, 1, null, null, "pending", null, null);

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const post = (env: Env, path: string, body: unknown) =>
  app.request(
    path,
    {
      method: "POST",
      headers: { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env
  );

const finish = (env: Env, matchId: number, body: Record<string, unknown> = {}) =>
  post(env, `/api/admin/matches/${matchId}/finish`, body);
const start = (env: Env, matchId: number) => post(env, `/api/admin/matches/${matchId}/start`, {});

const matchOf = (sqlite: DatabaseSync, id: number) =>
  sqlGet<MatchState>(sqlite, "SELECT * FROM match WHERE id = ?", id)!;
const standingOf = (sqlite: DatabaseSync, stageId: number, entryId: number) =>
  sqlGet<StandState>(sqlite, "SELECT * FROM standing WHERE stage_id = ? AND entry_id = ?", stageId, entryId);
const lastAudit = (sqlite: DatabaseSync, matchId: number) =>
  sqlGet<{ action: string; detail_json: string }>(
    sqlite,
    "SELECT action, detail_json FROM audit_log WHERE target_id = ? ORDER BY id DESC LIMIT 1",
    matchId
  );

describe("scoring 开赛（start）", () => {
  it("pending → live，并写 match_start 审计", async () => {
    const { env, sqlite } = freshEnv();
    const res = await start(env, 800);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(matchOf(sqlite, 800).status).toBe("live");
    expect(lastAudit(sqlite, 800)?.action).toBe("match_start");
  });

  it("非 pending 不能开赛（重复开赛被拒）", async () => {
    const { env } = freshEnv();
    await start(env, 800);
    const again = await start(env, 800);
    expect(again.status).toBe(400);
    expect((await again.json()).message).toBe("仅待开打的比赛可以开赛");
  });

  it("轮空场不能开赛", async () => {
    const { env } = freshEnv();
    const res = await start(env, 802);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("轮空场无需开赛");
  });

  it("对阵未定不能开赛", async () => {
    const { env } = freshEnv();
    const res = await start(env, 803);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("对阵双方尚未确定，无法开赛");
  });

  it("比赛不存在 → 404", async () => {
    const { env } = freshEnv();
    const res = await start(env, 9999);
    expect(res.status).toBe(404);
    expect((await res.json()).message).toBe("比赛不存在");
  });
});

describe("scoring 报分（finish）", () => {
  it("pending 快速报分：比分落库 + winner 判定 + match_finish 审计 + 积分榜重建", async () => {
    const { env, sqlite } = freshEnv();
    const res = await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, winner: 500, regenerated: false });

    const m = matchOf(sqlite, 800);
    expect(m.status).toBe("finished");
    expect([m.score_home, m.score_away]).toEqual([2, 1]);
    expect(m.winner_entry_id).toBe(500);
    expect(m.walkover_side).toBe("");
    expect(m.finished_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/); // 秒级以下带毫秒的 UTC
    expect(lastAudit(sqlite, 800)?.action).toBe("match_finish");

    // 同一 batch 内全量重建该阶段积分榜：未参赛的 502/503 也要有 0 行
    expect(sqlAll(sqlite, "SELECT entry_id FROM standing WHERE stage_id = 70").length).toBe(4);
    expect(standingOf(sqlite, 70, 500)).toMatchObject({ played: 1, won: 1, pts: 3, gf: 2, ga: 1 });
    expect(standingOf(sqlite, 70, 501)).toMatchObject({ played: 1, lost: 1, pts: 0, gf: 1, ga: 2 });
  });

  it("终场成功后 purge 公开缓存（配 token 时）", async () => {
    const { env } = freshEnv();
    const calls: { url: string; body: { files: string[] } }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) as { files: string[] } });
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });
    try {
      const res = await finish(
        { ...env, CLOUDFLARE_ZONE_ID: "zone-1", CLOUDFLARE_PURGE_TOKEN: "tok-1" },
        800,
        { scoreHome: 2, scoreAway: 1 },
      );
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain("/zones/zone-1/purge_cache");
      expect(
        calls[0].body.files.some((u) => u.endsWith("/api/public/tournaments/7/standings")),
      ).toBe(true);
      expect(
        calls[0].body.files.some((u) => u.endsWith("/api/public/tournaments/7/matches/800")),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("终场成功后触发 standings 读模型重建（有 COMPUTE 时）", async () => {
    const { env } = freshEnv();
    const seen: string[] = [];
    let pending: Promise<unknown> | undefined;
    env.COMPUTE = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string) => {
          seen.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    } as never;
    const execCtx = {
      waitUntil: (p: Promise<unknown>) => {
        pending = p;
      },
      passThroughOnException: () => {},
    } as never;
    const res = await app.request(
      "/api/admin/matches/800/finish",
      {
        method: "POST",
        headers: { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" },
        body: JSON.stringify({ scoreHome: 2, scoreAway: 1 }),
      },
      env,
      execCtx,
    );
    expect(res.status).toBe(200);
    await pending;
    expect(seen.some((u) => u.includes("rebuild=standings") && u.includes("tid=7"))).toBe(true);
  });

  it("live 场不传比分 → 取事件累计，乌龙球记对方", async () => {
    const { env, sqlite } = freshEnv();
    await start(env, 800);
    const ev = sqlite.prepare(
      "INSERT INTO match_event (match_id, entry_id, player_id, type, minute, created_by) VALUES (?, ?, NULL, ?, ?, 1)"
    );
    ev.run(800, 500, "goal", 10);
    ev.run(800, 501, "own_goal", 20);
    ev.run(800, 501, "pen_goal", 30);

    const res = await finish(env, 800, {});
    expect(res.status).toBe(200);
    // 主队 1 球 + 客队乌龙 1 球 = 2；客队点球 1 球 = 1
    expect(await res.json()).toEqual({ ok: true, winner: 500, regenerated: false });
    expect(matchOf(sqlite, 800)).toMatchObject({ score_home: 2, score_away: 1 });
  });

  it("已完赛场次改判必须传完整终场比分", async () => {
    const { env } = freshEnv();
    await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    const res = await finish(env, 800, {});
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("改判请传入完整终场比分");
  });

  it("改判翻转胜负并重建积分榜，审计记 match_rescore", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 800, { scoreHome: 2, scoreAway: 1 });
    const res = await finish(env, 800, { scoreHome: 0, scoreAway: 2 });
    expect(res.status).toBe(200);
    expect((await res.json()).winner).toBe(501);
    expect(lastAudit(sqlite, 800)?.action).toBe("match_rescore");
    expect(standingOf(sqlite, 70, 500)).toMatchObject({ won: 0, lost: 1, pts: 0, gf: 0, ga: 2 });
    expect(standingOf(sqlite, 70, 501)).toMatchObject({ won: 1, lost: 0, pts: 3, gf: 2, ga: 0 });
  });

  it("轮空场不能报分", async () => {
    const { env } = freshEnv();
    const res = await finish(env, 802, { scoreHome: 1, scoreAway: 0 });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("轮空场无需报分");
  });

  it("归档赛事的比分锁定", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE tournament SET status = 'archived' WHERE id = 7").run();
    const res = await finish(env, 800, { scoreHome: 1, scoreAway: 0 });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("赛事已归档，比分已锁定");
    expect(matchOf(sqlite, 800).status).toBe("pending");
  });

  it("弃权（主队）：比分记 0:3、winner 判给客队、note 默认「主队弃权」", async () => {
    const { env, sqlite } = freshEnv();
    const res = await finish(env, 800, { walkoverSide: "home" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, winner: 501, regenerated: false });
    expect(matchOf(sqlite, 800)).toMatchObject({
      score_home: 0,
      score_away: 3,
      winner_entry_id: 501,
      walkover_side: "home",
      note: "主队弃权",
    });
    expect(lastAudit(sqlite, 800)?.action).toBe("match_walkover");
    expect(standingOf(sqlite, 70, 500)).toMatchObject({ lost: 1, pts: 0 });
    expect(standingOf(sqlite, 70, 501)).toMatchObject({ won: 1, pts: 3 });
  });

  it("弃权（客队）：比分记 3:0、winner 判给主队、note 默认「客队弃权」", async () => {
    const { env, sqlite } = freshEnv();
    const res = await finish(env, 800, { walkoverSide: "away" });
    expect((await res.json()).winner).toBe(500);
    expect(matchOf(sqlite, 800)).toMatchObject({
      score_home: 3,
      score_away: 0,
      walkover_side: "away",
      note: "客队弃权",
    });
  });

  it("弃权（双方）：0:0、双方各记一负、进失球不计", async () => {
    const { env, sqlite } = freshEnv();
    const res = await finish(env, 800, { walkoverSide: "both" });
    expect((await res.json()).winner).toBe(null);
    expect(matchOf(sqlite, 800)).toMatchObject({
      score_home: 0,
      score_away: 0,
      walkover_side: "both",
      note: "双方弃权",
    });
    for (const entryId of [500, 501]) {
      expect(standingOf(sqlite, 70, entryId)).toMatchObject({
        played: 1,
        lost: 1,
        pts: 0,
        gf: 0,
        ga: 0,
      });
    }
  });

  it("弃权备注：trim 后取用、最多 60 字", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 800, { walkoverSide: "home", walkoverNote: `  ${"备".repeat(70)}  ` });
    expect(matchOf(sqlite, 800).note?.length).toBe(60);
    expect(matchOf(sqlite, 800).note?.startsWith("备")).toBe(true); // 先 trim 掉首尾空格再截断
    expect(matchOf(sqlite, 801).status).toBe("pending"); // 只动本场，同阶段其它场次不受影响
  });

  it("非法弃权方 → 400", async () => {
    const { env } = freshEnv();
    const res = await finish(env, 800, { walkoverSide: "referee" });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("弃权方必须是 home / away / both");
  });

  it("改判普通比分同时清掉弃权标记与备注", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 800, { walkoverSide: "both" });
    const res = await finish(env, 800, { scoreHome: 2, scoreAway: 0 });
    expect(res.status).toBe(200);
    expect((await res.json()).winner).toBe(500);
    expect(lastAudit(sqlite, 800)?.action).toBe("match_rescore");
    const m = matchOf(sqlite, 800);
    expect(m.walkover_side).toBe("");
    expect(m.note).toBe(null);
    expect(standingOf(sqlite, 70, 500)).toMatchObject({ won: 1, pts: 3, gf: 2 });
  });

  it("淘汰赛平局必须录点球比分才能定晋级", async () => {
    const { env } = freshEnv();
    const res = await finish(env, 810, { scoreHome: 1, scoreAway: 1 });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("淘汰赛平局需录入点球比分才能定晋级");
  });

  it("点球比分相同 → 400", async () => {
    const { env } = freshEnv();
    const res = await finish(env, 810, { scoreHome: 1, scoreAway: 1, penHome: 4, penAway: 4 });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("点球比分不能相同");
  });

  it("淘汰赛点球决胜：winner 判给点球胜方", async () => {
    const { env, sqlite } = freshEnv();
    const res = await finish(env, 810, { scoreHome: 1, scoreAway: 1, penHome: 5, penAway: 4 });
    expect(res.status).toBe(200);
    expect((await res.json()).winner).toBe(500);
    expect(matchOf(sqlite, 810)).toMatchObject({
      score_home: 1,
      score_away: 1,
      pen_home: 5,
      pen_away: 4,
      winner_entry_id: 500,
    });
    // 淘汰阶段不产出积分榜
    expect(sqlAll(sqlite, "SELECT id FROM standing WHERE stage_id = 72").length).toBe(0);
  });

  it("淘汰赛双方弃权必须指定晋级方", async () => {
    const { env, sqlite } = freshEnv();
    const bad = await finish(env, 810, { walkoverSide: "both" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).message).toBe("双方弃权的淘汰赛必须指定晋级方");
    expect(matchOf(sqlite, 810).status).toBe("pending");

    const ok = await finish(env, 810, { walkoverSide: "both", winnerEntryId: 501 });
    expect(ok.status).toBe(200);
    expect((await ok.json()).winner).toBe(501);
    expect(matchOf(sqlite, 810)).toMatchObject({ winner_entry_id: 501, walkover_side: "both" });
  });

  it("晋级器回填下游对阵：两场首轮都决出后决赛才落位", async () => {
    const { env, sqlite } = freshEnv();
    await finish(env, 810, { scoreHome: 1, scoreAway: 0 });
    expect(matchOf(sqlite, 812).home_entry_id).toBe(null); // 另一场未决出 → 不回填

    const res = await finish(env, 811, { scoreHome: 0, scoreAway: 2 });
    expect(res.status).toBe(200);
    const final = matchOf(sqlite, 812);
    expect([final.home_entry_id, final.away_entry_id]).toEqual([500, 503]);
    expect(final.status).toBe("pending");
  });

  it("下游场次已开打且需换人 → 409，且终场写入回滚、审计不落", async () => {
    const { env, sqlite } = freshEnv();
    // 决赛已开打（status=live），且场上是「错误」的晋级方
    sqlite.prepare("DELETE FROM match WHERE stage_id = 72").run();
    const m = sqlite.prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
       VALUES (?, 72, ?, ?, NULL, ?, ?, ?, ?, ?, '')`
    );
    m.run(820, 1, 1, 500, 501, "pending", null, null);
    // 虚拟位场：away 为空 + winner 预填，晋级器据此判定该 slot 已决出
    m.run(821, 1, 2, 502, null, "pending", 502, null);
    m.run(822, 2, 1, 503, 502, "live", null, null);

    const res = await finish(env, 820, { scoreHome: 1, scoreAway: 0 });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toBe("后续场次已开打，晋级对阵无法更新");

    // 终场写入必须回滚：残留一场 finished 会让积分/晋级漂在错误状态
    expect(matchOf(sqlite, 820)).toMatchObject({
      status: "pending",
      score_home: null,
      score_away: null,
      winner_entry_id: null,
    });
    expect(matchOf(sqlite, 822)).toMatchObject({ home_entry_id: 503, away_entry_id: 502, status: "live" });
    expect(sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM audit_log")!.n).toBe(0);
    // 缺陷 D2 已修：回滚逐列复原，含 finished_at —— 比赛回到「从未完赛」的干净状态
    expect(matchOf(sqlite, 820).finished_at).toBeNull();
  });

  it("改判冲突回滚：finished_at 恢复改动前的旧时间戳", async () => {
    const { env, sqlite } = freshEnv();
    // 820 已完赛（曾有终场时间戳），822 已开打且场上与晋级方（500）不同
    sqlite.prepare("DELETE FROM match WHERE stage_id = 72").run();
    const m = sqlite.prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status,
                          winner_entry_id, note, walkover_side, score_home, score_away, finished_at)
       VALUES (?, 72, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    m.run(820, 1, 1, 500, 501, "finished", 500, null, "", 2, 0, "2026-01-01T00:00:00.000Z");
    m.run(821, 1, 2, 502, null, "pending", 502, null, "", null, null, null);
    m.run(822, 2, 1, 503, 502, "live", null, null, "", null, null, null);

    const res = await finish(env, 820, { scoreHome: 1, scoreAway: 0 });
    expect(res.status).toBe(409);

    // 改判失败 = 从未发生过这次改判：比分/状态/时间戳全部回到写前状态
    expect(matchOf(sqlite, 820)).toMatchObject({
      status: "finished",
      score_home: 2,
      score_away: 0,
      winner_entry_id: 500,
      finished_at: "2026-01-01T00:00:00.000Z",
    });
  });

  it("阶段收官自动生成下一阶段首轮：取人读的是重算后的最新积分榜", async () => {
    const { env, sqlite } = freshEnv();
    // 循环赛阶段只留 4 场（不做完整单循环，代码只校验「全部完赛」）
    sqlite.prepare("DELETE FROM match WHERE stage_id IN (70, 72)").run();
    // 淘汰赛不再自动生成；把下一阶段设为循环赛，继续覆盖「回填取人必须读重算后的积分榜」这条路径
    sqlite
      .prepare("UPDATE stage SET kind = 'round_robin', config_json = ? WHERE id = 72")
      .run('{"loops":1,"source":{"take":2}}');
    const m = sqlite.prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
       VALUES (?, 70, ?, ?, NULL, ?, ?, 'pending', NULL, NULL, '')`
    );
    m.run(800, 1, 1, 500, 501);
    m.run(801, 1, 2, 500, 503);
    m.run(802, 2, 1, 502, 501);
    m.run(803, 2, 2, 502, 503);

    const first = await finish(env, 800, { scoreHome: 1, scoreAway: 0 });
    expect((await first.json()).regenerated).toBe(false); // 阶段未收官 → 不生成
    await finish(env, 801, { scoreHome: 1, scoreAway: 0 });
    await finish(env, 802, { scoreHome: 0, scoreAway: 1 }); // 501 胜
    // 此刻 standing 表：500 = 6 分，501 = 3 分（净胜 0），502/503 各 0 分 → 第 2 名 = 501
    expect(standingOf(sqlite, 70, 500)).toMatchObject({ pts: 6 });
    expect(standingOf(sqlite, 70, 501)).toMatchObject({ pts: 3, gf: 1, ga: 1 });

    const last = await finish(env, 803, { scoreHome: 0, scoreAway: 3 }); // 503 胜
    expect((await last.json()).regenerated).toBe(true);

    // 真实名次应为 500(6分) → 503(3分, 净胜+2) → 501(3分, 净胜0)：第 2 名是 503
    const fresh = await app.request(
      "/api/admin/tournaments/7/standings",
      { headers: { Cookie: "whl_session=tok-admin" } },
      env
    );
    const board = (await fresh.json()) as {
      standings: { stageId: number; groups: { rows: { entryId: number; rank: number }[] }[] }[];
    };
    const rows = board.standings.find((s) => s.stageId === 70)!.groups[0].rows;
    expect(rows.map((r) => r.entryId)).toEqual([500, 503, 501, 502]);
    expect(rows.find((r) => r.entryId === 503)!.rank).toBe(2);

    const created = sqlAll<{ home_entry_id: number | null; away_entry_id: number | null }>(
      sqlite,
      "SELECT home_entry_id, away_entry_id FROM match WHERE stage_id = 72"
    );
    expect(created.length).toBe(1);
    // 回填取人必须发生在积分重算落库之后：末轮 503 3:0 反超 501 的净胜球，
    // 第 2 名是 503 —— 若读到重算前的旧快照会把 501 写进对阵（缺陷 D1）。
    // 循环赛目标池子会被 shuffle，故只钉取到的集合。
    expect([created[0].home_entry_id, created[0].away_entry_id].sort((a, b) => a! - b!)).toEqual([500, 503]);
  });

  it("阶段收官但末轮不改变取人区间名次：回填结果不受重算时序影响", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("DELETE FROM match WHERE stage_id IN (70, 72)").run();
    // 淘汰赛不再自动生成；把下一阶段设为循环赛，继续覆盖「回填取人必须读重算后的积分榜」这条路径
    sqlite
      .prepare("UPDATE stage SET kind = 'round_robin', config_json = ? WHERE id = 72")
      .run('{"loops":1,"source":{"take":2}}');
    const m = sqlite.prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
       VALUES (?, 70, ?, ?, NULL, ?, ?, 'pending', NULL, NULL, '')`
    );
    m.run(800, 1, 1, 500, 501);
    m.run(801, 1, 2, 500, 503);
    m.run(802, 2, 1, 502, 501);
    m.run(803, 2, 2, 502, 503);

    await finish(env, 800, { scoreHome: 1, scoreAway: 0 });
    await finish(env, 801, { scoreHome: 1, scoreAway: 0 });
    await finish(env, 802, { scoreHome: 0, scoreAway: 1 }); // 501 胜 → 501 稳居第 2
    // 收官场打平：501 仍第 2（500=6 分 → 501=3 分 → 502/503 各 1 分）
    const last = await finish(env, 803, { scoreHome: 0, scoreAway: 0 });
    expect((await last.json()).regenerated).toBe(true);

    const created = sqlAll<{ home_entry_id: number | null; away_entry_id: number | null }>(
      sqlite,
      "SELECT home_entry_id, away_entry_id FROM match WHERE stage_id = 72"
    );
    expect(created.length).toBe(1);
    expect([created[0].home_entry_id, created[0].away_entry_id].sort((a, b) => a! - b!)).toEqual([500, 501]);
  });

  it("收官生成后改判改变名次：返回 rebuiltStageIds 并写 stage_autofill_rebuild 审计", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("DELETE FROM match WHERE stage_id IN (70, 72)").run();
    sqlite
      .prepare("UPDATE stage SET kind = 'round_robin', config_json = ? WHERE id = 72")
      .run('{"loops":1,"source":{"take":2}}');
    const m = sqlite.prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
       VALUES (?, 70, ?, ?, NULL, ?, ?, 'pending', NULL, NULL, '')`
    );
    m.run(800, 1, 1, 500, 501);
    m.run(801, 1, 2, 500, 503);
    m.run(802, 2, 1, 502, 501);
    m.run(803, 2, 2, 502, 503);

    await finish(env, 800, { scoreHome: 1, scoreAway: 0 });
    await finish(env, 801, { scoreHome: 1, scoreAway: 0 });
    await finish(env, 802, { scoreHome: 0, scoreAway: 1 }); // 501 胜
    // 803 收官 → 第 2 名是 503，自动生成 72 的首轮
    const generated = await finish(env, 803, { scoreHome: 0, scoreAway: 3 });
    const generatedBody = (await generated.json()) as { regenerated?: boolean; rebuiltStageIds?: number[] };
    expect(generatedBody.regenerated).toBe(true);
    // 首次生成不是重建：字段缺席，现有精确 body 断言不受影响
    expect(generatedBody.rebuiltStageIds).toBeUndefined();

    // 改判 801：503 两球胜 500 → 名次变成 503 / 501 / 500 / 502，
    // 下游 72 只有 pending 且未排期的场次 → 按新名册清空重建
    const res = await finish(env, 801, { scoreHome: 0, scoreAway: 2 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      winner: 503,
      regenerated: true,
      rebuiltStageIds: [72],
    });
    const created = sqlAll<{ home_entry_id: number | null; away_entry_id: number | null }>(
      sqlite,
      "SELECT home_entry_id, away_entry_id FROM match WHERE stage_id = 72"
    );
    expect(created.length).toBe(1);
    expect([created[0].home_entry_id, created[0].away_entry_id].sort((a, b) => a! - b!)).toEqual([501, 503]);

    // 审计与 DELETE + INSERT 同批提交：target 是触发重建的终场场次，detail 带阶段 id
    const audits = sqlAll<{ action: string; target_id: number; detail_json: string }>(
      sqlite,
      "SELECT action, target_id, detail_json FROM audit_log WHERE action = 'stage_autofill_rebuild'"
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].target_id).toBe(801);
    expect(JSON.parse(audits[0].detail_json)).toEqual({ stageIds: [72] });
  });
});

// ---------------------------------------------------------------------------
// 事件录入：POST / PUT / DELETE / GET /api/admin/matches/:id/events
// 这是比分与纪律数据的唯一人工来源（live 时实时累计、终场不传比分时也读它），
// 而 red_2y 由「同场第二张黄牌」派生、直接喂给停赛重放 —— 所以校验顺序也要钉住。
function addPlayers(sqlite: DatabaseSync) {
  insertPlayer(sqlite, { id: 1, teamId: 10, name: "甲射手", number: "9" });
  insertPlayer(sqlite, { id: 2, teamId: 10, name: "甲助攻", number: "7" });
  insertPlayer(sqlite, { id: 3, teamId: 11, name: "乙球员", number: "4" });
  insertPlayer(sqlite, { id: 4, teamId: 12, name: "丙球员", number: "5" });
  insertPlayer(sqlite, { id: 5, teamId: 13, name: "丁球员", number: "6" });
}

const EVENT_HEADERS = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
const eventUrl = (matchId: number) => `/api/admin/matches/${matchId}/events`;
const postEvent = (env: Env, matchId: number, body: Record<string, unknown>) =>
  post(env, eventUrl(matchId), body);
const putEvent = (env: Env, matchId: number, eventId: number, body: Record<string, unknown>) =>
  app.request(
    `${eventUrl(matchId)}/${eventId}`,
    { method: "PUT", headers: EVENT_HEADERS, body: JSON.stringify(body) },
    env
  );
const delEvent = (env: Env, matchId: number, eventId: number) =>
  app.request(`${eventUrl(matchId)}/${eventId}`, { method: "DELETE", headers: EVENT_HEADERS }, env);
const eventsOf = (sqlite: DatabaseSync, matchId: number) =>
  sqlAll<{
    id: number;
    entry_id: number;
    player_id: number | null;
    assist_player_id: number | null;
    type: string;
    method: string | null;
    assist_method: string | null;
    minute: number | null;
    created_by: number;
  }>(
    sqlite,
    "SELECT id, entry_id, player_id, assist_player_id, type, method, assist_method, minute, created_by FROM match_event WHERE match_id = ? ORDER BY id",
    matchId
  );
const auditOf = (sqlite: DatabaseSync, targetId: number, action: string) =>
  sqlGet<{ detail_json: string }>(
    sqlite,
    "SELECT detail_json FROM audit_log WHERE target_id = ? AND action = ? ORDER BY id DESC LIMIT 1",
    targetId,
    action
  );

describe("scoring 事件录入（events）", () => {
  it("pending 场不能录事件；分钟范围的校验排在比赛状态之前", async () => {
    const { env } = freshEnv();
    const res = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1 });
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("比赛还没开打，开赛后才能录事件");

    const bad = await postEvent(env, 800, { type: "goal", entryId: 500, minute: 301 });
    expect(bad.status).toBe(400);
    expect((await bad.json()).message).toBe("分钟数应在 0-300 之间");
  });

  it("live 场录事件实时累计比分（乌龙球记对方），比分列此时不动", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const g = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, minute: 10 });
    expect(await g.json()).toEqual({ ok: true, scoreHome: 1, scoreAway: 0 });

    const og = await postEvent(env, 800, { type: "own_goal", entryId: 501, playerId: 3, minute: 20 });
    expect(await og.json()).toEqual({ ok: true, scoreHome: 2, scoreAway: 0 });

    const pen = await postEvent(env, 800, { type: "pen_goal", entryId: 501, playerId: 3, minute: 30 });
    expect(await pen.json()).toEqual({ ok: true, scoreHome: 2, scoreAway: 1 });

    // 实时比分只是派生值：match.score_* 仍为 null，只有 finish 才落库
    const m = matchOf(sqlite, 800);
    expect([m.score_home, m.score_away]).toEqual([null, null]);
    expect(eventsOf(sqlite, 800).map((e) => [e.type, e.entry_id, e.player_id, e.minute, e.created_by])).toEqual([
      ["goal", 500, 1, 10, 1],
      ["own_goal", 501, 3, 20, 1],
      ["pen_goal", 501, 3, 30, 1],
    ]);
    // 每条事件各写一行 event_create 审计，detail 带事件归属（最新一条是点球进球）
    expect(auditOf(sqlite, 800, "event_create")?.detail_json).toBe(
      JSON.stringify({
        type: "pen_goal",
        entryId: 501,
        playerId: 3,
        assistPlayerId: null,
        method: null,
        assist_method: null,
        minute: 30,
      })
    );
  });

  it("同场第二张黄牌自动转存 red_2y 并提示停赛场数，之后该球员再吃牌被拒", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const first = await postEvent(env, 800, { type: "yellow", entryId: 500, playerId: 1, minute: 15 });
    expect(await first.json()).toEqual({ ok: true, scoreHome: 0, scoreAway: 0 });

    const second = await postEvent(env, 800, { type: "yellow", entryId: 500, playerId: 1, minute: 40 });
    expect(await second.json()).toEqual({
      ok: true,
      scoreHome: 0,
      scoreAway: 0,
      notice: "第 2 张黄牌已自动记录为两黄变一红（停赛 1 场）",
    });
    expect(eventsOf(sqlite, 800).map((e) => e.type)).toEqual(["yellow", "red_2y"]);
    expect(auditOf(sqlite, 800, "event_create")?.detail_json).toContain('"red2y":true');

    for (const type of ["yellow", "red"]) {
      const res = await postEvent(env, 800, { type, entryId: 500, playerId: 1 });
      expect(res.status, type).toBe(400);
      expect((await res.json()).message).toBe("该球员本场已被罚下，如需更正请先删除红牌事件");
    }
  });

  it("球员与助攻的归属、组合校验（跨队 / 非进球记助攻 / 助攻缺射手 / 自我助攻）", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const cases: [Record<string, unknown>, string][] = [
      [{ type: "goal", entryId: 500, playerId: 3 }, "进球球员不属于该球队"],
      [{ type: "goal", entryId: 500, playerId: 1, assistPlayerId: 3 }, "助攻球员不属于该球队"],
      [{ type: "goal", entryId: 500, playerId: 1, assistPlayerId: 1 }, "助攻球员不能和进球球员是同一人"],
      [{ type: "yellow", entryId: 500, playerId: 1, assistPlayerId: 2 }, "只有进球和点球进球可以记助攻"],
      [{ type: "goal", entryId: 500, assistPlayerId: 2 }, "记助攻需要先选择进球球员"],
      [{ type: "goal", entryId: 502, playerId: 4 }, "该球队不在本场对阵中"],
    ];
    for (const [body, message] of cases) {
      const res = await postEvent(env, 800, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).message, JSON.stringify(body)).toBe(message);
    }
    expect(eventsOf(sqlite, 800)).toHaveLength(0);
  });

  it("事件类型白名单（red_2y 不开放手选）与 entryId 必填", async () => {
    const { env } = freshEnv();
    for (const type of ["red_2y", "goal2", ""]) {
      const res = await postEvent(env, 800, { type, entryId: 500 });
      expect(res.status, type).toBe(400);
      expect((await res.json()).message).toBe(
        "事件类型必须是 goal / pen_goal / pen_miss / own_goal / injury_minor / injury_major / yellow / red"
      );
    }
    const noEntry = await postEvent(env, 800, { type: "goal" });
    expect(noEntry.status).toBe(400);
    expect((await noEntry.json()).message).toBe("缺少所属球队 entryId");
  });

  it("删除事件：live 实时比分回退 + event_delete 审计；不存在 404", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);
    await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1 });
    const eventId = eventsOf(sqlite, 800)[0].id;

    const res = await delEvent(env, 800, eventId);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, scoreHome: 0, scoreAway: 0 });
    expect(eventsOf(sqlite, 800)).toHaveLength(0);
    // 审计记录被删事件的完整快照，便于回溯误删
    expect(auditOf(sqlite, 800, "event_delete")?.detail_json).toBe(
      JSON.stringify({ eventId, type: "goal", entryId: 500, playerId: 1, minute: null })
    );

    const again = await delEvent(env, 800, eventId);
    expect(again.status).toBe(404);
    expect((await again.json()).message).toBe("事件不存在");
  });

  it("编辑事件：纪律计数排除自身（黄牌改回黄牌不会误转 red_2y），改类型生效并留 before/after 审计", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);
    await postEvent(env, 800, { type: "yellow", entryId: 500, playerId: 1, minute: 15 });
    const eventId = eventsOf(sqlite, 800)[0].id;

    // 计数 SQL 带 `id != ?`：保留原球员改分钟不会被自己那张黄牌顶成 red_2y
    const edit = await putEvent(env, 800, eventId, { type: "yellow", entryId: 500, playerId: 1, minute: 45 });
    expect(edit.status).toBe(200);
    expect(await edit.json()).toEqual({ ok: true, scoreHome: 0, scoreAway: 0 });
    expect(eventsOf(sqlite, 800)[0]).toMatchObject({ type: "yellow", minute: 45 });

    const audit = auditOf(sqlite, 800, "event_update")?.detail_json ?? "";
    expect(audit).toContain('"before"');
    expect(audit).toContain('"minute":45');

    // 改成直红确实落库：之后该球员再吃牌被拒
    const toRed = await putEvent(env, 800, eventId, { type: "red", entryId: 500, playerId: 1 });
    expect(toRed.status).toBe(200);
    expect(eventsOf(sqlite, 800)[0].type).toBe("red");
    expect((await postEvent(env, 800, { type: "yellow", entryId: 500, playerId: 1 })).status).toBe(400);
  });

  it("伤病事件挂着伤停登记时不许改类型（409），删事件也要先撤登记（409 injury_exists_in_event）", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);
    await postEvent(env, 800, { type: "injury_major", entryId: 500, playerId: 1, minute: 25 });
    const eventId = eventsOf(sqlite, 800)[0].id;
    sqlite
      .prepare(
        "INSERT INTO injury (id, team_id, player_id, event_id, injury_name, created_by) VALUES (901, 10, 1, ?, '大腿拉伤', 1)"
      )
      .run(eventId);

    const res = await putEvent(env, 800, eventId, { type: "goal", entryId: 500, playerId: 1 });
    expect(res.status).toBe(409);
    expect((await res.json()).message).toBe("该事件挂着伤停登记，请先在伤停管理里撤销登记再改类型");

    // spec 2026-12-05 §10.8：登记还在时删事件直接 409，不再靠 FK 级联静默撤销登记
    const del = await delEvent(env, 800, eventId);
    expect(del.status).toBe(409);
    expect(await del.json()).toEqual({
      message: "该伤病事件已建伤停登记，请先在伤停管理里撤销登记再删除事件",
      code: "injury_exists_in_event",
      injuryIds: [901],
    });
    expect(eventsOf(sqlite, 800)).toHaveLength(1); // 事件行没被删掉
    expect(sqlGet(sqlite, "SELECT id FROM injury WHERE id = 901")).toBeDefined();

    // 撤掉登记后才放行
    sqlite.prepare("DELETE FROM injury WHERE id = 901").run();
    const retry = await delEvent(env, 800, eventId);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true, scoreHome: 0, scoreAway: 0 });
    expect(eventsOf(sqlite, 800)).toHaveLength(0);
  });

  it("GET 事件列表：按 id 升序并返回完整字段", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);
    await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, minute: 5 });
    await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 2, assistPlayerId: 1, minute: 9 });

    const res = await app.request(eventUrl(800), { headers: EVENT_HEADERS }, env);
    expect(res.status).toBe(200);
    const { events } = (await res.json()) as { events: Array<Record<string, unknown>> };
    expect(events.map((e) => [e.type, e.playerId, e.assistPlayerId, e.minute])).toEqual([
      ["goal", 1, null, 5],
      ["goal", 2, 1, 9],
    ]);
    expect(events[0].matchId).toBe(800);
  });
});

// ---------------------------------------------------------------------------
// 进球方式 / 助攻方式（method / assist_method，迁移 0038）的录入端校验与读写通路。
// 规则照 docs/news-method-copybank.md §1：两列仅 goal 可带（pen_goal / own_goal 拒绝）；
// solo 与 free_kick（直接打门）不记助攻；assist_method 仅在选了助攻人时允许；
// 取值必须命中 shared/methods.ts 词表，禁自由文本。
const methodColsOf = (sqlite: DatabaseSync, id: number) =>
  sqlGet<{ method: string | null; assist_method: string | null }>(
    sqlite,
    "SELECT method, assist_method FROM match_event WHERE id = ?",
    id
  );

describe("scoring 进球方式/助攻方式（method）", () => {
  it("合法 goal+method+assist_method 通过：落库、event_create 审计、GET 读回", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const res = await postEvent(env, 800, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      method: "header",
      assist_method: "cross_45",
      minute: 12,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, scoreHome: 1, scoreAway: 0 });

    const eventId = eventsOf(sqlite, 800)[0].id;
    expect(methodColsOf(sqlite, eventId)).toEqual({ method: "header", assist_method: "cross_45" });
    const audit = auditOf(sqlite, 800, "event_create")?.detail_json ?? "";
    expect(audit).toContain('"method":"header"');
    expect(audit).toContain('"assist_method":"cross_45"');

    // 读写通路：GET /:id/events 带回 method / assistMethod
    const list = await app.request(eventUrl(800), { headers: EVENT_HEADERS }, env);
    const { events } = (await list.json()) as { events: Array<Record<string, unknown>> };
    expect(events[0]).toMatchObject({ method: "header", assistMethod: "cross_45" });
  });

  it("pen_goal / own_goal / 其余类型带两列 → 400；点球进球仍可记助攻人但不可记助攻方式", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const pen = await postEvent(env, 800, { type: "pen_goal", entryId: 500, playerId: 1, method: "header" });
    expect(pen.status).toBe(400);
    expect((await pen.json()).message).toBe("只有进球可以记进球方式");

    const og = await postEvent(env, 800, { type: "own_goal", entryId: 500, playerId: 1, method: "header" });
    expect(og.status).toBe(400);
    expect((await og.json()).message).toBe("只有进球可以记进球方式");

    const ogAssistMethod = await postEvent(env, 800, { type: "own_goal", entryId: 500, playerId: 1, assist_method: "cross_45" });
    expect(ogAssistMethod.status).toBe(400);
    expect((await ogAssistMethod.json()).message).toBe("只有进球可以记助攻方式");

    const yellow = await postEvent(env, 800, { type: "yellow", entryId: 500, playerId: 1, method: "header" });
    expect(yellow.status).toBe(400);
    expect((await yellow.json()).message).toBe("只有进球可以记进球方式");

    // 点球进球 + 助攻方式：助攻人本身合法，但 assist_method 仅限运动战进球
    const penAssistMethod = await postEvent(env, 800, {
      type: "pen_goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      assist_method: "cross_45",
    });
    expect(penAssistMethod.status).toBe(400);
    expect((await penAssistMethod.json()).message).toBe("只有进球可以记助攻方式");
    const penAssistOk = await postEvent(env, 800, { type: "pen_goal", entryId: 500, playerId: 1, assistPlayerId: 2 });
    expect(penAssistOk.status).toBe(200);
    expect(eventsOf(sqlite, 800)).toHaveLength(1); // 前面全是 400，只有这条落库
  });

  it("solo / free_kick 拒绝助攻人与助攻方式；不带助攻时合法落库", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const soloAssist = await postEvent(env, 800, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      method: "solo",
    });
    expect(soloAssist.status).toBe(400);
    expect((await soloAssist.json()).message).toBe("个人一条龙与任意球直接不记助攻");

    const fkAssistMethod = await postEvent(env, 800, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      method: "free_kick",
      assist_method: "cross_45",
    });
    expect(fkAssistMethod.status).toBe(400);
    expect((await fkAssistMethod.json()).message).toBe("个人一条龙与任意球直接不记助攻");

    const soloOk = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, method: "solo" });
    expect(soloOk.status).toBe(200);
    const eventId = eventsOf(sqlite, 800)[0].id;
    expect(methodColsOf(sqlite, eventId)).toEqual({ method: "solo", assist_method: null });
  });

  it("assist_method 没有助攻人 → 400；未知枚举值 → 400（禁自由文本）", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);

    const noAssist = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, assist_method: "cross_45" });
    expect(noAssist.status).toBe(400);
    expect((await noAssist.json()).message).toBe("记助攻方式需要先选择助攻球员");

    const badMethod = await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, method: "world_cup_winner" });
    expect(badMethod.status).toBe(400);
    expect((await badMethod.json()).message).toBe(`进球方式必须是 ${GOAL_METHODS.join(" / ")}`);

    const badAssistMethod = await postEvent(env, 800, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      assist_method: "banana",
    });
    expect(badAssistMethod.status).toBe(400);
    expect((await badAssistMethod.json()).message).toBe(`助攻方式必须是 ${ASSIST_METHODS.join(" / ")}`);
  });

  it("PUT 编辑补两列：UPDATE 生效、before/after 审计带新旧方式；不带 method 的编辑清空两列", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);
    await postEvent(env, 800, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      method: "header",
      assist_method: "cross_45",
    });
    const eventId = eventsOf(sqlite, 800)[0].id;

    const edit = await putEvent(env, 800, eventId, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      method: "curler",
      assist_method: "cutback",
      minute: 30,
    });
    expect(edit.status).toBe(200);
    expect(methodColsOf(sqlite, eventId)).toEqual({ method: "curler", assist_method: "cutback" });

    const audit = auditOf(sqlite, 800, "event_update")?.detail_json ?? "";
    expect(audit).toContain('"before"');
    expect(audit).toContain('"method":"header"'); // before 留旧方式
    expect(audit).toContain('"method":"curler"'); // after 记新方式
    expect(audit).toContain('"assist_method":"cutback"');

    // 编辑不传两列 = 显式清空（UPDATE 绑 NULL）
    const clear = await putEvent(env, 800, eventId, { type: "goal", entryId: 500, playerId: 1, minute: 45 });
    expect(clear.status).toBe(200);
    expect(methodColsOf(sqlite, eventId)).toEqual({ method: null, assist_method: null });
  });

  it("PUT 同样受校验约束：solo+助攻 / 非法枚举 / pen_goal 带方式都被拒", async () => {
    const { env, sqlite } = freshEnv();
    addPlayers(sqlite);
    await start(env, 800);
    await postEvent(env, 800, { type: "goal", entryId: 500, playerId: 1, assistPlayerId: 2, method: "header" });
    const eventId = eventsOf(sqlite, 800)[0].id;

    const soloAssist = await putEvent(env, 800, eventId, {
      type: "goal",
      entryId: 500,
      playerId: 1,
      assistPlayerId: 2,
      method: "solo",
    });
    expect(soloAssist.status).toBe(400);
    expect((await soloAssist.json()).message).toBe("个人一条龙与任意球直接不记助攻");

    const badEnum = await putEvent(env, 800, eventId, { type: "goal", entryId: 500, playerId: 1, method: "hat_trick" });
    expect(badEnum.status).toBe(400);
    expect((await badEnum.json()).message).toBe(`进球方式必须是 ${GOAL_METHODS.join(" / ")}`);

    const penMethod = await putEvent(env, 800, eventId, { type: "pen_goal", entryId: 500, playerId: 1, method: "header" });
    expect(penMethod.status).toBe(400);
    expect((await penMethod.json()).message).toBe("只有进球可以记进球方式");

    // 被拒的编辑都不落库：原事件原样保留
    expect(eventsOf(sqlite, 800)).toHaveLength(1);
    expect(methodColsOf(sqlite, eventId)).toEqual({ method: "header", assist_method: null });
  });
});
