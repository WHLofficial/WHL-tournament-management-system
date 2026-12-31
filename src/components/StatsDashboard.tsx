import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { withReadModelRetry } from "../lib/retry";
import { RankTrendErrorBoundary } from "./RankTrendErrorBoundary";
import type { StageStandingDTO, StandingRowDTO } from "../../shared/types";

// Recharts 体积大，按需拆包：只有渲染排名走势区块时才加载图表 chunk。
const RankTrendChart = lazy(() => import("./RankTrendChart"));

// 懒加载占位：结构与真实多队卡片一致，绘图区 236px 与 RankTrendChart 默认高度相同，替换时不跳动。
function RankTrendFallback() {
  return (
    <div className="rank-trend-card rank-trend-lazy" aria-busy="true">
      <div className="rank-trend-head">
        <h4 className="rank-trend-title">排名走势</h4>
      </div>
      <p className="rank-trend-sub">名次越靠上越好 · 浅色线为其他球队</p>
      <div className="rank-trend-lazy-plot" style={{ height: 236 }} />
      <div className="rank-trend-readout">加载中…</div>
    </div>
  );
}

// 图表 chunk 加载失败兜底：保持卡片结构与 236px 绘图区高度，只在本卡内提示不可用。
function RankTrendErrorFallback() {
  return (
    <section className="rank-trend-card rank-trend-error" aria-label="排名走势">
      <div className="rank-trend-head">
        <h4 className="rank-trend-title">排名走势</h4>
      </div>
      <p className="rank-trend-sub">名次越靠上越好 · 浅色线为其他球队</p>
      <div
        className="rank-trend-lazy-plot rank-trend-lazy-plot--error"
        style={{ height: 236 }}
        role="status"
      >
        排名走势暂不可用
      </div>
      <div className="rank-trend-readout" />
    </section>
  );
}

interface MatchHighlight {
  matchId: number;
  homeName: string;
  awayName: string;
  scoreHome: number;
  scoreAway: number;
  stageName: string;
  round: number;
}

interface StatsData {
  progress: { total: number; finished: number; live: number; pending: number };
  goals: { total: number; avg: number; penScored: number; penMissed: number };
  cards: { yellows: number; reds: number };
  biggestMargin: (MatchHighlight & { margin: number }) | null;
  injuryMatch: (Omit<MatchHighlight, "scoreHome" | "scoreAway"> & {
    scoreHome: number | null;
    scoreAway: number | null;
    count: number;
  }) | null;
  fun: {
    topTeam: { teamId: number; teamName: string; total: number; avg: number } | null;
    bestDefense: { teamId: number; teamName: string; total: number; avg: number } | null;
    maxMatchGoals: { matchId: number; homeName: string; awayName: string; total: number } | null;
    ownGoals: number;
  };
  topMatches: (MatchHighlight & { total: number })[];
  roundTrend: { label: string; goals: number }[];
}

function NumCard({ label, num }: { label: string; num: string | number }) {
  return (
    <div className="stat-card">
      <span className="num">{num}</span>
      <span className="label">{label}</span>
    </div>
  );
}

// 单赛事数据仪表盘：概览 + 趣味卡 + 最大分差 + 进球大战 + 轮次趋势（口径同积分榜：完赛）
interface StandingsResp {
  standings: StageStandingDTO[];
  rankZones?: unknown;
}

// 走势图可选分组：rows 来自积分榜；rankDomainMax/rankTrendOverall 由后端随组返回，缺省时图表走旧回退。
type TrendGroup = {
  key: string;
  label: string;
  rows: StandingRowDTO[];
  rankDomainMax?: number;
  rankTrendOverall?: boolean;
};

export function StatsDashboard({ tid, base }: { tid: number; base: string }) {
  const [data, setData] = useState<StatsData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [trendStandings, setTrendStandings] = useState<StageStandingDTO[] | null>(null);
  const [trendLoading, setTrendLoading] = useState(true);
  const [trendError, setTrendError] = useState<string | null>(null);
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);

  useEffect(() => {
    let on = true;
    // 数据仪表盘是读模型：公开页遇到 503 要跨一个 alarm 周期重试；admin 同组件复用，admin 不重试
    const req =
      base === "/api/public"
        ? withReadModelRetry(() => api<StatsData>(`${base}/tournaments/${tid}/stats`))
        : api<StatsData>(`${base}/tournaments/${tid}/stats`);
    req
      .then((d) => {
        if (on) setData(d);
      })
      .catch((e) => {
        if (on) setErr(e instanceof Error ? e.message : "加载失败");
      });
    return () => {
      on = false;
    };
  }, [tid, base]);

  // 排名走势独立拉取积分榜：失败只影响本区块，不阻塞/不拖垮原有统计区块。
  useEffect(() => {
    let on = true;
    setTrendLoading(true);
    setTrendError(null);
    setTrendStandings(null);
    const req =
      base === "/api/public"
        ? withReadModelRetry(() =>
            api<StandingsResp>(`${base}/tournaments/${tid}/standings`),
          )
        : api<StandingsResp>(`${base}/tournaments/${tid}/standings`);
    req
      .then((res) => {
        if (!on) return;
        setTrendStandings(Array.isArray(res?.standings) ? res.standings : []);
        setTrendLoading(false);
      })
      .catch((e) => {
        if (!on) return;
        setTrendError(e instanceof Error ? e.message : "加载失败");
        setTrendLoading(false);
      });
    return () => {
      on = false;
    };
  }, [tid, base]);

  const trendGroups = useMemo(() => {
    const groups: TrendGroup[] = [];
    for (const stage of trendStandings ?? []) {
      if (!stage.groups || stage.groups.length === 0) continue;
      const stageLabel = stage.name || (stage.kind === "group" ? "小组赛" : "联赛");
      for (const group of stage.groups) {
        if (!group.rows || group.rows.length === 0) continue;
        const label =
          stage.groups.length > 1 ? `${stageLabel} · ${group.name}` : stageLabel;
        groups.push({
          key: `${stage.stageId}:${group.groupId ?? 0}`,
          label,
          rows: group.rows,
          rankDomainMax: group.rankDomainMax,
          rankTrendOverall: group.rankTrendOverall,
        });
      }
    }
    return groups;
  }, [trendStandings]);

  const hasAnyTrend = useMemo(
    () =>
      trendGroups.some((group) =>
        group.rows.some((row) => (row.rankTrend?.length ?? 0) > 0),
      ),
    [trendGroups],
  );

  const defaultTrendGroup = useMemo(
    () =>
      trendGroups.find((group) =>
        group.rows.some((row) => (row.rankTrend?.length ?? 0) > 0),
      ) ??
      trendGroups[0] ??
      null,
    [trendGroups],
  );

  const selectedGroup =
    trendGroups.find((group) => group.key === selectedGroupKey) ?? defaultTrendGroup;

  useEffect(() => {
    if (
      selectedGroupKey !== null &&
      !trendGroups.some((group) => group.key === selectedGroupKey)
    ) {
      setSelectedGroupKey(null);
    }
  }, [trendGroups, selectedGroupKey]);

  const trendSection = (
    <section className="stats-rank-trend">
      <h3>排名走势</h3>
      {trendLoading ? (
        <p className="muted">加载中…</p>
      ) : trendError ? (
        <p className="stats-empty">排名走势暂不可用</p>
      ) : !hasAnyTrend || trendGroups.length === 0 ? (
        <p className="stats-empty">暂无排名走势（首轮全部结束后生成）</p>
      ) : (
        <>
          {trendGroups.length > 1 && (
            <select
              className="rank-trend-group-select"
              aria-label="选择阶段或小组"
              value={selectedGroup?.key ?? ""}
              onChange={(e) => setSelectedGroupKey(e.target.value)}
            >
              {trendGroups.map((group) => (
                <option key={group.key} value={group.key}>
                  {group.label}
                </option>
              ))}
            </select>
          )}
          {selectedGroup && (
            <RankTrendErrorBoundary fallback={<RankTrendErrorFallback />}>
              <Suspense fallback={<RankTrendFallback />}>
                <RankTrendChart
                  rows={selectedGroup.rows}
                  rankDomainMax={selectedGroup.rankDomainMax}
                  rankTrendOverall={selectedGroup.rankTrendOverall}
                />
              </Suspense>
            </RankTrendErrorBoundary>
          )}
        </>
      )}
    </section>
  );

  if (err)
    return (
      <div className="stats-tab">
        <p className="error-msg" role="alert">{err}</p>
        {trendSection}
      </div>
    );
  if (!data) return <p className="muted">加载中…</p>;
  if (data.progress.total === 0)
    return <p className="muted">还没有排比赛，开始比赛后这里就是仪表盘。</p>;

  const { progress, goals, cards, fun } = data;
  const maxTrend = Math.max(1, ...data.roundTrend.map((r) => r.goals));

  return (
    <div className="stats-tab">
      <h3>概览</h3>
      <div className="stat-grid">
        <NumCard label="总场次" num={progress.total} />
        <NumCard label="已完赛" num={progress.finished} />
        <NumCard label="进行中" num={progress.live} />
        <NumCard label="未开打" num={progress.pending} />
      </div>
      <div className="stat-grid">
        <NumCard label="总进球 / 场均" num={`${goals.total} / ${goals.avg.toFixed(2)}`} />
        <NumCard
          label="点球（进/总）"
          num={`${goals.penScored} / ${goals.penScored + goals.penMissed}`}
        />
        <NumCard label="黄牌" num={cards.yellows} />
        <NumCard label="红牌" num={cards.reds} />
      </div>

      {trendSection}

      <h3>趣味数据</h3>
      <div className="stat-grid">
        <div className="stat-card">
          <span className="emoji">🔥</span>
          <span className="num">{fun.topTeam ? fun.topTeam.teamName : "—"}</span>
          <span className="label">
            火力最强{fun.topTeam ? ` · ${fun.topTeam.total} 球 · 场均 ${fun.topTeam.avg.toFixed(2)}` : "暂无"}
          </span>
        </div>
        <div className="stat-card">
          <span className="emoji">🛡️</span>
          <span className="num">{fun.bestDefense ? fun.bestDefense.teamName : "—"}</span>
          <span className="label">
            防守最好{fun.bestDefense ? ` · 失 ${fun.bestDefense.total} 球 · 场均 ${fun.bestDefense.avg.toFixed(2)}` : "暂无"}
          </span>
        </div>
        <div className="stat-card">
          <span className="emoji">⚡</span>
          <span className="num">{fun.maxMatchGoals ? `${fun.maxMatchGoals.total} 球` : "—"}</span>
          <span className="label">
            单场最高{fun.maxMatchGoals ? ` · ${fun.maxMatchGoals.homeName} vs ${fun.maxMatchGoals.awayName}` : "暂无"}
          </span>
        </div>
        <div className="stat-card">
          <span className="emoji">🙃</span>
          <span className="num">{fun.ownGoals}</span>
          <span className="label">乌龙球</span>
        </div>
      </div>

      {(data.biggestMargin || data.injuryMatch) && (
        <>
          <h3>对决之最</h3>
          <div className="stat-grid">
            {data.biggestMargin && (
              <div className="stat-card wide">
                <span className="num">
                  {data.biggestMargin.homeName} {data.biggestMargin.scoreHome}:{data.biggestMargin.scoreAway}{" "}
                  {data.biggestMargin.awayName}
                </span>
                <span className="label">
                  净胜 {data.biggestMargin.margin} 球 · {data.biggestMargin.stageName} 第
                  {data.biggestMargin.round}轮
                </span>
              </div>
            )}
            {data.injuryMatch && (
              <div className="stat-card wide">
                <span className="num">
                  {data.injuryMatch.scoreHome === null || data.injuryMatch.scoreAway === null
                    ? `${data.injuryMatch.homeName} vs ${data.injuryMatch.awayName}`
                    : `${data.injuryMatch.homeName} ${data.injuryMatch.scoreHome}:${data.injuryMatch.scoreAway} ${data.injuryMatch.awayName}`}
                </span>
                <span className="label">
                  ⚔️ 刺刀见红 · 伤 {data.injuryMatch.count} 人次 · {data.injuryMatch.stageName} 第
                  {data.injuryMatch.round}轮
                </span>
              </div>
            )}
          </div>
        </>
      )}

      {data.topMatches.length > 0 && (
        <>
          <h3>进球大战 Top5</h3>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">对阵</th>
                <th scope="col">比分</th>
                <th scope="col">进球</th>
                <th scope="col">轮次</th>
              </tr>
            </thead>
            <tbody>
              {data.topMatches.map((m, i) => (
                <tr key={m.matchId}>
                  <td>{i + 1}</td>
                  <td>
                    {m.homeName} vs {m.awayName}
                  </td>
                  <td>
                    {m.scoreHome}:{m.scoreAway}
                  </td>
                  <td>{m.total}</td>
                  <td>
                    {m.stageName} 第{m.round}轮
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {data.roundTrend.length > 0 && (
        <>
          <h3>轮次趋势</h3>
          <div className="trend">
            {data.roundTrend.map((r) => (
              <div className="trend-row" key={r.label}>
                <span className="trend-label">{r.label}</span>
                <div className="trend-bar-wrap">
                  <div className="trend-bar" style={{ width: `${(r.goals / maxTrend) * 100}%` }} />
                </div>
                <span className="trend-num">{r.goals}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
