// 赛季排期页（IA 迁移 + 双视图，design-season-scheduler-ui.md §7.1 / §10）：
// 一级管理路由 /admin/seasons/:seasonId/schedule，TopBar 与赛事管理页都有入口。
// 标题区：面包屑 + kicker / h1 / season-meta / status-pill；view-switch（view=calendar|board
// 查询参数）。默认视图 = ./CalendarView.tsx 周卡墙（只看形状）；宽屏总览 = ./BoardView.tsx，
// 承载全部操作（排法预览/应用、公布、恢复、应用建议）。
// 术语按 GLOSSARY.md：轮次安排、排法、第 N 版、必须解决 / 建议调整。
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { api } from "../../api";
import {
  placementMatchLabel,
  revisionStatusText,
  seasonNumberFromName,
  seasonSyncSummary,
  tournamentRows,
  useSeasonAdmin,
  useSeasonSchedule,
  violationsBySegment,
  type RevisionDto,
  type SeasonExplainDto,
} from "./data";
import { buildLanes, CalendarView } from "./CalendarView";
import { boardMinWidth, BoardView, ExplainPanel, PinDialog, ProposalSheet } from "./BoardView";
import { SeasonRulesDrawer } from "./SeasonRulesDrawer";
import { SeasonStatusBar } from "./SeasonStatusBar";
import { CalendarEditor } from "./CalendarEditor";

type View = "calendar" | "board";

/**
 * 移动端断点（(max-width: 768px)，与 CalendarView 的 lane 高度同一档）。
 * matchMedia 不存在（jsdom 测试环境）返回 false：测试按桌面档处理，宽屏入口不隐藏。
 */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia?.(query).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** 最新 revision 的状态文案（GLOSSARY：草稿 / 已保存 / 已公布 / 已恢复） */
function revisionPill(revisions: RevisionDto[]): string {
  if (revisions.length === 0) return "草稿";
  const latest = revisions[0];
  return `${revisionStatusText(latest.status)} · 第 ${latest.revision} 版`;
}

/** /admin/seasons：先问后端当前赛季，再重定向到 /admin/seasons/:id/schedule。 */
export function SeasonScheduleEntry() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api<{ id: number; name: string }>("/api/admin/seasons/current")
      .then((season) => {
        if (alive) navigate(`/admin/seasons/${season.id}/schedule`, { replace: true });
      })
      .catch((e) => {
        if (alive) setError(e instanceof Error ? e.message : "读取当前赛季失败");
      });
    return () => {
      alive = false;
    };
  }, [navigate]);
  return (
    <div className="container">
      <p className="hint">{error ?? "正在进入当前赛季排期…"}</p>
    </div>
  );
}

export function SeasonSchedulePage() {
  const params = useParams();
  // seasonId 来自路由参数；非法 / 缺失时按 1（本地默认赛季）处理。
  const parsed = Number(params.seasonId);
  const seasonId = Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // ≤768 移动端矩阵放不下也不做横向扫周：view 一律按赛历渲染（URL 参数不动，桌面不受影响）
  const isMobile = useMediaQuery("(max-width: 768px)");
  const view: View = !isMobile && searchParams.get("view") === "board" ? "board" : "calendar";

  const {
    overview,
    preview,
    busy,
    loading,
    msg,
    setMsg,
    refresh,
    ruleImpact,
    clearRuleImpact,
    previewRules,
    saveRules,
    genPreview,
    commitCandidate,
    applySuggestion,
    publishRevision,
    restoreRevision,
    setPin,
    clearPin,
    explain,
  } = useSeasonSchedule(seasonId);
  // 状态条 + 赛历编辑器：赛季列表随页面加载，窗口只在编辑器打开时拉（见 useSeasonAdmin）
  const admin = useSeasonAdmin(seasonId);
  const [calendarEditorOpen, setCalendarEditorOpen] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const settled = admin.current?.status === "settled";

  // 切赛季：关掉旧赛季的编辑器与同步错误，避免把 S9 的抽屉留在 S10 上
  useEffect(() => {
    setCalendarEditorOpen(false);
    setEditorDirty(false);
    setSyncError(null);
  }, [seasonId]);

  // 编辑器有未保存行内改动时，切赛季 / 打开规则 / 卸载前统一拦一道
  const confirmLeaveEditor = (): boolean => {
    if (!calendarEditorOpen || !editorDirty) return true;
    return window.confirm("赛历有未保存修改，确定离开？");
  };

  const onSync = () => {
    setSyncError(null);
    void admin
      .sync()
      .then(async (result) => {
        const issueNote = result.issues.length > 0 ? `；${result.issues.length} 条提示` : "";
        setMsg(seasonSyncSummary(result) + issueNote);
        try {
          await refresh();
        } catch {
          setMsg((prev) => `${prev ?? "已同步"}；总览刷新失败，请手动重试`);
        }
        // 同步可能改赛季状态/赛季号：编辑器开着就顺手重拉窗口，避免拿旧状态继续编辑
        if (calendarEditorOpen) await admin.loadWindows();
      })
      .catch((e) => setSyncError(e instanceof Error ? e.message : "同步失败"));
  };

  const openCalendarEditor = () => {
    setMsg(null);
    setCalendarEditorOpen(true);
    void admin.loadWindows();
  };
  const editorSeason = admin.windows?.season ?? {
    id: seasonId,
    name: overview?.season.name ?? `赛季 ${seasonId}`,
    weeks: overview?.season.weeks ?? 31,
    status: admin.current?.status ?? ("preparing" as const),
  };
  const rows = useMemo(() => tournamentRows(overview), [overview]);
  const lanes = useMemo(() => buildLanes(overview), [overview]);
  const violBySeg = useMemo(() => violationsBySegment(overview), [overview]);

  // 赛历视图的选中段（点块展开 inline 详情，再点收起）；切赛季清掉旧选中。
  const [selectedSegmentId, setSelectedSegmentId] = useState<number | null>(null);
  useEffect(() => {
    setSelectedSegmentId(null);
  }, [seasonId]);

  const hardTotal =
    overview?.violations.filter((v) => v.level === "hard" && !v.legacy).length ?? 0;
  const seasonNumber = overview ? seasonNumberFromName(overview.season.name, seasonId) : seasonId;
  const latestRevision = overview?.revisions[0] ?? null;
  const publishDisabled =
    busy || latestRevision == null || hardTotal > 0 || latestRevision.assignmentCount === 0;
  const publishTitle =
    latestRevision == null
      ? "还没有可公布的版本"
      : hardTotal > 0
        ? `还有 ${hardTotal} 处时间冲突没解决`
        : latestRevision.assignmentCount === 0
          ? "空版本不能公布"
          : undefined;

  // 排法弹层：预览回来才开（60s 慢求解期间只给 busy 反馈）；commit 成功后 preview 清空 → 弹层关闭
  const [proposalModal, setProposalModal] = useState<"preview" | "save" | null>(null);
  const wantProposals = useRef<"preview" | "save" | null>(null);
  const openProposals = (mode: "preview" | "save") => {
    wantProposals.current = mode;
    void genPreview();
  };
  useEffect(() => {
    if (wantProposals.current && preview) {
      setProposalModal(wantProposals.current);
      wantProposals.current = null;
    }
  }, [preview]);
  // commit 成功会清掉 preview（弹层随之关闭）；失败保留，让用户继续看指标
  useEffect(() => {
    if (proposalModal && !preview) setProposalModal(null);
  }, [preview, proposalModal]);

  // 规则抽屉：四行规则 + 影响试算；保存后 hook 会刷新总览（体检/违规跟着重算）
  const [rulesOpen, setRulesOpen] = useState(false);
  const rules = useMemo(() => overview?.rules ?? [], [overview]);

  // 钉子弹层：行来自 placements，段 id 由该场反查；切赛季清掉旧目标
  const [pinTarget, setPinTarget] = useState<{ matchId: number; segmentId: number } | null>(null);
  useEffect(() => {
    setPinTarget(null);
  }, [seasonId]);
  const openPin = (matchId: number) => {
    const placement = overview?.placements.find((p) => p.matchId === matchId);
    // 段未知的烂账行没有落点可钉（钉子弹层按 segmentId 反查段）
    if (!placement || placement.segmentId == null) return;
    setMsg(null);
    setPinTarget({ matchId, segmentId: placement.segmentId });
  };
  // 刷新后仍按 matchId 取最新落点，弹层默认值跟着服务端数据走
  const pinSeg = pinTarget ? (overview?.segments.find((s) => s.id === pinTarget.segmentId) ?? null) : null;
  const pinPlacement = pinTarget
    ? (overview?.placements.find((p) => p.matchId === pinTarget.matchId) ?? null)
    : null;

  // 解释弹层（P2）：按当前落位问后端「会撞什么」，只读，不改总览 / 排期
  const [explainTarget, setExplainTarget] = useState<number | null>(null);
  const [explainData, setExplainData] = useState<SeasonExplainDto | null>(null);
  const [explainError, setExplainError] = useState<string | null>(null);
  const [explainLoading, setExplainLoading] = useState(false);
  // 连点 / 关闭后丢弃在途响应：旧场次的解释不能盖掉新的
  const explainSeq = useRef(0);
  useEffect(() => {
    explainSeq.current += 1;
    setExplainTarget(null);
    setExplainData(null);
    setExplainError(null);
    setExplainLoading(false);
  }, [seasonId]);
  const closeExplain = () => {
    explainSeq.current += 1;
    setExplainTarget(null);
    setExplainData(null);
    setExplainError(null);
    setExplainLoading(false);
  };
  const openExplain = (matchId: number) => {
    const seq = ++explainSeq.current;
    setMsg(null);
    setExplainTarget(matchId);
    setExplainData(null);
    setExplainError(null);
    setExplainLoading(true);
    void explain(matchId)
      .then((data) => {
        if (explainSeq.current !== seq) return;
        // 落位在请求途中被清掉（R61）：保持面板打开，说清为什么没结果
        if (!data) {
          setExplainError("这场没有有效落点，没法解释。");
          return;
        }
        setExplainData(data);
      })
      .catch((e) => {
        if (explainSeq.current !== seq) return;
        // 失败保持面板打开并显示服务端文案（R61）
        setExplainError(e instanceof Error ? e.message : "解释失败");
      })
      .finally(() => {
        if (explainSeq.current === seq) setExplainLoading(false);
      });
  };

  // 操作反馈 toast：hook 的 msg 更新即弹（沿用 msg 文案范式），2.6s 自动收起
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!msg) return;
    setToast(msg);
    const t = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(t);
  }, [msg]);

  // 排法弹层 Esc 关闭（设计稿 §5：Esc 清选中/关弹层）
  useEffect(() => {
    if (!proposalModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setProposalModal(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [proposalModal]);

  return (
    <div className={`container season-schedule${view === "board" ? " season-wide" : ""}`}>
      <nav className="season-breadcrumb" aria-label="面包屑">
        <Link to="/admin">管理台</Link> / 赛季 / <b>{overview ? overview.season.name : `赛季 ${seasonId}`}</b>
      </nav>

      <header className="season-head">
        <div>
          <div className="season-kicker">SEASON {seasonNumber}</div>
          <h1>赛季排期</h1>
          <div className="season-meta">
            {overview && (
              <>
                <span>{overview.season.weeks} 周</span>
                <span aria-hidden="true">·</span>
                <span>{rows.length} 项赛事</span>
                <span aria-hidden="true">·</span>
                <span>{overview.segments.length} 个轮次安排</span>
                <span className="season-status-pill">{revisionPill(overview.revisions)}</span>
                {view === "board" && hardTotal > 0 && (
                  <span className="season-conflict-pill">{hardTotal} 处必须解决</span>
                )}
                {view === "board" && <span>· 宽屏总览</span>}
              </>
            )}
          </div>
        </div>
        <div className="season-head-actions">
          <div className="season-view-switch" aria-label="视图切换">
            <button
              type="button"
              className={view === "calendar" ? "active" : undefined}
              aria-pressed={view === "calendar"}
              onClick={() => setSearchParams({ view: "calendar" })}
            >
              赛历视图
            </button>
            {/* 移动端不渲染宽屏入口：矩阵 1952px 起步，手机上只是横滚的缩略图 */}
            {!isMobile && (
              <button
                type="button"
                className={view === "board" ? "active" : undefined}
                aria-pressed={view === "board"}
                onClick={() => setSearchParams({ view: "board" })}
              >
                宽屏总览
              </button>
            )}
          </div>
          {!settled && (
            <button className="btn primary" type="button" onClick={openCalendarEditor}>
              编辑赛历
            </button>
          )}
          <button
            className="btn ghost"
            type="button"
            onClick={() => {
              setMsg(null);
              clearRuleImpact();
              if (!confirmLeaveEditor()) return;
              setEditorDirty(false);
              setCalendarEditorOpen(false);
              setRulesOpen(true);
            }}
          >
            规则
          </button>
          {view === "calendar" ? (
            <button className="btn" type="button" onClick={() => window.print()}>
              导出赛历图
            </button>
          ) : (
            <>
              <button className="btn" type="button" disabled={busy} onClick={() => openProposals("preview")}>
                看看三套排法
              </button>
              <button className="btn" type="button" disabled={busy} onClick={() => openProposals("save")}>
                保存为新版本
              </button>
              <button
                className="btn primary"
                type="button"
                disabled={publishDisabled}
                title={publishTitle}
                onClick={() => latestRevision && void publishRevision(latestRevision)}
              >
                公布
              </button>
            </>
          )}
        </div>
      </header>

      {/* 工作台状态条：赛季生命周期 / 最后同步 / 切换赛季 / 立即同步；没有赛季时也给同步入口 */}
      <SeasonStatusBar
        current={admin.current}
        seasons={admin.seasons}
        onSelect={(id) => {
          if (!confirmLeaveEditor()) return;
          setEditorDirty(false);
          navigate(`/admin/seasons/${id}/schedule`);
        }}
        onSync={onSync}
        syncing={admin.syncing}
        error={syncError}
      />

      {msg && <p className="muted">{msg}</p>}

      {/* 加载骨架：保留周卡/矩阵行列结构，不用居中 spinner（设计稿 §5） */}
      {loading && !overview && view === "calendar" && (
        <div className="sk-cal" aria-busy="true" aria-label="加载中">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="sk-week-card">
              <div className="sk-line sk-rail" />
              <div className="sk-days">
                {Array.from({ length: 7 }, (_, d) => (
                  <i key={d} />
                ))}
              </div>
              <div className="sk-line sk-lane" />
            </div>
          ))}
        </div>
      )}
      {loading && !overview && view === "board" && (
        <div className="sk-boardwrap" aria-busy="true" aria-label="加载中">
          <div className="sk-line sk-thead" />
          <div className="sk-line sk-row" />
          <div className="sk-line sk-row" />
        </div>
      )}

      {/* 错误态：总览拉不回来时给一句能指导动作的话 + 重试 */}
      {!loading && !overview && (
        <section className="card season-error">
          <h3>赛季总览加载失败</h3>
          <p className="muted">{msg ?? "网络异常，请稍后重试。"}</p>
          <button className="btn" type="button" onClick={() => void refresh()}>
            重试
          </button>
        </section>
      )}

      {overview && overview.segments.length === 0 && (
        <section className="card season-empty">
          <h3>本赛季还没有轮次安排</h3>
          <p className="muted">先到赛事页生成赛程与开球窗口，回这里看整季形状。</p>
          <Link className="btn" to="/admin">
            去赛事列表
          </Link>
        </section>
      )}

      {overview && rows.length > 0 && view === "calendar" && (
        <CalendarView
          overview={overview}
          lanes={lanes}
          violationsBySegment={violBySeg}
          selectedSegmentId={selectedSegmentId}
          onSelectSegment={setSelectedSegmentId}
        />
      )}

      {overview && rows.length > 0 && view === "board" && (
        <>
          {hardTotal > 0 && (
            <div className="sb-alert" role="alert">
              <strong>{hardTotal} 处时间冲突必须先解决</strong>
              <span>点任意红色格看两场间隔和可挪的时间。</span>
            </div>
          )}
          <p className="sb-note">
            {(() => {
              // 文案数字从几何常量推导（周数取当前赛季），不手写；约数向上取整到百位
              const weeks = overview.season.weeks;
              const comfortRound = Math.ceil(boardMinWidth(weeks, "comfort") / 100) * 100;
              const compactRound = Math.ceil(boardMinWidth(weeks, "compact") / 100) * 100;
              return (
                <>
                  宽屏总览视图：{weeks} 列并排，一屏排完约需 {comfortRound}px 宽（紧凑密度约 {compactRound}
                  px），不够宽时矩阵横向滚动；日常编辑请用
                  <button type="button" className="sb-note-link" onClick={() => setSearchParams({ view: "calendar" })}>
                    赛历视图（默认工作台）
                  </button>
                  。
                </>
              );
            })()}
          </p>
          <BoardView
            overview={overview}
            lanes={lanes}
            violationsBySegment={violBySeg}
            pins={overview.pins ?? []}
            busy={busy}
            ops={{ genPreview, commitCandidate, applySuggestion, publishRevision, restoreRevision }}
            onPin={openPin}
            onUnpin={(matchId) => void clearPin(matchId)}
            onExplain={openExplain}
          />
          {explainTarget != null && (
            <ExplainPanel
              key={explainTarget}
              matchId={explainTarget}
              matchLabel={placementMatchLabel(
                overview.placements.find((p) => p.matchId === explainTarget),
              )}
              data={explainData}
              loading={explainLoading}
              error={explainError}
              onClose={closeExplain}
            />
          )}
          {proposalModal && preview && (
            <ProposalSheet
              preview={preview}
              mode={proposalModal}
              busy={busy}
              onCommit={(cand, segmentIds) => commitCandidate(cand, segmentIds)}
              onClose={() => setProposalModal(null)}
            />
          )}
          {pinTarget && pinSeg && (
            <PinDialog
              key={pinTarget.matchId}
              matchId={pinTarget.matchId}
              matchLabel={placementMatchLabel(pinPlacement)}
              seg={pinSeg}
              placement={pinPlacement}
              busy={busy}
              error={msg}
              onClose={() => setPinTarget(null)}
              onConfirm={(input) => {
                void (async () => {
                  const ok = await setPin(pinTarget.matchId, {
                    segmentId: pinTarget.segmentId,
                    day: input.day,
                    time: input.time,
                    ...(input.note ? { note: input.note } : {}),
                  });
                  // 失败保持弹层打开，msg 里是服务端文案（R57）
                  if (ok) setPinTarget(null);
                })();
              }}
            />
          )}
        </>
      )}

      {calendarEditorOpen && (
        <CalendarEditor
          season={editorSeason}
          rows={admin.windows?.tournaments ?? []}
          seasons={admin.seasons}
          loading={admin.windowsLoading}
          error={admin.windowsError}
          onClose={() => {
            setCalendarEditorOpen(false);
            setEditorDirty(false);
          }}
          onDirtyChange={setEditorDirty}
          onSaved={async () => {
            await admin.loadWindows();
            await refresh();
          }}
        />
      )}

      <SeasonRulesDrawer
        open={rulesOpen}
        rules={rules}
        busy={busy}
        impact={ruleImpact}
        message={msg}
        onClose={() => setRulesOpen(false)}
        onPreview={(next) => void previewRules(next)}
        onSave={(next) => void saveRules(next)}
        onClearImpact={clearRuleImpact}
      />

      <div className={`season-toast${toast ? " show" : ""}`} role="status">
        {toast}
      </div>
    </div>
  );
}
