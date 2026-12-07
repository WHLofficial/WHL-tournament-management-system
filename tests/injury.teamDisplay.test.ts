import { describe, it, expect } from "vitest";
import {
  displayTeamIdOf,
  displayTeamOf,
  missTeamIdOf,
  type InjuryTeamFields,
} from "../shared/injuryTeam";

// 展示队公式：season_end_team_id ?? current_team_id ?? team_id（spec §3/§4.3）。
// 展示队名称/队徽为空时回退受伤时快照。
const base: InjuryTeamFields = {
  teamId: 10,
  teamName: "红队",
  teamLogoUrl: "/api/media/team/10.png",
};

describe("展示队解析", () => {
  it("有赛季末队时返回赛季末队", () => {
    const row: InjuryTeamFields = {
      ...base,
      currentTeamId: 11,
      currentTeamName: "蓝队",
      currentTeamLogoUrl: "/api/media/team/11.png",
      seasonEndTeamId: 12,
      seasonEndTeamName: "绿队",
      seasonEndTeamLogoUrl: "/api/media/team/12.png",
    };
    expect(displayTeamIdOf(row)).toBe(12);
    expect(displayTeamOf(row)).toEqual({
      id: 12,
      name: "绿队",
      logoUrl: "/api/media/team/12.png",
    });
  });

  it("没有赛季末队时返回当前队", () => {
    const row: InjuryTeamFields = {
      ...base,
      currentTeamId: 11,
      currentTeamName: "蓝队",
      currentTeamLogoUrl: "/api/media/team/11.png",
    };
    expect(displayTeamIdOf(row)).toBe(11);
    expect(displayTeamOf(row)).toEqual({
      id: 11,
      name: "蓝队",
      logoUrl: "/api/media/team/11.png",
    });
  });

  it("当前队为空时回退受伤队", () => {
    const row: InjuryTeamFields = { ...base, currentTeamId: null, seasonEndTeamId: null };
    expect(displayTeamIdOf(row)).toBe(10);
    expect(displayTeamOf(row)).toEqual({
      id: 10,
      name: "红队",
      logoUrl: "/api/media/team/10.png",
    });
  });

  it("选中的展示队名称为空时回退受伤队名", () => {
    const row: InjuryTeamFields = {
      ...base,
      currentTeamId: 11,
      currentTeamName: "",
      currentTeamLogoUrl: null,
    };
    expect(displayTeamOf(row)).toEqual({
      id: 11,
      name: "红队",
      logoUrl: "/api/media/team/10.png",
    });
  });
});

// 缺阵主客/对手必须跟候选来源一致：自动登记跟展示队，手动登记跟受伤队。
describe("缺阵判定队", () => {
  it("自动登记用展示队", () => {
    expect(missTeamIdOf({ teamId: 10, autoExpand: true, displayTeamId: 11 })).toBe(11);
  });

  it("自动登记没有展示队时回退受伤队", () => {
    expect(missTeamIdOf({ teamId: 10, autoExpand: true })).toBe(10);
    expect(missTeamIdOf({ teamId: 10, autoExpand: true, displayTeamId: null })).toBe(10);
  });

  it("手动登记用受伤队，即使展示队已转会", () => {
    expect(missTeamIdOf({ teamId: 10, autoExpand: false, displayTeamId: 11 })).toBe(10);
    expect(missTeamIdOf({ teamId: 10, displayTeamId: 11 })).toBe(10);
  });
});
