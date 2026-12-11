// 赛事级结算写闸门（T4b）。
//
// 终场只写比分并立刻 202，积分重算/晋级/自动补位/伤停由 JobRunnerDO 在后台沿
// finish_job 往下跑。跑的路上还在改同一批场次（改判、删场重排、名册调整）会与后台链路
// 互相覆盖，所以只要该赛事还有 finish_job 停在 pending/running，就先把这些写挡在
// 路由之前，返回 409 { error: "stage_settling" }，前端据此提示「结算中，请稍后」。
//
// 放行的写：开赛 start、终场 finish（generation 自增接管旧任务）、live/pending 场次事件、
// 赛事改名/封面/停赛配置、窗口 preview（只读）。读接口一律不拦。
import { createMiddleware } from "hono/factory";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../../env";

const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const API_PREFIX = /^\/api\/admin(?=\/|$)/;
const TOURNAMENT_PATH = /^\/tournaments\/(\d+)(?=\/|$)/;
const MATCH_PATH = /^\/matches\/(\d+)(?=\/|$)/;

type Block =
  | { kind: "tournament"; tournamentId: number }
  // onlyIfFinished：live/pending 场次的事件要照常录，只有已完赛场次的事件才归后台结算管
  | { kind: "match"; matchId: number; onlyIfFinished: boolean };

// 只认「会跟终场后台链路抢同一批数据」的写。返回 null 的路径沿原流程走，不加任何查询。
function blocked(path: string, method: string): Block | null {
  if (!WRITE.has(method)) return null;

  const t = TOURNAMENT_PATH.exec(path);
  if (t) {
    const tournamentId = Number(t[1]);
    const rest = path.slice(t[0].length);
    if (rest === "") {
      // 只有删赛事本身被挡；PATCH /:id（改名/封面）照常
      return method === "DELETE" ? { kind: "tournament", tournamentId } : null;
    }
    // 阶段结构/生成/排期/抽签/场次增删改、名册、重算、状态流转：全挡
    if (rest.startsWith("/stages")) return { kind: "tournament", tournamentId };
    if (rest.startsWith("/entries")) return { kind: "tournament", tournamentId };
    if (rest.startsWith("/matches")) return { kind: "tournament", tournamentId };
    if (rest === "/rebuild-standings") return { kind: "tournament", tournamentId };
    if (rest === "/transition") return { kind: "tournament", tournamentId };
    // 窗口排期写（commit/delete/publish/unlock/restore）；preview 是只读试算
    if (rest.startsWith("/windows")) {
      return rest.endsWith("/preview") ? null : { kind: "tournament", tournamentId };
    }
    return null; // 改名 / cover / suspensions 等不抢数据的写
  }

  const m = MATCH_PATH.exec(path);
  if (m) {
    const matchId = Number(m[1]);
    const rest = path.slice(m[0].length);
    if (rest === "") return { kind: "match", matchId, onlyIfFinished: false }; // DELETE /matches/:id
    if (/^\/events(\/\d+)?$/.test(rest)) return { kind: "match", matchId, onlyIfFinished: true };
    return null; // start / finish 放行
  }
  return null;
}

export function finishSettlingGate(): MiddlewareHandler<AppEnv> {
  return createMiddleware<AppEnv>(async (c, next) => {
    const plan = blocked(c.req.path.replace(API_PREFIX, ""), c.req.method);
    if (!plan) return next();

    let tournamentId: number;
    if (plan.kind === "tournament") {
      tournamentId = plan.tournamentId;
    } else {
      // match 路径一次 JOIN 拿所属赛事与状态（事件规则要看 status，不额外查第二遍）
      const row = await c.env.DB.prepare(
        "SELECT s.tournament_id, m.status FROM match m JOIN stage s ON s.id = m.stage_id WHERE m.id = ?"
      )
        .bind(plan.matchId)
        .first<{ tournament_id: number; status: string }>();
      if (!row) return next(); // 场次不存在：交给路由回 404
      if (plan.onlyIfFinished && row.status !== "finished") return next();
      tournamentId = row.tournament_id;
    }

    const settled = await c.env.DB.prepare(
      "SELECT 1 AS settled FROM finish_job WHERE tournament_id = ? AND status IN ('pending','running') LIMIT 1"
    )
      .bind(tournamentId)
      .first<{ settled: number }>();
    if (settled) {
      return c.json({ error: "stage_settling" }, 409, { "cache-control": "no-store" });
    }
    return next();
  });
}
