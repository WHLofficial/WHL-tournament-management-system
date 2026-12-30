// 名次取人提示的批量读取层：与 worker/routes/admin/schedule.ts 的 describeAutofill /
// takeRangePool 同文案、同顺序，但把 N 个阶段的来源状态、积分榜、目标现状合并成
// 少量查询，供管理端赛事详情一次算完全部阶段的提示。
import type { TiebreakerKey } from "../../shared/types";
import { getTiebreakers, parseStageConfigJson, readStandings, type StandRow } from "./standings";
import { sortSourceStandings } from "./qualifierSource";

export type AutofillHintState = "waiting" | "ready" | "stale" | "blocked";
export interface AutofillHint {
  state: AutofillHintState;
  message: string;
}

export interface AutofillStage {
  id: number;
  name: string | null;
  kind: "elim" | "round_robin" | "group" | "qualifier";
  sort_order: number;
  config_json: string | null;
}

type RangeSourceCfg = { take?: number; from?: number; to?: number; fromStage?: number };

type TargetMatchRow = {
  stage_id: number;
  status: string;
  kickoff_week: number | null;
  kickoff_day: number | null;
  kickoff_time: string | null;
  kickoff_override: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
};

type ActiveTarget = {
  stage: AutofillStage;
  srcCfg: RangeSourceCfg;
  src: AutofillStage;
};

type PoolEntry = { id: number; seed: number; group_id: number | null };

// 来源阶段口径与 resolveRangeSource 一致：显式 fromStage（必须在本阶段之前），
// 否则取 sort_order 紧邻的前一阶段。
function resolveSource(
  stages: AutofillStage[],
  current: AutofillStage,
  cfg: RangeSourceCfg
): AutofillStage | null {
  if (cfg.fromStage) {
    return (
      stages.find((s) => s.id === cfg.fromStage && s.sort_order < current.sort_order) ?? null
    );
  }
  let nearest: AutofillStage | null = null;
  for (const s of stages) {
    if (s.sort_order >= current.sort_order) continue;
    if (!nearest || s.sort_order > nearest.sort_order) nearest = s;
  }
  return nearest;
}

function inPlaceholders(ids: number[]): string {
  return ids.map(() => "?").join(", ");
}

export async function describeAutofills(
  env: { DB: D1Database },
  tid: number,
  stages: AutofillStage[],
  chain?: TiebreakerKey[]
): Promise<Map<number, AutofillHint>> {
  const hints = new Map<number, AutofillHint>();
  const sourceById = new Map<number, AutofillStage>();
  const active: ActiveTarget[] = [];

  for (const stage of stages) {
    // 淘汰赛由手动落位驱动，没有「自动生成赛程」动作，不提示
    if (stage.kind === "elim") continue;
    const cfg = parseStageConfigJson(stage.config_json) as { source?: RangeSourceCfg };
    const srcCfg = cfg.source;
    if (!srcCfg || (srcCfg.from == null && srcCfg.take == null)) continue;

    const src = resolveSource(stages, stage, srcCfg);
    if (!src) {
      hints.set(stage.id, {
        state: "blocked",
        message: srcCfg.fromStage
          ? "取人来源阶段不存在"
          : "该阶段是第一阶段，不能配置取人规则",
      });
      continue;
    }
    if (src.kind === "elim") {
      hints.set(stage.id, {
        state: "blocked",
        message: "取人来源不能是淘汰赛阶段（淘汰赛没有名次）",
      });
      continue;
    }
    active.push({ stage, srcCfg, src });
    sourceById.set(src.id, src);
  }

  // 所有所需来源阶段的场次计数：一次 GROUP BY stage_id, status
  const statusBySource = new Map<number, Map<string, number>>();
  const sourceIds = [...sourceById.keys()];
  if (sourceIds.length > 0) {
    const rows =
      (
        await env.DB.prepare(
          `SELECT stage_id, status, COUNT(*) AS n FROM match
           WHERE stage_id IN (${inPlaceholders(sourceIds)})
           GROUP BY stage_id, status`
        )
          .bind(...sourceIds)
          .all<{ stage_id: number; status: string; n: number }>()
      ).results ?? [];
    for (const r of rows) {
      let counts = statusBySource.get(r.stage_id);
      if (!counts) {
        counts = new Map();
        statusBySource.set(r.stage_id, counts);
      }
      counts.set(r.status, r.n);
    }
  }

  const standingsTargets: ActiveTarget[] = [];
  for (const target of active) {
    const counts = statusBySource.get(target.src.id) ?? new Map<string, number>();
    let total = 0;
    for (const n of counts.values()) total += n;
    if (total === 0) {
      hints.set(target.stage.id, { state: "blocked", message: "来源阶段还没有赛程" });
      continue;
    }
    const finished = counts.get("finished") ?? 0;
    const remaining = total - finished;
    if (remaining > 0) {
      hints.set(target.stage.id, {
        state: "waiting",
        message: `待「${target.src.name || "来源阶段"}」收官（还差 ${remaining} 场）`,
      });
      continue;
    }
    standingsTargets.push(target);
  }

  // 每个唯一来源阶段最多一次 readStandings；未传 chain 时同分规则也只读一次。
  const standingsSourceIds = new Set<number>();
  for (const t of standingsTargets) standingsSourceIds.add(t.src.id);
  const standingsBySource = new Map<number, { ranked: StandRow[] } | { failed: true }>();
  let chainPromise: Promise<TiebreakerKey[]> | null = null;
  const loadChain = (): Promise<TiebreakerKey[]> => {
    if (chain !== undefined) return Promise.resolve(chain);
    if (!chainPromise) chainPromise = getTiebreakers(env.DB, tid);
    return chainPromise;
  };
  for (const srcId of standingsSourceIds) {
    const src = sourceById.get(srcId)!;
    try {
      const effectiveChain = await loadChain();
      const ranked = await readStandings(env.DB, srcId, effectiveChain);
      sortSourceStandings(ranked, src.kind, effectiveChain);
      standingsBySource.set(srcId, { ranked });
    } catch (e) {
      console.error("describeAutofills: readStandings failed", srcId, e);
      standingsBySource.set(srcId, { failed: true });
    }
  }

  const readyTargets: { stage: AutofillStage; pool: PoolEntry[] }[] = [];
  for (const target of standingsTargets) {
    const st = standingsBySource.get(target.src.id);
    if (!st || "failed" in st) {
      hints.set(target.stage.id, { state: "blocked", message: "取人失败，请稍后重试" });
      continue;
    }
    const ranked = st.ranked;
    if (ranked.length === 0) {
      hints.set(target.stage.id, {
        state: "blocked",
        message: "来源阶段还没有积分榜数据，先生成并完赛它的赛程",
      });
      continue;
    }
    const from = target.srcCfg.from ?? 1;
    const to = target.srcCfg.to ?? target.srcCfg.take ?? from;
    if (from < 1 || to < from) {
      hints.set(target.stage.id, { state: "blocked", message: "名次区间不合法" });
      continue;
    }
    if (to > ranked.length) {
      hints.set(target.stage.id, {
        state: "blocked",
        message: `来源阶段共 ${ranked.length} 支队，取不到第 ${from} 到第 ${to} 名`,
      });
      continue;
    }
    const pool: PoolEntry[] = ranked.slice(from - 1, to).map((r, i) => ({
      id: r.entryId,
      seed: i + 1,
      group_id: r.groupId,
    }));
    if (pool.length < 2) {
      hints.set(target.stage.id, {
        state: "blocked",
        message: "来源阶段可取队伍不足 2 支，无法生成赛程",
      });
      continue;
    }
    readyTargets.push({ stage: target.stage, pool });
  }

  // 所有已就绪目标阶段的场次现状：一次 IN 查询，在 JS 按阶段算 hasNonPending/scheduled/rebuildable/sameSet。
  const targetRowsByStage = new Map<number, TargetMatchRow[]>();
  if (readyTargets.length > 0) {
    const targetIds = [...new Set(readyTargets.map((t) => t.stage.id))];
    const rows =
      (
        await env.DB.prepare(
          `SELECT stage_id, status, kickoff_week, kickoff_day, kickoff_time, kickoff_override,
                  home_entry_id, away_entry_id
           FROM match WHERE stage_id IN (${inPlaceholders(targetIds)})`
        )
          .bind(...targetIds)
          .all<TargetMatchRow>()
      ).results ?? [];
    for (const r of rows) {
      let list = targetRowsByStage.get(r.stage_id);
      if (!list) {
        list = [];
        targetRowsByStage.set(r.stage_id, list);
      }
      list.push(r);
    }
  }

  for (const { stage, pool } of readyTargets) {
    const rows = targetRowsByStage.get(stage.id) ?? [];
    if (rows.length === 0) {
      hints.set(stage.id, {
        state: "ready",
        message: `来源已收官，可取 ${pool.length} 队，点「自动生成赛程」`,
      });
      continue;
    }
    const currentIds = new Set<number>();
    for (const r of rows) {
      if (r.home_entry_id != null) currentIds.add(r.home_entry_id);
      if (r.away_entry_id != null) currentIds.add(r.away_entry_id);
    }
    const poolIds = new Set(pool.map((e) => e.id));
    const sameSet =
      currentIds.size === poolIds.size && [...currentIds].every((id) => poolIds.has(id));
    if (sameSet) continue;
    const rebuildable = rows.every(
      (r) =>
        r.status === "pending" &&
        r.kickoff_week == null &&
        r.kickoff_day == null &&
        r.kickoff_time == null &&
        (r.kickoff_override ?? 0) === 0
    );
    hints.set(
      stage.id,
      rebuildable
        ? { state: "stale", message: "来源赛果已变，名册待重建" }
        : { state: "stale", message: "来源赛果已变，但已有开打/已排期场次，需手动重算" }
    );
  }

  return hints;
}
