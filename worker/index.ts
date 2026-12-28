import { Hono } from "hono";
import type { AppEnv, Bindings } from "./env";
import { SeasonRevisionError } from "./lib/kickoffSeason";
import { attachUser } from "./middleware/auth";
import { ensureJobRunner, enqueueBackgroundJob } from "./lib/background-jobs";
import { runFeedCronMaintenance } from "./lib/feed-control";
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

// 定时任务（wrangler.jsonc 的 triggers.crons：每小时整点入队 + 每 5 分钟执行器自举）。
// Free 的 cron invocation 也只有 10ms CPU，所以这里只写一行 job：
// 名册同步、伤病 sweep、账号投影、欠账补跑、僵尸任务判死全部由 JobRunnerDO 消费
// （见 worker/lib/cron-jobs.ts）。cron 自己不再 waitUntil 这些重任务。
export default Object.assign(app, {
  scheduled(event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
    // Free-first 后台执行器自举（每 5 分钟）：确保 JobRunnerDO 的 alarm 在跑；
    // feed 维护按状态入队（未 seeded 全量、缺 feed/0 补跑 top、跨周入队周报），构建在 DO 里跑。
    if (event.cron === "*/5 * * * *") {
      ctx.waitUntil(
        Promise.allSettled([ensureJobRunner(env), runFeedCronMaintenance(env)]).then(([ensure, feed]) => {
          if (ensure.status === "rejected") {
            console.error("five_minute_cron_failed:ensure", ensure.reason);
          }
          if (feed.status === "rejected") {
            console.error("five_minute_cron_failed:feed", feed.reason);
          }
        })
      );
      return;
    }
    // 整点只入队；真正的重任务在 DO 的 30s CPU 预算里跑。
    ctx.waitUntil(
      enqueueBackgroundJob(env.DB, "cron-hourly", "hourly").catch((err) => {
        console.error("cron_hourly_enqueue_failed", err);
      })
    );
  },
});
