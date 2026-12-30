import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { confirmAction } from "../lib/feedback";
import type {
  MatchDTO,
  StageDTO,
  TournamentDetailDTO,
} from "../../shared/types";
import type { QualifierShape } from "../../worker/lib/qualifier";
import { BYE_NOTE } from "../../shared/matchNotes";
import QualifierPlacementDialog, {
  type QualifierSlotRow,
  type QualifierTeam,
} from "./QualifierPlacementDialog";

type QualifierConfig = { legs?: 1 | 2; qualifyCount?: number };
type QualifierPayload = {
  config: QualifierConfig;
  shape: QualifierShape;
  slots: QualifierSlotRow[];
};

type TreeFinal = { tree: number; entryId: number; matchId: number };

// 树决赛胜者：单场直接看 winner；两回合必须两 leg 都 finished，再按总比分/点球算，
// 不能把 leg2 的当场 winner 当成树冠军（两回合各赢一场时会是错的）。
function treeFinalWinner(rows: MatchDTO[]): number | null {
  if (rows.length === 0) return null;
  if (rows.length === 1) {
    const row = rows[0];
    return row.status === "finished" ? row.winnerEntryId : null;
  }
  const leg1 = rows.find((row) => row.leg !== 2);
  const leg2 = rows.find((row) => row.leg === 2);
  if (!leg1 || !leg2) return null;
  if (leg1.status !== "finished" || leg2.status !== "finished") return null;
  if (
    leg1.homeEntryId == null ||
    leg1.awayEntryId == null ||
    leg2.homeEntryId == null ||
    leg2.awayEntryId == null
  ) {
    return null;
  }
  const aId = leg1.homeEntryId;
  const bId = leg1.awayEntryId;
  if (leg2.awayEntryId !== aId || leg2.homeEntryId !== bId) return null;
  const a = (leg1.scoreHome ?? 0) + (leg2.scoreAway ?? 0);
  const b = (leg1.scoreAway ?? 0) + (leg2.scoreHome ?? 0);
  if (a !== b) return a > b ? aId : bId;
  if (leg2.penAway != null && leg2.penHome != null && leg2.penAway !== leg2.penHome) {
    return leg2.penAway > leg2.penHome ? aId : bId;
  }
  return null;
}

// 资格赛阶段卡：标题 + 按 treeNo 分组的树内对阵 + 落位/清空 + 全部树结束后的手动晋级。
export default function QualifierStageCard({
  detail,
  stage,
  matches,
  busy,
  editable,
  onRefresh,
}: {
  detail: TournamentDetailDTO;
  stage: StageDTO;
  matches: MatchDTO[];
  busy: boolean;
  editable: boolean;
  onRefresh: () => void;
}) {
  const [payload, setPayload] = useState<QualifierPayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [picked, setPicked] = useState<number[] | null>(null);
  const [nextStageId, setNextStageId] = useState("");
  const [promoteErr, setPromoteErr] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [promoteMsg, setPromoteMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const body = await api<QualifierPayload>(
        `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/qualifier`
      );
      setPayload(body);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "加载资格赛失败");
    }
  }, [detail.tournament.id, stage.id]);

  useEffect(() => {
    load();
  }, [load]);

  // 名册（资格赛是第一阶段，名册即报名队；stage.entries 带上 withdrawn，只取 active）
  const roster: QualifierTeam[] = useMemo(() => {
    if (stage.entries) {
      return stage.entries
        .filter((e) => e.status === "active")
        .map((e) => ({ id: e.entryId, name: e.teamName }));
    }
    return detail.entries.map((e) => ({ id: e.id, name: e.teamName }));
  }, [detail.entries, stage.entries]);

  const names = useMemo(() => {
    const map = new Map<number, string>();
    for (const team of roster) map.set(team.id, team.name);
    for (const m of matches) {
      if (m.homeEntryId != null && m.homeTeamName) map.set(m.homeEntryId, m.homeTeamName);
      if (m.awayEntryId != null && m.awayTeamName) map.set(m.awayEntryId, m.awayTeamName);
    }
    return map;
  }, [matches, roster]);

  const nameOf = (entryId: number | null, fallback?: string | null) => {
    if (entryId == null) return fallback ?? "待定";
    return names.get(entryId) ?? fallback ?? `#${entryId}`;
  };

  const shape = payload?.shape ?? null;
  // 已经开打的场次不可再改落位/清空（服务端同样以 started 校验兜底）
  const started = matches.some((m) => m.status === "live" || m.status === "finished");
  const collapsible = (shape?.q ?? 0) > 4;

  const rowsByTree = useMemo(() => {
    const map = new Map<number, MatchDTO[]>();
    for (const m of matches) {
      if (m.treeNo == null) continue;
      const list = map.get(m.treeNo) ?? [];
      list.push(m);
      map.set(m.treeNo, list);
    }
    for (const list of map.values()) {
      list.sort(
        (a, b) => a.round - b.round || a.slot - b.slot || (a.leg ?? 0) - (b.leg ?? 0)
      );
    }
    return map;
  }, [matches]);

  const treeFinals = useMemo(() => {
    const map = new Map<number, TreeFinal>();
    if (!shape) return map;
    for (const tree of shape.trees) {
      const rows = matches.filter(
        (m) => m.treeNo === tree.tree && m.round === tree.rounds
      );
      const entryId = treeFinalWinner(rows);
      if (entryId == null) continue;
      const row = rows.find((m) => m.leg === 2) ?? rows[0];
      map.set(tree.tree, { tree: tree.tree, entryId, matchId: row.id });
    }
    return map;
  }, [matches, shape]);

  const allFinished = shape != null && treeFinals.size === shape.trees.length;
  const winners = [...treeFinals.values()].map((f) => f.entryId);
  // 刷新后晋级队可能变（比如改判），勾选集合只保留仍是胜者的队，避免把旧队带进下一阶段
  const selected = (picked ?? winners).filter((id) => winners.includes(id));
  const nextStages = detail.stages.filter((s) => s.sortOrder > stage.sortOrder);
  const nextId = nextStageId || String(nextStages[0]?.id ?? "");

  const toggleTree = (tree: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(tree)) next.delete(tree);
      else next.add(tree);
      return next;
    });

  const clear = async () => {
    if (!(await confirmAction({ message: "清空资格赛全部场次？", tone: "danger" }))) return;
    try {
      await api(
        `/api/admin/tournaments/${detail.tournament.id}/stages/${stage.id}/qualifier`,
        { method: "DELETE" }
      );
      onRefresh();
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "清空赛程失败");
    }
  };

  const promote = async () => {
    if (!nextId || selected.length === 0 || promoting) return;
    setPromoting(true);
    setPromoteErr(null);
    setPromoteMsg(null);
    try {
      const res = await api<{
        added: number[];
        skipped: Array<{ entryId: number; reason: string }>;
      }>(`/api/admin/tournaments/${detail.tournament.id}/stages/${nextId}/entries`, {
        method: "POST",
        body: { entryIds: selected },
      });
      const skipped = res.skipped?.length ?? 0;
      setPromoteMsg(
        skipped > 0
          ? `已加入 ${res.added.length} 支队伍，${skipped} 支已在下一阶段名册`
          : `已加入 ${res.added.length} 支队伍`
      );
      onRefresh();
    } catch (e) {
      setPromoteErr(e instanceof Error ? e.message : "加入下一阶段失败");
    } finally {
      setPromoting(false);
    }
  };

  if (!payload) {
    return (
      <div className="qualifier-card card">
        {err ? (
          <p className="error">
            {err}{" "}
            <button className="btn btn-sm" onClick={load}>
              重试
            </button>
          </p>
        ) : (
          <p className="muted">加载资格赛…</p>
        )}
      </div>
    );
  }

  return (
    <div className="qualifier-card">
      <div className="qualifier-head">
        <h4>
          资格赛 · {shape!.n} 队 → {shape!.q} 名额
        </h4>
        {editable && (
          <div className="qualifier-actions">
            <button
              className="btn"
              onClick={() => setPlacing(true)}
              disabled={busy || started}
              title={started ? "已有场次开打，落位已冻结" : "为每棵树的首轮槽位落位"}
            >
              落位
            </button>
            <button
              className="btn"
              onClick={clear}
              disabled={busy || started || matches.length === 0}
              title={started ? "已有场次开打，清空已冻结" : "删除资格赛全部场次，重新落位"}
            >
              清空赛程
            </button>
          </div>
        )}
      </div>

      {err && <p className="error">{err}</p>}

      {shape!.trees.map((tree) => {
        const rows = rowsByTree.get(tree.tree) ?? [];
        const collapsed = collapsible && !expanded.has(tree.tree);
        const final = treeFinals.get(tree.tree);
        return (
          <section className="qualifier-tree" key={tree.tree}>
            <div className="qualifier-tree-head">
              <h5>
                第 {tree.tree} 棵树（{tree.size} 队）
              </h5>
              <span className="muted">
                {tree.rounds} 轮 · {tree.byes} 个轮空
                {final ? " · 已产生晋级队" : ""}
              </span>
              {collapsible && (
                <button className="btn btn-sm" onClick={() => toggleTree(tree.tree)}>
                  {collapsed ? "展开" : "收起"}
                </button>
              )}
            </div>
            {!collapsed &&
              (rows.length === 0 ? (
                <p className="muted">还没有落位。</p>
              ) : (
                <table className="qualifier-tree-table">
                  <tbody>
                    {rows.map((m) => {
                      const isFinal = final?.matchId === m.id;
                      const bye = m.note === BYE_NOTE;
                      return (
                        <tr key={m.id}>
                          <td className="muted">
                            第 {m.round} 轮 · 第 {m.slot} 场
                            {m.leg ? ` · 第 ${m.leg} 回合` : ""}
                          </td>
                          <td>{nameOf(m.homeEntryId, m.homeTeamName)}</td>
                          <td className="muted">vs</td>
                          <td>
                            {bye
                              ? "轮空"
                              : nameOf(m.awayEntryId, m.awayTeamName)}
                          </td>
                          <td className="score">
                            {m.status === "pending"
                              ? "—"
                              : `${m.scoreHome ?? 0} : ${m.scoreAway ?? 0}`}
                          </td>
                          <td>
                            {bye && <span className="badge">轮空</span>}
                            {isFinal && (
                              <span className="badge">
                                已晋级 · {nameOf(final.entryId)}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ))}
          </section>
        );
      })}

      {allFinished && (
        <section className="qualifier-promotion">
          <h5>晋级名单</h5>
          <ul className="qualifier-winners">
            {winners.map((entryId) => (
              <li key={entryId}>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={selected.includes(entryId)}
                    onChange={(e) =>
                      setPicked(
                        e.target.checked
                          ? [...selected, entryId]
                          : selected.filter((id) => id !== entryId)
                      )
                    }
                  />
                  {nameOf(entryId)}
                </label>
              </li>
            ))}
          </ul>
          {nextStages.length > 0 ? (
            <div className="add-stage-row">
              <label>
                加入阶段
                <select
                  aria-label="加入阶段"
                  value={nextId}
                  onChange={(e) => setNextStageId(e.target.value)}
                >
                  {nextStages.map((s) => (
                    <option key={s.id} value={String(s.id)}>
                      第 {detail.stages.indexOf(s) + 1} 阶段 ·{" "}
                      {s.name || `赛制 ${detail.stages.indexOf(s) + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="btn"
                onClick={promote}
                disabled={promoting || selected.length === 0}
                title="把勾选的晋级队手动加入下一阶段名册，不会自动生成下一阶段对阵"
              >
                加入下一阶段
              </button>
            </div>
          ) : (
            <p className="muted">已是最后一个阶段，没有可加入的下一阶段。</p>
          )}
          {promoteErr && <p className="error">{promoteErr}</p>}
          {promoteMsg && <p className="muted">{promoteMsg}</p>}
        </section>
      )}

      {placing && (
        <QualifierPlacementDialog
          tid={detail.tournament.id}
          stageId={stage.id}
          shape={shape!}
          slots={payload.slots}
          roster={roster}
          onClose={() => setPlacing(false)}
          onSaved={() => {
            onRefresh();
            load();
          }}
        />
      )}
    </div>
  );
}
