// cron-task 协议（worker/lib/cron-tasks.ts）：固定键序的 payload 编解码 + 入队语句。
// 定长键序让相同任务产生完全相同的 payload，(kind,payload) 的部分唯一索引才能真正去重；
// 解析侧逐 task 校验整数域，坏载荷抛错让 background_job 直接 failed，而不是跑一半。
import { describe, expect, it } from "vitest";
import type { CronTask } from "../worker/lib/cron-tasks";
import { buildCronTaskPayload, parseCronTask } from "../worker/lib/cron-tasks";
import { buildEnqueueBackgroundJobStmt } from "../worker/lib/background-jobs";
import { createTestDb, sqlAll } from "./d1";

describe("cron-task payload", () => {
  it("固定键序并 round-trip", () => {
    const p = buildCronTaskPayload({ task: "history", afterId: 7, chunk: 2 });
    expect(p).toBe('{"task":"history","afterId":7,"chunk":2}');
    expect(parseCronTask(p)).toEqual({ task: "history", afterId: 7, chunk: 2 });
  });

  it.each<[CronTask, string]>([
    [{ task: "freeze" }, '{"task":"freeze"}'],
    [{ task: "season" }, '{"task":"season"}'],
    [{ task: "roster" }, '{"task":"roster"}'],
    [{ task: "history", afterId: 0, chunk: 4 }, '{"task":"history","afterId":0,"chunk":4}'],
    [{ task: "heal", afterStageId: 3 }, '{"task":"heal","afterStageId":3}'],
    [{ task: "account" }, '{"task":"account"}'],
    [{ task: "recover", afterId: 11 }, '{"task":"recover","afterId":11}'],
  ])("固定键序 %#", (task, expected) => {
    expect(buildCronTaskPayload(task)).toBe(expected);
    expect(parseCronTask(expected)).toEqual(task);
  });

  it.each([
    '{"task":"history","afterId":-1,"chunk":0}',
    '{"task":"history","afterId":1,"chunk":5}',
    '{"task":"heal","afterStageId":-1}',
    '{"task":"nope"}',
    "not-json",
  ])("拒绝坏 payload %s", (p) => {
    expect(() => parseCronTask(p)).toThrow();
  });
});

describe("buildEnqueueBackgroundJobStmt", () => {
  it("同 (kind,payload) 连续两次只留一行，不同 payload 各一行", async () => {
    const { db, sqlite } = createTestDb();
    const payload = buildCronTaskPayload({ task: "history", afterId: 7, chunk: 2 });

    await buildEnqueueBackgroundJobStmt(db, "cron-task", payload).run();
    await buildEnqueueBackgroundJobStmt(db, "cron-task", payload).run();
    await buildEnqueueBackgroundJobStmt(
      db,
      "cron-task",
      buildCronTaskPayload({ task: "freeze" })
    ).run();

    expect(
      sqlAll<{ kind: string; payload: string; status: string }>(
        sqlite,
        "SELECT kind, payload, status FROM background_job ORDER BY id"
      )
    ).toEqual([
      { kind: "cron-task", payload, status: "pending" },
      { kind: "cron-task", payload: '{"task":"freeze"}', status: "pending" },
    ]);
  });
});
