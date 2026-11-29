import { useState } from "react";
import { ASSIGN_LABEL, formTitle, POS_ZH } from "../../shared/tactics";
import { useTimeFmt } from "../lib/datetime";
import type { LineupAssignDTO, LineupDiffDTO, LineupPlayerDTO, TeamLineupDTO } from "../../shared/types";
import { AssignBadgeTag } from "./AssignCandidate";

function playerName(p: LineupPlayerDTO): string {
  const num = p.number ? `#${p.number} ` : "";
  return num + (p.name ?? "已离队");
}

// 队长与定位球清单：教练端赛前回显、管理端备案、公开端开赛后三处共用。
// 顺序由后端按 ASSIGN_GROUPS 排好（队长在最前），这里只负责画。
export function AssignList({ assign }: { assign: LineupAssignDTO[] }) {
  if (!assign || assign.length === 0) return null;
  return (
    <ul className="lu-assign">
      {assign.map((a) => (
        <li key={a.key} className={a.starter ? "" : "off"}>
          <i>{ASSIGN_LABEL[a.key] ?? a.key}</i>
          <span>
            {a.number ? `#${a.number} ` : ""}
            {a.name ?? "已离队"}
          </span>
          {!a.starter && <span className="lu-assign-off">已不在首发</span>}
          <AssignBadgeTag meta={a.meta} assignKey={a.key} />
        </li>
      ))}
    </ul>
  );
}

// 战术码备案展示：仅管理端路径传入 code，公开端不渲染
function CodeChip({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  function copy() {
    const done = () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(code).then(done, () => {});
      return;
    }
    const ta = document.createElement("textarea");
    ta.value = code;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      done();
    } catch {
      /* 忽略 */
    }
    document.body.removeChild(ta);
  }
  return (
    <p className="lu-code">
      <code>{code}</code>
      <button type="button" className="btn btn-sm" onClick={copy}>
        {copied ? "已复制" : "复制"}
      </button>
    </p>
  );
}

// 「较上场」摘要拼装（v5.14.0 计划 §3）。返回 null = 完全没变（调用方画灰字「没变」）；
// big = 大改/换血（摘要整段加粗）。人数段省略 0 值：不写「首发换 0 人」「替补 +0/−0」。
function lineupDiffSummary(l: TeamLineupDTO, diff: LineupDiffDTO): { text: string; big: boolean } | null {
  const inS = diff.inStarters.length;
  const outS = diff.outStarters.length;
  const inB = diff.inBench.length;
  const outB = diff.outBench.length;
  const peopleChanged = inS > 0 || outS > 0 || inB > 0 || outB > 0;
  if (!peopleChanged && !diff.formChanged) {
    // 人没动、阵型没变：只剩战术码两态可报（码没变 = 没变）
    if (diff.codeChanged === false) return null;
    if (diff.codeChanged === null) return { text: "人没变 · 上一场没存战术码", big: false };
    return { text: "人没变 · 战术码变了", big: false };
  }
  // 继续出战 M = 本场首发 − 本场新面孔；大改 = 阵型变或首发换 ≥4；换血 = 大改且 M ≤2
  const continueN = l.starters.length - inS;
  const big = diff.formChanged || inS >= 4;
  const overhaul = big && continueN <= 2;
  const segs: string[] = [];
  if (inS > 0) {
    segs.push(
      overhaul
        ? `几乎全换（只剩 ${continueN} 人继续出战）`
        : `首发换 ${inS} 人${big ? `（${continueN} 人继续出战）` : ""}`,
    );
  }
  const bench: string[] = [];
  if (inB > 0) bench.push(`+${inB}`);
  if (outB > 0) bench.push(`−${outB}`);
  if (bench.length > 0) segs.push(`替补 ${bench.join("/")}`);
  if (diff.formChanged) segs.push("阵型变了");
  else if (diff.codeChanged === null) segs.push("上一场没存战术码");
  else if (diff.codeChanged) segs.push("战术码变了");
  return { text: segs.join(" · "), big };
}

function LineupSide({
  label,
  l,
  code,
  diff,
}: {
  label: string;
  l: TeamLineupDTO | null;
  code?: string;
  diff?: LineupDiffDTO | null;
}) {
  const { dateTime } = useTimeFmt();
  if (!l) {
    return (
      <div className="lu-col lu-none">
        <b>{label}</b>
        <p className="muted">未提交阵容</p>
      </div>
    );
  }
  const capPid = l.assign?.find((a) => a.key === "captain")?.playerId ?? null;
  // 差异标记（v5.14.0 计划 §3）：仅小改（非大改/非换血）逐人标「新」；大改/换血靠加粗摘要 + 下场行。
  // diff 为空时以下全部退化为原渲染：集合为空、summary 分支不进、下场/替补出行不渲染。
  const inStarterIds = new Set(diff?.inStarters.map((p) => p.playerId) ?? []);
  const inBenchIds = new Set(diff?.inBench.map((p) => p.playerId) ?? []);
  const big = diff != null && (diff.formChanged || diff.inStarters.length >= 4);
  const markNew = diff != null && !big; // 换血是大改的子集，!big 即「非大改且非换血」
  const summary = diff ? lineupDiffSummary(l, diff) : null;
  const benchText = l.bench
    .map((b) => playerName(b) + (inBenchIds.has(b.playerId) ? "（新）" : ""))
    .join("、");
  return (
    <div className="lu-col">
      <b>
        {label} · {l.teamName}
      </b>
      <span className="lu-form">{formTitle(l.form)}</span>
      {diff != null &&
        (summary === null ? (
          <p className="muted">较上场：没变</p>
        ) : summary.text ? (
          summary.big ? (
            <p>
              <b>较上场：{summary.text}</b>
            </p>
          ) : (
            <p>较上场：{summary.text}</p>
          )
        ) : null)}
      <ol className="lu-starters">
        {l.starters.map((s) => (
          <li key={s.lid} title={POS_ZH[s.position] ?? s.position}>
            <i>{s.position}</i>
            {playerName(s)}
            {markNew && inStarterIds.has(s.playerId) && <b>新</b>}
            {capPid != null && s.playerId === capPid && (
              <span className="lu-cap" title="队长">
                C
              </span>
            )}
          </li>
        ))}
      </ol>
      {diff != null && diff.outStarters.length > 0 && (
        <p className="lu-bench">
          下场：
          {diff.outStarters
            .map((p) => `${p.name ?? "已离队"}${p.position ? `（${p.position}）` : ""}`)
            .join("、")}
        </p>
      )}
      {l.bench.length > 0 && <p className="lu-bench">替补：{benchText}</p>}
      {diff != null && diff.outBench.length > 0 && (
        <p className="lu-bench">替补出：{diff.outBench.map((p) => p.name ?? "已离队").join("、")}</p>
      )}
      <AssignList assign={l.assign ?? []} />
      <p className="lu-meta">
        提交于 {dateTime(l.submittedAt)}
        {l.submittedBy ? ` · ${l.submittedBy}` : ""}
        {l.viaProxy && <span className="proxy-badge">代打</span>}
      </p>
      {code && <CodeChip code={code} />}
    </div>
  );
}

// 双方提交的战术阵容并排：公开单场页（开赛后）与管理端单场（备案）共用
// homeCode/awayCode 仅管理端备案路径传入，公开端不带（战术码不对公开端展示）
// homeDiff/awayDiff 同为管理端专属（较上场差异），公开端不带、渲染与旧版一致
export function LineupGrid({
  home,
  away,
  homeCode,
  awayCode,
  homeDiff,
  awayDiff,
}: {
  home: TeamLineupDTO | null;
  away: TeamLineupDTO | null;
  homeCode?: string;
  awayCode?: string;
  homeDiff?: LineupDiffDTO | null;
  awayDiff?: LineupDiffDTO | null;
}) {
  return (
    <div className="lu-grid">
      <LineupSide label="主队" l={home} code={homeCode} diff={homeDiff} />
      <LineupSide label="客队" l={away} code={awayCode} diff={awayDiff} />
    </div>
  );
}
