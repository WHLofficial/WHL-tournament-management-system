import { Hono } from "hono";
import type { AppEnv } from "../../env";

const app = new Hono<AppEnv>();

// DO CPU spike：把 50ms 级计算放进 Durable Object，验证 HTTP invocation 的 CPU 仍很小。
// 仅管理台可用（admin 路由统一挂了 tour.match.manage），验证完随 spike 一起删。
// GET 只为方便登录态浏览器直接打开；临时端点，不承载业务。
app.on(["GET", "POST"], "/spike", async (c) => {
  const raw = Number(c.req.query("ms") ?? "50");
  const ms = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 5000) : 50;
  if (c.req.query("debug") === "1") {
    return c.json({
      hasCompute: Boolean(c.env.COMPUTE),
      computeType: typeof c.env.COMPUTE,
      idFromName: typeof c.env.COMPUTE?.idFromName,
    });
  }
  try {
    const id = c.env.COMPUTE.idFromName("spike");
    const res = await c.env.COMPUTE.get(id).fetch(`https://compute.internal/spike?ms=${ms}`);
    return res;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    return c.json(
      {
        error: "compute_spike_failed",
        name: err.name,
        message: err.message,
        stack: err.stack,
        hasCompute: Boolean(c.env.COMPUTE),
      },
      500,
    );
  }
});

export default app;
