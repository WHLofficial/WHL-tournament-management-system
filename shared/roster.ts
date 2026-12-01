// MyTeam 工作台的名册派生：位置分组（GK/DEF/MID/FWD）与名次序数词。
// 分组由 PlayerMeta.attrs 的 PosID1..4 经 FC26_POS_BY_ID 推导，口径见
// docs/superpowers/specs/2026-12-01-my-team-workbench-design.md §6.2。
import { FC26_POS_BY_ID } from "./roleFit";
import type { CoachPositionGroup, PlayerMeta } from "./types";

/** FC26 位置码（FC26_POS_BY_ID 的值）→ 工作台四分组；"-" 与未知码不在表内。 */
const POS_GROUP_BY_POS: Record<string, CoachPositionGroup> = {
  GK: "GK",
  RB: "DEF",
  LB: "DEF",
  CB: "DEF",
  CDM: "MID",
  CM: "MID",
  CAM: "MID",
  RM: "MID",
  LM: "MID",
  RW: "FWD",
  LW: "FWD",
  ST: "FWD",
};

/**
 * 从 PlayerMeta.attrs 的 PosID1..4 推导位置分组：按顺序取第一个命中的位置码；
 * 无 meta / 位置码全不命中（含 PosID = -1）→ null。
 */
export function positionGroupOf(meta: PlayerMeta | null | undefined): CoachPositionGroup | null {
  const attrs = meta?.attrs;
  if (!attrs) return null;
  for (let i = 1; i <= 4; i++) {
    const posId = attrs[`PosID${i}`];
    if (typeof posId !== "number") continue;
    const pos = FC26_POS_BY_ID[posId];
    if (!pos) continue;
    const group = POS_GROUP_BY_POS[pos];
    if (group) return group;
  }
  return null;
}

/** 名册分组展示顺序：门将 → 后卫 → 中场 → 前锋 → 未分组（由调用方追加） */
export const POSITION_GROUP_ORDER: readonly CoachPositionGroup[] = ["GK", "DEF", "MID", "FWD"];

export const POSITION_GROUP_LABEL: Record<CoachPositionGroup, string> = {
  GK: "门将",
  DEF: "后卫",
  MID: "中场",
  FWD: "前锋",
};

/** 英文序数词：1st/2nd/3rd/4th、11th/12th/13th、21st/22nd/23rd……（BFF 生成 rankLabel 用） */
export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  if (mod10 === 1) return `${n}st`;
  if (mod10 === 2) return `${n}nd`;
  if (mod10 === 3) return `${n}rd`;
  return `${n}th`;
}
