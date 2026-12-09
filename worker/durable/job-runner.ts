import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../env";
import { reapStaleBackgroundJobs, runJobRunnerRound } from "../lib/background-jobs";
import { createJobHandlers } from "../lib/job-handlers";

// alarm 自续间隔：Free 的 DO alarm 没有最小粒度限制，10s 足够让重建在秒级追上写路径。
const ALARM_INTERVAL_MS = 10_000;
// 超过这个时长还停在 running 的任务视为 alarm 崩掉的残留，判死不再重跑。
const STALE_AFTER_MS = 5 * 60_000;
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
      const staleBefore = new Date(Date.now() - STALE_AFTER_MS).toISOString();
      await reapStaleBackgroundJobs(this.env.DB, staleBefore);
      // 两阶段调度：cron-hourly 待办时整轮不碰 schedule，且每轮最多一条 schedule
      // （cron 20s sweep + 非对称 26.3s 搜索，最坏情况下同轮会超 30s CPU，见 runJobRunnerRound）。
      await runJobRunnerRound(this.env.DB, createJobHandlers(this.env), {
        limit: MAX_JOBS_PER_ALARM,
      });
    } catch (e) {
      console.error("[job-runner] alarm failed", e);
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + ALARM_INTERVAL_MS);
    }
  }
}
