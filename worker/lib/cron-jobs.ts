import type { Bindings } from "../env";
import { buildEnqueueBackgroundJobStmt } from "./background-jobs";
import { buildCronTaskPayload } from "./cron-tasks";
import type { CronTask } from "./cron-tasks";
import { budgetedD1 } from "./db-budget";

/**
 * 整点 cron 协调器：只在 JobRunnerDO 里跑，本身只有两次查询。
 *
 * 上一轮的链还没跑完（pending/running 的 cron-task，或 pending/running 的 sweep 伤停扫描）
 * 就只查不排：再排一条同 payload 的链会被 pending 部分唯一索引挡掉一部分，剩下的任务却在
 * 同一小时里重跑，两条链的 freeze/roster/recover 会交错。等队列清空再整批入队。
 *
 * 清空时一次 batch 写入固定的 6 条 cron-task（原子：半批失败整体回滚，不留半条链）。
 * 业务执行全部在 cron-task 执行器（cron-task-runner.ts）里，这里不 import 任何业务函数。
 */
export async function runHourlyCron(env: Bindings): Promise<void> {
  const budget = budgetedD1(env.DB, 4);
  const backlog = await budget.db
    .prepare(
      `SELECT 1 AS x FROM background_job
       WHERE status IN ('pending','running')
         AND (kind = 'cron-task' OR (kind = 'injury-recalc' AND json_extract(payload, '$.scope') = 'sweep'))
       LIMIT 1`,
    )
    .first<{ x: number }>();
  if (backlog) {
    console.log("cron_coordinator backlog=1 enqueued=0 used=1");
    budget.assert();
    return;
  }

  const tasks: CronTask[] = [
    { task: "freeze" },
    { task: "season" },
    { task: "roster" },
    { task: "heal", afterStageId: 0 },
    { task: "account" },
    { task: "recover", afterId: 0 },
  ];
  await budget.db.batch(
    tasks.map((task) =>
      buildEnqueueBackgroundJobStmt(budget.db, "cron-task", buildCronTaskPayload(task)),
    ),
  );
  budget.assert();
  console.log(`cron_coordinator backlog=0 enqueued=6 used=${budget.used()}`);
}
