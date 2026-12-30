// 我的球队：教练视角 B/C 工作台。B 为默认总览，?view=schedule 为完整赛程。
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api } from "../api";
import { useAuth } from "../auth";
import { TeamLogo } from "../components/TeamLogo";
import { useMyTeamData } from "./myteam/useMyTeamData";
import { NextMatchCard } from "./myteam/NextMatchCard";
import { AbsencePanel } from "./myteam/AbsencePanel";
import { SeasonRail } from "./myteam/SeasonRail";
import { RosterTable } from "./myteam/RosterTable";
import { ScheduleView } from "./myteam/ScheduleView";
import { stageText } from "./myteam/pure";

export default function MyTeam() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [sp] = useSearchParams();
  const data = useMyTeamData();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [bindErr, setBindErr] = useState<string | null>(null);

  async function bind(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setBindErr(null);
    try {
      await api("/api/coach/bind", { method: "POST", body: { code } });
      setCode("");
      data.reload();
    } catch (ex) {
      setBindErr(ex instanceof Error ? ex.message : "绑定失败");
    } finally {
      setBusy(false);
    }
  }

  if (data.team === undefined) {
    return (
      <main id="main-content" tabIndex={-1} className="container mt-page">
        <p className="muted">加载中…</p>
      </main>
    );
  }

  if (data.teamErr) {
    return (
      <main id="main-content" tabIndex={-1} className="container mt-page">
        <div className="card">
          <h2 className="mt-error-title">球队信息加载失败</h2>
          <p className="error-msg" role="alert">{data.teamErr}</p>
          <p className="muted">这不代表你没有球队，请重试。</p>
          <button type="button" className="btn" onClick={data.reload}>
            重试
          </button>
        </div>
      </main>
    );
  }

  if (data.team === null) {
    return (
      <main id="main-content" tabIndex={-1} className="container mt-page">
        <div className="page-head">
          <h1 className="mt-h1">我的球队</h1>
        </div>
        {user?.locked ? (
          <div className="card">
            <h2 className="mt-state-title">观众账号</h2>
            <p className="muted">
              你的账号是观众号，暂时不能绑定球队。请联系管理员解锁，解锁后凭球队认证码绑队。
            </p>
          </div>
        ) : (
          <div className="card">
            <h2 className="mt-state-title">绑定球队</h2>
            <p className="muted">
              还没加入球队。找管理员要一个 8 位认证码，在下面输入就能绑定。
            </p>
            <form onSubmit={bind} className="inline-form">
              <input aria-label="球队认证码"
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="认证码"
                maxLength={8}
                style={{ letterSpacing: "0.2em", textTransform: "uppercase" }}
              />
              <button className="btn btn-primary" disabled={busy || code.length !== 8}>
                绑定
              </button>
            </form>
            {bindErr && <p className="error-msg" role="alert">{bindErr}</p>}
          </div>
        )}
      </main>
    );
  }

  if (sp.get("view") === "schedule") {
    return (
      <ScheduleView
        season={data.season}
        seasonErr={data.seasonErr}
        teamErr={data.teamErr}
        onBack={() => navigate("/my-team")}
      />
    );
  }

  const team = data.team;
  const season = data.season;
  let seasonText = "尚未参加已发布赛事";
  if (data.seasonErr) seasonText = "赛季数据暂不可用";
  else if (season === undefined) seasonText = "赛季数据加载中…";
  else if (season)
    seasonText = `${season.tournamentName} · ${stageText(season.stageName, season.stageLabel, season.stageKind)}`;
  const subtitle = `${seasonText} · 教练 ${user?.name ?? "—"} · ${team.players.length} 名球员`;

  return (
    <main id="main-content" tabIndex={-1} className="container mt-page">
      <header className="mt-page-head">
        <div className="mt-page-head-main">
          <p className="mt-kicker">我的球队</p>
          <h1 className="mt-h1">
            <TeamLogo name={team.name} url={team.logoUrl} size={40} />
            <span>{team.name}</span>
          </h1>
          <p className="muted mt-sub">{subtitle}</p>
        </div>
        <Link className="mt-link" to="/tactics">
          去战术板
        </Link>
      </header>

      <div className="mt-layout">
        <div className="mt-area-next">
          <NextMatchCard
            season={season}
            seasonErr={data.seasonErr}
            status={data.status}
            statusErr={data.statusErr}
            h2h={data.h2h}
          />
        </div>

        <div className="mt-area-absence">
          <AbsencePanel
            status={data.status}
            statusErr={data.statusErr}
            nextMatchId={season?.nextMatch?.id ?? null}
            nextTournamentId={season?.tournamentId ?? null}
          />
        </div>

        <div className="mt-area-rail">
          <SeasonRail
            season={season}
            seasonErr={data.seasonErr}
            onSchedule={() => navigate("/my-team?view=schedule")}
          />
        </div>

        <div className="mt-area-roster">
          <RosterTable
            players={team.players}
            status={data.status}
            statusErr={data.statusErr}
            playerStats={data.playerStats}
            playerStatsErr={data.playerStatsErr}
          />
        </div>
      </div>
    </main>
  );
}
