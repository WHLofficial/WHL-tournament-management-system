// 资格赛报分链：报分终场后必须把胜者推进同一棵树的下一轮。
// 这里只钉「scoring → buildQualifierAdvanceStmts」这一段；布局/落位本身由
// qualifier.bracket.test.ts 与 qualifier.slots.routes.test.ts 覆盖。
import { describe, it, expect } from "vitest";
import { stageFollowUpSteps } from "../worker/lib/rebuild-guard";
import { envWithQualifier, post, put } from "./qualifier.helpers";
import { drainFinish } from "./finishDrain";

const QUALIFIER = "/api/admin/tournaments/1/stages/10/qualifier";

const slots6 = [
  { tree: 1, slot: 1, homeEntryId: 101, awayEntryId: 102 },
  { tree: 1, slot: 2, homeEntryId: 103, awayEntryId: null },
  { tree: 2, slot: 1, homeEntryId: 104, awayEntryId: 105 },
  { tree: 2, slot: 2, homeEntryId: 106, awayEntryId: null },
];

describe("qualifier scoring advancement", () => {
  it("R1 终场后把胜者填进同树 R2，轮空队同时进入", async () => {
    const { env, sqlite } = envWithQualifier(6, 2, 1);
    const placed = await put(env, QUALIFIER, { slots: slots6 });
    expect(placed.status).toBe(200);

    const r1 = sqlite
      .prepare(
        "SELECT id FROM match WHERE stage_id = 10 AND tree_no = 1 AND round = 1 AND slot = 1"
      )
      .get() as { id: number };
    const res = await post(env, `/api/admin/matches/${r1.id}/finish`, {
      scoreHome: 2,
      scoreAway: 0,
    });
    expect(res.status).toBe(202);
    await drainFinish(env, r1.id);

    const r2 = sqlite
      .prepare(
        "SELECT home_entry_id, away_entry_id FROM match WHERE stage_id = 10 AND tree_no = 1 AND round = 2 AND slot = 1"
      )
      .get() as { home_entry_id: number | null; away_entry_id: number | null };
    expect(r2).toEqual({ home_entry_id: 101, away_entry_id: 103 });
  });

  it("脏 qualifyCount 不抛永久错误：返回空批清掉欠账，而不是卡住 rebuild_pending", async () => {
    const { env, sqlite } = envWithQualifier(6, 2, 1);
    sqlite.prepare(`UPDATE stage SET config_json = '{"qualifyCount":0}' WHERE id = 10`).run();
    const step = stageFollowUpSteps((env as unknown as { DB: D1Database }).DB, {
      stageId: 10,
      tournamentId: 1,
      source: "scoring",
    })[0];
    await expect(step()).resolves.toEqual([]);
  });
});
