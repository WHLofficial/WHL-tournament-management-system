import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../env";
import { reapStaleBackgroundJobs, runJobRunnerRound } from "../lib/background-jobs";
import { reapStaleFinishJobs } from "../lib/finish-jobs";
import { recoverFinishInjuryDeferred, recoverInjuryScopes } from "../lib/injury-recalc";
import { createJobHandlers } from "../lib/job-handlers";

// alarm 自续间隔：Free 的 DO alarm 没有最小粒度限制，10s 足够让重建在秒级追上写路径。
const ALARM_INTERVAL_MS = 10_000;
// 超过这个时长还停在 running 的任务视为 alarm 崩掉的残留，判死不再重跑。
const STALE_AFTER_MS = 5 * 60_000;
// finish 单 phase 墙钟预算 25s；120s 仍未更新一定是执行器崩了，不能等 5 分钟。
const STALE_FINISH_AFTER_MS = 2 * 60_000;
// 单轮最多消费条数：留足 CPU 预算给每次重建（DO alarm 默认 30s CPU）。
const MAX_JOBS_PER_ALARM = 10;

/**
 * Free-first 后台执行器：单例 SQLite-backed DO，靠 alarm 循环消费 background_job。
 *
 * 请求路径只 INSERT 一行；真正的重计算在 alarm 里调 ComputeDO（那个 DO 才有构建逻辑）。
 * 每次 alarm 结束都在 finally 里续挂下一次，异常也不能让队列停摆。
 */
export class JobRunnerDO extends DurableObject<Bindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ensure") {
      const current = await this.ctx.storage.getAlarm();
      if (current === null) await this.ctx.storage.setAlarm(Date.now() + 1_000);
      return Response.json({ ok: true });
    }
    return new Response("not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    try {
      try {
        const staleBefore = new Date(Date.now() - STALE_AFTER_MS).toISOString();
        await reapStaleBackgroundJobs(this.env.DB, staleBefore);
        // 重任务优先级调度：cron-hourly 独占一轮；heavy + 1 read-model；cron-task 独占一轮；
        // 空闲才补 read-model（非对称 26.3s 搜索、finish 25s 墙钟，同轮叠加会超 30s CPU）。
        await runJobRunnerRound(this.env.DB, createJobHandlers(this.env), {
          limit: MAX_JOBS_PER_ALARM,
        });
      } catch (e) {
        console.error("[job-runner] alarm failed", e);
      }

      // 恢复扫描彼此独立：任何一步抛错都不能挡住后面的恢复步骤。
      try {
        const finishStaleBefore = new Date(Date.now() - STALE_FINISH_AFTER_MS).toISOString();
        await reapStaleFinishJobs(this.env.DB, finishStaleBefore);
      } catch (e) {
        console.error("[job-runner] finish reaper failed", e);
      }
      try {
        await recoverInjuryScopes(this.env.DB);
      } catch (e) {
        console.error("[job-runner] injury scope recovery failed", e);
      }
      try {
        await recoverFinishInjuryDeferred(this.env.DB);
      } catch (e) {
        console.error("[job-runner] finish injury recovery failed", e);
      }
    } finally {
      // alarm 被杀时这一行也跑不到，所以上面的每一步都要自己限时；正常路径必须续挂。
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    }
  }
}
