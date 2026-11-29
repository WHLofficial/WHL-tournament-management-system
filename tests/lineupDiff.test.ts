// shared/lineupDiff 纯函数测试：较上场阵容差异的比对与四档分级。
// 只认 id 与位置，不碰 DB/DOM；分级口径钉 memory/plan-v5.14.0-admin-lineup-diff.md §3：
// none（没变）/ overhaul（大改且继续出战 ≤2）/ big（阵型变或首发换 ≥4）/ small（其余）。
import { describe, expect, it } from "vitest";
import {
  classifyLineupDiff,
  diffLineupSlots,
  type LineupSnapshot,
} from "../shared/lineupDiff";
import type { StoredLineupSlot } from "../shared/types";

// ---- helpers --------------------------------------------------------------

const starter = (lid: number, position: string, pid: number): StoredLineupSlot => ({
  lid,
  position,
  player_id: pid,
});
const bench = (pid: number): StoredLineupSlot => ({ kind: "bench", player_id: pid });

// 基准首发：11 人 4-3-3，lid 与 pid 同号 1..11
function baseSlots(): StoredLineupSlot[] {
  const positions = ["GK", "RB", "CB", "CB", "LB", "CM", "CM", "CM", "RW", "ST", "LW"];
  return positions.map((position, i) => starter(i + 1, position, i + 1));
}

function snap(overrides?: Partial<LineupSnapshot>): LineupSnapshot {
  return { form: "4-3-3", slots: baseSlots(), code: "T-433-A", ...overrides };
}

// 在基准首发上换人：replacements = [下标(0 起), 新 pid]。位置与 lid 沿用原槽位。
function swapped(replacements: Array<[number, number]>): StoredLineupSlot[] {
  const map = new Map(replacements);
  return baseSlots().map((s, i) => {
    const newPid = map.get(i);
    return newPid === undefined ? s : starter(s.lid, s.position, newPid);
  });
}

// ---- 比对 in/out 与分级 ------------------------------------------------------

describe("diffLineupSlots + classifyLineupDiff", () => {
  it("1) 完全相同 → none，codeChanged=false", () => {
    const d = diffLineupSlots(snap(), snap());
    expect(d.inStarters).toEqual([]);
    expect(d.outStarters).toEqual([]);
    expect(d.inBench).toEqual([]);
    expect(d.outBench).toEqual([]);
    expect(d.formChanged).toBe(false);
    expect(d.codeChanged).toBe(false);
    expect(d.curStarterCount).toBe(11);
    expect(classifyLineupDiff(d)).toBe("none");
  });

  it("2) 换 1 人 → small，in/out 各 1 且带位置", () => {
    const d = diffLineupSlots(snap(), snap({ slots: swapped([[0, 101]]) }));
    expect(d.inStarters).toEqual([{ playerId: 101, position: "GK" }]);
    expect(d.outStarters).toEqual([{ playerId: 1, position: "GK" }]);
    expect(d.formChanged).toBe(false);
    expect(d.codeChanged).toBe(false);
    expect(classifyLineupDiff(d)).toBe("small");
  });

  it("3) 换 3 人 → small（3 < 4 不到 big）", () => {
    const d = diffLineupSlots(
      snap(),
      snap({ slots: swapped([[0, 101], [1, 102], [2, 103]]) }),
    );
    expect(d.inStarters.map((p) => p.playerId)).toEqual([101, 102, 103]);
    expect(d.outStarters.map((p) => p.playerId)).toEqual([1, 2, 3]);
    expect(classifyLineupDiff(d)).toBe("small");
  });

  it("4) 换 4 人 → big（≥4，继续出战 7 > 2 不升级 overhaul）", () => {
    const d = diffLineupSlots(
      snap(),
      snap({ slots: swapped([[0, 101], [1, 102], [2, 103], [3, 104]]) }),
    );
    expect(d.inStarters).toHaveLength(4);
    expect(d.outStarters).toHaveLength(4);
    expect(d.curStarterCount - d.inStarters.length).toBe(7);
    expect(classifyLineupDiff(d)).toBe("big");
  });

  it("5) 阵型变但人没换 → big，formChanged=true", () => {
    const d = diffLineupSlots(snap(), snap({ form: "4-4-2" }));
    expect(d.formChanged).toBe(true);
    expect(d.inStarters).toEqual([]);
    expect(d.outStarters).toEqual([]);
    expect(d.inBench).toEqual([]);
    expect(d.outBench).toEqual([]);
    expect(d.codeChanged).toBe(false);
    expect(classifyLineupDiff(d)).toBe("big");
  });

  it("6a) 换 8 人（继续 3 人）→ big", () => {
    const repl: Array<[number, number]> = Array.from({ length: 8 }, (_, i) => [i, 101 + i]);
    const d = diffLineupSlots(snap(), snap({ slots: swapped(repl) }));
    expect(d.inStarters).toHaveLength(8);
    expect(d.outStarters).toHaveLength(8);
    expect(d.curStarterCount - d.inStarters.length).toBe(3);
    expect(classifyLineupDiff(d)).toBe("big");
  });

  it("6b) 换 9 人（继续 2 人）→ overhaul", () => {
    const repl: Array<[number, number]> = Array.from({ length: 9 }, (_, i) => [i, 101 + i]);
    const d = diffLineupSlots(snap(), snap({ slots: swapped(repl) }));
    expect(d.inStarters).toHaveLength(9);
    expect(d.outStarters).toHaveLength(9);
    expect(d.curStarterCount - d.inStarters.length).toBe(2);
    expect(classifyLineupDiff(d)).toBe("overhaul");
  });

  it("7) 上一场 code='' → codeChanged=null，人没变 → small（没码证不了没变）", () => {
    const d = diffLineupSlots(snap({ code: "" }), snap());
    expect(d.inStarters).toEqual([]);
    expect(d.outStarters).toEqual([]);
    expect(d.inBench).toEqual([]);
    expect(d.outBench).toEqual([]);
    expect(d.formChanged).toBe(false);
    expect(d.codeChanged).toBeNull();
    expect(classifyLineupDiff(d)).toBe("small");
  });

  it("8) 旧数据首发 9 人 vs 11 人 → 不崩，in/out 按集合差算", () => {
    const prev9 = snap({
      slots: baseSlots().slice(0, 9), // pid 1..9，缺 ST 与 LW
    });
    const d = diffLineupSlots(prev9, snap()); // 本场 pid 1..11
    expect(d.inStarters.map((p) => p.playerId)).toEqual([10, 11]);
    expect(d.inStarters.map((p) => p.position)).toEqual(["ST", "LW"]);
    expect(d.outStarters).toEqual([]);
    expect(d.curStarterCount).toBe(11);
    // 首发换 2 人 < 4、阵型没变 → small
    expect(classifyLineupDiff(d)).toBe("small");
  });

  it("9) 替补 +2/−1 → inBench/outBench 正确，分级 small", () => {
    const prev = snap({ slots: [...baseSlots(), bench(12), bench(13), bench(14)] });
    const cur = snap({
      slots: [...baseSlots(), bench(13), bench(14), bench(15), bench(16)],
    });
    const d = diffLineupSlots(prev, cur);
    expect(d.inBench.map((p) => p.playerId)).toEqual([15, 16]);
    expect(d.outBench.map((p) => p.playerId)).toEqual([12]);
    expect(d.inStarters).toEqual([]);
    expect(d.outStarters).toEqual([]);
    expect(classifyLineupDiff(d)).toBe("small");
  });
});
