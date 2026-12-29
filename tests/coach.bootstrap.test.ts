// 教练首屏聚合端点 /api/coach/bootstrap（v5.0.2）：
// 战术板首屏原来 4 个 effect 各发一次请求（本队名单 / 战术存档 / 待选比赛 / 代打授权），
// 合成一个端点后前端首屏请求从 4 降到 1。这里钉两件事：
//   1. 四段的形状与内容跟拆开的四个端点**逐字一致**（共用同一批构造器，防日后只改一边而漂移）；
//   2. 未绑队时四段各自退化成 null / 空数组，不抛错。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";

// 认证中心的极简镜像：boundTeamId / teamMembers / boundAccounts 只跑裸 SQL（worker/lib/authClient.ts）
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

function freshEnv(bind: number | null, opts: { grant?: boolean } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(1, "教练甲", "", "x", "coach", 0, 0);

  const iso = "2026-01-01T00:00:00Z";
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', ?)").run(iso);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', ?)").run(iso);
  for (const [pid, tid, name, num] of [
    [100, 10, "张三", "7"],
    [101, 10, "李四", "9"],
    [102, 11, "王五", "1"],
  ] as const) {
    insertPlayer(sqlite, { id: pid, teamId: tid, name, number: num });
  }
  // 联赛 7（在打）、草稿 8（不该进待赛列表）
  const t = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 1, ?)",
  );
  t.run(7, "联赛", "running", "2026-01-01T00:00:00Z");
  t.run(8, "筹备中的杯赛", "draft", "2026-03-01T00:00:00Z");
  const s = sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, ?, 'round_robin', 1)");
  s.run(70, 7);
  s.run(80, 8);
  const e = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)");
  e.run(500, 7, 10, 1);
  e.run(501, 7, 11, 2);
  e.run(700, 8, 10, 1);
  const m = sqlite.prepare(
    "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, finished_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
  );
  m.run(800, 70, 1, 500, 501, "finished", "2026-01-10T10:00:00Z");
  m.run(801, 70, 2, 501, 500, "pending", null);
  m.run(820, 80, 1, 700, null, "pending", null);
  sqlite
    .prepare("INSERT INTO tactic (id, team_id, created_by, code, form, buildup, line_height, note, created_at) VALUES (1, 10, 1, '12345678901', '433', 'balanced', 50, '首轮', ?)")
    .run("2026-01-05T00:00:00Z");
  if (opts.grant !== false) {
    sqlite
      .prepare("INSERT INTO lineup_proxy_grant (id, match_id, team_id, grantee_user_id, granted_by, created_at) VALUES (1, 801, 10, 1, 1, ?)")
      .run(iso);
  }

  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-coach", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
    AUTH_DB: authDb(bind),
  };
  return { env, sqlite };
}

const get = (env: Record<string, unknown>, path: string) =>
  app.request(path, { headers: { Cookie: "whl_session=tok-coach" } }, env);

type QueryLog = {
  queries: { sql: string; args: unknown[] }[];
  inflight: number;
  maxInflight: number;
};

const newLog = (): QueryLog => ({ queries: [], inflight: 0, maxInflight: 0 });

// boundAccounts 的全账号列表查询（SELECT ... FROM account a LEFT JOIN ...）
const BOUND_ACCOUNTS_SQL = /FROM account a\b/;

// 记录 D1 上实际发出的 SQL 与绑定参数，并给每条查询加一小段延迟后统计同时在飞（inflight）的
// 最大查询数：用来断言 buildMeTeam 首波四条查询真的并发，以及 /bootstrap 没多发全账号列表查询。
function recordingD1(db: D1Database, log: QueryLog, delayMs = 2): D1Database {
  const tracked = async <T>(sql: string, args: unknown[], run: () => Promise<T>): Promise<T> => {
    log.queries.push({ sql, args });
    log.inflight++;
    log.maxInflight = Math.max(log.maxInflight, log.inflight);
    try {
      await new Promise((r) => setTimeout(r, delayMs));
      return await run();
    } finally {
      log.inflight--;
    }
  };
  const wrap = (sql: string, stmt: D1PreparedStatement, args: unknown[]): D1PreparedStatement =>
    ({
      bind(...bound: unknown[]) {
        return wrap(sql, stmt.bind(...bound), bound);
      },
      async first<T = unknown>(colName?: string) {
        return tracked(sql, args, () => stmt.first<T>(colName));
      },
      async run() {
        return tracked(sql, args, () => stmt.run());
      },
      async all<T = unknown>() {
        return tracked(sql, args, () => stmt.all<T>());
      },
      async raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        return tracked(sql, args, () => stmt.raw<T>(options));
      },
    }) as unknown as D1PreparedStatement;
  const wrapped = {
    prepare(sql: string) {
      return wrap(sql, db.prepare(sql), []);
    },
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
  } as unknown as D1Database;
  return wrapped;
}

describe("教练首屏聚合 /api/coach/bootstrap", () => {
  it("四段与拆开的四个端点逐字一致", async () => {
    const { env } = freshEnv(10);
    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(200);
    const boot = (await res.json()) as {
      team: unknown;
      tactics: unknown[];
      matches: unknown[];
      sessions: unknown[];
    };

    const [meTeam, tactics, matches, sessions] = await Promise.all([
      get(env, "/api/coach/me/team").then((r) => r.json()),
      get(env, "/api/coach/tactics").then((r) => r.json()),
      get(env, "/api/coach/me/matches").then((r) => r.json()),
      get(env, "/api/coach/proxy/sessions").then((r) => r.json()),
    ]);

    expect(boot.team).toEqual((meTeam as { team: unknown }).team);
    expect(boot.tactics).toEqual((tactics as { tactics: unknown[] }).tactics);
    expect(boot.matches).toEqual((matches as { matches: unknown[] }).matches);
    expect(boot.sessions).toEqual((sessions as { sessions: unknown[] }).sessions);
  });

  it("内容本身也对：本队名单、存档、待赛（草稿赛事不进）、代打授权", async () => {
    const { env } = freshEnv(10);
    const res = await get(env, "/api/coach/bootstrap");
    const boot = (await res.json()) as {
      team: { id: number; name: string; players: { id: number; name: string }[] } | null;
      tactics: { code: string; form: string }[];
      matches: { id: number; side: string; opponentName: string | null }[];
      sessions: { matchId: number }[];
    };

    expect(boot.team).toMatchObject({ id: 10, name: "红队" });
    expect(boot.team?.players.map((p) => p.name)).toEqual(["张三", "李四"]);
    expect(boot.tactics).toHaveLength(1);
    expect(boot.tactics[0]).toMatchObject({ code: "12345678901", form: "433" });
    // 801 里红队是客队；820 属草稿赛事，不进待赛列表
    expect(boot.matches).toHaveLength(1);
    expect(boot.matches[0]).toMatchObject({ id: 801, side: "away", opponentName: "蓝队" });
    expect(boot.sessions.map((s) => s.matchId)).toEqual([801]);
  });

  it("未绑队时本队三段退化成 null / 空数组；代打授权照常返回（与被代打队的绑定无关）", async () => {
    const { env } = freshEnv(null);
    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(200);
    const boot = (await res.json()) as {
      team: unknown;
      tactics: unknown[];
      matches: unknown[];
      sessions: { matchId: number }[];
    };
    expect(boot.team).toBeNull();
    expect(boot.tactics).toEqual([]);
    expect(boot.matches).toEqual([]);
    // 代打者是另一个账号、本来就不必绑定任何球队，所以这一段的门是「有授权」而不是「绑了队」
    expect(boot.sessions.map((s) => s.matchId)).toEqual([801]);
    const solo = (await (await get(env, "/api/coach/proxy/sessions")).json()) as { sessions: unknown[] };
    expect(boot.sessions).toEqual(solo.sessions);
  });

  it("名册带裁剪版 FC26 数据：有数据的带 meta（只留战术页读得到的键），没数据的不加空壳字段", async () => {
    const { env, sqlite } = freshEnv(10);
    // attrs 里混一个战术页读不到的俱乐部键（volleys，不在 ATTR_KEYS/FIT_ATTR_KEYS 白名单；
    // shotpower 已随 B1 S4 放宽进 FIT 引擎键集，不能再用它当杂键），height 两处给不同值以证明取的是列
    sqlite
      .prepare(
        "INSERT INTO player_meta (fc_id, height, attrs, playstyles, synced_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        100,
        189,
        '{"curve":88,"finishing":91,"volleys":99,"height":186}',
        "[105,5]",
        "2026-01-01T00:00:00.000Z",
      );
    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(200);
    const boot = (await res.json()) as {
      team: {
        players: {
          id: number;
          name: string;
          meta?: { height?: number; attrs?: Record<string, number>; playstyles?: number[] };
        }[];
      };
    };
    const [zhang, li] = boot.team.players;
    expect(zhang.id).toBe(100);
    expect(zhang.meta).toEqual({
      height: 189,
      attrs: { curve: 88, finishing: 91, height: 186 },
      playstyles: [5, 105],
    });
    expect(Object.keys(zhang.meta?.attrs ?? {})).not.toContain("volleys");
    // 李四没有 player_meta 行：DTO 里连字段都不出现（前端据此按「无数据」渲染）
    expect(li.id).toBe(101);
    expect("meta" in li).toBe(false);
  });

  it("无代打 session 时不查全账号列表（boundAccounts），四段照常返回", async () => {
    const { env } = freshEnv(10, { grant: false });
    const log = newLog();
    env.DB = recordingD1(env.DB as D1Database, log);
    env.AUTH_DB = recordingD1(env.AUTH_DB as D1Database, log);

    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(200);
    const boot = (await res.json()) as {
      team: { id: number; name: string; players: { name: string }[] } | null;
      tactics: { code: string; form: string }[];
      matches: { id: number; side: string; opponentName: string | null }[];
      sessions: unknown[];
    };

    // 绑定查询与代打行查询照常跑，但没有 session 就不该把全生态账号拉一遍
    expect(log.queries.some((q) => q.sql.includes("FROM team_binding b JOIN team t"))).toBe(true);
    expect(log.queries.some((q) => q.sql.includes("FROM lineup_proxy_grant g"))).toBe(true);
    expect(log.queries.some((q) => BOUND_ACCOUNTS_SQL.test(q.sql))).toBe(false);

    expect(boot.sessions).toEqual([]);
    expect(boot.team).toMatchObject({ id: 10, name: "红队" });
    expect(boot.team?.players.map((p) => p.name)).toEqual(["张三", "李四"]);
    expect(boot.tactics).toHaveLength(1);
    expect(boot.tactics[0]).toMatchObject({ code: "12345678901", form: "433" });
    expect(boot.matches).toHaveLength(1);
    expect(boot.matches[0]).toMatchObject({ id: 801, side: "away", opponentName: "蓝队" });
  });

  it("有代打 session 时仍返回与 /proxy/sessions 一致的姓名映射", async () => {
    const { env } = freshEnv(10);
    const log = newLog();
    env.DB = recordingD1(env.DB as D1Database, log);
    env.AUTH_DB = recordingD1(env.AUTH_DB as D1Database, log);

    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(200);
    const boot = (await res.json()) as { sessions: Record<string, unknown>[] };

    // 有 session 时需要账号姓名（授权人/提交人），全账号列表查询仍要发生
    expect(log.queries.some((q) => BOUND_ACCOUNTS_SQL.test(q.sql))).toBe(true);
    expect(boot.sessions).toHaveLength(1);
    expect(boot.sessions[0]).toMatchObject({ matchId: 801, teamName: "红队", grantedByName: "教练甲" });

    const solo = (await (await get(env, "/api/coach/proxy/sessions")).json()) as { sessions: unknown[] };
    expect(boot.sessions).toEqual(solo.sessions);
  });

  it("未绑队且无代打 session 时不查全账号列表，四段退化成 null / 空数组", async () => {
    const { env } = freshEnv(null, { grant: false });
    const log = newLog();
    env.DB = recordingD1(env.DB as D1Database, log);
    env.AUTH_DB = recordingD1(env.AUTH_DB as D1Database, log);

    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ team: null, tactics: [], matches: [], sessions: [] });
    expect(log.queries.some((q) => BOUND_ACCOUNTS_SQL.test(q.sql))).toBe(false);
  });

  it("buildMeTeam 首波并行 team / players / teamMembers / entries，随后才查 player_meta", async () => {
    const { env } = freshEnv(10);
    const log = newLog();
    env.DB = recordingD1(env.DB as D1Database, log);
    env.AUTH_DB = recordingD1(env.AUTH_DB as D1Database, log);

    const res = await get(env, "/api/coach/me/team");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      team: { id: number; name: string; players: { name: string }[] };
    };
    expect(body.team).toMatchObject({ id: 10, name: "红队" });
    expect(body.team.players.map((p) => p.name)).toEqual(["张三", "李四"]);

    // 旧实现先 await team 再并行另外三条：同时在飞最多 3；首波四条并发应达到 4。
    expect(log.maxInflight).toBe(4);
    // 首波四条 + 下一跳 player_meta 各发一次（不含鉴权中间件的会话查询）
    for (const pattern of [
      "FROM team WHERE id = ?",
      "FROM player_team_history h",
      "JOIN account a ON a.id = b.account_id",
      "FROM entry e",
      "FROM player_meta",
    ]) {
      expect(log.queries.filter((q) => q.sql.includes(pattern))).toHaveLength(1);
    }
    // player_meta 依赖球员 id，必须在首波四条之后才发出（它是最后一条查询）
    expect(log.queries.findIndex((q) => q.sql.includes("FROM player_meta"))).toBe(log.queries.length - 1);
  });

  it("teamMembers 查询失败时仍与原实现一样返回 500（不返回残缺 team）", async () => {
    const { env } = freshEnv(10);
    const base = env.AUTH_DB as D1Database;
    env.AUTH_DB = {
      prepare(sql: string) {
        if (sql.includes("JOIN account a ON a.id = b.account_id")) {
          return {
            bind() {
              return this;
            },
            async all() {
              throw new Error("auth db down");
            },
          } as unknown as D1PreparedStatement;
        }
        return base.prepare(sql);
      },
    } as unknown as D1Database;

    const res = await get(env, "/api/coach/bootstrap");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal", message: "服务异常，请稍后重试" });
  });
});
