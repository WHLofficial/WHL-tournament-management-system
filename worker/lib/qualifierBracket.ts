// 资格赛分树的落库纯函数：按 QualifierShape 给每棵树铺首轮/后续轮空壳，
// 并把每棵树内上一轮的胜者填进下一轮。只产出 D1 语句，由调用方合并进 db.batch。
//
// 与 worker/lib/manualBracket.ts 的差别：资格赛一个阶段有多棵树，每棵树大小不同，
// 所以轮次/槽位一律从 QualifierShape.trees 推，不能像 rebuildStmts 那样用
// 「首轮场次数 → rounds」推全局轮次；行键也多了 tree_no。
// 轮空沿用 slotRows 的形状（note='轮空'、winner 预填），晋级器据此把轮空队送进下一轮。

import type { PlanMatch } from "./seeding";
import { slotRows, slotRowMismatch, type ManualRow, type SlotRowValue } from "./manualBracket";
import { QualifierError, type QualifierShape } from "./qualifier";
import { AdvancerError } from "./standings";

export type QualifierSlot = { tree: number; slot: number; home: number | null; away: number | null };

// 资格赛的 match 行一定带 tree_no（0046 新增列）。
export type QualifierRow = ManualRow & { tree_no: number };

// 后续轮空壳：PlanMatch + 所属树。
export type QualifierShell = PlanMatch & { tree_no: number };

const shellKey = (tree: number, round: number, slot: number, leg: number | null) =>
  `${tree}:${round}:${slot}:${leg ?? 0}`;

// 后续轮次（round >= 2）的空壳：每棵树从第 2 轮铺到自己的决赛轮，
// 第 r 轮槽位数 = slotsRound1 / 2^(r-1)；不铺季军赛（资格赛树内没有三四名）。
export function layoutQualifierShells(shape: QualifierShape, legs: 1 | 2): QualifierShell[] {
  const shells: QualifierShell[] = [];
  for (const tree of shape.trees) {
    for (let round = 2; round <= tree.rounds; round++) {
      const slots = tree.slotsRound1 / 2 ** (round - 1);
      for (let slot = 1; slot <= slots; slot++) {
        if (legs === 2) {
          shells.push({ tree_no: tree.tree, round, slot, leg: 1, home: null, away: null });
          shells.push({ tree_no: tree.tree, round, slot, leg: 2, home: null, away: null });
        } else {
          shells.push({ tree_no: tree.tree, round, slot, home: null, away: null });
        }
      }
    }
  }
  return shells;
}

// 首轮落位校验：每棵树的槽位必须一次落满（1..slotsRound1）、每队全阶段最多一次、
// 轮空位只能占主队位（away 非空而 home 为空没有意义）、不允许空槽（资格赛必须落满）。
// 返回按树分组、按 slot 升序的落位，供重建按树对齐。
function validateDesired(
  shape: QualifierShape,
  desired: QualifierSlot[]
): Map<number, QualifierSlot[]> {
  const treeById = new Map(shape.trees.map((tree) => [tree.tree, tree]));
  const byTree = new Map<number, QualifierSlot[]>();
  for (const slot of desired) {
    const tree = treeById.get(slot.tree);
    if (!tree) throw new QualifierError(`第 ${slot.tree} 棵树不在当前分树方案里`);
    if (!Number.isInteger(slot.slot) || slot.slot < 1 || slot.slot > tree.slotsRound1) {
      throw new QualifierError(
        `第 ${slot.tree} 棵树的场次序号需在 1 到 ${tree.slotsRound1} 之间`
      );
    }
    if (slot.home == null && slot.away != null) {
      throw new QualifierError(`第 ${slot.tree} 棵树第 ${slot.slot} 场：轮空位只能填主队`);
    }
    if (slot.home == null && slot.away == null) {
      throw new QualifierError(
        `第 ${slot.tree} 棵树第 ${slot.slot} 场必须落位（轮空请留空客队）`
      );
    }
    if (slot.home != null && slot.home === slot.away) {
      throw new QualifierError(`第 ${slot.tree} 棵树第 ${slot.slot} 场：同一支队伍不能和自己对阵`);
    }
    const group = byTree.get(slot.tree);
    if (group) group.push(slot);
    else byTree.set(slot.tree, [slot]);
  }
  for (const tree of shape.trees) {
    const slots = byTree.get(tree.tree) ?? [];
    const seenSlots = new Set<number>();
    const seenTeams = new Set<number>();
    for (const slot of slots) {
      if (seenSlots.has(slot.slot)) {
        throw new QualifierError(`第 ${tree.tree} 棵树的第 ${slot.slot} 场重复落位`);
      }
      seenSlots.add(slot.slot);
      for (const team of [slot.home, slot.away]) {
        if (team == null) continue;
        if (seenTeams.has(team)) {
          throw new QualifierError(`第 ${tree.tree} 棵树里同一支队伍出现了两次`);
        }
        seenTeams.add(team);
      }
    }
    if (seenSlots.size !== tree.slotsRound1) {
      throw new QualifierError(
        `第 ${tree.tree} 棵树需要 ${tree.slotsRound1} 个首轮场次，当前只有 ${seenSlots.size} 个`
      );
    }
    const byes = slots.filter((slot) => slot.away == null).length;
    if (byes !== tree.byes) {
      throw new QualifierError(
        `第 ${tree.tree} 棵树应有 ${tree.byes} 个轮空，当前有 ${byes} 个`
      );
    }
    if (seenTeams.size !== tree.size) {
      throw new QualifierError(
        `第 ${tree.tree} 棵树应有 ${tree.size} 支队伍，当前只有 ${seenTeams.size} 支`
      );
    }
  }
  // 全局查重：同一支队伍只能出现在一棵树里（进场后各树独立晋级，跨树重复会双晋级）。
  const globalTeams = new Map<number, string>();
  for (const tree of shape.trees) {
    for (const slot of byTree.get(tree.tree) ?? []) {
      for (const team of [slot.home, slot.away]) {
        if (team == null) continue;
        const prev = globalTeams.get(team);
        if (prev) {
          throw new QualifierError(
            `队伍 #${team} 已在${prev}出场，同一支队伍不能同时出现在多棵树`
          );
        }
        globalTeams.set(team, `第 ${tree.tree} 棵树第 ${slot.slot} 场`);
      }
    }
  }
  for (const slots of byTree.values()) slots.sort((a, b) => a.slot - b.slot);
  return byTree;
}

// 结构变化后的统一收口：后续轮空壳 + 首轮落位对齐。
// 调用方随后必须补跑一次幂等晋级器（buildQualifierAdvanceStmts）。
// shape 里已没有的树（换树/缩树，或 tree_no 为空的残留行）只删 pending 行；
// 已开打/完赛的行一律不删不重置（端点已在结构变化前挡住这种状态）。
export function rebuildQualifierStmts(
  db: D1Database,
  stageId: number,
  shape: QualifierShape,
  legs: 1 | 2,
  desired: QualifierSlot[],
  rows: QualifierRow[]
): D1PreparedStatement[] {
  const desiredByTree = validateDesired(shape, desired);
  const treeIds = new Set(shape.trees.map((tree) => tree.tree));
  const stmts: D1PreparedStatement[] = [];

  // 0) 旧树残留：N/Q 变化后 shape 里已没有对应项的行（含 tree_no 为空的残留）直接删掉，
  //    否则旧树会作为幽灵场次留在阶段里。只删 pending，非 pending 的留给端点状态闸门挡住。
  for (const row of rows) {
    if (row.status !== "pending") continue;
    if (row.tree_no != null && treeIds.has(row.tree_no)) continue;
    stmts.push(db.prepare("DELETE FROM match WHERE id = ?").bind(row.id));
  }

  const tlRows = rows.filter((row) => treeIds.has(row.tree_no));
  const insertSlot = (tree: number, slot: number, home: number | null, away: number | null) => {
    for (const v of slotRows(home, away, legs)) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id,
                                status, winner_entry_id, note, tree_no)
             VALUES (?, 1, ?, ?, ?, ?, 'pending', ?, ?, ?)`
          )
          .bind(stageId, slot, v.leg, v.home, v.away, v.winner, v.note, tree)
      );
    }
  };

  // 1) 后续轮空壳：按 (tree, round, slot, leg) 做差量——
  // 多余的 pending 行删除，缺的插入，键相同但已预填的 pending 行清空（等晋级器重算）。
  const wantShells = new Map<string, QualifierShell>();
  for (const shell of layoutQualifierShells(shape, legs)) {
    wantShells.set(shellKey(shell.tree_no, shell.round, shell.slot, shell.leg ?? null), shell);
  }
  const haveShells = new Map<string, QualifierRow>();
  for (const row of tlRows) {
    if (row.round < 2) continue;
    haveShells.set(shellKey(row.tree_no, row.round, row.slot, row.leg), row);
  }
  for (const [key, row] of haveShells) {
    if (row.status !== "pending") continue;
    if (!wantShells.has(key)) {
      stmts.push(db.prepare("DELETE FROM match WHERE id = ?").bind(row.id));
    }
  }
  for (const [key, shell] of wantShells) {
    const existing = haveShells.get(key);
    if (!existing) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO match (stage_id, round, slot, leg, home_entry_id, away_entry_id,
                                status, note, tree_no)
             VALUES (?, ?, ?, ?, NULL, NULL, 'pending', ?, ?)`
          )
          .bind(stageId, shell.round, shell.slot, shell.leg ?? null, shell.note ?? null, shell.tree_no)
      );
      continue;
    }
    if (existing.status !== "pending") continue;
    if (
      existing.home_entry_id != null ||
      existing.away_entry_id != null ||
      existing.winner_entry_id != null
    ) {
      stmts.push(
        db
          .prepare(
            "UPDATE match SET home_entry_id = NULL, away_entry_id = NULL, winner_entry_id = NULL WHERE id = ?"
          )
          .bind(existing.id)
      );
    }
  }

  // 2) 首轮：按 (tree, slot) 对齐。形状不变走 UPDATE（保住 match.id 与战术提交），
  // 形状变了（轮空↔对阵、1↔2 回合）才删旧插新；desired 里没有的槽位整场删除。
  for (const tree of shape.trees) {
    const wanted = desiredByTree.get(tree.tree) ?? [];
    const have = new Map<number, QualifierRow[]>();
    for (const row of tlRows) {
      if (row.tree_no !== tree.tree || row.round !== 1) continue;
      const group = have.get(row.slot);
      if (group) group.push(row);
      else have.set(row.slot, [row]);
    }

    for (const want of wanted) {
      const existing = (have.get(want.slot) ?? [])
        .slice()
        .sort((a, b) => (a.leg ?? 0) - (b.leg ?? 0));
      const wantedRows: SlotRowValue[] = slotRows(want.home, want.away, legs);
      if (existing.length === 0) {
        insertSlot(tree.tree, want.slot, want.home, want.away);
        continue;
      }
      if (existing.some((row) => row.status !== "pending")) continue;
      if (!slotRowMismatch(existing, wantedRows)) continue;
      const sameShape =
        existing.length === wantedRows.length &&
        existing.every((row, index) => (row.leg ?? 0) === (wantedRows[index].leg ?? 0));
      if (sameShape) {
        for (let index = 0; index < existing.length; index++) {
          const value = wantedRows[index];
          stmts.push(
            db
              .prepare(
                `UPDATE match SET home_entry_id = ?, away_entry_id = ?, winner_entry_id = ?, note = ?
                 WHERE id = ?`
              )
              .bind(value.home, value.away, value.winner, value.note, existing[index].id)
          );
        }
        continue;
      }
      stmts.push(
        db
          .prepare("DELETE FROM match WHERE stage_id = ? AND tree_no = ? AND round = 1 AND slot = ?")
          .bind(stageId, tree.tree, want.slot)
      );
      insertSlot(tree.tree, want.slot, want.home, want.away);
    }

    // 树变小（槽位减少）后多余的首轮行：只删 pending。
    const keep = new Set(wanted.map((slot) => slot.slot));
    for (const [slot, group] of have) {
      if (keep.has(slot)) continue;
      if (group.some((row) => row.status !== "pending")) continue;
      stmts.push(
        db
          .prepare("DELETE FROM match WHERE stage_id = ? AND tree_no = ? AND round = 1 AND slot = ?")
          .bind(stageId, tree.tree, slot)
      );
    }
  }

  return stmts;
}

type QualifierMatchRow = {
  tree_no: number | null;
  id: number;
  round: number;
  slot: number;
  leg: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  status: "pending" | "live" | "finished";
  winner_entry_id: number | null;
};

// 一个 slot 的胜者（树内晋级用，与 standings.slotWinner 同口径）：
// - 轮空：单行、away 为空、winner 已预填（pending 也算已决出）；
// - 单场：完赛看 winner，缺 winner 时退回点球比分；
// - 两回合：leg2 主客必须对调，两边都完赛才按总比分（点球踢在 leg2）定胜者。
//   比 standings 多看一个 status：资格赛两回合更常见，单 leg 完赛就急着晋级会把
//   下一轮预填成错误对阵，所以两回合必须两 leg 都 finished。
function slotWinner(rows: QualifierMatchRow[] | undefined): number | undefined {
  if (!rows || rows.length === 0) return undefined;
  if (rows.length === 1) {
    const row = rows[0];
    if (row.away_entry_id == null && row.winner_entry_id != null) return row.winner_entry_id;
    if (row.status !== "finished") return undefined;
    if (row.winner_entry_id != null) return row.winner_entry_id;
    if (row.pen_home != null && row.pen_away != null && row.pen_home !== row.pen_away) {
      return row.pen_home > row.pen_away ? row.home_entry_id ?? undefined : row.away_entry_id ?? undefined;
    }
    return undefined;
  }
  const leg1 = rows.find((row) => row.leg !== 2);
  const leg2 = rows.find((row) => row.leg === 2);
  if (!leg1 || !leg2) return undefined;
  if (leg1.status !== "finished" || leg2.status !== "finished") return undefined;
  if (
    leg1.home_entry_id == null ||
    leg1.away_entry_id == null ||
    leg2.home_entry_id == null ||
    leg2.away_entry_id == null
  ) {
    return undefined;
  }
  const aId = leg1.home_entry_id;
  const bId = leg1.away_entry_id;
  if (leg2.away_entry_id !== aId || leg2.home_entry_id !== bId) return undefined;
  const a = (leg1.score_home ?? 0) + (leg2.score_away ?? 0);
  const b = (leg1.score_away ?? 0) + (leg2.score_home ?? 0);
  if (a !== b) return a > b ? aId : bId;
  if (leg2.pen_away != null && leg2.pen_home != null && leg2.pen_away !== leg2.pen_home) {
    return leg2.pen_away > leg2.pen_home ? aId : bId;
  }
  return undefined;
}

// 树内晋级器：从 round=2 逐轮往上，把上一轮 slot*2-1 / slot*2 的胜者填进本轮。
// 两边都决出才写，否则保持 NULL；只更新 pending 行，已开打/完赛且对阵不一致 → AdvancerError。
// 幂等：已一致不产出 UPDATE。
export async function buildQualifierAdvanceStmts(
  db: D1Database,
  stageId: number,
  shape: QualifierShape
): Promise<D1PreparedStatement[]> {
  const res = await db
    .prepare(
      `SELECT tree_no, id, round, slot, leg, home_entry_id, away_entry_id,
              score_home, score_away, pen_home, pen_away, status, winner_entry_id
       FROM match WHERE stage_id = ? ORDER BY tree_no, round, slot, leg`
    )
    .bind(stageId)
    .all<QualifierMatchRow>();
  const all = res.results ?? [];
  if (all.length === 0) return [];

  const treeIds = new Set(shape.trees.map((tree) => tree.tree));
  const byTree = new Map<number, Map<string, QualifierMatchRow[]>>();
  for (const row of all) {
    const tree = row.tree_no ?? 0;
    if (!treeIds.has(tree)) continue;
    let slots = byTree.get(tree);
    if (!slots) {
      slots = new Map();
      byTree.set(tree, slots);
    }
    const key = `${row.round}:${row.slot}`;
    const group = slots.get(key);
    if (group) group.push(row);
    else slots.set(key, [row]);
  }

  const updates: D1PreparedStatement[] = [];
  for (const tree of shape.trees) {
    const slots = byTree.get(tree.tree);
    if (!slots) continue;
    for (let round = 2; round <= tree.rounds; round++) {
      const count = tree.slotsRound1 / 2 ** (round - 1);
      for (let slot = 1; slot <= count; slot++) {
        const w1 = slotWinner(slots.get(`${round - 1}:${slot * 2 - 1}`));
        const w2 = slotWinner(slots.get(`${round - 1}:${slot * 2}`));
        if (w1 === undefined || w2 === undefined) continue;
        for (const target of slots.get(`${round}:${slot}`) ?? []) {
          // leg2 主客对调（leg=null 的单场按 leg1 摆）
          const home = target.leg === 2 ? w2 : w1;
          const away = target.leg === 2 ? w1 : w2;
          if (target.status !== "pending") {
            if (target.home_entry_id !== home || target.away_entry_id !== away) {
              throw new AdvancerError("后续场次已开打，晋级对阵无法更新");
            }
            continue;
          }
          if (target.home_entry_id === home && target.away_entry_id === away) continue;
          updates.push(
            db
              .prepare("UPDATE match SET home_entry_id = ?, away_entry_id = ? WHERE id = ?")
              .bind(home, away, target.id)
          );
        }
      }
    }
  }
  return updates;
}
