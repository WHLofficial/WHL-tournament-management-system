// 登记抽屉的单一状态：天数、伤名、自动/手动勾选、dirty、roll/save。
// spec §5.5：天数变化必须一次性完成「clamp → 伤名池 → 清空失效伤名 → 自动勾选 → 摘要」。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {
  injuryPoolForDays,
  type InjuryCatalogItem,
  type InjuryDrawV2,
} from "../../../shared/injuries";
import type {
  InjuryCalendarDTO,
  InjuryCalendarReason,
  InjuryCandidatesResp,
  InjuryConfigResp,
  InjuryHealResp,
  InjuryMissCandidateDTO,
  InjuryRandomSource,
  InjuryRollResp,
  InjurySaveResp,
  InjuryUnhealResp,
} from "../../../shared/types";
import { COPY } from "./injuryCopy";
import {
  computeAutoSelection,
  formatReturn,
  modeOf,
  type DrawerSession,
  type RegistrationMode,
} from "./injuryModel";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "请求失败，请稍后重试。";
}

function parseDays(raw: string): number | null {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) ? n : null;
}

function idsKey(ids: Iterable<number>): string {
  return [...ids].sort((a, b) => a - b).join(",");
}

export interface RegistrationOptions {
  session: DrawerSession;
  config: InjuryConfigResp | null;
  onSaved: (created: boolean) => void;
  onRevoked: () => void;
  /** heal / unheal / backfill 成功后由页面统一关抽屉、toast、刷新。 */
  onLifecycle: (message: string) => void;
  onClose: () => void;
}

export function useInjuryRegistration({
  session,
  config,
  onSaved,
  onRevoked,
  onLifecycle,
  onClose,
}: RegistrationOptions) {
  const injury = session.injury;
  const injuryId = injury?.id ?? null;
  const readOnly = session.readOnly;
  const maxOutDays = config?.maxOutDays ?? null;

  const [outDays, setOutDays] = useState(() =>
    injury?.outDays != null ? String(injury.outDays) : "",
  );
  const [injuryName, setInjuryName] = useState(() => injury?.injuryName ?? "");
  const [note, setNote] = useState(() => injury?.note ?? "");
  const [mode, setMode] = useState<RegistrationMode>(() =>
    injury ? modeOf(injury) : "auto",
  );
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set(injury?.misses.map((m) => m.matchId) ?? []),
  );
  const [candidates, setCandidates] = useState<InjuryMissCandidateDTO[]>([]);
  const [candidatesLoading, setCandidatesLoading] = useState(true);
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  const [calendar, setCalendar] = useState<InjuryCalendarDTO | null>(null);
  const [autoEligible, setAutoEligible] = useState(true);
  const [autoReason, setAutoReason] = useState<InjuryCalendarReason | null>(null);
  const [fallback, setFallback] = useState(false);
  const [randomSource, setRandomSource] = useState<InjuryRandomSource | null>(
    injury?.randomSource ?? null,
  );
  const [draw, setDraw] = useState<InjuryDrawV2 | null>(injury?.draw ?? null);
  const [rolling, setRolling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [healing, setHealing] = useState(false);
  const [unhealing, setUnhealing] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [rollError, setRollError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  const initial = useRef({
    outDays: injury?.outDays != null ? String(injury.outDays) : "",
    injuryName: injury?.injuryName ?? "",
    note: injury?.note ?? "",
    mode: injury ? modeOf(injury) : "auto",
    ids: idsKey(injury?.misses.map((m) => m.matchId) ?? []),
    fallback: false,
    randomSource: injury?.randomSource ?? null,
    draw: injury?.draw ?? null,
    calendar: null as InjuryCalendarDTO | null,
  });

  const outDaysNum = parseDays(outDays);
  const seasonId = injury?.calendarSeasonId ?? calendar?.seasonId ?? 0;

  // 窗口口径版本：新服务端返回 2，旧服务端缺省按 1（spec §5.3 / §19.4）。
  const windowVersion = config?.windowVersion ?? 1;

  const injuryDay = useMemo(() => {
    // lifecycle spec §11.2：已有登记优先读服务端 DTO 的 injuryDay，旧响应才回推；
    // 新建登记没有 DTO，才用候选里事件比赛当天的 dayIndex。
    if (injury?.injuryDay != null) return injury.injuryDay;
    const own = candidates.find((c) => c.matchId === session.event.matchId)?.dayIndex;
    if (own != null) return own;
    if (calendar) return calendar.injuryDay;
    if (injury?.returnDay != null && injury?.outDays != null) {
      // 旧响应反推 D：v2 的 R = D+N+1，v1 的 R = D+N；只用于兼容旧服务端。
      return windowVersion === 2
        ? injury.returnDay - injury.outDays - 1
        : injury.returnDay - injury.outDays;
    }
    return null;
  }, [candidates, calendar, injury, session.event.matchId, windowVersion]);

  const pool = useMemo<InjuryCatalogItem[]>(() => {
    if (outDaysNum == null) return [];
    if (maxOutDays != null && (outDaysNum < 1 || outDaysNum > maxOutDays)) return [];
    return injuryPoolForDays(outDaysNum);
  }, [outDaysNum, maxOutDays]);

  // 不变量 1（spec §3.2）：R = D + N + 1；R 由 D/N 现算，算不出时读服务端已归一的 return_day。
  const returnDay =
    injuryDay != null && outDaysNum != null
      ? injuryDay + outDaysNum + 1
      : (injury?.returnDay ?? null);
  const seasonEndsAfterReturn =
    calendar != null &&
    returnDay != null &&
    calendar.returnDay === returnDay &&
    calendar.seasonEndsAfterReturn;
  const returnLabel = formatReturn(returnDay) + (seasonEndsAfterReturn ? "（赛季结束后）" : "");

  const dirty = useMemo(() => {
    const first = initial.current;
    return (
      outDays !== first.outDays ||
      injuryName !== first.injuryName ||
      note !== first.note ||
      mode !== first.mode ||
      idsKey(selected) !== first.ids ||
      fallback !== first.fallback ||
      randomSource !== first.randomSource ||
      draw !== first.draw ||
      calendar !== first.calendar
    );
  }, [calendar, draw, fallback, injuryName, mode, note, outDays, randomSource, selected]);

  // 候选比赛：已有登记按 injuryId（自动登记取展示队、手动登记取受伤队），新建按事件队。
  // 转会后的自动登记缺阵行已挪到新队，候选必须跟着展示队走，否则新队独有比赛编辑不了。
  useEffect(() => {
    let cancelled = false;
    setCandidatesLoading(true);
    setCandidatesError(null);
    const path =
      injuryId != null
        ? `/api/admin/injuries/candidates?injuryId=${injuryId}`
        : `/api/admin/injuries/candidates?eventId=${session.event.eventId}`;
    api<InjuryCandidatesResp>(path)
      .then((resp) => {
        if (!cancelled) setCandidates(resp.candidates);
      })
      .catch((error) => {
        if (!cancelled) setCandidatesError(messageOf(error));
      })
      .finally(() => {
        if (!cancelled) setCandidatesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [injuryId, session.event.eventId]);

  // 候选晚到但天数已填：自动模式补一次勾选（已有勾选不覆盖）。
  useEffect(() => {
    if (mode !== "auto" || outDaysNum == null || injuryDay == null || candidates.length === 0) {
      return;
    }
    setSelected((prev) => {
      if (prev.size > 0) return prev;
      return new Set(
        computeAutoSelection({
          candidates,
          seasonId,
          eventMatchId: session.event.matchId,
          injuryDay,
          outDays: outDaysNum,
        }),
      );
    });
  }, [candidates, injuryDay, mode, outDaysNum, seasonId, session.event.matchId]);

  const changeOutDays = useCallback(
    (raw: string) => {
      if (readOnly) return;
      let next = raw;
      let days = parseDays(raw);
      if (days != null && maxOutDays != null) {
        if (days < 1) days = 1;
        if (days > maxOutDays) days = maxOutDays;
        if (String(days) !== raw) next = String(days);
      }
      setOutDays(next);
      setSaveError(null);
      if (days != null && injuryName && !injuryPoolForDays(days).some((i) => i.name === injuryName)) {
        setInjuryName("");
        setNameError(COPY.hints.pickName);
      } else if (days != null) {
        setNameError(null);
      }
      if (mode === "auto" && days != null) {
        setSelected(
          new Set(
            computeAutoSelection({
              candidates,
              seasonId,
              eventMatchId: session.event.matchId,
              injuryDay,
              outDays: days,
            }),
          ),
        );
      }
    },
    [candidates, injuryDay, injuryName, maxOutDays, mode, readOnly, seasonId, session.event.matchId],
  );

  const chooseInjuryName = useCallback(
    (name: string) => {
      if (readOnly) return;
      setInjuryName(name);
      setNameError(null);
      setSaveError(null);
    },
    [readOnly],
  );

  const switchMode = useCallback(
    (next: RegistrationMode) => {
      if (readOnly || next === mode) return;
      if (next === "auto") {
        if (autoEligible === false) return;
        const ok = typeof window.confirm === "function" ? window.confirm(COPY.confirms.switchAuto) : true;
        if (!ok) return;
        setMode("auto");
        setSelected(
          new Set(
            computeAutoSelection({
              candidates,
              seasonId,
              eventMatchId: session.event.matchId,
              injuryDay,
              outDays: outDaysNum,
            }),
          ),
        );
      } else {
        setMode("manual");
      }
      setSaveError(null);
    },
    [autoEligible, candidates, injuryDay, mode, outDaysNum, readOnly, seasonId, session.event.matchId],
  );

  const roll = useCallback(async () => {
    if (readOnly || rolling || healing || unhealing || backfilling) return;
    setRolling(true);
    setRollError(null);
    setSaveError(null);
    try {
      const resp = await api<InjuryRollResp>("/api/admin/injuries/roll", {
        method: "POST",
        body: { eventId: session.event.eventId, avoidInjuryName: injuryName || undefined },
      });
      setOutDays(String(resp.outDays));
      setInjuryName(resp.injuryName);
      setRandomSource(resp.source);
      setDraw(resp.draw);
      setCalendar(resp.calendar);
      setAutoEligible(resp.autoEligible);
      setAutoReason(resp.reason);
      setFallback(resp.fallback);
      setNameError(null);
      setSelected(new Set(resp.misses.map((m) => m.matchId)));
      setMode(resp.autoEligible ? "auto" : "manual");
      if (!resp.autoEligible) setSelected(new Set());
    } catch (error) {
      setRollError(messageOf(error));
    } finally {
      setRolling(false);
    }
  }, [injuryName, readOnly, rolling, session.event.eventId]);

  const save = useCallback(async () => {
    if (readOnly || saving || healing || unhealing || backfilling) return;
    if (outDaysNum == null || (maxOutDays != null && outDaysNum > maxOutDays)) return;
    if (!injuryName) {
      setNameError(COPY.hints.pickName);
      return;
    }
    if (maxOutDays != null && pool.length === 0) {
      setNameError(COPY.hints.poolEmpty(maxOutDays));
      return;
    }
    if (maxOutDays != null && !pool.some((item) => item.name === injuryName)) {
      setNameError(COPY.hints.pickName);
      return;
    }
    setSaving(true);
    setSaveError(null);
    const base = {
      injuryName,
      note: note.trim(),
      outDays: outDaysNum,
      autoExpand: mode === "auto",
      randomSource,
      draw,
    };
    try {
      if (injury) {
        await api<InjurySaveResp>(`/api/admin/injuries/${injury.id}`, {
          method: "PUT",
          body:
            mode === "manual"
              ? { ...base, missMatchIds: [...selected] }
              : base,
        });
      } else {
        await api<InjurySaveResp>("/api/admin/injuries", {
          method: "POST",
          body: {
            ...base,
            eventId: session.event.eventId,
            playerId: session.event.playerId ?? undefined,
            ...(mode === "manual" ? { missMatchIds: [...selected] } : {}),
          },
        });
      }
      onSaved(!injury);
    } catch (error) {
      setSaveError(messageOf(error));
    } finally {
      setSaving(false);
    }
  }, [
    backfilling,
    draw,
    healing,
    injury,
    injuryName,
    maxOutDays,
    mode,
    note,
    onSaved,
    outDaysNum,
    pool,
    randomSource,
    readOnly,
    saving,
    selected,
    session.event.eventId,
    session.event.playerId,
    unhealing,
  ]);

  const revoke = useCallback(async () => {
    if (!injury || readOnly || saving || healing || unhealing || backfilling) return;
    const ok =
      typeof window.confirm === "function" ? window.confirm(COPY.confirms.revoke) : true;
    if (!ok) return;
    setSaving(true);
    setSaveError(null);
    try {
      await api(`/api/admin/injuries/${injury.id}`, { method: "DELETE" });
      onRevoked();
    } catch (error) {
      setSaveError(messageOf(error));
    } finally {
      setSaving(false);
    }
  }, [backfilling, healing, injury, onRevoked, readOnly, saving, unhealing]);

  const heal = useCallback(async () => {
    if (!injury || readOnly || saving || healing || unhealing || backfilling) return;
    const pending = injury.misses.filter((m) => m.status === "pending").length;
    const question = pending > 0 ? COPY.heal.confirmVoid(pending) : COPY.heal.confirm;
    const ok = typeof window.confirm === "function" ? window.confirm(question) : true;
    if (!ok) return;
    setHealing(true);
    setSaveError(null);
    try {
      const resp = await api<InjuryHealResp>(`/api/admin/injuries/${injury.id}/heal`, {
        method: "POST",
        body: {},
      });
      onLifecycle(
        resp.voidedCount > 0 ? COPY.heal.voided(resp.voidedCount) : COPY.toast.healed,
      );
    } catch (error) {
      setSaveError(messageOf(error));
    } finally {
      setHealing(false);
    }
  }, [backfilling, healing, injury, onLifecycle, readOnly, saving, unhealing]);

  const unheal = useCallback(async () => {
    if (!injury || saving || healing || unhealing || backfilling) return;
    const ok =
      typeof window.confirm === "function" ? window.confirm(COPY.heal.undoConfirm) : true;
    if (!ok) return;
    setUnhealing(true);
    setSaveError(null);
    try {
      await api<InjuryUnhealResp>(`/api/admin/injuries/${injury.id}/unheal`, {
        method: "POST",
        body: {},
      });
      onLifecycle(COPY.toast.unhealed);
    } catch (error) {
      setSaveError(messageOf(error));
    } finally {
      setUnhealing(false);
    }
  }, [backfilling, healing, injury, onLifecycle, saving, unhealing]);

  const backfill = useCallback(async () => {
    if (!injury || readOnly || modeOf(injury) !== "auto") return;
    if (saving || healing || unhealing || backfilling) return;
    const ok =
      typeof window.confirm === "function" ? window.confirm(COPY.backfill.confirm) : true;
    if (!ok) return;
    setBackfilling(true);
    setSaveError(null);
    try {
      await api(`/api/admin/injuries/${injury.id}/backfill`, {
        method: "POST",
        body: { confirm: true },
      });
      onLifecycle(COPY.toast.backfilled);
    } catch (error) {
      setSaveError(messageOf(error));
    } finally {
      setBackfilling(false);
    }
  }, [backfilling, healing, injury, onLifecycle, readOnly, saving, unhealing]);

  const requestClose = useCallback(() => {
    if (saving || healing || unhealing || backfilling) return;
    if (dirty) {
      const ok =
        typeof window.confirm === "function" ? window.confirm(COPY.confirms.dirtyClose) : true;
      if (!ok) return;
    }
    onClose();
  }, [backfilling, dirty, healing, onClose, saving, unhealing]);

  const toggleMatch = useCallback(
    (matchId: number) => {
      if (readOnly) return;
      setMode("manual");
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(matchId)) next.delete(matchId);
        else next.add(matchId);
        return next;
      });
      setSaveError(null);
    },
    [readOnly],
  );

  const visibleCandidates = useMemo(
    () => candidates.filter((c) => c.matchId !== session.event.matchId),
    [candidates, session.event.matchId],
  );
  // 已有缺阵但不在候选里的场（转会前旧队/转会后的场次）：编辑态也要能看到并取消勾选，
  // 否则选中集合里带着看不见的 id，保存时用户无法把登记改对。
  const extraMisses = useMemo(() => {
    if (!injury) return [];
    const candidateIds = new Set(candidates.map((c) => c.matchId));
    return injury.misses.filter(
      (m) => m.matchId !== session.event.matchId && !candidateIds.has(m.matchId),
    );
  }, [candidates, injury, session.event.matchId]);

  return {
    readOnly,
    event: session.event,
    injury,
    maxOutDays,
    outDays,
    outDaysNum,
    setOutDays: changeOutDays,
    injuryName,
    chooseInjuryName,
    note,
    setNote: (value: string) => {
      if (!readOnly) setNote(value);
    },
    mode,
    switchMode,
    selected,
    toggleMatch,
    pool,
    poolError:
      maxOutDays != null && outDaysNum != null && pool.length === 0
        ? COPY.hints.poolEmpty(maxOutDays)
        : null,
    nameError,
    returnLabel,
    candidates: visibleCandidates,
    extraMisses,
    candidatesLoading,
    candidatesError,
    calendar,
    autoEligible,
    autoReason,
    fallback,
    rolling,
    rollError,
    roll,
    saving,
    healing,
    unhealing,
    backfilling,
    saveError,
    save,
    revoke,
    heal,
    unheal,
    backfill,
    dirty,
    requestClose,
  };
}

export type InjuryRegistration = ReturnType<typeof useInjuryRegistration>;
