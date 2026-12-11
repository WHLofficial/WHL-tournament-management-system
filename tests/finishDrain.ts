// 终场异步化之后的测试驱动：POST /finish 只做 202 受理并入队 finish_job，
// 积分榜/晋级/回填/战报/读模型入队全部在后台 phase 里。旧测试要断言的最终状态
// 必须先把状态机推到终态——这里绕开 background_job 队列，按当前
// (stageId, generation, phase) 逐个执行 runFinishJob，直到 done/conflict/failed。
import type { Bindings } from "../worker/env";
import { runFinishJob } from "../worker/lib/finish-job-runner";

type JobRow = { generation: number; status: string; phase: string };

/** Drive finish_job through phases until done/conflict/failed (test only). */
export async function drainFinish(env: Record<string, unknown>, matchId: number): Promise<void> {
  const db = env.DB as D1Database;
  const m = await db
    .prepare("SELECT stage_id FROM match WHERE id = ?")
    .bind(matchId)
    .first<{ stage_id: number }>();
  if (!m) return;
  const stageId = m.stage_id;
  for (let i = 0; i < 60; i++) {
    const job = await db
      .prepare("SELECT generation, status, phase FROM finish_job WHERE stage_id = ?")
      .bind(stageId)
      .first<JobRow>();
    if (!job || job.status === "done" || job.status === "conflict" || job.status === "failed") return;
    await runFinishJob(env as unknown as Bindings, `${stageId}:${job.generation}:${job.phase}`);
  }
  throw new Error(`drainFinish(${matchId}) exceeded 60 phases`);
}
