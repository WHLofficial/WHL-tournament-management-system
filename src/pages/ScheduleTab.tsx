import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { confirmAction, toast } from "../lib/feedback";
import { stageTitle } from "../lib/stageTitle";
import type {
  CarryConfig,
  EntryDTO,
  EntrySource,
  MatchDTO,
  StageDTO,
  StageEntryDTO,
  StageRosterState,
  TournamentDetailDTO,
} from "../../shared/types";
import KnockoutStageView from "../components/KnockoutStageView";
import DraftSaveBar from "../components/DraftSaveBar";
import QualifierStageCard from "../components/QualifierStageCard";
import { BYE_NOTE } from "../../shared/matchNotes";
import { qualifierShape, QualifierError } from "../../worker/lib/qualifier";

const MATCH_STATUS: Record<MatchDTO["status"], string> = {
  pending: "未开打",
  live: "进行中",
  finished: "已完赛",
};

// 小组/循环排赛草稿：新增场次（可跨轮）+ 待删除场次，一次 PUT /matches/batch 提交
type SchedAdd = { round: number; homeId: number; awayId: number };
type SchedDraft = { adds: SchedAdd[]; deletes: number[] };

// 与 PUT /matches/batch 的上限对齐（worker/routes/admin/schedule.ts）
const BATCH_MAX = { adds: 64, deletes: 32, total: 96 };

const isPosInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0;

/** sessionStorage 里恢复的草稿形状校验（字段必须是正整数） */
function isSchedDraft(parsed: unknown): parsed is SchedDraft {
  if (typeof parsed !== "object" || parsed === null) return false;
  const d = parsed as SchedDraft;
  if (!Array.isArray(d.adds) || !Array.isArray(d.deletes)) return false;
  return (
    d.adds.every((a) => isPosInt(a?.round) && isPosInt(a?.homeId) && isPosInt(a?.awayId)) &&
    d.deletes.every(isPosInt)
  );
}

// 单淘轮次名：按剩余场次数命名（决赛/半决赛/1/4决赛…）
function elimRoundName(round: number, rounds: number): string {
  const slots = 2 ** (rounds - round);
  if (slots === 1) return "决赛";
  if (slots === 2) return "半决赛";
  if (slots === 4) return "1/4 决赛";
  return `1/${slots} 决赛`;
}

// 阶段名册（P1 Task 4/5）：管理详情已带 entries/rosterState（含 withdrawn），面板首屏直接用；
// 只有旧接口没带 entries（undefined）时才回退 GET /stages/:stageId/entries。
const ROSTER_SOURCE_LABEL: Record<EntrySource, string> = {
  initial: "报名默认",
  manual: "手动",
  range: "名次区间",
  cross: "跨组模板",
  promote: "晋级",
  backfill: "回填",
};

const ROSTER_STATE: Record<StageRosterState, { text: string; tone?: "muted" | "warn" | "danger" }> = {
  ok: { text: "名册正常" },
  empty: { text: "还没有名册", tone: "muted" },
  missing_initial: { text: "第一阶段名册不完整", tone: "warn" },
  matches_outside_roster: { text: "有场次用了名册外的队", tone: "danger" },
};

type LoopMode = "mirror" | "asymmetric";

// 阶段配置里的第二循环模式：缺省/非法 → asymmetric（spec §4.2）
const secondLoopModeOf = (stage: StageDTO): LoopMode =>
  (stage.config as { secondLoopMode?: string }).secondLoopMode === "mirror" ? "mirror" : "asymmetric";

// 生成响应（spec §7.1）：round_robin+loops=2 与 group 返回 { jobId }（异步任务，需轮询）；
// round_robin+loops=1 返回同步结果。用 'jobId' in res 判别，不固定形状。
type GenerateAsyncResult = { jobId: number; status: string };
type GenerateSyncResult = {
  created: number;
  rounds: number;
  balanced?: boolean;
};
type GenerateResponse = GenerateAsyncResult | GenerateSyncResult;

// job 状态查询响应（spec §6.4）
type ScheduleJobState = {
  id: number;
  kind: string;
  mode: LoopMode;
  status: "pending" | "running" | "done" | "failed";
  result: {
    balanced?: boolean;
    violations?: {
      hard: Array<{ entryId: number; kind: "streak" | "lastTwo"; side: "home" | "away"; rounds: number[] }>;
      soft: Array<{ entryId: number; kind: "firstTwo"; side: "home" | "away"; rounds: number[] }>;
    };
    asymmetric?: { nonMirrorRounds: number; swaps: number; ms: number };
    kickoffCleared?: number;
    warnings?: string[];
    // group 任务结果（P2-D）：跳过的小组与 hard 违例告警，均在 result 里
    skippedGroups?: string[];
  } | null;
  error: string | null;
};

export default function ScheduleTab({
  detail,
  reload,
}: {
  detail: TournamentDetailDTO;
  reload: () => void;
}) {
  const [matches, setMatches] = useState<MatchDTO[] | null>(null);
  const [qualifiers, setQualifiers] = useState<Record<string, number[]> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // 双循环异步生成的轮询基建：定时器登记 + 卸载标记，卸载时清定时器、停 setState（spec §8.2）
  const pollTimersRef = useRef<number[]>([]);
  const pollAbortedRef = useRef(false);
  const [retryGenerate, setRetryGenerate] = useState<{ stage: StageDTO; mode: LoopMode } | null>(null);
  const [reshuffleComplete, setReshuffleComplete] = useState<StageDTO | null>(null);

  useEffect(
    () => () => {
      pollAbortedRef.current = true;
      for (const t of pollTimersRef.current) window.clearTimeout(t);
    },
    []
  );

  const entryName = useMemo(() => {
    const byId = new Map<number, string>();
    for (const e of detail.entries) byId.set(e.id, e.teamName);
    return (entryId: number) => byId.get(entryId) ?? `#${entryId}`;
  }, [detail.entries]);

  const violationText = useCallback(
    (v: { entryId: number; kind: string; side: string; rounds: number[] }): string => {
      const side = v.side === "home" ? "主" : "客";
      const team = entryName(v.entryId);
      const span =
        v.rounds.length > 1 ? `${v.rounds[0]}–${v.rounds[v.rounds.length - 1]}` : `${v.rounds[0]}`;
      if (v.kind === "streak") return `${team} 第 ${span} 轮三连${side}`;
      if (v.kind === "firstTwo") return `${team} 第 ${span} 轮两${side}开始`;
      return `${team} 第 ${span} 轮两${side}结束`;
    },
    [entryName]
  );

  const refetch = useCallback(async () => {
    try {
      const b = await api<{ matches: MatchDTO[]; qualifiers?: Record<string, number[]> }>(
        `/api/admin/tournaments/${detail.tournament.id}/matches`
      );
      setMatches(b.matches);
      setQualifiers(b.qualifiers ?? null);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "加载赛程失败");
    }
  }, [detail.tournament.id]);

  useEffect(() => {
    refetch();
  }, [refetch]);

  const act = async (fn: () => Promise<void>, confirmText?: string) => {
    if (confirmText && !(await confirmAction(confirmText))) return;
    setBusy(true);
    setMessage(null);
    try {
      await fn();
      await refetch();
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const needEntries = detail.entries.length < 2;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = window.setTimeout(resolve, ms);
      pollTimersRef.current.push(t);
    });

  // 轮询双循环/小组生成任务（spec §6.6/§8.2）：1.5s 间隔、最多 60s；期间 busy=true（act 未返回）。
  // done → 展示结果（开球时间清理 / 违例告警）并交由 act 收尾刷新；failed → 双循环展示 error + 硬违例明细
  // 并挂「改用另一模式重试」；小组只展示 error（旧赛程保留）。组件卸载（pollAbortedRef）即停止轮询与 setState。
  const pollScheduleJob = async (stage: StageDTO, jobId: number, mode: LoopMode) => {
    setMessage("正在生成赛程…（后台运行）");
    const url = `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/schedule-jobs/${jobId}`;
    const deadline = Date.now() + 60000;
    for (;;) {
      if (Date.now() >= deadline) {
        throw new Error("生成超时：任务仍在后台运行，稍后刷新页面或重新生成查看结果");
      }
      await sleep(1500);
      if (pollAbortedRef.current) return;
      const job = await api<ScheduleJobState>(url);
      if (pollAbortedRef.current) return;
      if (job.status === "done") {
        const result = job.result ?? {};
        const parts: string[] = [];
        // group（P2-D）：结果字段在 job.result 里，不再走同步响应分支。
        // balanced 只在 loops=2 结果中出现；loops=1 没有违例（warnings 为空），
        // 不能仅凭 balanced===false 弹硬约束提示，必须真有违例文本才提示。
        if (stage.kind === "group") {
          const warnings = result.warnings ?? [];
          if (warnings.length > 0) {
            parts.push(
              result.balanced === false
                ? `赛程已生成，但部分组未满足硬约束：${warnings.join("；")}。`
                : `${warnings.join("；")}。`
            );
          }
          const skipped = result.skippedGroups ?? [];
          if (skipped.length > 0) {
            parts.push(`未生成：${skipped.join("、")}（不足 2 队）。`);
          }
          setMessage(parts.length > 0 ? parts.join("") : null);
          return; // act 收尾统一 refetch + reload
        }
        if ((result.kickoffCleared ?? 0) > 0) {
          parts.push(`已清空 ${result.kickoffCleared} 场已排的开球时间，需重新排期。`);
        }
        if (result.asymmetric && result.asymmetric.nonMirrorRounds === 0) {
          parts.push("赛程已生成，但未能做出不对称（第二循环仍为镜像）。");
        }
        const soft = result.violations?.soft ?? [];
        if (soft.length > 0) {
          parts.push(
            `赛程已生成；硬约束已满足，以下球队前两场同侧（可接受）：${soft.map(violationText).join("；")}。`
          );
        }
        setMessage(parts.length > 0 ? parts.join("") : null);
        return; // act 收尾统一 refetch + reload
      }
      if (job.status === "failed") {
        // group 失败只有 error（旧赛程保留），没有「改用另一模式重试」入口
        if (stage.kind === "group") {
          setMessage(`赛程未生成：${job.error ?? "未知原因"}。旧赛程保持不变。`);
          return;
        }
        setRetryGenerate({ stage, mode: mode === "asymmetric" ? "mirror" : "asymmetric" });
        const hard = job.result?.violations?.hard ?? [];
        const detailText =
          hard.length > 0 ? hard.map(violationText).join("；") : (job.error ?? "未知原因");
        setMessage(`赛程未生成：仍有硬约束违例：${detailText}。旧赛程保持不变。`);
        return;
      }
    }
  };

  const generate = (stage: StageDTO, mode?: LoopMode, confirm = true) =>
    act(
      async () => {
        const isDouble =
          stage.kind === "round_robin" && (stage.config as { loops?: number }).loops === 2;
        const res = await api<GenerateResponse>(
          `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/generate`,
          isDouble
            ? { method: "POST", body: { mode: mode ?? secondLoopModeOf(stage) } }
            : { method: "POST" }
        );
        // 双循环：异步任务，轮询 job 直到 done/failed（spec §6.6）
        if ("jobId" in res) {
          await pollScheduleJob(stage, res.jobId, mode ?? secondLoopModeOf(stage));
          return;
        }
        // 同步结果：group 已改后台任务（见 pollScheduleJob），这里只剩单循环均衡降级提示
        if (res.balanced === false) {
          setMessage(
            "赛程已生成，但当前队数下无法做到每队前两场一主一客、后两场一主一客（如 4 队单循环），已尽量均衡。"
          );
        }
      },
      confirm ? "将清空该阶段全部未开打的场次并重新生成，确认？" : undefined
    );

  const draw = (stage: StageDTO) =>
    act(
      () =>
        api(`/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/draw`, {
          method: "POST",
        }),
      "重新抽签将随机重新分组（已生成的组内赛程需重新生成），确认？"
    );

  const editable = detail.tournament.status === "draft" || detail.tournament.status === "registering";

  const removeStage = (stage: StageDTO) =>
    act(
      () =>
        api(`/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}`, {
          method: "DELETE",
        }),
      `删除「${stageTitle[stage.kind]}」阶段将连同其全部场次一起删除，确认？`
    );

  const clearStage = (stage: StageDTO) =>
    act(
      () =>
        api(`/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/matches`, {
          method: "DELETE",
        }),
      "将清除该阶段全部未开打的场次，确认？"
    );

  const completeDouble = (stage: StageDTO, seed?: number) => {
    const mode = secondLoopModeOf(stage);
    return act(
      async () => {
        const res = await api<{ ok: boolean; mode: string; kickoffCleared?: number }>(
          `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/complete-double`,
          { method: "POST", body: seed === undefined ? { mode } : { mode, seed } }
        );
        // 非对称成功后提供「换一种排法」：新 seed 重发得到不同 order（spec §8.1）
        setReshuffleComplete(res.mode === "asymmetric" ? stage : null);
        if ((res.kickoffCleared ?? 0) > 0) {
          setMessage(`已清空 ${res.kickoffCleared} 场已排的开球时间，需重新排期。`);
        }
      },
      `将按${mode === "mirror" ? "对称" : "非对称"}模式重排第二循环轮次、主客对调，并覆盖第二循环未开打的场次；已排的开球时间会被清空。确认？`
    );
  };

  return (
    <div className="schedule-tab">
      {message && (
        <p className="error">
          {message}
          {retryGenerate && !busy && (
            <>
              {" "}
              <button
                onClick={() => {
                  const r = retryGenerate;
                  setRetryGenerate(null);
                  generate(r.stage, r.mode, false);
                }}
              >
                改用{retryGenerate.mode === "mirror" ? "对称" : "非对称"}模式重试
              </button>
            </>
          )}
        </p>
      )}
      {reshuffleComplete && !busy && (
        <p className="muted">
          想换一种排法？
          <button
            onClick={() => {
              const s = reshuffleComplete;
              setReshuffleComplete(null);
              completeDouble(s, Math.floor(Math.random() * 4294967296));
            }}
          >
            换一种排法
          </button>
        </p>
      )}
      {detail.stages.length === 0 && (
        <p className="muted card">
          {needEntries
            ? "报名不足 2 支，先去「报名」页添加参赛球队，再在这里搭阶段。"
            : "还没有任何阶段：这是空白赛制，用下方「添加阶段」搭出第一阶段。"}
        </p>
      )}
      {detail.stages.map((stage) => (
        <StageBlock
          key={stage.id}
          detail={detail}
          stage={stage}
          matches={(matches ?? []).filter((m) => m.stageId === stage.id)}
          qualifiers={qualifiers?.[String(stage.id)]}
          busy={busy}
          editable={editable}
          onRefresh={() => {
            refetch();
            reload();
          }}
          onGenerate={() => generate(stage)}
          onDraw={stage.kind === "group" ? () => draw(stage) : undefined}
          onCompleteDouble={
            stage.kind === "round_robin" ? () => completeDouble(stage) : undefined
          }
          onDelete={editable ? () => removeStage(stage) : undefined}
          onClear={editable ? () => clearStage(stage) : undefined}
        />
      ))}
      {editable && (
        <AddStageForm
          detail={detail}
          busy={busy}
          onAdded={() => {
            refetch();
            reload();
          }}
        />
      )}
    </div>
  );
}

function StageBlock({
  detail,
  stage,
  matches,
  qualifiers,
  busy,
  editable,
  onRefresh,
  onGenerate,
  onDraw,
  onCompleteDouble,
  onDelete,
  onClear,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  matches: MatchDTO[];
  qualifiers?: number[];
  busy: boolean;
  editable: boolean;
  onRefresh: () => void;
  onGenerate: () => void;
  onDraw?: () => void;
  onCompleteDouble?: () => void;
  onDelete?: () => void;
  onClear?: () => void;
}) {
  const cfg = stage.config as {
    loops?: number;
    legs?: number;
    group_count?: number;
  };
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameErr, setNameErr] = useState<string | null>(null);
  const draftKey = `whl.sched.draft.${detail.tournament.id}.${stage.id}`;
  const [draft, setDraft] = useState<SchedDraft | null>(() => {
    try {
      const raw = window.sessionStorage.getItem(draftKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      return isSchedDraft(parsed) ? parsed : null;
    } catch {
      return null;
    }
  });
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftErr, setDraftErr] = useState<string | null>(null);
  // 名册面板：管理详情已带全量名册（含 withdrawn）与健康度；旧接口缺 entries 时才在挂载时补拉
  const [roster, setRoster] = useState<StageEntryDTO[] | null>(stage.entries ?? null);
  const [rosterState, setRosterState] = useState<StageRosterState | null>(stage.rosterState ?? null);
  const [rosterErr, setRosterErr] = useState<string | null>(null);
  const [rosterOpen, setRosterOpen] = useState(false);
  const rosterSeqRef = useRef(0);
  const loadRoster = useCallback(async () => {
    const seq = ++rosterSeqRef.current;
    try {
      const body = await api<{ entries: StageEntryDTO[]; rosterState: StageRosterState }>(
        `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/entries`
      );
      if (seq !== rosterSeqRef.current) return;
      setRoster(body.entries);
      setRosterState(body.rosterState);
      setRosterErr(null);
    } catch (e) {
      if (seq !== rosterSeqRef.current) return;
      setRosterErr(e instanceof Error ? e.message : "加载名册失败");
    }
  }, [detail.tournament.id, stage.id]);
  useEffect(() => {
    if (stage.entries === undefined) loadRoster();
  }, [loadRoster, stage.entries]);
  // 父详情 reload（如别处改了名册）后同步一次；本页写操作走 onReload，不会被这条覆盖
  useEffect(() => {
    if (stage.entries === undefined) return;
    setRoster(stage.entries);
    setRosterState(stage.rosterState ?? null);
  }, [stage.entries, stage.rosterState]);
  const rosterCount = roster ? roster.filter((r) => r.status === "active").length : null;
  useEffect(() => {
    if (draft) window.sessionStorage.setItem(draftKey, JSON.stringify(draft));
    else window.sessionStorage.removeItem(draftKey);
  }, [draft, draftKey]);
  const draftOverLimit =
    draft != null &&
    (draft.adds.length > BATCH_MAX.adds ||
      draft.deletes.length > BATCH_MAX.deletes ||
      draft.adds.length + draft.deletes.length > BATCH_MAX.total);
  const displayName =
    stage.name ||
    (stageTitle[stage.kind] +
      (stage.kind === "round_robin"
        ? cfg.loops === 2
          ? "（双循环）"
          : "（单循环）"
        : stage.kind === "elim" && cfg.legs === 2
          ? "（两回合）"
          : stage.kind === "group"
            ? `（${cfg.group_count ?? 4} 组）`
            : ""));
  const commitName = async () => {
    setRenaming(false);
    const v = nameDraft.trim();
    if (v === (stage.name ?? "")) return;
    setNameErr(null);
    try {
        // api() 会自己 JSON.stringify，这里传对象即可；pre-stringify 会双重序列化，
        // 服务端拿到字符串取不到 name，改名被存成空回退默认名
        await api(
          `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/name`,
          { method: "PATCH", body: { name: v } }
        );
      onRefresh();
    } catch (e) {
      setNameErr(e instanceof Error ? e.message : String(e));
    }
  };
  const commitDraft = (next: SchedDraft) =>
    setDraft(next.adds.length > 0 || next.deletes.length > 0 ? next : null);
  const saveDraft = async () => {
    if (!draft || draftSaving) return;
    setDraftSaving(true);
    setDraftErr(null);
    try {
      await api(
        `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/matches/batch`,
        {
          method: "PUT",
          body: {
            adds: draft.adds.map((a) => ({
              round: a.round,
              homeEntryId: a.homeId,
              awayEntryId: a.awayId,
            })),
            deleteIds: draft.deletes,
          },
        }
      );
      setDraft(null);
      onRefresh();
    } catch (e) {
      setDraftErr(e instanceof Error ? e.message : "保存失败");
    } finally {
      setDraftSaving(false);
    }
  };
  const discardDraft = () => {
    setDraft(null);
    setDraftErr(null);
  };
  const rounds = matches.reduce((mx, m) => Math.max(mx, m.round), 0);
  const roundBuckets = useMemo(() => {
    // 季军赛与决赛同轮，单独成组显示标题
    const map = new Map<string, { round: number; third: boolean; list: MatchDTO[] }>();
    for (const m of matches) {
      const key = `${m.round}:${m.note === "季军赛" ? 1 : 0}`;
      const bucket = map.get(key) ?? { round: m.round, third: m.note === "季军赛", list: [] };
      bucket.list.push(m);
      map.set(key, bucket);
    }
    for (const bucket of map.values()) {
      bucket.list.sort((a, b) => a.slot - b.slot || (a.leg ?? 1) - (b.leg ?? 1));
    }
    return [...map.values()].sort(
      (a, b) => a.round - b.round || Number(a.third) - Number(b.third),
    );
  }, [matches]);

  // 轮次标题与排期页同口径：有 stage_round_window 映射就用 displayRound
  //（决赛阶段接在预赛之后，S9 = 15..20），没导赛历的阶段仍显示阶段内轮次。
  const displayRoundOf = new Map((stage.roundDisplay ?? []).map((r) => [r.round, r.displayRound]));
  const roundName = (r: number) => {
    if (stage.kind === "elim") return elimRoundName(r, rounds || 1);
    const display = displayRoundOf.get(r);
    return `第 ${display ?? r} 轮`;
  };

  return (
    <section className="card stage-block">
      <div className="stage-head">
        <h3>
          {renaming ? (
            <input aria-label="阶段名称"
              className="stage-rename-input"
              autoFocus
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitName();
                if (e.key === "Escape") {
                  setRenaming(false);
                  setNameDraft("");
                }
              }}
            />
          ) : (
            displayName
          )}
        </h3>
        <div className="stage-actions">
          {nameErr && <span className="error">{nameErr}</span>}
          <button
            className="btn btn-ghost"
            onClick={() => {
              const next = !rosterOpen;
              setRosterOpen(next);
              if (next) loadRoster();
            }}
            aria-expanded={rosterOpen}
            title={
              rosterErr && !rosterOpen
                ? `名册加载失败：${rosterErr}`
                : "查看本赛事全部报名队，勾选加入或移出本阶段名册"
            }
          >
            名册{rosterCount != null ? ` ${rosterCount}` : ""}
            {rosterErr && !rosterOpen ? " ⚠" : ""}
          </button>
          <button
            className="btn btn-ghost"
            onClick={() => {
              setNameDraft(stage.name ?? "");
              setRenaming(true);
            }}
            disabled={renaming}
            title="改阶段显示名（公开页轮次前缀），留空恢复默认"
          >
            改名
          </button>
          {stage.kind !== "qualifier" && (
            <StageConfigEditor
              detail={detail}
              stage={stage}
              onSaved={onRefresh}
              locked={stage.kind === "elim" && matches.length > 0}
            />
          )}
          {stage.kind === "group" && (
            <button className="btn" onClick={onDraw} disabled={busy}>
              随机抽签
            </button>
          )}
          {stage.kind !== "elim" && stage.kind !== "qualifier" && (
            <button className="btn" onClick={onGenerate} disabled={busy}>
              自动生成赛程
            </button>
          )}
          {stage.kind === "round_robin" && onCompleteDouble && (
            <button
              className="btn"
              onClick={onCompleteDouble}
              disabled={busy}
              title="以第一循环为镜像补齐/重排第二循环（主客对调）"
            >
              补全双循环
            </button>
          )}
          {editable && (
            <>
              {stage.kind !== "qualifier" && matches.length > 0 && (
                <button
                  className="btn"
                  onClick={onClear}
                  disabled={busy}
                  title="清除该阶段全部未开打的场次"
                >
                  清除赛程
                </button>
              )}
              <button
                className="btn btn-danger-ghost"
                onClick={onDelete}
                disabled={busy}
                title="删除整个阶段（连同其全部场次）"
              >
                删除阶段
              </button>
            </>
          )}
        </div>
      </div>
      {stage.autofillHint && <p className="stage-hint muted">{stage.autofillHint}</p>}

      {rosterOpen && (
        <StageRosterPanel
          detail={detail}
          stage={stage}
          roster={roster}
          rosterState={rosterState}
          loadErr={rosterErr}
          onReload={loadRoster}
        />
      )}

      {stage.kind === "group" && (
        <GroupOverview
          detail={detail}
          stage={stage}
          busy={busy}
          editable={editable}
          onRefresh={onRefresh}
        />
      )}

      {/* 资格赛按 treeNo 分成 Q 棵小树，由 QualifierStageCard 单独渲染（落位/清空/晋级都在卡内） */}
      {stage.kind === "qualifier" ? (
        <QualifierStageCard
          detail={detail}
          stage={stage}
          matches={matches}
          busy={busy}
          editable={editable}
          onRefresh={onRefresh}
        />
      ) : stage.kind === "elim" ? (
        <KnockoutStageView
          detail={detail}
          stage={stage}
          matches={matches}
          qualifiers={qualifiers}
          busy={busy}
          onRefresh={onRefresh}
        />
      ) : matches.length === 0 ? (
        <p className="muted">
          还没有场次。
          {stage.kind === "group"
            ? "先随机抽签或在下方点队名旁的组别字母手动分组，再生成小组赛程。"
            : "点右上角自动生成赛程。"}
        </p>
      ) : (
        roundBuckets.map(({ round, third, list }) => (
          <div key={`${round}:${third ? 1 : 0}`} className="round-group">
            <h4 className="round-title">
              {third ? "季军赛" : roundName(round)}
            </h4>
            <table>
              <tbody>
                {list.map((m) => (
                  <MatchRow
                    key={m.id}
                    match={m}
                    canDelete={
                      stage.kind !== "elim" &&
                      m.status === "pending" &&
                      m.note !== BYE_NOTE &&
                      m.homeEntryId !== null
                    }
                    pendingDelete={draft?.deletes.includes(m.id) ?? false}
                    onDeleteDraft={() =>
                      commitDraft({
                        adds: draft?.adds ?? [],
                        deletes: [...(draft?.deletes ?? []), m.id],
                      })
                    }
                    onUndoDelete={() =>
                      commitDraft({
                        adds: draft?.adds ?? [],
                        deletes: (draft?.deletes ?? []).filter((id) => id !== m.id),
                      })
                    }
                  />
                ))}
              </tbody>
            </table>
          </div>
        ))
      )}

      {stage.kind !== "elim" && draft && draft.adds.length + draft.deletes.length > 0 && (
        <DraftSaveBar
          label={
            draftOverLimit
              ? `新增 ${draft.adds.length} 场 · 删除 ${draft.deletes.length} 场（超出单批上限，请分批保存）`
              : `新增 ${draft.adds.length} 场 · 删除 ${draft.deletes.length} 场`
          }
          saving={draftSaving}
          saveDisabled={draftOverLimit}
          error={draftErr}
          onSave={saveDraft}
          onDiscard={discardDraft}
        />
      )}
      {(stage.kind === "round_robin" || stage.kind === "group") && (
        <ManualForm
          detail={detail}
          stage={stage}
          matches={matches}
          busy={busy}
          saving={draftSaving}
          adds={draft?.adds ?? []}
          onAdd={(add) =>
            commitDraft({ adds: [...(draft?.adds ?? []), add], deletes: draft?.deletes ?? [] })
          }
          onRemoveAdd={(index) =>
            commitDraft({
              adds: (draft?.adds ?? []).filter((_, i) => i !== index),
              deletes: draft?.deletes ?? [],
            })
          }
          deletes={draft?.deletes ?? []}
        />
      )}
    </section>
  );
}

// 阶段名册面板：列表只读 detail.entries（本赛事全部报名队），checkbox 状态取合并后的名册行。
// 不做乐观勾选：每行独立 pending，成功重新 GET，失败显示服务端 message（409 原文）。
function StageRosterPanel({
  detail,
  stage,
  roster,
  rosterState,
  loadErr,
  onReload,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  roster: StageEntryDTO[] | null;
  rosterState: StageRosterState | null;
  loadErr: string | null;
  onReload: () => Promise<void>;
}) {
  const [pending, setPending] = useState<Set<number>>(new Set());
  const [rowErr, setRowErr] = useState<Map<number, string>>(new Map());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkErr, setBulkErr] = useState<string | null>(null);
  // 所有写请求共用一条队列：批量与单队串行，避免并发分配 seed 撞号
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const serialize = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = queueRef.current.then(fn, fn);
    queueRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);
  const byEntry = useMemo(() => {
    const m = new Map<number, StageEntryDTO>();
    for (const row of roster ?? []) m.set(row.entryId, row);
    return m;
  }, [roster]);

  const base = `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/entries`;
  const activeEntries = detail.entries.filter((e) => byEntry.get(e.id)?.status === "active");
  const inactiveEntries = detail.entries.filter((e) => byEntry.get(e.id)?.status !== "active");

  const toggle = async (entryId: number, join: boolean) => {
    if (pending.has(entryId) || bulkBusy) return;
    setPending((s) => new Set(s).add(entryId));
    setRowErr((m) => {
      const next = new Map(m);
      next.delete(entryId);
      return next;
    });
    try {
      await serialize(async () => {
        if (join) await api(base, { method: "POST", body: { entryIds: [entryId] } });
        else await api(`${base}/${entryId}`, { method: "DELETE" });
        await onReload();
      });
    } catch (e) {
      setRowErr((m) => new Map(m).set(entryId, e instanceof Error ? e.message : "操作失败"));
    } finally {
      setPending((s) => {
        const next = new Set(s);
        next.delete(entryId);
        return next;
      });
    }
  };

  // 批量：加入走 POST 多队（按 100 分块），移除只有单队 DELETE，逐队串行
  const applyToAll = async (join: boolean) => {
    if (bulkBusy || pending.size > 0 || roster === null) return;
    const targets = join ? inactiveEntries : activeEntries;
    if (targets.length === 0) {
      setBulkErr(join ? "所有报名队都已在名册中" : "名册已经是空的");
      return;
    }
    if (
      !join &&
      !(await confirmAction({
        message: "确定清空本阶段名册？manual/backfill 行会直接删除，其余来源会保留撤销记录。",
        tone: "danger",
      }))
    ) {
      return;
    }
    setBulkBusy(true);
    setBulkErr(null);
    try {
      await serialize(async () => {
        try {
          if (join) {
            for (let i = 0; i < targets.length; i += 100) {
              await api(base, {
                method: "POST",
                body: { entryIds: targets.slice(i, i + 100).map((e) => e.id) },
              });
            }
          } else {
            for (const e of targets) await api(`${base}/${e.id}`, { method: "DELETE" });
          }
        } finally {
          // 中途失败也刷新，避免界面停在半完成状态
          await onReload();
        }
      });
    } catch (e) {
      setBulkErr(e instanceof Error ? e.message : "批量操作失败");
    } finally {
      setBulkBusy(false);
    }
  };

  const state = rosterState ? ROSTER_STATE[rosterState] : null;
  return (
    <div className="stage-roster">
      <div className="stage-roster-head">
        <b>阶段名册</b>
        <span className="muted">
          已加入 {activeEntries.length} / {detail.entries.length}
        </span>
        {state && (
          <span className={`stage-roster-state${state.tone ? ` is-${state.tone}` : ""}`}>
            {state.text}
          </span>
        )}
        {roster === null && !loadErr && <span className="muted">加载中…</span>}
        <div className="stage-roster-actions">
          <button
            className="btn btn-ghost"
            onClick={() => applyToAll(true)}
            disabled={
              bulkBusy || pending.size > 0 || roster === null || inactiveEntries.length === 0
            }
            title="把本赛事所有未加入的报名队一次加入本阶段名册"
          >
            加入全部报名队
          </button>
          <button
            className="btn btn-ghost"
            onClick={() => applyToAll(false)}
            disabled={bulkBusy || pending.size > 0 || roster === null || activeEntries.length === 0}
            title="移出本阶段名册（manual/backfill 行会删除，其余保留撤销记录）"
          >
            清空名册
          </button>
        </div>
      </div>
      {bulkErr && <p className="error">{bulkErr}</p>}
      {bulkBusy && <p className="muted">批量处理中…</p>}
      {loadErr && <p className="error">{loadErr}</p>}
      {roster !== null && detail.entries.length === 0 ? (
        <p className="muted">该赛事还没有报名队，先去「报名」页添加参赛球队。</p>
      ) : roster !== null ? (
        <ul className="stage-roster-list">
          {detail.entries.map((entry) => {
            const row = byEntry.get(entry.id);
            const checked = row?.status === "active";
            const busy = pending.has(entry.id) || bulkBusy;
            const err = rowErr.get(entry.id);
            return (
              <li key={entry.id} className="stage-roster-row">
                <label className={busy ? "is-pending" : undefined}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={() => toggle(entry.id, !checked)}
                  />
                  <span>{entry.teamName}</span>
                </label>
                <span className="stage-roster-tag">
                  {row ? ROSTER_SOURCE_LABEL[row.entrySource] : "未加入"}
                </span>
                {row?.status === "withdrawn" && (
                  <span className="stage-roster-tag is-off">已移除</span>
                )}
                {(row?.seed ?? entry.seed) > 0 && (
                  <span className="stage-roster-seed">种子 {row?.seed ?? entry.seed}</span>
                )}
                {busy && <span className="stage-roster-pending">处理中…</span>}
                {err && <span className="error">{err}</span>}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function MatchRow({
  match,
  canDelete,
  pendingDelete,
  onDeleteDraft,
  onUndoDelete,
}: {
  match: MatchDTO;
  canDelete: boolean;
  pendingDelete: boolean;
  onDeleteDraft: () => void;
  onUndoDelete: () => void;
}) {
  const score =
    match.status === "pending"
      ? "—"
      : `${match.scoreHome ?? 0} : ${match.scoreAway ?? 0}`;
  return (
    <tr>
      <td className="muted">
        {match.leg ? `第 ${match.leg} 回合` : match.note || ""}
      </td>
      <td>{match.homeTeamName ?? "待定"}</td>
      <td className="score">{score}</td>
      <td>{match.awayTeamName ?? "待定"}</td>
      <td>
        {pendingDelete ? (
          <span className="badge badge-wo">待删除</span>
        ) : match.note === BYE_NOTE ? (
          <span className="badge">轮空</span>
        ) : (
          <>
            <span className={`muted st-${match.status}`}>
              {MATCH_STATUS[match.status]}
            </span>
            {match.walkoverSide && <span className="badge badge-wo">弃权</span>}
          </>
        )}
      </td>
      <td>
        {pendingDelete ? (
          <button className="btn btn-sm" onClick={onUndoDelete}>
            撤销
          </button>
        ) : canDelete ? (
          <button className="btn btn-danger btn-sm" onClick={onDeleteDraft}>
            删除
          </button>
        ) : null}
      </td>
    </tr>
  );
}

// 小组阵容概览：未分组的队点组别字母划入，组内队点 × 移出；随机抽签仍可用，两者可混用
// 点击走乐观更新：本地立即改组别，请求后台同步，失败回滚；detail 刷新回来后覆盖清空
function GroupOverview({
  detail,
  stage,
  busy,
  editable,
  onRefresh,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  busy: boolean;
  editable: boolean;
  onRefresh: () => void;
}) {
  const groups = detail.groups.filter((g) => g.stageId === stage.id);
  const [override, setOverride] = useState<Map<number, number | null>>(new Map());
  const [assigning, setAssigning] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setOverride(new Map());
  }, [detail]);
  const assign = async (entryId: number, groupId: number | null) => {
    setOverride((m) => new Map(m).set(entryId, groupId));
    setAssigning(true);
    setErr(null);
    try {
      await api(
        `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/entries/${entryId}/group`,
        { method: "PATCH", body: { groupId } }
      );
      onRefresh();
    } catch (e) {
      setOverride((m) => {
        const next = new Map(m);
        next.delete(entryId);
        return next;
      });
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAssigning(false);
    }
  };
  const effGroup = (e: { id: number; groupId: number | null }) =>
    override.has(e.id) ? override.get(e.id)! : e.groupId;
  const locked = busy || assigning || !editable;
  const undrawn = detail.entries.filter((e) => effGroup(e) == null);
  return (
    <div className="group-overview">
      {err && <p className="error">{err}</p>}
      {groups.map((g) => {
        const members = detail.entries.filter((e) => effGroup(e) === g.id);
        return (
          <div key={g.id} className="group-chip">
            <b>{g.name} 组</b>
            <span className="muted">
              {members.length
                ? members.map((m) => (
                    <span key={m.id} className="gteam">
                      {m.teamName}
                      {!locked && (
                        <button
                          className="gteam-x"
                          onClick={() => assign(m.id, null)}
                          disabled={assigning}
                          title={`把 ${m.teamName} 移出分组`}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  ))
                : "待抽签或手动分配"}
            </span>
          </div>
        );
      })}
      {undrawn.length > 0 && (
        <div className="group-chip">
          <b>未分组</b>
          <span className="muted">
            {undrawn.map((m) => (
              <span key={m.id} className="gteam">
                {m.teamName}
                {!locked && (
                  <span className="gteam-assign">
                    {groups.map((g) => (
                      <button
                        key={g.id}
                        className="gteam-g"
                        onClick={() => assign(m.id, g.id)}
                        disabled={assigning}
                        title={`把 ${m.teamName} 分到 ${g.name} 组`}
                      >
                        {g.name}
                      </button>
                    ))}
                  </span>
                )}
              </span>
            ))}
          </span>
        </div>
      )}
    </div>
  );
}

// 点选式手动排赛：点主队 → 点客队入草稿批次（可跨轮、可与待删除场次混合），点保存条一次性提交
function ManualForm({
  detail,
  stage,
  matches,
  busy,
  saving,
  adds,
  onAdd,
  onRemoveAdd,
  deletes,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  matches: MatchDTO[];
  busy: boolean;
  saving: boolean;
  adds: SchedAdd[];
  onAdd: (add: SchedAdd) => void;
  onRemoveAdd: (index: number) => void;
  deletes: number[];
}) {
  const cfg = stage.config as { loops?: number };
  const loops = cfg.loops === 2 ? 2 : 1;
  const maxRound = matches.reduce((mx, m) => Math.max(mx, m.round), 0);
  // 空 = 当前轮（maxRound 或 1）；显式填轮次后固定，改轮次不清空已选场次
  const [round, setRound] = useState("");
  const [picked, setPicked] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const roundValue = Number(round) || (maxRound || 1);

  // 本轮已上场的队（作客队时置灰）：库内同轮（扣掉待删除）+ 草稿新增同轮
  const roundBusy = useMemo(() => {
    const set = new Set<number>();
    for (const m of matches) {
      if (m.round !== roundValue || deletes.includes(m.id)) continue;
      if (m.homeEntryId !== null) set.add(m.homeEntryId);
      if (m.awayEntryId !== null) set.add(m.awayEntryId);
    }
    for (const a of adds) {
      if (a.round !== roundValue) continue;
      set.add(a.homeId);
      set.add(a.awayId);
    }
    return set;
  }, [matches, deletes, adds, roundValue]);

  // 交手计数：库内全轮（扣掉待删除）+ 草稿新增全轮
  const playedCount = (a: number, b: number) =>
    matches.filter(
      (m) =>
        !deletes.includes(m.id) &&
        ((m.homeEntryId === a && m.awayEntryId === b) ||
          (m.homeEntryId === b && m.awayEntryId === a))
    ).length +
    adds.filter(
      (p) =>
        (p.homeId === a && p.awayId === b) || (p.homeId === b && p.awayId === a)
    ).length;

  const pickedEntry =
    picked != null ? detail.entries.find((e) => e.id === picked) : undefined;

  // 选中主队后，这支队作客队行不行；返回置灰原因
  const blockReason = (e: EntryDTO): string | null => {
    if (picked == null || !pickedEntry) return null;
    if (e.id === picked) return null; // 自己：再点取消
    if (stage.kind === "group" && (e.groupId == null || e.groupId !== pickedEntry.groupId)) {
      return "不同组";
    }
    if (roundBusy.has(e.id)) {
      return adds.some(
        (a) => a.round === roundValue && (a.homeId === e.id || a.awayId === e.id)
      )
        ? "本批已选"
        : "本轮已排";
    }
    if (playedCount(picked, e.id) >= loops) return loops === 1 ? "已交手" : "已赛两场";
    return null;
  };

  const groupName = (gid: number) =>
    detail.groups.find((g) => g.id === gid)?.name ?? "";

  const click = (e: EntryDTO) => {
    if (busy || saving) return;
    if (picked == null) {
      // 主队也要过占用检查：否则非法对进草稿，错误推迟到保存并连累整批
      if (roundBusy.has(e.id)) {
        const inBatch = adds.some(
          (a) => a.round === roundValue && (a.homeId === e.id || a.awayId === e.id),
        );
        setErr(`${e.teamName} ${inBatch ? "已在本批中" : "本轮已有比赛"}，不能作主队`);
        return;
      }
      setPicked(e.id);
      setErr(null);
      return;
    }
    if (e.id === picked) {
      setPicked(null);
      return;
    }
    const why = blockReason(e);
    if (why) {
      setErr(`${e.teamName} 不能作客队：${why}`);
      return;
    }
    onAdd({ round: roundValue, homeId: pickedEntry!.id, awayId: e.id });
    setPicked(null);
    setErr(null);
  };

  return (
    <div className="manual-pick">
      <div className="manual-pick-head">
        <label>
          轮次
          <input
            type="number"
            min={1}
            value={round}
            onChange={(e2) => setRound(e2.target.value)}
            placeholder={String(roundValue)}
            title={`留空 = 第 ${roundValue} 轮；已选场次保留，可跨轮继续排`}
            style={{ width: 72 }}
          />
        </label>
        <span className="muted">
          {picked == null
            ? adds.length > 0
              ? `已选 ${adds.length} 场：继续点主队加场，或点上方「保存」一次性提交`
              : "点一支队作主队，再点客队入批量"
            : `主队 ${pickedEntry?.teamName}：点客队入批量，再点一下主队取消`}
        </span>
      </div>
      {err && <p className="error">{err}</p>}
      <div className="team-grid">
        {detail.entries.map((e) => {
          const why = blockReason(e);
          const isPicked = e.id === picked;
          return (
            <button
              key={e.id}
              type="button"
              className={`tg-btn${isPicked ? " tg-picked" : ""}`}
              disabled={!!why && !isPicked}
              title={why ?? undefined}
              onClick={() => click(e)}
            >
              {e.teamName}
              {stage.kind === "group" && e.groupId != null && (
                <span className="tg-group">{groupName(e.groupId)}</span>
              )}
            </button>
          );
        })}
      </div>
      {adds.length > 0 && (
        <div className="manual-batch">
          <ul>
            {adds.map((p, i) => {
              const home = detail.entries.find((e) => e.id === p.homeId);
              const away = detail.entries.find((e) => e.id === p.awayId);
              return (
                <li key={`${p.round}-${i}`}>
                  <span>
                    第 {p.round} 轮：{home?.teamName ?? "?"} <b>vs</b> {away?.teamName ?? "?"}
                  </span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => onRemoveAdd(i)}
                  >
                    移除
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="manual-batch-foot">
            <span className="muted">可跨轮攒场；点上方「保存」一次性提交</span>
          </div>
        </div>
      )}
    </div>
  );
}

// 赛制参数编辑：改动直接 PATCH，重新生成赛程后生效
function StageConfigEditor({
  detail,
  stage,
  onSaved,
  locked = false,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  onSaved: () => void;
  locked?: boolean;
}) {
  const cfg = stage.config as {
    loops?: number;
    secondLoopMode?: string;
    legs?: number;
    final_legs?: number;
    third_place?: boolean;
  };
  const [err, setErr] = useState<string | null>(null);

  const patch = async (p: Record<string, unknown>) => {
    setErr(null);
    try {
      await api(`/api/admin/tournaments/${detail.tournament.id}`, {
        method: "PATCH",
        body: { config_json: p },
      });
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存失败");
    }
  };

  if (stage.kind === "elim") {
    // group_knockout 的淘汰阶段回合数跟随小组赛后自动生成，仅 single_elim 暴露编辑
    if (stage.config && "source" in (stage.config as object)) return null;
    return (
      <span className="cfg-editor">
        {err && <span className="error">{err}</span>}
        {locked && (
          <span className="muted" title="该阶段已有场次，要改先清除赛程">
            配置已锁定（要改先清除赛程）
          </span>
        )}
        <label>
          回合
          <select
            value={cfg.legs === 2 ? "2" : "1"}
            disabled={locked}
            onChange={(e) => patch({ legs: Number(e.target.value) })}
          >
            <option value="1">单场</option>
            <option value="2">两回合</option>
          </select>
        </label>
        <label>
          决赛
          <select
            value={String(cfg.final_legs ?? cfg.legs ?? 1)}
            disabled={locked}
            onChange={(e) => patch({ final_legs: Number(e.target.value) })}
          >
            <option value="1">单场</option>
            <option value="2">两回合</option>
          </select>
        </label>
        <label>
          季军赛
          <input
            type="checkbox"
            checked={!!cfg.third_place}
            disabled={locked}
            onChange={(e) => patch({ third_place: e.target.checked })}
          />
        </label>
      </span>
    );
  }
  if (stage.kind === "group") {
    const gcfg = stage.config as {
      group_count?: number;
      group_size?: number;
      loops?: number;
      secondLoopMode?: string;
    };
    return (
      <span className="cfg-editor">
        {err && <span className="error">{err}</span>}
        <label>
          组数
          <input
            key={gcfg.group_count ?? 4}
            type="number"
            min={2}
            max={16}
            defaultValue={gcfg.group_count ?? 4}
            style={{ width: 64 }}
            onBlur={async (e) => {
              const input = e.currentTarget;
              const v = Math.min(16, Math.max(2, Math.round(Number(input.value) || 4)));
              if (v === (gcfg.group_count ?? 4)) return;
              if (
                !(await confirmAction({
                  message: `改动组数将清空分组（未开打的场次一并清除）并需要重新抽签，确认改成 ${v} 组？`,
                  tone: "danger",
                }))
              ) {
                input.value = String(gcfg.group_count ?? 4);
                return;
              }
              void patch({ group_count: v });
            }}
          />
        </label>
        <label>
          每组队数
          <input
            key={gcfg.group_size ?? 4}
            type="number"
            min={2}
            max={16}
            defaultValue={gcfg.group_size ?? 4}
            style={{ width: 64 }}
            onBlur={(e) => {
              const v = Math.min(16, Math.max(2, Math.round(Number(e.target.value) || 4)));
              if (v === (gcfg.group_size ?? 4)) return;
              patch({ group_size: v });
            }}
          />
        </label>
        <label>
          循环
          <select
            value={gcfg.loops === 2 ? "2" : "1"}
            onChange={(e) => patch({ loops: Number(e.target.value) })}
          >
            <option value="1">单循环</option>
            <option value="2">双循环</option>
          </select>
        </label>
        {gcfg.loops === 2 && (
          <label>
            第二循环
            <select
              value={gcfg.secondLoopMode === "mirror" ? "mirror" : "asymmetric"}
              onChange={(e) => patch({ secondLoopMode: e.target.value })}
            >
              <option value="asymmetric">非对称</option>
              <option value="mirror">对称</option>
            </select>
          </label>
        )}
      </span>
    );
  }
  return (
    <span className="cfg-editor">
      {err && <span className="error">{err}</span>}
      <label>
        循环
        <select
          value={cfg.loops === 2 ? "2" : "1"}
          onChange={(e) => patch({ loops: Number(e.target.value) })}
        >
          <option value="1">单循环</option>
          <option value="2">双循环</option>
        </select>
      </label>
      {cfg.loops === 2 && (
        <label>
          第二循环
          <select
            value={cfg.secondLoopMode === "mirror" ? "mirror" : "asymmetric"}
            onChange={(e) => patch({ secondLoopMode: e.target.value })}
          >
            <option value="asymmetric">非对称</option>
            <option value="mirror">对称</option>
          </select>
        </label>
      )}
      <CarryEditor detail={detail} stage={stage} onSaved={onSaved} />
    </span>
  );
}

// 带入积分（只循环赛阶段有）：走独立端点 PUT /stages/:stageId/carry。
// 改带入只影响积分榜、不碰场次，所以不套「已有场次即锁定」那把锁，开打中途也能改。
function CarryEditor({
  detail,
  stage,
  onSaved,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  onSaved: () => void;
}) {
  const carry = (stage.config as { carry?: CarryConfig }).carry ?? null;
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 来源只能是排在本阶段前面的循环赛阶段（小组赛/淘汰赛没有名次可折算）
  const options = detail.stages
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.kind === "round_robin" && s.sortOrder < stage.sortOrder)
    .map(({ s, idx }) => ({
      id: String(s.id),
      label: `第 ${idx + 1} 阶段 · ${s.name || stageTitle[s.kind]}`,
    }));
  if (options.length === 0 && !carry) return null;

  const save = async (next: CarryConfig | null) => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/carry`, {
        method: "PUT",
        body: { carry: next },
      });
      onSaved();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存带入设置失败");
    } finally {
      setBusy(false);
    }
  };

  // 保留当前倍数/方式，只换来源（空 = 交回后端自动挑最近的上游循环赛）
  const withSource = (sourceId: string): CarryConfig => ({
    mode: carry?.mode ?? "record",
    multiplier: carry?.multiplier ?? 1,
    ...(sourceId ? { fromStage: Number(sourceId) } : {}),
  });

  return (
    <span className="cfg-editor">
      {err && <span className="error">{err}</span>}
      <label>
        带入积分
        <select
          value={carry ? "on" : "off"}
          disabled={busy}
          onChange={(e) =>
            e.target.value === "on" ? save({ mode: "record", multiplier: 1 }) : save(null)
          }
        >
          <option value="off">不带入</option>
          <option value="on">从上游循环赛带入</option>
        </select>
      </label>
      {carry && (
        <>
          <label>
            来源
            <select
              value={carry.fromStage ? String(carry.fromStage) : ""}
              disabled={busy}
              onChange={(e) => save(withSource(e.target.value))}
            >
              <option value="">上一循环赛阶段</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            倍数
            <input
              key={String(carry.multiplier)}
              type="number"
              min={0}
              step="any"
              defaultValue={carry.multiplier}
              disabled={busy}
              style={{ width: 72 }}
              onBlur={(e) => {
                const v = Number(e.target.value);
                if (!Number.isFinite(v) || v < 0) {
                  setErr("带入倍数要不小于 0 的数字（1 = 源分照搬，可带小数）");
                  e.target.value = String(carry.multiplier);
                  return;
                }
                if (v === carry.multiplier) return;
                save({ ...withSource(carry.fromStage ? String(carry.fromStage) : ""), multiplier: v });
              }}
            />
          </label>
          <label>
            方式
            <select
              value={carry.mode ?? "record"}
              disabled={busy}
              onChange={(e) =>
                save({
                  ...withSource(carry.fromStage ? String(carry.fromStage) : ""),
                  mode: e.target.value === "record" ? "record" : "points",
                })
              }
            >
              <option value="points">仅积分</option>
              <option value="record">积分+战绩</option>
            </select>
          </label>
        </>
      )}
    </span>
  );
}

// ---------- 添加阶段（灵活多阶段：仅 draft/registering 显示） ----------

function AddStageForm({
  detail,
  busy,
  onAdded,
}: {
  detail: TournamentDetailDTO;
  busy: boolean;
  onAdded: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"elim" | "round_robin" | "group" | "qualifier">("elim");
  const [legs, setLegs] = useState("1");
  const [thirdPlace, setThirdPlace] = useState(false);
  const [loops, setLoops] = useState("1");
  const [qualifyCount, setQualifyCount] = useState(() =>
    String(Math.min(2, Math.max(1, Math.floor(detail.entries.length / 2))))
  );
  const [qualifierLegs, setQualifierLegs] = useState("2");
  const [groupCount, setGroupCount] = useState("4");
  const [groupSize, setGroupSize] = useState("4");
  const [rangeFrom, setRangeFrom] = useState("");
  const [rangeTo, setRangeTo] = useState("");
  const [fromStage, setFromStage] = useState(""); // 空 = 上一阶段；否则为 stage id
  const [cross, setCross] = useState("");
  // 带入积分（仅循环赛阶段可选）：新阶段排在最后，所以已有的循环赛阶段都是「更早的」
  // 默认值自 v5.6.1 起是「带入 + 积分+战绩 + 1 倍」，不带入要在表单里显式选
  const [carryMode, setCarryMode] = useState<"off" | "points" | "record">("record");
  const [carryFrom, setCarryFrom] = useState("");
  const [carryMult, setCarryMult] = useState("1");
  const [err, setErr] = useState<string | null>(null);

  const isFirst = detail.stages.length === 0;
  const lastKind = detail.stages[detail.stages.length - 1]?.kind;
  const sourceMode = cross ? "cross" : rangeFrom || rangeTo ? "range" : "";

  // 资格赛：N 取第一阶段报名队数；Q 上限 floor(N/2)；预览直接用 worker 的纯函数推导，
  // 保证管理端看到的树大小/场次/轮空与落位端点完全一致。
  const rosterN = detail.entries.length;
  const rosterInRange = rosterN >= 2 && rosterN <= 32;
  const maxQualify = Math.floor(rosterN / 2);
  const qualifyNum = Number(qualifyCount);
  const qualifyValid =
    rosterInRange &&
    Number.isInteger(qualifyNum) &&
    qualifyNum >= 1 &&
    qualifyNum <= maxQualify;
  let qualifierPreview: string | null = null;
  if (qualifyValid) {
    try {
      const shape = qualifierShape(rosterN, qualifyNum);
      const bandLabel =
        shape.band === "quarter"
          ? "每树 4 队"
          : shape.band === "high"
            ? "均衡分树"
            : "少轮空分树";
      const sizes = shape.trees.map((t) => t.size).join("+");
      const byes = shape.trees.reduce((sum, t) => sum + t.byes, 0);
      qualifierPreview = `${shape.n} 队 → ${shape.q} 个名额 · ${bandLabel}（${sizes}）· ${shape.totalMatches} 场 · ${byes} 个轮空`;
    } catch (e) {
      // 纯函数与本地校验同口径；真抛错说明 N/Q 组合越界，预览留空并让提交再报一次
      if (!(e instanceof QualifierError)) throw e;
      qualifierPreview = null;
    }
  }

  // 可作取人来源的更早阶段（淘汰赛没有名次，排除）
  const sourceStageOptions = detail.stages
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.kind !== "elim")
    .map(({ s, idx }) => {
      const cfg = s.config as { loops?: number; group_count?: number };
      const suffix =
        s.kind === "round_robin"
          ? cfg.loops === 2
            ? "（双循环）"
            : "（单循环）"
          : `（${cfg.group_count ?? 4} 组）`;
      return { id: String(s.id), label: `第 ${idx + 1} 阶段 · ${stageTitle[s.kind]}${suffix}` };
    });
  const fromStageLabel = sourceStageOptions.find((o) => o.id === fromStage)?.label ?? "上一阶段";

  const carryOptions = detail.stages
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.kind === "round_robin")
    .map(({ s, idx }) => ({
      id: String(s.id),
      label: `第 ${idx + 1} 阶段 · ${s.name || stageTitle[s.kind]}`,
    }));

  // 上一阶段是小组赛时，跨组模板给个默认值（组两两交叉：A1-B2、B1-A2…）
  const defaultCross = () => {
    const prev = detail.stages[detail.stages.length - 1];
    if (!prev || prev.kind !== "group") return "";
    const gc = (prev.config as { group_count?: number }).group_count ?? 4;
    const pairs: string[] = [];
    for (let i = 0; i + 1 < gc; i += 2) {
      const a = String.fromCharCode(65 + i);
      const b = String.fromCharCode(65 + i + 1);
      pairs.push(`${a}1-${b}2`, `${b}1-${a}2`);
    }
    return pairs.join("，");
  };

  const submit = async () => {
    setErr(null);
    const body: Record<string, unknown> = { kind };
    if (kind === "qualifier") {
      if (rosterN < 2 || rosterN > 32) {
        setErr("资格赛参赛队数需在 2 到 32 之间");
        return;
      }
      if (!qualifyValid) {
        setErr(`晋级名额需在 1 到 ${maxQualify} 之间`);
        return;
      }
      body.qualifyCount = qualifyNum;
      body.legs = Number(qualifierLegs) === 1 ? 1 : 2;
    } else if (kind === "elim") {
      body.legs = Number(legs) === 2 ? 2 : 1;
      body.thirdPlace = thirdPlace;
    } else if (kind === "group") {
      body.groupCount = Math.min(16, Math.max(2, Math.round(Number(groupCount) || 4)));
      body.groupSize = Math.min(16, Math.max(2, Math.round(Number(groupSize) || 4)));
      body.loops = Number(loops) === 2 ? 2 : 1;
    } else {
      body.loops = Number(loops) === 2 ? 2 : 1;
    }
    // 带入倍数先校验再建阶段，免得建完才发现填错；
    // 没有可带入的上游循环赛阶段（第一个阶段）时不能算「要带入」，否则会白报一次错
    const carryMultNum = Number(carryMult);
    const carryOn = kind === "round_robin" && carryMode !== "off" && carryOptions.length > 0;
    if (carryOn && (!Number.isFinite(carryMultNum) || carryMultNum < 0)) {
      setErr("带入倍数要不小于 0 的数字（1 = 源分照搬，可带小数）");
      return;
    }
    const crossList = cross
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
    // 资格赛不接受取人规则（服务端也会拒），切换赛制后表单里残留的区间/跨组不能带出去
    if (kind !== "qualifier" && crossList.length > 0) {
      body.source = { cross: crossList };
    } else if (kind !== "qualifier" && (rangeFrom || rangeTo)) {
      const f = Number(rangeFrom);
      const t = Number(rangeTo);
      if (!Number.isInteger(f) || !Number.isInteger(t) || f < 1 || t < f) {
        setErr("名次区间要填整数，且终点不小于起点");
        return;
      }
      if (t - f + 1 < 2) {
        setErr("名次区间至少要覆盖 2 个名次，否则凑不出一场比赛");
        return;
      }
      body.source = {
        from: f,
        to: t,
        ...(fromStage ? { fromStage: Number(fromStage) } : {}),
      };
    }
    try {
      const created = await api<{ stageId: number; warnings?: string[] }>(
        `/api/admin/tournaments/${detail.tournament.id}/stages`,
        { method: "POST", body }
      );
      // 取人区间拼起来有空档：阶段已建好，只提示漏取的名次
      if (created.warnings?.length) toast(created.warnings.join("\n"), { tone: "info" });
      // 带入设置走独立端点（赛制参数的 PATCH 会按阶段类型刷给所有同类阶段）
      if (carryOn) {
        try {
          await api(`/api/admin/tournaments/${detail.tournament.id}/stages/${created.stageId}/carry`, {
            method: "PUT",
            body: {
              carry: {
                mode: carryMode === "record" ? "record" : "points",
                multiplier: carryMultNum,
                ...(carryFrom ? { fromStage: Number(carryFrom) } : {}),
              },
            },
          });
        } catch (e) {
          // 阶段已经建出来了，表单要收起（否则再点一次会建重复阶段），错误只能用提示报
          toast(
            `阶段已建好，但带入设置没保存：${e instanceof Error ? e.message : "请到阶段上重新设置"}`,
            { tone: "error" },
          );
          setOpen(false);
          onAdded();
          return;
        }
      }
      setOpen(false);
      setRangeFrom("");
      setRangeTo("");
      setFromStage("");
      setCross("");
      setGroupCount("4");
      setGroupSize("4");
      setCarryMode("record");
      setCarryFrom("");
      setCarryMult("1");
      onAdded();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "添加阶段失败");
    }
  };

  if (!open) {
    return (
      <button className="btn add-stage" onClick={() => setOpen(true)} disabled={busy}>
        ＋ 添加阶段
      </button>
    );
  }
  return (
    <form
      className="card add-stage-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="add-stage-row">
        <label>
          赛制
          <select
            aria-label="赛制"
            value={kind}
            onChange={(e) =>
              setKind(e.target.value as "elim" | "round_robin" | "group" | "qualifier")
            }
          >
            <option value="elim">淘汰赛</option>
            <option value="round_robin">循环赛</option>
            {isFirst && <option value="group">小组赛</option>}
            {isFirst && <option value="qualifier">资格赛</option>}
          </select>
        </label>
        {kind === "qualifier" ? (
          <>
            <label>
              参赛队数
              <input
                type="number"
                aria-label="参赛队数"
                value={rosterN}
                readOnly
                style={{ width: 64 }}
              />
            </label>
            <label>
              晋级名额
              <input
                type="number"
                aria-label="晋级名额"
                min={1}
                max={maxQualify}
                value={qualifyCount}
                onChange={(e) => setQualifyCount(e.target.value)}
                style={{ width: 64 }}
              />
            </label>
            <label>
              回合数
              <select
                aria-label="回合数"
                value={qualifierLegs}
                onChange={(e) => setQualifierLegs(e.target.value)}
              >
                <option value="1">单场</option>
                <option value="2">两回合</option>
              </select>
            </label>
          </>
        ) : kind === "elim" ? (
          <label>
            回合
            <select value={legs} onChange={(e) => setLegs(e.target.value)}>
              <option value="1">单场</option>
              <option value="2">两回合</option>
            </select>
          </label>
        ) : kind === "group" ? (
          <>
            <label>
              组数
              <input
                type="number"
                min={2}
                max={16}
                value={groupCount}
                onChange={(e) => setGroupCount(e.target.value)}
                style={{ width: 64 }}
              />
            </label>
            <label>
              每组队数
              <input
                type="number"
                min={2}
                max={16}
                value={groupSize}
                onChange={(e) => setGroupSize(e.target.value)}
                style={{ width: 64 }}
              />
            </label>
            <label>
              循环
              <select value={loops} onChange={(e) => setLoops(e.target.value)}>
                <option value="1">单循环</option>
                <option value="2">双循环</option>
              </select>
            </label>
          </>
        ) : (
          <>
            <label>
              循环
              <select value={loops} onChange={(e) => setLoops(e.target.value)}>
                <option value="1">单循环</option>
                <option value="2">双循环</option>
              </select>
            </label>
            {!isFirst && carryOptions.length > 0 && (
              <>
                <label>
                  带入积分
                  <select
                    value={carryMode}
                    onChange={(e) =>
                      setCarryMode(e.target.value as "off" | "points" | "record")
                    }
                  >
                    <option value="off">不带入</option>
                    <option value="points">带积分</option>
                    <option value="record">带积分+战绩</option>
                  </select>
                </label>
                {carryMode !== "off" && (
                  <>
                    <label>
                      来源
                      <select value={carryFrom} onChange={(e) => setCarryFrom(e.target.value)}>
                        <option value="">上一循环赛阶段</option>
                        {carryOptions.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      倍数
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={carryMult}
                        onChange={(e) => setCarryMult(e.target.value)}
                        style={{ width: 72 }}
                      />
                    </label>
                  </>
                )}
              </>
            )}
          </>
        )}
        {kind === "elim" && (
          <label className="check">
            <input
              type="checkbox"
              checked={thirdPlace}
              onChange={(e) => setThirdPlace(e.target.checked)}
            />
            季军赛
          </label>
        )}
      </div>
      {kind === "qualifier" && (
        <p className="muted add-stage-hint" aria-live="polite">
          {!rosterInRange
            ? rosterN < 2
              ? "报名不足 2 支，先去「报名」页添加参赛球队，才能建资格赛。"
              : "资格赛最多 32 支参赛队。"
            : qualifyValid
              ? qualifierPreview
              : `晋级名额需在 1 到 ${maxQualify} 之间`}
        </p>
      )}
      {!isFirst && kind !== "qualifier" && (
        <div className="add-stage-row">
          <label>
            取人规则
            <select
              value={sourceMode}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "range") {
                  setRangeFrom(rangeFrom || "1");
                  setRangeTo(rangeTo || "4");
                  setCross("");
                } else if (v === "cross") {
                  setCross(cross || defaultCross());
                  setRangeFrom("");
                  setRangeTo("");
                } else {
                  setRangeFrom("");
                  setRangeTo("");
                  setCross("");
                }
              }}
            >
              <option value="">全部报名队</option>
              <option value="range">按名次区间取人</option>
              {lastKind === "group" && <option value="cross">跨组对阵模板</option>}
            </select>
          </label>
          {sourceMode === "range" && (
            <>
              <label>
                名次
                <span className="range-inputs">
                  第{" "}
                  <input
                    type="number"
                    min={1}
                    value={rangeFrom}
                    onChange={(e) => setRangeFrom(e.target.value)}
                    style={{ width: 64 }}
                  />{" "}
                  名 ~ 第{" "}
                  <input
                    type="number"
                    min={1}
                    value={rangeTo}
                    onChange={(e) => setRangeTo(e.target.value)}
                    style={{ width: 64 }}
                  />{" "}
                  名
                </span>
              </label>
              {sourceStageOptions.length > 0 && (
                <label>
                  取自
                  <select value={fromStage} onChange={(e) => setFromStage(e.target.value)}>
                    <option value="">上一阶段</option>
                    {sourceStageOptions.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {cross && (
            <input aria-label="跨阶段对阵模板"
              type="text"
              value={cross}
              onChange={(e) => setCross(e.target.value)}
              placeholder="A1-B2，B1-A2，C1-D2，D1-C2"
              style={{ flex: 1 }}
            />
          )}
        </div>
      )}
      <p className="muted add-stage-hint">
        {kind === "qualifier" ? (
          "资格赛只能作为第一阶段；落位后每棵树胜者晋级，晋级名单在阶段卡里手动加入下一阶段，不自动生成下一阶段对阵。"
        ) : kind === "group" ? (
          `共 ${groupCount || "?"} 组、每组 ${groupSize || "?"} 队；报名队数超出容量时无法抽签。开赛后就不能再增删阶段了。`
        ) : (
          <>
            新阶段排在最后；生成赛程时
            {sourceMode === "range"
              ? `取「${fromStageLabel}」积分榜第 ${rangeFrom || "?"} 到第 ${rangeTo || "?"} 名`
              : cross
                ? "按模板对阵"
                : "使用全部报名队"}
            。开赛后就不能再增删阶段了。
          </>
        )}
      </p>
      {err && <p className="error">{err}</p>}
      <div className="add-stage-row">
        <button className="btn" type="submit" disabled={busy}>
          {kind === "qualifier" ? "创建阶段" : "添加"}
        </button>
        <button className="btn" type="button" onClick={() => setOpen(false)}>
          取消
        </button>
      </div>
    </form>
  );
}
