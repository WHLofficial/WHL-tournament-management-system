import { describe, expect, it } from "vitest";
import app from "../worker/index";
import { BYE_NOTE } from "../shared/matchNotes";
import { AUTH, envWithQualifier, post, put } from "./qualifier.helpers";

// 资格赛落位端点：GET/PUT/DELETE /:id/stages/:stageId/qualifier。
// 夹具约定：赛事 1、阶段 10（qualifier）、entry id = 100 + i；报名即 stage_entry 名单。

const API = "/api/admin/tournaments/1/stages/10";
const QUALIFIER = `${API}/qualifier`;

const get = (env: Record<string, unknown>, path: string) =>
  app.request(path, { headers: AUTH }, env);
const del = (env: Record<string, unknown>, path: string) =>
  app.request(path, { method: "DELETE", headers: AUTH }, env);

// 6→2：两棵 3 队树，每棵树 2 个首轮槽（1 场对阵 + 1 个轮空）。
const SLOTS_6_2 = [
  { tree: 1, slot: 1, homeEntryId: 101, awayEntryId: 102 },
  { tree: 1, slot: 2, homeEntryId: 103, awayEntryId: null },
  { tree: 2, slot: 1, homeEntryId: 104, awayEntryId: 105 },
  { tree: 2, slot: 2, homeEntryId: 106, awayEntryId: null },
];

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

function readMatches(sqlite: ReturnType<typeof envWithQualifier>["sqlite"]): MatchRow[] {
  return sqlite
    .prepare(
      `SELECT id, round, slot, leg, home_entry_id, away_entry_id, winner_entry_id, status, note, tree_no
       FROM match WHERE stage_id = 10 ORDER BY tree_no, round, slot, leg`
    )
    .all() as MatchRow[];
}

describe("GET /:id/stages/:stageId/qualifier", () => {
  it("回配置/分树形状；落位后按树、场次回首轮落位（两回合取 leg1）", async () => {
    const { env } = envWithQualifier(6, 2, 2);
    let res = await get(env, QUALIFIER);
    expect(res.status).toBe(200);
    let body = (await res.json()) as {
      config: { legs: number; qualifyCount: number };
      shape: { trees: { tree: number; size: number; slotsRound1: number }[] };
      slots: unknown[];
    };
    expect(body.config).toEqual({ legs: 2, qualifyCount: 2 });
    expect(body.shape.trees.map((t) => [t.tree, t.size, t.slotsRound1])).toEqual([
      [1, 3, 2],
      [2, 3, 2],
    ]);
    expect(body.slots).toEqual([]);

    res = await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    expect(res.status).toBe(200);

    res = await get(env, QUALIFIER);
    expect(res.status).toBe(200);
    body = (await res.json()) as typeof body;
    expect(body.slots).toEqual(SLOTS_6_2);
  });

  it("非资格赛阶段 400", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (11, 1, 'round_robin', 2, '{}')"
      )
      .run();
    const res = await get(env, "/api/admin/tournaments/1/stages/11/qualifier");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("不是资格赛阶段");
  });
});

describe("PUT /:id/stages/:stageId/qualifier", () => {
  it("6→2 一次落满：轮空预填胜者，每棵树铺出 R2 决赛空壳", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    const res = await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean; count: number }).toEqual({ ok: true, count: 4 });

    const rows = readMatches(sqlite);
    expect(rows).toHaveLength(6); // 4 首轮 + 2 个 R2 空壳
    const bye = rows.find((r) => r.tree_no === 1 && r.round === 1 && r.slot === 2)!;
    expect([bye.home_entry_id, bye.away_entry_id, bye.winner_entry_id, bye.note, bye.status]).toEqual([
      103,
      null,
      103,
      BYE_NOTE,
      "pending",
    ]);
    const finals = rows.filter((r) => r.round === 2);
    expect(finals.map((r) => r.tree_no)).toEqual([1, 2]);
    // 两棵树的首轮都还有实打场次没结束 → 决赛保持 NULL，等晋级器算
    expect(finals.every((r) => r.home_entry_id === null && r.away_entry_id === null)).toBe(true);

    // 幂等：同一份落位再保存一次，行数/胜者不变
    const again = await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    expect(again.status).toBe(200);
    expect(readMatches(sqlite)).toHaveLength(6);
  });

  it("同请求跑晋级器：两个轮空把胜者送进下一轮", async () => {
    const { sqlite, env } = envWithQualifier(6, 1, 1);
    const res = await put(env, QUALIFIER, {
      slots: [
        { tree: 1, slot: 1, homeEntryId: 101, awayEntryId: 102 },
        { tree: 1, slot: 2, homeEntryId: 103, awayEntryId: 104 },
        { tree: 1, slot: 3, homeEntryId: 105, awayEntryId: null },
        { tree: 1, slot: 4, homeEntryId: 106, awayEntryId: null },
      ],
    });
    expect(res.status).toBe(200);
    const rows = readMatches(sqlite);
    // R2 第 2 槽的两边都是轮空 → 105 vs 106 立即预填；第 1 槽两边是实打 → 仍为空
    const r2 = rows.filter((r) => r.round === 2).sort((a, b) => a.slot - b.slot);
    expect(r2).toHaveLength(2);
    expect([r2[0].home_entry_id, r2[0].away_entry_id]).toEqual([null, null]);
    expect([r2[1].home_entry_id, r2[1].away_entry_id]).toEqual([105, 106]);
  });

  it("拒绝跨树重复队伍、同队对阵、空槽、缺场次、非本赛事队伍", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);

    const crossTree = SLOTS_6_2.map((s) =>
      s.tree === 2 && s.slot === 1 ? { ...s, homeEntryId: 101 } : s
    );
    let res = await put(env, QUALIFIER, { slots: crossTree });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("多棵树");

    const selfMatch = SLOTS_6_2.map((s) =>
      s.tree === 1 && s.slot === 1 ? { ...s, homeEntryId: 101, awayEntryId: 101 } : s
    );
    res = await put(env, QUALIFIER, { slots: selfMatch });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("自己");

    const emptySlot = SLOTS_6_2.map((s) =>
      s.tree === 1 && s.slot === 1 ? { ...s, homeEntryId: null, awayEntryId: null } : s
    );
    res = await put(env, QUALIFIER, { slots: emptySlot });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("必须落位");

    const extraBye = SLOTS_6_2.map((s) =>
      s.tree === 2 && s.slot === 1 ? { ...s, awayEntryId: null } : s
    );
    res = await put(env, QUALIFIER, { slots: extraBye });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("轮空");

    res = await put(env, QUALIFIER, { slots: SLOTS_6_2.slice(0, 3) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("首轮场次");

    const foreign = SLOTS_6_2.map((s) =>
      s.tree === 1 && s.slot === 1 ? { ...s, homeEntryId: 999 } : s
    );
    res = await put(env, QUALIFIER, { slots: foreign });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("参赛队伍不存在");

    sqlite
      .prepare("INSERT INTO team (id, org_id, name) VALUES (107, 1, 'T107')")
      .run();
    sqlite
      .prepare(
        "INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (107, 1, 107, 107)"
      )
      .run();
    const notInRoster = SLOTS_6_2.map((s) =>
      s.tree === 2 && s.slot === 2 ? { ...s, homeEntryId: 107 } : s
    );
    res = await put(env, QUALIFIER, { slots: notInRoster });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("参赛队伍不在本阶段名册");

    // 全部拒绝后库里没有留下任何场次
    expect(readMatches(sqlite)).toHaveLength(0);
  });

  it("旧树残留：PUT 清掉 shape 外的 pending 行", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    sqlite
      .prepare(
        `INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id, status, tree_no)
         VALUES (10, 1, 1, NULL, 101, 102, 'pending', 3)`
      )
      .run();
    const res = await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    expect(res.status).toBe(200);
    expect(readMatches(sqlite).some((r) => r.tree_no === 3)).toBe(false);
    expect(readMatches(sqlite).some((r) => r.tree_no === 4)).toBe(false);
  });

  it("已开打/完赛 409", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    sqlite
      .prepare("UPDATE match SET status = 'finished', winner_entry_id = 101 WHERE tree_no = 1 AND round = 1 AND slot = 1")
      .run();
    const res = await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain("不能调整落位");
  });
});

describe("DELETE /:id/stages/:stageId/qualifier", () => {
  it("未开打时整阶段清空；开打后 409", async () => {
    const { sqlite, env } = envWithQualifier(6, 2, 1);
    await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    expect(readMatches(sqlite)).toHaveLength(6);

    let res = await del(env, QUALIFIER);
    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean; deleted: number }).toEqual({ ok: true, deleted: 6 });
    expect(readMatches(sqlite)).toHaveLength(0);

    // 空阶段再删是幂等的
    res = await del(env, QUALIFIER);
    expect(res.status).toBe(200);
    expect((await res.json()) as { deleted: number }).toEqual({ ok: true, deleted: 0 });

    await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    sqlite.prepare("UPDATE match SET status = 'live' WHERE tree_no = 1 AND round = 1 AND slot = 1").run();
    res = await del(env, QUALIFIER);
    expect(res.status).toBe(409);
  });
});

describe("资格赛与淘汰赛落位端点互斥", () => {
  it("资格赛阶段调 /slots 一律 400，提示改用资格赛接口", async () => {
    const { env } = envWithQualifier(6, 2, 1);
    const cases: Promise<Response>[] = [
      post(env, `${API}/slots`, {}),
      put(env, `${API}/slots`, { slots: [{ homeEntryId: 101, awayEntryId: 102 }] }),
      put(env, `${API}/slots/1`, { homeEntryId: 101, awayEntryId: 102 }),
      del(env, `${API}/slots/1`),
    ];
    for (const res of await Promise.all(cases)) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { message: string }).message).toContain("资格赛槽位固定");
    }
  });

  it("落位后名册冻结：POST /entries 409", async () => {
    const { env } = envWithQualifier(6, 2, 1);
    await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    const res = await post(env, `${API}/entries`, { entryIds: [101] });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain("名册");
  });

  it("资格赛单场删除 400：双回合少一条 leg 会让总比分失真", async () => {
    const { env, sqlite } = envWithQualifier(6, 2, 2);
    await put(env, QUALIFIER, { slots: SLOTS_6_2 });
    const mid = (sqlite.prepare("SELECT id FROM match WHERE stage_id = 10 LIMIT 1").get() as { id: number }).id;
    const res = await del(env, `/api/admin/tournaments/1/matches/${mid}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "资格赛请在赛程页增删场次" });
  });

  it("资格赛拒绝通用场次写入：单场/批量/整批都 400，且不落库", async () => {
    const { env, sqlite } = envWithQualifier(6, 2, 1);
    const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = 10").get() as { n: number }).n;
    const bases = "/api/admin/tournaments/1/stages/10/matches";

    const single = await post(env, bases, { round: 1, homeEntryId: 101, awayEntryId: 102 });
    expect(single.status).toBe(400);
    expect(((await single.json()) as { message: string }).message).toContain("资格赛");

    const bulk = await post(env, `${bases}/bulk`, {
      round: 1,
      pairs: [
        { homeEntryId: 101, awayEntryId: 102 },
        { homeEntryId: 103, awayEntryId: 104 },
      ],
    });
    expect(bulk.status).toBe(400);
    expect(((await bulk.json()) as { message: string }).message).toContain("资格赛");

    const batch = await put(env, `${bases}/batch`, {
      adds: [{ round: 1, homeEntryId: 101, awayEntryId: 102, index: 1 }],
      deleteIds: [],
    });
    expect(batch.status).toBe(400);
    expect(((await batch.json()) as { message: string }).message).toContain("资格赛");

    const after = (sqlite.prepare("SELECT COUNT(*) AS n FROM match WHERE stage_id = 10").get() as { n: number }).n;
    expect(after).toBe(before);
  });
});
