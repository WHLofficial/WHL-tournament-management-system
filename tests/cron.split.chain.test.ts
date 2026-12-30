// Task 8：整点 cron 拆分后的全链路契约（真库 + 真实执行器，只 stub 俱乐部 HTTP）。
//
// runHourlyCron 只负责一次 batch 写 6 条固定 cron-task；真正的业务由 background job runner
// 逐条领走，执行器再按游标把自己续到下一片。这里不 mock cron-task 执行器，钉死：
//   1) 协调器只入队 6 条固定链，不直接入队 sweep / history / read-model；
//   2) roster 成功后才入队 history chunk 0；history 只跑 5 片 / 40 人，绝不出现 chunk 5；
//   3) heal 从 0 起按 afterStageId 逐条推进，处理完的 rebuild_pending 行被删；
//   4) recover 从 0 起每片 3 条，游标推进到本片最后一条，4 条陈旧任务全部 failed；
//   5) 名册快照与库完全一致（无冻结、无变化）时 freeze/roster 都不入队 toplists 重建；
//   6) freeze 的 finally 仍会把 sweep 伤停扫描排进队列（与业务任务同队，不抢本轮）。
//
// season/account 依赖俱乐部平台的其他接口，与本链路的游标语义无关：测试在 job 边界把它们
// 标记 done（计入 skipped），其余任务全部真实执行。
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bindings } from "../worker/env";
import { claimBackgroundJob, finishBackgroundJob } from "../worker/lib/background-jobs";
import { runHourlyCron } from "../worker/lib/cron-jobs";
import { runCronTaskJob } from "../worker/lib/cron-task-runner";
import { createTestDb, insertPlayer, sqlAll, sqlGet } from "./d1";

const API = "https://club.example.com";
const CLUB_ID = 1;
const PLAYER_COUNT = 48;
const SKIPPED_PAYLOADS = ['{"task":"season"}', '{"task":"account"}'];

// 期望值写死 payload 字面量：实现若改了键序/缺省游标，去重与执行器都认不出这条链。
const COORDINATOR_CHAIN = [
  '{"task":"freeze"}',
  '{"task":"season"}',
  '{"task":"roster"}',
  '{"task":"heal","afterStageId":0}',
  '{"task":"account"}',
  '{"task":"recover","afterId":0}',
];

// 每片 8 人、最多 5 片：afterId 是上一片最后一个球员的 id（首片为 0）。
const HISTORY_CHAIN = [0, 1, 2, 3, 4].map(
  (chunk) => `{"task":"history","afterId":${chunk * 8},"chunk":${chunk}}`,
);

// cron-task-runner 里每个 handler 的 budgetedD1 上限（freeze 的 finally 走 raw DB，计数也会带上）。
const TASK_BUDGET: Record<string, number> = {
  freeze: 20,
  season: 28,
  account: 10,
  roster: 28,
  history: 28,
  heal: 20,
  recover: 10,
};

const taskName = (payload: string): string => (JSON.parse(payload) as { task: string }).task;

function count(sqlite: DatabaseSync, sql: string): number {
  return sqlGet<{ n: number }>(sqlite, sql)?.n ?? -1;
}

/**
 * 真实 D1 对同一数据库的 batch 是串行执行的；node:sqlite 只有一条连接，history 回填的
 * 5 个并发 worker 同时 BEGIN 会报 "cannot start a transaction within a transaction"。
 * 这里只把 batch 排队（语句与结果不变），让真库行为与生产一致。
 */
function serializeBatches(db: D1Database): D1Database {
  let tail: Promise<unknown> = Promise.resolve();
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const run = tail.then(() => target.batch(statements));
          tail = run.catch(() => undefined);
          return run;
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type DbCounter = { db: D1Database; used: () => number; reset: () => void };

function envWith(counter: DbCounter): Bindings {
  return {
    DB: counter.db,
    CLUB_API_BASE: API,
    // 只用来打开 read-model 入队开关；链路测试不执行 read-model 任务本身。
    COMPUTE: {},
  } as unknown as Bindings;
}

const EXEC_METHODS = new Set(["first", "all", "run", "raw"]);

/** 按 D1 口径计数（first/all/run/raw 各 1，batch 整批 1），用来钉每个 handler 的实际用量。 */
function countingDb(db: D1Database): DbCounter {
  let used = 0;
  const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (prop === "bind" && typeof value === "function") {
          return (...args: unknown[]) =>
            wrapStatement(
              (value as (...a: unknown[]) => D1PreparedStatement).apply(target, args),
            );
        }
        if (typeof prop === "string" && EXEC_METHODS.has(prop) && typeof value === "function") {
          return (...args: unknown[]) => {
            used++;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrapStatement(target.prepare(sql));
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          used++;
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: wrapped, used: () => used, reset: () => (used = 0) };
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

/** 48 名球员与俱乐部快照完全一致：名册对账不写库、不触达伤停重算。 */
function seedSeason(): {
  sqlite: DatabaseSync;
  db: D1Database;
  squadPlayers: { fcId: number; name: string; number: string | null }[];
} {
  const { sqlite, db } = createTestDb();
  sqlite.prepare("INSERT INTO team (id, org_id, name) VALUES (?, 1, ?)").run(CLUB_ID, "一队");
  const squadPlayers: { fcId: number; name: string; number: string | null }[] = [];
  for (let id = 1; id <= PLAYER_COUNT; id++) {
    const name = `P${id}`;
    insertPlayer(sqlite, { id, teamId: CLUB_ID, name });
    squadPlayers.push({ fcId: id, name, number: null });
  }
  return { sqlite, db, squadPlayers };
}

/** 只 stub 俱乐部 HTTP，其余走真实实现；返回各接口被调用的次数。 */
function stubClubApi(squadPlayers: { fcId: number; name: string; number: string | null }[]): {
  squads: number;
  meta: number;
  history: number;
} {
  const calls = { squads: 0, meta: 0, history: 0 };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/squads") {
      calls.squads++;
      return json({ squads: [{ clubId: CLUB_ID, clubName: "一队", players: squadPlayers }] });
    }
    if (url.pathname === "/api/players/meta") {
      calls.meta++;
      return json({ players: [] });
    }
    if (/^\/api\/players\/\d+\/transfers$/.test(url.pathname)) {
      calls.history++;
      return json({ transfers: [] });
    }
    throw new Error(`unexpected fetch: ${url.toString()}`);
  });
  return calls;
}

/** 4 条上一轮遗留的 schedule_job（超过 recover 的 10 分钟门槛）。 */
function seedStaleScheduleJobs(sqlite: DatabaseSync): number[] {
  const staleAt = new Date(Date.now() - 11 * 60_000).toISOString();
  const insert = sqlite.prepare(
    `INSERT INTO schedule_job (tournament_id, stage_id, mode, seed, budget_ms, status, created_at)
     VALUES (7, ?, 'mirror', 1, 1000, ?, ?)`,
  );
  const ids: number[] = [];
  for (const [i, status] of ["pending", "running", "pending", "running"].entries()) {
    // active 唯一索引按 stage_id 去重，4 条各占一个阶段才能同时处于 pending/running。
    ids.push(Number(insert.run(101 + i, status, staleAt).lastInsertRowid));
  }
  return ids;
}

/**
 * 模拟 background job runner：按 id 取最老的 pending cron-task，claim 后交给真实执行器，
 * 完成后收尾。链上新增的后继任务会在后续轮次被自然领走；最多 50 轮防止不收敛。
 */
async function drainCronTasks(
  env: Bindings,
  counter: DbCounter,
  skippedPayloads: readonly string[],
): Promise<{ executed: string[]; skipped: string[]; stats: { payload: string; used: number }[] }> {
  const executed: string[] = [];
  const skipped: string[] = [];
  const stats: { payload: string; used: number }[] = [];
  for (let round = 0; round < 50; round++) {
    const row = await env.DB.prepare(
      `SELECT id, payload FROM background_job
       WHERE kind = 'cron-task' AND status = 'pending'
       ORDER BY id LIMIT 1`,
    ).first<{ id: number; payload: string }>();
    if (!row) return { executed, skipped, stats };

    expect(await claimBackgroundJob(env.DB, row.id)).toBe(true);
    if (skippedPayloads.includes(row.payload)) {
      skipped.push(row.payload);
      await finishBackgroundJob(env.DB, row.id, "done");
      continue;
    }
    counter.reset();
    try {
      await runCronTaskJob(env, row.payload);
    } catch (e) {
      await finishBackgroundJob(env.DB, row.id, "failed", String(e));
      throw e;
    }
    // 先取 handler 自己的用量，再收尾，别把 runner 的 finish UPDATE 算进 handler 预算。
    const used = counter.used();
    await finishBackgroundJob(env.DB, row.id, "done");
    executed.push(row.payload);
    stats.push({ payload: row.payload, used });
  }
  throw new Error("cron-task 链未收敛：超过 50 个 job 仍未排空");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("整点 cron 拆分全链路", () => {
  it("6 条固定链按游标跑完：history 停在 40 人、heal/recover 收敛、无变化不重建 read-model", async () => {
    const { sqlite, db, squadPlayers } = seedSeason();
    const fetched = stubClubApi(squadPlayers);
    const counter = countingDb(serializeBatches(db));
    const env = envWith(counter);

    counter.reset();
    await runHourlyCron(env);
    // 协调器自身只允许 1 条 backlog SELECT + 1 次 batch（预算 4）。
    expect(counter.used()).toBeLessThanOrEqual(4);

    // 协调器只写 6 条固定链：不直接入队 sweep / history / read-model。
    const initial = sqlAll<{ kind: string; payload: string; status: string }>(
      sqlite,
      "SELECT kind, payload, status FROM background_job ORDER BY id",
    );
    expect(initial).toEqual(
      COORDINATOR_CHAIN.map((payload) => ({ kind: "cron-task", payload, status: "pending" })),
    );

    // 本小时的业务欠账：两笔 heal（stage 未建，跟随后直接清标记）与 4 条超时任务。
    sqlite
      .prepare("INSERT INTO rebuild_pending (stage_id, tournament_id, source) VALUES (?, ?, ?)")
      .run(11, 7, "generate");
    sqlite
      .prepare("INSERT INTO rebuild_pending (stage_id, tournament_id, source) VALUES (?, ?, ?)")
      .run(12, 7, "generate");
    const staleScheduleJobs = seedStaleScheduleJobs(sqlite);

    const { executed, skipped, stats } = await drainCronTasks(env, counter, SKIPPED_PAYLOADS);

    // 每个任务只出现一次，游标按协议推进；history 恰好 5 片（chunk 0..4），heal 为 0/11/12。
    const expectedExecuted = [
      '{"task":"freeze"}',
      '{"task":"roster"}',
      '{"task":"heal","afterStageId":0}',
      '{"task":"heal","afterStageId":11}',
      '{"task":"heal","afterStageId":12}',
      '{"task":"recover","afterId":0}',
      `{"task":"recover","afterId":${staleScheduleJobs[2]}}`,
      ...HISTORY_CHAIN,
    ];
    expect([...executed].sort()).toEqual([...expectedExecuted].sort());
    expect(skipped).toEqual(SKIPPED_PAYLOADS);

    // 每个 handler 的实际 D1 用量都在自己的预算内（budgetedD1 抛错前先在这里暴露）。
    const overBudget = stats.filter(
      ({ payload, used }) => used > (TASK_BUDGET[taskName(payload)] ?? 0),
    );
    expect(overBudget).toEqual([]);

    // 链彻底收敛：没有 pending/running 的 cron-task。
    expect(
      count(
        sqlite,
        "SELECT COUNT(*) AS n FROM background_job WHERE kind = 'cron-task' AND status <> 'done'",
      ),
    ).toBe(0);

    // history 停在 40 人：40 人写标记并各拉一次转会记录，后 8 人留待下一小时。
    expect(fetched.history).toBe(40);
    expect(
      count(sqlite, "SELECT COUNT(*) AS n FROM player WHERE history_synced_at IS NOT NULL"),
    ).toBe(40);
    expect(
      count(sqlite, "SELECT COUNT(*) AS n FROM player WHERE history_synced_at IS NULL"),
    ).toBe(8);

    // heal 的两笔欠账都被处理并清标记（stage 未建 → 跟随后按空批成功收口）。
    expect(count(sqlite, "SELECT COUNT(*) AS n FROM rebuild_pending")).toBe(0);

    // recover 每片 3 条：首片 0 起跑，第二片从第 3 条 id 继续，4 条全部标 failed。
    const recovered = sqlAll<{ status: string; error: string | null }>(
      sqlite,
      "SELECT status, error FROM schedule_job ORDER BY id",
    );
    expect(recovered.map((r) => r.status)).toEqual(["failed", "failed", "failed", "failed"]);
    expect(recovered.every((r) => r.error === "任务超时，请重试")).toBe(true);

    // 名册快照与库完全一致（frozen=0、summary 全 0）：freeze/roster 都不入队 toplists 重建。
    const readModels = sqlAll<{ payload: string; status: string }>(
      sqlite,
      "SELECT payload, status FROM background_job WHERE kind = 'read-model' ORDER BY id",
    );
    expect(readModels).toEqual([]);

    // freeze 的 finally 在链路里仍会排入 sweep 伤停扫描（与业务任务同队，不抢本轮），
    // 且正常 sweep 不再顺带重建 active 读模型。
    const sweeps = sqlAll<{ payload: string }>(
      sqlite,
      "SELECT payload FROM background_job WHERE kind = 'injury-recalc' ORDER BY id",
    );
    expect(sweeps).toHaveLength(1);
    expect(JSON.parse(sweeps[0].payload)).toMatchObject({
      phase: "scan",
      scope: "sweep",
      scopeKey: "hour",
      trigger: "cron",
      actorUserId: null,
      readModelQueries: [],
    });

    // 名册只拉一次快照 + 一次元数据。
    expect(fetched.squads).toBe(1);
    expect(fetched.meta).toBe(1);
  });
});
