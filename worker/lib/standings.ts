import type {
  CarryMode,
  FormLetter,
  NextOpponentDTO,
  StageStandingDTO,
  StandingGroupDTO,
  StandingTrendPointDTO,
  TiebreakerKey,
} from "../../shared/types";
import { isKnockoutKind, type StageKind } from "../../shared/types";
import { mediaUrl } from "./media";
import { BYE_NOTE } from "../../shared/matchNotes";
import {
  DEFAULT_FAIR_PLAY_COEFFS,
  fairPlayByEntry,
  type FairPlayCardEvent,
  type FairPlayCoeffs,
} from "../../shared/fairPlay";
import { getFairPlayCoeffs, readStageFairPlayEvents } from "./fairPlay";
// 积分重算 + 淘汰晋级器（TECH_DESIGN §6：全量重算而非增量累加，
// 报分/改分/改判走同一条路径，永远收敛到正确结果）
// 两个构建器都只读 + 返回 D1PreparedStatement[]，由调用方与报分写入合并进
// 同一个 db.batch 原子提交（D1 batch = 隐式事务）。

export type FinishedMatchRow = {
  home_entry_id: number | null;
  away_entry_id: number | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  walkover_side: string | null;
};

// ---------- 带入积分：从上游循环赛阶段按倍数带分 ----------
// 配置写在目标阶段自己的 config_json.carry（见 shared/types.ts 的 CarryConfig）。
// 折算基数就是源阶段榜上的实际积分（源 standing.pts，注意它已经扣过该阶段命中的扣分）：
// 罚分把源阶段的分打低，下游带入的部分就跟着少，不做任何「加回扣分」的还原；
// 链式带入（A→B→C）自动成立，因为 B.pts 里已经含了 B 带入的分。
// 倍数是浮点倍数：1 = 源分照搬、0.5 = 一半、0 = 不带分（v5.6.1 起从百分数改口径，
// 5.6.0 期间写下的百分数由迁移 0028 一次性换算成倍数）。
type StageLite = { id: number; kind: string; name: string | null; sort_order: number };

type CarryResolution = { fromStageId: number; mode: CarryMode; multiplier: number };

export function listStages(db: D1Database, tournamentId: number): Promise<D1Result<StageLite>> {
  return db
    .prepare(`SELECT id, kind, name, sort_order FROM stage WHERE tournament_id = ?`)
    .bind(tournamentId)
    .all<StageLite>();
}

export function normalizeCarry(
  raw: unknown
): { fromStage?: number; mode: CarryMode; multiplier: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as { fromStage?: unknown; mode?: unknown; multiplier?: unknown };
  const m = typeof c.multiplier === "number" ? c.multiplier : Number(c.multiplier);
  // 倍数是浮点倍数（1 = 原分）：非有限值或负数一律当没配（非法配置由写入端点拦，读侧稳健降级）
  if (!Number.isFinite(m) || m < 0) return null;
  const from = Number(c.fromStage);
  return {
    fromStage: Number.isInteger(from) && from > 0 ? from : undefined,
    // 方式缺省「积分+战绩」（v5.6.1 起的默认值；界面也按这个默认值写配置）
    mode: c.mode === "points" ? "points" : "record",
    multiplier: m,
  };
}

// 纯函数：在候选阶段里挑出源阶段。只认排在本阶段前面的 round_robin 阶段 ——
// 带入的前提是源榜已经算完，排在后面或类型不对都当没配。
export function pickCarrySource(
  kind: string,
  sortOrder: number,
  rawCarry: unknown,
  stages: StageLite[]
): CarryResolution | null {
  if (kind !== "round_robin") return null;
  const carry = normalizeCarry(rawCarry);
  if (!carry) return null;
  const earlier = stages.filter((s) => s.kind === "round_robin" && s.sort_order < sortOrder);
  const src =
    carry.fromStage != null
      ? earlier.find((s) => s.id === carry.fromStage)
      : earlier.sort((a, b) => b.sort_order - a.sort_order)[0];
  if (!src) return null;
  return { fromStageId: src.id, mode: carry.mode, multiplier: carry.multiplier };
}

// stage.config_json 解析：坏了就当没配，别让一张脏配置把整张榜打崩
export function parseStageConfigJson(configJson: string | null): Record<string, unknown> {
  try {
    return (JSON.parse(configJson || "{}") ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

type CarrySourceRow = {
  entry_id: number;
  pts: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  gf: number;
  ga: number;
};

// 一个阶段算完后的每队「带入基数 + 战绩」：raw 就是榜上那个实际积分（净值，扣分已经在里面）——
// 下游按它折算，所以罚分会顺着带入链传导到后面的阶段。
export type StageTotals = {
  raw: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  gf: number;
  ga: number;
};

export type CarriedEntry = {
  pts: number;
  // record 模式叠加的战绩列（点球计次不叠：它只在同分/计分语义内部用，叠了会让口径含糊）
  played: number;
  won: number;
  drawn: number;
  lost: number;
  gf: number;
  ga: number;
};

// 读源阶段榜上的实际积分与战绩。源阶段还没算过榜（行不存在）→ 无带入。
async function readStageTotals(db: D1Database, stageId: number): Promise<Map<number, StageTotals>> {
  const res = await db
    .prepare(
      `SELECT entry_id, pts, played, won, drawn, lost, gf, ga
       FROM standing WHERE stage_id = ?`
    )
    .bind(stageId)
    .all<CarrySourceRow>();
  return new Map(
    (res.results ?? []).map((r) => [
      r.entry_id,
      {
        raw: r.pts,
        played: r.played,
        won: r.won,
        drawn: r.drawn,
        lost: r.lost,
        gf: r.gf,
        ga: r.ga,
      },
    ])
  );
}

// 按倍数折算带入分（倍数浮点，1 = 源分照搬；四舍五入到整数分）
export function applyCarryTotals(src: StageTotals, multiplier: number): CarriedEntry {
  return {
    pts: Math.round(src.raw * multiplier),
    played: src.played,
    won: src.won,
    drawn: src.drawn,
    lost: src.lost,
    gf: src.gf,
    ga: src.ga,
  };
}

// 本阶段命中的扣分合计：阶段级（stage_id = 本阶段）+ 全赛事（stage_id IS NULL）。
// 阶段级扣分不穿透到下游阶段，下游只汇总自己命中的那些。
async function readStageDeducts(db: D1Database, stageId: number): Promise<Map<number, number>> {
  const res = await db
    .prepare(
      `SELECT d.entry_id, SUM(d.points) AS pts FROM points_deduction d
       WHERE (d.stage_id IS NULL OR d.stage_id = ?)
         AND d.entry_id IN (SELECT id FROM entry WHERE tournament_id = (SELECT tournament_id FROM stage WHERE id = ?))
       GROUP BY d.entry_id`
    )
    .bind(stageId, stageId)
    .all<{ entry_id: number; pts: number }>();
  return new Map((res.results ?? []).map((r) => [r.entry_id, r.pts]));
}

const ZERO_RECORD = { played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0 };

// ---------- 纯计分：从已结束场次算每队战绩 ----------
// 胜 3 平 1 负 0；平分且录了点球 → 点胜 2 分 / 点负 1 分（penWon/penLost 计次）；
// 双弃权双方各记一负、0 分、不计进失球。只统计 entryIds 里出现的两队都在场的场次。
export type StandingScoring = {
  played: number;
  won: number;
  drawn: number;
  lost: number;
  gf: number;
  ga: number;
  pts: number;
  penWon: number;
  penLost: number;
};

export function scoreStandingMatches(
  entryIds: Iterable<number>,
  matches: FinishedMatchRow[]
): Map<number, StandingScoring> {
  const rows = new Map<number, StandingScoring>();
  for (const id of entryIds) {
    rows.set(id, {
      played: 0,
      won: 0,
      drawn: 0,
      lost: 0,
      gf: 0,
      ga: 0,
      pts: 0,
      penWon: 0,
      penLost: 0,
    });
  }
  for (const m of matches) {
    if (m.home_entry_id == null || m.away_entry_id == null) continue;
    const home = rows.get(m.home_entry_id);
    const away = rows.get(m.away_entry_id);
    if (!home || !away) continue;
    const sh = m.score_home ?? 0;
    const sa = m.score_away ?? 0;
    home.played++;
    away.played++;
    // 双弃权：双方各记一场负、0 分，进失球不计（不给第三方刷净胜球空间）
    if (m.walkover_side === "both") {
      home.lost++;
      away.lost++;
      continue;
    }
    home.gf += sh;
    home.ga += sa;
    away.gf += sa;
    away.ga += sh;
    if (sh > sa) {
      home.won++;
      home.pts += 3;
      away.lost++;
    } else if (sh < sa) {
      away.won++;
      away.pts += 3;
      home.lost++;
    } else if (m.pen_home != null && m.pen_away != null && m.pen_home !== m.pen_away) {
      // 平分点球决胜：仍是平局（胜平负记平），点胜 2 分、点负 1 分
      home.drawn++;
      away.drawn++;
      if (m.pen_home > m.pen_away) {
        home.penWon++;
        home.pts += 2;
        away.penLost++;
        away.pts += 1;
      } else {
        away.penWon++;
        away.pts += 2;
        home.penLost++;
        home.pts += 1;
      }
    } else {
      home.drawn++;
      home.pts += 1;
      away.drawn++;
      away.pts += 1;
    }
  }
  return rows;
}

// ---------- 逐轮排名快照：纯计算 ----------
// 只取从最小轮次起连续完整的轮次前缀：某轮含未 finished 的真实场次就停在那之前；
// 轮空场（BYE_NOTE 或无对手）不算真实场次，不阻塞轮次，只有轮空场的轮次也不生成。
// 每轮按截至该轮的全部已结束真实场次重算战绩与排名（含带入/扣分/同分链/分组），写入快照行。
export type SnapshotEntryRow = {
  id: number;
  team_id: number;
  group_id: number | null;
  seed: number;
};

export type SnapshotMatchRow = {
  round: number;
  status: string;
  note: string | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  walkover_side: string | null;
};

export type RankSnapshotRow = {
  stageId: number;
  groupKey: number;
  stageRound: number;
  entryId: number;
  teamId: number;
  rank: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  pts: number;
  pointsDeducted: number;
};

const isRealMatch = (m: SnapshotMatchRow): boolean =>
  (m.note ?? "") !== BYE_NOTE && m.home_entry_id != null && m.away_entry_id != null;

const toFinishedMatchRow = (m: SnapshotMatchRow): FinishedMatchRow => ({
  home_entry_id: m.home_entry_id,
  away_entry_id: m.away_entry_id,
  score_home: m.score_home,
  score_away: m.score_away,
  pen_home: m.pen_home,
  pen_away: m.pen_away,
  walkover_side: m.walkover_side,
});

export function buildRankSnapshotRows(input: {
  stageId: number;
  kind: "group" | "round_robin";
  entries: SnapshotEntryRow[];
  matches: SnapshotMatchRow[];
  carry: { mode: CarryMode; carriedByEntry: Map<number, CarriedEntry> } | null;
  deducts: Map<number, number>;
  chain: TiebreakerKey[];
  cardEvents?: FairPlayCardEvent[];
  fairPlayCoeffs?: FairPlayCoeffs;
}): RankSnapshotRow[] {
  const {
    stageId,
    kind,
    entries,
    matches,
    carry,
    deducts,
    chain,
    cardEvents = [],
    fairPlayCoeffs = DEFAULT_FAIR_PLAY_COEFFS,
  } = input;
  if (entries.length === 0) return [];
  const entryIds = entries.map((e) => e.id);
  const entryIdSet = new Set(entryIds);
  // 只认参赛集内的真实场次：参赛集外（如 source 收敛后残留）的场次不影响本榜轮次完整性，
  // 与 scoreStandingMatches 忽略集外场次的口径一致。
  const realMatches = matches.filter(
    (m) =>
      isRealMatch(m) &&
      m.home_entry_id != null &&
      m.away_entry_id != null &&
      entryIdSet.has(m.home_entry_id) &&
      entryIdSet.has(m.away_entry_id)
  );

  // 轮次完整性：从最小轮次起逐轮检查，遇到第一轮含未 finished 的真实场次即停止
  const rounds = [...new Set(realMatches.map((m) => m.round))].sort((a, b) => a - b);
  const completeRounds: number[] = [];
  for (const r of rounds) {
    if (realMatches.some((m) => m.round === r && m.status !== "finished")) break;
    completeRounds.push(r);
  }
  if (completeRounds.length === 0) return [];

  const out: RankSnapshotRow[] = [];

  for (const r of completeRounds) {
    const upTo = realMatches.filter((m) => m.status === "finished" && m.round <= r);
    const scored = scoreStandingMatches(entryIds, upTo.map(toFinishedMatchRow));
    const h2hRows = upTo.map(toFinishedMatchRow);
    // 公平竞赛按截至该轮累计牌事件计算（rank 排序用；快照表不落 fairPlay 列）
    const fairPlay = fairPlayByEntry(
      cardEvents.filter((e) => (e.round ?? 0) <= r),
      fairPlayCoeffs
    );

    const standRows: StandRow[] = entries.map((e) => {
      const s = scored.get(e.id)!;
      const carried = carry?.carriedByEntry.get(e.id);
      const carriedPts = carried?.pts ?? 0;
      const rec = carry?.mode === "record" && carried ? carried : ZERO_RECORD;
      const deducted = deducts.get(e.id) ?? 0;
      return {
        entryId: e.id,
        teamId: e.team_id,
        teamName: "",
        teamLogoUrl: null,
        groupId: e.group_id,
        seed: e.seed,
        played: s.played + rec.played,
        won: s.won + rec.won,
        drawn: s.drawn + rec.drawn,
        lost: s.lost + rec.lost,
        goalsFor: s.gf + rec.gf,
        goalsAgainst: s.ga + rec.ga,
        penWon: s.penWon,
        penLost: s.penLost,
        pts: s.pts + carriedPts - deducted,
        pointsDeducted: deducted,
        carriedPts,
        fairPlay: fairPlay.get(e.id) ?? 0,
        rank: 0,
      };
    });

    const buckets = new Map<number, StandRow[]>();
    for (const row of standRows) {
      const key = kind === "group" ? (row.groupId ?? 0) : 0;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(row);
    }
    for (const [groupKey, bucket] of buckets) {
      sortStandRows(bucket, chain, h2hRows);
      for (const row of bucket) {
        out.push({
          stageId,
          groupKey,
          stageRound: r,
          entryId: row.entryId,
          teamId: row.teamId,
          rank: row.rank,
          played: row.played,
          won: row.won,
          drawn: row.drawn,
          lost: row.lost,
          goalsFor: row.goalsFor,
          goalsAgainst: row.goalsAgainst,
          pts: row.pts,
          pointsDeducted: row.pointsDeducted,
        });
      }
    }
  }
  return out;
}

// ---------- 积分：算出某 stage 的 standing 重建语句 ----------
// 胜 3 平 1 负 0；平分且录了点球 → 点胜 2 分 / 点负 1 分（pen_won/pen_lost 计次）。
// 落库的 pts = 本阶段得分 + 带入分 − 本阶段命中扣分（两项都单独落列，榜单要标出来）。
// 淘汰阶段无积分榜，返回 null。
// computedTotals 是同一轮级联重建里「已算过（但尚未提交）」的源阶段基数，见下方重建入口。
async function computeStageStandings(
  db: D1Database,
  stageId: number,
  computedTotals?: Map<number, Map<number, StageTotals>>
): Promise<{ stmts: D1PreparedStatement[]; totals: Map<number, StageTotals> } | null> {
  const stage = await db
    .prepare("SELECT kind, tournament_id, sort_order, config_json FROM stage WHERE id = ?")
    .bind(stageId)
    .first<{
      kind: StageKind;
      tournament_id: number;
      sort_order: number;
      config_json: string | null;
    }>();
  if (!stage || isKnockoutKind(stage.kind)) return null;

  // 参赛集：小组阶段取挂在本阶段组下的 entry；循环赛默认本赛事全部报名。
  // 例外：配了 source（从上游取人）的循环赛阶段，参赛集收敛为「本阶段场次里出现过的 entry」——
  // 否则被上一阶段淘汰、没进本阶段的队会带着带入分留在榜上。还没有场次时回退全量（编排中途也能看榜）。
  const stageCfg = parseStageConfigJson(stage.config_json);
  const scopeEntries = stage.kind === "round_robin" && stageCfg.source != null;
  const entries = scopeEntries
    ? await db
        .prepare(
          `SELECT e.id, e.team_id, e.seed, e.group_id FROM entry e
           WHERE e.tournament_id = ?
             AND e.id IN (
               SELECT home_entry_id FROM match WHERE stage_id = ? AND home_entry_id IS NOT NULL
               UNION
               SELECT away_entry_id FROM match WHERE stage_id = ? AND away_entry_id IS NOT NULL
             )`
        )
        .bind(stage.tournament_id, stageId, stageId)
        .all<{ id: number; team_id: number; seed: number; group_id: number | null }>()
    : stage.kind === "group"
      ? await db
          .prepare(
            `SELECT e.id, e.team_id, e.seed, e.group_id FROM entry e
             WHERE e.group_id IN (SELECT id FROM "group" WHERE stage_id = ?)`
          )
          .bind(stageId)
          .all<{ id: number; team_id: number; seed: number; group_id: number | null }>()
      : await db
          .prepare(`SELECT e.id, e.team_id, e.seed, e.group_id FROM entry e WHERE e.tournament_id = ?`)
          .bind(stage.tournament_id)
          .all<{ id: number; team_id: number; seed: number; group_id: number | null }>();

  // 收敛后空表（配了 source 但场次被清空）→ 回退全量报名，与「无场次回退全量」同一口径
  const entryRows =
    scopeEntries && (entries.results ?? []).length === 0
      ? await db
          .prepare(`SELECT e.id, e.team_id, e.seed, e.group_id FROM entry e WHERE e.tournament_id = ?`)
          .bind(stage.tournament_id)
          .all<{ id: number; team_id: number; seed: number; group_id: number | null }>()
      : entries;

  const allStages = await listStages(db, stage.tournament_id);
  const carry = pickCarrySource(stage.kind, stage.sort_order, stageCfg.carry, allStages.results ?? []);
  // 源阶段的带入基数：同一轮级联重建里，源阶段可能刚被算过但还没提交（语句在 batch 之后才生效），
  // 所以优先用本轮内存里的结果，读库只作为兜底 —— 否则下游会带上改分前的旧值。
  let carriedByEntry = new Map<number, CarriedEntry>();
  if (carry) {
    const carrySource =
      computedTotals?.get(carry.fromStageId) ?? (await readStageTotals(db, carry.fromStageId));
    carriedByEntry = new Map(
      [...carrySource.entries()].map(([entryId, t]) => [
        entryId,
        applyCarryTotals(t, carry.multiplier),
      ])
    );
  }
  const deducts = await readStageDeducts(db, stageId);
  // 公平竞赛：赛事系数配置 + 本阶段已完赛牌事件 → entryId → 积分（缺省 0 保持旧行为）
  const [fairPlayCoeffs, cardEvents] = await Promise.all([
    getFairPlayCoeffs(db, stage.tournament_id),
    readStageFairPlayEvents(db, stageId),
  ]);
  const fairPlayMap = fairPlayByEntry(cardEvents, fairPlayCoeffs);

  // 取本阶段全部场次：finished 用于积分榜计分，pending/live 与轮空场交给快照构建器判断轮次是否完整
  const matchRows = await db
    .prepare(
      `SELECT round, status, note, home_entry_id, away_entry_id,
              score_home, score_away, pen_home, pen_away, walkover_side
       FROM match WHERE stage_id = ?`
    )
    .bind(stageId)
    .all<SnapshotMatchRow>();
  const allMatches = matchRows.results ?? [];
  const finished = allMatches.filter((m) => m.status === "finished").map(toFinishedMatchRow);

  const entryList = entryRows.results ?? [];
  const scored = scoreStandingMatches(
    entryList.map((e) => e.id),
    finished
  );

  const totals = new Map<number, StageTotals>();
  const stmts: D1PreparedStatement[] = [
    db.prepare("DELETE FROM standing WHERE stage_id = ?").bind(stageId),
    ...entryList.map((e) => {
      const entryId = e.id;
      const r = scored.get(entryId)!;
      const carried = carriedByEntry.get(entryId);
      const carriedPts = carried?.pts ?? 0;
      // record 模式：场次列叠加源阶段战绩（总战绩口径）；points 模式只看本阶段
      const rec = carry?.mode === "record" && carried ? carried : ZERO_RECORD;
      const deduct = deducts.get(entryId) ?? 0;
      // 落库的分 = 本阶段得分 + 带入分 − 本阶段命中扣分；带入基数是上游这个值（不是「未扣分总分」），
      // 所以上面算一遍、写库和给下游的都用它，两者不会走岔
      const pts = r.pts + carriedPts - deduct;
      // 供本轮下游阶段直接引用：raw 取落库的那个分值（含带入、已扣扣分），与读库口径一致
      totals.set(entryId, {
        raw: pts,
        played: r.played + rec.played,
        won: r.won + rec.won,
        drawn: r.drawn + rec.drawn,
        lost: r.lost + rec.lost,
        gf: r.gf + rec.gf,
        ga: r.ga + rec.ga,
      });
      return db
        .prepare(
          `INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga, pen_won, pen_lost, carried_pts, deduct_pts, carried_played, fair_play)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          stageId,
          e.group_id,
          entryId,
          r.played + rec.played,
          r.won + rec.won,
          r.drawn + rec.drawn,
          r.lost + rec.lost,
          pts,
          r.gf + rec.gf,
          r.ga + rec.ga,
          r.penWon,
          r.penLost,
          carriedPts,
          deduct,
          // carried_played（v5.8.0 对账用）：played 里来自带入的基数 = 本行叠加的源阶段场次。
          // 记「当时带进来的那个数」而不是「源阶段现在的 played」——源阶段继续开打后会漂移，
          // 拿它当期望值会给每一张带入榜误报不一致（对账等式要精确）。
          rec.played,
          fairPlayMap.get(entryId) ?? 0
        );
    }),
  ];

  // 逐轮排名快照与 standing 同批重写：先清本阶段旧快照，再按每 6 行（15 列 × 6 = 90 参数）分块插入
  const snapshotRows = buildRankSnapshotRows({
    stageId,
    kind: stage.kind === "group" ? "group" : "round_robin",
    entries: entryList,
    matches: allMatches,
    carry: carry ? { mode: carry.mode, carriedByEntry } : null,
    deducts,
    chain: await getTiebreakers(db, stage.tournament_id),
    cardEvents,
    fairPlayCoeffs,
  });
  stmts.push(
    db
      .prepare("DELETE FROM standing_rank_snapshot WHERE tournament_id = ? AND stage_id = ?")
      .bind(stage.tournament_id, stageId)
  );
  const SNAPSHOT_INSERT_CHUNK = 6;
  for (let i = 0; i < snapshotRows.length; i += SNAPSHOT_INSERT_CHUNK) {
    const chunk = snapshotRows.slice(i, i + SNAPSHOT_INSERT_CHUNK);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
    stmts.push(
      db
        .prepare(
          `INSERT INTO standing_rank_snapshot
             (tournament_id, stage_id, group_key, stage_round, entry_id, team_id,
              rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted)
           VALUES ${placeholders}`
        )
        .bind(
          ...chunk.flatMap((r) => [
            stage.tournament_id,
            r.stageId,
            r.groupKey,
            r.stageRound,
            r.entryId,
            r.teamId,
            r.rank,
            r.played,
            r.won,
            r.drawn,
            r.lost,
            r.goalsFor,
            r.goalsAgainst,
            r.pts,
            r.pointsDeducted,
          ])
        )
    );
  }
  return { stmts, totals };
}

// ---------- 级联重建：受影响的阶段 + 所有排在其后的积分阶段 ----------
// 带入分与「从上游取人」都只允许引用排在前面的阶段，所以下游必在后方 —— 顺着 config 找引用反而会
// 漏掉「缺省取上一阶段」这种隐式依赖，不如按 sort_order 把后面全部重算（阶段数很小，重建是幂等的）。
// 不重算下游的后果：源阶段改分/改判后，下游榜里留着按旧分算出的带入分。
//
// 按 sort_order 顺序算：同一条链上的下游用本轮已算出的上游基数（computedTotals），
// 而不是库里的旧值 —— 语句要等 batch 提交才生效，光靠读库会慢一拍。
//
// 写路径统一入口：stageIds 给受影响的阶段（null = 全赛事扣分 → 全部积分阶段）；
// stageId 对应 buildStandingsChainStmts 的「本阶段 + 下游」。
//
// 重算条件：该阶段已经算过榜，或已经有完赛场次（首场报分后的第一次建榜）。
// 两个都不满足的阶段跳过 —— 没开打又没算过榜的阶段不该因为删场次/改扣分凭空冒出一张全 0 的表。
export async function buildStandingsForStagesStmts(
  db: D1Database,
  tournamentId: number,
  stageIds: (number | null)[]
): Promise<D1PreparedStatement[]> {
  // 始终先清理本赛事已转为淘汰/资格赛阶段的旧快照（即使本次没有要重算的积分阶段）
  const out: D1PreparedStatement[] = [
    db
      .prepare(
        `DELETE FROM standing_rank_snapshot
         WHERE tournament_id = ?
           AND stage_id IN (
             SELECT id FROM stage WHERE tournament_id = ? AND kind IN ('elim', 'qualifier')
           )`
      )
      .bind(tournamentId, tournamentId),
  ];
  const res = await db
    .prepare(
      `SELECT s.id, s.sort_order,
              (SELECT COUNT(*) FROM standing x WHERE x.stage_id = s.id) AS has_rows,
              (SELECT COUNT(*) FROM match m WHERE m.stage_id = s.id AND m.status = 'finished') AS has_finished
       FROM stage s
       WHERE s.tournament_id = ? AND s.kind NOT IN ('elim', 'qualifier')
       ORDER BY s.sort_order`
    )
    .bind(tournamentId)
    .all<{ id: number; sort_order: number; has_rows: number; has_finished: number }>();
  const stages = res.results ?? [];
  if (stages.length === 0) return out;
  const orderOf = new Map(stages.map((s) => [s.id, s.sort_order]));
  const allAffected = stageIds.some((id) => id == null);
  const targets = allAffected
    ? stages
    : stages.filter((s) =>
        stageIds.some((id) => {
          const from = id == null ? undefined : orderOf.get(id);
          return from != null && s.sort_order >= from;
        })
      );
  const computedTotals = new Map<number, Map<number, StageTotals>>();
  for (const s of targets) {
    if (s.has_rows === 0 && s.has_finished === 0) continue;
    const done = await computeStageStandings(db, s.id, computedTotals);
    if (!done) continue;
    computedTotals.set(s.id, done.totals);
    out.push(...done.stmts);
  }
  return out;
}

// 单阶段重算（finish design §7.1）：finish 的 standings/restat phase 一个 alarm 只算一个 stage，
// 不能复用 buildStandingsForStagesStmts（它会顺着 sort_order 把下游全部展开）。
// 跳过条件按 design §7.1：既没有报名、也没有现成榜行的空阶段才跳过 —— 有报名但还没排赛程的
// 阶段仍要重算（不能以「无场次」为唯一条件）。淘汰/资格赛没有积分榜，只清理旧快照。
export async function buildStandingsForOneStageStmts(
  db: D1Database,
  stageId: number
): Promise<D1PreparedStatement[]> {
  const stage = await db
    .prepare(
      `SELECT s.kind, s.tournament_id,
              (SELECT COUNT(*) FROM standing x WHERE x.stage_id = s.id) AS has_rows,
              CASE s.kind
                WHEN 'group' THEN (SELECT COUNT(*) FROM entry e
                                     JOIN "group" g ON g.id = e.group_id
                                    WHERE g.stage_id = s.id)
                WHEN 'round_robin' THEN (SELECT COUNT(*) FROM entry e WHERE e.tournament_id = s.tournament_id)
                ELSE 0
              END AS entry_count
       FROM stage s WHERE s.id = ?`
    )
    .bind(stageId)
    .first<{ kind: StageKind; tournament_id: number; has_rows: number; entry_count: number }>();
  if (!stage) return [];
  if (isKnockoutKind(stage.kind)) {
    return [
      db
        .prepare("DELETE FROM standing_rank_snapshot WHERE tournament_id = ? AND stage_id = ?")
        .bind(stage.tournament_id, stageId),
    ];
  }
  if (stage.has_rows === 0 && stage.entry_count === 0) return [];
  const done = await computeStageStandings(db, stageId);
  return done?.stmts ?? [];
}

export async function buildStandingsChainStmts(
  db: D1Database,
  stageId: number
): Promise<D1PreparedStatement[]> {
  const st = await db
    .prepare("SELECT tournament_id FROM stage WHERE id = ?")
    .bind(stageId)
    .first<{ tournament_id: number }>();
  if (!st) return [];
  return buildStandingsForStagesStmts(db, st.tournament_id, [stageId]);
}

// ---------- 晋级器：把已决出的轮次胜者填进下一轮 slot ----------
// 仅淘汰阶段；幂等：pending 的下游场反复重填；需要换人但场已开打 → AdvancerError。
type MatchRow = {
  id: number;
  round: number;
  slot: number;
  leg: number | null;
  home_entry_id: number | null;
  away_entry_id: number | null;
  score_home: number | null;
  score_away: number | null;
  pen_home: number | null;
  pen_away: number | null;
  status: "pending" | "live" | "finished";
  winner_entry_id: number | null;
  note: string | null;
};

export class AdvancerError extends Error {}

export async function buildAdvanceStmts(
  db: D1Database,
  stageId: number
): Promise<D1PreparedStatement[]> {
  const res = await db
    .prepare(
      `SELECT id, round, slot, leg, home_entry_id, away_entry_id, score_home, score_away,
              pen_home, pen_away, status, winner_entry_id, note
       FROM match WHERE stage_id = ? ORDER BY round, slot, leg`
    )
    .bind(stageId)
    .all<MatchRow>();
  const all = res.results ?? [];
  if (all.length === 0) return [];

  const byRS = new Map<string, MatchRow[]>();
  let maxRound = 0;
  for (const m of all) {
    const key = `${m.round}:${m.slot}`;
    if (!byRS.has(key)) byRS.set(key, []);
    byRS.get(key)!.push(m);
    if (m.round > maxRound) maxRound = m.round;
  }

  // slot 是否已决出（该 slot 全部场次 finished，或轮空 winner 预填）
  const slotWinner = (round: number, slot: number): number | undefined => {
    const rows = byRS.get(`${round}:${slot}`);
    if (!rows || rows.length === 0) return undefined;
    if (rows.length === 1) {
      const r = rows[0];
      // 轮空场：pending 但 winner 已预填（away 为虚拟位）
      if (r.away_entry_id == null && r.winner_entry_id != null) return r.winner_entry_id;
      if (r.status !== "finished") return undefined;
      if (r.winner_entry_id != null) return r.winner_entry_id;
      if (r.pen_home != null && r.pen_away != null && r.pen_home !== r.pen_away)
        return r.pen_home > r.pen_away
          ? r.home_entry_id ?? undefined
          : r.away_entry_id ?? undefined;
      return undefined;
    }
    // legs=2：两 leg 都必须完赛才判总比分。leg2 还 pending/live 时，aggTwoLegs 会把
    // 未打的一方按 0 球兜底，等于「首回合一结束就晋级」并把下一轮预填成错误对阵
    // （线上冠军杯事故；口径同 qualifierBracket.slotWinner）。
    const leg1 = rows.find((r) => r.leg !== 2) ?? rows[0];
    const leg2 = rows.find((r) => r.leg === 2) ?? rows[1];
    if (
      !leg1 ||
      !leg2 ||
      leg1 === leg2 ||
      leg1.status !== "finished" ||
      leg2.status !== "finished"
    )
      return undefined;
    const agg = aggTwoLegs(rows);
    if (!agg) return undefined;
    if (agg.a !== agg.b)
      return agg.a > agg.b ? agg.aId ?? undefined : agg.bId ?? undefined;
    if (agg.aPen != null && agg.bPen != null && agg.aPen !== agg.bPen)
      return agg.aPen > agg.bPen ? agg.aId ?? undefined : agg.bId ?? undefined;
    return undefined;
  };

  const slotLoser = (round: number, slot: number): number | undefined => {
    const w = slotWinner(round, slot);
    if (w === undefined) return undefined;
    const rows = byRS.get(`${round}:${slot}`);
    if (!rows) return undefined;
    const ids = new Set<number>();
    for (const r of rows) {
      if (r.home_entry_id != null) ids.add(r.home_entry_id);
      if (r.away_entry_id != null) ids.add(r.away_entry_id);
    }
    ids.delete(w);
    return [...ids][0];
  };

  // A = leg1 主队 = leg2 客队；点球踢在 leg2，A 的点球数是 leg2 客队栏
  const aggTwoLegs = (rows: MatchRow[]) => {
    const leg1 = rows.find((r) => r.leg !== 2) ?? rows[0];
    const leg2 = rows.find((r) => r.leg === 2) ?? rows[1];
    if (!leg1 || !leg2 || leg1 === leg2) return null;
    if (
      leg1.home_entry_id == null ||
      leg1.away_entry_id == null ||
      leg2.home_entry_id == null ||
      leg2.away_entry_id == null
    )
      return null;
    const aId = leg1.home_entry_id;
    const bId = leg1.away_entry_id;
    if (leg2.away_entry_id !== aId || leg2.home_entry_id !== bId) return null;
    return {
      a: (leg1.score_home ?? 0) + (leg2.score_away ?? 0),
      b: (leg1.score_away ?? 0) + (leg2.score_home ?? 0),
      aId,
      bId,
      aPen: leg2.pen_away,
      bPen: leg2.pen_home,
    };
  };

  const updates: D1PreparedStatement[] = [];
  const fill = (matchId: number, home: number, away: number) => {
    updates.push(
      db
        .prepare("UPDATE match SET home_entry_id = ?, away_entry_id = ? WHERE id = ?")
        .bind(home, away, matchId)
    );
  };

  for (let r = 1; r < maxRound; r++) {
    const nextSlots = [...byRS.keys()]
      .filter((k) => k.startsWith(`${r + 1}:`))
      .map((k) => Number(k.split(":")[1]));
    if (nextSlots.length === 0) continue;
    for (const slot of nextSlots) {
      const w1 = slotWinner(r, slot * 2 - 1);
      const w2 = slotWinner(r, slot * 2);
      if (w1 === undefined || w2 === undefined) continue;
      const targets = byRS.get(`${r + 1}:${slot}`) ?? [];
      for (const t of targets) {
        const first = t.leg !== 2;
        const home = first ? w1 : w2;
        const away = first ? w2 : w1;
        if (t.status !== "pending") {
          if (t.home_entry_id !== home || t.away_entry_id !== away) {
            throw new AdvancerError("后续场次已开打，晋级对阵无法更新");
          }
          continue;
        }
        if (t.home_entry_id !== home || t.away_entry_id !== away) {
          fill(t.id, home, away);
        }
      }
    }
  }

  // 季军赛：决赛轮（maxRound）note='季军赛' 的场，参赛者 = 决赛前一轮的两位负者
  for (const m of all) {
    if (m.note !== "季军赛" || m.round !== maxRound) continue;
    const l1 = slotLoser(maxRound - 1, 1);
    const l2 = slotLoser(maxRound - 1, 2);
    if (l1 === undefined || l2 === undefined) continue;
    if (m.status !== "pending") {
      if (m.home_entry_id !== l1 || m.away_entry_id !== l2) {
        throw new AdvancerError("季军赛已开打，对阵无法更新");
      }
      continue;
    }
    if (m.home_entry_id !== l1 || m.away_entry_id !== l2) {
      fill(m.id, l1, l2);
    }
  }

  return updates;
}

// ---------- 近 5 场状态（积分榜末列 + 分享卡） ----------
// 口径：该队在本届赛事内全部已完赛场次（含小组赛/淘汰赛/往期循环赛），
// 取数与排列都以轮次为准 —— 按（阶段顺序、轮次、回合、场序）倒序取最近 5 场，
// 下发时反转成正序（左边最早、最近一场在最右）。不用 finished_at 排序：改判会改
// updated_at（历史的 finished_at 就是回填的 updated_at），轮次才是稳定的顺序键。
const FORM_LENGTH = 5;

// 单场结果（本队视角）：W/D/L。双弃权双方记负；平分看点球决胜——与 H2H 面板同口径
// （worker/routes/public.ts 的 formLetter，那边按 team_id 跨赛事）。
function formLetterOf(m: FinishedMatchRow, entryId: number): FormLetter {
  if (m.walkover_side === "both") return "L";
  const home = m.home_entry_id === entryId;
  const mine = (home ? m.score_home : m.score_away) ?? 0;
  const theirs = (home ? m.score_away : m.score_home) ?? 0;
  if (mine !== theirs) return mine > theirs ? "W" : "L";
  const pm = home ? m.pen_home : m.pen_away;
  const pt = home ? m.pen_away : m.pen_home;
  if (pm != null && pt != null && pm !== pt) return pm > pt ? "W" : "L";
  return "D";
}

export async function readTournamentForm(
  db: D1Database,
  tournamentId: number
): Promise<Map<number, FormLetter[]>> {
  const res = await db
    .prepare(
      `SELECT m.home_entry_id, m.away_entry_id, m.score_home, m.score_away,
              m.pen_home, m.pen_away, m.walkover_side
       FROM match m
       JOIN stage s ON s.id = m.stage_id
       WHERE s.tournament_id = ? AND m.status = 'finished'
         AND m.home_entry_id IS NOT NULL AND m.away_entry_id IS NOT NULL
         AND COALESCE(m.note, '') != '${BYE_NOTE}'
       ORDER BY s.sort_order DESC, s.id DESC, m.round DESC,
                COALESCE(m.leg, 0) DESC, m.slot DESC, m.id DESC`
    )
    .bind(tournamentId)
    .all<FinishedMatchRow>();
  const byEntry = new Map<number, FormLetter[]>();
  // 倒序扫描：每队收满 5 条即不再追加，收完反转回正序
  for (const m of res.results ?? []) {
    if (m.home_entry_id === null || m.away_entry_id === null) continue;
    for (const entryId of [m.home_entry_id, m.away_entry_id]) {
      let list = byEntry.get(entryId);
      if (!list) {
        list = [];
        byEntry.set(entryId, list);
      }
      if (list.length < FORM_LENGTH) list.push(formLetterOf(m, entryId));
    }
  }
  for (const list of byEntry.values()) list.reverse();
  return byEntry;
}

// ---------- 积分榜读取：排序 = 积分 → 净胜球 → 进球 → 相互战绩 ----------
// 管理端与公开页共用。standing 表存重算结果，这里只做排序，不写库。
export type StandRow = {
  entryId: number;
  teamId: number;
  teamName: string;
  teamLogoUrl: string | null;
  groupId: number | null;
  seed: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  penWon: number;
  penLost: number;
  pts: number;
  /** 本阶段命中的扣分合计（阶段级 + 全赛事），已从 pts 扣掉 */
  pointsDeducted: number;
  /** 从上游阶段带入的分（已含在 pts 里）；不带入时为 0 */
  carriedPts: number;
  /** 公平竞赛积分（黄×黄系数 + 红×红系数，低者靠前）；无牌事件时为 0 */
  fairPlay: number;
  /** 近 5 场状态（赛事内全部已完赛场次，按轮次正序）；本函数不填，由 readStageStandings 挂 */
  form?: FormLetter[];
  /** 逐轮排名趋势（轮次升序）；本函数不填，由 readStageStandings 挂 */
  rankTrend?: StandingTrendPointDTO[];
  rank: number;
};

export async function readStandings(
  db: D1Database,
  stageId: number,
  chain?: TiebreakerKey[]
): Promise<StandRow[]> {
  const res = await db
    .prepare(
      `SELECT s.entry_id, e.team_id, e.seed, e.group_id, t.name AS team_name, t.logo_key,
              s.played, s.won, s.drawn, s.lost,
              s.gf, s.ga, s.pen_won, s.pen_lost, s.pts, s.deduct_pts, s.carried_pts, s.fair_play,
              st.kind AS stage_kind
       FROM standing s
       JOIN entry e ON e.id = s.entry_id
       JOIN team t ON t.id = e.team_id
       JOIN stage st ON st.id = s.stage_id
       WHERE s.stage_id = ?`
    )
    .bind(stageId)
    .all<{
      entry_id: number;
      team_id: number;
      seed: number;
      group_id: number | null;
      team_name: string;
      logo_key: string | null;
      played: number;
      won: number;
      drawn: number;
      lost: number;
      gf: number;
      ga: number;
      pen_won: number;
      pen_lost: number;
      pts: number;
      deduct_pts: number;
      carried_pts: number;
      fair_play: number;
      stage_kind: string;
    }>();
  const rows: StandRow[] = (res.results ?? []).map((r) => ({
    entryId: r.entry_id,
    teamId: r.team_id,
    teamName: r.team_name,
    teamLogoUrl: mediaUrl(r.logo_key),
    groupId: r.group_id,
    seed: r.seed,
    played: r.played,
    won: r.won,
    drawn: r.drawn,
    lost: r.lost,
    goalsFor: r.gf,
    goalsAgainst: r.ga,
    penWon: r.pen_won,
    penLost: r.pen_lost,
    pts: r.pts,
    pointsDeducted: r.deduct_pts,
    carriedPts: r.carried_pts,
    fairPlay: r.fair_play ?? 0,
    rank: 0,
  }));
  if (rows.length === 0) return [];
  // 同一 stage_id 的行必然同阶段，kind 取第一行即可
  const stageKind = res.results![0].stage_kind;

  // 相互战绩数据：该 stage 全部完赛场次（块内小循环重排时用）
  const finished = await db
    .prepare(
      `SELECT home_entry_id, away_entry_id, score_home, score_away, pen_home, pen_away, walkover_side
       FROM match WHERE stage_id = ? AND status = 'finished'
         AND home_entry_id IS NOT NULL AND away_entry_id IS NOT NULL AND COALESCE(note, '') != '${BYE_NOTE}'`
    )
    .bind(stageId)
    .all<FinishedMatchRow>();
  const finishedRows = finished.results ?? [];

  // 分桶策略按阶段类型决定（缺陷 D3）：standing.group_id 对所有阶段都复制 entry.group_id
  // （抽签写入），只有 group 阶段它是合法的分桶键；其余阶段（round_robin）必须整表单桶，
  // 否则循环赛榜单会被上一阶段残留的 group_id 切成多块、名次重复 1,1,1,2,2,2。
  // group 阶段桶内编号语义不能动：takeRangePool（schedule.ts）与小组出线器都按桶内名次取人。
  if (stageKind === "group") {
    const byGroup = new Map<number | null, StandRow[]>();
    for (const r of rows) {
      const key = r.groupId ?? 0;
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key)!.push(r);
    }
    const out: StandRow[] = [];
    for (const list of byGroup.values()) {
      sortStandRows(list, chain ?? DEFAULT_TIEBREAKERS, finishedRows);
      out.push(...list);
    }
    return out;
  }
  sortStandRows(rows, chain ?? DEFAULT_TIEBREAKERS, finishedRows);
  return rows;
}

// ---------- 同分规则（可配置决胜链）----------
// 积分永远第一；之后按链顺序比较（gd=净胜球、gf=进球数、h2h=相互战绩）；
// 链上各项全相同时按报名种子位（seed 升序）兜底。
// h2h 只在"其余项全同"的并列块内做小循环重排（积分/净胜，点球决胜按点胜 2 / 点负 1）。
export const DEFAULT_TIEBREAKERS: TiebreakerKey[] = ["gd", "gf", "h2h"];

// 「不启用任何同分规则」的存储哨兵：PATCH 全选「不启用」时落库为 ["none"]。
// 排序层永不接触哨兵——读侧一律经 effectiveTiebreakers 映射为空链（积分 → 种子位）。
const NONE_SENTINEL = "none";

// 存储形态：合法链 | 哨兵。空数组/全非法值回退默认链（缺陷 D4：不再退化为空链）。
export type StoredTiebreakers = TiebreakerKey[] | ["none"];

export function normalizeTiebreakers(v: unknown): StoredTiebreakers {
  if (!Array.isArray(v)) return DEFAULT_TIEBREAKERS;
  const out: TiebreakerKey[] = [];
  for (const x of v) {
    if ((x === "gd" || x === "gf" || x === "h2h") && !out.includes(x)) out.push(x);
  }
  if (out.length === 0) {
    return v.includes(NONE_SENTINEL) ? ["none"] : DEFAULT_TIEBREAKERS;
  }
  return out.slice(0, 3);
}

// 读侧口径：哨兵 → 空链；排序（sortStandRows 对空链 = 积分 → 种子位）与展示共用
export function effectiveTiebreakers(v: unknown): TiebreakerKey[] {
  const chain = normalizeTiebreakers(v);
  if (chain.length === 1 && chain[0] === NONE_SENTINEL) return [];
  // 排除哨兵后剩余形态即合法链（normalizeTiebreakers 不会产出含 "none" 的混合数组）
  return chain as TiebreakerKey[];
}

export function tiebreakersFromConfigJson(configJson: string | null): TiebreakerKey[] {
  let cfg: { tiebreakers?: unknown } = {};
  try {
    cfg = (JSON.parse(configJson || "{}") ?? {}) as { tiebreakers?: unknown };
  } catch {
    return DEFAULT_TIEBREAKERS;
  }
  return effectiveTiebreakers(cfg.tiebreakers);
}

// 读赛事的同分规则配置；缺省回退默认链；哨兵 ["none"] → 空链（仅积分 → 种子位）
export async function getTiebreakers(
  db: D1Database,
  tid: number
): Promise<TiebreakerKey[]> {
  const t = await db
    .prepare("SELECT config_json FROM tournament WHERE id = ?")
    .bind(tid)
    .first<{ config_json: string | null }>();
  if (!t) return DEFAULT_TIEBREAKERS;
  return tiebreakersFromConfigJson(t.config_json);
}

export function sortStandRows(
  rows: StandRow[],
  chain: TiebreakerKey[],
  finishedRows: FinishedMatchRow[]
): void {
  const nonH2h = chain.filter((t) => t !== "h2h");
  const val = (r: StandRow, t: "gd" | "gf") =>
    t === "gd" ? r.goalsFor - r.goalsAgainst : r.goalsFor;
  const blockKey = (r: StandRow) =>
    `${r.pts}|${nonH2h.map((t) => val(r, t)).join("|")}`;

  rows.sort((a, b) => {
    if (a.pts !== b.pts) return b.pts - a.pts;
    for (const t of nonH2h) {
      const va = val(a, t);
      const vb = val(b, t);
      if (va !== vb) return vb - va;
    }
    // 公平竞赛低者靠前；位于配置同分链之后、种子位之前
    const fa = a.fairPlay ?? 0;
    const fb = b.fairPlay ?? 0;
    if (fa !== fb) return fa - fb;
    return a.seed - b.seed;
  });

  if (chain.includes("h2h")) {
    let i = 0;
    while (i < rows.length) {
      let j = i + 1;
      while (j < rows.length && blockKey(rows[j]) === blockKey(rows[i])) j++;
      if (j - i > 1) {
        const ids = new Set(rows.slice(i, j).map((r) => r.entryId));
        const h2h = new Map<number, { pts: number; gd: number }>();
        const bump = (id: number, p: number, g: number) => {
          const cur = h2h.get(id) ?? { pts: 0, gd: 0 };
          cur.pts += p;
          cur.gd += g;
          h2h.set(id, cur);
        };
        for (const m of finishedRows) {
          if (m.home_entry_id == null || m.away_entry_id == null) continue;
          if (!ids.has(m.home_entry_id) || !ids.has(m.away_entry_id)) continue;
          // 双弃权：双方各记负、无分无净胜（等效跳过，但不给平局分）
          if (m.walkover_side === "both") {
            bump(m.home_entry_id, 0, 0);
            bump(m.away_entry_id, 0, 0);
            continue;
          }
          const hs = m.score_home ?? 0;
          const as = m.score_away ?? 0;
          if (hs > as) {
            bump(m.home_entry_id, 3, hs - as);
            bump(m.away_entry_id, 0, as - hs);
          } else if (hs < as) {
            bump(m.home_entry_id, 0, hs - as);
            bump(m.away_entry_id, 3, as - hs);
          } else if (m.pen_home != null && m.pen_away != null && m.pen_home !== m.pen_away) {
            if (m.pen_home > m.pen_away) {
              bump(m.home_entry_id, 2, 0);
              bump(m.away_entry_id, 1, 0);
            } else {
              bump(m.home_entry_id, 1, 0);
              bump(m.away_entry_id, 2, 0);
            }
          } else {
            bump(m.home_entry_id, 1, 0);
            bump(m.away_entry_id, 1, 0);
          }
        }
        const block = rows.slice(i, j).sort(
          (a, b) =>
            (h2h.get(b.entryId)?.pts ?? 0) - (h2h.get(a.entryId)?.pts ?? 0) ||
            (h2h.get(b.entryId)?.gd ?? 0) - (h2h.get(a.entryId)?.gd ?? 0) ||
            (a.fairPlay ?? 0) - (b.fairPlay ?? 0) ||
            a.seed - b.seed
        );
        for (let k = 0; k < block.length; k++) rows[i + k] = block[k];
      }
      i = j;
    }
  }
  rows.forEach((r, idx) => (r.rank = idx + 1));
}

// 某阶段所有报名行的逐轮排名快照（一次批量查询，不按行查）：
// displayRound 取该阶段轮次映射到的全部窗口 display_round 最大值；无映射保持 null。
export async function readStageRankTrends(
  db: D1Database,
  tournamentId: number,
  stageId: number
): Promise<Map<number, StandingTrendPointDTO[]>> {
  const res = await db
    .prepare(
      `SELECT srs.entry_id, srs.stage_round AS round, srs.rank, srs.played, srs.pts,
              (srs.goals_for - srs.goals_against) AS goalDiff,
              (SELECT MAX(srw.display_round) FROM stage_round_window srw
                WHERE srw.stage_id = srs.stage_id AND srw.stage_round = srs.stage_round) AS displayRound
       FROM standing_rank_snapshot srs
       WHERE srs.tournament_id = ? AND srs.stage_id = ?
       ORDER BY srs.entry_id, srs.stage_round`
    )
    .bind(tournamentId, stageId)
    .all<{
      entry_id: number;
      round: number;
      rank: number;
      played: number;
      pts: number;
      goalDiff: number;
      displayRound: number | null;
    }>();
  const map = new Map<number, StandingTrendPointDTO[]>();
  for (const r of res.results ?? []) {
    const list = map.get(r.entry_id) ?? [];
    list.push({
      round: Number(r.round),
      displayRound: r.displayRound == null ? null : Number(r.displayRound),
      rank: Number(r.rank),
      played: Number(r.played),
      pts: Number(r.pts),
      goalDiff: Number(r.goalDiff),
    });
    map.set(r.entry_id, list);
  }
  return map;
}

// ---------- 跨阶段走势合成（carry 链 → 总名次映射）----------
// 只有带有效 carry（multiplier>0）且取人来源与 carry 源一致、名次区间可推导的阶段才拼接上游：
// 目标阶段总名次 = 本阶段组内名次 + 链上各段 (from - 1) 累加的 offset；链根阶段队数作为纵轴域。
export type TrendStageRow = {
  id: number;
  kind: string;
  name: string | null;
  sort_order: number;
  config_json: string | null;
};

export type TrendStageChainLink = { stageId: number; offset: number };

export type StageTrendLineage = {
  pointsByEntry: Map<number, StandingTrendPointDTO[]>;
  rankDomainMax?: number;
  rankTrendOverall: boolean;
};

const hasOwnProp = (obj: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key);

/** 纯函数：解析目标阶段的合法 carry 链（root→target）；不满足拼接条件返回 null（保持阶段内走势）。 */
export function resolveStageTrendChain(
  stages: TrendStageRow[],
  targetStageId: number
): TrendStageChainLink[] | null {
  const stageById = new Map(stages.map((s) => [s.id, s]));

  const resolveLink = (
    stageId: number,
    visiting: Set<number>
  ): { chain: TrendStageChainLink[]; offset: number } | null => {
    if (visiting.has(stageId)) return null;
    const stage = stageById.get(stageId);
    if (!stage || stage.kind !== "round_robin") return null;
    const cfg = parseStageConfigJson(stage.config_json);
    const rawCarry = normalizeCarry(cfg.carry);
    // 根阶段判定看原始 carry 规范化：无 carry 或 multiplier=0 视为不带入
    if (!rawCarry || rawCarry.multiplier <= 0) {
      return { chain: [{ stageId, offset: 0 }], offset: 0 };
    }
    const carry = pickCarrySource(stage.kind, stage.sort_order, cfg.carry, stages);
    // 配置了有效 carry 但源非法（fromStage 不存在/不早于当前/非 round_robin）不能当根，向上传播回退
    if (!carry) return null;
    const carryStage = stageById.get(carry.fromStageId);
    if (
      !carryStage ||
      carryStage.kind !== "round_robin" ||
      carryStage.sort_order >= stage.sort_order
    ) {
      return null;
    }

    const rawSource = cfg.source;
    let sourceObj: Record<string, unknown> | null = null;
    if (rawSource != null) {
      if (typeof rawSource !== "object" || Array.isArray(rawSource)) return null;
      sourceObj = rawSource as Record<string, unknown>;
      // 字段存在即不可映射（entries/cross 即使为空数组/空对象也算）
      if (hasOwnProp(sourceObj, "entries") || hasOwnProp(sourceObj, "cross")) return null;
    }

    // 有效取人来源 S：显式 fromStage 优先，否则取排序紧邻的前一阶段（与 resolveSourceStage 同口径，含非 round_robin）
    let sourceStage: TrendStageRow | undefined;
    const rawFromStage = sourceObj ? sourceObj.fromStage : undefined;
    if (rawFromStage != null) {
      const fromStageId = Number(rawFromStage);
      if (!Number.isFinite(fromStageId)) return null;
      const cand = stageById.get(fromStageId);
      if (!cand || cand.sort_order >= stage.sort_order) return null;
      sourceStage = cand;
    } else {
      sourceStage = stages
        .filter((s) => s.sort_order < stage.sort_order)
        .sort((a, b) => b.sort_order - a.sort_order || b.id - a.id)[0];
    }
    if (!sourceStage || sourceStage.id !== carry.fromStageId) return null;

    // 名次起点 from：有 from/to（两者都需合法）或旧 take（等价 from=1）；无选择字段则继承全部 from=1
    let from = 1;
    if (sourceObj && (hasOwnProp(sourceObj, "from") || hasOwnProp(sourceObj, "to"))) {
      const fromRaw = Number(sourceObj.from);
      const toRaw = Number(sourceObj.to);
      if (!Number.isInteger(fromRaw) || !Number.isInteger(toRaw)) return null;
      if (fromRaw < 1 || toRaw < fromRaw) return null;
      from = Math.floor(fromRaw);
    } else if (sourceObj && hasOwnProp(sourceObj, "take")) {
      const takeRaw = Number(sourceObj.take);
      if (!Number.isInteger(takeRaw) || takeRaw < 1) return null;
      from = 1;
    }

    visiting.add(stageId);
    const parent = resolveLink(carryStage.id, visiting);
    visiting.delete(stageId);
    // 上游存在非法 carry 链/环 → 整条目标链回退，不偷用上游根继续拼
    if (!parent) return null;
    const offset = parent.offset + from - 1;
    return { chain: [...parent.chain, { stageId, offset }], offset };
  };

  const link = resolveLink(targetStageId, new Set());
  // 单个 link 是根/无有效 carry 的阶段：公开入口只返回长度 >= 2 的链（否则保持阶段内走势）
  if (!link || link.chain.length < 2) return null;
  return link.chain;
}

export async function readStageTrendWithLineage(
  db: D1Database,
  tournamentId: number,
  stageId: number,
  opts?: {
    stages?: TrendStageRow[];
    trends?: Map<number, Promise<Map<number, StandingTrendPointDTO[]>>>;
    counts?: Map<number, Promise<number>>;
  }
): Promise<StageTrendLineage> {
  const stages =
    opts?.stages ??
    (
      await db
        .prepare(
          `SELECT id, kind, name, sort_order, config_json FROM stage
           WHERE tournament_id = ? ORDER BY sort_order, id`
        )
        .bind(tournamentId)
        .all<TrendStageRow>()
    ).results ??
    [];
  const trends =
    opts?.trends ?? new Map<number, Promise<Map<number, StandingTrendPointDTO[]>>>();
  const counts = opts?.counts ?? new Map<number, Promise<number>>();

  // 存 in-flight Promise：同一请求里多阶段并发/重复读取只查一次
  const readRaw = (id: number) => {
    let p = trends.get(id);
    if (!p) {
      p = readStageRankTrends(db, tournamentId, id);
      trends.set(id, p);
    }
    return p;
  };
  const countStage = (id: number) => {
    let p = counts.get(id);
    if (!p) {
      p = db
        .prepare("SELECT COUNT(*) AS n FROM standing WHERE stage_id = ?")
        .bind(id)
        .first<{ n: number }>()
        .then((r) => Number(r?.n ?? 0));
      counts.set(id, p);
    }
    return p;
  };
  const fallback = (
    rawTarget: Map<number, StandingTrendPointDTO[]>,
    ownCount: number
  ): StageTrendLineage => ({
    pointsByEntry: rawTarget,
    rankDomainMax: ownCount > 0 ? ownCount : undefined,
    rankTrendOverall: false,
  });

  const chain = resolveStageTrendChain(stages, stageId);
  if (!chain) {
    const raw = await readRaw(stageId);
    return fallback(raw, await countStage(stageId));
  }

  const [rawMaps, rootCount, targetCount] = await Promise.all([
    Promise.all(chain.map((l) => readRaw(l.stageId))),
    countStage(chain[0].stageId),
    countStage(stageId),
  ]);

  // 并集覆盖所有链上阶段（上游独有 entry 也要保留；目标阶段无快照不能提前回退为空）
  const entryIds = new Set<number>();
  for (const map of rawMaps) {
    for (const entryId of map.keys()) entryIds.add(entryId);
  }

  const pointsByEntry = new Map<number, StandingTrendPointDTO[]>();
  for (const entryId of entryIds) {
    const composed: StandingTrendPointDTO[] = [];
    const seenDisplayRounds = new Set<number>();
    let valid = true;
    for (let i = 0; i < chain.length; i++) {
      const pts = rawMaps[i].get(entryId);
      if (!pts) continue;
      const offset = chain[i].offset;
      for (const p of pts) {
        const dr = p.displayRound;
        if (dr == null || !Number.isInteger(dr) || seenDisplayRounds.has(dr)) {
          valid = false;
          break;
        }
        seenDisplayRounds.add(dr);
        // 合成新对象，绝不改缓存/原始点
        composed.push({ ...p, rank: p.rank + offset });
      }
      if (!valid) break;
    }
    if (!valid) {
      // 任一 entry 缺 displayRound 或轮次冲突 → 整个目标阶段回退阶段内走势
      return fallback(await readRaw(stageId), targetCount);
    }
    composed.sort((a, b) => Number(a.displayRound) - Number(b.displayRound));
    pointsByEntry.set(entryId, composed);
  }

  const targetOffset = chain[chain.length - 1].offset;
  return {
    pointsByEntry,
    rankDomainMax: Math.max(rootCount, targetCount + targetOffset) || undefined,
    rankTrendOverall: true,
  };
}

// ---------- 积分榜读取（admin 与公开页共用）----------
// 小组/循环阶段各生成一份；小组按组表 sort_order 分块，循环赛单组。
export async function readStageStandings(
  db: D1Database,
  tournamentId: number
): Promise<StageStandingDTO[]> {
  // 阶段清单、破同分规则、近 5 场状态互不依赖，并行发
  const [stages, chain, formMap] = await Promise.all([
    db
      .prepare(
        `SELECT id, kind, name, sort_order, config_json FROM stage
         WHERE tournament_id = ? ORDER BY sort_order`
      )
      .bind(tournamentId)
      .all<TrendStageRow>(),
    getTiebreakers(db, tournamentId),
    readTournamentForm(db, tournamentId),
  ]);

  // 全量阶段参与走势链解析（紧邻前一阶段口径含淘汰/资格赛），只有展示阶段出榜
  const stageRows = stages.results ?? [];
  const displayStages = stageRows.filter(
    (s): s is TrendStageRow & { kind: "group" | "round_robin" } =>
      s.kind === "group" || s.kind === "round_robin"
  );
  const stageById = new Map<number, StageLite>(
    stageRows.map((s): [number, StageLite] => [s.id, s])
  );

  // 同一请求内多阶段共享 in-flight Promise 缓存：carry 链上游只查一次
  const trendCache = new Map<number, Promise<Map<number, StandingTrendPointDTO[]>>>();
  const countCache = new Map<number, Promise<number>>();

  // 各阶段并行计算：原先逐阶段串行等往返（2 阶段 = 8 连击），大陆高 RTT 下最差读路径
  const computed = await Promise.all(
    displayStages.map(async (st) => {
      const [rows, lineage] = await Promise.all([
        readStandings(db, st.id, chain),
        readStageTrendWithLineage(db, tournamentId, st.id, {
          stages: stageRows,
          trends: trendCache,
          counts: countCache,
        }),
      ]);
      if (rows.length === 0) return null;
      // 近 5 场状态与逐轮排名趋势只挂在展示行上（小组赛与循环赛都带；淘汰赛没有积分榜所以不涉及）
      for (const r of rows) {
        r.form = formMap.get(r.entryId) ?? [];
        r.rankTrend = lineage.pointsByEntry.get(r.entryId) ?? [];
      }
      // 带入说明只作为榜单脚注下发（计算早已落在 standing.carried_pts 里）
      const resolved = pickCarrySource(
        st.kind,
        st.sort_order,
        parseStageConfigJson(st.config_json).carry,
        stageRows
      );
      const carry = resolved
        ? {
            mode: resolved.mode,
            multiplier: resolved.multiplier,
            fromStageId: resolved.fromStageId,
            fromStageName: stageDisplayName(stageById.get(resolved.fromStageId)),
          }
        : null;
      let groups: StandingGroupDTO[];
      if (st.kind === "group") {
        const gRes = await db
          .prepare(`SELECT id, name FROM "group" WHERE stage_id = ? ORDER BY sort_order, id`)
          .bind(st.id)
          .all<{ id: number; name: string }>();
        const gname = new Map(gRes.results.map((g) => [g.id, g.name]));
        const byGroup = new Map<number | null, StandingGroupDTO>();
        for (const r of rows) {
          if (!byGroup.has(r.groupId)) {
            byGroup.set(r.groupId, {
              groupId: r.groupId,
              name: r.groupId != null ? (gname.get(r.groupId) ?? "") : "",
              rows: [],
            });
          }
          byGroup.get(r.groupId)!.rows.push(r);
        }
        const order = new Map(gRes.results.map((g, i) => [g.id, i]));
        groups = [...byGroup.values()].sort(
          (a, b) => (order.get(a.groupId ?? -1) ?? 99) - (order.get(b.groupId ?? -1) ?? 99)
        );
      } else {
        groups = [{ groupId: null, name: "", rows }];
      }
      // 纵轴域：小组按本组行数；循环赛取 helper 的链根域（无链时阶段行数）
      for (const g of groups) {
        const domain = st.kind === "group" ? g.rows.length : (lineage.rankDomainMax ?? rows.length);
        if (domain > 0) g.rankDomainMax = domain;
        g.rankTrendOverall = st.kind === "group" ? false : lineage.rankTrendOverall;
      }
      return { stageId: st.id, kind: st.kind, name: st.name, sortOrder: st.sort_order, groups, carry } satisfies StageStandingDTO;
    })
  );
  return computed.filter((s): s is StageStandingDTO => s !== null);
}

// 阶段显示名兜底（与前端 stageTitle 同一口径）：管理员改过名就用改过的
export function stageDisplayName(st?: Pick<StageLite, "kind" | "name">): string {
  if (!st) return "";
  if (st.name) return st.name;
  return st.kind === "group" ? "小组赛" : "循环赛";
}

// ---------- 下一场对手（积分榜末列「下轮」+ 分享卡；接口响应时现算，不进读模型快照） ----------
// 口径：仅本赛事非淘汰/资格赛阶段里 status='pending' 且非轮空的比赛，且只在本阶段内取下一场（不跨阶段串场）；
// 阶段内排序 = 开球周（未排期排最后）→ 开球日 → 开球时刻 → 轮次 → 回合 → 场次 id，
// 每个 entry 在本阶段只取首场（首次占位后不再被后续场次覆盖），对手信息取对侧 entry 的 team。
// 阶段 finished：该阶段没有 pending/live 的非轮空比赛即视为已打完；live 不占位（下一场取后面的 pending）。
type NextMatchRow = {
  id: number;
  stage_id: number;
  status: "pending" | "live";
  home_entry_id: number | null;
  away_entry_id: number | null;
  home_team_id: number | null;
  home_team_name: string | null;
  home_logo_key: string | null;
  away_team_id: number | null;
  away_team_name: string | null;
  away_logo_key: string | null;
};

function toNextOpponent(
  teamId: number | null,
  teamName: string | null,
  logoKey: string | null
): NextOpponentDTO | null {
  if (teamId == null || teamName == null) return null;
  return { teamId, teamName, teamLogoUrl: mediaUrl(logoKey) };
}

// 导出给回归测试跑 EXPLAIN QUERY PLAN 用：强制 stage 为外循环（CROSS JOIN 固定连接顺序），
// 再按 stage_id 走 idx_match_stage_tree，避免从 idx_match_status 扫全库 pending/live 场次。
export const NEXT_OPPONENTS_SQL = `SELECT m.id, m.stage_id, m.status, m.home_entry_id, m.away_entry_id,
        he.team_id AS home_team_id, ht.name AS home_team_name, ht.logo_key AS home_logo_key,
        ae.team_id AS away_team_id, at.name AS away_team_name, at.logo_key AS away_logo_key
 FROM stage s INDEXED BY idx_stage_tournament
 CROSS JOIN match m INDEXED BY idx_match_stage_tree ON m.stage_id = s.id
 LEFT JOIN entry he ON he.id = m.home_entry_id
 LEFT JOIN team ht ON ht.id = he.team_id
 LEFT JOIN entry ae ON ae.id = m.away_entry_id
 LEFT JOIN team at ON at.id = ae.team_id
 WHERE s.tournament_id = ?
   AND s.kind NOT IN ('elim', 'qualifier')
   AND m.status IN ('pending', 'live')
   AND COALESCE(m.note, '') != ?
 ORDER BY (m.kickoff_week IS NULL), m.kickoff_week, m.kickoff_day, m.kickoff_time,
          m.round, m.leg, m.id`;

export async function attachNextOpponents(
  db: D1Database,
  tournamentId: number,
  standings: StageStandingDTO[]
): Promise<void> {
  if (standings.length === 0) return;
  const res = await db
    .prepare(NEXT_OPPONENTS_SQL)
    .bind(tournamentId, BYE_NOTE)
    .all<NextMatchRow>();

  const unfinishedStages = new Set<number>();
  // 按阶段分桶占位：同名 entry 在不同阶段的下一场互不串场
  const nextByStage = new Map<number, Map<number, NextOpponentDTO | null>>();
  for (const m of res.results ?? []) {
    unfinishedStages.add(m.stage_id);
    if (m.status !== "pending") continue;
    let nextByEntry = nextByStage.get(m.stage_id);
    if (!nextByEntry) {
      nextByEntry = new Map();
      nextByStage.set(m.stage_id, nextByEntry);
    }
    // 首次占位：本阶段内已占位的 entry 不被后续场次覆盖（哪怕首场对手未定 → null 也占位）
    if (m.home_entry_id != null && !nextByEntry.has(m.home_entry_id)) {
      nextByEntry.set(
        m.home_entry_id,
        toNextOpponent(m.away_team_id, m.away_team_name, m.away_logo_key)
      );
    }
    if (m.away_entry_id != null && !nextByEntry.has(m.away_entry_id)) {
      nextByEntry.set(
        m.away_entry_id,
        toNextOpponent(m.home_team_id, m.home_team_name, m.home_logo_key)
      );
    }
  }

  for (const st of standings) {
    st.finished = !unfinishedStages.has(st.stageId);
    const nextByEntry = nextByStage.get(st.stageId);
    for (const g of st.groups) {
      for (const row of g.rows) {
        row.nextOpponent = nextByEntry?.get(row.entryId) ?? null;
      }
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// overlay 前校验 standings 结构：畸形 body 直接判 null 回退原 body，不在 attach 时抛错
function isValidStandingsShape(v: unknown): v is StageStandingDTO[] {
  if (!Array.isArray(v)) return false;
  for (const st of v) {
    if (!isRecord(st)) return false;
    if (typeof st.stageId !== "number" || !Number.isFinite(st.stageId)) return false;
    if (!Array.isArray(st.groups)) return false;
    for (const g of st.groups) {
      if (!isRecord(g) || !Array.isArray(g.rows)) return false;
      for (const r of g.rows) {
        if (!isRecord(r)) return false;
      }
    }
  }
  return true;
}

// 公开读模型 body overlay：解析 JSON，只对 standings 附加下一场与 finished，其余字段原样保留；
// 解析失败或结构不符返回 null（调用方回退原 body）。
export async function overlayNextOnStandingsBody(
  db: D1Database,
  tournamentId: number,
  body: string
): Promise<string | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const obj = parsed as { standings?: unknown };
  const standings = obj.standings;
  if (!isValidStandingsShape(standings)) return null;
  await attachNextOpponents(db, tournamentId, standings);
  return JSON.stringify(obj);
}
