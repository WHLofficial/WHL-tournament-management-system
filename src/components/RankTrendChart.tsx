import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  buildRankTrendModel,
  defaultTrendTeam,
  rankTickValues,
  trendExtent,
  type TrendRound,
  type TrendTeam,
  type TrendTeamInput,
} from "../lib/rankTrend";
import {
  anchorForTrendPoint,
  computePinnedPosition,
  trendRoundIndexAtX,
} from "../lib/rankTrendOverlay";

export type RankTrendChartProps = {
  rows: TrendTeamInput[];
  mode?: "multi" | "single";
  title?: string;
  height?: number;
  className?: string;
  /** 纵轴排名域上限（联赛/小组队数等）；缺省时沿用旧回退逻辑 */
  rankDomainMax?: number;
  /** 是否使用了跨阶段总名次映射 */
  rankTrendOverall?: boolean;
};

type ChartClickState = {
  activeLabel?: string | number;
  activePayload?: Array<{ payload?: { round?: number } }>;
};

type ChartDatum = { round: number; label: string } & Record<
  string,
  number | string | null
>;

const SELECTED_COLOR = "#0e7a46";

function pickDefaultTeam(teams: TrendTeam[]): TrendTeam | null {
  const first = defaultTrendTeam(teams);
  if (!first) return null;
  if (first.points.length > 0) return first;
  return teams.find((team) => team.points.length > 0) ?? first;
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : ""}${value}`;
}

function resolveClickRound(
  state: ChartClickState | undefined,
  rounds: TrendRound[],
): number | null {
  const label = state?.activeLabel;
  if (typeof label === "string") {
    const byLabel = rounds.find((round) => round.label === label);
    if (byLabel) return byLabel.round;
  }
  const payloadRound = state?.activePayload?.[0]?.payload?.round;
  if (typeof payloadRound === "number" && rounds.some((r) => r.round === payloadRound)) {
    return payloadRound;
  }
  return null;
}

type HoverTooltipProps = {
  active?: boolean;
  label?: string | number;
  team: TrendTeam;
  rounds: TrendRound[];
  hide: boolean;
};

function HoverTooltip({ active, label, team, rounds, hide }: HoverTooltipProps) {
  if (!active || hide) return null;
  const round = rounds.find((r) => String(r.label) === String(label));
  if (!round) return null;
  const point = team.points.find((p) => p.round === round.round);
  return (
    <div className="rank-trend-tooltip">
      <div className="rank-trend-tooltip-round">{round.label}</div>
      <div className="rank-trend-tooltip-team">{team.teamName}</div>
      {point ? (
        <>
          <div>第 {point.rank} 名</div>
          <div>{point.pts} 分</div>
          <div>净胜 {signed(point.goalDiff)}</div>
          <div>已赛 {point.played} 场</div>
        </>
      ) : (
        <div>该轮无数据</div>
      )}
    </div>
  );
}

export default function RankTrendChart({
  rows,
  mode = "multi",
  title = "排名走势",
  height,
  className,
  rankDomainMax,
  rankTrendOverall = false,
}: RankTrendChartProps) {
  const model = useMemo(() => buildRankTrendModel(rows), [rows]);
  const isEmpty =
    model.teams.length === 0 ||
    model.roundCount === 0 ||
    model.teams.every((team) => team.points.length === 0);

  const [selectedTeamId, setSelectedTeamId] = useState<number | null>(null);
  const [pinnedRound, setPinnedRound] = useState<number | null>(null);
  const [keyboardRound, setKeyboardRound] = useState<number | null>(null);

  useEffect(() => {
    if (mode !== "multi") return;
    if (selectedTeamId === null) return;
    if (model.teams.some((team) => team.teamId === selectedTeamId)) return;
    setSelectedTeamId(pickDefaultTeam(model.teams)?.teamId ?? null);
  }, [mode, model, selectedTeamId]);

  // rows 变化后旧的钉住/键盘轮次已无意义，回到最新一轮。
  useEffect(() => {
    setPinnedRound(null);
    setKeyboardRound(null);
  }, [model]);

  const selectedTeam = useMemo(() => {
    if (model.teams.length === 0) return null;
    if (mode === "single") return model.teams[0] ?? null;
    if (selectedTeamId !== null) {
      const chosen = model.teams.find((team) => team.teamId === selectedTeamId);
      if (chosen) return chosen;
    }
    return pickDefaultTeam(model.teams);
  }, [mode, model, selectedTeamId]);

  const chartData = useMemo<ChartDatum[]>(() => {
    return model.rounds.map((round) => {
      const datum: Record<string, number | string | null> = {
        round: round.round,
        label: round.label,
      };
      for (const team of model.teams) {
        const point = team.points.find((p) => p.round === round.round);
        datum[`team_${team.teamId}`] = point ? point.rank : null;
      }
      return datum as ChartDatum;
    });
  }, [model]);

  const extent = useMemo(() => trendExtent(model.teams), [model]);

  const resolvedHeight = height ?? (mode === "single" ? 180 : 236);
  const lastRound = model.rounds[model.rounds.length - 1] ?? null;
  const panelRoundNumber = pinnedRound ?? keyboardRound;
  const activeRoundNumber = panelRoundNumber ?? lastRound?.round ?? null;
  const activeRound =
    activeRoundNumber !== null
      ? (model.rounds.find((round) => round.round === activeRoundNumber) ?? lastRound)
      : null;
  const panelRound =
    panelRoundNumber !== null
      ? (model.rounds.find((round) => round.round === panelRoundNumber) ?? null)
      : null;

  // 纵轴域：优先采用后端给出的完整联赛/小组队数（rankDomainMax），缺省时
  // 保留旧回退（单队按极值、多队收敛到队数），且域始终不小于已出现的最大名次。
  const domain =
    Number.isFinite(rankDomainMax) && (rankDomainMax as number) > 0
      ? Math.floor(rankDomainMax as number)
      : 0;
  const base =
    mode === "single"
      ? Math.max(2, extent.maxRank)
      : Math.max(2, Math.min(extent.maxRank, model.teams.length));
  const tickMax = domain > 0 ? Math.max(2, domain, extent.maxRank) : base;
  const yDomain: [number, number] = [1, tickMax];
  const yTicks = rankTickValues(tickMax);

  const plotRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const [plotSize, setPlotSize] = useState({ width: 0, height: 0 });
  const [bubbleSize, setBubbleSize] = useState({ width: 0, height: 0 });

  useLayoutEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setPlotSize((previous) =>
        previous.width === width && previous.height === height
          ? previous
          : { width, height },
      );
    };
    measure();
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    if (typeof window !== "undefined") {
      window.addEventListener("resize", measure);
    }
    return () => {
      observer?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", measure);
      }
    };
  }, [isEmpty, resolvedHeight]);

  useLayoutEffect(() => {
    if (!panelRound || !selectedTeam) return;
    const el = bubbleRef.current;
    if (!el) return;
    const width = el.offsetWidth || 120;
    const height = el.offsetHeight || 80;
    setBubbleSize((previous) =>
      previous.width === width && previous.height === height
        ? previous
        : { width, height },
    );
  }, [panelRound?.round, selectedTeam, plotSize]);

  if (isEmpty) {
    const emptyClass = [
      "rank-trend-card",
      mode === "single" ? "rank-trend-card--single" : "",
      className,
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <section className={emptyClass} aria-label={title}>
        <h4 className="rank-trend-title">{title}</h4>
        <p className="rank-trend-empty">暂无排名走势（首轮全部结束后生成）</p>
      </section>
    );
  }

  if (!selectedTeam) return null;

  const selectedPoint = selectedTeam && activeRound
    ? (selectedTeam.points.find((p) => p.round === activeRound.round) ?? null)
    : null;
  const readoutText =
    selectedTeam && activeRound
      ? selectedPoint
        ? `${activeRound.label}后：${selectedTeam.teamName} 第 ${selectedPoint.rank} 名 · ${selectedPoint.pts} 分 · 净胜 ${signed(selectedPoint.goalDiff)} · 已赛 ${selectedPoint.played} 场`
        : `${activeRound.label}：${selectedTeam.teamName} 该轮无数据`
      : "";

  const plotAriaLabel = selectedTeam
    ? `${title}图，使用左右方向键查看每轮排名；${selectedTeam.teamName}：${model.rounds
        .map((round) => {
          const point = selectedTeam.points.find((p) => p.round === round.round);
          return point
            ? `${round.label}第 ${point.rank} 名`
            : `${round.label}无数据`;
        })
        .join("，")}`
    : `${title}图，使用左右方向键查看每轮排名`;

  const panelPoint =
    selectedTeam && panelRound
      ? (selectedTeam.points.find((p) => p.round === panelRound.round) ?? null)
      : null;

  const panelRoundIndex = panelRound
    ? model.rounds.findIndex((round) => round.round === panelRound.round)
    : -1;
  const anchor =
    panelRound && selectedTeam
      ? anchorForTrendPoint({
          plotWidth: plotSize.width,
          plotHeight: plotSize.height,
          roundIndex: Math.max(0, panelRoundIndex),
          roundCount: model.rounds.length,
          rank: panelPoint?.rank ?? null,
          tickMax,
        })
      : null;
  const position = anchor
    ? computePinnedPosition({
        plotWidth: plotSize.width,
        plotHeight: plotSize.height,
        bubbleWidth: bubbleSize.width || 120,
        bubbleHeight: bubbleSize.height || 80,
        anchorX: anchor.x,
        anchorY: anchor.y,
      })
    : null;

  // Recharts 3 的点击回调里的 activeLabel 来自 hover 交互状态（mousemove 节流异步更新），
  // 首次点击/触屏点按或换位再点时可能是空或陈旧值；有指针坐标时只信指针位置：
  // 指针落在内绘图区外（如纵轴槽/边距）视为未点中，不回退到陈旧 state；
  // 仅当拿不到指针坐标（如单元测试只传 state）时才回退到 state 解析轮次。
  const handleChartClick = (
    state: ChartClickState | undefined,
    event?: { clientX?: number },
  ) => {
    const plotEl = plotRef.current;
    const clientX = event?.clientX;
    let clicked: number | null;
    if (typeof clientX === "number" && Number.isFinite(clientX) && plotEl) {
      const width = plotEl.clientWidth;
      const x = clientX - plotEl.getBoundingClientRect().left;
      const index = trendRoundIndexAtX(width, x, model.rounds.length);
      clicked = index === null ? null : (model.rounds[index]?.round ?? null);
    } else {
      clicked = resolveClickRound(state, model.rounds);
    }
    setKeyboardRound(null);
    setPinnedRound((previous) => {
      if (clicked === null) return null;
      return previous === clicked ? null : clicked;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (model.rounds.length === 0) return;
    const currentIndex = activeRound
      ? model.rounds.findIndex((round) => round.round === activeRound.round)
      : -1;
    const safeIndex = currentIndex < 0 ? model.rounds.length - 1 : currentIndex;
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") nextIndex = Math.max(0, safeIndex - 1);
    else if (event.key === "ArrowRight")
      nextIndex = Math.min(model.rounds.length - 1, safeIndex + 1);
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = model.rounds.length - 1;
    else if (event.key === "Escape") {
      setPinnedRound(null);
      setKeyboardRound(null);
      return;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    setPinnedRound(null);
    setKeyboardRound(model.rounds[nextIndex]!.round);
  };

  const cardClass = [
    "rank-trend-card",
    mode === "single" ? "rank-trend-card--single" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section className={cardClass} aria-label={title}>
      <div className="rank-trend-head">
        <h4 className="rank-trend-title">{title}</h4>
        {rankTrendOverall ? (
          <span className="rank-trend-overall-note">按联赛总名次</span>
        ) : null}
        {mode === "multi" && (
          <select
            className="rank-trend-select"
            aria-label="查看球队排名走势"
            value={selectedTeam ? String(selectedTeam.teamId) : ""}
            onChange={(event) => {
              setSelectedTeamId(Number(event.target.value));
              setPinnedRound(null);
              setKeyboardRound(null);
            }}
          >
            {model.teams.map((team, index) => (
              <option key={team.teamId} value={team.teamId}>
                {`第 ${index + 1} 名 · ${team.teamName}`}
              </option>
            ))}
          </select>
        )}
      </div>
      {mode === "multi" && (
        <p className="rank-trend-sub">名次越靠上越好 · 浅色线为其他球队</p>
      )}

      <div
        ref={plotRef}
        className="rank-trend-plot"
        role="group"
        tabIndex={0}
        data-testid="rank-trend-plot"
        aria-label={plotAriaLabel}
        onKeyDown={handleKeyDown}
      >
        <ResponsiveContainer width="100%" height={resolvedHeight}>
          <LineChart
            data={chartData}
            margin={{ top: 8, right: 12, bottom: 4, left: 0 }}
            accessibilityLayer={false}
            onClick={handleChartClick}
          >
            <CartesianGrid
              vertical={false}
              stroke="var(--border)"
              strokeOpacity={0.6}
            />
            <XAxis
              dataKey="label"
              interval="preserveStartEnd"
              tick={{ fontSize: 12 }}
            />
            <YAxis
              reversed
              domain={yDomain}
              allowDecimals={false}
              ticks={yTicks}
              interval={0}
              width={30}
              tick={{ fontSize: 12 }}
            />
            <Tooltip
              trigger="hover"
              cursor={{ stroke: "var(--border)" }}
              wrapperStyle={{ maxWidth: "100%", outline: "none", zIndex: 10 }}
              content={
                <HoverTooltip
                  team={selectedTeam}
                  rounds={model.rounds}
                  hide={panelRound !== null}
                />
              }
            />
            {activeRound && (
              <ReferenceLine
                x={activeRound.label}
                stroke="var(--pitch)"
                strokeOpacity={0.35}
              />
            )}
            {mode === "multi" &&
              model.teams
                .filter((team) => team.teamId !== selectedTeam?.teamId)
                .map((team) => (
                  <Line
                    key={`team_${team.teamId}`}
                    type="linear"
                    dataKey={`team_${team.teamId}`}
                    stroke="var(--muted)"
                    strokeWidth={1.25}
                    strokeOpacity={0.35}
                    dot={false}
                    activeDot={false}
                    connectNulls={false}
                    isAnimationActive={false}
                  />
                ))}
            {selectedTeam && (
              <Line
                key="selected"
                type="linear"
                dataKey={`team_${selectedTeam.teamId}`}
                stroke={SELECTED_COLOR}
                strokeWidth={2.25}
                dot={{
                  r: 3.5,
                  strokeWidth: 2,
                  stroke: "var(--card)",
                  fill: SELECTED_COLOR,
                }}
                activeDot={{ r: 5 }}
                connectNulls={false}
                isAnimationActive={false}
              />
            )}
          </LineChart>
        </ResponsiveContainer>
        {panelRound && selectedTeam && position && (
          <div
            ref={bubbleRef}
            className="rank-trend-tooltip rank-trend-tooltip--pinned"
            data-placement={position.placement}
            style={{ left: position.left, top: position.top }}
          >
            <div className="rank-trend-tooltip-round">{panelRound.label}</div>
            <div className="rank-trend-tooltip-team">{selectedTeam.teamName}</div>
            {panelPoint ? (
              <>
                <div>第 {panelPoint.rank} 名</div>
                <div>{panelPoint.pts} 分</div>
                <div>净胜 {signed(panelPoint.goalDiff)}</div>
                <div>已赛 {panelPoint.played} 场</div>
              </>
            ) : (
              <div>该轮无数据</div>
            )}
          </div>
        )}
      </div>

      <div
        className="rank-trend-readout rank-trend-sr-only"
        role="status"
        aria-live="polite"
      >
        {readoutText}
      </div>

      <table className="rank-trend-table">
        <caption>{title}数据</caption>
        <thead>
          <tr>
            <th scope="col">球队</th>
            <th scope="col">轮次</th>
            <th scope="col">名次</th>
            <th scope="col">积分</th>
            <th scope="col">净胜</th>
            <th scope="col">已赛</th>
          </tr>
        </thead>
        <tbody>
          {model.teams.map((team) =>
            model.rounds.map((round) => {
              const point =
                team.points.find((p) => p.round === round.round) ?? null;
              return (
                <tr key={`${team.teamId}-${round.round}`}>
                  <td>{team.teamName}</td>
                  <td>{round.label}</td>
                  <td>{point ? point.rank : "—"}</td>
                  <td>{point ? point.pts : "—"}</td>
                  <td>{point ? signed(point.goalDiff) : "—"}</td>
                  <td>{point ? point.played : "—"}</td>
                </tr>
              );
            }),
          )}
        </tbody>
      </table>
    </section>
  );
}
