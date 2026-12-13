import type { MatchDTO } from "../../shared/types";
import { BYE_NOTE } from "../../shared/matchNotes";

// 同 slot 的两回合只认同一个 stage/tree：资格赛多棵树各自从 slot 1 排起，否则会串场
const sameTie = (a: MatchDTO, b: MatchDTO) =>
  a.stageId === b.stageId && (a.treeNo ?? null) === (b.treeNo ?? null) && a.slot === b.slot;

// 双回合总比分：同 slot 另一 leg 也完赛后，以本行主队视角返回 [aggHome, aggAway]
export function computeAgg(m: MatchDTO, roundList: MatchDTO[]): [number, number] | null {
  if (m.leg == null || m.note === BYE_NOTE) return null;
  const sib = roundList.find(
    (x) => x.id !== m.id && sameTie(x, m) && x.leg != null && x.note !== BYE_NOTE,
  );
  if (!sib) return null;
  const leg1 = m.leg === 1 ? m : sib;
  const leg2 = m.leg === 1 ? sib : m;
  if (
    leg1.scoreHome == null ||
    leg1.scoreAway == null ||
    leg2.scoreHome == null ||
    leg2.scoreAway == null
  ) {
    return null;
  }
  // A = leg1 主队（leg2 主客互换）；A 的总比分 = leg1 主队进球 + leg2 客队进球
  const aggA = leg1.scoreHome + leg2.scoreAway;
  const aggB = leg1.scoreAway + leg2.scoreHome;
  return m.leg === 1 ? [aggA, aggB] : [aggB, aggA];
}

/** 次回合行副注：未开赛给首回合比分，已开打给总比分（均按次回合主队视角）。 */
export function secondLegNote(m: MatchDTO, roundList: MatchDTO[]): string | null {
  if (m.leg !== 2 || m.note === BYE_NOTE) return null;
  const leg1 = roundList.find(
    (x) => x.id !== m.id && sameTie(x, m) && x.leg === 1 && x.note !== BYE_NOTE,
  );
  if (!leg1 || leg1.scoreHome == null || leg1.scoreAway == null) return null;
  if (m.status === "pending") return `首回合 ${leg1.scoreAway}:${leg1.scoreHome}`;
  // 已开打却没有比分是数据缺口的异常态，宁可不出副注，也不要拿「首回合」冒充当前进度
  if (m.scoreHome == null || m.scoreAway == null) return null;
  return `总比分 ${m.scoreHome + leg1.scoreAway}:${m.scoreAway + leg1.scoreHome}`;
}

// 比分格：主比分一行，点球 / 次回合副注（首回合比分或总比分）放第二行小字，行宽风格与无点球场次一致
export function MatchScore({ m, tie }: { m: MatchDTO; tie: string | null }) {
  const s = (v: number | null) => (v === null ? "-" : String(v));
  const bye = m.note === BYE_NOTE;
  const showPen = !bye && m.penHome !== null && m.penAway !== null;
  return (
    <span className="mr-scorebox">
      <span className="mr-score">{bye ? "轮空" : `${s(m.scoreHome)} : ${s(m.scoreAway)}`}</span>
      {tie && !bye && <span className="mr-sub">{tie}</span>}
      {showPen && (
        <span className="mr-sub">
          点球 {m.penHome}:{m.penAway}
        </span>
      )}
    </span>
  );
}
