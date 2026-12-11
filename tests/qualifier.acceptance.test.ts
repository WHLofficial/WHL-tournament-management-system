// 资格赛全链路验收：落位 → 逐轮报分 → 晋级 → 公开端呈现。
// 覆盖 Task 8 的四块契约：
//   1) 单回合矩阵 6→2 / 6→3 / 10→2：分树形状、轮空数、全员落位、n-q 场实打、每树决出晋级者
//   2) 两回合 6→2：leg1 + leg2 总比分晋级
//   3) 公开端：阶段 kind、赛程 treeNo、单场详情 treeNo
//   4) 报分入口：完赛一场后同树下一轮立即拿到胜者（isKnockoutKind 闸门 + 晋级器）
//
// 夹具约定见 tests/qualifier.helpers.ts：赛事 1、阶段 10（qualifier）、entry id = 100 + i。
import { describe, expect, it } from "vitest";
import app from "../worker/index";
import { BYE_NOTE } from "../shared/matchNotes";
import { AUTH, envWithQualifier, post, put } from "./qualifier.helpers";
import { drainFinish } from "./finishDrain";

// 公开端查询走 pubCache；测试里恒 miss，断言的是真实 SQL 结果。
(globalThis as unknown as { caches: unknown }).caches = {
  default: { match: async () => undefined, put: async () => {} },
};
const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} };

const API = "/api/admin/tournaments/1/stages/10";
const QUALIFIER = `${API}/qualifier`;

type Shape = {
  n: number;
  q: number;
  band: string;
  trees: { tree: number; size: number; rounds: number; byes: number; slotsRound1: number }[];
  totalMatches: number;
  maxRounds: number;
};

type MatchRow = {
  id: number;
  round: number;
  slot: number;
  leg: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
  winner_entry_id: number | null;
  status: string;
  note: string | null;
  tree_no: number | null;
};

type Slot = { tree: number; slot: number; homeEntryId: number; awayEntryId: number | null };
type Env = Record<string, unknown>;

const getShape = async (env: Env): Promise<Shape> => {
  const res = await app.request(QUALIFIER, { headers: AUTH }, env);
  expect(res.status).toBe(200);
  return ((await res.json()) as { shape: Shape }).shape;
};

const readMatches = (sqlite: ReturnType<typeof envWithQualifier>["sqlite"]): MatchRow[] =>
  sqlite
    .prepare(
      `SELECT id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no
       FROM match WHERE stage_id = 10 ORDER BY tree_no, round, slot, leg`
    )
    .all() as MatchRow[];

// 按 shape 精确铺首轮：每棵树的最后 tree.byes 个 slot 是轮空，其余 slot 两队。
// 队 id 从 101 连续发到 100+n，保证每队恰好出现一次。
function buildFullSlots(shape: Shape): Slot[] {
  let next = 101;
  const slots: Slot[] = [];
  for (const tree of shape.trees) {
    const realSlots = tree.slotsRound1 - tree.byes;
    for (let slot = 1; slot <= tree.slotsRound1; slot++) {
      const home = next++;
      slots.push({
        tree: tree.tree,
        slot,
        homeEntryId: home,
        awayEntryId: slot > realSlots ? null : next++,
      });
    }
  }
  return slots;
}

async function place(env: Env, shape: Shape): Promise<void> {
  const slots = buildFullSlots(shape);
  // 构造断言：n 支报名队全部且只出现一次，轮空数来自 shape。
  expect(new Set(slots.flatMap((s) => [s.homeEntryId, s.awayEntryId]).filter((id) => id != null)).size).toBe(
    shape.n
  );
  const res = await put(env, QUALIFIER, { slots });
  expect(res.status).toBe(200);
}

// 反复扫 pending 行：可打（双方已定）就先 start 再 finish 1:0（主队胜）。
// 轮空行/已有胜者的行不碰；一轮没有任何可打场次就停下（调用方断言空壳）。
async function playAllRounds(env: Env, sqlite: ReturnType<typeof envWithQualifier>["sqlite"]): Promise<void> {
  for (let pass = 0; pass < 20; pass++) {
    const playable = readMatches(sqlite).filter(
      (r) =>
        r.status === "pending" &&
        r.note !== BYE_NOTE &&
        r.winner_entry_id == null &&
        r.home_entry_id != null &&
        r.away_entry_id != null
    );
    if (playable.length === 0) return;
    for (const row of playable) {
      const start = await post(env, `/api/admin/matches/${row.id}/start`, {});
      expect(start.status, `start match ${row.id} (tree ${row.tree_no} round ${row.round})`).toBe(200);
      const finish = await post(env, `/api/admin/matches/${row.id}/finish`, {
        scoreHome: 1,
        scoreAway: 0,
      });
      expect(finish.status, `finish match ${row.id} (tree ${row.tree_no} round ${row.round})`).toBe(202);
      await drainFinish(env, row.id);
    }
  }
  throw new Error("playAllRounds 20 轮仍未收敛");
}

describe("qualifier acceptance", () => {
  it.each([
    [6, 2],
    [6, 3],
    [10, 2],
  ])("%i 队 → %i 名额：落位、逐轮报分、每树决出晋级者", async (n, q) => {
    const { sqlite, env } = envWithQualifier(n, q, 1);
    const shape = await getShape(env);
    expect(shape.n).toBe(n);
    expect(shape.q).toBe(q);
    expect(shape.totalMatches).toBe(n - q);

    await place(env, shape);

    // 落位后的 DB 形状：实打 n-q 场，轮空行按 shape，round 1 覆盖全部 n 队。
    const placed = readMatches(sqlite);
    const byes = shape.trees.reduce((sum, t) => sum + t.byes, 0);
    expect(byes).toBe(shape.trees.reduce((sum, t) => sum + 2 ** t.rounds - t.size, 0));
    expect(placed.filter((r) => r.note !== BYE_NOTE)).toHaveLength(n - q);
    // 轮空也是 match 行，所以总行数 = 实打场次 + 轮空行。
    expect(placed).toHaveLength(n - q + byes);
    expect(placed.filter((r) => r.round === 1 && r.away_entry_id === null)).toHaveLength(byes);
    const round1Teams = new Set(
      placed
        .filter((r) => r.round === 1)
        .flatMap((r) => [r.home_entry_id, r.away_entry_id])
        .filter((id): id is number => id != null)
    );
    expect(round1Teams.size).toBe(n);

    await playAllRounds(env, sqlite);

    const done = readMatches(sqlite);
    const winners: number[] = [];
    for (const tree of shape.trees) {
      const treeRows = done.filter((r) => r.tree_no === tree.tree);
      expect(treeRows.length, `tree ${tree.tree} rows`).toBeGreaterThan(0);
      const finalRound = Math.max(...treeRows.map((r) => r.round));
      const finals = treeRows.filter((r) => r.round === finalRound);
      expect(finals, `tree ${tree.tree} final rows`).toHaveLength(1);
      expect(finals[0].winner_entry_id, `tree ${tree.tree} winner`).not.toBeNull();
      winners.push(finals[0].winner_entry_id!);
    }
    // 每棵树恰好一个晋级者，且都来自报名名册。
    expect(winners).toHaveLength(q);
    expect(new Set(winners).size).toBe(q);
    expect(winners.every((id) => id >= 101 && id <= 100 + n)).toBe(true);

    // 除轮空行（away 为虚拟位）外，所有空壳必须被晋级填满。
    expect(done.filter((r) => r.note !== BYE_NOTE && (r.home_entry_id == null || r.away_entry_id == null))).toEqual(
      []
    );
    expect(done.filter((r) => r.home_entry_id == null && r.away_entry_id == null)).toEqual([]);
  });

  it("两回合 6→2：leg1 + leg2 总比分决定晋级者", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 2);
    const shape = await getShape(env);
    await place(env, shape);

    const rows = readMatches(sqlite);
    const first = rows.filter((r) => r.tree_no === 1 && r.round === 1 && r.slot === 1);
    expect(first.map((r) => r.leg).sort()).toEqual([1, 2]);

    const leg1 = first.find((r) => r.leg === 1)!;
    const leg2 = first.find((r) => r.leg === 2)!;
    expect([leg1.home_entry_id, leg1.away_entry_id]).toEqual([101, 102]);
    // 次回合主客互换。
    expect([leg2.home_entry_id, leg2.away_entry_id]).toEqual([102, 101]);

    // 101 两回合净胜：leg1 1:0，leg2（客场）0:1。
    for (const [row, score] of [
      [leg1, { scoreHome: 1, scoreAway: 0 }],
      [leg2, { scoreHome: 0, scoreAway: 1 }],
    ] as const) {
      const start = await post(env, `/api/admin/matches/${row.id}/start`, {});
      expect(start.status).toBe(200);
      const finish = await post(env, `/api/admin/matches/${row.id}/finish`, score);
      expect(finish.status).toBe(202);
      await drainFinish(env, row.id);
    }

    const final = readMatches(sqlite).find((r) => r.tree_no === 1 && r.round === 2)!;
    expect([final.home_entry_id, final.away_entry_id].sort()).toEqual([101, 103].sort());
    expect(final.winner_entry_id).toBeNull(); // 决赛还没打
  });

  it("公开端：阶段 kind、赛程 treeNo、单场详情 treeNo 都下发", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    const shape = await getShape(env);
    await place(env, shape);

    const pub = (path: string) => app.request(path, {}, env, execCtx as never);

    const detail = await pub("/api/public/tournaments/1");
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { stages: { id: number; kind: string }[] };
    expect(detailBody.stages.some((s) => s.id === 10 && s.kind === "qualifier")).toBe(true);

    const list = await pub("/api/public/tournaments/1/matches?stageId=10");
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      matches: { id: number; stageId: number; treeNo: number | null }[];
    };
    expect(listBody.matches).toHaveLength(readMatches(sqlite).length);
    expect(listBody.matches.some((m) => m.treeNo != null)).toBe(true);

    const matchId = listBody.matches[0].id;
    const single = await pub(`/api/public/tournaments/1/matches/${matchId}`);
    expect(single.status).toBe(200);
    const singleBody = (await single.json()) as { match: { id: number; treeNo: number | null } };
    expect(singleBody.match.id).toBe(matchId);
    expect(singleBody.match.treeNo).not.toBeNull();
  });

  it("报分入口：完赛一场后同树下一轮立即填入胜者", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    const shape = await getShape(env);
    await place(env, shape);

    const row = readMatches(sqlite).find(
      (r) => r.tree_no === 1 && r.round === 1 && r.slot === 1 && r.note !== BYE_NOTE
    )!;
    expect(row.home_entry_id).toBe(101);

    const start = await post(env, `/api/admin/matches/${row.id}/start`, {});
    expect(start.status).toBe(200);
    const finish = await post(env, `/api/admin/matches/${row.id}/finish`, {
      scoreHome: 1,
      scoreAway: 0,
    });
    expect(finish.status).toBe(202);
    await drainFinish(env, row.id);

    // 树 1 的另一路是轮空 103：决赛应立刻变成 101 vs 103。
    const final = readMatches(sqlite).find((r) => r.tree_no === 1 && r.round === 2)!;
    expect([final.home_entry_id, final.away_entry_id].sort()).toEqual([101, 103].sort());
  });
});
