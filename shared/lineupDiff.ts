// 较上场阵容差异：纯比对与分级（不碰 DB/DOM，教练端/公开端/前端共用同一口径）。
// 按球员 id 认人、不套 11 人假设（旧数据首发可能不足 11）；分级口径见
// memory/plan-v5.14.0-admin-lineup-diff.md §3（F5：没变/小改/大改/换血）。
import type { StoredLineupSlot } from "./types";

// 一份可用于比对的阵容快照。slots 与 slots_json 存储形态一致；
// 由调用方从 DB 行（worker/lib/lineupDiff 的 loadPrevLineup）或本场 DTO 组好。
export interface LineupSnapshot {
  form: string;
  slots: StoredLineupSlot[];
  /** 战术码；空串表示没存（diff 出 codeChanged: null） */
  code: string;
}

// 比对结果（不含名字/号码——那是 worker 侧装配 DTO 的事，纯函数只认 id 与位置）
export interface LineupDiffCore {
  formChanged: boolean;
  /** null = 上一场没存战术码 */
  codeChanged: boolean | null;
  /** 本场首发有、上一场首发没有（position 取本场） */
  inStarters: { playerId: number; position?: string }[];
  /** 上一场首发有、本场首发没有（position 取上一场） */
  outStarters: { playerId: number; position?: string }[];
  inBench: { playerId: number }[];
  outBench: { playerId: number }[];
  /** 本场首发人数（前端算「继续出战 = curStarterCount − inStarters.length」用） */
  curStarterCount: number;
}

// 首发 = slots 里非 bench 的槽位；替补 = kind === 'bench'
function starterMap(slots: StoredLineupSlot[]): Map<number, string> {
  const map = new Map<number, string>();
  for (const s of slots) {
    if ("kind" in s) continue;
    map.set(s.player_id, s.position);
  }
  return map;
}

function benchSet(slots: StoredLineupSlot[]): Set<number> {
  const set = new Set<number>();
  for (const s of slots) {
    if ("kind" in s) set.add(s.player_id);
  }
  return set;
}

export function diffLineupSlots(prev: LineupSnapshot, cur: LineupSnapshot): LineupDiffCore {
  const prevStarters = starterMap(prev.slots);
  const curStarters = starterMap(cur.slots);
  const prevBench = benchSet(prev.slots);
  const curBench = benchSet(cur.slots);

  const inStarters: { playerId: number; position?: string }[] = [];
  const outStarters: { playerId: number; position?: string }[] = [];
  for (const [pid, position] of curStarters) {
    if (!prevStarters.has(pid)) inStarters.push({ playerId: pid, position });
  }
  for (const [pid, position] of prevStarters) {
    if (!curStarters.has(pid)) outStarters.push({ playerId: pid, position });
  }

  const inBench: { playerId: number }[] = [];
  const outBench: { playerId: number }[] = [];
  for (const pid of curBench) {
    if (!prevBench.has(pid)) inBench.push({ playerId: pid });
  }
  for (const pid of prevBench) {
    if (!curBench.has(pid)) outBench.push({ playerId: pid });
  }

  return {
    formChanged: prev.form !== cur.form,
    codeChanged: prev.code.trim() === "" ? null : prev.code !== cur.code,
    inStarters,
    outStarters,
    inBench,
    outBench,
    curStarterCount: curStarters.size,
  };
}

// 四档分级（F5）。注意顺序：先判 none，再判换血（大改的子集），再判大改，其余归小改。
// codeChanged === null（上一场没存码）且人没变、阵型没变 → 归 small：显示「人没变 · 上一场没存战术码」，
// 不能当 none（没码就证不了没变）。
export function classifyLineupDiff(diff: LineupDiffCore): "none" | "small" | "big" | "overhaul" {
  const personChanged =
    diff.inStarters.length > 0 ||
    diff.outStarters.length > 0 ||
    diff.inBench.length > 0 ||
    diff.outBench.length > 0;
  if (!personChanged && !diff.formChanged && diff.codeChanged === false) return "none";

  const big = diff.formChanged || diff.inStarters.length >= 4;
  if (big && diff.curStarterCount - diff.inStarters.length <= 2) return "overhaul";
  if (big) return "big";
  return "small";
}
