// 赛历编辑器（设计稿 §7.2–7.3）：赛季页右侧抽屉，管「窗口」——第几周、周几到周几。
// 表格按赛事分组；行内编辑只发改动字段（PATCH），锁定/已有排期的行禁止改删并说明原因。
// 三种批量入口：从上一赛季复制（按赛事类型映射）、按轮次范围批量生成、逐条新增。
// 窗口键（赛事/stream/轮次/回合）创建后不可变：要改键只能删了重建，所以行内不提供这些输入。
import { useEffect, useMemo, useRef, useState } from "react";
import type { CompetitionType, SeasonStatus, TournamentDTO } from "../../../shared/types";
import { api } from "../../api";
import {
  COMPETITION_TYPE_TEXT,
  STREAM_LABEL,
  type SeasonAdminDto,
  type SeasonTournamentWindowsDto,
  type SeasonWindowsDto,
  type SeasonWindowDto,
} from "./data";

/** 与 worker/lib/seasonWindows.ts 的 WINDOW_STREAMS 一致 */
const WINDOW_STREAMS = ["league", "playoff", "group", "elim", "qualifier"] as const;

type SeasonBrief = { id: number; name: string; weeks: number; status: SeasonStatus };

export type CalendarEditorProps = {
  season: SeasonBrief;
  /** GET /:id/windows 的分组结果（只含有窗口的赛事） */
  rows: SeasonTournamentWindowsDto[];
  /** 赛季下拉（克隆来源）；没有就隐藏复制入口的来源选择 */
  seasons?: SeasonAdminDto[];
  loading: boolean;
  /** 窗口列表加载失败的后端文案 */
  error: string | null;
  /** 关闭前若有未保存的行内改动，会先 confirm */
  onClose: () => void;
  /** 写操作成功后由页面重拉窗口与总览（编辑器不自己缓存服务端数据） */
  onSaved: () => void | Promise<void>;
  /** 行内草稿是否偏离原始行；页面据此在切赛季/规则/离开前拦一道 */
  onDirtyChange?: (dirty: boolean) => void;
  /** 可选的应用内确认框；不传时回退 window.confirm */
  ask?: (message: string) => Promise<boolean>;
};

function confirmWith(ask: CalendarEditorProps["ask"], message: string): Promise<boolean> | boolean {
  return ask ? ask(message) : window.confirm(message);
}

type RowDraft = { week: string; dayStart: string; dayEnd: string };

type AddForm = {
  tournamentId: string;
  stream: string;
  round: string;
  leg: string;
  week: string;
  dayStart: string;
  dayEnd: string;
};

type GenForm = {
  tournamentId: string;
  stream: string;
  roundFrom: string;
  roundTo: string;
  leg: string;
  startWeek: string;
  weekStep: string;
  dayStart: string;
  dayEnd: string;
};

function emptyAdd(): AddForm {
  return { tournamentId: "", stream: "league", round: "1", leg: "", week: "1", dayStart: "6", dayEnd: "7" };
}

function emptyGen(): GenForm {
  return {
    tournamentId: "",
    stream: "league",
    roundFrom: "1",
    roundTo: "1",
    leg: "",
    startWeek: "1",
    weekStep: "1",
    dayStart: "6",
    dayEnd: "7",
  };
}

/** 窗口自身值域同后端 validateWindowInput：周次在赛季内、起止天 1..7 且不倒挂 */
function windowValueError(seasonWeeks: number, v: { week: number; dayStart: number; dayEnd: number }): string | null {
  if (!Number.isInteger(v.week) || v.week < 1 || v.week > seasonWeeks) return `周次要在 1–${seasonWeeks} 之间`;
  if (!Number.isInteger(v.dayStart) || v.dayStart < 1 || v.dayStart > 7) return "起始天要在 1–7 之间";
  if (!Number.isInteger(v.dayEnd) || v.dayEnd < 1 || v.dayEnd > 7) return "结束天要在 1–7 之间";
  if (v.dayStart > v.dayEnd) return "起始天不能晚于结束天";
  return null;
}

function roundError(round: number): string | null {
  return Number.isInteger(round) && round >= 0 ? null : "轮次要是不小于 0 的整数";
}

/** 只认库里的 competition_type 枚举：后端克隆严格按类型映射，前端预览不按名称猜 */
const KNOWN_COMPETITION_TYPES = Object.keys(COMPETITION_TYPE_TEXT) as CompetitionType[];

function knownCompetitionType(type: string | null | undefined): CompetitionType | null {
  return type && (KNOWN_COMPETITION_TYPES as string[]).includes(type) ? (type as CompetitionType) : null;
}

export function windowRoundLabel(w: Pick<SeasonWindowDto, "stream" | "round" | "leg">): string {
  const stream = STREAM_LABEL[w.stream] ?? w.stream;
  const leg = w.leg ? ` · 第 ${w.leg} 回合` : "";
  return `${stream} 第 ${w.round} 轮${leg}`;
}

export function CalendarEditor({
  season,
  rows,
  seasons = [],
  loading,
  error: loadError,
  onClose,
  onSaved,
  onDirtyChange,
  ask,
}: CalendarEditorProps) {
  const [tournaments, setTournaments] = useState<TournamentDTO[]>([]);
  const [tournamentsError, setTournamentsError] = useState<string | null>(null);
  const [panel, setPanel] = useState<"add" | "generate" | "clone" | null>(null);
  const [drafts, setDrafts] = useState<Record<number, RowDraft>>({});
  const [rowBusy, setRowBusy] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [add, setAdd] = useState<AddForm>(emptyAdd);
  const [gen, setGen] = useState<GenForm>(emptyGen);
  const [cloneFromId, setCloneFromId] = useState("");
  const [cloneSource, setCloneSource] = useState<SeasonWindowsDto | null>(null);
  const [cloneLoading, setCloneLoading] = useState(false);
  const drawerRef = useRef<HTMLElement | null>(null);

  const settled = season.status === "settled";

  // 改回原值不算 dirty：只在草稿真的偏离服务端行时才拦确认 / 上报页面。
  // 放在 requestClose 之前：Esc / 遮罩 / 关闭按钮都读它。
  const dirty = rows.some((group) =>
    group.windows.some((w) => {
      const d = drafts[w.id];
      return Boolean(d) && (d.week !== String(w.week) || d.dayStart !== String(w.dayStart) || d.dayEnd !== String(w.dayEnd));
    }),
  );

  const loadTournaments = () => {
    setTournamentsError(null);
    api<{ tournaments?: TournamentDTO[] }>("/api/admin/tournaments")
      .then((body) => setTournaments(Array.isArray(body?.tournaments) ? body.tournaments : []))
      .catch((e) => {
        setTournaments([]);
        setTournamentsError(e instanceof Error ? e.message : "赛事列表加载失败");
      });
  };

  useEffect(() => {
    loadTournaments();
  }, []);

  // 当前赛季的赛事：新增/批量生成的赛事下拉只列本赛季，避免建出跨赛季窗口
  const seasonTournaments = useMemo(
    () => tournaments.filter((t) => t.seasonId === season.id),
    [tournaments, season.id],
  );

  const prevSeason = useMemo(() => {
    let prev: SeasonAdminDto | null = null;
    for (const s of seasons) {
      if (s.id === season.id) continue;
      if (s.id < season.id && (!prev || s.id > prev.id)) prev = s;
    }
    return prev;
  }, [seasons, season.id]);

  // 克隆预览严格镜像后端 planWindowClone：类型只认 competition_type，目标赛事取同类型里
  // id 最小的一个（后端 ORDER BY id，不是最新创建）；类型为空/未知一律算 missing，不按名称猜。
  const clonePreview = useMemo(() => {
    const targets = new Map<CompetitionType, TournamentDTO>();
    for (const t of seasonTournaments) {
      const type = knownCompetitionType(t.competitionType);
      if (!type) continue;
      const found = targets.get(type);
      if (!found || t.id < found.id) targets.set(type, t);
    }
    const existing = new Set<string>();
    for (const group of rows) {
      for (const w of group.windows) existing.add(`${group.tournamentId}|${w.stream}|${w.round}|${w.leg ?? 0}`);
    }
    const entries: { key: string; type: CompetitionType | null; target: TournamentDTO | null }[] = [];
    const seen = new Set<string>();
    let copyCount = 0;
    let skipCount = 0;
    let outOfRange = 0;
    for (const group of cloneSource?.tournaments ?? []) {
      const type = knownCompetitionType(group.competitionType);
      const key = type ?? `untyped:${group.tournamentId}`;
      const target = type ? (targets.get(type) ?? null) : null;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({ key, type, target });
      }
      if (!target) continue;
      for (const w of group.windows) {
        if (w.week > season.weeks) {
          outOfRange += 1;
          continue;
        }
        const windowKey = `${target.id}|${w.stream}|${w.round}|${w.leg ?? 0}`;
        if (existing.has(windowKey)) skipCount += 1;
        else {
          existing.add(windowKey);
          copyCount += 1;
        }
      }
    }
    return { entries, copyCount, skipCount, outOfRange };
  }, [cloneSource, seasonTournaments, rows, season.weeks]);

  const genRoundFrom = Number(gen.roundFrom);
  const genRoundTo = Number(gen.roundTo);
  const genCount =
    Number.isInteger(genRoundFrom) && Number.isInteger(genRoundTo) && genRoundTo >= genRoundFrom
      ? genRoundTo - genRoundFrom + 1
      : 0;
  const genStartWeek = Number(gen.startWeek);
  const genWeekStep = Number(gen.weekStep);
  const genLastWeek =
    genCount > 0 &&
    Number.isInteger(genStartWeek) &&
    genStartWeek >= 1 &&
    Number.isInteger(genWeekStep) &&
    genWeekStep >= 1
      ? genStartWeek + (genCount - 1) * genWeekStep
      : null;
  const genWeekError =
    genLastWeek !== null && genLastWeek > season.weeks
      ? `最后一条落在第 ${genLastWeek} 周，超出本赛季 ${season.weeks} 周`
      : null;

  const resetPanels = () => {
    setPanel(null);
    setError(null);
    setCloneSource(null);
  };

  const requestClose = () => {
    void (async () => {
      if (dirty && !(await confirmWith(ask, "有未保存的窗口改动，确定关闭？"))) return;
      onClose();
    })();
  };

  // 上报 dirty：页面据此在切赛季 / 打开规则 / 卸载前拦一道
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // 浏览器关页/刷新也要提示（SPA 内的路由切换由页面守）
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // 抽屉打开时把焦点拉进来（basic focus target）；背景此时已被遮罩挡住
  useEffect(() => {
    drawerRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") requestClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  async function withBusy(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  // 后端已写入成功时，刷新失败不能反噬成「保存失败」：保留成功提示，追加一句刷新警告
  const refreshAfterWrite = async () => {
    try {
      await onSaved();
    } catch {
      setNotice((prev) => `${prev ?? "操作成功"}；列表刷新失败，请手动刷新`);
    }
  };

  const draftOf = (w: SeasonWindowDto): RowDraft =>
    drafts[w.id] ?? { week: String(w.week), dayStart: String(w.dayStart), dayEnd: String(w.dayEnd) };

  const rowDirty = (w: SeasonWindowDto): boolean => {
    const d = drafts[w.id];
    if (!d) return false;
    return (
      d.week !== String(w.week) || d.dayStart !== String(w.dayStart) || d.dayEnd !== String(w.dayEnd)
    );
  };

  const updateDraft = (w: SeasonWindowDto, key: keyof RowDraft, value: string) => {
    setDrafts((prev) => ({
      ...prev,
      [w.id]: { ...(prev[w.id] ?? { week: String(w.week), dayStart: String(w.dayStart), dayEnd: String(w.dayEnd) }), [key]: value },
    }));
    setError(null);
    setNotice(null);
  };

  const saveRow = async (w: SeasonWindowDto) => {
    const d = draftOf(w);
    const week = Number(d.week);
    const dayStart = Number(d.dayStart);
    const dayEnd = Number(d.dayEnd);
    const invalid = windowValueError(season.weeks, { week, dayStart, dayEnd });
    if (invalid) {
      setError(invalid);
      return;
    }
    const body: { week?: number; dayStart?: number; dayEnd?: number } = {};
    if (week !== w.week) body.week = week;
    if (dayStart !== w.dayStart) body.dayStart = dayStart;
    if (dayEnd !== w.dayEnd) body.dayEnd = dayEnd;
    if (Object.keys(body).length === 0) return;
    setRowBusy(w.id);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/admin/seasons/${season.id}/windows/${w.id}`, { method: "PATCH", body });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[w.id];
        return next;
      });
      setNotice("已保存");
      await refreshAfterWrite();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存窗口失败");
    } finally {
      setRowBusy(null);
    }
  };

  const removeRow = async (w: SeasonWindowDto) => {
    if (!(await confirmWith(ask, `删除「${windowRoundLabel(w)}」的窗口？窗口上的阶段映射会一并删除。`))) return;
    setRowBusy(w.id);
    setError(null);
    setNotice(null);
    try {
      await api(`/api/admin/seasons/${season.id}/windows/${w.id}`, { method: "DELETE" });
      setNotice("已删除");
      await refreshAfterWrite();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除窗口失败");
    } finally {
      setRowBusy(null);
    }
  };

  const openAdd = () => {
    setPanel("add");
    setAdd({ ...emptyAdd(), tournamentId: seasonTournaments[0] ? String(seasonTournaments[0].id) : "" });
    setError(null);
    setNotice(null);
  };

  const openGenerate = () => {
    setPanel("generate");
    setGen({ ...emptyGen(), tournamentId: seasonTournaments[0] ? String(seasonTournaments[0].id) : "" });
    setError(null);
    setNotice(null);
  };

  const loadCloneSource = async (id: number) => {
    setCloneSource(null);
    setCloneLoading(true);
    setError(null);
    try {
      const body = await api<SeasonWindowsDto>(`/api/admin/seasons/${id}/windows`);
      setCloneSource(body);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取来源赛季窗口失败");
    } finally {
      setCloneLoading(false);
    }
  };

  const openClone = () => {
    setPanel("clone");
    setError(null);
    setNotice(null);
    const from = prevSeason ? String(prevSeason.id) : "";
    setCloneFromId(from);
    if (from) void loadCloneSource(Number(from));
    else setCloneSource(null);
  };

  const submitAdd = () =>
    withBusy(async () => {
      const tournamentId = Number(add.tournamentId);
      if (!Number.isInteger(tournamentId) || tournamentId <= 0) {
        setError("请选择本赛季的赛事");
        return;
      }
      const round = Number(add.round);
      const invalid =
        roundError(round) ??
        windowValueError(season.weeks, {
          week: Number(add.week),
          dayStart: Number(add.dayStart),
          dayEnd: Number(add.dayEnd),
        });
      if (invalid) {
        setError(invalid);
        return;
      }
      await api(`/api/admin/seasons/${season.id}/windows`, {
        method: "POST",
        body: {
          tournamentId,
          stream: add.stream,
          round,
          leg: add.leg === "" ? null : Number(add.leg),
          week: Number(add.week),
          dayStart: Number(add.dayStart),
          dayEnd: Number(add.dayEnd),
        },
      });
      resetPanels();
      setNotice("已新增窗口");
      await refreshAfterWrite();
    });

  const submitGenerate = () =>
    withBusy(async () => {
      const tournamentId = Number(gen.tournamentId);
      if (!Number.isInteger(tournamentId) || tournamentId <= 0) {
        setError("请选择本赛季的赛事");
        return;
      }
      const roundFrom = Number(gen.roundFrom);
      const roundTo = Number(gen.roundTo);
      const weekStep = Number(gen.weekStep);
      const invalid =
        roundError(roundFrom) ??
        roundError(roundTo) ??
        (roundTo < roundFrom ? "结束轮不能小于起始轮" : null) ??
        (Number.isInteger(weekStep) && weekStep >= 1 ? null : "每周步长要是不小于 1 的整数") ??
        windowValueError(season.weeks, {
          week: Number(gen.startWeek),
          dayStart: Number(gen.dayStart),
          dayEnd: Number(gen.dayEnd),
        }) ??
        genWeekError;
      if (invalid) {
        setError(invalid);
        return;
      }
      const r = await api<{ created: number; skipped: number }>(
        `/api/admin/seasons/${season.id}/windows/generate`,
        {
          method: "POST",
          body: {
            tournamentId,
            stream: gen.stream,
            roundFrom,
            roundTo,
            leg: gen.leg === "" ? null : Number(gen.leg),
            startWeek: Number(gen.startWeek),
            weekStep,
            dayStart: Number(gen.dayStart),
            dayEnd: Number(gen.dayEnd),
          },
        },
      );
      resetPanels();
      setNotice(`已生成 ${r.created} 条窗口${r.skipped ? `，跳过 ${r.skipped} 条已有` : ""}`);
      await refreshAfterWrite();
    });

  const submitClone = () =>
    withBusy(async () => {
      const fromSeasonId = Number(cloneFromId);
      if (!Number.isInteger(fromSeasonId) || fromSeasonId <= 0) {
        setError("请选择来源赛季");
        return;
      }
      const r = await api<{ created: number; skipped: number }>(
        `/api/admin/seasons/${season.id}/windows/clone`,
        { method: "POST", body: { fromSeasonId } },
      );
      resetPanels();
      setNotice(`已复制 ${r.created} 条窗口${r.skipped ? `，跳过 ${r.skipped} 条` : ""}`);
      await refreshAfterWrite();
    });

  const streamOptions = WINDOW_STREAMS.map((s) => (
    <option key={s} value={s}>
      {STREAM_LABEL[s]}
    </option>
  ));

  const legOptions = (
    <>
      <option value="">单回合</option>
      <option value="1">第 1 回合</option>
      <option value="2">第 2 回合</option>
    </>
  );

  const tournamentOptions = (
    <>
      <option value="">选择赛事</option>
      {seasonTournaments.map((t) => (
        <option key={t.id} value={t.id}>
          {t.name}
        </option>
      ))}
    </>
  );

  const days = (
    form: { dayStart: string; dayEnd: string },
    set: (patch: Partial<{ dayStart: string; dayEnd: string }>) => void,
  ) => (
    <>
      <label className="cal-editor-field">
        <span>起始天</span>
        <input
          type="number"
          min={1}
          max={7}
          value={form.dayStart}
          onChange={(e) => set({ dayStart: e.target.value })}
        />
      </label>
      <label className="cal-editor-field">
        <span>结束天</span>
        <input
          type="number"
          min={1}
          max={7}
          value={form.dayEnd}
          onChange={(e) => set({ dayEnd: e.target.value })}
        />
      </label>
    </>
  );

  return (
    <>
      {/* 全屏遮罩：挡住背后状态条/工具栏，点击等同请求关闭（dirty 时仍要 confirm） */}
      <div className="calendar-editor-backdrop" aria-hidden="true" onClick={requestClose} />
      <aside
        className="calendar-editor"
        role="dialog"
        aria-modal="true"
        aria-label="编辑赛历"
        tabIndex={-1}
        ref={drawerRef}
      >
      <header className="cal-editor-head">
        <div>
          <h2>编辑赛历</h2>
          <p className="muted">
            {season.name} · 共 {season.weeks} 周 · 窗口只定「第几周、周几到周几」，场次时刻仍由排法决定
          </p>
        </div>
        <button className="season-close" type="button" aria-label="关闭" onClick={requestClose}>
          ×
        </button>
      </header>

      {settled && (
        <p className="cal-editor-hint" role="status">
          本赛季已结算，窗口只读。
        </p>
      )}
      {notice && (
        <p className="cal-editor-notice" role="status">
          {notice}
        </p>
      )}
      {(loadError || error) && (
        <p className="cal-editor-error" role="alert">
          {error ?? loadError}
        </p>
      )}
      {tournamentsError && (
        <p className="cal-editor-hint">
          赛事列表加载失败（{tournamentsError}），新增/批量生成暂不可用。
          <button className="cal-editor-link" type="button" onClick={loadTournaments}>
            重试
          </button>
        </p>
      )}

      <div className="cal-editor-actions">
        <button className="btn" type="button" disabled={settled} onClick={openClone}>
          从上一赛季复制
        </button>
        <button className="btn" type="button" disabled={settled} onClick={openGenerate}>
          批量生成
        </button>
        <button className="btn" type="button" disabled={settled} onClick={openAdd}>
          新增窗口
        </button>
      </div>

      {panel === "clone" && (
        <section className="cal-editor-panel" aria-label="从上一赛季复制">
          <h3>从上一赛季复制</h3>
          <p className="cal-editor-hint">
            按赛事类型映射到本赛季的同类型赛事；目标赛季缺哪个类型，该类型整组跳过。
          </p>
          <label className="cal-editor-field">
            <span>来源赛季</span>
            <select
              value={cloneFromId}
              onChange={(e) => {
                setCloneFromId(e.target.value);
                const id = Number(e.target.value);
                if (Number.isInteger(id) && id > 0) void loadCloneSource(id);
                else setCloneSource(null);
              }}
            >
              <option value="">选择来源赛季</option>
              {seasons
                .filter((s) => s.id !== season.id)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
          </label>
          {cloneLoading && <p className="muted">正在读取来源窗口…</p>}
          {cloneSource && clonePreview.entries.length === 0 && (
            <p className="muted">来源赛季没有窗口，复制无事可做。</p>
          )}
          {cloneSource && clonePreview.entries.length > 0 && (
            <>
              <ul className="cal-editor-map">
                {clonePreview.entries.map((entry) => (
                  <li key={entry.key} className={entry.target ? undefined : "is-missing"}>
                    {entry.type ? COMPETITION_TYPE_TEXT[entry.type] : "类型未标注"} →{" "}
                    {entry.target ? entry.target.name : "缺少目标赛事"}
                  </li>
                ))}
              </ul>
              <p className="cal-editor-preview">
                将复制 {clonePreview.copyCount} 条 / 跳过 {clonePreview.skipCount} 条
              </p>
              {clonePreview.outOfRange > 0 && (
                <p className="cal-editor-error" role="alert">
                  有 {clonePreview.outOfRange} 条窗口超出本赛季 {season.weeks} 周，后端会整体拒绝本次复制。
                </p>
              )}
            </>
          )}
          <div className="cal-editor-panel-actions">
            <button
              className="btn primary"
              type="button"
              disabled={busy || cloneLoading || !cloneSource}
              onClick={() => void submitClone()}
            >
              确认复制
            </button>
            <button className="btn ghost" type="button" onClick={resetPanels}>
              取消
            </button>
          </div>
        </section>
      )}

      {panel === "generate" && (
        <section className="cal-editor-panel" aria-label="批量生成窗口">
          <h3>批量生成窗口</h3>
          <div className="cal-editor-grid">
            <label className="cal-editor-field">
              <span>赛事</span>
              <select value={gen.tournamentId} onChange={(e) => setGen({ ...gen, tournamentId: e.target.value })}>
                {tournamentOptions}
              </select>
            </label>
            <label className="cal-editor-field">
              <span>阶段</span>
              <select value={gen.stream} onChange={(e) => setGen({ ...gen, stream: e.target.value })}>
                {streamOptions}
              </select>
            </label>
            <label className="cal-editor-field">
              <span>起始轮</span>
              <input type="number" min={0} value={gen.roundFrom} onChange={(e) => setGen({ ...gen, roundFrom: e.target.value })} />
            </label>
            <label className="cal-editor-field">
              <span>结束轮</span>
              <input type="number" min={0} value={gen.roundTo} onChange={(e) => setGen({ ...gen, roundTo: e.target.value })} />
            </label>
            <label className="cal-editor-field">
              <span>回合</span>
              <select value={gen.leg} onChange={(e) => setGen({ ...gen, leg: e.target.value })}>
                {legOptions}
              </select>
            </label>
            <label className="cal-editor-field">
              <span>起始周</span>
              <input type="number" min={1} max={season.weeks} value={gen.startWeek} onChange={(e) => setGen({ ...gen, startWeek: e.target.value })} />
            </label>
            <label className="cal-editor-field">
              <span>每周步长</span>
              <input type="number" min={1} value={gen.weekStep} onChange={(e) => setGen({ ...gen, weekStep: e.target.value })} />
            </label>
            {days(gen, (patch) => setGen((prev) => ({ ...prev, ...patch })))}
          </div>
          {genCount > 0 && (
            <p
              className={genWeekError ? "cal-editor-error" : "cal-editor-preview"}
              role={genWeekError ? "alert" : undefined}
            >
              将生成 {genCount} 条窗口
              {genCount > 1 && genWeekStep > 1
                ? `，分别落在第 ${genStartWeek}、${genStartWeek + genWeekStep}… 周`
                : ""}
              {genWeekError ? `；${genWeekError}` : ""}
            </p>
          )}
          <div className="cal-editor-panel-actions">
            <button className="btn primary" type="button" disabled={busy || genCount === 0} onClick={() => void submitGenerate()}>
              确认生成
            </button>
            <button className="btn ghost" type="button" onClick={resetPanels}>
              取消
            </button>
          </div>
        </section>
      )}

      {panel === "add" && (
        <section className="cal-editor-panel" aria-label="新增窗口">
          <h3>新增窗口</h3>
          <div className="cal-editor-grid">
            <label className="cal-editor-field">
              <span>赛事</span>
              <select value={add.tournamentId} onChange={(e) => setAdd({ ...add, tournamentId: e.target.value })}>
                {tournamentOptions}
              </select>
            </label>
            <label className="cal-editor-field">
              <span>阶段</span>
              <select value={add.stream} onChange={(e) => setAdd({ ...add, stream: e.target.value })}>
                {streamOptions}
              </select>
            </label>
            <label className="cal-editor-field">
              <span>轮次</span>
              <input type="number" min={0} value={add.round} onChange={(e) => setAdd({ ...add, round: e.target.value })} />
            </label>
            <label className="cal-editor-field">
              <span>回合</span>
              <select value={add.leg} onChange={(e) => setAdd({ ...add, leg: e.target.value })}>
                {legOptions}
              </select>
            </label>
            <label className="cal-editor-field">
              <span>周次</span>
              <input type="number" min={1} max={season.weeks} value={add.week} onChange={(e) => setAdd({ ...add, week: e.target.value })} />
            </label>
            {days(add, (patch) => setAdd((prev) => ({ ...prev, ...patch })))}
          </div>
          <div className="cal-editor-panel-actions">
            <button className="btn primary" type="button" disabled={busy} onClick={() => void submitAdd()}>
              确认新增
            </button>
            <button className="btn ghost" type="button" onClick={resetPanels}>
              取消
            </button>
          </div>
        </section>
      )}

      {loading && <p className="muted">正在读取赛历窗口…</p>}
      {!loading && !loadError && rows.length === 0 && (
        <section className="cal-editor-empty">
          <h3>本赛季还没有窗口</h3>
          <p className="muted">窗口是「第几周、周几到周几」的排期格子。先从上一赛季复制，或按赛事轮次批量生成。</p>
          <div className="cal-editor-empty-actions">
            <button className="btn primary" type="button" disabled={settled} onClick={openClone}>
              {prevSeason ? `从 ${prevSeason.name} 复制上一赛季窗口` : "从上一赛季复制"}
            </button>
            <button className="btn" type="button" disabled={settled} onClick={openGenerate}>
              批量生成窗口
            </button>
          </div>
        </section>
      )}

      {rows.map((group) => (
        <section className="cal-editor-group" key={group.tournamentId}>
          <header className="cal-editor-group-head">
            <h3>{group.tournamentName}</h3>
            <span className="muted">
              {(group.competitionType &&
                (COMPETITION_TYPE_TEXT as Record<string, string>)[group.competitionType]) ??
                "未标注类型"}{" "}
              · {group.windows.length} 个窗口
            </span>
          </header>
          <table className="cal-editor-table">
            <thead>
              <tr>
                <th>轮次</th>
                <th>回合</th>
                <th>周次</th>
                <th>起止天</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {group.windows.map((w) => {
                const draft = draftOf(w);
                const editable = !w.lockedAt && !w.used && !settled;
                const reason = w.lockedAt ? "已锁定" : w.used ? "已有排期" : settled ? "赛季已结算" : null;
                return (
                  <tr key={w.id} className="cal-editor-row" data-window-id={w.id}>
                    <td>{windowRoundLabel(w)}</td>
                    <td>{w.leg ? `第 ${w.leg} 回合` : "—"}</td>
                    <td>
                      <input
                        className="cal-editor-week"
                        type="number"
                        min={1}
                        max={season.weeks}
                        value={draft.week}
                        disabled={!editable || rowBusy === w.id}
                        title={reason ?? undefined}
                        aria-label={`${windowRoundLabel(w)} 周次`}
                        onChange={(e) => updateDraft(w, "week", e.target.value)}
                      />
                    </td>
                    <td className="cal-editor-days">
                      <input
                        className="cal-editor-day-start"
                        type="number"
                        min={1}
                        max={7}
                        value={draft.dayStart}
                        disabled={!editable || rowBusy === w.id}
                        title={reason ?? undefined}
                        aria-label={`${windowRoundLabel(w)} 起始天`}
                        onChange={(e) => updateDraft(w, "dayStart", e.target.value)}
                      />
                      <span aria-hidden="true">–</span>
                      <input
                        className="cal-editor-day-end"
                        type="number"
                        min={1}
                        max={7}
                        value={draft.dayEnd}
                        disabled={!editable || rowBusy === w.id}
                        title={reason ?? undefined}
                        aria-label={`${windowRoundLabel(w)} 结束天`}
                        onChange={(e) => updateDraft(w, "dayEnd", e.target.value)}
                      />
                    </td>
                    <td>
                      <span className={`cal-editor-state${reason ? " is-locked" : ""}`}>{reason ?? "可编辑"}</span>
                      {w.matchCount > 0 && <span className="muted"> · {w.matchCount} 场</span>}
                    </td>
                    <td className="cal-editor-row-actions">
                      <button
                        className="btn ghost cal-editor-save"
                        type="button"
                        disabled={!editable || !rowDirty(w) || rowBusy === w.id}
                        onClick={() => void saveRow(w)}
                      >
                        保存
                      </button>
                      <button
                        className="btn ghost cal-editor-delete"
                        type="button"
                        disabled={!editable || rowBusy === w.id}
                        title={reason ?? undefined}
                        onClick={() => void removeRow(w)}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ))}
      </aside>
    </>
  );
}
