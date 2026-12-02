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
  stageLabelOf,
  stageRoundLabel,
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

type TeamRecord = { won: number; drawn: number; lost: number };

function TeamBlock({
  name,
  logoUrl,
  role,
  record,
  me,
  away,
}: {
  name: string;
  logoUrl: string | null;
  role: "主" | "客";
  record: TeamRecord | null;
  me: boolean;
  away: boolean;
}) {
  const longRecord = record ? `${record.won} 胜 ${record.drawn} 平 ${record.lost} 负` : null;
  const shortRecord = record ? `${record.won}-${record.drawn}-${record.lost}` : null;
  return (
    <div className={`mt-side${me ? " mt-me" : ""}${away ? " mt-side-away" : ""}`}>
      <TeamLogo name={name} url={logoUrl} size={48} />
      <span className="mt-side-text">
        <span className="mt-side-name" title={name} aria-label={name}>
          {name}
        </span>
        <span className="mt-side-sub">
          <span className="mt-side-role">{role}</span>
          {longRecord && shortRecord && (
            <span className="mt-record" title={longRecord}>
              <span className="mt-record-long">{longRecord}</span>
              <span className="mt-record-short">{shortRecord}</span>
            </span>
          )}
        </span>
      </span>
    </div>
  );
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
  const ownRecord: TeamRecord = {
    won: season.summary.won,
    drawn: season.summary.drawn,
    lost: season.summary.lost,
  };
  const opponentRecord = match.opponentRecord ?? null;
  const home = meHome
    ? { name: season.team.name, logoUrl: season.team.logoUrl, me: true, record: ownRecord }
    : { name: opponent?.name ?? "对手待定", logoUrl: opponent?.logoUrl ?? null, me: false, record: opponentRecord };
  const away = meHome
    ? { name: opponent?.name ?? "对手待定", logoUrl: opponent?.logoUrl ?? null, me: false, record: opponentRecord }
    : { name: season.team.name, logoUrl: season.team.logoUrl, me: true, record: ownRecord };

  const kickoff = kickoffText(match.kickoffWeek, match.kickoffDay, match.kickoffTime);
  const homeScore = meHome ? match.scoreFor : match.scoreAgainst;
  const awayScore = meHome ? match.scoreAgainst : match.scoreFor;
  const homePen = meHome ? match.penFor : match.penAgainst;
  const awayPen = meHome ? match.penAgainst : match.penFor;
  const hasScore = homeScore != null && awayScore != null;
  const isLive = match.status === "live";
  const isFinished = match.status === "finished";
  const walkover = isFinished ? matchWalkoverText(match) : null;

  const stageFallback =
    match.tournamentId === season.tournamentId ? season.stageLabel : stageLabelOf(match.stageKind);
  const stageLine = stageRoundLabel(
    match.stageName,
    stageFallback,
    match.stageKind,
    match.round,
    match.leg,
  );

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
      <h3 id="mt-next-title" className="mt-sr-only">下一场</h3>
      <div className="mt-next-head">
        <div className="mt-next-head-main">
          <p className="mt-next-eyebrow">下一场 · {season.tournamentName}</p>
          <p className="mt-next-stage">{stageLine}</p>
        </div>
        <span className={`mt-lineup-state${match.lineupSubmitted ? "" : " is-pending"}`}>
          {match.lineupSubmitted ? "阵容已提交 11/11" : "阵容未提交"}
        </span>
      </div>

      <div className="mt-next-kickoff" role="group" aria-label="开球时间">
        <span>{kickoff ?? "时间待定"}</span>
      </div>

      <div className="mt-next-teams">
        <TeamBlock
          name={home.name}
          logoUrl={home.logoUrl}
          role="主"
          record={home.record}
          me={home.me}
          away={false}
        />

        <div className="mt-next-mid">
          {hasScore && (isLive || isFinished) ? (
            <span className="mt-next-score">{`${homeScore} – ${awayScore}`}</span>
          ) : isFinished ? (
            <span className="mt-next-score">—</span>
          ) : (
            <span className="mt-next-vs">VS</span>
          )}
          <span className={`mt-next-state${isLive ? " live" : ""}`}>
            {isLive ? "进行中" : isFinished ? "已结束" : ""}
          </span>
          {isFinished && homePen != null && awayPen != null && (
            <span className="mt-next-pen">{`(点球 ${homePen}–${awayPen})`}</span>
          )}
          {walkover && <span className="mt-next-walkover">{walkover}</span>}
        </div>

        <TeamBlock
          name={away.name}
          logoUrl={away.logoUrl}
          role="客"
          record={away.record}
          me={away.me}
          away
        />
      </div>

      {(counts.injury > 0 || counts.suspension > 0 || matchup >= 2) && (
        <div className="mt-chip-row">
          {counts.injury > 0 && (
            <button
              type="button"
              className="mt-chip mt-chip-warn"
              aria-label={`伤停 ${counts.injury} 人，跳转到缺阵表`}
              onClick={jumpToAbsences}
            >
              伤停 {counts.injury}
            </button>
          )}
          {counts.suspension > 0 && (
            <button
              type="button"
              className="mt-chip mt-chip-danger"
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
                <span className="mt-h2h-side">{row.side === "home" ? "主" : "客"}</span>
                <span className="mt-h2h-score">{row.scoreLabel}</span>
                <span className="mt-h2h-meta" title={row.metaLabel}>
                  {row.metaLabel}
                  {row.dateLabel ? ` · ${row.dateLabel}` : ""}
                  {row.penLabel ? ` ${row.penLabel}` : ""}
                  {row.walkoverLabel ? ` ${row.walkoverLabel}` : ""}
                </span>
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
