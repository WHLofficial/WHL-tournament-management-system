import { Hono } from "hono";
import type { AppEnv, Bindings } from "./env";
import { SeasonRevisionError } from "./lib/kickoffSeason";
import { attachUser } from "./middleware/auth";
import { runRosterSync } from "./lib/clubRoster";
import { runHistoryBackfill } from "./lib/playerHistory";
import { runAccountMirror } from "./lib/accountMirror";
import { healPendingRebuilds } from "./lib/rebuild-guard";
import { recoverScheduleJobs } from "./lib/schedule-jobs";
import { ensureJobRunner } from "./lib/background-jobs";
import { enqueueReadModelRebuildSafe } from "./lib/read-model";
import { freezeClosedSeasonInjuries, sweepInjuryLifecycle } from "./lib/injuryLifecycle";
import { buildAutoFillPlan } from "./routes/admin/schedule";
import oidcRoutes from "./routes/oidc";
import authRoutes from "./routes/auth";
import adminRoutes from "./routes/admin";
import publicRoutes from "./routes/public";
import portalRoutes from "./routes/portal";
import interactRoutes from "./routes/interact";
import coachRoutes from "./routes/coach";
import mediaRoutes from "./routes/media";
import internalRoutes from "./routes/internal";

const app = new Hono<AppEnv>();

// 公开读路由（公开接口 + 媒体 + 快讯表态读/写，均与登录态无关）不读登录态：
// 跳过会话检查，登录用户每请求省一次 KV+D1 往返
// /api/internal/ 是 v5.0.0 的机器通道（HMAC 验签，调用方没有会话 cookie），同样跳过
const PUBLIC_PATHS = ["/api/public/", "/api/media/", "/api/interact/reactions", "/api/internal/"];
app.use("/api/*", (c, next) =>
  PUBLIC_PATHS.some((p) => c.req.path.startsWith(p)) ? next() : attachUser(c, next)
);

app.get("/api/health", (c) => c.json({ ok: true, ts: Date.now() }));

// 统一认证 RP 端点先挂（GET /login、GET /callback、POST /backchannel-logout，
// 与 authRoutes 的 POST /login 等旧入口按方法+路径天然不冲突）
app.route("/api/auth", oidcRoutes);
app.route("/api/auth", authRoutes);
app.route("/api/admin", adminRoutes);
app.route("/api/public", publicRoutes);
app.route("/api/public", portalRoutes); // #13 头版门户：公告/快讯/周报/战报（独立文件，不动 public.ts）
app.route("/api/interact", interactRoutes); // #13 互动层：MOTM（需登录）+ 快讯表态（匿名）
app.route("/api/coach", coachRoutes);
app.route("/api/media", mediaRoutes);
app.route("/api/internal", internalRoutes); // v5.0.0：机器间通道（俱乐部平台推建队过来）

export { ComputeDO } from "./durable/compute";
export { JobRunnerDO } from "./durable/job-runner";

// run_worker_first 只把 /api/* 送进 Worker，其余路径由静态资产处理
// （未命中按 SPA 规则回退 index.html），这里只兜底 API 的未知路径。
app.notFound((c) => c.json({ error: "not_found" }, 404));

// 未捕获异常的兜底（v4.1.0）。Hono 默认把它压成 text/plain 的 "Internal Server Error"，
// 于是前端 src/api.ts 的 res.json() 解析失败、只剩一句「请求失败（500）」——报错无明细，
// 用户报过来也查不出是哪一步炸的（2026-09-23 那次只能靠反查 D1 才定位到外键）。
// 这里统一成与业务错误同形（error 机器码 + message 中文），并把方法/路径/堆栈写进日志。
app.onError((err, c) => {
  if (err instanceof SeasonRevisionError) {
    return c.json({ error: err.code, message: err.message }, 409);
  }
  // 0039：代码先于迁移部署（本地库停在 0038）时，排期路由会把 stage_round_window 的缺表
  // 当成普通 500 吞掉。这里认出这一种，给出明确的修复指引——「先跑迁移再部署」。
  if (
    err instanceof Error &&
    err.message.includes("no such table") &&
    err.message.includes("stage_round_window")
  ) {
    console.error(`[error] ${c.req.method} ${c.req.path}: ${err.message}`);
    return c.json(
      {
        error: "migration_pending",
        message:
          "排期映射表 stage_round_window 未就绪：请先在 D1 上执行 migrations/0039_round_window_stage_mapping.sql 再使用排期功能",
      },
      503,
    );
  }
  console.error(
    `[error] ${c.req.method} ${c.req.path}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
  return c.json({ error: "internal", message: "服务异常，请稍后重试" }, 500);
});

// 定时任务（wrangler.jsonc 的 triggers.crons：每小时整点的重任务 + 每 5 分钟的后台执行器自举）。
// 用 Object.assign 把 scheduled 挂到同一个 app 上，默认导出仍是这个 Hono 实例——
// 测试里的 `app.request(...)` 因此一行不用改。
// 每个任务都自己吞异常并记日志：一次网络抖动不该把这次 cron 记成失败（cron 也没有重试）。
// runAccountMirror 是登录回调投影账号行的兜底：存量会话、以及建了账号还没登录过的人靠它补。
// healPendingRebuilds 是积分榜重算的兜底（v5.8.0）：报分/改带入/删场次/生成赛程时后续处理
// 没跑完的欠账（rebuild_pending）在这里补跑，争取一小时之内自己收敛，不靠人工发现。
//
// sweepInjuryLifecycle 是伤停生命周期的兜底（spec 2026-12-05 §8.9）：请求内触发点只做
// 50 条 / 1500ms 的即时收敛，超预算的 deferred、异步生成/报分/离线改期这类不接同步调用的写路径，
// 都靠这一轮补齐（每轮 80 条 / 20s；没扫完的登记留到下一次 cron）。
//
// 部署顺序（§13.6）：必须先 `node scripts/backfill-injury-lifecycle.ts --commit` 把存量
// 登记按新口径回填完（legacy_lifecycle 逐条归零），再随版本启用本 cron。反过来的话，
// sweep 会先拿新口径去重算这些存量行，backfill 的「一次性结案」判断就失去意义，
// 归档报告/逐条清单也会被提前改写的 last_recalc_* 污染。
export default Object.assign(app, {
  scheduled(event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    // Free-first 后台执行器自举（每 5 分钟）：确保 JobRunnerDO 的 alarm 在跑。
    // 它是唯一的 5 分钟任务，必须直接 return——下面的重任务（名册同步/伤病 sweep 等）
    // 仍是每小时一次，不能在 5 分钟档里跟着跑。
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(
        ensureJobRunner(env).catch((err) => {
          console.error("job_runner_ensure_failed", err);
        })
      );
      return;
    }
    // 赛季末冻结（spec 2026-12-06 §6）：先把已关闭赛季的展示队写死，并对遗留形态做归属对账。
    // 必须在 roster sync 与 sweep 之前：sync 可能先改 current_team_id，sweep 会按展示队重算。
    // 与 legacy 闸门并列——存量回填未完成也照样冻结（冻结只写 season_end_* / current_team_id）。
    // 用同一个 promise 串联，避免 sync 抢在冻结前改归属。
    const frozen = freezeClosedSeasonInjuries(env.DB).catch((err) => {
      console.warn("injury_freeze_failed", err);
    });
    // sync / sweep 的 promise 存下来：读模型兜底要等两者都结束才能入队。
    const sync = frozen.then(() => syncRosterThenBackfill(env));
    ctx.waitUntil(sync);
    ctx.waitUntil(runAccountMirror(env));
    ctx.waitUntil(healPendingRebuilds(env, { autoFill: buildAutoFillPlan }));
    // 僵尸任务判死（双循环异步生成的 cron 兜底）：超时的 pending/running 标记 failed，不重跑
    ctx.waitUntil(recoverScheduleJobs(env));
    const sweep = frozen.then(async () => {
      // §13.6 部署闸门：存量自动登记回填归零前，cron 不得先按新口径重算。
      // 手动登记（auto_expand=0）不参与 sweep，不因缺 out_days 阻塞全局 cron。
      try {
        const legacy = await env.DB.prepare(
          "SELECT 1 AS x FROM injury WHERE legacy_lifecycle = 1 AND auto_expand = 1 LIMIT 1",
        ).first<{ x: number }>();
        if (legacy) {
          console.warn("injury_sweep_skipped_legacy_backfill_pending");
          return;
        }
      } catch (err) {
        console.warn("injury_sweep_legacy_gate_failed", err);
        return;
      }
      await sweepInjuryLifecycle(env.DB, new Date().toISOString(), {
        budgetMs: 20_000,
        limit: 80,
        actorUserId: null,
      });
    });
    ctx.waitUntil(sweep);
    // 读模型兜底：榜单/统计读的是名册与伤停的落库结果，必须排在 sync/sweep 之后；
    // allSettled 让其中一个失败也照常入队。请求路径不直调 DO，重建由 JobRunnerDO 消费这行 job。
    ctx.waitUntil(
      Promise.allSettled([sync, sweep]).then(() =>
        enqueueReadModelRebuildSafe(env, "rebuild=active&kinds=standings,toplists,stats"),
      ),
    );
  },
});

// 名册对账成功才回填履历：失败的那一轮库可能只写了一半，拿它当「已观察到的归属」会写错履历。
// 回填的 skip 是本轮 syncRosters 动过的人，他们已经在同步路径里用 observed 重建过。
async function syncRosterThenBackfill(env: Bindings): Promise<void> {
  const sync = await runRosterSync(env);
  if (!sync.ok) return;
  try {
    const r = await runHistoryBackfill(env, { skip: new Set(sync.touchedPlayerIds) });
    console.log(
      `[player-history] 回填 ${r.attempted} 人：成功 ${r.succeeded}、失败 ${r.failed}、跳过 ${r.skipped}`
    );
  } catch (e) {
    // 回填是补齐历史，失败不影响本轮名册对账结果，下一轮 cron 会重试（标记仍为 NULL）
    console.error(`[player-history] 回填失败：${e instanceof Error ? e.message : String(e)}`);
  }
}
