// 伤停展示队纯函数（前后端共用）：展示队 = season_end_team_id ?? current_team_id ?? team_id。
// 口径见 docs/superpowers/specs/2026-12-06-injury-team-transfer-and-snapshot-design.md §3/§4.3。
//
// 受伤队（teamId/teamName/teamLogoUrl）是受伤时快照，永不因转会或改名变化；
// 展示队名称/队徽为空的，回退受伤时快照，避免出现“id 是甲队、名字是空”的行。
// 本模块不查 DB、不读 Date：只做字段选择。

export interface InjuryTeamFields {
  /** 受伤队（injury.team_id）与受伤时快照。 */
  teamId: number;
  teamName: string;
  teamLogoUrl?: string | null;
  /** 赛季内的当前队；未解析或旧接口缺省为 null/undefined。 */
  currentTeamId?: number | null;
  currentTeamName?: string | null;
  currentTeamLogoUrl?: string | null;
  /** 赛季末冻结队；非空后不再随转会变化。 */
  seasonEndTeamId?: number | null;
  seasonEndTeamName?: string | null;
  seasonEndTeamLogoUrl?: string | null;
}

export interface DisplayTeam {
  id: number;
  name: string;
  logoUrl?: string | null;
}

/** 展示队 id：season_end_team_id ?? current_team_id ?? team_id。 */
export function displayTeamIdOf(row: InjuryTeamFields): number {
  return row.seasonEndTeamId ?? row.currentTeamId ?? row.teamId;
}

export interface InjuryMissTeamFields {
  /** 受伤队（injury.team_id），永不因转会变化。 */
  teamId: number;
  /** 存储模式：true 为自动登记，false/缺省为手动登记。 */
  autoExpand?: boolean | null;
  /** 展示队 id（自动登记的候选来源）。 */
  displayTeamId?: number | null;
}

/**
 * 缺阵主客/对手判定所用的队，与候选来源保持一致：
 * - 自动登记：候选来自展示队 → season_end ?? current ?? 受伤队；
 * - 手动登记：候选来自受伤队 → 受伤队；
 * - 新建登记（无 injury）：调用方直接传事件队，不走本函数。
 */
export function missTeamIdOf(row: InjuryMissTeamFields): number {
  return row.autoExpand === true ? (row.displayTeamId ?? row.teamId) : row.teamId;
}

/** 展示队 id、名称与队徽；名称/队徽为空时回退受伤时快照。 */
export function displayTeamOf(row: InjuryTeamFields): DisplayTeam {
  const id = displayTeamIdOf(row);
  if (row.seasonEndTeamId != null) {
    return {
      id,
      name: row.seasonEndTeamName || row.teamName,
      logoUrl: row.seasonEndTeamLogoUrl ?? row.teamLogoUrl,
    };
  }
  if (row.currentTeamId != null) {
    return {
      id,
      name: row.currentTeamName || row.teamName,
      logoUrl: row.currentTeamLogoUrl ?? row.teamLogoUrl,
    };
  }
  return { id, name: row.teamName, logoUrl: row.teamLogoUrl };
}
