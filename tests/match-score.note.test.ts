import { describe, expect, it } from "vitest";
import { secondLegNote } from "../src/components/MatchScore";
import type { MatchDTO } from "../shared/types";

const m = (over: Partial<MatchDTO> = {}): MatchDTO => ({
  id: 1,
  stageId: 9,
  round: 1,
  slot: 1,
  treeNo: null,
  leg: null,
  homeEntryId: null,
  awayEntryId: null,
  homeTeamName: null,
  awayTeamName: null,
  scoreHome: null,
  scoreAway: null,
  penHome: null,
  penAway: null,
  status: "pending",
  winnerEntryId: null,
  note: null,
  ...over,
});

const leg1 = m({ id: 11, slot: 1, leg: 1, scoreHome: 2, scoreAway: 1, status: "finished" });

describe("secondLegNote", () => {
  it("次回合未开赛：首回合按次回合主队视角对调", () => {
    expect(secondLegNote(m({ id: 12, slot: 1, leg: 2 }), [leg1])).toBe("首回合 1:2");
  });

  it("次回合 live / finished：总比分为次回合主队视角", () => {
    expect(
      secondLegNote(m({ id: 12, slot: 1, leg: 2, status: "live", scoreHome: 1, scoreAway: 0 }), [leg1]),
    ).toBe("总比分 2:2");
    expect(
      secondLegNote(
        m({ id: 12, slot: 1, leg: 2, status: "finished", scoreHome: 0, scoreAway: 3 }),
        [leg1],
      ),
    ).toBe("总比分 1:5");
  });

  it("资格赛多树同 slot：只认同树的首回合", () => {
    const tree1 = m({ id: 21, treeNo: 1, slot: 1, leg: 1, scoreHome: 2, scoreAway: 1, status: "finished" });
    const tree2 = m({ id: 22, treeNo: 2, slot: 1, leg: 1, scoreHome: 0, scoreAway: 0, status: "finished" });
    const leg2 = m({ id: 23, treeNo: 2, slot: 1, leg: 2, scoreHome: 1, scoreAway: 0, status: "live" });
    expect(secondLegNote(leg2, [tree1, tree2])).toBe("总比分 1:0");
  });

  it("已开打但比分缺失：不出副注（不退回「首回合」）", () => {
    expect(secondLegNote(m({ id: 12, slot: 1, leg: 2, status: "live" }), [leg1])).toBeNull();
    expect(secondLegNote(m({ id: 13, slot: 1, leg: 2, status: "finished" }), [leg1])).toBeNull();
  });

  it("首回合行、缺首回合、轮空：不出副注", () => {
    expect(secondLegNote(leg1, [leg1])).toBeNull();
    expect(secondLegNote(m({ id: 12, slot: 1, leg: 2 }), [])).toBeNull();
    expect(secondLegNote(m({ id: 13, slot: 1, leg: 2, note: "轮空" }), [leg1])).toBeNull();
  });
});
