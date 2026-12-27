// 管理端/公开端积分榜接口接入「下轮」对手与阶段完赛标记（Task 2）。
// 钉四件事：
//   1) 公开端读模型命中：响应在物化 body 上 overlay 出 nextOpponent/finished，其余字段
//      （rankZones/tiebreakers/额外字段）原样保留，x-read-model=d1，且 D1 里的 body 未被改写；
//   2) 公开端读模型 body 非法（坏 JSON / standings 元素畸形）时回退原 body，不 500；
//   3) 公开端无 COMPUTE 的现算回退也带新字段；
//   4) 管理端 GET /:id/standings 带新字段且保留 rankZones/tiebreakers。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV, sqlAll } from "./d1";
import type { StageStandingDTO, StandingRowDTO } from "../shared/types";

const ISO = "2026-01-01T00:00:00Z";

type Env = Record<string, unknown>;

// 赛事 30（running）：阶段 300 循环赛、报名 400–403（球队 10–13）、
// 已落库的 standing 行（400:6 分、401:4 分、402:2 分、403:0 分）、
// 一场 pending 比赛 500：400 vs 401。
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);

  for (const [id, name, logo] of [
    [10, "甲队", "logo-a.png"],
    [11, "乙队", null],
    [12, "丙队", "logo-c.webp"],
    [13, "丁队", "logo-d.png"],
  ] as const) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, logo_key, created_at) VALUES (?, 1, ?, ?, ?)")
      .run(id, name, logo, ISO);
  }
  sqlite
    .prepare(
      `INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, config_json)
       VALUES (?, 1, ?, ?, 'running', 1, ?, ?)`
    )
    .run(
      30,
      "测试赛事",
      "round_robin",
      ISO,
      JSON.stringify({
        rankZones: [
          { id: "z1", name: "出线", from: 1, to: 2, color: "#16a34a", enabled: true, scope: { kind: "all" } },
        ],
      })
    );
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order, name) VALUES (?, ?, ?, ?, ?)")
    .run(300, 30, "round_robin", 1, "循环赛");

  const e = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)");
  for (const [id, team, seed] of [
    [400, 10, 1],
    [401, 11, 2],
    [402, 12, 3],
    [403, 13, 4],
  ] as const) {
    e.run(id, 30, team, seed);
  }
  const st = sqlite.prepare(
    `INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga)
     VALUES (?, NULL, ?, ?, ?, 0, ?, ?, ?, ?)`
  );
  st.run(300, 400, 2, 2, 0, 6, 4, 1);
  st.run(300, 401, 2, 1, 1, 4, 3, 2);
  st.run(300, 402, 2, 0, 1, 2, 1, 3);
  st.run(300, 403, 2, 0, 0, 0, 0, 2);

  // 唯一一场未打完的比赛：400 主场对 401
  sqlite
    .prepare(
      `INSERT INTO match (id, stage_id, round, slot, leg, home_entry_id, away_entry_id,
                          status, note, kickoff_week, kickoff_day, kickoff_time)
       VALUES (500, 300, 1, 1, NULL, 400, 401, 'pending', NULL, 1, 1, '18:00')`
    )
    .run();

  const kv = new Map<string, string>([["sess:tok-super", JSON.stringify({ userId: 1 })]]);
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as never;
const pub = (env: Env, path: string) => app.request(path, {}, env, execCtx);
const admin = (env: Env, path: string) =>
  app.request(path, { headers: { Cookie: "whl_session=tok-super" } }, env);

// 读模型 body 里应存的旧格式 standings：没有 finished/nextOpponent 字段
const LEGACY_ROWS: StandingRowDTO[] = [
  {
    entryId: 400,
    teamId: 10,
    teamName: "甲队",
    teamLogoUrl: "/api/media/logo-a.png",
    seed: 1,
    played: 2,
    won: 2,
    drawn: 0,
    lost: 0,
    goalsFor: 4,
    goalsAgainst: 1,
    penWon: 0,
    penLost: 0,
    pts: 6,
    pointsDeducted: 0,
    carriedPts: 0,
    rank: 1,
  },
  {
    entryId: 401,
    teamId: 11,
    teamName: "乙队",
    teamLogoUrl: null,
    seed: 2,
    played: 2,
    won: 1,
    drawn: 1,
    lost: 0,
    goalsFor: 3,
    goalsAgainst: 2,
    penWon: 0,
    penLost: 0,
    pts: 4,
    pointsDeducted: 0,
    carriedPts: 0,
    rank: 2,
  },
  {
    entryId: 402,
    teamId: 12,
    teamName: "丙队",
    teamLogoUrl: "/api/media/logo-c.webp",
    seed: 3,
    played: 2,
    won: 0,
    drawn: 1,
    lost: 1,
    goalsFor: 1,
    goalsAgainst: 3,
    penWon: 0,
    penLost: 0,
    pts: 2,
    pointsDeducted: 0,
    carriedPts: 0,
    rank: 3,
  },
  {
    entryId: 403,
    teamId: 13,
    teamName: "丁队",
    teamLogoUrl: "/api/media/logo-d.png",
    seed: 4,
    played: 2,
    won: 0,
    drawn: 0,
    lost: 2,
    goalsFor: 0,
    goalsAgainst: 2,
    penWon: 0,
    penLost: 0,
    pts: 0,
    pointsDeducted: 0,
    carriedPts: 0,
    rank: 4,
  },
];

function legacyBody(): string {
  const standings: StageStandingDTO[] = [
    {
      stageId: 300,
      kind: "round_robin",
      name: "循环赛",
      sortOrder: 1,
      carry: null,
      groups: [{ groupId: null, name: "", rows: LEGACY_ROWS }],
    },
  ];
  return JSON.stringify({
    standings,
    rankZones: [{ from: 1, to: 2, label: "出线" }],
    tiebreakers: ["gd", "gf"],
    updatedAt: ISO,
  });
}

const rowOf = (st: StageStandingDTO, entryId: number) =>
  st.groups.flatMap((g) => g.rows).find((r) => r.entryId === entryId)!;

const storedBody = (sqlite: DatabaseSync): string | undefined =>
  sqlAll<{ body: string }>(
    sqlite,
    "SELECT body FROM public_read_model WHERE kind = 'standings' AND model_key = '30'"
  )[0]?.body;

const computeThatMustNotBeCalled = {
  idFromName: () => {
    throw new Error("读模型命中时不应调用 DO");
  },
} as never;

describe("公开端积分榜接口：读模型命中 overlay 下一场", () => {
  it("响应附带 nextOpponent/finished，保留 rankZones/tiebreakers 与额外字段，不改写存储 body", async () => {
    const { env, sqlite } = freshEnv();
    const original = legacyBody();
    sqlite
      .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('standings', '30', ?)")
      .run(original);
    env.COMPUTE = computeThatMustNotBeCalled;

    const res = await pub(env, "/api/public/tournaments/30/standings");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("d1");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const parsed = (await res.json()) as {
      standings: StageStandingDTO[];
      rankZones: unknown;
      tiebreakers: unknown;
      updatedAt: string;
    };
    expect(parsed.rankZones).toEqual([{ from: 1, to: 2, label: "出线" }]);
    expect(parsed.tiebreakers).toEqual(["gd", "gf"]);
    expect(parsed.updatedAt).toBe(ISO);
    expect(parsed.standings[0].finished).toBe(false);
    expect(rowOf(parsed.standings[0], 400).nextOpponent).toEqual({
      teamId: 11,
      teamName: "乙队",
      teamLogoUrl: null,
    });
    expect(rowOf(parsed.standings[0], 401).nextOpponent).toEqual({
      teamId: 10,
      teamName: "甲队",
      teamLogoUrl: "/api/media/logo-a.png",
    });
    expect(rowOf(parsed.standings[0], 402).nextOpponent).toBeNull();
    expect(rowOf(parsed.standings[0], 403).nextOpponent).toBeNull();
    // 旧字段原样保留
    expect(rowOf(parsed.standings[0], 400).teamName).toBe("甲队");
    expect(rowOf(parsed.standings[0], 400).pts).toBe(6);

    // 存储的读模型 body 未被改写
    expect(storedBody(sqlite)).toBe(original);
  });

  it("存储 body 为坏 JSON 或 standings 元素畸形时原样回退，不 500", async () => {
    const cases = [
      "{not-json",
      JSON.stringify({ standings: [1], rankZones: [], tiebreakers: ["x"] }),
      JSON.stringify({ standings: [{}], rankZones: [], tiebreakers: ["y"] }),
    ];
    for (const original of cases) {
      const { env, sqlite } = freshEnv();
      sqlite
        .prepare("INSERT INTO public_read_model (kind, model_key, body) VALUES ('standings', '30', ?)")
        .run(original);
      env.COMPUTE = computeThatMustNotBeCalled;

      const res = await pub(env, "/api/public/tournaments/30/standings");
      expect(res.status).toBe(200);
      expect(res.headers.get("x-read-model")).toBe("d1");
      expect(await res.text()).toBe(original);
      expect(storedBody(sqlite)).toBe(original);
    }
  });
});

describe("公开端积分榜接口：现算回退带新字段", () => {
  it("无读模型且无 COMPUTE 时现算响应含 nextOpponent/finished", async () => {
    const { env } = freshEnv();

    const res = await pub(env, "/api/public/tournaments/30/standings");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-read-model")).toBe("live");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as {
      standings: StageStandingDTO[];
      rankZones: unknown;
      tiebreakers: unknown;
    };
    expect(body.rankZones).toEqual({
      style: "strip",
      zones: [
        { id: "z1", name: "出线", from: 1, to: 2, color: "#16a34a", enabled: true, scope: { kind: "all" } },
      ],
    });
    expect(body.tiebreakers).toEqual(["gd", "gf", "h2h"]);
    expect(body.standings[0].finished).toBe(false);
    expect(rowOf(body.standings[0], 400).nextOpponent).toEqual({
      teamId: 11,
      teamName: "乙队",
      teamLogoUrl: null,
    });
    expect(rowOf(body.standings[0], 401).nextOpponent).toEqual({
      teamId: 10,
      teamName: "甲队",
      teamLogoUrl: "/api/media/logo-a.png",
    });
    expect(rowOf(body.standings[0], 402).nextOpponent).toBeNull();
  });
});

describe("管理端积分榜接口：带新字段", () => {
  it("GET /api/admin/tournaments/:id/standings 返回 nextOpponent/finished 与原结构", async () => {
    const { env } = freshEnv();

    const res = await admin(env, "/api/admin/tournaments/30/standings");
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      standings: StageStandingDTO[];
      rankZones: unknown;
      tiebreakers: unknown;
    };
    expect(body.rankZones).toEqual({
      style: "strip",
      zones: [
        { id: "z1", name: "出线", from: 1, to: 2, color: "#16a34a", enabled: true, scope: { kind: "all" } },
      ],
    });
    expect(body.tiebreakers).toEqual(["gd", "gf", "h2h"]);
    expect(body.standings).toHaveLength(1);
    expect(body.standings[0].finished).toBe(false);
    expect(rowOf(body.standings[0], 400).nextOpponent).toEqual({
      teamId: 11,
      teamName: "乙队",
      teamLogoUrl: null,
    });
    expect(rowOf(body.standings[0], 401).nextOpponent).toEqual({
      teamId: 10,
      teamName: "甲队",
      teamLogoUrl: "/api/media/logo-a.png",
    });
    expect(rowOf(body.standings[0], 402).nextOpponent).toBeNull();
    expect(body.standings[0].groups[0].rows.map((r) => r.entryId)).toEqual([400, 401, 402, 403]);
  });
});
