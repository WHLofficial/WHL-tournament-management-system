import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type {
  AdminInjuryMissDTO,
  InjuryCandidatesResp,
  InjuryConfigResp,
  InjuryEventCandidateDTO,
  InjuryEventCandidatesResp,
  InjuryListResp,
  InjuryRecalcResp,
  InjuryStatusDTO,
  InjuryWindowBacklog,
} from "../../shared/types";
import { weekOfAbsoluteDay } from "../../shared/injuryCalendar";
import { useTabParam } from "../lib/useTabParam";
import { InjuryDrawer } from "../components/injury/InjuryDrawer";
import { InjuryEventPicker } from "../components/injury/InjuryEventPicker";
import { InjuryKpiRow } from "../components/injury/InjuryKpiRow";
import { InjuryPendingList } from "../components/injury/InjuryPendingList";
import { InjuryRecalcDialog } from "../components/injury/InjuryRecalcDialog";
import { InjuryRecordTable } from "../components/injury/InjuryRecordTable";
import { COPY } from "../components/injury/injuryCopy";
import {
  drawerEventFromEvent,
  drawerEventFromInjury,
  filterInjuries,
  missTitle,
  modeOf,
  pageDayOf,
  teamOptions,
  tournamentOptions,
  type DrawerSession,
  type InjuryTab,
  type InjuryModeFilter,
  type PageFilters,
} from "../components/injury/injuryModel";

interface RecalcState {
  injury: InjuryStatusDTO;
  added: string[];
  removed: string[];
  skippedCount: number;
  partial: boolean;
  backlog: { live: number; finished: number } | null;
  done: boolean;
}

function backlogOf(backlog: InjuryWindowBacklog | null | undefined) {
  if (!backlog) return null;
  const live = backlog.liveMatchIds.length;
  const finished = backlog.finishedMatchIds.length;
  return live + finished > 0 ? { live, finished } : null;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "请求失败，请稍后重试。";
}

export function AdminInjuries() {
  const [list, setList] = useState<InjuryStatusDTO[]>([]);
  const [events, setEvents] = useState<InjuryEventCandidateDTO[]>([]);
  const [config, setConfig] = useState<InjuryConfigResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Omit<PageFilters, "tab">>({
    q: "",
    tournamentId: null,
    teamId: null,
    mode: "all",
  });
  const { tab, setTab } = useTabParam<InjuryTab>({
    tabs: ["active", "all", "healed"],
    fallback: "active",
  });
  const [session, setSession] = useState<DrawerSession | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [recalc, setRecalc] = useState<RecalcState | null>(null);
  const [recalcBusy, setRecalcBusy] = useState(false);
  const [recalcError, setRecalcError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const pendingRef = useRef<HTMLElement>(null);

  async function load(mode: "initial" | "refresh") {
    if (mode === "refresh") setRefreshing(true);
    else setLoading(true);
    setLoadError(null);
    try {
      const [injuries, pending, cfg] = await Promise.all([
        api<InjuryListResp>("/api/admin/injuries"),
        api<InjuryEventCandidatesResp>("/api/admin/injuries/events"),
        api<InjuryConfigResp>("/api/admin/injuries/config"),
      ]);
      setList(injuries.injuries);
      setEvents(pending.events);
      setConfig(cfg);
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void load("initial");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (toast == null) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const visibleRows = useMemo(
    () => filterInjuries(list, { ...filters, tab }),
    [list, filters, tab],
  );
  const tournaments = useMemo(() => tournamentOptions(list), [list]);
  const teams = useMemo(() => teamOptions(list), [list]);

  // lifecycle spec §11.3：伤停中只算 state==='active'（awaiting 已到复出日，不计入）。
  const activeCount = list.filter((injury) => injury.state === "active").length;
  const autoCount = list.filter((injury) => modeOf(injury) === "auto").length;
  const pageDay = pageDayOf(list);
  const returnWeek = pageDay != null ? weekOfAbsoluteDay(pageDay) : null;
  const returningCount =
    pageDay == null
      ? 0
      : list.filter(
          (injury) =>
            injury.state !== "healed" &&
            injury.returnDay != null &&
            injury.returnDay >= pageDay &&
            injury.returnDay <= pageDay + 6,
        ).length;

  const activeId = session?.injury?.id ?? null;

  function resetFilters() {
    setFilters({ q: "", tournamentId: null, teamId: null, mode: "all" });
    setTab("active");
  }

  function goPending() {
    const panel = pendingRef.current;
    if (!panel) return;
    panel.scrollIntoView?.({ behavior: "smooth", block: "start" });
    panel.classList.add("flash");
    window.setTimeout(() => panel.classList.remove("flash"), 900);
    window.setTimeout(() => panel.querySelector<HTMLButtonElement>("button")?.focus(), 220);
  }

  function openEventPicker() {
    if (events.length === 0) {
      setToast(COPY.noPendingEvents);
      return;
    }
    setPickerOpen(true);
  }

  function pickEvent(event: InjuryEventCandidateDTO) {
    setPickerOpen(false);
    setSession({ event: drawerEventFromEvent(event), injury: null, readOnly: false });
  }

  function openEdit(injury: InjuryStatusDTO) {
    setSession({ event: drawerEventFromInjury(injury), injury, readOnly: false });
  }

  function openView(injury: InjuryStatusDTO) {
    setSession({ event: drawerEventFromInjury(injury), injury, readOnly: true });
  }

  async function afterMutation(message: string) {
    setSession(null);
    setToast(message);
    await load("refresh");
  }

  function recalcLabels(
    injury: InjuryStatusDTO,
    misses: readonly AdminInjuryMissDTO[] | undefined,
    candidates: readonly AdminInjuryMissDTO[] | undefined = undefined,
  ) {
    const byId = new Map<number, AdminInjuryMissDTO>();
    for (const miss of injury.misses) byId.set(miss.matchId, miss);
    for (const miss of misses ?? []) byId.set(miss.matchId, miss);
    // dryRun 的新增场次还没写库，misses 里没有；用 candidates 补标签，避免弹窗显示 #id。
    for (const cand of candidates ?? []) byId.set(cand.matchId, cand);
    return (matchId: number) => {
      const miss = byId.get(matchId);
      return miss ? missTitle(miss) : `#${matchId}`;
    };
  }

  async function loadRecalcCandidates(
    injury: InjuryStatusDTO,
    ids: readonly number[],
  ): Promise<AdminInjuryMissDTO[]> {
    if (ids.length === 0) return [];
    try {
      const resp = await api<InjuryCandidatesResp>(
        `/api/admin/injuries/candidates?injuryId=${injury.id}`,
      );
      const wanted = new Set(ids);
      return resp.candidates.filter((c) => wanted.has(c.matchId));
    } catch {
      return [];
    }
  }

  function recalcErrorText(error: unknown): string {
    if (error instanceof ApiError) {
      if (error.code === "not_auto") return COPY.recalc.manual;
      if (error.code === "out_days_missing") return COPY.stateMissingDuration;
      if (error.code === "season_mapping_missing") return COPY.hints.seasonMappingMissing;
      if (error.code === "kickoff_missing") return COPY.hints.kickoffMissing;
    }
    return errorText(error);
  }

  async function requestRecalc(injury: InjuryStatusDTO) {
    if (recalcBusy) return;
    setRecalcError(null);
    setRecalcBusy(true);
    try {
      // lifecycle spec §11.5：先服务端 dryRun，不再拉 candidates 本地算 diff。
      const resp = await api<InjuryRecalcResp>(
        `/api/admin/injuries/${injury.id}/recalc`,
        { method: "POST", body: { dryRun: true } },
      );
      const missing = resp.added.filter(
        (id) => !injury.misses.some((m) => m.matchId === id) && !resp.misses.some((m) => m.matchId === id),
      );
      const candidates = await loadRecalcCandidates(injury, missing);
      const labelOf = recalcLabels(injury, resp.misses, candidates);
      setRecalc({
        injury,
        added: resp.added.map(labelOf),
        removed: resp.removed.map(labelOf),
        skippedCount: resp.skipped?.length ?? 0,
        partial: resp.partial === true,
        backlog: backlogOf(resp.windowBacklog),
        done: false,
      });
    } catch (error) {
      setToast(recalcErrorText(error));
    } finally {
      setRecalcBusy(false);
    }
  }

  async function confirmRecalc() {
    if (!recalc || recalcBusy) return;
    setRecalcBusy(true);
    setRecalcError(null);
    try {
      const resp = await api<InjuryRecalcResp>(
        `/api/admin/injuries/${recalc.injury.id}/recalc`,
        { method: "POST", body: {} },
      );
      const labelOf = recalcLabels(recalc.injury, resp.misses);
      setRecalc((prev) =>
        prev
          ? {
              ...prev,
              added: resp.added.map(labelOf),
              removed: resp.removed.map(labelOf),
              skippedCount: resp.skipped?.length ?? 0,
              partial: resp.partial === true,
              backlog: backlogOf(resp.windowBacklog),
              done: true,
            }
          : prev,
      );
      setSession(null);
      setToast(COPY.toast.recalculatedDiff(resp.added.length, resp.removed.length));
      await load("refresh");
    } catch (error) {
      setRecalcError(recalcErrorText(error));
    } finally {
      setRecalcBusy(false);
    }
  }

  const tabLabels: Record<InjuryTab, string> = COPY.tabs;
  const modeOptions: { value: InjuryModeFilter; label: string }[] = [
    { value: "all", label: COPY.filterModeAll },
    { value: "auto", label: COPY.modeAuto },
    { value: "manual", label: COPY.modeManual },
  ];

  return (
    <main id="main-content" tabIndex={-1} className="container injury-shell">
      <div className="injury-page-head">
        <h1>{COPY.h1}</h1>
        <button type="button" className="injury-primary" onClick={openEventPicker}>
          <span aria-hidden="true">+</span> {COPY.newInjury}
        </button>
      </div>

      <InjuryKpiRow
        activeCount={activeCount}
        pendingCount={events.length}
        returningCount={returningCount}
        returnWeek={returnWeek}
        autoCount={autoCount}
        onPendingClick={goPending}
      />

      <section className="injury-panel">
        <div className="injury-panel-head">
          <div className="injury-panel-title">
            <span>{COPY.panelRecords}</span>
            <span className="injury-count">{visibleRows.length}</span>
            {refreshing ? <span className="injury-refresh">{COPY.refresh}</span> : null}
          </div>
          <div className="injury-tabs" role="tablist" aria-label={COPY.tabsLabel}>
            {(Object.keys(tabLabels) as InjuryTab[]).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={`injury-tab ${tab === key ? "active" : ""}`}
                onClick={() => setTab(key)}
              >
                {tabLabels[key]}
              </button>
            ))}
          </div>
        </div>

        <div className="injury-toolbar">
          <div className="injury-search-field">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-4-4" />
            </svg>
            <input
              className="injury-search"
              type="search"
              value={filters.q}
              placeholder={COPY.searchPlaceholder}
              aria-label={COPY.searchPlaceholder}
              onChange={(event) => setFilters((prev) => ({ ...prev, q: event.target.value }))}
            />
          </div>
          <select
            className="injury-select"
            aria-label={COPY.filterTournamentAll}
            value={filters.tournamentId ?? ""}
            onChange={(event) =>
              setFilters((prev) => ({
                ...prev,
                tournamentId: event.target.value === "" ? null : Number(event.target.value),
              }))
            }
          >
            <option value="">{COPY.filterTournamentAll}</option>
            {tournaments.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <select
            className="injury-select"
            aria-label={COPY.filterTeamAll}
            value={filters.teamId ?? ""}
            onChange={(event) =>
              setFilters((prev) => ({
                ...prev,
                teamId: event.target.value === "" ? null : Number(event.target.value),
              }))
            }
          >
            <option value="">{COPY.filterTeamAll}</option>
            {teams.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <select
            className="injury-select"
            aria-label={COPY.filterModeAll}
            value={filters.mode}
            onChange={(event) =>
              setFilters((prev) => ({ ...prev, mode: event.target.value as InjuryModeFilter }))
            }
          >
            {modeOptions.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
          <button type="button" className="injury-reset" onClick={resetFilters}>
            {COPY.reset}
          </button>
        </div>

        {loadError ? (
          <div className="injury-error-banner" role="alert">
            <span>{loadError}</span>
            <button type="button" className="injury-row-action" onClick={() => void load("refresh")}>
              {COPY.retry}
            </button>
          </div>
        ) : loading && list.length === 0 ? (
          <div className="injury-skeleton" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="injury-empty">
            <strong>{COPY.emptyTitle}</strong>
            <p>{COPY.emptyBody}</p>
            <button type="button" className="injury-btn injury-btn-ghost" onClick={resetFilters}>
              {COPY.clearFilters}
            </button>
          </div>
        ) : (
          <InjuryRecordTable
            rows={visibleRows}
            activeId={activeId}
            onEdit={openEdit}
            onView={openView}
          />
        )}
      </section>

      <section className="injury-panel" ref={pendingRef}>
        <div className="injury-panel-head">
          <div className="injury-panel-title">
            <span>{COPY.panelPending}</span>
            <span className="injury-count">{events.length}</span>
          </div>
        </div>
        <InjuryPendingList events={events} onCreate={pickEvent} />
      </section>

      {pickerOpen ? (
        <InjuryEventPicker
          events={events}
          onSelect={pickEvent}
          onClose={() => setPickerOpen(false)}
        />
      ) : null}

      {session ? (
        <InjuryDrawer
          key={`${session.event.eventId}:${session.injury?.id ?? "new"}:${session.readOnly ? "ro" : "rw"}`}
          session={session}
          config={config}
          onSaved={(created) =>
            void afterMutation(created ? COPY.toast.created : COPY.toast.saved)
          }
          onRevoked={() => void afterMutation(COPY.toast.revoked)}
          onLifecycle={(message) => void afterMutation(message)}
          onClose={() => setSession(null)}
          onRecalcRequest={requestRecalc}
        />
      ) : null}

      {recalc ? (
        <InjuryRecalcDialog
          added={recalc.added}
          removed={recalc.removed}
          skippedCount={recalc.skippedCount}
          partial={recalc.partial}
          backlog={recalc.backlog}
          done={recalc.done}
          busy={recalcBusy}
          error={recalcError}
          onCancel={() => {
            if (!recalcBusy) {
              setRecalc(null);
              setRecalcError(null);
            }
          }}
          onConfirm={() => void confirmRecalc()}
        />
      ) : null}

      {toast ? (
        <div className="injury-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </main>
  );
}
