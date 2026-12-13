// 分享卡两回合文案：口径与 KnockoutStageView.slotScoreLabel 一致。
import { describe, expect, it } from "vitest";
import {
  roundCardSections,
  sectionTieNote,
  tieAggregate,
  tieScoreLabel,
  tieSubNote,
  type ShareMatch,
} from "../src/lib/share";

const leg = (
  n: number,
  scoreHome: number | null,
  scoreAway: number | null,
  extra: Partial<ShareMatch> = {},
): ShareMatch => ({
  home: { name: "红队" },
  away: { name: "蓝队" },
  scoreHome,
  scoreAway,
  status: "finished",
  leg: n,
  ...extra,
});

describe("tieScoreLabel", () => {
  it("两回合完赛：首回合、次回合、总比分分段展示", () => {
    expect(tieScoreLabel([leg(1, 2, 1), leg(2, 0, 3)])).toBe(
      "首回合 2:1 · 次回合 0:3 · 总比分 5:1",
    );
  });

  it("次回合未开打时不编总比分（即便比分位有值）", () => {
    expect(tieScoreLabel([leg(1, 2, 1), leg(2, null, null, { status: "pending" })])).toBe(
      "首回合 2:1 · 次回合 未开打",
    );
    expect(tieScoreLabel([leg(1, 2, 1), leg(2, 0, 0, { status: "pending" })])).toBe(
      "首回合 2:1 · 次回合 0:0",
    );
  });

  it("点球追加在末尾", () => {
    expect(
      tieScoreLabel([leg(1, 1, 1), leg(2, 2, 2, { penHome: 4, penAway: 3 })]),
    ).toBe("首回合 1:1 · 次回合 2:2 · 总比分 3:3 · 点球 4:3");
  });

  it("缺一条 leg 返回 null", () => {
    expect(tieScoreLabel([leg(1, 2, 1)])).toBeNull();
  });

  it("perspective=2：首回合与总比分都按次回合主队视角", () => {
    expect(tieScoreLabel([leg(1, 2, 1), leg(2, 0, 3)], 2)).toBe(
      "首回合 1:2 · 次回合 0:3 · 总比分 1:5",
    );
  });

  it("perspective=2：点球优先取次回合的一侧", () => {
    expect(
      tieScoreLabel(
        [leg(1, 1, 1, { penHome: 5, penAway: 4 }), leg(2, 2, 2, { penHome: 4, penAway: 3 })],
        2,
      ),
    ).toBe("首回合 1:1 · 次回合 2:2 · 总比分 3:3 · 点球 4:3");
  });
});

describe("tieAggregate", () => {
  it("按次回合主队视角汇总", () => {
    expect(tieAggregate([leg(1, 2, 1), leg(2, 0, 3)])).toEqual({ home: 1, away: 5 });
  });

  it("两回合都完赛才汇总", () => {
    expect(tieAggregate([leg(1, 2, 1), leg(2, null, null, { status: "pending" })])).toBeNull();
    expect(tieAggregate([leg(1, 2, 1)])).toBeNull();
  });

  it("次回合 live 时按实时比分汇总", () => {
    expect(tieAggregate([leg(1, 2, 1), leg(2, 1, 0, { status: "live" })])).toEqual({
      home: 2,
      away: 2,
    });
  });
});

describe("tieSubNote", () => {
  it("未开赛露首回合（次回合主队视角）", () => {
    expect(tieSubNote([leg(1, 2, 1), leg(2, null, null, { status: "pending" })])).toBe(
      "首回合 1:2",
    );
  });

  it("进行中与完赛露总比分", () => {
    expect(tieSubNote([leg(1, 2, 1), leg(2, 1, 0, { status: "live" })])).toBe("总比分 2:2");
    expect(tieSubNote([leg(1, 2, 1), leg(2, 0, 3)])).toBe("总比分 1:5");
  });

  it("已开打但比分缺失：不出副注（不退回「首回合」）", () => {
    expect(tieSubNote([leg(1, 2, 1), leg(2, null, null, { status: "live" })])).toBeNull();
    expect(tieSubNote([leg(1, 2, 1), leg(2, null, null)])).toBeNull();
  });

  it("缺首回合或首回合无比分返回 null", () => {
    expect(tieSubNote([leg(2, 0, 3)])).toBeNull();
    expect(tieSubNote([leg(1, null, null), leg(2, 0, 3)])).toBeNull();
  });
});

describe("roundCardSections", () => {
  it("按 leg 分组并标记 twoLeg", () => {
    const s = roundCardSections([
      leg(1, 1, 0, { slot: 1 }),
      leg(2, 0, 1, { slot: 1 }),
    ]);
    expect(s.first).toHaveLength(1);
    expect(s.second).toHaveLength(1);
    expect(s.twoLeg).toBe(true);
  });

  it("单回合不标 twoLeg，无 leg 的进 rest", () => {
    const s = roundCardSections([
      leg(1, 1, 0),
      { ...leg(1, 0, 0), leg: null },
    ]);
    expect(s.twoLeg).toBe(false);
    expect(s.rest).toHaveLength(1);
  });
});

describe("sectionTieNote", () => {
  it("整轮卡次回合段未开赛不重复首回合比分", () => {
    expect(
      sectionTieNote("full", 2, "pending", [leg(1, 2, 1), leg(2, null, null, { status: "pending" })]),
    ).toBeNull();
  });

  it("仅次回合卡未开赛仍印首回合", () => {
    expect(
      sectionTieNote("second", 2, "pending", [leg(1, 2, 1), leg(2, null, null, { status: "pending" })]),
    ).toBe("首回合 1:2");
  });

  it("整轮卡次回合段赛中也印总比分", () => {
    expect(sectionTieNote("full", 2, "live", [leg(1, 2, 1), leg(2, 0, 3, { status: "live" })])).toBe(
      "总比分 1:5",
    );
  });

  it("首回合段与无回合行不出副注", () => {
    expect(sectionTieNote("full", 1, "pending", [leg(1, 2, 1), leg(2, 0, 3)])).toBeNull();
    expect(sectionTieNote("full", null, "finished", [leg(1, 2, 1), leg(2, 0, 3)])).toBeNull();
  });
});
