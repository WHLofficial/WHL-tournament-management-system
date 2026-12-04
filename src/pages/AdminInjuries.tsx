import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type {
  InjuryCandidatesResp,
  InjuryConfigResp,
  InjuryEventCandidateDTO,
  InjuryEventCandidatesResp,
  InjuryListResp,
  InjuryRecalcResp,
  InjuryStatusDTO,
} from "../../shared/types";
import { InjuryDrawer } from "../components/injury/InjuryDrawer";
import { InjuryEventPicker } from "../components/injury/InjuryEventPicker";
import { InjuryKpiRow } from "../components/injury/InjuryKpiRow";
import { InjuryPendingList } from "../components/injury/InjuryPendingList";
import { InjuryRecalcDialog } from "../components/injury/InjuryRecalcDialog";
import { InjuryRecordTable } from "../components/injury/InjuryRecordTable";
import { COPY } from "../components/injury/injuryCopy";
import {
  computeAutoSelection,
  currentWeekOf,
  drawerEventFromEvent,
  drawerEventFromInjury,
  filterInjuries,
  isActive,
  missTitle,
  modeOf,
  opponentOf,
  returnWeekOf,
  roundLabel,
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
  const [filters, setFilters] = useState<PageFilters>({
    tab: "active",
    q: "",
    tournamentId: null,
    teamId: null,
    mode: "all",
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

  const visibleRows = useMemo(() => filterInjuries(list, filters), [list, filters]);
  const tournaments = useMemo(() => tournamentOptions(list), [list]);
  const teams = useMemo(() => teamOptions(list), [list]);

  const activeCount = list.filter(isActive).length;
  const autoCount = list.filter((injury) => modeOf(injury) === "auto").length;
  const returnWeek = currentWeekOf(list) ?? 1;
  const returningCount = list.filter(
    (injury) => isActive(injury) && returnWeekOf(injury) === returnWeek,
  ).length;

  const activeId = session?.injury?.id ?? null;

  function resetFilters() {
    setFilters({ tab: "active", q: "", tournamentId: null, teamId: null, mode: "all" });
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

  async function requestRecalc(injury: InjuryStatusDTO) {
    setRecalcError(null);
    try {
      const resp = await api<InjuryCandidatesResp>(
        `/api/admin/injuries/candidates?eventId=${injury.eventId}`,
      );
      const injuryDay =
        resp.candidates.find((c) => c.matchId === injury.fromMatchId)?.dayIndex ??
        (injury.returnDay != null && injury.outDays != null
          ? injury.returnDay - injury.outDays
          : null);
      const nextIds = computeAutoSelection({
        candidates: resp.candidates,
        seasonId: injury.calendarSeasonId ?? 0,
        eventMatchId: injury.fromMatchId,
        injuryDay,
        outDays: injury.outDays ?? null,
      });
      const current = new Set(injury.misses.map((m) => m.matchId));
      const next = new Set(nextIds);
      const label = (matchId: number) => {
        const candidate = resp.candidates.find((c) => c.matchId === matchId);
        if (candidate) {
          return `${candidate.tournamentName} · ${roundLabel(
            candidate.stageKind,
            candidate.round,
          )} vs ${opponentOf(candidate, injury.teamId) ?? "—"}`;
        }
        const miss = injury.misses.find((m) => m.matchId === matchId);
        return miss ? missTitle(miss) : `#${matchId}`;
      };
      setRecalc({
        injury,
        added: nextIds.filter((id) => !current.has(id)).map(label),
        removed: [...current].filter((id) => !next.has(id)).map(label),
      });
    } catch (error) {
      setToast(errorText(error));
    }
  }

  async function confirmRecalc() {
    if (!recalc) return;
    setRecalcBusy(true);
    setRecalcError(null);
    try {
      await api<InjuryRecalcResp>(`/api/admin/injuries/${recalc.injury.id}/recalc`, {
        method: "POST",
        body: {},
      });
      setRecalc(null);
      await afterMutation(COPY.toast.recalculated);
    } catch (error) {
      const manual = error instanceof ApiError && error.code === "not_auto";
      setRecalcError(manual ? COPY.recalc.manual : errorText(error));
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
    <main className="container injury-shell">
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
            {(Object.keys(tabLabels) as InjuryTab[]).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={filters.tab === tab}
                className={`injury-tab ${filters.tab === tab ? "active" : ""}`}
                onClick={() => setFilters((prev) => ({ ...prev, tab }))}
              >
                {tabLabels[tab]}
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
          onClose={() => setSession(null)}
          onRecalcRequest={requestRecalc}
        />
      ) : null}

      {recalc ? (
        <InjuryRecalcDialog
          added={recalc.added}
          removed={recalc.removed}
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
