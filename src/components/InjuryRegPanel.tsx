// 伤停登记面板：登记必须挂在一场具体的伤病事件上（一个事件一条登记），
// 勾选的缺阵比赛可跨赛事、含已完赛（支持补录）；出阵不拦截，登记只是记录。
// 比赛页（挂在事件行下）建登记 / 改登记，球队页（挂在已有登记下）改登记 / 撤销。
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { INJURY_CATALOG } from "../../shared/injuries";
import type {
  InjuryCandidatesResp,
  InjuryMissCandidateDTO,
  InjurySaveResp,
  InjurySeverity,
  InjuryStatusDTO,
} from "../../shared/types";
import { missTeamIdOf } from "../../shared/injuryTeam";
import { COPY } from "./injury/injuryCopy";
import { isHealed, missTitle } from "./injury/injuryModel";

const MATCH_STATUS: Record<"pending" | "live" | "finished", string> = {
  pending: "未开打",
  live: "进行中",
  finished: "已完赛",
};

function sameSet(a: ReadonlySet<number>, ids: readonly number[]) {
  return a.size === ids.length && ids.every((id) => a.has(id));
}

export function InjuryRegPanel({
  eventId,
  teamId,
  severity,
  playerName,
  existing,
  busy,
  act,
  onSaved,
}: {
  eventId: number | null; // 新建登记必填（登记挂这条事件）；改已有登记可不传
  teamId: number;
  severity: InjurySeverity;
  playerName: string;
  existing: InjuryStatusDTO | undefined;
  busy: boolean;
  act: (fn: () => Promise<string | null>) => Promise<void>;
  onSaved: () => void;
}) {
  const [name, setName] = useState(existing?.injuryName ?? "");
  const [note, setNote] = useState(existing?.note ?? "");
  const [picked, setPicked] = useState<Set<number>>(
    () => new Set((existing?.misses ?? []).map((x) => x.matchId)),
  );
  const [cand, setCand] = useState<InjuryMissCandidateDTO[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // §10.6.1/§15.1：集合是否被用户改过，以「打开面板时」的缺阵集合为基准；
  // 父组件保存后 reload 回来的最新 existing 不能反过来把旧勾选判成新改动。
  const baselineRef = useRef<number[]>((existing?.misses ?? []).map((x) => x.matchId));

  useEffect(() => {
    let dead = false;
    // 已有登记按登记取候选：自动登记跟展示队（转会后是新队），手动登记跟受伤队；
    // 新建登记仍按球队取候选。
    const path =
      existing?.id != null
        ? `/api/admin/injuries/candidates?injuryId=${existing.id}`
        : `/api/admin/injuries/candidates?teamId=${teamId}`;
    api<InjuryCandidatesResp>(path)
      .then((b) => {
        // 只留下 id 合法的行：候选来自网络，缺 matchId 的坏行会让所有复选框共用一个
        // undefined 状态——点一场就全被勾上，保存时还会把 undefined 发出去。
        if (!dead) setCand((b.candidates ?? []).filter((x) => Number.isInteger(x.matchId)));
      })
      .catch((e: unknown) => {
        if (!dead) setLoadErr(e instanceof Error ? e.message : "加载候选比赛失败");
      });
    return () => {
      dead = true;
    };
  }, [existing?.id, teamId]);

  // 伤名不再按事件档位过滤（spec §4.5：档位只决定 out_days 分布）；
  // 旧面板没有天数输入，因此列全部 active 名，按常见度从高到低。
  const options = INJURY_CATALOG.filter((it) => it.active).sort(
    (a, b) => b.weight - a.weight,
  );

  // existing 是异步拉来的（列表页先渲染面板、登记稍后到）：晚到时把登记内容灌进本地状态，
  // 否则保存会拿空表单走 PUT，把已有的伤名/备注/勾选清空。只在换了另一条登记时同步（按 id），
  // 保存后父组件重拉仍是同一条，用户刚填的内容不会被冲掉。
  const existingId = existing?.id ?? null;
  useEffect(() => {
    const ids = (existing?.misses ?? []).map((x) => x.matchId);
    baselineRef.current = ids;
    setName(existing?.injuryName ?? "");
    setNote(existing?.note ?? "");
    setPicked(new Set(ids));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingId]);

  const pickName = (n: string) => {
    setName(n);
  };
  const toggle = (id: number) => {
    setPicked((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  const collectionChanged = existing != null && !sameSet(picked, baselineRef.current);

  const save = () =>
    act(async () => {
      if (!existing && eventId == null) return "不知道要保存哪条登记，请关闭面板重开";
      const base = {
        injuryName: name || null,
        note: note || null,
      };
      // lifecycle spec §10.6.1 / §11.1：自动登记集合没变时不要回传 missMatchIds，
      // 否则服务端会把它当成显式覆盖；改集合必须显式落成手动模式。
      const missPart = existing
        ? collectionChanged
          ? { missMatchIds: [...picked], autoExpand: false }
          : {}
        : { missMatchIds: [...picked] };
      let resp: InjurySaveResp;
      if (existing) {
        resp = await api<InjurySaveResp>(`/api/admin/injuries/${existing.id}`, {
          method: "PUT",
          body: { ...base, ...missPart },
        });
      } else if (eventId != null) {
        resp = await api<InjurySaveResp>("/api/admin/injuries", {
          method: "POST",
          body: { eventId, ...base, ...missPart },
        });
      } else {
        return "不知道要保存哪条登记，请关闭面板重开";
      }
      // 保存成功后以服务端返回的集合为新基线：父组件 reload 前再改备注，
      // 不能把这次已保存的改动重复当成“用户刚改了集合”。
      const savedIds = resp.misses.map((x) => x.matchId);
      baselineRef.current = savedIds;
      setPicked(new Set(savedIds));
      onSaved();
      if (!existing) return `${playerName} 的伤停登记已建立（缺阵 ${picked.size} 场）`;
      const suffix: string[] = [];
      if (resp.reopened) suffix.push(COPY.heal.reopened);
      if (resp.ignoredMissMatchIds) suffix.push(COPY.save.ignoredMiss);
      return `${playerName} 的伤停登记已更新${suffix.length > 0 ? `；${suffix.join(" ")}` : ""}`;
    });

  const revoke = () =>
    act(async () => {
      if (!existing) return null;
      await api(`/api/admin/injuries/${existing.id}`, { method: "DELETE" });
      onSaved();
      return `${playerName} 的伤停登记已撤销`;
    });

  // 主客/对手按与候选来源一致的队判定：自动登记跟展示队，手动登记跟受伤队；
  // 新建登记没有 existing，回退调用方传入的球队。
  const ownTeamId = existing ? missTeamIdOf(existing) : teamId;

  // 候选按赛事分组：跨赛事勾选时能分清是哪届的场次
  const groups = new Map<number, { name: string; list: InjuryMissCandidateDTO[] }>();
  for (const x of cand ?? []) {
    const g = groups.get(x.tournamentId);
    if (g) g.list.push(x);
    else groups.set(x.tournamentId, { name: x.tournamentName, list: [x] });
  }

  // 已有登记但不在候选里的场（转会前旧队场次等）：也要渲染并可取消，
  // 否则“已勾选 N 场”里含看不见的场。候选未加载完前不渲染，避免先闪一遍。
  const candidateIds = new Set((cand ?? []).map((x) => x.matchId));
  const extraMisses =
    cand !== null || loadErr != null
      ? (existing?.misses ?? []).filter((m) => !candidateIds.has(m.matchId))
      : [];

  return (
    <div className="injury-reg">
      <div className="injury-reg-head">
        伤停登记 · {playerName}（{severity === "minor" ? "轻伤" : "重伤"}）——缺阵场次可跨赛事勾选，已完赛的也能补录
      </div>
      <div className="injury-reg-row">
        <select aria-label="具体伤名" className="input" value={name} onChange={(e) => pickName(e.target.value)}>
          <option value="">具体伤名（可选）</option>
          {options.map((it) => (
            <option key={it.name} value={it.name}>
              {it.name}
            </option>
          ))}
        </select>
        <input aria-label="备注"
          className="input"
          value={note}
          maxLength={200}
          onChange={(e) => setNote(e.target.value)}
          placeholder="备注（可选，200 字内）"
        />
      </div>
      {loadErr && <p className="error-text">{loadErr}</p>}
      {cand === null && !loadErr && <p className="muted">候选比赛加载中…</p>}
      {cand !== null && cand.length === 0 && (
        <p className="muted">该队还没有比赛，缺阵场次可以之后再补。</p>
      )}
      {[...groups.entries()].map(([gid, g]) => (
        <div key={gid}>
          <div className="injury-reg-group">{g.name}</div>
          <div className="injury-reg-matches">
            {g.list.map((x) => {
              // 候选比赛只对登记这支球队有意义：显示对手 + 本队是主是客
              const isHome = x.homeTeamId === ownTeamId;
              const opponent = isHome ? x.awayTeamName : x.homeTeamName;
              return (
                <label key={x.matchId}>
                  <input
                    type="checkbox"
                    checked={picked.has(x.matchId)}
                    disabled={busy}
                    onChange={() => toggle(x.matchId)}
                  />
                  <span>
                    第 {x.round} 轮 · {`vs ${opponent ?? "待定"}（${isHome ? "主" : "客"}）`}
                  </span>
                  <span className="ir-status">
                    {MATCH_STATUS[x.status]}
                    {x.status === "finished" ? "（补录）" : ""}
                  </span>
                </label>
              );
            })}
          </div>
        </div>
      ))}
      {extraMisses.length > 0 && (
        <div>
          <div className="injury-reg-group">{COPY.drawer.extraMisses(extraMisses.length)}</div>
          <div className="injury-reg-matches">
            {extraMisses.map((m) => (
              <label key={m.matchId}>
                <input
                  type="checkbox"
                  checked={picked.has(m.matchId)}
                  disabled={busy}
                  onChange={() => toggle(m.matchId)}
                />
                <span>{missTitle(m)}</span>
                <span className="ir-status">
                  {MATCH_STATUS[m.status]}
                  {m.status === "finished" ? "（补录）" : ""}
                </span>
              </label>
            ))}
          </div>
        </div>
      )}
      {existing != null && isHealed(existing) && collectionChanged && (
        <p className="injury-hint">{COPY.heal.reopenWarn}</p>
      )}
      {existing && (
        <span className="injury-reg-progress">
          已完赛 {existing.misses.filter((x) => x.status === "finished").length}/
          {existing.misses.length} 场，伤愈进度 {existing.recoverPercent}%
        </span>
      )}
      <div className="injury-reg-row">
        <button className="btn btn-sm" type="button" disabled={busy} onClick={save}>
          {existing ? (busy ? "保存中…" : "保存登记") : busy ? "提交中…" : "建立登记"}
        </button>
        {existing && (
          <button
            className="btn btn-sm btn-danger"
            type="button"
            disabled={busy}
            onClick={revoke}
          >
            撤销登记
          </button>
        )}
        <span className="muted">已勾选 {picked.size} 场</span>
      </div>
    </div>
  );
}
