import { describe, it, expect } from "vitest";
import { assembleRaw, type MissRow } from "../worker/lib/injury";
import { findInjuryCatalog, severityOfEventType } from "../shared/injuries";

const baseRow = {
  id: 1,
  team_id: 10,
  player_id: 100,
  event_id: 1000,
  injury_name: "踝关节扭伤",
  note: null,
  created_at: "2026-01-01T00:00:00Z",
  event_type: "injury_minor" as const,
  event_minute: 30,
  player_name: "张三",
  position: "前锋",
  from_match_id: 500,
  from_tournament_id: 7,
  from_tournament_name: "联赛",
  from_round: 3,
  from_stage_kind: "round_robin" as const,
};

const miss = (over: Partial<MissRow>): MissRow => ({
  injury_id: 1,
  match_id: 1,
  tournament_id: 7,
  tournament_name: "联赛",
  round: 4,
  stage_kind: "round_robin",
  status: "pending",
  ...over,
});

describe("assembleRaw", () => {
  it("按状态统计伤愈进度：1/3 完赛 = 33%", () => {
    const map = assembleRaw(
      [baseRow],
      [
        miss({ match_id: 11, status: "finished" }),
        miss({ match_id: 12, status: "pending" }),
        miss({ match_id: 13, status: "live" }),
      ]
    );
    const inj = map.get(1)!;
    expect(inj.recoverPercent).toBe(33);
    expect(inj.severity).toBe("minor");
    expect(inj.fromLabel).toBe("联赛 · 第3轮");
    expect(inj.misses.map((m) => m.matchId)).toEqual([11, 12, 13]);
  });

  it("全完赛 = 100%，零勾选 = 0%（仅存档不显示伤停中）", () => {
    const done = assembleRaw([baseRow], [miss({ match_id: 11, status: "finished" })]).get(1)!;
    expect(done.recoverPercent).toBe(100);
    const none = assembleRaw([baseRow], []).get(1)!;
    expect(none.recoverPercent).toBe(0);
  });

  it("重伤事件归 major 档，跨赛事缺阵保留各自赛事名", () => {
    const row = { ...baseRow, event_type: "injury_major" as const };
    const map = assembleRaw(
      [row],
      [
        miss({ match_id: 11, tournament_id: 7, tournament_name: "联赛" }),
        miss({ match_id: 99, tournament_id: 9, tournament_name: "冠军杯" }),
      ]
    );
    const inj = map.get(1)!;
    expect(inj.severity).toBe("major");
    expect(inj.misses.map((m) => m.tournamentName)).toEqual(["联赛", "冠军杯"]);
  });

  it("teamNameOf 注入队名，team_logo_key 注入队徽；misses 归属错乱（foreign injury_id）被忽略", () => {
    const map = assembleRaw(
      [{ ...baseRow, team_name: "红队", team_logo_key: "team/1.png" }],
      [miss({ injury_id: 999 })],
      (r) => r.team_name!,
    );
    expect(map.get(1)!.teamName).toBe("红队");
    expect(map.get(1)!.teamLogoUrl).toBe("/api/media/team/1.png");
    expect(map.get(1)!.misses).toEqual([]);
  });

  it("进度四舍五入：2/3 = 67%", () => {
    const map = assembleRaw(
      [baseRow],
      [miss({ match_id: 11, status: "finished" }), miss({ match_id: 12, status: "finished" }), miss({ match_id: 13, status: "pending" })]
    );
    expect(map.get(1)!.recoverPercent).toBe(67);
  });
});

describe("伤病目录查找", () => {
  it("findInjuryCatalog 与 severityOfEventType", () => {
    expect(findInjuryCatalog("跖骨骨折")).not.toBeNull();
    expect(findInjuryCatalog("不存在")).toBeNull();
    expect(severityOfEventType("injury_minor")).toBe("minor");
    expect(severityOfEventType("injury_major")).toBe("major");
  });
});
