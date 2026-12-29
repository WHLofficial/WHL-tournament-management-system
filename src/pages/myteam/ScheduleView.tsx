// C 页（?view=schedule）：摘要四格 + 筛选 + 两列赛程卡；进入时滚到下一场并高亮。
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { TeamLogo } from "../../components/TeamLogo";
import {
  matchPenText,
  matchScoreText,
  matchWalkoverText,
  scheduleFilter,
  sortMatches,
  stageLabelOf,
  stageRoundLabel,
  type ScheduleFilter,
  type Season,
  type SeasonMatch,
} from "./pure";

const FILTERS: { key: ScheduleFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "home", label: "主场" },
  { key: "away", label: "客场" },
  { key: "upcoming", label: "未踢" },
];

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function ScheduleView({
  season,
  seasonErr,
  teamErr,
  onBack,
}: {
  season: Season | null | undefined;
  seasonErr: string | null;
  teamErr: string | null;
  onBack: () => void;
}) {
  const [filter, setFilter] = useState<ScheduleFilter>("all");
  const cardRefs = useRef(new Map<number, HTMLElement>());
  const didScroll = useRef(false);

  const nextId = season?.nextMatch?.id ?? null;
  const sourceMatches = season?.allMatches?.length ? season.allMatches : season?.matches;
  const matches = useMemo(
    () => sortMatches(scheduleFilter(sourceMatches, filter)),
    [sourceMatches, filter],
  );

  useEffect(() => {
    if (didScroll.current || nextId == null) return;
    const el = cardRefs.current.get(nextId);
    if (!el) return;
    didScroll.current = true;
    el.scrollIntoView?.({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
  }, [nextId, matches]);

  const error = teamErr ?? seasonErr;

  return (
    <main id="main-content" tabIndex={-1} className="container mt-page">
      <header className="mt-c-head">
        <div>
          <p className="mt-kicker">本队赛程</p>
          <h1 className="mt-h1 mt-c-title">赛程与赛果</h1>
        </div>
        <button type="button" className="btn btn-ghost" onClick={onBack}>
          返回我的球队
        </button>
      </header>

      {error ? (
        <section className="card mt-card">
          <h2 className="mt-error-title">赛程暂时不可用</h2>
          <p className="error-msg" role="alert">{error}</p>
          <button type="button" className="btn btn-ghost" onClick={onBack}>
            返回我的球队
          </button>
        </section>
      ) : season === undefined ? (
        <p className="muted">加载中…</p>
      ) : !season || !sourceMatches || sourceMatches.length === 0 ? (
        <section className="card mt-card">
          <div className="mt-empty">
            <strong>赛程还没生成</strong>
            <p className="muted">赛程生成后，这里会显示全部比赛与赛果。</p>
          </div>
        </section>
      ) : (
        <>
          <div className="mt-summary">
            <div className="mt-sum-cell">
              <span className="mt-sum-label">战绩</span>
              <span className="mt-sum-value">
                {`${season.summary.won}–${season.summary.drawn}–${season.summary.lost}`}
              </span>
            </div>
            <div className="mt-sum-cell">
              <span className="mt-sum-label">阶段排名</span>
              <span className="mt-sum-value mt-sum-rank">{season.summary.rankLabel ?? "—"}</span>
            </div>
            <div className="mt-sum-cell">
              <span className="mt-sum-label">进球</span>
              <span className="mt-sum-value">{season.summary.goalsFor}</span>
            </div>
            <div className="mt-sum-cell">
              <span className="mt-sum-label">失球</span>
              <span className="mt-sum-value">{season.summary.goalsAgainst}</span>
            </div>
          </div>
          {season.summary.rank == null && (
            <p className="muted mt-rank-hint">淘汰赛无阶段排名</p>
          )}

          <div className="mt-filters" role="group" aria-label="赛程筛选">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                className="mt-filter"
                aria-pressed={filter === f.key}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
              </button>
            ))}
          </div>

          {matches.length === 0 ? (
            <p className="muted mt-sched-empty">该筛选下没有比赛。</p>
          ) : (
            <div className="mt-sched-grid">
              {matches.map((m) => (
                <Link
                  key={m.id}
                  className="mt-sched-link"
                  to={`/t/${m.tournamentId}/match/${m.id}`}
                  aria-label={`查看 ${m.tournamentName} · ${m.opponent?.name ?? "比赛"} 详情`}
                  aria-current={m.id === nextId ? "page" : undefined}
                >
                  <MatchCard
                    match={m}
                    season={season}
                    isNext={m.id === nextId}
                    refCb={(el) => {
                      if (el) cardRefs.current.set(m.id, el);
                      else cardRefs.current.delete(m.id);
                    }}
                  />
                </Link>
              ))}
            </div>
          )}
        </>
      )}
    </main>
  );
}

function MatchCard({
  match,
  season,
  isNext,
  refCb,
}: {
  match: SeasonMatch;
  season: Season;
  isNext: boolean;
  refCb: (el: HTMLElement | null) => void;
}) {
  const finished = match.status === "finished";
  const live = match.status === "live";
  const pen = finished ? matchPenText(match) : null;
  const walkover = finished ? matchWalkoverText(match) : null;
  const showResult = finished && match.result != null && match.walkoverSide !== "both";
  const pendingNote =
    match.status === "pending"
      ? match.kickoffWeek == null && match.kickoffDay == null && !match.kickoffTime
        ? "时间待定"
        : "未踢"
      : null;

  return (
    <article
      id={`mt-match-${match.id}`}
      ref={refCb}
      className={`mt-sched-card${isNext ? " mt-current" : ""}`}
    >
      <div className="mt-sched-top">
        <div>
          <span className="mt-sched-week">
            {match.kickoffWeek != null ? `第 ${match.kickoffWeek} 周` : "时间待定"}
          </span>
          {match.kickoffTime && <span className="mt-sched-round">{match.kickoffTime}</span>}
        </div>
        <div className="mt-sched-stage">
          {match.tournamentName} ·{" "}
          {stageRoundLabel(
            match.stageName,
            match.tournamentId === season.tournamentId
              ? season.stageLabel
              : stageLabelOf(match.stageKind),
            match.stageKind,
            match.round,
            match.leg,
          )}
          <span className="mt-sched-side">{match.side === "home" ? "主" : "客"}</span>
        </div>
      </div>

      {match.isBye ? (
        <div className="mt-sched-bye">轮空</div>
      ) : (
        <>
          <div className="mt-sched-mid">
            {match.opponent ? (
              <>
                <TeamLogo
                  name={match.opponent.name}
                  url={match.opponent.logoUrl}
                  size={24}
                />
                <span className="mt-sched-opp" title={match.opponent.name}>
                  {match.opponent.name}
                </span>
              </>
            ) : (
              <span className="muted">对手待定</span>
            )}
          </div>

          <div className="mt-sched-bottom">
            <span className="mt-sched-score">
              {finished || live ? matchScoreText(match) : "—"}
            </span>
            <span className="mt-sched-notes">
              {live && <span className="mt-live-note">进行中</span>}
              {pendingNote && <span className="muted">{pendingNote}</span>}
              {pen && <span className="mt-sched-note">{pen}</span>}
              {walkover && <span className="mt-sched-note">{walkover}</span>}
              {showResult && (
                <span className={`mt-res mt-res-${match.result!.toLowerCase()}`}>
                  {match.result}
                </span>
              )}
            </span>
          </div>
        </>
      )}
    </article>
  );
}
