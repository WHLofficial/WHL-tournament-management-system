import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import { centerActiveRoundChip } from "../lib/roundTabsScroll";
import { api } from "../api";
import { withReadModelRetry } from "../lib/retry";
import { useAuth } from "../auth";
import { POLL_MS } from "../lib/polling";
import { FORMAT_LABEL, STATUS_LABEL } from "../labels";
import { StandingsTables } from "./StandingsTab";
import { stageTitle } from "../lib/stageTitle";
import { elimRoundName } from "../../shared/rounds";
import { defaultRoundIndex } from "../../shared/defaultRound";
import { MatchScore, computeAgg, secondLegNote } from "../components/MatchScore";
import { EventTimeline } from "../components/EventTimeline";
import { TeamLogo } from "../components/TeamLogo";
import { Toplists } from "../components/Toplists";
import { StatsDashboard } from "../components/StatsDashboard";
import { ShareButton } from "../components/ShareButton";
import { RoundShareButton } from "../components/RoundShareButton";
import { drawTournamentCard, drawRoundCard, matchToShare } from "../lib/share";
import { kickoffText } from "../lib/kickoff";
import { useTabParam } from "../lib/useTabParam";
import { isKnockoutKind } from "../../shared/types";
import { DEFAULT_FAIR_PLAY_COEFFS, type FairPlayCoeffs } from "../../shared/fairPlay";
import type { AnnouncementDTO } from "../../shared/news";
import type {
  EntryDTO,
  MatchDTO,
  MatchSummaryDTO,
  RoundMetaDTO,
  StageDTO,
  StageRoundsDTO,
  StageStandingDTO,
  RankZoneSettings,
  TiebreakerKey,
  TournamentDetailDTO,
} from "../../shared/types";

// 公开赛事页：赛程对阵 / 积分榜 / 参赛球队，无登录墙。
// 赛程按轮分页：一轮只在切换时加载一次，live 时每 30 秒刷新；无进行中比赛则完全不轮询。
const roundKey = (s: { stageId: number; round: number }) => `${s.stageId}:${s.round}`;
// 导航栏顺序，也是 ?tab= 合法值的唯一来源
const PUB_TAB_KEYS = ["schedule", "standings", "teams", "toplists", "stats"] as const;
type PubTab = (typeof PUB_TAB_KEYS)[number];
type RoundChip = RoundMetaDTO & { stageId: number; stage: StageRoundsDTO };
const flatRounds = (stages: StageRoundsDTO[]): RoundChip[] =>
  stages.flatMap((st) => st.rounds.map((r) => ({ ...r, stageId: st.stageId, stage: st })));

// ---------- 淘汰赛公开赛程：回合分块 / 空席位占位（手动落位编排 T10） ----------

/** 席位文案：有队名用队名；空席位用后端下发的候选占位（如「1/2」「A 组第 1」），缺省/空串回退「待定」 */
export function seatLabel(
  teamName: string | null | undefined,
  placeholder: string | null | undefined,
): string {
  if (teamName) return teamName;
  const p = placeholder?.trim();
  return p ? p : "待定";
}

export type ElimPair = { slot: number; leg1: MatchDTO | null; leg2: MatchDTO | null };
export type ElimRoundLayout = { twoLeg: boolean; pairs: ElimPair[] };

/**
 * 淘汰赛轮次布局：轮内存在 leg 行 = 两回合制 → 按 slot 配对（轮空单行只落在 leg1 侧）；
 * 否则视为单场轮次（如单场决赛），保持整轮平铺、不分块。
 */
export function groupElimRound(rows: MatchDTO[]): ElimRoundLayout {
  if (!rows.some((m) => m.leg != null)) return { twoLeg: false, pairs: [] };
  const bySlot = new Map<number, ElimPair>();
  for (const m of rows) {
    let p = bySlot.get(m.slot);
    if (!p) {
      p = { slot: m.slot, leg1: null, leg2: null };
      bySlot.set(m.slot, p);
    }
    if (m.leg === 2) p.leg2 = m;
    else p.leg1 = m;
  }
  return { twoLeg: true, pairs: [...bySlot.values()].sort((a, b) => a.slot - b.slot) };
}

/** 两回合对局的晋级方：总比分（computeAgg 语义）→ 平局看点球（点球踢在次回合）；判不出返回 null */
export function matchupWinnerId(leg1: MatchDTO | null, leg2: MatchDTO | null): number | null {
  if (!leg1 || !leg2) return (leg1 ?? leg2)?.winnerEntryId ?? null;
  const agg = computeAgg(leg2, [leg1, leg2]);
  if (!agg) return null;
  if (agg[0] !== agg[1]) return agg[0] > agg[1] ? leg2.homeEntryId : leg2.awayEntryId;
  if (leg2.penHome != null && leg2.penAway != null && leg2.penHome !== leg2.penAway)
    return leg2.penHome > leg2.penAway ? leg2.homeEntryId : leg2.awayEntryId;
  return null;
}

/** 尚未排任何场次的阶段（rounds 元信息按 match 内连接聚合，零场次阶段不会出现） */
export function emptyStages(stages: StageDTO[], meta: StageRoundsDTO[]): StageDTO[] {
  const laid = new Set(meta.map((s) => s.stageId));
  return stages.filter((s) => !laid.has(s.id));
}

/** 淘汰阶段零场次（保留旧导出，兼容既有测试与调用方） */
export function emptyElimStages(stages: StageDTO[], meta: StageRoundsDTO[]): StageDTO[] {
  return emptyStages(stages, meta).filter((s) => s.kind === "elim");
}

// ---------- 资格赛公开赛程：整阶段按小树分块（树内跨轮、末轮胜者晋级） ----------

/** 资格赛一个阶段一次拉全（树内要跨轮展示），缓存键不带轮次号 */
const stageAllKey = (stageId: number) => `${stageId}:all`;

/** 轮次数据缓存键：资格赛整阶段一次拉全，其余阶段按轮；与 loadPlan 的取数口径共用 */
const cacheKeyFor = (
  stageId: number,
  round: number,
  kind: StageRoundsDTO["kind"] | undefined,
) => (kind === "qualifier" ? stageAllKey(stageId) : roundKey({ stageId, round }));

export type QualifierTreeLayout = {
  tree: number;
  rounds: { round: number; rows: MatchDTO[] }[];
  /** 树内末轮（决赛）的晋级方；两回合制取总比分/点球判定，轮空单行取本行 winner */
  winnerId: number | null;
};

/** 资格赛 match 按 treeNo 分树：树升序、树内轮次升序；没有 treeNo 的行不参与 */
export function groupQualifierTrees(rows: MatchDTO[]): QualifierTreeLayout[] {
  const byTree = new Map<number, MatchDTO[]>();
  for (const m of rows) {
    if (m.treeNo == null) continue;
    const list = byTree.get(m.treeNo);
    if (list) list.push(m);
    else byTree.set(m.treeNo, [m]);
  }
  return [...byTree.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tree, ms]) => {
      const byRound = new Map<number, MatchDTO[]>();
      for (const m of ms) {
        const list = byRound.get(m.round);
        if (list) list.push(m);
        else byRound.set(m.round, [m]);
      }
      const rounds = [...byRound.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([round, rs]) => ({
          round,
          rows: [...rs].sort((a, b) => a.slot - b.slot || (a.leg ?? 0) - (b.leg ?? 0)),
        }));
      const finalRows = rounds.length > 0 ? rounds[rounds.length - 1].rows : [];
      const finalFinished = finalRows.length > 0 && finalRows.every((m) => m.status === "finished");
      const layout = groupElimRound(finalRows);
      // 只有树内末轮全部完赛才判定晋级方：双回合次回合 live 时总比分领先不算「已晋级」
      const winnerId = !finalFinished
        ? null
        : layout.twoLeg
          ? layout.pairs.length > 0
            ? matchupWinnerId(layout.pairs[0].leg1, layout.pairs[0].leg2)
            : null
          : finalRows.length === 1
            ? finalRows[0].winnerEntryId
            : null;
      return { tree, rounds, winnerId };
    });
}

/** 阶段标题：`资格赛 · N 队 → Q 名额`；缺队数时回退阶段名，名额缺省按树数（每树恰好一个名额） */
export function qualifierStageTitle(stage: StageDTO, rows: MatchDTO[]): string {
  const active = (stage.entries ?? []).filter((e) => e.status === "active").length;
  const ids = new Set<number>();
  for (const m of rows) {
    if (m.homeEntryId != null) ids.add(m.homeEntryId);
    if (m.awayEntryId != null) ids.add(m.awayEntryId);
  }
  const trees = new Set(rows.map((m) => m.treeNo).filter((t): t is number => t != null)).size;
  const n = active > 0 ? active : ids.size;
  // StageConfig 联合类型不含资格赛口径，名额落在 config.qualifyCount 上
  const q = (stage.config as { qualifyCount?: number }).qualifyCount ?? trees;
  if (!n) return stage.name || stageTitle[stage.kind];
  return `资格赛 · ${n} 队 → ${q} 名额`;
}

export default function PublicTournament() {
  const { id } = useParams();
  const tid = Number(id);
  const { user } = useAuth();
  // 管理入口：只有管理员/超管看得到（公开页无登录墙，教练与游客不显示）
  const canManage = user?.role === "admin" || user?.role === "superadmin";
  const [detail, setDetail] = useState<TournamentDetailDTO | null>(null);
  const [meta, setMeta] = useState<StageRoundsDTO[] | null>(null);
  const [summary, setSummary] = useState<MatchSummaryDTO | null>(null);
  const [roundCache, setRoundCache] = useState<Map<string, MatchDTO[]>>(new Map());
  const [sel, setSel] = useState<{ stageId: number; round: number } | null>(null);
  // tab 以 URL 为唯一真源：默认 schedule 也会补进 URL；未知参数（如分享链接的 utm）原样保留
  const { tab, setTab } = useTabParam<PubTab>({ tabs: PUB_TAB_KEYS, fallback: "schedule" });
  const [err, setErr] = useState<string | null>(null);
  // 头版官方公告（同源 banner，至多一条）
  const [announcement, setAnnouncement] = useState<AnnouncementDTO | null>(null);
  useEffect(() => {
    api<{ announcement: AnnouncementDTO | null }>("/api/public/announcement")
      .then((d) => setAnnouncement(d.announcement))
      .catch(() => {});
  }, []);
  // 切轮次时页面内容会先清空再填充（未缓存轮次要现拉），高度塌缩会把滚动位置挤到顶上；
  // 记下点击时的滚动位置，等新轮数据渲染完成后恢复。
  const lockScrollY = useRef<number | null>(null);
  const roundTabsRef = useRef<HTMLDivElement>(null);
  const pickRound = (c: RoundChip) => {
    lockScrollY.current = window.scrollY;
    setSel({ stageId: c.stageId, round: c.round });
  };
  useLayoutEffect(() => {
    if (lockScrollY.current == null || !sel) return;
    const kind = detail?.stages.find((st) => st.id === sel.stageId)?.kind;
    if (!roundCache.has(cacheKeyFor(sel.stageId, sel.round, kind))) return;
    window.scrollTo({ top: lockScrollY.current });
    lockScrollY.current = null;
  }, [sel, roundCache, detail]);
  const ready = !!detail && meta !== null && summary !== null;
  // 轮次集合签名：只在轮次列表真正变化时重居中，避免 live 轮询刷新 meta 时把用户手动滚开的条拽回来
  const chipsKey = meta ? flatRounds(meta).map((c) => roundKey(c)).join("|") : "";
  useLayoutEffect(() => {
    if (tab !== "schedule" || !ready) return;
    centerActiveRoundChip(roundTabsRef.current);
  }, [tab, ready, sel, chipsKey]);

  const refresh = useCallback(async () => {
    try {
      const [d, m, s] = await Promise.all([
        api<TournamentDetailDTO>(`/api/public/tournaments/${tid}`),
        api<{ stages: StageRoundsDTO[] }>(`/api/public/tournaments/${tid}/matches/rounds`),
        api<MatchSummaryDTO>(`/api/public/tournaments/${tid}/matches/summary`),
      ]);
      setDetail(d);
      setMeta(m.stages);
      setSummary(s);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "加载失败");
    }
  }, [tid]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 拉取计划：资格赛阶段要一次拉全（同一棵树跨轮、末轮才知道谁晋级），其余阶段维持按轮拉取
  const loadPlan = useCallback(
    (stageId: number, round: number) => {
      const kind = detail?.stages.find((st) => st.id === stageId)?.kind;
      if (kind === "qualifier")
        return {
          key: cacheKeyFor(stageId, round, kind),
          path: `/api/public/tournaments/${tid}/matches?stageId=${stageId}`,
        };
      return {
        key: cacheKeyFor(stageId, round, kind),
        path: `/api/public/tournaments/${tid}/matches?stageId=${stageId}&round=${round}`,
      };
    },
    [detail, tid],
  );

  // meta 到位后定默认轮：live 轮 > 最早有未开打场次的轮 > 最后一轮（只定一次，之后尊重用户选择）。
  // 规则实现在 shared/defaultRound.ts，与管理页「比赛」tab 同口径。
  useEffect(() => {
    if (!meta || sel) return;
    const chips = flatRounds(meta);
    const target = chips[defaultRoundIndex(chips)];
    if (target) setSel({ stageId: target.stageId, round: target.round });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta]);

  // 按需拉取：当前选中的轮 + 有 live 的轮，进缓存（资格赛按整阶段缓存）
  useEffect(() => {
    if (!meta) return;
    const need: { key: string; path: string }[] = [];
    const addNeed = (stageId: number, round: number) => {
      const plan = loadPlan(stageId, round);
      if (!roundCache.has(plan.key) && !need.some((n) => n.key === plan.key)) need.push(plan);
    };
    if (sel) addNeed(sel.stageId, sel.round);
    for (const c of flatRounds(meta)) if (c.live > 0) addNeed(c.stageId, c.round);
    if (need.length === 0) return;
    let alive = true;
    void (async () => {
      const fetched = await Promise.all(
        need.map(async ({ key, path }) => {
          const b = await withReadModelRetry(() => api<{ matches: MatchDTO[] }>(path));
          return [key, b.matches] as const;
        }),
      );
      if (!alive) return;
      setRoundCache((prev) => {
        const next = new Map(prev);
        for (const [k, ms] of fetched) next.set(k, ms);
        return next;
      });
    })().catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [meta, sel, roundCache, loadPlan]);

  const hasLive = !!meta?.some((st) => st.rounds.some((r) => r.live > 0));

  // 轮询（POLL_MS，60s）：读模型约 10s 由 JobRunnerDO 重建一次，轮询间隔远大于重建周期；
  // 只有存在进行中比赛时才启动；页面不可见时暂停，回来立刻刷一次
  useEffect(() => {
    if (!hasLive) return;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        await refresh();
        const targets = new Map<string, string>();
        const addTarget = (stageId: number, round: number) => {
          const plan = loadPlan(stageId, round);
          targets.set(plan.key, plan.path);
        };
        if (sel) addTarget(sel.stageId, sel.round);
        for (const c of flatRounds(meta ?? [])) if (c.live > 0) addTarget(c.stageId, c.round);
        // 各目标轮并行拉取，原先逐轮串行等往返
        await Promise.all(
          [...targets].map(async ([key, path]) => {
            const b = await withReadModelRetry(() => api<{ matches: MatchDTO[] }>(path));
            setRoundCache((prev) => new Map(prev).set(key, b.matches));
          }),
        );
      } catch {
        // 单次轮询失败静默，下一轮再试
      }
    };
    const iv = setInterval(() => void tick(), POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hasLive, refresh, sel, meta, loadPlan]);

  if (err)
    return (
      <>
        <main id="main-content" tabIndex={-1} className="container">
        <p className="error-msg" role="alert">{err}</p>
        <Link to="/">← 返回赛事列表</Link>
        </main>
      </>
    );
  if (!detail || meta === null || summary === null)
    return (
      <>
        <main id="main-content" tabIndex={-1} className="container">
          <p className="muted">加载中…</p>
        </main>
      </>
    );

  const t = detail.tournament;
  const chips = flatRounds(meta);
  const stageDisplayName = (st: StageRoundsDTO) => st.name || stageTitle[st.kind];
  // 轮次标题与排期页同口径：displayRound 来自 stage_round_window（决赛阶段 15..20）；
  // 缺省（未导赛历）回落阶段内轮次，null（附加赛）也回落，避免显示「第 null 轮」。
  const roundLabel = (c: RoundChip) =>
    c.stage.kind === "elim"
      ? elimRoundName(c.round, Math.max(...c.stage.rounds.map((r) => r.round)))
      : `第 ${c.displayRound ?? c.round} 轮`;
  const entriesByGroup = new Map<number, EntryDTO[]>();
  for (const e of detail.entries) {
    const k = e.groupId ?? -1;
    if (!entriesByGroup.has(k)) entriesByGroup.set(k, []);
    entriesByGroup.get(k)!.push(e);
  }
  const groupName = new Map(
    detail.groups.map((g) => [g.id, g.name] as const),
  );

  const origin = window.location.origin;
  // 分享卡对阵区：有完赛展示最近赛果，否则展示对阵预告（summary 端点数据）
  const shareMatchList = (
    summary.recent.length > 0 ? summary.recent : summary.upcoming
  ).map(matchToShare);
  const shareResultLabel = summary.recent.length > 0 ? "最近赛果" : "对阵预告";

  const selChip = sel ? chips.find((c) => roundKey(c) === roundKey(sel)) : undefined;
  const selRows = sel ? (roundCache.get(roundKey(sel)) ?? []) : [];
  const liveElsewhere = chips.filter(
    (c) => c.live > 0 && (!sel || roundKey(c) !== roundKey(sel)),
  );
  const empty = emptyStages(detail.stages, meta);
  const stageById = new Map(detail.stages.map((s) => [s.id, s]));
  const selectedStage = selChip ? stageById.get(selChip.stageId) : undefined;
  const qualifierView = selectedStage?.kind === "qualifier";
  // 资格赛展示整阶段（树内跨轮），不走选中轮缓存
  const qualifierRows =
    qualifierView && sel ? (roundCache.get(stageAllKey(sel.stageId)) ?? []) : [];

  return (
    <>
      <main id="main-content" tabIndex={-1} className="container">
      <p className="crumb">
        <Link to="/">← 赛事列表</Link>
      </p>
      {t.coverUrl && (
        <div className="cover-banner">
          <img src={t.coverUrl} alt={`${t.name} 封面`} />
        </div>
      )}
      <header className="pub-head">
        <h1>{t.name}</h1>
        <span className="pub-head-side">
          <span className={`status-badge st-${t.status}`}>{STATUS_LABEL[t.status]}</span>
          {canManage && (
            <Link className="pub-manage-btn" to={`/admin/t/${tid}`}>
              管理
            </Link>
          )}
          <ShareButton
            title={`分享「${t.name}」`}
            url={`${origin}/t/${tid}`}
            draw={(c) =>
              drawTournamentCard(c, {
                name: t.name,
                subtitle: `${STATUS_LABEL[t.status]} · ${FORMAT_LABEL[t.format]} · ${t.entryCount} 支球队`,
                coverUrl: t.coverUrl ?? null,
                resultLabel: shareResultLabel,
                matches: shareMatchList,
                url: `${origin}/t/${tid}`,
              })
            }
          />
        </span>
      </header>
      {announcement && (
        <div className="whl-banner" role="note">
          <span className="whl-banner-icon" aria-hidden>📢</span>
          <div>
            <div className="whl-banner-title">{announcement.title}</div>
            {announcement.body && <p className="whl-banner-body">{announcement.body}</p>}
          </div>
        </div>
      )}
      <p className="muted">
        {FORMAT_LABEL[t.format]} · {t.entryCount} 支球队
        {t.description ? ` · ${t.description}` : ""}
      </p>

      <nav className="tabs" role="tablist" aria-label="赛事页签">
        {(
          [
            ["schedule", "赛程"],
            ["standings", "积分榜"],
            ["teams", "参赛球队"],
            ["toplists", "榜单"],
            ["stats", "数据"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`tab${tab === key ? " tab-active" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </nav>

      {tab === "schedule" && (
        <div className="matches-tab">
          {chips.length === 0 && empty.length === 0 && (
            <p className="muted card">赛程还没排出来，排好后会显示在这里。</p>
          )}
          {chips.length > 0 && (
            <div className="round-tabs" ref={roundTabsRef}>
              {chips.map((c) => (
                <button
                  key={roundKey(c)}
                  className={`rt-chip${sel && roundKey(sel) === roundKey(c) ? " rt-active" : ""}${c.live > 0 ? " rt-live" : ""}`}
                  onClick={() => pickRound(c)}
                >
                  {c.live > 0 && <span className="rt-dot" aria-hidden />}
                  {stageDisplayName(c.stage)} · {roundLabel(c)}
                </button>
              ))}
            </div>
          )}
          {liveElsewhere.length > 0 && (
            <section className="stage-block">
              <h3 className="stage-head stage-head-live">
                进行中 <span className="live-dot" aria-hidden />
              </h3>
              {liveElsewhere.map((c) => {
                // 与赛程 tab 同口径：次回合行给「总比分」副注，缓存未命中时留空
                const rows = roundCache.get(cacheKeyFor(c.stageId, c.round, c.stage.kind)) ?? [];
                return rows
                  .filter((m) => m.round === c.round && m.status === "live")
                  .map((m) => (
                    <PublicMatchRow
                      key={m.id}
                      tid={tid}
                      match={m}
                      tie={secondLegNote(m, rows)}
                    />
                  ));
              })}
            </section>
          )}
          {selChip && (
            <section className="stage-block">
              <h3 className="stage-head">
                {qualifierView && selectedStage
                  ? qualifierStageTitle(selectedStage, qualifierRows)
                  : stageDisplayName(selChip.stage)}
              </h3>
              {selectedStage && <PublicStageRoster stage={selectedStage} />}
              {qualifierView ? (
                <QualifierTrees tid={tid} rows={qualifierRows} />
              ) : (
                <div className="round-block">
                  <h4 className="round-head">
                    <span>{roundLabel(selChip)}</span>
                    <RoundShareButton
                      title={`分享「${roundLabel(selChip)}」`}
                      url={`${origin}/t/${tid}?tab=schedule`}
                      twoLeg={
                        selRows.some((m) => m.leg === 1) && selRows.some((m) => m.leg === 2)
                      }
                      draw={(c, mode) =>
                        drawRoundCard(c, {
                          tournamentName: t.name,
                          title: roundLabel(selChip),
                          coverUrl: t.coverUrl ?? null,
                          matches: selRows.map(matchToShare),
                          url: `${origin}/t/${tid}?tab=schedule`,
                          mode,
                        })
                      }
                    />
                  </h4>
                  <RoundMatches tid={tid} stageKind={selChip.stage.kind} rows={selRows} />
                </div>
              )}
            </section>
          )}
          {empty.map((st) => (
            <section className="stage-block" key={st.id}>
              <h3 className="stage-head">
                {st.kind === "qualifier"
                  ? qualifierStageTitle(st, [])
                  : st.name || stageTitle[st.kind]}
              </h3>
              <PublicStageRoster stage={st} />
              {(st.kind === "elim" || st.kind === "qualifier") && (
                <div className="round-block">
                  <p className="muted">赛程待编排</p>
                </div>
              )}
            </section>
          ))}
        </div>
      )}

      {tab === "standings" && (
        <PublicStandings tid={tid} tournamentName={t.name} coverUrl={t.coverUrl ?? null} />
      )}

      {tab === "teams" &&
        (detail.entries.length === 0 ? (
          <p className="muted card">还没有球队报名。</p>
        ) : (
          <div className="teams-public">
            {[...entriesByGroup.keys()]
              .sort((a, b) => a - b)
              .map((k) => (
                <section key={k} className="stage-block">
                  {k !== -1 && <h3 className="stage-head">{groupName.get(k) ?? ""} 组</h3>}
                  <ul className="team-list">
                    {entriesByGroup.get(k)!.map((e) => (
                      <li key={e.id}>
                        <span className="team-seed">#{e.seed}</span>
                        <span className="cell-with-logo">
                          <TeamLogo name={e.teamName} url={e.teamLogoUrl} size={22} />
                          {e.teamName}
                        </span>
                        <span className="muted">（{e.playerCount} 名球员）</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
          </div>
        ))}
      {tab === "toplists" && (
        <Toplists
          tid={tid}
          base="/api/public"
          share={{ tournamentName: t.name, url: `${origin}/t/${tid}?tab=toplists`, coverUrl: t.coverUrl ?? null }}
        />
      )}
      {tab === "stats" && <StatsDashboard tid={tid} base="/api/public" />}
      </main>
    </>
  );
}

// 阶段名册（P1 Task 5）：公开端只显示 active；默认折叠，点开看队名（移动端同一交互）。
export function PublicStageRoster({ stage }: { stage: StageDTO }) {
  const entries = (stage.entries ?? []).filter((e) => e.status === "active");
  if (entries.length === 0) return null;
  return (
    <details className="stage-roster-public">
      <summary>参赛 {entries.length} 队</summary>
      <ul className="team-list">
        {entries.map((e) => (
          <li key={e.entryId}>
            {e.seed > 0 && <span className="team-seed">#{e.seed}</span>}
            {e.teamName}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function PublicMatchRow({
  tid,
  match: m,
  tie,
  winnerId,
  advanced,
}: {
  tid: number;
  match: MatchDTO;
  /** 副行文案：次回合行传首回合比分或总比分；其他行为 null */
  tie: string | null;
  /** 高亮方覆盖：两回合对局传总比分晋级方；缺省用本行 winnerEntryId；显式 null 不高亮 */
  winnerId?: number | null;
  /** 资格赛树内末轮胜者：加「已晋级」徽标 */
  advanced?: boolean;
}) {
  const win = winnerId === undefined ? m.winnerEntryId : winnerId;
  const isWin = (entryId: number | null) => entryId != null && entryId === win;
  const kickoff = kickoffText(m.kickoffWeek, m.kickoffDay, m.kickoffTime);
  return (
    <div className={`match-row mr-${m.status}`}>
      <Link to={`/t/${tid}/match/${m.id}`} className="mr-link">
        <div className="mr-line">
          <span className={`mr-team${isWin(m.homeEntryId) ? " mr-win" : ""}`}>
            {m.homeTeamName && <TeamLogo name={m.homeTeamName} url={m.homeLogoUrl} size={18} />}
            {seatLabel(m.homeTeamName, m.homePlaceholder)}
          </span>
          <MatchScore m={m} />
          <span className={`mr-team mr-away${isWin(m.awayEntryId) ? " mr-win" : ""}`}>
            {seatLabel(m.awayTeamName, m.awayPlaceholder)}
            {m.awayTeamName && <TeamLogo name={m.awayTeamName} url={m.awayLogoUrl} size={18} />}
          </span>
          {m.status === "live" && <span className="m-badge ms-live">进行中</span>}
          {m.walkoverSide && <span className="m-badge ms-wo">弃权</span>}
          {advanced && <span className="m-badge ms-advanced">已晋级</span>}
        </div>
      </Link>
      {(tie || kickoff) && (
        <div className="mr-meta">
          {tie && <p className="mr-tie-line">{tie}</p>}
          {kickoff && <p className="mr-kickoff">{kickoff}</p>}
        </div>
      )}
      <EventTimeline events={m.events ?? []} />
    </div>
  );
}

// 选中轮的对阵区：淘汰赛（含资格赛树内轮次）两回合制轮次按「首回合」「次回合」分块（区块内一行 = 一场对阵，
// 次回合行带总比分与晋级方高亮）；单场轮次与循环赛阶段保持整轮平铺的现状。
export function RoundMatches({
  tid,
  stageKind,
  rows,
  advancedWinnerId,
}: {
  tid: number;
  stageKind: StageRoundsDTO["kind"];
  rows: MatchDTO[];
  /** 资格赛：本轮即树内末轮时传晋级方，胜者行带「已晋级」徽标 */
  advancedWinnerId?: number | null;
}) {
  const adv = advancedWinnerId ?? null;
  const layout = isKnockoutKind(stageKind) ? groupElimRound(rows) : null;
  if (!layout || !layout.twoLeg) {
    return (
      <>
        {rows.map((m) => (
          <PublicMatchRow
            key={m.id}
            tid={tid}
            match={m}
            // 平铺分支没有分块配对（单回合轮次或非淘汰阶段），不显示次回合副注
            tie={null}
            advanced={adv != null && m.winnerEntryId === adv}
          />
        ))}
      </>
    );
  }
  const leg1 = layout.pairs.filter((p) => p.leg1);
  const leg2 = layout.pairs.filter((p) => p.leg2);
  return (
    <>
      {leg1.length > 0 && <h5 className="round-title">首回合</h5>}
      {leg1.map((p) => (
        <PublicMatchRow
          key={p.leg1!.id}
          tid={tid}
          match={p.leg1!}
          tie={null}
          // 两回合对局的晋级方只在次回合行高亮；轮空单行仍按本行 winner 高亮
          winnerId={p.leg2 ? null : undefined}
          advanced={adv != null && !p.leg2 && p.leg1!.winnerEntryId === adv}
        />
      ))}
      {leg2.length > 0 && <h5 className="round-title">次回合</h5>}
      {leg2.map((p) => (
        <PublicMatchRow
          key={p.leg2!.id}
          tid={tid}
          match={p.leg2!}
          tie={secondLegNote(p.leg2!, rows)}
          winnerId={matchupWinnerId(p.leg1, p.leg2)}
          advanced={adv != null && matchupWinnerId(p.leg1, p.leg2) === adv}
        />
      ))}
    </>
  );
}

/** 资格赛阶段整块：每棵树一个 section，树内按轮次升序，末轮胜者标「已晋级」 */
export function QualifierTrees({ tid, rows }: { tid: number; rows: MatchDTO[] }) {
  const trees = groupQualifierTrees(rows);
  return (
    <div className="qualifier-trees">
      {trees.map(({ tree, rounds, winnerId }) => {
        const finalRound = rounds.length > 0 ? rounds[rounds.length - 1].round : null;
        return (
          <section className="qualifier-tree" key={tree}>
            <h4 className="tree-head">第 {tree} 棵树</h4>
            {rounds.map(({ round, rows: roundRows }) => (
              <div className="round-block" key={round}>
                <h5 className="round-title">资格赛 第 {round} 轮</h5>
                <RoundMatches
                  tid={tid}
                  stageKind="qualifier"
                  rows={roundRows}
                  advancedWinnerId={round === finalRound ? winnerId : null}
                />
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

function PublicStandings({
  tid,
  tournamentName,
  coverUrl,
}: {
  tid: number;
  tournamentName: string;
  coverUrl: string | null;
}) {
  const [standings, setStandings] = useState<StageStandingDTO[] | null>(null);
  const [rankZones, setRankZones] = useState<RankZoneSettings | null>(null);
  const [tiebreakers, setTiebreakers] = useState<TiebreakerKey[] | null>(null);
  const [fairPlay, setFairPlay] = useState<FairPlayCoeffs>(DEFAULT_FAIR_PLAY_COEFFS);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setErr(null);
    setStandings(null);

    const load = async (): Promise<void> => {
      try {
        const b = await withReadModelRetry(() =>
          api<{
            standings: StageStandingDTO[];
            rankZones: RankZoneSettings | null;
            tiebreakers?: TiebreakerKey[];
            fairPlay?: FairPlayCoeffs;
          }>(`/api/public/tournaments/${tid}/standings`),
        );
        if (cancelled) return;
        setStandings(b.standings);
        setRankZones(b.rankZones ?? null);
        setTiebreakers(b.tiebreakers ?? null);
        setFairPlay(b.fairPlay ?? DEFAULT_FAIR_PLAY_COEFFS);
      } catch (e: unknown) {
        if (cancelled) return;
        // 503 已在 withReadModelRetry 内跨一个 alarm 周期重试过；仍失败说明重建确实没成，如实报错
        setErr(e instanceof Error ? e.message : "加载积分榜失败");
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [tid]);

  if (err) return <p className="error-msg" role="alert">{err}</p>;
  if (standings === null) return <p className="muted card">加载中…</p>;
  if (standings.length === 0)
    return <p className="muted card">积分榜尚未产生。比赛开打后这里会显示排名。</p>;
  return (
    <StandingsTables
      standings={standings}
      rankZones={rankZones}
      tiebreakers={tiebreakers}
      fairPlay={fairPlay}
      share={{
        tournamentName,
        url: `${window.location.origin}/t/${tid}?tab=standings`,
        coverUrl,
      }}
    />
  );
}
