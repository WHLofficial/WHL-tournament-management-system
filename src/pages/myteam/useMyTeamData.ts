// 我的球队数据加载：先取 team；绑定成功后再并行取 season/status/player-stats，
// 各自失败隔离。未绑队/team 失败时不发另外三份请求。
// H2H 依赖 nextMatch，最后单独请求。B/C 共用同一份数据，进入 C 不重复请求。
import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import type {
  CoachMeSeasonResp,
  CoachPlayerStatsResp,
  CoachStatusResp,
  H2HDTO,
  MyTeamDTO,
} from "../../../shared/types";
import type { Season } from "./pure";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : "加载失败";
}

export interface MyTeamData {
  /** undefined=加载中；null=未绑定（或拉取失败，见 teamErr） */
  team: MyTeamDTO | null | undefined;
  teamErr: string | null;
  /** undefined=加载中；null=没有已发布赛事 */
  season: Season | null | undefined;
  seasonErr: string | null;
  status: CoachStatusResp | undefined;
  statusErr: string | null;
  playerStats: CoachPlayerStatsResp | undefined;
  playerStatsErr: string | null;
  h2h: H2HDTO | null;
  reload: () => void;
}

export function useMyTeamData(): MyTeamData {
  const [nonce, setNonce] = useState(0);
  const [team, setTeam] = useState<MyTeamDTO | null | undefined>(undefined);
  const [teamErr, setTeamErr] = useState<string | null>(null);
  const [season, setSeason] = useState<Season | null | undefined>(undefined);
  const [seasonErr, setSeasonErr] = useState<string | null>(null);
  const [status, setStatus] = useState<CoachStatusResp | undefined>(undefined);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const [playerStats, setPlayerStats] = useState<CoachPlayerStatsResp | undefined>(undefined);
  const [playerStatsErr, setPlayerStatsErr] = useState<string | null>(null);
  const [h2h, setH2h] = useState<H2HDTO | null>(null);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let dead = false;
    setTeam(undefined);
    setTeamErr(null);
    setSeason(undefined);
    setSeasonErr(null);
    setStatus(undefined);
    setStatusErr(null);
    setPlayerStats(undefined);
    setPlayerStatsErr(null);
    setH2h(null);

    // 先取 team：未绑队/请求失败时 season/status/player-stats 一律不发，
    // 避免绑定卡背后还打三份注定无用的请求。绑定成功后再并行取另外三份。
    const clearBoundData = () => {
      setSeason(null);
      setSeasonErr(null);
      setStatus(undefined);
      setStatusErr(null);
      setPlayerStats(undefined);
      setPlayerStatsErr(null);
    };

    async function load() {
      let nextTeam: MyTeamDTO | null;
      try {
        const d = await api<{ team: MyTeamDTO | null }>("/api/coach/me/team");
        if (dead) return;
        nextTeam = d.team;
        setTeam(nextTeam);
      } catch (e: unknown) {
        if (dead) return;
        setTeam(null);
        setTeamErr(errText(e));
        clearBoundData();
        return;
      }

      if (!nextTeam) {
        // 未绑队：没有可展示的赛季/伤停数据；C 页落到「赛程还没生成」。
        clearBoundData();
        return;
      }

      const seasonP = api<CoachMeSeasonResp>("/api/coach/me/season");
      const statusP = api<CoachStatusResp>("/api/coach/me/status");
      const statsP = api<CoachPlayerStatsResp>("/api/coach/me/player-stats");

      seasonP
        .then((r) => {
          if (!dead) setSeason(r.season);
        })
        .catch((e: unknown) => {
          if (!dead) setSeasonErr(errText(e));
        });

      statusP
        .then((r) => {
          if (!dead) setStatus(r);
        })
        .catch((e: unknown) => {
          if (!dead) setStatusErr(errText(e));
        });

      statsP
        .then((r) => {
          if (!dead) setPlayerStats(r);
        })
        .catch((e: unknown) => {
          if (!dead) setPlayerStatsErr(errText(e));
        });
    }

    void load();

    return () => {
      dead = true;
    };
  }, [nonce]);

  const nextMatchId = season?.nextMatch?.id ?? null;
  const tournamentId = season?.tournamentId ?? null;
  const hasOpponent = Boolean(season?.nextMatch?.opponent);

  useEffect(() => {
    setH2h(null);
    if (nextMatchId == null || tournamentId == null || !hasOpponent) return;
    let dead = false;
    api<H2HDTO>(`/api/public/tournaments/${tournamentId}/matches/${nextMatchId}/h2h`)
      .then((d) => {
        // 失败/空数据静默隐藏：只有真有交手记录才渲染。
        if (!dead && d.overall && d.meetings.length > 0) setH2h(d);
      })
      .catch(() => {
        /* 静默：H2H 是增强信息，不影响主流程 */
      });
    return () => {
      dead = true;
    };
  }, [nextMatchId, tournamentId, hasOpponent]);

  return {
    team,
    teamErr,
    season,
    seasonErr,
    status,
    statusErr,
    playerStats,
    playerStatsErr,
    h2h,
    reload,
  };
}
