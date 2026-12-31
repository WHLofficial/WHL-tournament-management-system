// 右栏：赛季状态（排名/积分/四格）+ 最近五场/接下来五场 + 完整赛程入口。
import { lazy, Suspense, useMemo, useState } from "react";
import { Link } from "react-router";
import { RankTrendErrorBoundary } from "../../components/RankTrendErrorBoundary";
import {
  compactScoreText,
  matchPenText,
  matchWalkoverText,
  stageRoundLabel,
  stageText,
  type Season,
  type SeasonMatch,
} from "./pure";

// Recharts 体积大，按需拆包：只有渲染单队排名走势卡时才加载图表 chunk。
const RankTrendChart = lazy(() => import("../../components/RankTrendChart"));

// 懒加载占位：结构与真实单队卡片一致，绘图区 176px 与传给图表的 height 一致，替换时不跳动。
function SeasonRankTrendFallback() {
  return (
    <div
      className="rank-trend-card rank-trend-card--single mt-rank-trend rank-trend-lazy"
      aria-busy="true"
    >
      <div className="rank-trend-head">
        <h4 className="rank-trend-title">排名走势</h4>
      </div>
      <div className="rank-trend-lazy-plot" style={{ height: 176 }} />
      <div className="rank-trend-readout">加载中…</div>
    </div>
  );
}

// 图表 chunk 加载失败兜底：保持单队卡结构与 176px 绘图区高度，只在本卡内提示不可用。
function SeasonRankTrendErrorFallback() {
  return (
    <section
      className="rank-trend-card rank-trend-card--single mt-rank-trend rank-trend-error"
      aria-label="排名走势"
    >
      <div className="rank-trend-head">
        <h4 className="rank-trend-title">排名走势</h4>
      </div>
      <div
        className="rank-trend-lazy-plot rank-trend-lazy-plot--error"
        style={{ height: 176 }}
        role="status"
      >
        排名走势暂不可用
      </div>
      <div className="rank-trend-readout" />
    </section>
  );
}

type Tab = "recent" | "next";

function weekText(m: SeasonMatch): string {
  return m.kickoffWeek != null ? `第 ${m.kickoffWeek} 周` : "时间待定";
}

function opponentText(m: SeasonMatch, tournamentName: string, stageLabel: string): string {
  const name = m.opponent?.name ?? "对手待定";
  const stage = stageRoundLabel(m.stageName, stageLabel, m.stageKind, m.round, m.leg);
  return `vs ${name} · ${tournamentName} · ${stage}`;
}

export function SeasonRail({
  season,
  seasonErr,
  onSchedule,
}: {
  season: Season | null | undefined;
  seasonErr: string | null;
  onSchedule: () => void;
}) {
  const [tab, setTab] = useState<Tab>("recent");

  let rankLabel: string | null = null;
  let rankMain: string | null = null;
  let rankSup: string | null = null;
  if (season) {
    rankLabel = season.summary.rankLabel;
    const parsed = rankLabel?.match(/^(\d+)(.*)$/);
    if (parsed) {
      rankMain = parsed[1];
      rankSup = parsed[2] || null;
    }
  }

  const recentMatches = season?.allRecentMatches?.length
    ? season.allRecentMatches
    : season?.recentMatches ?? [];
  const nextMatches = season?.allNextMatches?.length
    ? season.allNextMatches
    : season?.nextMatches ?? [];
  const matches = tab === "recent" ? recentMatches : nextMatches;
  const emptyText = tab === "recent" ? "还没有已完赛" : "没有待开比赛";
  // 稳定同一赛季/同一队的行引用，避免父组件重渲染时清掉图表的钉住/键盘状态。
  const rankTrendRows = useMemo(
    () =>
      season
        ? [
            {
              teamId: season.team.id,
              teamName: season.team.name,
              teamLogoUrl: season.team.logoUrl,
              rankTrend: season.summary.rankTrend,
            },
          ]
        : [],
    [season],
  );

  return (
    <div className="mt-rail">
      <section className="card mt-card mt-season" aria-labelledby="mt-season-title">
        <div className="mt-card-head">
          <h2 id="mt-season-title">赛季状态</h2>
          {season && (
            <div className="mt-season-links">
              <span className="muted">阶段榜</span>
              <Link
                className="mt-standings-link"
                to={`/t/${season.tournamentId}?tab=standings`}
                aria-label={`查看 ${season.tournamentName} 积分榜`}
              >
                积分榜
              </Link>
            </div>
          )}
        </div>

        {seasonErr ? (
          <p className="warn-msg">赛季数据暂时不可用</p>
        ) : season === undefined ? (
          <p className="muted">加载中…</p>
        ) : season === null ? (
          <div className="mt-empty">
            <strong>还没有赛季数据</strong>
            <p className="muted">参加已发布赛事后，这里会显示阶段排名与战绩。</p>
          </div>
        ) : (
          <>
            <div className="mt-rank">
              {rankMain != null ? (
                <span className="mt-rank-label">
                  <span className="mt-rank-num">{rankMain}</span>
                  {rankSup && <sup className="mt-rank-sup">{rankSup}</sup>}
                </span>
              ) : (
                <span className="mt-rank-num mt-rank-none">—</span>
              )}
              <span className="mt-rank-pts">
                {season.summary.points != null ? `${season.summary.points} 分` : "—"}
              </span>
            </div>
            {season.summary.rank == null && (
              <p className="muted mt-rank-hint">淘汰赛无阶段排名</p>
            )}
            <p className="mt-season-sub">
              {stageText(season.summary.stageName, season.stageLabel, season.stageKind)} · 已赛{" "}
              {season.summary.played} 轮
            </p>
            <div className="mt-stats4">
              <div className="mt-stat">
                <span className="mt-stat-label">战绩</span>
                <span className="mt-stat-value">
                  {`${season.summary.won}–${season.summary.drawn}–${season.summary.lost}`}
                </span>
              </div>
              <div className="mt-stat">
                <span className="mt-stat-label">净胜球</span>
                <span className="mt-stat-value">
                  {season.summary.goalDiff >= 0 ? `+${season.summary.goalDiff}` : season.summary.goalDiff}
                </span>
              </div>
              <div className="mt-stat">
                <span className="mt-stat-label">进球</span>
                <span className="mt-stat-value">{season.summary.goalsFor}</span>
              </div>
              <div className="mt-stat">
                <span className="mt-stat-label">失球</span>
                <span className="mt-stat-value">{season.summary.goalsAgainst}</span>
              </div>
            </div>
          </>
        )}
      </section>

      {season && !seasonErr && season.summary.rank != null && (
        <RankTrendErrorBoundary fallback={<SeasonRankTrendErrorFallback />}>
          <Suspense fallback={<SeasonRankTrendFallback />}>
            <RankTrendChart
              className="mt-rank-trend"
              rows={rankTrendRows}
              mode="single"
              title="排名走势"
              height={176}
              rankDomainMax={season.summary.rankDomainMax}
              rankTrendOverall={season.summary.rankTrendOverall}
            />
          </Suspense>
        </RankTrendErrorBoundary>
      )}

      <section className="card mt-card mt-form" aria-labelledby="mt-form-title">
        <div className="mt-card-head">
          <h2 id="mt-form-title">最近五场</h2>
          <button type="button" className="btn btn-ghost mt-schedule-btn" onClick={onSchedule}>
            完整赛程
          </button>
        </div>

        <div className="seg-control mt-seg" role="group" aria-label="比赛列表切换">
          <button
            type="button"
            className={`seg-btn${tab === "recent" ? " active" : ""}`}
            aria-pressed={tab === "recent"}
            onClick={() => setTab("recent")}
          >
            最近五场
          </button>
          <button
            type="button"
            className={`seg-btn${tab === "next" ? " active" : ""}`}
            aria-pressed={tab === "next"}
            onClick={() => setTab("next")}
          >
            接下来五场
          </button>
        </div>

        {seasonErr ? (
          <p className="muted">赛程暂时不可用</p>
        ) : matches.length === 0 ? (
          <p className="mt-form-empty muted">{emptyText}</p>
        ) : (
          <ul className="mt-form-list">
            {matches.map((m) => {
              const pen = tab === "recent" ? matchPenText(m) : null;
              const walkover = tab === "recent" ? matchWalkoverText(m) : null;
              const stageFallback =
                m.tournamentId === season?.tournamentId ? season?.stageLabel ?? "" : "";
              const opponent = opponentText(m, m.tournamentName, stageFallback);
              return (
                <li className="mt-form-row" key={m.id}>
                  {tab === "recent" ? (
                    m.result ? (
                      <span className={`mt-res mt-res-${m.result.toLowerCase()}`}>{m.result}</span>
                    ) : (
                      <span className="mt-res-empty" aria-hidden="true" />
                    )
                  ) : (
                    <span className="mt-form-dot" aria-hidden="true">
                      ·
                    </span>
                  )}
                  <span className="mt-form-score">
                    {tab === "recent" ? compactScoreText(m) : "—"}
                    {pen && <span className="mt-form-note">{pen}</span>}
                    {walkover && <span className="mt-form-note">{walkover}</span>}
                  </span>
                  <span className="mt-form-opp" title={opponent}>
                    {opponent}
                  </span>
                  <span className="mt-form-week">{weekText(m)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
