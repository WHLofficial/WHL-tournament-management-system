// 积分榜全量重建与同分规则：worker/lib/standings.ts。
// 设计口径（TECH_DESIGN §6）是不做增量累加——每场报分/改判/扣分都整阶段删表重建。
// 这里钉四件事：
//   1) 计分口径：胜 3 平 1 负 0、点球决胜（平局 + 点胜 2 分 / 点负 1 分）、双弃权不给分不计进失球、
//      扣分可为负（points_deduction 记录表，整表替换，可只作用于某个阶段）
//   2) 重建幂等与作用域：改判只反映最后结果；只统计本阶段 finished 场次；榜单只列已重建过的阶段
//   3) 排序链：pts → gd → gf → 相互战绩 → seed，链可由赛事配置改写（开赛后也可改）
//   4) 分组边界：小组阶段按组隔离；循环赛阶段却按 entry.group_id 分子块编号（缺陷 D3）
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, insertPlayer, sqlAll, sqlGet } from "./d1";
import { drainFinish } from "./finishDrain";
import { readStandings } from "../worker/lib/standings";
import { readReadModel } from "../worker/lib/read-model";
import { runReadModelJob } from "../worker/lib/read-model-job";
import { computeDo, createDoCtx, type FakeDoCtx } from "./readModelFixtures";

type Env = Record<string, unknown>;

type StandingRow = {
  entryId: number;
  teamName: string;
  seed: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  penWon: number;
  penLost: number;
  pts: number;
  pointsDeducted: number;
  fairPlay: number;
  rank: number;
};

type StageBoard = {
  stageId: number;
  kind: "group" | "round_robin";
  name: string | null;
  groups: { groupId: number | null; name: string; rows: StandingRow[] }[];
};

type StandingDbRow = {
  entry_id: number;
  group_id: number | null;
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

// 两个赛事共用 8 支球队：
//   赛事 8「联赛」纯循环赛：报名 600–605（group_id 全 NULL）
//     阶段 80 循环赛 / 82 淘汰赛 / 83 排名赛
//   赛事 9「杯赛」小组赛：报名 610–615（610/611→A 组 900、612/613→B 组 901、614/615 无组）
//     阶段 81 小组赛 / 84 排名赛（兼具小组与循环赛阶段，用于复现缺陷 D3）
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
  const t = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
  );
  t.run(8, "联赛", "round_robin", iso);
  t.run(9, "杯赛", "group_knockout", iso);

  const s = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)"
  );
  s.run(80, 8, "round_robin", 1, "循环赛");
  s.run(82, 8, "elim", 2, "淘汰赛");
  s.run(83, 8, "round_robin", 3, "排名赛");
  s.run(81, 9, "group", 1, "小组赛");
  s.run(84, 9, "round_robin", 2, "排名赛");
  const g = sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (?, 81, ?, ?)');
  g.run(900, "A 组", 1);
  g.run(901, "B 组", 2);

  const e = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)"
  );
  let seed = 1;
  for (const teamId of [10, 11, 12, 13, 14, 15]) e.run(599 + seed, 8, teamId, seed, null), seed++;
  const groupOf = [900, 900, 901, 901, null, null];
  [10, 11, 12, 13, 14, 15].forEach((teamId, i) => e.run(610 + i, 9, teamId, i + 1, groupOf[i]));

  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-super", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const AUTH = { Cookie: "whl_session=tok-super", "Content-Type": "application/json" };

let nextMatchId = 800;
function addMatch(sqlite: DatabaseSync, stageId: number, home: number, away: number): number {
  const id = nextMatchId++;
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id, status, winner_entry_id, note, walkover_side)
       VALUES (?, ?, 1, 1, NULL, ?, ?, 'pending', NULL, NULL, '')`
    )
    .run(id, stageId, home, away);
  return id;
}

let nextEventId = 5000;
function addCard(
  sqlite: DatabaseSync,
  matchId: number,
  entryId: number,
  playerId: number | null,
  type: string
): number {
  const id = nextEventId++;
  sqlite
    .prepare(
      "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, ?, ?, ?, ?, 1, 1)"
    )
    .run(id, matchId, entryId, playerId, type);
  return id;
}

function addPlayer(sqlite: DatabaseSync, id: number): void {
  sqlite.prepare("INSERT INTO player (id, name) VALUES (?, ?)").run(id, `球员${id}`);
}

const finish = (env: Env, matchId: number, body: Record<string, unknown>): Promise<Response> =>
  app.request(
    `/api/admin/matches/${matchId}/finish`,
    { method: "POST", headers: AUTH, body: JSON.stringify(body) },
    env
  );

const patch = (env: Env, path: string, body: unknown) =>
  app.request(path, { method: "PATCH", headers: AUTH, body: JSON.stringify(body) }, env);

// 报分并断言受理，随后把后台终场阶段跑完——榜的最终状态在 drain 之后才可断言
async function shoot(env: Env, matchId: number, home: number, away: number, extra: Record<string, unknown> = {}) {
  const res = await finish(env, matchId, { scoreHome: home, scoreAway: away, ...extra });
  expect(res.status).toBe(202);
  await drainFinish(env, matchId);
}

async function boards(env: Env, tid = 8): Promise<StageBoard[]> {
  const res = await app.request(`/api/admin/tournaments/${tid}/standings`, { headers: AUTH }, env);
  expect(res.status).toBe(200);
  return ((await res.json()) as { standings: StageBoard[] }).standings;
}

async function boardOf(env: Env, stageId: number, tid = 8): Promise<StageBoard | undefined> {
  return (await boards(env, tid)).find((s) => s.stageId === stageId);
}

// 榜单上出现的参赛方次序（跨组按返回次序拼接）
async function orderOf(env: Env, stageId: number, tid = 8): Promise<number[]> {
  const b = await boardOf(env, stageId, tid);
  return (b?.groups ?? []).flatMap((g) => g.rows.map((r) => r.entryId));
}

const dbRow = (sqlite: DatabaseSync, entryId: number, stageId = 80) =>
  sqlGet<StandingDbRow>(sqlite, "SELECT * FROM standing WHERE stage_id = ? AND entry_id = ?", stageId, entryId);

describe("积分榜重建：计分口径", () => {
  it("胜 3 平 1 负 0，进失球累计，未出场队伍记 0 行", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 3, 1);
    await shoot(env, addMatch(sqlite, 80, 602, 603), 0, 0);
    await shoot(env, addMatch(sqlite, 80, 600, 602), 1, 2);

    expect(dbRow(sqlite, 600)).toMatchObject({
      played: 2,
      won: 1,
      drawn: 0,
      lost: 1,
      pts: 3,
      gf: 4,
      ga: 3,
      group_id: null,
    });
    expect(dbRow(sqlite, 603)).toMatchObject({ played: 1, drawn: 1, pts: 1, gf: 0, ga: 0 });
    expect(dbRow(sqlite, 602)).toMatchObject({ played: 2, won: 1, drawn: 1, lost: 0, pts: 4, gf: 2, ga: 1 });
    // 从未出场的两支也必须有行（前端要显示 0 分排位）
    expect(dbRow(sqlite, 604)).toMatchObject({ played: 0, pts: 0, gf: 0, ga: 0 });

    const b = await boardOf(env, 80);
    expect(b?.kind).toBe("round_robin");
    expect(b?.groups).toHaveLength(1); // 循环赛单组（groupId=null）
    expect(b?.groups[0].rows).toHaveLength(6);
    expect(b?.groups[0].rows.find((r) => r.entryId === 600)?.teamName).toBe("甲队");
    expect(b?.groups[0].rows.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("点球决胜：双方记平局，点胜 +2 分、点负 +1 分", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 1, 1, { penHome: 5, penAway: 4 });
    expect(dbRow(sqlite, 600)).toMatchObject({ drawn: 1, pen_won: 1, pen_lost: 0, pts: 2, gf: 1, ga: 1 });
    expect(dbRow(sqlite, 601)).toMatchObject({ drawn: 1, pen_won: 0, pen_lost: 1, pts: 1, gf: 1, ga: 1 });
  });

  it("双方弃权：各记一场负、0 分，进失球不计", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 0, 0, { walkoverSide: "both" });
    expect(dbRow(sqlite, 600)).toMatchObject({ played: 1, lost: 1, pts: 0, gf: 0, ga: 0 });
    expect(dbRow(sqlite, 601)).toMatchObject({ played: 1, lost: 1, pts: 0, gf: 0, ga: 0 });
    expect(dbRow(sqlite, 602)).toMatchObject({ played: 0, pts: 0 });
  });

  it("单方弃权：按 0:3 真实计分（胜方 +3 分与净胜球）", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 0, 0, { walkoverSide: "home" });
    expect(dbRow(sqlite, 600)).toMatchObject({ played: 1, lost: 1, pts: 0, gf: 0, ga: 3 });
    expect(dbRow(sqlite, 601)).toMatchObject({ played: 1, won: 1, pts: 3, gf: 3, ga: 0 });
  });

  it("两回合交锋各算一场：主客各胜一场时同分，互相战绩也按两回合合计", async () => {
    const { env, sqlite } = freshEnv();
    const leg1 = addMatch(sqlite, 80, 600, 601);
    const leg2 = addMatch(sqlite, 80, 601, 600);
    sqlite.prepare("UPDATE match SET leg = 1 WHERE id = ?").run(leg1);
    sqlite.prepare("UPDATE match SET leg = 2 WHERE id = ?").run(leg2);
    await shoot(env, leg1, 1, 0);
    await shoot(env, leg2, 1, 0); // 第二回合主客互换，600 客场 1:0 取胜

    // 若把两回合当成一场（按对阵去重），这里就会是 played 1 / pts 3
    expect(dbRow(sqlite, 600)).toMatchObject({ played: 2, won: 1, lost: 1, pts: 3, gf: 1, ga: 1 });
    expect(dbRow(sqlite, 601)).toMatchObject({ played: 2, won: 1, lost: 1, pts: 3, gf: 1, ga: 1 });
    // 互相战绩把两回合都算进去（各 3 分、净胜球 0），咬平后回落到种子位
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]);
  });
});

describe("积分榜重建：幂等与作用域", () => {
  it("改判只反映最后结果（重建而非累加）", async () => {
    const { env, sqlite } = freshEnv();
    const mid = addMatch(sqlite, 80, 600, 601);
    await shoot(env, mid, 2, 0);
    expect(dbRow(sqlite, 600)).toMatchObject({ played: 1, won: 1, pts: 3, gf: 2, ga: 0 });

    await shoot(env, mid, 0, 2);
    expect(dbRow(sqlite, 600)).toMatchObject({ played: 1, won: 0, lost: 1, pts: 0, gf: 0, ga: 2 });
    expect(dbRow(sqlite, 601)).toMatchObject({ played: 1, won: 1, pts: 3, gf: 2, ga: 0 });
    expect(sqlAll(sqlite, "SELECT id FROM standing WHERE stage_id = 80")).toHaveLength(6);
  });

  it("只统计本阶段 finished 场次：他阶段战绩与 pending 场次都不入账", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 4, 0);
    addMatch(sqlite, 80, 600, 602); // 未开打
    const other = addMatch(sqlite, 83, 600, 603);
    await shoot(env, other, 0, 5);

    expect(dbRow(sqlite, 600, 80)).toMatchObject({ played: 1, pts: 3, gf: 4, ga: 0 });
    expect(dbRow(sqlite, 600, 83)).toMatchObject({ played: 1, pts: 0, gf: 0, ga: 5 });
    expect(dbRow(sqlite, 603, 80)).toMatchObject({ played: 0, pts: 0 });
  });

  it("淘汰阶段不产出积分榜；下游积分阶段随终场重算补出零行榜", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 1, 0);
    await shoot(env, addMatch(sqlite, 82, 600, 601), 1, 0); // 淘汰赛：赢了也不产生 standing

    // 榜单读的是 standing 快照表：淘汰阶段 82 无榜；它后面的积分阶段 83
    // 由终场背景的 standings phase 一并重算（带入链要求下游跟着上游重算），
    // 虽然还没报分，也补出全员零行的榜
    expect((await boards(env)).map((s) => s.stageId)).toEqual([80, 83]);
    expect(dbRow(sqlite, 600, 83)).toMatchObject({ played: 0, pts: 0, gf: 0, ga: 0 });
  });
});

describe("积分榜重建：排序链", () => {
  it("默认链 pts → 净胜球 → 进球数 → 种子位", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 603), 3, 0); // 600: 3 分 净胜 +3 进 3
    await shoot(env, addMatch(sqlite, 80, 601, 604), 1, 0); // 601: 3 分 净胜 +1 进 1
    await shoot(env, addMatch(sqlite, 80, 602, 605), 1, 0); // 602: 3 分 净胜 +1 进 1
    // 601/602 净胜与进球完全相同，604/605 同为 0 分净胜 -1 进球 0，
    // 两对都没交过手（h2h 无从生效）→ 名次只能由种子位决定；603 净胜 -3 垫底
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 604, 605, 603]);
    expect((await boardOf(env, 80))!.groups[0].rows.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("相互战绩优先于种子位兜底（默认链含 h2h）", async () => {
    const { env, sqlite } = freshEnv();
    // 三队同积 3 分且净胜球都是 0：602 进球 3 排头名，600/601 同净胜同进球 → 直接对话定先后
    await shoot(env, addMatch(sqlite, 80, 600, 601), 0, 1); // 601 胜
    await shoot(env, addMatch(sqlite, 80, 600, 602), 2, 1); // 600 胜
    await shoot(env, addMatch(sqlite, 80, 601, 602), 1, 2); // 602 胜
    expect(dbRow(sqlite, 600)).toMatchObject({ pts: 3, gf: 2, ga: 2 });
    expect(dbRow(sqlite, 601)).toMatchObject({ pts: 3, gf: 2, ga: 2 });
    expect(dbRow(sqlite, 602)).toMatchObject({ pts: 3, gf: 3, ga: 3 });

    // 601 排在 600 之前 = h2h 生效（只比种子位会让 600 排前）
    expect(await orderOf(env, 80)).toEqual([602, 601, 600, 603, 604, 605]);
  });

  it("同分规则可配置：链可缩减；全非法值/空数组回退默认链，哨兵 [\"none\"] 表达不启用（缺陷 D4）", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 0, 1);
    await shoot(env, addMatch(sqlite, 80, 600, 602), 2, 1);
    await shoot(env, addMatch(sqlite, 80, 601, 602), 1, 2);

    const res = await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["gd", "gf"] });
    expect(res.status).toBe(200);
    expect((await orderOf(env, 80)).slice(0, 3)).toEqual([602, 600, 601]);

    // 缺陷 D4 修复（哨兵方案）：
    // - 全非法值 / 空数组 → 回退默认链（与 normalizeTiebreakers 注释契约一致，不再退化空链）；
    // - 显式「不启用」用哨兵 ["none"] 表达 → 空链，同分只剩种子位兜底。
    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["gd", "gf", "h2h"] });
    const byDefault = await orderOf(env, 80);

    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["nonsense", "nope"] });
    expect(await orderOf(env, 80)).toEqual(byDefault);
    await patch(env, "/api/admin/tournaments/8", { tiebreakers: [] });
    expect(await orderOf(env, 80)).toEqual(byDefault);

    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["none"] });
    expect((await orderOf(env, 80)).slice(0, 3)).toEqual([600, 601, 602]);
  });

  it("榜单接口返回生效的同分链（缺陷 D6：默认 / 自定义 / 哨兵三态）", async () => {
    const { env } = freshEnv();

    const adminTb = async () => {
      const res = await app.request("/api/admin/tournaments/8/standings", { headers: AUTH }, env);
      expect(res.status).toBe(200);
      return ((await res.json()) as { tiebreakers: string[] }).tiebreakers;
    };

    // 缺省配置 → 默认链；响应带 tiebreakers 字段供页脚渲染
    expect(await adminTb()).toEqual(["gd", "gf", "h2h"]);
    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["h2h"] });
    expect(await adminTb()).toEqual(["h2h"]);
    // 哨兵「不启用」→ 空数组；公开端与管理端口径一致
    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["none"] });
    expect(await adminTb()).toEqual([]);
    // 公开端读模型：测试 env 无 COMPUTE 时回退现算
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
    const pub = await app.request("/api/public/tournaments/8/standings", {}, env, execCtx);
    expect(pub.status).toBe(200);
    expect(((await pub.json()) as { tiebreakers: string[] }).tiebreakers).toEqual([]);
  });

  it("公开积分榜优先读 D1 读模型", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('standings', ?, ?)")
      .run(
        "8",
        JSON.stringify({ standings: [], rankZones: [], tiebreakers: ["sentinel"] })
      );
    env.COMPUTE = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => {
          throw new Error("D1 命中时不应调用 DO");
        },
      }),
    } as never;
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
    const res = await app.request("/api/public/tournaments/8/standings", {}, env, execCtx);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(((await res.json()) as { tiebreakers: string[] }).tiebreakers).toEqual(["sentinel"]);
  });

  it("D1 读模型缺失时 503 并只入队重建，不在 Worker 调 DO", async () => {
    const { env, sqlite } = freshEnv();
    // 请求路径只要碰 DO 就抛错：缺读模型时只允许写一行 background_job。
    env.COMPUTE = {
      idFromName: () => {
        throw new Error("不应调用 DO");
      },
    } as never;
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
    const res = await app.request("/api/public/tournaments/8/standings", {}, env, execCtx);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("10");
    expect(
      sqlAll<{ kind: string; payload: string; status: string }>(
        sqlite,
        "SELECT kind, payload, status FROM background_job"
      )
    ).toEqual([{ kind: "read-model", payload: "rebuild=standings&tid=8", status: "pending" }]);
  });

  it("只配 h2h 时，互相咬住的循环小圈回落到种子位", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 0, 1);
    await shoot(env, addMatch(sqlite, 80, 600, 602), 2, 1);
    await shoot(env, addMatch(sqlite, 80, 601, 602), 1, 2);
    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["h2h"] });
    // 三队 h2h 各 3 分、h2h 净胜同为 0 → 只能靠种子位收场
    expect((await orderOf(env, 80)).slice(0, 3)).toEqual([600, 601, 602]);
  });

  it("链顺序生效：净胜球占优与进球数占优在两种链下名次互换", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 5, 1); // 600: 3 分 净胜 +4 进 5
    await shoot(env, addMatch(sqlite, 80, 602, 603), 9, 8); // 602: 3 分 净胜 +1 进 9

    const gdFirst = await orderOf(env, 80); // 默认链先比净胜球
    expect(gdFirst.indexOf(600)).toBeLessThan(gdFirst.indexOf(602));

    await patch(env, "/api/admin/tournaments/8", { tiebreakers: ["gf", "gd"] });
    const gfFirst = await orderOf(env, 80);
    expect(gfFirst.indexOf(602)).toBeLessThan(gfFirst.indexOf(600));
  });
});

describe("积分榜重建：小组、循环赛共存与扣分", () => {
  it("小组阶段按组隔离排名，各组 rank 从 1 起，未分组队伍不入榜", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 81, 610, 611), 5, 0); // A 组
    await shoot(env, addMatch(sqlite, 81, 612, 613), 1, 0); // B 组

    const b = await boardOf(env, 81, 9);
    expect(b?.kind).toBe("group");
    expect(b?.groups.map((g) => g.name)).toEqual(["A 组", "B 组"]);
    const [a, bb] = b!.groups;
    expect(a.rows.map((r) => [r.entryId, r.rank])).toEqual([
      [610, 1],
      [611, 2],
    ]);
    expect(bb.rows.map((r) => [r.entryId, r.rank])).toEqual([
      [612, 1],
      [613, 2],
    ]);
    // 614/615 没有 group_id → 不进小组阶段积分榜
    expect(a.rows.length + bb.rows.length).toBe(4);
    // A 组的 5:0 不得污染 B 组
    expect(bb.rows[0]).toMatchObject({ goalsFor: 1, goalsAgainst: 0 });
  });

  it("缺陷 D3：同赛事既有小组又有循环赛时，循环赛榜单名次全表唯一 1..N，不受 entry.group_id 残留影响", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 84, 610, 611), 3, 0);

    const b = await boardOf(env, 84, 9); // 赛事 9 的排名赛（round_robin）
    expect(b?.kind).toBe("round_robin");
    expect(b?.groups).toHaveLength(1); // 对外只呈现一组
    const rows = b!.groups[0].rows;
    // 读侧按阶段类型分桶：round_robin 阶段整表单桶，名次唯一 1..6（修复前是 1,1,1,2,2,2）
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    // 顺序是全局积分序：610 三分居首；其余 0 分比同分链，611 净胜 -3 垫底
    expect(rows.map((r) => r.entryId)).toEqual([610, 612, 613, 614, 615, 611]);
    // group_id 仍原样写库——改的只是读侧分桶，不动历史数据
    expect(dbRow(sqlite, 610, 84)).toMatchObject({ pts: 3, group_id: 900 });
  });

  it("扣分记录整表替换并立即重建（可为负分，[] 清除，可只作用于某阶段）", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 3, 1);
    expect(dbRow(sqlite, 600)!.pts).toBe(3);

    const deduct = (items: unknown[]) =>
      patch(env, "/api/admin/tournaments/8/entries/600/deduction", { items });

    expect((await deduct([{ points: 3, stageId: null }])).status).toBe(200);
    expect(dbRow(sqlite, 600)!.pts).toBe(0);

    await deduct([{ points: 10, stageId: 80 }]);
    expect(dbRow(sqlite, 600)!.pts).toBe(-7); // 扣分超过得分 → 负分
    const row = (await boardOf(env, 80))!.groups[0].rows.find((r) => r.entryId === 600);
    expect(row).toMatchObject({ pts: -7, pointsDeducted: 10 });

    // 同一支队允许多条：全赛事 5 分 + 本阶段 1 分 = 本阶段共扣 6 分
    await deduct([{ points: 5, stageId: null }, { points: 1, stageId: 80 }]);
    expect(dbRow(sqlite, 600)!.pts).toBe(-3);
    expect(
      (await boardOf(env, 80))!.groups[0].rows.find((r) => r.entryId === 600)
    ).toMatchObject({ pts: -3, pointsDeducted: 6 });

    // 指定后面那个阶段（83 排名赛）→ 阶段 80 这张榜分文不动
    await deduct([{ points: 4, stageId: 83 }]);
    expect(dbRow(sqlite, 600)!.pts).toBe(3);

    await deduct([]);
    expect(dbRow(sqlite, 600)!.pts).toBe(3);
    expect(
      (await boardOf(env, 80))!.groups[0].rows.find((r) => r.entryId === 600)
    ).toMatchObject({ pts: 3, pointsDeducted: 0 });

    expect((await deduct([{ points: 0, stageId: null }])).status).toBe(400);
    expect((await deduct([{ points: 1000, stageId: null }])).status).toBe(400);
    expect((await deduct([{ points: 1.5, stageId: null }])).status).toBe(400);
    // 阶段限定：淘汰赛没有积分榜，别的赛事的阶段也不行；stageId 不合法要挡在写库之前
    expect((await deduct([{ points: 1, stageId: 82 }])).status).toBe(400);
    expect((await deduct([{ points: 1, stageId: 81 }])).status).toBe(400);
    expect((await deduct([{ points: 1, stageId: 999999 }])).status).toBe(400);
    expect((await deduct(new Array(21).fill({ points: 1, stageId: null }))).status).toBe(400);
    // 旧 body 形状（单个 points）不再接受，避免旧前端静默改错语义
    expect((await patch(env, "/api/admin/tournaments/8/entries/600/deduction", { points: 2 })).status).toBe(400);
    expect(
      (await patch(env, "/api/admin/tournaments/8/entries/999/deduction", {
        items: [{ points: 1, stageId: null }],
      })).status
    ).toBe(404);
  });

  it("扣分后改判仍保留扣分（重建时按 points_deduction 现算）", async () => {
    const { env, sqlite } = freshEnv();
    const mid = addMatch(sqlite, 80, 600, 601);
    await shoot(env, mid, 3, 1);
    await patch(env, "/api/admin/tournaments/8/entries/600/deduction", {
      items: [{ points: 2, stageId: null }],
    });
    expect(dbRow(sqlite, 600)!.pts).toBe(1);

    await shoot(env, mid, 5, 0);
    expect(dbRow(sqlite, 600)!.pts).toBe(1); // 3 分 - 扣 2
    expect(dbRow(sqlite, 601)!.pts).toBe(0);
  });

  it("扣分进入排序键：同分同净胜球时给 600 扣 1 分即被 601 反超", async () => {
    const { env, sqlite } = freshEnv();
    await shoot(env, addMatch(sqlite, 80, 600, 601), 1, 1); // 1:1 → 两队 pts 1 / gd 0 / gf 1
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]); // 咬平后按种子位

    const deduct = await patch(env, "/api/admin/tournaments/8/entries/600/deduction", {
      items: [{ points: 1, stageId: null }],
    });
    expect(deduct.status).toBe(200);
    expect(dbRow(sqlite, 600)).toMatchObject({ pts: 0 }); // 1 分 - 扣 1；扣分原值在 points_deduction
    // 名次真的动了（不只是分数显示变化）
    expect(await orderOf(env, 80)).toEqual([601, 600, 602, 603, 604, 605]);
    const row = (await boardOf(env, 80))!.groups[0].rows.find((r) => r.entryId === 600);
    expect(row).toMatchObject({ rank: 2, pts: 0, pointsDeducted: 1 });
  });
});

describe("积分榜重建：公平竞赛积分", () => {
  it("0-0 同分由 fairPlay 决定排名，standing.fair_play 落库与 readStandings 一致", async () => {
    const { env, sqlite } = freshEnv();
    addPlayer(sqlite, 10);
    const mid = addMatch(sqlite, 80, 600, 601);
    addCard(sqlite, mid, 600, 10, "yellow"); // 600 fp=1，601 fp=0
    await shoot(env, mid, 0, 0);

    // 两队 pts/gd/gf 全同，种子位 600 在前，但公平竞赛把 601 推到前面
    expect(await orderOf(env, 80)).toEqual([601, 600, 602, 603, 604, 605]);
    expect(dbRow(sqlite, 600)).toMatchObject({ pts: 1, fair_play: 1 });
    expect(dbRow(sqlite, 601)).toMatchObject({ pts: 1, fair_play: 0 });

    const rows = await readStandings(env.DB as D1Database, 80);
    expect(rows.find((r) => r.entryId === 600)).toMatchObject({ fairPlay: 1, rank: 2 });
    expect(rows.find((r) => r.entryId === 601)).toMatchObject({ fairPlay: 0, rank: 1 });
    expect(rows.find((r) => r.entryId === 602)).toMatchObject({ fairPlay: 0 });
  });

  it("牌型口径：同场同人 red_2y 对应的 yellow 不计黄牌；黄1红2，进球等非牌事件不计", async () => {
    const { env, sqlite } = freshEnv();
    addPlayer(sqlite, 101);
    addPlayer(sqlite, 102);
    addPlayer(sqlite, 103);
    addPlayer(sqlite, 104);
    const mid = addMatch(sqlite, 80, 600, 601);
    // 600：同场同人 yellow + red_2y → 第二黄只算 1 次红牌，fp=2（不是 1+2=3）
    addCard(sqlite, mid, 600, 101, "yellow");
    addCard(sqlite, mid, 600, 101, "red_2y");
    // 601：两张黄牌（不同球员）+ 直接红牌 = 1+1+2=4；进球事件不参与计分
    addCard(sqlite, mid, 601, 102, "yellow");
    addCard(sqlite, mid, 601, 104, "yellow");
    addCard(sqlite, mid, 601, 102, "red");
    addCard(sqlite, mid, 601, 102, "goal");
    // 另一场同场不同人不会被误排除黄牌
    const mid2 = addMatch(sqlite, 80, 600, 602);
    addPlayer(sqlite, 105);
    addCard(sqlite, mid2, 600, 103, "yellow");
    addCard(sqlite, mid2, 600, 101, "red_2y");
    await shoot(env, mid, 0, 0);
    await shoot(env, mid2, 0, 0);

    // 600：第一场红牌 2 + 第二场红牌 2 + 第二场不同人黄牌 1 = 5
    expect(dbRow(sqlite, 600)).toMatchObject({ fair_play: 5 });
    expect(dbRow(sqlite, 601)).toMatchObject({ fair_play: 4 });
    const rows = await readStandings(env.DB as D1Database, 80);
    expect(rows.find((r) => r.entryId === 600)?.fairPlay).toBe(5);
    expect(rows.find((r) => r.entryId === 601)?.fairPlay).toBe(4);
  });

  it("同分链顺序：h2h 优先于 fairPlay，h2h 打平后 fairPlay 决胜", async () => {
    // A. 三队循环各 3 分：602 进球多居首；600/601 同净胜同进球，601 直接对话胜 600。
    //    即使 601 fairPlay 更高（3 vs 0），h2h 仍把 601 排在 600 之前。
    {
      const { env, sqlite } = freshEnv();
      addPlayer(sqlite, 111);
      const m1 = addMatch(sqlite, 80, 600, 601);
      const m2 = addMatch(sqlite, 80, 600, 602);
      const m3 = addMatch(sqlite, 80, 601, 602);
      addCard(sqlite, m1, 601, 111, "yellow");
      addCard(sqlite, m1, 601, 111, "red"); // 601 fp=3
      await shoot(env, m1, 0, 1); // 601 胜 600
      await shoot(env, m2, 2, 1); // 600 胜 602
      await shoot(env, m3, 1, 2); // 602 胜 601
      expect(await orderOf(env, 80)).toEqual([602, 601, 600, 603, 604, 605]);
      expect(dbRow(sqlite, 601)?.fair_play).toBe(3);
      expect(dbRow(sqlite, 600)?.fair_play).toBe(0);
    }

    // B. 1-1 平局：两队 pts/gd/gf 与 h2h 全同；600 红牌 fp=2、601 黄牌 fp=1 → 601 凭公平竞赛反超种子位。
    {
      const { env, sqlite } = freshEnv();
      addPlayer(sqlite, 121);
      addPlayer(sqlite, 122);
      const mid = addMatch(sqlite, 80, 600, 601);
      addCard(sqlite, mid, 600, 121, "red");
      addCard(sqlite, mid, 601, 122, "yellow");
      await shoot(env, mid, 1, 1);
      expect(await orderOf(env, 80)).toEqual([601, 600, 602, 603, 604, 605]);
    }
  });

  it("按赛事配置的 fairPlay 系数计分（tournament.config_json.fairPlay）", async () => {
    const { env, sqlite } = freshEnv();
    addPlayer(sqlite, 131);
    addPlayer(sqlite, 132);
    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 8")
      .run(JSON.stringify({ fairPlay: { yellow: 5, red: 1 } }));
    const mid = addMatch(sqlite, 80, 600, 601);
    addCard(sqlite, mid, 600, 131, "red"); // fp=1
    addCard(sqlite, mid, 601, 132, "yellow"); // fp=5
    await shoot(env, mid, 0, 0);

    expect(dbRow(sqlite, 600)?.fair_play).toBe(1);
    expect(dbRow(sqlite, 601)?.fair_play).toBe(5);
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]);
  });
});

describe("公平竞赛：配置接口与榜单响应", () => {
  const detailFairPlay = async (env: Env) => {
    const res = await app.request("/api/admin/tournaments/8", { headers: AUTH }, env);
    expect(res.status).toBe(200);
    return ((await res.json()) as { fairPlay: { yellow: number; red: number } }).fairPlay;
  };

  it("赛事详情返回默认 fairPlay；PATCH 合法值落库并在详情回显", async () => {
    const { env, sqlite } = freshEnv();
    expect(await detailFairPlay(env)).toEqual({ yellow: 1, red: 2 });

    const res = await patch(env, "/api/admin/tournaments/8", {
      fairPlay: { yellow: 0, red: 3 },
    });
    expect(res.status).toBe(200);
    expect(await detailFairPlay(env)).toEqual({ yellow: 0, red: 3 });
    const stored = sqlGet<{ config_json: string }>(
      sqlite,
      "SELECT config_json FROM tournament WHERE id = 8"
    )!;
    expect(JSON.parse(stored.config_json).fairPlay).toEqual({ yellow: 0, red: 3 });
  });

  it("PATCH fairPlay 非法值返回 400 且配置不变、不触发重建", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = {} as never;
    const ok = await patch(env, "/api/admin/tournaments/8", {
      fairPlay: { yellow: 4, red: 5 },
    });
    expect(ok.status).toBe(200);
    sqlite.prepare("DELETE FROM background_job WHERE kind = 'read-model'").run();

    for (const bad of [
      { yellow: -1, red: 2 },
      { yellow: 1.5, red: 2 },
      { yellow: "1", red: 2 },
      { yellow: 1 },
      null,
      [1, 2],
    ]) {
      const res = await patch(env, "/api/admin/tournaments/8", { fairPlay: bad });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { message: string }).message).toBe(
        "公平竞赛系数须为 0–99 的整数"
      );
    }
    expect(await detailFairPlay(env)).toEqual({ yellow: 4, red: 5 });
    expect(
      sqlAll(sqlite, "SELECT id FROM background_job WHERE kind = 'read-model'")
    ).toHaveLength(0);
  });

  it("PATCH 仅 fairPlay 时保留 config_json 中的其它键（tiebreakers/rankZones 等）", async () => {
    const { env, sqlite } = freshEnv();
    const seeded = {
      tiebreakers: ["gd", "gf"],
      rankZones: [{ scope: { kind: "stage", stageId: 80 }, from: 1, to: 2 }],
      rankZoneStyle: "lines",
      custom: 7,
    };
    sqlite
      .prepare("UPDATE tournament SET config_json = ? WHERE id = 8")
      .run(JSON.stringify(seeded));

    const res = await patch(env, "/api/admin/tournaments/8", {
      fairPlay: { yellow: 3, red: 6 },
    });
    expect(res.status).toBe(200);
    const cfg = JSON.parse(
      sqlGet<{ config_json: string }>(sqlite, "SELECT config_json FROM tournament WHERE id = 8")!
        .config_json
    ) as Record<string, unknown>;
    expect(cfg).toEqual({ ...seeded, fairPlay: { yellow: 3, red: 6 } });
  });

  it("合并请求含非法 fairPlay 时整单 400：不写 tiebreakers/name、不入队重建", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = {} as never;
    const beforeCfg = sqlGet<{ config_json: string | null }>(
      sqlite,
      "SELECT config_json FROM tournament WHERE id = 8"
    )!.config_json;
    const beforeName = sqlGet<{ name: string }>(
      sqlite,
      "SELECT name FROM tournament WHERE id = 8"
    )!.name;

    const res = await patch(env, "/api/admin/tournaments/8", {
      name: "不应落库的新名字",
      tiebreakers: ["gd", "gf"],
      fairPlay: { yellow: -1, red: 2 },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe(
      "公平竞赛系数须为 0–99 的整数"
    );
    expect(
      sqlGet<{ config_json: string | null }>(
        sqlite,
        "SELECT config_json FROM tournament WHERE id = 8"
      )!.config_json
    ).toBe(beforeCfg);
    expect(
      sqlGet<{ name: string }>(sqlite, "SELECT name FROM tournament WHERE id = 8")!.name
    ).toBe(beforeName);
    expect(sqlAll(sqlite, "SELECT id FROM background_job")).toHaveLength(0);
  });

  it("PATCH fairPlay 触发 standings/toplists 读模型重建", async () => {
    const { env, sqlite } = freshEnv();
    env.COMPUTE = {} as never;
    const res = await patch(env, "/api/admin/tournaments/8", {
      fairPlay: { yellow: 2, red: 4 },
    });
    expect(res.status).toBe(200);
    expect(
      sqlAll<{ kind: string; payload: string; status: string }>(
        sqlite,
        "SELECT kind, payload, status FROM background_job WHERE kind = 'read-model' ORDER BY id"
      )
    ).toEqual([
      { kind: "read-model", payload: "rebuild=standings,toplists&tid=8", status: "pending" },
    ]);
  });

  it("管理端与公开积分榜返回顶层 fairPlay 与每行 fairPlay；改系数并重建后按新系数排序", async () => {
    const { env, sqlite } = freshEnv();
    addPlayer(sqlite, 141);
    addPlayer(sqlite, 142);
    const mid = addMatch(sqlite, 80, 600, 601);
    addCard(sqlite, mid, 600, 141, "red"); // 默认 fp=2
    addCard(sqlite, mid, 601, 142, "yellow"); // 默认 fp=1
    await shoot(env, mid, 0, 0);

    // 默认系数（黄 1 红 2）：601 fp=1 领先 600 fp=2
    expect(await orderOf(env, 80)).toEqual([601, 600, 602, 603, 604, 605]);

    type BoardResp = {
      fairPlay: { yellow: number; red: number };
      standings: StageBoard[];
    };
    const adminRes = await app.request("/api/admin/tournaments/8/standings", {
      headers: AUTH,
    }, env);
    expect(adminRes.status).toBe(200);
    const adminBody = (await adminRes.json()) as BoardResp;
    expect(adminBody.fairPlay).toEqual({ yellow: 1, red: 2 });
    const adminRows = adminBody.standings.flatMap((st) => st.groups.flatMap((g) => g.rows));
    expect(adminRows.find((r) => r.entryId === 600)?.fairPlay).toBe(2);
    expect(adminRows.find((r) => r.entryId === 601)?.fairPlay).toBe(1);

    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
    const pubRes = await app.request(
      "/api/public/tournaments/8/standings",
      {},
      env,
      execCtx
    );
    expect(pubRes.status).toBe(200);
    const pubBody = (await pubRes.json()) as BoardResp;
    expect(pubBody.fairPlay).toEqual({ yellow: 1, red: 2 });
    const pubRows = pubBody.standings.flatMap((st) => st.groups.flatMap((g) => g.rows));
    expect(pubRows.find((r) => r.entryId === 600)?.fairPlay).toBe(2);
    expect(pubRows.find((r) => r.entryId === 601)?.fairPlay).toBe(1);

    // 改系数（黄 5 红 0）：600 fp=0、601 fp=5 → 600 反超
    const changed = await patch(env, "/api/admin/tournaments/8", {
      fairPlay: { yellow: 5, red: 0 },
    });
    expect(changed.status).toBe(200);
    const rb = await app.request(
      "/api/admin/tournaments/8/rebuild-standings",
      { method: "POST", headers: AUTH, body: JSON.stringify({}) },
      env
    );
    expect(rb.status).toBe(200);
    expect(dbRow(sqlite, 600)?.fair_play).toBe(0);
    expect(dbRow(sqlite, 601)?.fair_play).toBe(5);
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]);
    const after = await app.request("/api/admin/tournaments/8/standings", {
      headers: AUTH,
    }, env);
    expect(((await after.json()) as BoardResp).fairPlay).toEqual({ yellow: 5, red: 0 });
  });
});

// 读模型重建（ComputeDO rebuild=standings）必须重算 standing.fair_play 与排名，
// 而不只是在配置/事件变更后由 POST /rebuild-standings 手动重算。
describe("公平竞赛：读模型重建同步重算积分", () => {
  // COMPUTE 绑定桩：把 rebuildReadModel 的请求转给真实 ComputeDO（同一内存 D1 + DO storage）。
  function computeStub(env: Env, ctx: FakeDoCtx) {
    const doInstance = computeDo(env as never, ctx);
    return {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: (input: string | Request) =>
          doInstance.fetch(new Request(typeof input === "string" ? input : input.url)),
      }),
    };
  }

  // 消费 background_job 里所有 pending 的 read-model 任务（等价 JobRunnerDO 的调度）。
  async function drainPendingReadModels(env: Env, sqlite: DatabaseSync): Promise<string[]> {
    const jobs = sqlAll<{ id: number; payload: string }>(
      sqlite,
      "SELECT id, payload FROM background_job WHERE kind = 'read-model' AND status = 'pending' ORDER BY id"
    );
    for (const job of jobs) {
      await runReadModelJob(env as never, job.payload);
      sqlite.prepare("UPDATE background_job SET status = 'done' WHERE id = ?").run(job.id);
    }
    return jobs.map((job) => job.payload);
  }

  type StandingsModel = { fairPlay: { yellow: number; red: number }; standings: StageBoard[] };
  // 终场重建会连带给下游阶段 83 补零行榜，这里只看阶段 80 的行
  const modelRows = (model: StandingsModel) =>
    model.standings
      .filter((stage) => stage.stageId === 80)
      .flatMap((stage) => stage.groups.flatMap((group) => group.rows));

  it("PATCH fairPlay 后经 read-model 重建 standings（不调 /rebuild-standings）即按新系数落库并改排名", async () => {
    const { env, sqlite } = freshEnv();
    insertPlayer(sqlite, { id: 141, teamId: 10, name: "球员141" });
    insertPlayer(sqlite, { id: 142, teamId: 11, name: "球员142" });
    const mid = addMatch(sqlite, 80, 600, 601);
    addCard(sqlite, mid, 600, 141, "red"); // 默认 fp=2
    addCard(sqlite, mid, 601, 142, "yellow"); // 默认 fp=1
    await shoot(env, mid, 0, 0);
    expect(dbRow(sqlite, 600)?.fair_play).toBe(2);
    expect(dbRow(sqlite, 601)?.fair_play).toBe(1);
    expect(await orderOf(env, 80)).toEqual([601, 600, 602, 603, 604, 605]);

    const { ctx } = createDoCtx();
    env.COMPUTE = computeStub(env, ctx);

    const changed = await patch(env, "/api/admin/tournaments/8", {
      fairPlay: { yellow: 5, red: 0 },
    });
    expect(changed.status).toBe(200);
    const jobs = await drainPendingReadModels(env, sqlite);
    expect(jobs).toEqual(["rebuild=standings,toplists&tid=8"]);

    // 改系数（黄 5 红 0）：600 红牌×0=0、601 黄牌×5=5 → 600 反超
    expect(dbRow(sqlite, 600)?.fair_play).toBe(0);
    expect(dbRow(sqlite, 601)?.fair_play).toBe(5);
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]);

    const model = JSON.parse((await readReadModel(env.DB as D1Database, "standings", 8))!) as StandingsModel;
    expect(model.fairPlay).toEqual({ yellow: 5, red: 0 });
    const rows = modelRows(model);
    expect(rows.map((r) => r.entryId)).toEqual([600, 601, 602, 603, 604, 605]);
    expect(rows.find((r) => r.entryId === 600)).toMatchObject({ fairPlay: 0, rank: 1 });
    expect(rows.find((r) => r.entryId === 601)).toMatchObject({ fairPlay: 5, rank: 2 });
  });

  it("完赛补录/删除黄牌后经 read-model 重建 standings 同步 fair_play 与排名", async () => {
    const { env, sqlite } = freshEnv();
    insertPlayer(sqlite, { id: 151, teamId: 10, name: "球员151" });
    const mid = addMatch(sqlite, 80, 600, 601);
    await shoot(env, mid, 0, 0);
    expect(dbRow(sqlite, 600)?.fair_play).toBe(0);
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]);

    const { ctx } = createDoCtx();
    env.COMPUTE = computeStub(env, ctx);

    const created = await app.request(
      `/api/admin/matches/${mid}/events`,
      {
        method: "POST",
        headers: AUTH,
        body: JSON.stringify({ type: "yellow", entryId: 600, playerId: 151, minute: 30 }),
      },
      env
    );
    expect(created.status).toBe(200);
    const eventId = sqlGet<{ id: number }>(
      sqlite,
      "SELECT id FROM match_event WHERE match_id = ? AND type = 'yellow'",
      mid
    )!.id;
    const addedJobs = await drainPendingReadModels(env, sqlite);
    expect(addedJobs[0]).toBe(`rebuild=toplists,stats,report,standings&tid=8&mid=${mid}`);

    // 600 黄牌 +1（默认黄 1）：601 反超种子位
    expect(dbRow(sqlite, 600)?.fair_play).toBe(1);
    expect(dbRow(sqlite, 601)?.fair_play).toBe(0);
    expect(await orderOf(env, 80)).toEqual([601, 600, 602, 603, 604, 605]);

    const removed = await app.request(
      `/api/admin/matches/${mid}/events/${eventId}`,
      { method: "DELETE", headers: AUTH },
      env
    );
    expect(removed.status).toBe(200);
    const removedJobs = await drainPendingReadModels(env, sqlite);
    expect(removedJobs[0]).toBe(`rebuild=toplists,stats,report,standings&tid=8&mid=${mid}`);

    // 删牌后 fair_play 回落 0，排名回到种子位顺序
    expect(dbRow(sqlite, 600)?.fair_play).toBe(0);
    expect(await orderOf(env, 80)).toEqual([600, 601, 602, 603, 604, 605]);
    const model = JSON.parse((await readReadModel(env.DB as D1Database, "standings", 8))!) as StandingsModel;
    const rows = modelRows(model);
    expect(rows.map((r) => r.entryId)).toEqual([600, 601, 602, 603, 604, 605]);
    expect(rows.find((r) => r.entryId === 600)?.fairPlay).toBe(0);
  });
});
