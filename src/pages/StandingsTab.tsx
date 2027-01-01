import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { api } from "../api";
import { TeamLogo } from "../components/TeamLogo";
import { StandingsShareButton } from "../components/StandingsShareButton";
import { readableTextOn } from "../lib/contrast";
import type { StandingsShareInput } from "../lib/standingsSharePresets";
import type {
  FormLetter,
  StageStandingDTO,
  StandingRowDTO,
  RankZone,
  RankZoneSettings,
  TiebreakerKey,
} from "../../shared/types";
import { formatRankRange, matchRankZone, zonesForTable } from "../../shared/rankZones";
import { DEFAULT_FAIR_PLAY_COEFFS, type FairPlayCoeffs } from "../../shared/fairPlay";

// 积分榜：小组/循环阶段各一张表，行序已由后端排好（积分→净胜→进球→相互战绩→公平竞赛积分）。
// 管理端挂在「积分榜」tab；公开页直接复用 <StandingsTables>。
// rankZones：排名段标记配置（色条/分隔线两种样式），不传 = 无标记。
export default function StandingsTab({ tournamentId }: { tournamentId: number }) {
  const [standings, setStandings] = useState<StageStandingDTO[] | null>(null);
  const [rankZones, setRankZones] = useState<RankZoneSettings | null>(null);
  const [tiebreakers, setTiebreakers] = useState<TiebreakerKey[] | null>(null);
  const [fairPlay, setFairPlay] = useState<FairPlayCoeffs>(DEFAULT_FAIR_PLAY_COEFFS);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<{
      standings: StageStandingDTO[];
      rankZones: RankZoneSettings | null;
      tiebreakers?: TiebreakerKey[];
      fairPlay?: FairPlayCoeffs;
    }>(`/api/admin/tournaments/${tournamentId}/standings`)
      .then((b) => {
        setStandings(b.standings);
        setRankZones(b.rankZones ?? null);
        setTiebreakers(b.tiebreakers ?? null);
        setFairPlay(b.fairPlay ?? DEFAULT_FAIR_PLAY_COEFFS);
      })
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : "加载积分榜失败"));
  }, [tournamentId]);

  if (err) return <p className="error-msg card" role="alert">{err}</p>;
  if (standings === null) return <p className="muted card">加载中…</p>;
  if (standings.length === 0)
    return <p className="muted card">还没有积分榜。循环赛或小组赛阶段产生比分后，这里会自动出现排名。</p>;

  return (
    <StandingsTables
      standings={standings}
      rankZones={rankZones}
      tiebreakers={tiebreakers}
      fairPlay={fairPlay}
    />
  );
}

export function StandingsTables({
  standings,
  share,
  rankZones,
  tiebreakers,
  fairPlay = DEFAULT_FAIR_PLAY_COEFFS,
}: {
  standings: StageStandingDTO[];
  share?: { tournamentName: string; url: string; coverUrl?: string | null } | null;
  rankZones?: RankZoneSettings | null;
  /** 生效的同分决胜链（后端归一化后）：undefined = 旧接口未返回；[] = 未启用其他规则 */
  tiebreakers?: TiebreakerKey[] | null;
  /** 公平竞赛积分系数（黄牌/红牌权重），缺省回退默认 1/2 */
  fairPlay?: FairPlayCoeffs;
}) {
  const stageTitle = { group: "小组赛", round_robin: "循环赛" } as const;
  const zoneStyle = rankZones?.style ?? "strip";
  const zones = rankZones?.zones ?? [];
  return (
    <>
      {standings.map((st) => {
        // 阶段显示名：管理员自定义名优先（编排页改名后积分榜跟随），否则按赛制默认
        const stageName = st.name || stageTitle[st.kind];
        const allRows = st.groups.flatMap((g) => g.rows.map((r) => ({ g, r })));
        // 阶段已打完（finished=true）整列不显示「下轮」；缺省视为未打完
        const showNext = st.finished !== true;
        // 网页表固定 11 列（末列「近 5 场」是圆点 FormCell），未完成阶段最右追加「下轮」列；
        // 分享卡的列组合/宽度由 StandingsShareButton 的预设决定，不再在页面里维护一套列定义
        const colCount = showNext ? 12 : 11;
        // 排名段标记在分享卡里的数据（跟随赛事展示样式设置）
        const stageZoneColors = (rowColors: (string | null)[], leg: { color: string; name: string; range: string }[], dividers: { afterRow: number; color: string; name: string }[]) =>
          share && zones.length > 0 ? { style: zoneStyle, rowColors, legend: leg, dividers } : undefined;
        const zoneLegendForStage = zonesForTable(
          zones,
          st.stageId,
          st.groups.map((g) => g.groupId).filter((id): id is number => id != null),
        ).map((z) => ({ color: z.color, name: z.name, range: formatRankRange(z.from, z.to) }));
        const zoneRowColors = allRows.map(({ g, r }) =>
          matchRankZone(r.rank, zones, st.stageId, g.groupId)?.color ?? null,
        );
        const zoneDividers: { afterRow: number; color: string; name: string }[] = [];
        if (zoneStyle === "divider") {
          let offset = 0;
          for (const g of st.groups) {
            const applicable = zonesForTable(
              zones,
              st.stageId,
              g.groupId != null ? [g.groupId] : [],
            );
            g.rows.forEach((r, i) => {
              const isLast = i === g.rows.length - 1;
              for (const z of applicable) {
                if (z.to === r.rank || (isLast && z.to > r.rank)) {
                  zoneDividers.push({ afterRow: offset + i, color: z.color, name: z.name });
                }
              }
            });
            offset += g.rows.length;
          }
        }
        // 分享数据（阶段标题有分享按钮时）：分组行/排名段标记与网页同源，列裁剪交给分享预设菜单
        const shareData: StandingsShareInput | null =
          share && allRows.length > 0
            ? {
                tournamentName: share.tournamentName,
                stageName,
                coverUrl: share.coverUrl ?? null,
                url: share.url,
                showNext,
                groups: st.groups,
                zones: stageZoneColors(zoneRowColors, zoneLegendForStage, zoneDividers),
              }
            : null;
        return (
        <section key={st.stageId} className="standings-stage">
          <h3 className="stage-head">
            <span>{stageName}</span>
            {st.carry && (
              <span
                className="muted carry-note"
                title={`积分列已按${st.carry.fromStageName}榜上的实际积分 × ${st.carry.multiplier} 倍带入${
                  st.carry.mode === "record" ? "，场次列也累计了源阶段战绩" : ""
                }`}
              >
                带入：{st.carry.fromStageName} × {st.carry.multiplier} 倍
                {st.carry.mode === "record" ? "（含战绩）" : ""}
              </span>
            )}
            {shareData && (
              <StandingsShareButton title={`分享「${stageName}积分榜」`} data={shareData} />
            )}
          </h3>
          <div className={st.groups.length > 1 ? "standings-grid" : ""}>
            {st.groups.map((g) => (
              <RankZoneTable
                key={g.groupId ?? 0}
                stageId={st.stageId}
                group={g}
                zoneStyle={zoneStyle}
                zones={zones}
                showNext={showNext}
                colCount={colCount}
              />
            ))}
          </div>
        </section>
        );
      })}
      <p className="muted standings-note">
        * 积分：胜 3、平 1、负 0；平局后点球决胜的点球胜者记 2 分、负者记 1 分。
        {standings.some((s) => s.carry) &&
          "带入分已按上游榜上的实际积分乘倍数计入积分列（所以上游扣分会带下来）；被扣分只在本阶段生效。"}
        {" 近 5 场圆点：绿=胜、灰=平、红=负，统计本赛事全部已完赛场次，最近一场在最右。"}
        {tiebreakerNote(tiebreakers, fairPlay)}
      </p>
    </>
  );
}

// 页脚同分说明按赛事实际生效的决胜链与公平竞赛系数渲染（缺陷 D6）：
// 链空 = 未启用其他规则，同分先比较公平竞赛积分，再按报名顺序；接口未返回（旧缓存）时保持原默认链。
const TB_LABEL: Record<TiebreakerKey, string> = {
  gd: "净胜球",
  gf: "进球数",
  h2h: "相互战绩",
};
function tiebreakerNote(
  chain?: TiebreakerKey[] | null,
  fairPlay: FairPlayCoeffs = DEFAULT_FAIR_PLAY_COEFFS,
): string {
  const fp = `公平竞赛积分（黄牌×${fairPlay.yellow} + 红牌×${fairPlay.red}，低者靠前）`;
  if (chain === undefined || chain === null) {
    return `排名依次比较积分、净胜球、进球数、相互战绩；仍相同则比较${fp}，再按报名顺序排列。`;
  }
  if (chain.length === 0) {
    return `当前未启用其他同分规则，积分相同先比较${fp}，再按报名顺序排列。`;
  }
  return `排名依次比较积分、${chain.map((t) => TB_LABEL[t]).join("、")}；仍相同则比较${fp}，再按报名顺序排列。`;
}

// 积分格：分值已含带入分与扣分，只把扣分标在分数旁边（带入信息在阶段标题的 chip 与脚注）
function PtsCell({ r }: { r: StandingRowDTO }) {
  return (
    <td className="num pts">
      {r.pts}
      {r.pointsDeducted > 0 && (
        <span className="deduct" title={`被扣 ${r.pointsDeducted} 分`}>
          −{r.pointsDeducted}
        </span>
      )}
    </td>
  );
}

// 近 5 场状态：圆点按轮次正序（左边最早），颜色复用 H2H 的 .fdot-W/D/L；一场未完显示「—」
const FORM_LABEL: Record<FormLetter, string> = { W: "胜", D: "平", L: "负" };
function FormCell({ r }: { r: StandingRowDTO }) {
  const form = r.form ?? [];
  if (form.length === 0) {
    return (
      <td className="form-col">
        <span className="muted">—</span>
      </td>
    );
  }
  return (
    <td className="form-col">
      <span className="form-dots">
        {form.map((f, i) => (
          <i
            key={i}
            className={`fdot-mini fdot-${f}`}
            title={`近 ${form.length - i} 场：${FORM_LABEL[f]}`}
          />
        ))}
      </span>
    </td>
  );
}

// 「下轮」格：只放下一场对手的 20px 队徽（无则 muted「—」）；对手队名在 title/aria-label 里
function NextOppCell({ r }: { r: StandingRowDTO }) {
  const opp = r.nextOpponent;
  if (!opp) {
    return (
      <td className="next-col">
        <span className="muted" title="暂无下一场对手">—</span>
      </td>
    );
  }
  return (
    <td className="next-col">
      <span
        className="next-opp"
        title={`下一场对手：${opp.teamName}`}
        role="img"
        aria-label={`下一场对手：${opp.teamName}`}
      >
        <TeamLogo name={opp.teamName} url={opp.teamLogoUrl} size={20} />
      </span>
    </td>
  );
}

// 单张积分表：排名段渲染（strip=左缘色条+图例；divider=区间分隔线）与普通行共用一套列。
function RankZoneTable({
  stageId,
  group,
  zoneStyle,
  zones,
  showNext,
  colCount,
}: {
  stageId: number;
  group: StageStandingDTO["groups"][number];
  zoneStyle: "strip" | "divider";
  zones: RankZone[];
  showNext: boolean;
  colCount: number;
}) {
  const applicable = zonesForTable(
    zones,
    stageId,
    group.groupId != null ? [group.groupId] : [],
  );
  const bodyRows: ReactNode[] = [];
  group.rows.forEach((r, i) => {
    const isLast = i === group.rows.length - 1;
    if (zoneStyle === "strip") {
      const z = matchRankZone(r.rank, zones, stageId, group.groupId);
      bodyRows.push(
        <tr
          key={r.entryId}
          data-zone={z ? z.id : undefined}
          style={z ? ({ "--zone-color": z.color } as CSSProperties) : undefined}
        >
          <td className="num">{r.rank}</td>
          <th scope="row" className="team-col">
            <span className="cell-with-logo">
              <TeamLogo name={r.teamName} url={r.teamLogoUrl} size={20} />
              {r.teamName}
            </span>
          </th>
          <td className="num">{r.played}</td>
          <td className="num">{r.won}</td>
          <td className="num">{r.drawn}</td>
          <td className="num">{r.lost}</td>
          <td className="num">{r.goalsFor}</td>
          <td className="num">{r.goalsAgainst}</td>
          <td className="num">{r.goalsFor - r.goalsAgainst}</td>
          <PtsCell r={r} />
          <FormCell r={r} />
          {showNext && <NextOppCell r={r} />}
        </tr>,
      );
    } else {
      bodyRows.push(
        <tr key={r.entryId}>
          <td className="num">{r.rank}</td>
          <th scope="row" className="team-col">
            <span className="cell-with-logo">
              <TeamLogo name={r.teamName} url={r.teamLogoUrl} size={20} />
              {r.teamName}
            </span>
          </th>
          <td className="num">{r.played}</td>
          <td className="num">{r.won}</td>
          <td className="num">{r.drawn}</td>
          <td className="num">{r.lost}</td>
          <td className="num">{r.goalsFor}</td>
          <td className="num">{r.goalsAgainst}</td>
          <td className="num">{r.goalsFor - r.goalsAgainst}</td>
          <PtsCell r={r} />
          <FormCell r={r} />
          {showNext && <NextOppCell r={r} />}
        </tr>,
      );
      // 分隔线跟随名次区间末行：范围超出本表行数时画在最后一行之后
      for (const z of applicable) {
        if (z.to === r.rank || (isLast && z.to > r.rank)) {
          bodyRows.push(
            <tr key={`${r.entryId}-div-${z.id}`} className="standings-divider">
              <td colSpan={colCount}>
                <div className="standings-divider-line" style={{ borderTopColor: z.color }}>
                  <span className="standings-divider-label" style={{ background: z.color, color: readableTextOn(z.color) }}>
                    {z.name}
                  </span>
                </div>
              </td>
            </tr>,
          );
        }
      }
    }
  });
  return (
    <table className="standings-table">
      {group.name && <caption>{group.name} 组</caption>}
      <thead>
        <tr>
          <th scope="col" className="num">#</th>
          <th scope="col" className="team-col">球队</th>
          <th scope="col" className="num">赛</th>
          <th scope="col" className="num">胜</th>
          <th scope="col" className="num">平</th>
          <th scope="col" className="num">负</th>
          <th scope="col" className="num">进</th>
          <th scope="col" className="num">失</th>
          <th scope="col" className="num">净</th>
          <th scope="col" className="num">
            积分<span className="pen-hint">*</span>
          </th>
          <th scope="col" className="form-col" title="近 5 场：本赛事全部已完赛场次，绿=胜、灰=平、红=负，最近一场在最右">
            近 5 场
          </th>
          {showNext && <th scope="col" className="next-col">下轮</th>}
        </tr>
      </thead>
      <tbody>{bodyRows}</tbody>
      {zoneStyle === "strip" && applicable.length > 0 && (
        <tfoot>
          <tr>
            <td colSpan={colCount}>
              <div className="standings-legend">
                {applicable.map((z) => (
                  <span key={z.id}>
                    <i style={{ background: z.color }} />
                    {z.name}（{formatRankRange(z.from, z.to)}）
                  </span>
                ))}
              </div>
            </td>
          </tr>
        </tfoot>
      )}
    </table>
  );
}
