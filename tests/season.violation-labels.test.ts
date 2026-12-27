// 排期告警可读化：前端统一把违规里的 id 渲染成对阵 / 球队 / 轮次标签，
// 只有后端没带上下文（旧响应 / 合成数据）才回落 #matchId。
import { describe, expect, it } from "vitest";
import {
  placementMatchLabel,
  relatedViolationLabel,
  violationLine,
  violationSubject,
  type SeasonViolationDto,
} from "../src/pages/season/data";

const base: SeasonViolationDto = {
  matchId: 141,
  level: "hard",
  reason: "曼城 与上一场间隔 40.0h < 48h（上一场：阿森纳 vs 利物浦（S9 | 顶级联赛 · 联赛第 12 轮））",
  teamId: 3,
  segmentId: 201,
  relatedMatchId: 101,
  matchLabel: "曼城 vs 切尔西",
  relatedMatchLabel: "阿森纳 vs 利物浦",
  teamName: "曼城",
  segmentLabel: "S9 | 顶级联赛 · 联赛第 13 轮",
  relatedSegmentLabel: "S9 | 顶级联赛 · 联赛第 12 轮",
};

describe("排期告警可读化", () => {
  it("有标签时用对阵/段标签，不再暴露内部编号", () => {
    expect(violationSubject(base)).toBe("曼城 vs 切尔西");
    expect(violationLine(base)).toBe(`曼城 vs 切尔西 · ${base.reason}`);
    expect(relatedViolationLabel(base)).toBe("阿森纳 vs 利物浦");
  });

  it("缺标签的旧响应回落 #id / 池容量", () => {
    expect(violationSubject({ ...base, matchLabel: undefined })).toBe("#141");
    expect(relatedViolationLabel({ ...base, relatedMatchLabel: undefined })).toBe("#101");
    const capacity: SeasonViolationDto = {
      matchId: 0,
      level: "hard",
      segmentId: 201,
      reason: "第 6 天 19:30 档超出容量 2/1",
    };
    expect(violationSubject(capacity)).toBe("池容量");
    expect(violationLine(capacity)).toBe("池容量 · 第 6 天 19:30 档超出容量 2/1");
  });

  it("容量类 reason 已带段标签时不再重复前缀", () => {
    const capacity: SeasonViolationDto = {
      matchId: 0,
      level: "hard",
      segmentId: 201,
      segmentLabel: "S9 | 次级联赛 · 决赛阶段第 15 轮",
      reason: "S9 | 次级联赛 · 决赛阶段第 15 轮：第 6 天 19:30 档最多 2 场，实际排了 3 场",
    };
    expect(violationLine(capacity)).toBe(capacity.reason);
  });

  it("对阵标签：缺队名时回落 undefined，由调用方回落 #id", () => {
    expect(placementMatchLabel({ homeTeamName: "红一", awayTeamName: "蓝二" })).toBe("红一 vs 蓝二");
    expect(placementMatchLabel({ homeTeamName: "红一", awayTeamName: null })).toBe("红一 vs 客队");
    expect(placementMatchLabel({ homeTeamName: null, awayTeamName: null })).toBeUndefined();
    expect(placementMatchLabel(null)).toBeUndefined();
  });
});
