// 履历回填的游标语义：afterId 只取 id 更大的人，skip 在 slice 前生效。
// lastId 只在整批都被执行过时才是本批最后一个被选中的人（失败也算）；
// deadline 提前截断时 lastId 为 null，调用方从同一游标重来，绝不跳过没执行过的人。
// Task 5 的整点任务靠 lastId 跨轮续跑，这里钉死「选谁、选几个、下一轮从哪继续」。
//
// 选中集合用 fetch 到访的球员 id 断言：测试库里两个人并发写会撞单连接的 batch 事务，
// 但「选了谁」在拉转会记录时就已确定，比查 history_synced_at 更直接。

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createTestDb, sqlGet } from "./d1";
import { insertPlayerWithWindow } from "./fixtures/players";
import { runHistoryBackfill } from "../worker/lib/playerHistory";
import type { Bindings } from "../worker/env";

const API = "https://club.example.com";

function envWith(db: D1Database): Bindings {
  return { DB: db, CLUB_API_BASE: API } as unknown as Bindings;
}

/** 四个待回填球员，id 5..8（fake DB 上就是这批行） */
function seedPlayers(): { sqlite: DatabaseSync; db: D1Database } {
  const { sqlite, db } = createTestDb();
  sqlite.exec("INSERT INTO team (id, org_id, name) VALUES (10, 1, '阿森纳')");
  for (const id of [5, 6, 7, 8]) {
    insertPlayerWithWindow(sqlite, { id, teamId: 10, name: `球员 ${id}` });
  }
  return { sqlite, db };
}

function flag(sqlite: DatabaseSync, id: number): string | null | undefined {
  return sqlGet<{ history_synced_at: string | null }>(
    sqlite,
    "SELECT history_synced_at FROM player WHERE id = ?",
    id,
  )?.history_synced_at;
}

/** stub 转会接口，返回被访问过的球员 id（= 本批实际选中的人） */
function stubTransfers(status: number | ((id: number) => number)): number[] {
  const seen: number[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const id = Number(/\/players\/(\d+)\/transfers/.exec(url)?.[1]);
    seen.push(id);
    const code = typeof status === "function" ? status(id) : status;
    return new Response(JSON.stringify({ message: "boom" }), { status: code });
  });
  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runHistoryBackfill 游标", () => {
  it("afterId 只取更大的 id，limit 截断，lastId 是本批最后一个", async () => {
    const { sqlite, db } = seedPlayers();
    const seen = stubTransfers(404);

    const r = await runHistoryBackfill(envWith(db), { afterId: 5, limit: 2, deadlineMs: 1000 });
    expect(r.attempted).toBe(2);
    expect(r.lastId).toBe(7);
    // 真正被选中并拉取的是 6、7；5 被游标挡掉，8 被 limit 截掉
    expect(seen.sort()).toEqual([6, 7]);
    expect(flag(sqlite, 5)).toBeNull();
    expect(flag(sqlite, 8)).toBeNull();
  });

  it("skip 在 slice 前生效：跳过 6 后选中 7/8，lastId=8", async () => {
    const { sqlite, db } = seedPlayers();
    const seen = stubTransfers(404);

    const r = await runHistoryBackfill(envWith(db), {
      afterId: 5,
      skip: new Set([6]),
      limit: 2,
      deadlineMs: 1000,
    });
    expect(r.attempted).toBe(2);
    expect(r.lastId).toBe(8);
    // skip 不占名额：7、8 都进本批，6 一次都没拉
    expect(seen.sort()).toEqual([7, 8]);
    expect(flag(sqlite, 6)).toBeNull();
  });

  it("失败的人也算选中：游标推进到本批最后一个，空批 lastId 为 null", async () => {
    const { sqlite, db } = seedPlayers();
    // 6 失败（5xx），游标仍应推进到 7，下一轮不会反复卡在 6 上
    const seen = stubTransfers((id) => (id === 6 ? 500 : 404));

    const r = await runHistoryBackfill(envWith(db), { afterId: 5, limit: 2, deadlineMs: 1000 });
    expect(r).toMatchObject({ attempted: 2, succeeded: 1, failed: 1, lastId: 7 });
    expect(seen.sort()).toEqual([6, 7]);
    expect(flag(sqlite, 6)).toBeNull();

    // 没有更大的 id：attempted 0，lastId 保持 null
    const empty = await runHistoryBackfill(envWith(db), {
      afterId: 100,
      limit: 2,
      deadlineMs: 1000,
    });
    expect(empty.attempted).toBe(0);
    expect(empty.lastId).toBeNull();
  });

  it("deadline 截断整批时 lastId 为 null：下一轮用同一游标仍选中同一批人", async () => {
    const { db } = seedPlayers();
    const seen = stubTransfers(404);

    // deadlineMs: -1 立刻过期：选中 2 人，但一个都没开始执行
    const cut = await runHistoryBackfill(envWith(db), { afterId: 0, limit: 2, deadlineMs: -1 });
    expect(cut).toMatchObject({ selected: 2, attempted: 0, lastId: null });
    expect(seen).toEqual([]);

    // 调用方按 lastId=null 退回同一游标重来：选中的还是 5、6，不是被跳过的 7、8
    const again = await runHistoryBackfill(envWith(db), {
      afterId: cut.lastId ?? 0,
      limit: 2,
      deadlineMs: 1000,
    });
    expect(again).toMatchObject({ selected: 2, attempted: 2, lastId: 6 });
    expect(seen.sort()).toEqual([5, 6]);
  });
});
