// 教练端伤停/停赛概览路由测试：兼容模式会话驱动真实 app（AUTH_DB 手建绑定关系）。
// 钉死：停赛按赛事口径（切赛事重算）、伤停跨赛事不随赛事变、只回本队球员、
// 草稿赛事不进列表也不当默认、未绑队回空结构、字段形状（防 D1 蛇形列名静默 undefined）。
// 另含赛前回显契约（详情页「已提交阵容」Tab 靠它）：未开赛也能取到本队那份，对手那份拿不到。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { hashPassword } from "../worker/lib/crypto";
import { computeSuspensions, getSuspensionConfig } from "../worker/lib/suspension";
import { FORMS } from "../shared/tactics";
import type { CoachMeSeasonResp, CoachPlayerStatsResp } from "../shared/types";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";

let userHash = "";

// 认证中心的极简镜像：boundTeamId / teamMembers 只跑裸 SQL（worker/lib/authClient.ts:89-97）
function authDb(bindTourTeamId: number | null): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    `CREATE TABLE account (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
     CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT NOT NULL, tour_team_id INTEGER);
     CREATE TABLE team_binding (id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL, team_id INTEGER NOT NULL, bound_at TEXT NOT NULL);`,
  );
  sqlite.prepare("INSERT INTO account (id, name) VALUES (1, '教练甲')").run();
  sqlite.prepare("INSERT INTO team (id, name, tour_team_id) VALUES (1, '红队', ?)").run(bindTourTeamId);
  if (bindTourTeamId != null) {
    sqlite
      .prepare("INSERT INTO team_binding (id, account_id, team_id, bound_at) VALUES (1, 1, 1, '2026-01-01T00:00:00Z')")
      .run();
  }
  return createTestD1(sqlite);
}

// bind=null 表示「账号没绑队」；noAuthDb=true 表示整个认证中心没配（AUTH_DB 不存在）
function freshEnv(opts: { bind?: number | null; noAuthDb?: boolean } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, "教练甲", "", userHash, "coach", 0, 0);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', '2026-01-01T00:00:00Z')").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', '2026-01-01T00:00:00Z')").run();
  // 红队要凑满 11 人才能提交一份合法首发（104-111 只为阵容回显用例存在）
  for (const [pid, tid, name] of [
    [100, 10, "张三"],
    [101, 10, "李四"],
    [103, 10, "赵六"],
    [104, 10, "队员104"],
    [105, 10, "队员105"],
    [106, 10, "队员106"],
    [107, 10, "队员107"],
    [108, 10, "队员108"],
    [109, 10, "队员109"],
    [110, 10, "队员110"],
    [111, 10, "队员111"],
    [102, 11, "王五"],
  ] as const) {
    insertPlayer(sqlite, { id: pid, teamId: tid, name });
  }
  // 联赛 7（在打，有已完赛可消耗停赛）、冠军杯 9（更新 → 默认赛事）、草稿 8（不该出现）
  const t = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 1, ?)",
  );
  t.run(7, "联赛", "running", "2026-01-01T00:00:00Z");
  t.run(9, "冠军杯", "running", "2026-02-01T00:00:00Z");
  t.run(8, "筹备中的杯赛", "draft", "2026-03-01T00:00:00Z");
  const s = sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, ?, 'round_robin', 1)");
  s.run(70, 7);
  s.run(90, 9);
  s.run(80, 8);
  const e = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)");
  e.run(500, 7, 10, 1);
  e.run(501, 7, 11, 2);
  e.run(600, 9, 10, 1);
  e.run(700, 8, 10, 1);
  // 联赛：第 1、2 轮已完赛，第 3 轮待开；冠军杯：第 1 轮已完赛，第 2 轮待开；草稿赛事有场待开
  const m = sqlite.prepare(
    "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, finished_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
  );
  m.run(800, 70, 1, 500, 501, "finished", "2026-01-10T10:00:00Z");
  m.run(801, 70, 2, 501, 500, "finished", "2026-01-17T10:00:00Z");
  m.run(802, 70, 3, 500, 501, "pending", null);
  m.run(810, 90, 1, 600, null, "finished", "2026-02-10T10:00:00Z");
  m.run(811, 90, 2, 600, null, "pending", null);
  m.run(820, 80, 1, 700, null, "pending", null);
  const ev = sqlite.prepare(
    "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, created_by) VALUES (?, ?, ?, ?, ?, 20, 1)",
  );
  ev.run(900, 800, 500, 100, "red"); // 张三直红 → 停 2 场（联赛内第 2 轮已消耗 1）
  ev.run(901, 800, 500, 101, "yellow"); // 李四第 1 黄
  ev.run(902, 801, 501, 101, "yellow"); // 李四第 2 黄 → 临界（阈值 3）
  ev.run(903, 800, 501, 102, "red"); // 王五直红（蓝队，须被过滤掉）
  ev.run(910, 800, 500, 103, "injury_minor"); // 赵六受伤（下面挂伤停登记）
  ev.run(920, 810, 600, 100, "red"); // 张三在冠军杯也直红（跨赛事各算各的）
  // 伤停登记：赵六缺阵联赛第 3 轮（该场待开 → 伤停中；跨赛事跟着人走）
  sqlite
    .prepare("INSERT INTO injury (id, team_id, player_id, event_id, injury_name) VALUES (1, 10, 103, 910, '膝内侧副韧带')")
    .run();
  sqlite.prepare("INSERT INTO injury_miss (id, injury_id, match_id) VALUES (1, 1, 802)").run();

  const kv = new Map<string, string>([["sess:tok-coach", JSON.stringify({ userId: 1 })]]);
  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  if (!opts.noAuthDb) env.AUTH_DB = authDb(opts.bind === undefined ? 10 : opts.bind);
  return { env, sqlite };
}

const getStatus = (env: Record<string, unknown>, qs = "") =>
  app.request(`/api/coach/me/status${qs}`, { headers: { Cookie: "whl_session=tok-coach" } }, env);

const getTeam = (env: Record<string, unknown>) =>
  app.request("/api/coach/me/team", { headers: { Cookie: "whl_session=tok-coach" } }, env);

const getSeason = (env: Record<string, unknown>, qs = "") =>
  app.request(`/api/coach/me/season${qs}`, { headers: { Cookie: "whl_session=tok-coach" } }, env);

// 记录 env.DB 上实际发出的 SQL 与绑定参数：用于断言 /me/season 不再全赛事扇出积分榜查询。
function recordingDb(db: D1Database) {
  const queries: { sql: string; args: unknown[] }[] = [];
  const wrap = (sql: string, stmt: D1PreparedStatement, args: unknown[]): D1PreparedStatement =>
    ({
      bind(...bound: unknown[]) {
        return wrap(sql, stmt.bind(...bound), bound);
      },
      async first<T = unknown>(colName?: string) {
        queries.push({ sql, args });
        return stmt.first<T>(colName);
      },
      async run() {
        queries.push({ sql, args });
        return stmt.run();
      },
      async all<T = unknown>() {
        queries.push({ sql, args });
        return stmt.all<T>();
      },
      async raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        queries.push({ sql, args });
        return stmt.raw<T>(options);
      },
    }) as unknown as D1PreparedStatement;
  const wrapped = {
    prepare(sql: string) {
      return wrap(sql, db.prepare(sql), []);
    },
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
  } as unknown as D1Database;
  return { db: wrapped, queries };
}

const jsonResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

// 记录 KV put 的 key 与 expirationTtl：用于断言整包/单球员缓存 TTL（限流键 rl: 也会写入，按前缀过滤）。
function recordingKV(seed: Map<string, string>) {
  const puts: { key: string; value: string; ttl: number | undefined }[] = [];
  const base = createTestKV(seed);
  const kv = {
    async get(key: string, type?: string) {
      return base.get(key, type);
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      puts.push({ key, value, ttl: opts?.expirationTtl });
      await base.put(key, value);
    },
    async delete(key: string) {
      await base.delete(key);
    },
  };
  return { kv: kv as unknown as KVNamespace, puts };
}

const getLineup = (env: Record<string, unknown>, mid: number) =>
  app.request(`/api/coach/matches/${mid}/lineup`, { headers: { Cookie: "whl_session=tok-coach" } }, env);

const submitLineup = (env: Record<string, unknown>, mid: number, body: unknown) =>
  app.request(
    `/api/coach/matches/${mid}/lineup`,
    {
      method: "PUT",
      headers: { Cookie: "whl_session=tok-coach", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );

const FORM = "433";
// 合法首发：11 个位置按阵型位序配 11 名红队球员（validateLineupSlots 要 lid 与阵型对得上、人不重复）
function lineupSlots() {
  const def = FORMS.find((f) => f.value === FORM);
  if (!def) throw new Error(`阵型 ${FORM} 不存在，测试数据要跟着改`);
  const pids = [100, 101, 103, 104, 105, 106, 107, 108, 109, 110, 111];
  return def.pos.map((p, i) => ({ lid: p.lid, position: p.position, player_id: pids[i] }));
}

// 直接落库一份战术提交（绕过 PUT 校验，便于同时构造双方阵容或损坏的对手数据）
function insertSubmission(
  sqlite: DatabaseSync,
  p: { matchId: number; teamId: number; slotsJson: string; assignJson?: string; form?: string },
) {
  sqlite
    .prepare(
      `INSERT INTO tactic_submission (match_id, team_id, created_by, form, slots_json, code, assign_json)
       VALUES (?, ?, 1, ?, ?, '', ?)`,
    )
    .run(p.matchId, p.teamId, p.form ?? FORM, p.slotsJson, p.assignJson ?? "{}");
}

type LineupBody = {
  lineup: {
    teamId: number;
    teamName: string;
    form: string;
    submittedAt: string;
    submittedBy: string | null;
    starters: {
      kind: "starter";
      lid: number;
      position: string;
      playerId: number;
      name: string | null;
      number: string | null;
    }[];
    bench: { kind: "bench"; playerId: number; name: string | null; number: string | null }[];
  } | null;
};

type StatusBody = {
  tournaments: { tournamentId: number; name: string; default: boolean }[];
  tournamentId: number | null;
  yellowThreshold: number;
  players: { playerId: number; playerName: string; remaining: number; yellows: number }[];
  injuries: {
    playerId: number;
    playerName: string;
    injuryName: string | null;
    recoverPercent: number;
    misses: { matchId: number; status: string }[];
  }[];
};

beforeAll(async () => {
  userHash = await hashPassword("TestPass123");
});

describe("教练端伤停/停赛概览", () => {
  it("未绑队 / 没有认证库：回空结构且不报错", async () => {
    for (const env of [freshEnv({ noAuthDb: true }).env, freshEnv({ bind: null }).env]) {
      const res = await getStatus(env);
      expect(res.status).toBe(200);
      const b = (await res.json()) as StatusBody;
      expect(b.tournaments).toEqual([]);
      expect(b.tournamentId).toBeNull();
      expect(b.yellowThreshold).toBe(0);
      expect(b.players).toEqual([]);
      expect(b.injuries).toEqual([]);
    }
  });

  it("默认赛事 = 最近一场待开比赛所在赛事；停赛按该赛事算，伤停跨赛事仍列出", async () => {
    const { env } = freshEnv();
    const b = (await (await getStatus(env)).json()) as StatusBody;
    // 赛事列表：按 created_at DESC（冠军杯更新在前）；草稿赛事不出现
    expect(b.tournaments).toEqual([
      { tournamentId: 9, name: "冠军杯", default: true },
      { tournamentId: 7, name: "联赛", default: false },
    ]);
    // 待开比赛里冠军杯是最近的（同 t.created_at DESC 口径），默认落到它
    expect(b.tournamentId).toBe(9);
    expect(b.yellowThreshold).toBe(3);
    // 张三在冠军杯第 1 轮直红 → 停 2 场（第 2 轮待开不消耗）
    expect(b.players.map((p) => [p.playerId, p.playerName, p.remaining, p.yellows])).toEqual([
      [100, "张三", 2, 0],
    ]);
    // 字段形状：D1 蛇形列名漏转驼峰会静默 undefined，这里钉死
    for (const p of b.players) {
      expect(Number.isInteger(p.playerId)).toBe(true);
      expect(typeof p.playerName).toBe("string");
      expect(Number.isInteger(p.remaining)).toBe(true);
      expect(Number.isInteger(p.yellows)).toBe(true);
    }
    // 伤停跨赛事：赵六的缺阵在联赛，但默认赛事是冠军杯，照样在列（剩 1 场、未恢复）
    expect(b.injuries.map((i) => [i.playerId, i.playerName, i.injuryName, i.recoverPercent])).toEqual([
      [103, "赵六", "膝内侧副韧带", 0],
    ]);
    expect(b.injuries[0].misses.map((m) => [m.matchId, m.status])).toEqual([[802, "pending"]]);
  });

  it("指定 tournamentId 切赛事：停赛场数按该赛事重算，伤停不变", async () => {
    const { env } = freshEnv();
    const b = (await (await getStatus(env, "?tournamentId=7")).json()) as StatusBody;
    expect(b.tournamentId).toBe(7);
    // 张三：联赛第 1 轮直红 → 停 2 场，第 2 轮（已完赛）消耗 1 → 剩 1；李四 2 黄 → 阈值 3 未停赛，临界
    expect(b.players.map((p) => [p.playerId, p.playerName, p.remaining, p.yellows])).toEqual([
      [100, "张三", 1, 0],
      [101, "李四", 0, 2],
    ]);
    // 蓝队王五的红牌不进本队名单
    expect(b.players.some((p) => p.playerId === 102)).toBe(false);
    // 伤停与赛事无关
    expect(b.injuries.length).toBe(1);
    expect(b.tournaments.filter((t) => t.default).map((t) => t.tournamentId)).toEqual([9]);
  });

  it("tournamentId 不属于本队（草稿赛事 / 不存在）：静默回落默认赛事", async () => {
    const { env } = freshEnv();
    for (const qs of ["?tournamentId=8", "?tournamentId=999", "?tournamentId=abc"]) {
      const b = (await (await getStatus(env, qs)).json()) as StatusBody;
      expect(b.tournamentId).toBe(9);
      expect(b.players.map((p) => p.playerId)).toEqual([100]);
    }
  });

  it("绑定到别队：只看该队的人（赛事列表也跟着变）", async () => {
    const { env } = freshEnv({ bind: 11 });
    const b = (await (await getStatus(env)).json()) as StatusBody;
    // 蓝队只报名了联赛 → 默认赛事就是联赛（没有别的赛事待开）
    expect(b.tournaments).toEqual([{ tournamentId: 7, name: "联赛", default: true }]);
    expect(b.tournamentId).toBe(7);
    expect(b.players.map((p) => [p.playerId, p.playerName, p.remaining, p.yellows])).toEqual([
      [102, "王五", 1, 0],
    ]);
    // 伤停登记属于红队，蓝队看不到
    expect(b.injuries).toEqual([]);
  });

  it("显式传 tournamentId 时仍回完整赛事列表与黄牌阈值（前端切赛事要拿它显示标题口径）", async () => {
    const { env } = freshEnv();
    const b = (await (await getStatus(env, "?tournamentId=7")).json()) as StatusBody;
    expect(b.tournaments).toEqual([
      { tournamentId: 9, name: "冠军杯", default: true },
      { tournamentId: 7, name: "联赛", default: false },
    ]);
    expect(b.yellowThreshold).toBe(3);
  });
});

// 教练端把重放范围收窄到本队 entry 的比赛 + 本队事件（省读入量）；结果必须与全量重放一致。
// 等价性依据：球员事件挂在自家 entry 上，保留该队 entry 的比赛就保住了他所有可能出场的事件。
describe("computeSuspensions 按队收窄", () => {
  it("传 teamId 与全量重放的本队子集逐字段一致（两个赛事各验一次）", async () => {
    const { sqlite } = freshEnv();
    const db = createTestD1(sqlite);
    for (const tid of [7, 9]) {
      const cfg = await getSuspensionConfig(db, tid);
      const full = await computeSuspensions(db, tid, cfg);
      const scoped = await computeSuspensions(db, tid, cfg, 10);
      expect(scoped).toEqual(full.filter((p) => p.teamId === 10));
      // 本队确实有内容可验（联赛：张三停赛场数 + 李四临界黄牌）
      expect(scoped.length).toBeGreaterThan(0);
    }
  });
});

// 详情页「已提交阵容」Tab 依赖的契约：赛前（pending）也要能取到本队那份，且拿不到对手那份。
describe("教练端赛前回显本队阵容", () => {
  it("未开赛的比赛：提交后能取到本队那份（阵型、11 首发、提交人）", async () => {
    const { env } = freshEnv();
    const mid = 802; // 联赛第 3 轮 红队 vs 蓝队，pending
    expect(((await (await getLineup(env, mid)).json()) as LineupBody).lineup).toBeNull();

    const res = await submitLineup(env, mid, { form: FORM, slots: lineupSlots() });
    expect(res.status).toBe(200);

    const l = ((await (await getLineup(env, mid)).json()) as LineupBody).lineup!;
    expect(l.teamId).toBe(10);
    expect(l.teamName).toBe("红队");
    expect(l.form).toBe(FORM);
    expect(l.submittedBy).toBe("教练甲");
    expect(typeof l.submittedAt).toBe("string");
    expect(l.starters.length).toBe(11);
    expect(l.bench).toEqual([]);
    // 字段形状：D1 蛇形列名漏转驼峰会静默 undefined，前端拿着 undefined 会渲染空磁贴
    for (const s of l.starters) {
      expect(Number.isInteger(s.playerId)).toBe(true);
      expect(Number.isInteger(s.lid)).toBe(true);
      expect(typeof s.position).toBe("string");
      expect(typeof s.name).toBe("string");
    }
    // 阵型位序与 lid 一一对上（MiniPitch 按 lid 找位、按 position 摆磁贴）
    const def = FORMS.find((f) => f.value === FORM)!;
    expect(l.starters.map((s) => s.lid)).toEqual([...def.pos.map((p) => p.lid)].sort((a, b) => a - b));
  });

  it("只回自己那份：对手已提交、非本场球队、没绑队，一律 null", async () => {
    await submitLineup(freshEnv().env, 802, { form: FORM, slots: lineupSlots() }); // 红队交了
    // 蓝队看同一场：红队那份不能漏给它（自己没交 → null）
    expect(((await (await getLineup(freshEnv({ bind: 11 }).env, 802)).json()) as LineupBody).lineup).toBeNull();
    // 没绑队
    expect(((await (await getLineup(freshEnv({ bind: null }).env, 802)).json()) as LineupBody).lineup).toBeNull();
    // 本队不参赛的场次（冠军杯第 2 轮只有红队一侧）
    expect(((await (await getLineup(freshEnv({ bind: 11 }).env, 811)).json()) as LineupBody).lineup).toBeNull();
  });
});

// 教练端回显只读本队：不查对手 submission、不构建对手球员（省掉一半阵容读取）
describe("教练端阵容回显只读本队", () => {
  it("双方都提交阵容：只返回本队，只查本队 submission 且只构建本队球员", async () => {
    const { env, sqlite } = freshEnv();
    const def = FORMS.find((f) => f.value === FORM)!;
    for (let i = 0; i < 11; i++) {
      insertPlayer(sqlite, { id: 201 + i, teamId: 11, name: `蓝队${201 + i}` });
    }
    const blueSlots = def.pos.map((pos, i) => ({
      lid: pos.lid,
      position: pos.position,
      player_id: 201 + i,
    }));
    insertSubmission(sqlite, {
      matchId: 802,
      teamId: 10,
      slotsJson: JSON.stringify(lineupSlots()),
      assignJson: JSON.stringify({ captain: 100 }),
    });
    insertSubmission(sqlite, {
      matchId: 802,
      teamId: 11,
      slotsJson: JSON.stringify(blueSlots),
    });

    const rec = recordingDb(env.DB as D1Database);
    env.DB = rec.db;

    const redRes = await getLineup(env, 802);
    expect(redRes.status).toBe(200);
    const red = ((await redRes.json()) as LineupBody).lineup!;
    expect(red.teamId).toBe(10);
    expect(red.teamName).toBe("红队");
    expect(red.starters.map((s) => s.playerId).sort((a, b) => a - b)).toEqual(
      lineupSlots().map((s) => s.player_id).sort((a, b) => a - b),
    );
    expect(red.starters.every((s) => typeof s.name === "string" && !s.name.startsWith("蓝队"))).toBe(true);

    const subQueries = rec.queries.filter((q) => q.sql.includes("FROM tactic_submission"));
    expect(subQueries).toHaveLength(1);
    expect(subQueries[0].sql).toContain("ts.team_id = ?");
    expect(subQueries[0].args).toEqual([802, 10]);
    const playerQueries = rec.queries.filter((q) => q.sql.includes("FROM player WHERE id IN"));
    expect(playerQueries).toHaveLength(1);
    expect(playerQueries[0].args.some((id) => typeof id === "number" && id >= 200)).toBe(false);
    const metaQueries = rec.queries.filter((q) => q.sql.includes("FROM player_meta WHERE fc_id IN"));
    expect(metaQueries).toHaveLength(1);
    expect(metaQueries[0].args.some((id) => typeof id === "number" && id >= 200)).toBe(false);

    // 绑到蓝队也只看蓝队那份，不碰红队
    env.AUTH_DB = authDb(11);
    rec.queries.length = 0;
    const blueRes = await getLineup(env, 802);
    expect(blueRes.status).toBe(200);
    const blue = ((await blueRes.json()) as LineupBody).lineup!;
    expect(blue.teamId).toBe(11);
    expect(blue.teamName).toBe("蓝队");
    expect(blue.starters.map((s) => s.playerId).sort((a, b) => a - b)).toEqual(
      blueSlots.map((s) => s.player_id).sort((a, b) => a - b),
    );
    const blueSubQueries = rec.queries.filter((q) => q.sql.includes("FROM tactic_submission"));
    expect(blueSubQueries).toHaveLength(1);
    expect(blueSubQueries[0].args).toEqual([802, 11]);
    const bluePlayerQueries = rec.queries.filter((q) => q.sql.includes("FROM player WHERE id IN"));
    expect(bluePlayerQueries).toHaveLength(1);
    expect(bluePlayerQueries[0].args.some((id) => typeof id === "number" && id < 200)).toBe(false);
  });

  it("对手阵容/球员数据损坏或额外时不影响本队回显", async () => {
    const { env, sqlite } = freshEnv();
    insertSubmission(sqlite, {
      matchId: 802,
      teamId: 10,
      slotsJson: JSON.stringify(lineupSlots()),
      assignJson: JSON.stringify({ captain: 101 }),
    });
    // 对手那条引用不存在的球员、带坏阵型与额外指派 id——本队读取根本不该碰它
    insertSubmission(sqlite, {
      matchId: 802,
      teamId: 11,
      slotsJson: JSON.stringify([
        { kind: "bench", player_id: 102 },
        { lid: 1, position: "GK", player_id: 434343 },
      ]),
      assignJson: JSON.stringify({ captain: 454545 }),
      form: "不存在的阵型",
    });

    const rec = recordingDb(env.DB as D1Database);
    env.DB = rec.db;

    const res = await getLineup(env, 802);
    expect(res.status).toBe(200);
    const lineup = ((await res.json()) as LineupBody).lineup!;
    expect(lineup.teamId).toBe(10);
    expect(lineup.teamName).toBe("红队");
    expect(lineup.form).toBe(FORM);
    expect(lineup.starters).toHaveLength(11);
    expect(lineup.starters.map((s) => s.playerId).sort((a, b) => a - b)).toEqual(
      lineupSlots().map((s) => s.player_id).sort((a, b) => a - b),
    );

    const subQueries = rec.queries.filter((q) => q.sql.includes("FROM tactic_submission"));
    expect(subQueries).toHaveLength(1);
    expect(subQueries[0].args).toEqual([802, 10]);
    expect(rec.queries.some((q) => q.sql.includes("FROM player WHERE id IN"))).toBe(true);
    const boundArgs = rec.queries.flatMap((q) => q.args);
    for (const bad of [102, 434343, 454545, 11]) {
      expect(boundArgs).not.toContain(bad);
    }
  });

  it("不存在 match 仍 404；存在但非本队参赛仍 200 {lineup:null} 且不读 tactic_submission", async () => {
    const { env } = freshEnv({ bind: 11 });
    const rec = recordingDb(env.DB as D1Database);
    env.DB = rec.db;

    const notFound = await getLineup(env, 99999);
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ message: "比赛不存在" });
    expect(rec.queries.some((q) => q.sql.includes("FROM tactic_submission"))).toBe(false);

    rec.queries.length = 0;
    // 冠军杯第 1 轮只有红队一侧，蓝队不参赛
    const otherMatch = await getLineup(env, 810);
    expect(otherMatch.status).toBe(200);
    expect(await otherMatch.json()).toEqual({ lineup: null });
    expect(rec.queries.some((q) => q.sql.includes("FROM tactic_submission"))).toBe(false);
  });
});

describe("教练端待开比赛的开球字段", () => {
  it("返回 kickoffWeek/Day/Time，并按开球时间把未排期场次放最后", async () => {
    const { env, sqlite } = freshEnv();
    // 802 是联赛第 3 轮；811 是冠军杯第 2 轮。给两场不同开球时间，验证按周次排序。
    sqlite.prepare("UPDATE match SET kickoff_week = 18, kickoff_day = 6, kickoff_time = '14:30' WHERE id = 802").run();
    sqlite.prepare("UPDATE match SET kickoff_week = 17, kickoff_day = 5, kickoff_time = '20:00' WHERE id = 811").run();
    const res = await app.request(
      "/api/coach/me/matches",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      matches: { id: number; kickoffWeek: number | null; kickoffDay: number | null; kickoffTime: string | null }[];
    };
    expect(body.matches.map((m) => m.id)).toEqual([811, 802]);
    expect(body.matches[0]).toMatchObject({ kickoffWeek: 17, kickoffDay: 5, kickoffTime: "20:00" });
    expect(body.matches[1]).toMatchObject({ kickoffWeek: 18, kickoffDay: 6, kickoffTime: "14:30" });
  });
});

describe("教练端球员赛季数据 BFF", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("按当前 club 赛季聚合全队，并写 KV 缓存", async () => {
    const { env } = freshEnv();
    env.CLUB_API_BASE = "https://club.test";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/api/seasons/current")) {
          return new Response(JSON.stringify({ season: { season: 9, status: "running" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (/\/api\/players\/\d+\/matches$/.test(url)) {
          return new Response(
            JSON.stringify({
              player: { position: "GK" },
              seasons: [
                {
                  season: 9,
                  total: {
                    appearances: 8,
                    goals: 2,
                    assists: 3,
                    yellow: 1,
                    red: 0,
                    ratingCount: 6,
                    avgRating: 7.25,
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const first = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(first.status).toBe(200);
    const body = (await first.json()) as CoachPlayerStatsResp;
    expect(body.season).toBe(9);
    expect(body.degraded).toBe(false);
    expect(body.players).toHaveLength(11);
    expect(body.players[0]).toMatchObject({
      stats: {
        appearances: 8,
        goals: 2,
        assists: 3,
        yellow: 1,
        red: 0,
        ratingCount: 6,
        avgRating: 7.25,
      },
    });
    expect(calls).toHaveLength(12); // current season + 11 players

    const second = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(second.status).toBe(200);
    expect(calls).toHaveLength(12); // 第二次直接命中 KV 缓存
  });

  it("club 不可达时仍返回名册，逐人降级为 null", async () => {
    const { env } = freshEnv();
    env.CLUB_API_BASE = "https://club.test";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoachPlayerStatsResp;
    expect(body.season).toBeNull(); // 没有 club 赛季，也没有 season 表种子
    expect(body.players).toHaveLength(11);
    expect(body.players.every((p) => p.stats === null)).toBe(true);
    expect(body.degraded).toBe(true);
  });

  it("透传门将位置与零封/扑救，并把缓存键升到 v2", async () => {
    const { env } = freshEnv();
    env.CLUB_API_BASE = "https://club.test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/seasons/current")) return jsonResponse({ season: { season: 9, status: "running" } });
        return jsonResponse({
          player: { position: "GK" },
          seasons: [
            {
              season: 9,
              total: {
                appearances: 8,
                goals: 0,
                assists: 0,
                yellow: 1,
                red: 0,
                ratingCount: 6,
                avgRating: 7.1,
                cleanSheets: 3,
                saves: 21,
              },
            },
          ],
        });
      }),
    );

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoachPlayerStatsResp;
    expect(body.players.every((p) => p.position === "GK")).toBe(true);
    expect(body.players[0]).toMatchObject({ position: "GK", stats: { cleanSheets: 3, saves: 21 } });

    // 缓存形状带上了新字段；旧键不再写入（v2 前缀是形状变更的边界）
    const kv = env.KV as unknown as KVNamespace;
    const cached = await kv.get("cache:coach-player-stats:v2:10:9");
    expect(cached).toContain('"position":"GK"');
    expect(cached).toContain('"cleanSheets":3');
    expect(cached).toContain('"saves":21');
    expect(await kv.get("cache:coach-player-stats:10:9")).toBeNull();
  });

  it("非门将缺零封/扑救补 0；有 position 但没有赛季 total 时 stats 为 null、position 仍透传", async () => {
    const { env } = freshEnv();
    env.CLUB_API_BASE = "https://club.test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/seasons/current")) return jsonResponse({ season: { season: 9 } });
        const pid = Number(/\/api\/players\/(\d+)\/matches$/.exec(url)?.[1] ?? 0);
        if (pid === 100) {
          // 有 total 但没有门将字段：按 0 补齐（前端门将列不会出现 undefined）
          return jsonResponse({ player: { position: "ST" }, seasons: [{ season: 9, total: { appearances: 2 } }] });
        }
        // 只有位置、没有赛季行：整条统计降级为 null，但位置分组仍可用
        return jsonResponse({ player: { position: "GK" }, seasons: [] });
      }),
    );

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    const body = (await res.json()) as CoachPlayerStatsResp;
    const p100 = body.players.find((p) => p.playerId === 100)!;
    expect(p100).toMatchObject({
      position: "ST",
      stats: { appearances: 2, cleanSheets: 0, saves: 0 },
    });
    const p101 = body.players.find((p) => p.playerId === 101)!;
    expect(p101).toMatchObject({ position: "GK", stats: null });
    expect(body.degraded).toBe(true);
  });

  const playerStatsEnv = () => {
    const recorded = recordingKV(new Map([["sess:tok-coach", JSON.stringify({ userId: 1 })]]));
    const { env } = freshEnv();
    env.KV = recorded.kv;
    return { env, recorded };
  };

  it("成功但无赛季 total 的球员不算接口失败：degraded=true 但整包 TTL=600，且写单球员 600s 缓存", async () => {
    const { env, recorded } = playerStatsEnv();
    env.CLUB_API_BASE = "https://club.test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/seasons/current")) return jsonResponse({ season: { season: 9 } });
        const pid = Number(/\/api\/players\/(\d+)\/matches$/.exec(url)?.[1] ?? 0);
        if (pid === 100) {
          return jsonResponse({
            player: { position: "ST" },
            seasons: [{ season: 9, total: { appearances: 5, goals: 3 } }],
          });
        }
        // 成功返回但没有赛季 total：统计降级为 null，但不是接口失败
        return jsonResponse({ player: { position: "GK" }, seasons: [] });
      }),
    );

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoachPlayerStatsResp;
    expect(body.degraded).toBe(true);
    expect(body.players.find((p) => p.playerId === 100)?.stats?.goals).toBe(3);
    expect(body.players.find((p) => p.playerId === 101)).toMatchObject({ position: "GK", stats: null });

    const wholePuts = recorded.puts.filter((p) => p.key === "cache:coach-player-stats:v2:10:9");
    expect(wholePuts).toHaveLength(1);
    expect(wholePuts[0]?.ttl).toBe(600);

    const playerPuts = recorded.puts.filter((p) => p.key.startsWith("cache:coach-player-stat:v1:9:"));
    expect(playerPuts).toHaveLength(11);
    expect(playerPuts.every((p) => p.ttl === 600)).toBe(true);
    const p101 = playerPuts.find((p) => p.key === "cache:coach-player-stat:v1:9:101");
    expect(JSON.parse(p101!.value)).toEqual({ position: "GK", stats: null });
    const p100 = playerPuts.find((p) => p.key === "cache:coach-player-stat:v1:9:100");
    expect(JSON.parse(p100!.value)).toMatchObject({ position: "ST", stats: { goals: 3 } });
  });

  it("某球员 club 接口失败/503：整包 TTL=60、degraded=true，失败球员不写单球员缓存", async () => {
    const { env, recorded } = playerStatsEnv();
    env.CLUB_API_BASE = "https://club.test";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/seasons/current")) return jsonResponse({ season: { season: 9 } });
        const pid = Number(/\/api\/players\/(\d+)\/matches$/.exec(url)?.[1] ?? 0);
        if (pid === 101) return new Response("down", { status: 503 });
        return jsonResponse({
          player: { position: "ST" },
          seasons: [{ season: 9, total: { appearances: 1 } }],
        });
      }),
    );

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoachPlayerStatsResp;
    expect(body.degraded).toBe(true);
    expect(body.players.find((p) => p.playerId === 101)?.stats).toBeNull();
    expect(body.players.find((p) => p.playerId === 100)?.stats?.appearances).toBe(1);

    const wholePuts = recorded.puts.filter((p) => p.key === "cache:coach-player-stats:v2:10:9");
    expect(wholePuts).toHaveLength(1);
    expect(wholePuts[0]?.ttl).toBe(60);

    const playerPuts = recorded.puts.filter((p) => p.key.startsWith("cache:coach-player-stat:v1:9:"));
    expect(playerPuts).toHaveLength(10); // 11 人里 101 失败，不写缓存
    expect(playerPuts.every((p) => p.ttl === 600)).toBe(true);
    expect(playerPuts.map((p) => p.key)).not.toContain("cache:coach-player-stat:v1:9:101");
    expect(playerPuts.map((p) => p.key)).toContain("cache:coach-player-stat:v1:9:100");
  });

  it("删除整包缓存后再次请求：成功/无数据球员命中单球员缓存，不再打 club", async () => {
    const { env, recorded } = playerStatsEnv();
    env.CLUB_API_BASE = "https://club.test";
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/api/seasons/current")) return jsonResponse({ season: { season: 9 } });
        const pid = Number(/\/api\/players\/(\d+)\/matches$/.exec(url)?.[1] ?? 0);
        if (pid === 100) {
          return jsonResponse({
            player: { position: "ST" },
            seasons: [{ season: 9, total: { appearances: 4, goals: 1 } }],
          });
        }
        return jsonResponse({ player: { position: "GK" }, seasons: [] });
      }),
    );

    const first = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(first.status).toBe(200);
    expect(calls).toHaveLength(12); // 当前赛季 + 11 名球员

    await env.KV.delete("cache:coach-player-stats:v2:10:9");
    const second = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(second.status).toBe(200);
    const body = (await second.json()) as CoachPlayerStatsResp;
    expect(calls).toHaveLength(12); // 单球员缓存全命中，无新增 club 请求
    expect(body.degraded).toBe(true);
    expect(body.players.find((p) => p.playerId === 100)?.stats?.goals).toBe(1);
    expect(body.players.find((p) => p.playerId === 101)).toMatchObject({ position: "GK", stats: null });

    const wholePuts = recorded.puts.filter((p) => p.key === "cache:coach-player-stats:v2:10:9");
    expect(wholePuts).toHaveLength(2);
    expect(wholePuts.every((p) => p.ttl === 600)).toBe(true);
  });

  it("CLUB_API_BASE 缺失时仍 60s 整包缓存、degraded=true，且不写单球员缓存", async () => {
    const { env, recorded } = playerStatsEnv();
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoachPlayerStatsResp;
    expect(body.season).toBeNull();
    expect(body.players.every((p) => p.stats === null)).toBe(true);
    expect(body.degraded).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const wholePuts = recorded.puts.filter((p) => p.key === "cache:coach-player-stats:v2:10:unknown");
    expect(wholePuts).toHaveLength(1);
    expect(wholePuts[0]?.ttl).toBe(60);
    expect(recorded.puts.some((p) => p.key.startsWith("cache:coach-player-stat:v1:"))).toBe(false);
  });

  it("赛季不可用时仍 60s 整包缓存、degraded=true，且不写单球员缓存", async () => {
    const { env, recorded } = playerStatsEnv();
    env.CLUB_API_BASE = "https://club.test";
    const fetchMock = vi.fn(async () => new Response("down", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await app.request(
      "/api/coach/me/player-stats",
      { headers: { Cookie: "whl_session=tok-coach" } },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CoachPlayerStatsResp;
    expect(body.season).toBeNull();
    expect(body.degraded).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1); // 仅尝试取当前赛季，无赛季不逐个查球员

    const wholePuts = recorded.puts.filter((p) => p.key === "cache:coach-player-stats:v2:10:unknown");
    expect(wholePuts).toHaveLength(1);
    expect(wholePuts[0]?.ttl).toBe(60);
    expect(recorded.puts.some((p) => p.key.startsWith("cache:coach-player-stat:v1:"))).toBe(false);
  });
});

// MyTeam 工作台 B/C 共用的赛季视图：一次取整季场次，本队视角 + 积分榜摘要。
describe("教练端本队赛季（/me/season）", () => {
  const seasonOf = async (env: Record<string, unknown>, qs = "") => {
    const res = await getSeason(env, qs);
    expect(res.status).toBe(200);
    return ((await res.json()) as CoachMeSeasonResp).season;
  };

  it("默认赛事 = 最近一场待开比赛所在赛事；场次按本队视角映射", async () => {
    const { env } = freshEnv();
    const season = (await seasonOf(env))!;
    expect(season).toMatchObject({
      tournamentId: 9,
      tournamentName: "冠军杯",
      tournamentStatus: "running",
      entryId: 600,
      stageId: 90,
      stageName: null,
      stageKind: "round_robin",
      stageLabel: "联赛阶段",
      team: { id: 10, name: "红队", logoUrl: null },
    });
    expect(season.matches.map((m) => m.id)).toEqual([810, 811]);
    const [finished, pending] = season.matches;
    // 对手 entry 未落位 → opponent 为 null（不是空壳对象）
    expect(finished).toMatchObject({
      status: "finished",
      side: "home",
      isBye: false,
      opponent: null,
      scoreFor: null,
      scoreAgainst: null,
      result: "D",
      walkoverSide: null,
      lineupSubmitted: false,
      proxyGranted: false,
      kickoffWeek: null,
      kickoffDay: null,
      kickoffTime: null,
    });
    expect(pending).toMatchObject({ status: "pending", result: null });
    expect(season.nextMatch?.id).toBe(811);
    expect(season.nextMatches.map((m) => m.id)).toEqual([811]);
    expect(season.recentMatches.map((m) => m.id)).toEqual([810]);
    // 全赛事视图：默认赛事之外的联赛场次也要带 tournamentId/name
    expect(season.allMatches.map((m) => m.id)).toEqual([800, 810, 801, 811, 802]);
    expect(season.allMatches.map((m) => m.tournamentName)).toEqual([
      "联赛",
      "冠军杯",
      "联赛",
      "冠军杯",
      "联赛",
    ]);
    expect(season.allNextMatches.map((m) => m.id)).toEqual([811, 802]);
    expect(season.allRecentMatches.map((m) => m.id)).toEqual([801, 810, 800]);
    // 跨赛事时同一球队 entry 不同：主客必须按 team_id 判，不能拿默认赛事 entry 600 比。
    const cupHome = season.allMatches.find((m) => m.id === 811)!;
    expect(cupHome).toMatchObject({ side: "home", opponent: null });
    const leagueAway = season.allMatches.find((m) => m.id === 802)!;
    expect(leagueAway.side).toBe("home");
    // 无积分榜 → 本队完赛聚合；points/rank 无来源必须为 null（不是 0/1）
    expect(season.summary).toMatchObject({
      played: 1,
      won: 0,
      drawn: 1,
      lost: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      goalDiff: 0,
      points: null,
      rank: null,
      rankLabel: null,
      stageName: null,
      form: ["D"],
      rankTrend: [],
    });
    // 无榜行回落：不带走势纵轴域 / 总名次标记
    expect(season.summary.rankDomainMax).toBeUndefined();
    expect(season.summary.rankTrendOverall).toBeUndefined();
  });

  it("默认赛事按最近开球时间选，不按赛事创建时间", async () => {
    const { env, sqlite } = freshEnv();
    // 联赛赛事更早创建，但联赛第 3 轮先开球；冠军杯赛事更新、但比赛更晚。
    sqlite
      .prepare("UPDATE match SET kickoff_week = 20, kickoff_day = 5, kickoff_time = '16:30' WHERE id = 802")
      .run();
    sqlite
      .prepare("UPDATE match SET kickoff_week = 22, kickoff_day = 2, kickoff_time = '21:00' WHERE id = 811")
      .run();

    const statusRes = await getStatus(env);
    const statusBody = (await statusRes.json()) as { tournamentId: number | null };
    expect(statusBody.tournamentId).toBe(7);

    const season = (await seasonOf(env))!;
    expect(season.tournamentId).toBe(7);
    expect(season.nextMatch?.id).toBe(802);
  });

  it("默认链没有待开比赛时回落到最新报名赛事，而不是草稿/空赛事", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', finished_at = '2026-03-01T10:00:00Z' WHERE id IN (802, 811)",
      )
      .run();

    const season = (await seasonOf(env))!;
    expect(season).toMatchObject({ tournamentId: 9, entryId: 600 });
    expect(season.nextMatch).toBeNull();
    expect(season.matches.every((m) => m.status === "finished")).toBe(true);
  });

  it("默认链跳过归档赛事：有待开也不选，最新报名回落也不选", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', finished_at = '2026-03-01T10:00:00Z' WHERE id IN (802, 811)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (15, 1, '归档杯', 'round_robin', 'archived', 1, '2026-05-01T00:00:00Z')",
      )
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (95, 15, 'round_robin', 1)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (650, 15, 10, 1)").run();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (870, 95, 1, 1, 650, NULL, 'pending')",
      )
      .run();

    const season = (await seasonOf(env))!;
    expect(season.tournamentId).toBe(9);
  });

  it("未绑队：/me/season 直接返回 { season: null }", async () => {
    const { env } = freshEnv({ bind: null });
    const res = await getSeason(env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ season: null });
  });

  it("显式 tournamentId：比分/点球按本队视角，最近五场倒序", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE match SET score_home = 2, score_away = 1 WHERE id = 800").run();
    sqlite.prepare("UPDATE match SET score_home = 0, score_away = 2 WHERE id = 801").run();
    // 决赛点球 4:3（比分 2:2）：胜负由 winner_entry_id 表达，点球比分按本队视角
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', score_home = 2, score_away = 2, pen_home = 4, pen_away = 3, winner_entry_id = 500, finished_at = '2026-01-24T10:00:00Z' WHERE id = 802",
      )
      .run();

    const season = (await seasonOf(env, "?tournamentId=7"))!;
    expect(season).toMatchObject({
      tournamentId: 7,
      tournamentName: "联赛",
      entryId: 500,
      stageId: 70,
      stageLabel: "联赛阶段",
      stageKind: "round_robin",
      team: { id: 10, name: "红队" },
    });
    const [m800, m801, m802] = season.matches;
    expect(m800).toMatchObject({
      side: "home",
      opponent: { teamId: 11, name: "蓝队", logoUrl: null },
      scoreFor: 2,
      scoreAgainst: 1,
      penFor: null,
      penAgainst: null,
      result: "W",
    });
    expect(m801).toMatchObject({ side: "away", scoreFor: 2, scoreAgainst: 0, result: "W" });
    expect(m802).toMatchObject({
      status: "finished",
      scoreFor: 2,
      scoreAgainst: 2,
      penFor: 4,
      penAgainst: 3,
      result: "W",
    });
    expect(season.nextMatch).toBeNull();
    expect(season.nextMatches).toEqual([]);
    expect(season.recentMatches.map((m) => m.id)).toEqual([802, 801, 800]);
    expect(season.summary).toMatchObject({
      played: 3,
      won: 3,
      drawn: 0,
      lost: 0,
      goalsFor: 6,
      goalsAgainst: 3,
      goalDiff: 3,
      points: null,
      rank: null,
      rankLabel: null,
      form: ["W", "W", "W"],
    });
  });

  it("tournamentId 校验：草稿 / 未报名 / 非法一律 404；已报名但未排赛程返回空赛季", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (12, 1, '蓝杯', 'round_robin', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (610, 12, 11, 1)").run();

    for (const qs of ["?tournamentId=8", "?tournamentId=12", "?tournamentId=999", "?tournamentId=abc", "?tournamentId=0"]) {
      const res = await getSeason(env, qs);
      expect(res.status, qs).toBe(404);
      expect(await res.json()).toEqual({ message: "赛事不存在" });
    }

    // 蓝队自己报名了同一赛事（还没排赛程）：不是 404，而是空赛季；
    // 阶段仍按「第一个非淘汰阶段」兜底，别让空赛程丢掉阶段名
    const blue = freshEnv({ bind: 11 });
    blue.sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (12, 1, '蓝杯', 'round_robin', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    blue.sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (92, 12, 'group', 1, '东区')",
      )
      .run();
    blue.sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (610, 12, 11, 1)").run();
    const season = (await seasonOf(blue.env, "?tournamentId=12"))!;
    expect(season).toMatchObject({
      tournamentId: 12,
      tournamentName: "蓝杯",
      entryId: 610,
      stageId: 92,
      stageName: "东区",
      stageKind: "group",
      stageLabel: "东区",
      team: { id: 11, name: "蓝队" },
    });
    expect(season.matches).toEqual([]);
    expect(season.nextMatch).toBeNull();
    expect(season.nextMatches).toEqual([]);
    expect(season.recentMatches).toEqual([]);
    expect(season.summary).toMatchObject({ played: 0, points: null, rank: null, rankLabel: null, form: [] });
  });

  it("轮空：isBye=true、不进下一场/最近场次，但仍留在完整赛程", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, note) VALUES (812, 70, 4, 1, 500, NULL, 'pending', '轮空')",
      )
      .run();
    const season = (await seasonOf(env, "?tournamentId=7"))!;
    expect(season.matches.map((m) => m.id)).toEqual([800, 801, 802, 812]);
    expect(season.matches.find((m) => m.id === 812)).toMatchObject({
      isBye: true,
      opponent: null,
      status: "pending",
      result: null,
    });
    expect(season.nextMatch?.id).toBe(802);
    expect(season.nextMatches.map((m) => m.id)).toEqual([802]);
    expect(season.recentMatches.map((m) => m.id)).toEqual([801, 800]);
  });

  it("阵容提交与代打授权按场透出", async () => {
    const { env, sqlite } = freshEnv();
    expect((await submitLineup(env, 802, { form: FORM, slots: lineupSlots() })).status).toBe(200);
    sqlite
      .prepare("INSERT INTO lineup_proxy_grant (match_id, team_id, grantee_user_id, granted_by) VALUES (802, 10, 1, 1)")
      .run();
    // 已撤销的授权不算（子查询只取 revoked_at IS NULL 的最小 id）
    sqlite
      .prepare(
        "INSERT INTO lineup_proxy_grant (match_id, team_id, grantee_user_id, granted_by, revoked_at) VALUES (811, 10, 1, 1, '2026-02-01T00:00:00Z')",
      )
      .run();

    const season = (await seasonOf(env, "?tournamentId=7"))!;
    expect(season.matches.find((m) => m.id === 802)).toMatchObject({
      lineupSubmitted: true,
      proxyGranted: true,
    });
    // 只有已撤销授权的那场：开赛前也不算代打权限
    const season9 = (await seasonOf(env, "?tournamentId=9"))!;
    expect(season9.matches.find((m) => m.id === 811)?.proxyGranted).toBe(false);
  });

  it("接下来五场封顶 5 场；最近五场取最后 5 场并倒序", async () => {
    const { env, sqlite } = freshEnv();
    const addPending = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (?, 70, ?, 1, 500, 501, 'pending')",
    );
    for (let i = 0; i < 5; i++) addPending.run(803 + i, 4 + i);
    const addFinished = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, score_home, score_away, finished_at) VALUES (?, 70, ?, 1, 500, 501, 'finished', 1, 0, ?)",
    );
    for (let i = 0; i < 7; i++) {
      addFinished.run(830 + i, 10 + i, `2026-02-${String(10 + i).padStart(2, "0")}T10:00:00Z`);
    }

    const season = (await seasonOf(env, "?tournamentId=7"))!;
    expect(season.nextMatches.map((m) => m.id)).toEqual([802, 803, 804, 805, 806]);
    expect(season.recentMatches.map((m) => m.id)).toEqual([836, 835, 834, 833, 832]);
    expect(season.recentMatches.every((m) => m.result === "W")).toBe(true);
  });

  it("弃权：单方弃权判对侧胜，双弃权不判胜负但透传 walkoverSide；winner_entry_id 决定点球/加时胜者", async () => {
    const { env, sqlite } = freshEnv();
    const ins = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, walkover_side, score_home, score_away, winner_entry_id, finished_at) VALUES (?, 70, ?, 1, ?, ?, 'finished', ?, 0, 0, ?, ?)",
    );
    ins.run(840, 20, 500, 501, "home", null, "2026-03-01T10:00:00Z"); // 本队弃权 → L
    ins.run(841, 21, 500, 501, "away", null, "2026-03-02T10:00:00Z"); // 对手弃权 → W
    ins.run(842, 22, 501, 500, "both", null, "2026-03-03T10:00:00Z"); // 双弃权 → 不判胜负
    ins.run(843, 23, 500, 501, "", 501, "2026-03-04T10:00:00Z"); // 点球/加时由 winner 定 → L

    const season = (await seasonOf(env, "?tournamentId=7"))!;
    const byId = new Map(season.matches.map((m) => [m.id, m]));
    expect(byId.get(840)).toMatchObject({ side: "home", walkoverSide: "home", result: "L" });
    expect(byId.get(841)).toMatchObject({ side: "home", walkoverSide: "away", result: "W" });
    expect(byId.get(842)).toMatchObject({ side: "away", walkoverSide: "both", result: null });
    expect(byId.get(843)).toMatchObject({ side: "home", walkoverSide: null, result: "L" });
  });

  it("away 单方弃权按对侧胜；双弃权 summary 与榜上同口径记 L", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (14, 1, '弃权杯', 'round_robin', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (94, 14, 'round_robin', 1)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (630, 14, 10, 1)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (631, 14, 11, 2)").run();
    const ins = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, walkover_side, finished_at) VALUES (?, 94, ?, 1, ?, ?, 'finished', ?, ?)",
    );
    ins.run(860, 1, 631, 630, "home", "2026-04-05T10:00:00Z"); // 红队客场，主队弃权 → W
    ins.run(861, 2, 630, 631, "both", "2026-04-06T10:00:00Z"); // 双弃权 → 双方各记 L

    const season = (await seasonOf(env, "?tournamentId=14"))!;
    const byId = new Map(season.matches.map((m) => [m.id, m]));
    expect(byId.get(860)).toMatchObject({ side: "away", walkoverSide: "home", result: "W" });
    expect(byId.get(861)).toMatchObject({ side: "home", walkoverSide: "both", result: null });
    expect(season.summary).toMatchObject({
      played: 2,
      won: 1,
      drawn: 0,
      lost: 1,
      form: ["W", "L"],
    });
  });


  it("淘汰赛：没有积分榜 → summary 用本队完赛聚合，rank/points 为 null，stageLabel 回落赛制文案", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (13, 1, '季后赛', 'single_elim', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (93, 13, 'elim', 1)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (620, 13, 10, 1)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (621, 13, 11, 2)").run();
    const m = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, score_home, score_away, finished_at) VALUES (?, 93, ?, 1, 620, ?, ?, ?, ?, ?)",
    );
    m.run(850, 1, 621, "finished", 3, 1, "2026-04-05T10:00:00Z");
    m.run(851, 2, null, "pending", null, null, null);

    const season = (await seasonOf(env, "?tournamentId=13"))!;
    expect(season).toMatchObject({ stageId: 93, stageName: null, stageKind: "elim", stageLabel: "淘汰赛" });
    expect(season.nextMatch?.id).toBe(851);
    expect(season.nextMatch?.opponent).toBeNull(); // 对手未定
    expect(season.summary).toMatchObject({
      played: 1,
      won: 1,
      drawn: 0,
      lost: 0,
      goalsFor: 3,
      goalsAgainst: 1,
      goalDiff: 2,
      points: null,
      rank: null,
      rankLabel: null,
      form: ["W"],
      rankTrend: [],
    });
    // 淘汰赛无积分榜：不返回走势纵轴域 / 总名次标记
    expect(season.summary.rankDomainMax).toBeUndefined();
    expect(season.summary.rankTrendOverall).toBeUndefined();
  });

  it("积分榜命中：summary 取榜上行（pts/rank/rankLabel/form/rankTrend）而不是本地聚合", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE match SET score_home = 2, score_away = 1 WHERE id = 800").run();
    sqlite.prepare("UPDATE match SET score_home = 0, score_away = 2 WHERE id = 801").run();
    // pts=7 故意与两胜的 6 分不同：证明 summary 取的是榜上行，不是本地重算
    sqlite
      .prepare(
        "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (70, NULL, 500, 2, 2, 0, 0, 7, 4, 1)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (70, NULL, 501, 2, 1, 0, 1, 3, 2, 2)",
      )
      .run();
    const snap = sqlite.prepare(
      "INSERT INTO standing_rank_snapshot (tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    snap.run(7, 70, 0, 1, 500, 10, 2, 1, 1, 0, 0, 2, 1, 3, 0);
    snap.run(7, 70, 0, 2, 500, 10, 1, 2, 2, 0, 0, 4, 1, 7, 0);

    const season = (await seasonOf(env, "?tournamentId=7"))!;
    expect(season.summary).toMatchObject({
      played: 2,
      won: 2,
      drawn: 0,
      lost: 0,
      goalsFor: 4,
      goalsAgainst: 1,
      goalDiff: 3,
      points: 7,
      rank: 1,
      rankLabel: "1st",
      form: ["W", "W"],
      rankTrend: [
        { round: 1, displayRound: null, rank: 2, played: 1, pts: 3, goalDiff: 1 },
        { round: 2, displayRound: null, rank: 1, played: 2, pts: 7, goalDiff: 3 },
      ],
      rankDomainMax: 2,
      rankTrendOverall: false,
    });
    expect(season.nextMatch).toMatchObject({
      id: 802,
      opponent: { teamId: 11, name: "蓝队" },
      opponentRecord: { won: 1, drawn: 0, lost: 1 },
    });
  });

  it("多个非淘汰阶段：只读目标阶段积分榜，standing/对手/近况与旧口径一致", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.prepare("UPDATE stage SET kind = 'group' WHERE id = 70").run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (71, 7, 'group', 2)").run();
    sqlite.prepare("UPDATE match SET score_home = 2, score_away = 1 WHERE id = 800").run();
    sqlite.prepare("UPDATE match SET score_home = 0, score_away = 2 WHERE id = 801").run();
    // 目标阶段（70）与另一个小组阶段（71）都有积分榜；71 是干扰项，任何字段都不该进入响应
    const ins = sqlite.prepare(
      "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    ins.run(70, 500, 2, 2, 0, 0, 7, 4, 1);
    ins.run(70, 501, 2, 0, 1, 1, 1, 2, 4);
    ins.run(71, 500, 1, 1, 0, 0, 3, 9, 0);
    ins.run(71, 501, 1, 0, 0, 1, 0, 0, 9);

    const { db, queries } = recordingDb(env.DB);
    const season = (await seasonOf({ ...env, DB: db }, "?tournamentId=7"))!;
    expect(season).toMatchObject({
      tournamentId: 7,
      entryId: 500,
      stageId: 70,
      stageKind: "group",
      stageLabel: "小组赛",
    });
    expect(season.summary).toMatchObject({
      played: 2,
      won: 2,
      drawn: 0,
      lost: 0,
      goalsFor: 4,
      goalsAgainst: 1,
      goalDiff: 3,
      points: 7,
      rank: 1,
      rankLabel: "1st",
      form: ["W", "W"],
    });
    expect(season.nextMatch).toMatchObject({
      id: 802,
      opponent: { teamId: 11, name: "蓝队" },
      opponentRecord: { won: 0, drawn: 1, lost: 1 },
    });

    // 积分榜只按目标阶段读（主查询 + 走势纵轴域 COUNT 都只绑 70；不再遍历全部阶段扇出）
    const standingQueries = queries.filter((q) => /FROM\s+standing\b/i.test(q.sql));
    expect(standingQueries.length).toBeGreaterThan(0);
    for (const q of standingQueries) expect(q.args).toEqual([70]);
    const stageFinishedQueries = queries.filter((q) =>
      /FROM\s+match\s+WHERE\s+stage_id\s*=\s*\?/i.test(q.sql),
    );
    expect(stageFinishedQueries.map((q) => q.args)).toEqual([[70]]);
    // 走势链解析只拉一次赛事级阶段元数据，不再逐阶段查榜
    const stageListQueries = queries.filter((q) => /config_json\s+FROM\s+stage/i.test(q.sql));
    expect(stageListQueries).toHaveLength(1);
    expect(stageListQueries[0].args).toEqual([7]);
  });

  it("目标阶段是淘汰赛：不读积分榜，summary 仍回落本队完赛聚合", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (13, 1, '季后赛', 'single_elim', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (93, 13, 'elim', 1)").run();
    sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (94, 13, 'group', 2)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (620, 13, 10, 1)").run();
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (621, 13, 11, 2)").run();
    const m = sqlite.prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, score_home, score_away, finished_at) VALUES (?, ?, ?, 1, 620, ?, ?, ?, ?, ?)",
    );
    m.run(850, 93, 1, 621, "finished", 3, 1, "2026-04-05T10:00:00Z");
    m.run(851, 93, 2, null, "pending", null, null, null);
    // 同赛事还有小组阶段积分榜：目标阶段是淘汰赛，这份榜任何字段都不该被读取
    sqlite
      .prepare(
        "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (94, NULL, 620, 1, 1, 0, 0, 3, 9, 0)",
      )
      .run();

    const { db, queries } = recordingDb(env.DB);
    const season = (await seasonOf({ ...env, DB: db }, "?tournamentId=13"))!;
    expect(season).toMatchObject({ stageId: 93, stageKind: "elim", stageLabel: "淘汰赛" });
    expect(season.nextMatch?.id).toBe(851);
    expect(season.summary).toMatchObject({
      played: 1,
      won: 1,
      drawn: 0,
      lost: 0,
      goalsFor: 3,
      goalsAgainst: 1,
      goalDiff: 2,
      points: null,
      rank: null,
      rankLabel: null,
      form: ["W"],
    });
    expect(queries.filter((q) => /FROM\s+standing\b/i.test(q.sql))).toEqual([]);
  });

  it("旧榜行无快照：summary.rankTrend 为 []", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (70, NULL, 500, 2, 2, 0, 0, 7, 4, 1)",
      )
      .run();

    const season = (await seasonOf(env, "?tournamentId=7"))!;
    expect(season.summary).toMatchObject({
      points: 7,
      rank: 1,
      rankDomainMax: 1,
      rankTrendOverall: false,
    });
    expect(season.summary.rankTrend).toEqual([]);
  });

  it("多组小组赛：summary.rankDomainMax 等于本组行数（null 组也按 null===null 统计），不是全阶段行数", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (14, 1, '多组杯', 'group_knockout', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    const team = sqlite.prepare(
      "INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, '2026-01-01T00:00:00Z')",
    );
    for (const [id, name] of [[12, "绿队"], [13, "黄队"], [14, "紫队"], [15, "橙队"]] as const) {
      team.run(id, name);
    }
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (96, 14, 'group', 1, '小组赛')")
      .run();
    sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (960, 96, ?, 1)').run("A 组");
    sqlite.prepare('INSERT INTO "group" (id, stage_id, name, sort_order) VALUES (961, 96, ?, 2)').run("B 组");
    const e = sqlite.prepare(
      "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, 14, ?, ?, ?)",
    );
    e.run(630, 10, 1, null); // 目标队：null 组 2 行之一
    e.run(631, 11, 2, 960);
    e.run(632, 12, 3, 960);
    e.run(633, 13, 4, 960);
    e.run(634, 14, 5, 961);
    e.run(635, 15, 6, null);

    // 全阶段 6 行：A 组 3 行、B 组 1 行、null 组 2 行（目标队所在组）
    const standing = sqlite.prepare(
      "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (96, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    standing.run(null, 630, 2, 2, 0, 0, 6, 4, 1);
    standing.run(null, 635, 2, 0, 0, 2, 0, 1, 4);
    standing.run(960, 631, 2, 2, 0, 0, 6, 5, 0);
    standing.run(960, 632, 2, 1, 0, 1, 3, 2, 2);
    standing.run(960, 633, 2, 0, 0, 2, 0, 0, 5);
    standing.run(961, 634, 2, 1, 0, 1, 3, 2, 3);

    const season = (await seasonOf(env, "?tournamentId=14"))!;
    expect(season).toMatchObject({ tournamentId: 14, entryId: 630, stageId: 96, stageKind: "group" });
    expect(season.summary).toMatchObject({
      played: 2,
      points: 6,
      rank: 1,
      rankTrend: [],
      rankDomainMax: 2,
      rankTrendOverall: false,
    });
  });

  it("循环赛带 carry：summary.rankTrend 拼接上游历史并带偏移，rankDomainMax=根阶段规模、rankTrendOverall=true", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (14, 1, '冲刺杯', 'round_robin', 'running', 1, '2026-04-01T00:00:00Z')",
      )
      .run();
    const team = sqlite.prepare(
      "INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, '2026-01-01T00:00:00Z')",
    );
    team.run(12, "绿队");
    team.run(13, "黄队");
    sqlite
      .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (96, 14, 'round_robin', 1, '预赛')")
      .run();
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (97, 14, 'round_robin', 2, '冲刺组', ?)",
      )
      .run(
        JSON.stringify({
          source: { from: 2, to: 4, fromStage: 96 },
          carry: { mode: "record", multiplier: 1, fromStage: 96 },
        }),
      );
    const e = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 14, ?, ?)");
    e.run(630, 10, 1);
    e.run(631, 11, 2);
    e.run(632, 12, 3);
    e.run(633, 13, 4);
    // 预赛 4 行 → 链根域 4；目标阶段 2 行 + 偏移 1 = 3，纵轴域取根阶段 4
    const standing = sqlite.prepare(
      "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const entryId of [630, 631, 632, 633]) standing.run(96, entryId, 1, 1, 0, 0, 3, 2, 0);
    standing.run(97, 630, 1, 1, 0, 0, 3, 1, 0);
    standing.run(97, 631, 1, 1, 0, 0, 3, 1, 0);
    sqlite
      .prepare(
        "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status) VALUES (870, 97, 1, 1, 630, 631, 'pending')",
      )
      .run();
    // 轮次窗口映射：预赛 displayRound=1，冲刺组 displayRound=2
    sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S1', 20)").run();
    const rw = sqlite.prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, 1, 14, 'league', ?, NULL, 1, 1, 1)",
    );
    rw.run(71, 1);
    rw.run(72, 2);
    const srw = sqlite.prepare(
      "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, 0, ?, ?)",
    );
    srw.run(96, 1, 71, 1);
    srw.run(97, 1, 72, 2);
    const snap = sqlite.prepare(
      "INSERT INTO standing_rank_snapshot (tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted) VALUES (14, ?, 0, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 0)",
    );
    snap.run(96, 1, 630, 10, 2, 1, 1, 2, 0, 3);
    snap.run(97, 1, 630, 10, 1, 1, 1, 1, 0, 3);

    const season = (await seasonOf(env, "?tournamentId=14"))!;
    expect(season.summary).toMatchObject({
      points: 3,
      rank: 1,
      rankDomainMax: 4,
      rankTrendOverall: true,
    });
    expect(season.summary.rankTrend).toEqual([
      { round: 1, displayRound: 1, rank: 2, played: 1, pts: 3, goalDiff: 2 },
      { round: 1, displayRound: 2, rank: 2, played: 1, pts: 3, goalDiff: 1 },
    ]);
  });

  it("本队没有任何报名：season 为 null（200）", async () => {
    const { env, sqlite } = freshEnv();
    sqlite.exec("DELETE FROM injury_miss; DELETE FROM injury; DELETE FROM match_event; DELETE FROM match; DELETE FROM entry;");
    const res = await getSeason(env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ season: null });
  });

  it("未登录：401", async () => {
    const { env } = freshEnv();
    const res = await app.request("/api/coach/me/season", {}, env);
    expect(res.status).toBe(401);
  });
});

describe("教练端本队名册（/me/team）", () => {
  it("logoUrl 由 logo_key 生成；logo_key 为空时为 null", async () => {
    const withLogo = freshEnv();
    withLogo.sqlite.prepare("UPDATE team SET logo_key = 'team/10/logo.png' WHERE id = 10").run();
    const body = (await (await getTeam(withLogo.env)).json()) as {
      team: { id: number; name: string; logoUrl: string | null };
    };
    expect(body.team).toMatchObject({ id: 10, name: "红队", logoUrl: "/api/media/team/10/logo.png" });

    const noLogo = freshEnv();
    const body2 = (await (await getTeam(noLogo.env)).json()) as { team: { logoUrl: string | null } };
    expect(body2.team.logoUrl).toBeNull();
  });

  it("positionGroup 由 player_meta 的 PosID1..4 推导，无 meta / 未知位置码为 null", async () => {
    const { env, sqlite } = freshEnv();
    const ins = sqlite.prepare(
      "INSERT INTO player_meta (fc_id, attrs, synced_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')",
    );
    ins.run(100, JSON.stringify({ PosID1: 0 })); // GK
    ins.run(101, JSON.stringify({ PosID1: 5 })); // CB → DEF
    ins.run(103, JSON.stringify({ PosID1: 14 })); // CM → MID
    ins.run(104, JSON.stringify({ PosID1: 25 })); // ST → FWD
    ins.run(105, JSON.stringify({ PosID1: -1 })); // "-" → 不分组
    ins.run(106, JSON.stringify({ PosID1: 99 })); // 未知码 → 不分组
    // 107 没有 meta

    const body = (await (await getTeam(env)).json()) as {
      team: { players: { id: number; positionGroup: string | null }[] };
    };
    const groupOf = new Map(body.team.players.map((p) => [p.id, p.positionGroup]));
    expect(groupOf.get(100)).toBe("GK");
    expect(groupOf.get(101)).toBe("DEF");
    expect(groupOf.get(103)).toBe("MID");
    expect(groupOf.get(104)).toBe("FWD");
    expect(groupOf.get(105)).toBeNull();
    expect(groupOf.get(106)).toBeNull();
    expect(groupOf.get(107)).toBeNull();
  });
});
