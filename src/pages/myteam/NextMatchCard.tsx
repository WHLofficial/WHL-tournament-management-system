// 下一场卡：双方队徽/比分/状态/赛事行、缺阵 chips、最近交手与阵容 CTA。
import { useNavigate } from "react-router";
import { TeamLogo } from "../../components/TeamLogo";
import { kickoffText } from "../../lib/kickoff";
import type { CoachStatusResp, H2HDTO } from "../../../shared/types";
import {
  absenceCounts,
  matchWalkoverText,
  matchupCountOf,
  meetingsOf,
  stageText,
  type Season,
} from "./pure";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** chips 点击：滚到缺阵表并把焦点移到标题（tabIndex=-1），键盘/读屏也能落位。 */
export function jumpToAbsences(): void {
  const panel = document.getElementById("absence-panel");
  panel?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  document.getElementById("absence-panel-title")?.focus({ preventScroll: true });
}

export function NextMatchCard({
  season,
  seasonErr,
  status,
  statusErr,
  h2h,
}: {
  season: Season | null | undefined;
  seasonErr: string | null;
  status: CoachStatusResp | undefined;
  statusErr: string | null;
  h2h: H2HDTO | null;
}) {
  const navigate = useNavigate();

  if (seasonErr) {
    return (
      <section className="card mt-card mt-next" aria-labelledby="mt-next-title">
        <div className="mt-card-head">
          <h3 id="mt-next-title">下一场</h3>
        </div>
        <p className="warn-msg">赛程暂时不可用</p>
      </section>
    );
  }

  if (season === undefined) {
    return (
      <section className="card mt-card mt-next" aria-labelledby="mt-next-title">
        <div className="mt-card-head">
          <h3 id="mt-next-title">下一场</h3>
        </div>
        <p className="muted">加载中…</p>
      </section>
    );
  }

  const match = season?.nextMatch ?? null;
  if (!season || !match) {
    return (
      <section className="card mt-card mt-next" aria-labelledby="mt-next-title">
        <div className="mt-card-head">
          <h3 id="mt-next-title">下一场</h3>
        </div>
        <div className="mt-empty">
          <strong>赛程未定</strong>
          <p className="muted">
            赛季已结束，或下一轮还没生成。等赛程发布后，这里会显示对手、开球时间和排阵状态。
          </p>
        </div>
        <div className="mt-next-foot">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => navigate("/my-team?view=schedule")}
          >
            查看完整赛程
          </button>
        </div>
      </section>
    );
  }

  const opponent = match.opponent;
  const meHome = match.side === "home";
  const home = meHome
    ? { name: season.team.name, logoUrl: season.team.logoUrl, me: true }
    : { name: opponent?.name ?? "对手待定", logoUrl: opponent?.logoUrl ?? null, me: false };
  const away = meHome
    ? { name: opponent?.name ?? "对手待定", logoUrl: opponent?.logoUrl ?? null, me: false }
    : { name: season.team.name, logoUrl: season.team.logoUrl, me: true };

  const kickoff = kickoffText(match.kickoffWeek, match.kickoffDay, match.kickoffTime);
  const homeScore = meHome ? match.scoreFor : match.scoreAgainst;
  const awayScore = meHome ? match.scoreAgainst : match.scoreFor;
  const homePen = meHome ? match.penFor : match.penAgainst;
  const awayPen = meHome ? match.penAgainst : match.penFor;
  const hasScore = homeScore != null && awayScore != null;
  const isLive = match.status === "live";
  const isFinished = match.status === "finished";
  const walkover = isFinished ? matchWalkoverText(match) : null;

  const stage = stageText(match.stageName, season.stageLabel, match.stageKind);
  const legText = match.leg != null ? ` · 第 ${match.leg} 回合` : "";
  const eventLine = `${season.tournamentName} · ${stage} · 第 ${match.round} 轮${legText}`;

  const counts = status && !statusErr
    ? absenceCounts(status.injuries, status.players)
    : { injury: 0, suspension: 0 };
  const matchup =
    opponent != null ? matchupCountOf(season.matches, opponent.teamId, match.id) : 1;
  const h2hRows = h2h ? meetingsOf(h2h, season.team.id) : [];

  let ctaText = match.lineupSubmitted ? "修改阵容" : "排阵容";
  let ctaDisabled = false;
  let ctaTitle: string | undefined;
  if (match.status !== "pending") {
    ctaDisabled = true;
    ctaText = match.status === "live" ? "已开赛" : "已结束";
    ctaTitle = "比赛已开始，无法再提交阵容";
  } else if (match.proxyGranted) {
    ctaDisabled = true;
    ctaText = "已授权代打";
    ctaTitle = "本场已授权他人代打，无法提交阵容";
  }

  return (
    <section className="card mt-card mt-next" aria-labelledby="mt-next-title">
      <div className="mt-card-head">
        <h3 id="mt-next-title">下一场</h3>
        <span className="muted">{kickoff ?? "时间待定"}</span>
      </div>

      <p className="mt-next-meta">{eventLine}</p>

      <div className="mt-next-teams">
        <div className={`mt-side${home.me ? " mt-me" : ""}`}>
          <TeamLogo name={home.name} url={home.logoUrl} size={48} />
          <span className="mt-side-text">
            <span className="mt-side-name" title={home.name}>{home.name}</span>
            <span className="mt-side-role">主队</span>
          </span>
        </div>

        <div className="mt-next-mid">
          {hasScore && (isLive || isFinished) ? (
            <span className="mt-next-score">{`${homeScore} – ${awayScore}`}</span>
          ) : isFinished ? (
            <span className="mt-next-score">—</span>
          ) : (
            <span className="mt-next-score mt-next-vs">{match.kickoffTime ?? "VS"}</span>
          )}
          <span className={`mt-next-state${isLive ? " live" : ""}`}>
            {isLive ? "进行中" : isFinished ? "已结束" : ""}
          </span>
          {isFinished && homePen != null && awayPen != null && (
            <span className="mt-next-pen">{`(点球 ${homePen}–${awayPen})`}</span>
          )}
          {walkover && <span className="mt-next-walkover">{walkover}</span>}
        </div>

        <div className={`mt-side mt-side-away${away.me ? " mt-me" : ""}`}>
          <TeamLogo name={away.name} url={away.logoUrl} size={48} />
          <span className="mt-side-text">
            <span className="mt-side-name" title={away.name}>{away.name}</span>
            <span className="mt-side-role">客队</span>
          </span>
        </div>
      </div>

      {(counts.injury > 0 || counts.suspension > 0 || matchup >= 2) && (
        <div className="mt-chip-row">
          {counts.injury > 0 && (
            <button
              type="button"
              className="mt-chip"
              aria-label={`伤停 ${counts.injury} 人，跳转到缺阵表`}
              onClick={jumpToAbsences}
            >
              伤停 {counts.injury}
            </button>
          )}
          {counts.suspension > 0 && (
            <button
              type="button"
              className="mt-chip"
              aria-label={`停赛 ${counts.suspension} 人，跳转到缺阵表`}
              onClick={jumpToAbsences}
            >
              停赛 {counts.suspension}
            </button>
          )}
          {matchup >= 2 && (
            <span className="mt-chip mt-chip-static">本赛季第 {matchup} 次交手</span>
          )}
        </div>
      )}

      {h2hRows.length > 0 && (
        <div className="mt-h2h">
          <h4>最近交手</h4>
          <ul>
            {h2hRows.map((row) => (
              <li key={row.matchId}>
                {row.walkoverLabel === "双弃权" ? (
                  <span className="mt-res-empty" aria-hidden="true" />
                ) : (
                  <span className={`mt-res mt-res-${row.result.toLowerCase()}`}>{row.result}</span>
                )}
                <TeamLogo name={row.meName} url={row.meLogoUrl} size={18} />
                <span className="mt-h2h-score">{row.scoreLabel}</span>
                <TeamLogo name={row.oppName} url={row.oppLogoUrl} size={18} />
                <span className="mt-h2h-meta" title={row.metaLabel}>
                  {row.metaLabel}
                  {row.dateLabel ? ` · ${row.dateLabel}` : ""}
                </span>
                {row.penLabel && <span className="mt-h2h-meta">{row.penLabel}</span>}
                {row.walkoverLabel && <span className="mt-h2h-meta">{row.walkoverLabel}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-next-foot">
        <button
          type="button"
          className="btn"
          disabled={ctaDisabled}
          title={ctaTitle}
          onClick={() => navigate(`/tactics?mid=${match.id}`)}
        >
          {ctaText}
        </button>
      </div>
    </section>
  );
}
