import { Hono } from "hono";
import type { AppEnv } from "../../env";

const app = new Hono<AppEnv>();

// DO CPU spike：把 50ms 级计算放进 Durable Object，验证 HTTP invocation 的 CPU 仍很小。
// 仅管理台可用（admin 路由统一挂了 tour.match.manage），验证完随 spike 一起删。
// GET 只为方便登录态浏览器直接打开；临时端点，不承载业务。
app.on(["GET", "POST"], "/spike", async (c) => {
  const raw = Number(c.req.query("n") ?? "1000000");
  const n = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 1), 20_000_000) : 1_000_000;
  if (c.req.query("debug") === "1") {
    return c.json({
      hasCompute: Boolean(c.env.COMPUTE),
      computeType: typeof c.env.COMPUTE,
      idFromName: typeof c.env.COMPUTE?.idFromName,
    });
  }
  try {
    const tid = c.req.query("tid");
    const standingsMode =
      tid && (c.req.query("read") === "standings" || c.req.query("rebuild") === "standings");
    const id = c.env.COMPUTE.idFromName(standingsMode ? `standings:${tid}` : "spike");
    const target = new URL("https://compute.internal/spike");
    target.searchParams.set("n", String(n));
    for (const key of ["build", "rebuild", "read", "tid", "mid"]) {
      const value = c.req.query(key);
      if (value) target.searchParams.set(key, value);
    }
    const res = await c.env.COMPUTE.get(id).fetch(target);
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
