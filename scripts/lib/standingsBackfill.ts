// 排名快照回填的纯规划层（Task 4）：
// 只复用 worker/lib/standings.ts 的纯计算函数规划 standing_rank_snapshot 的
// DELETE / INSERT 语句；不重算 standing，也不依赖 Cloudflare 运行时。
import {
  applyCarryTotals,
  buildRankSnapshotRows,
  parseStageConfigJson,
  pickCarrySource,
  tiebreakersFromConfigJson,
  type CarriedEntry,
  type SnapshotEntryRow,
  type SnapshotMatchRow,
  type StageTotals,
} from "../../worker/lib/standings.ts";
import type { CarryMode, TiebreakerKey } from "../../shared/types.ts";
import type { FairPlayCardEvent, FairPlayCoeffs } from "../../shared/fairPlay.ts";

export type SnapshotSql = { sql: string; params: (string | number | null)[] };

export type BackfillStageInput = {
  tournamentId: number;
  stageId: number;
  kind: "group" | "round_robin";
  sortOrder: number;
  configJson: string | null;
  stages: { id: number; kind: string; sort_order: number; config_json: string | null }[];
  entries: SnapshotEntryRow[];
  matches: SnapshotMatchRow[];
  sourceStandingRows?: {
    entry_id: number;
    played: number;
    won: number;
    drawn: number;
    lost: number;
    gf: number;
    ga: number;
    pts: number;
  }[];
  deducts: Map<number, number>;
  computedSourceTotals?: Map<number, StageTotals>;
  /** 可选：本阶段牌事件与公平竞赛系数；缺省按 0 分保持旧回填结果 */
  cardEvents?: FairPlayCardEvent[];
  fairPlayCoeffs?: FairPlayCoeffs;
};

const SNAPSHOT_INSERT_HEAD =
  "INSERT INTO standing_rank_snapshot (tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted) VALUES ";
const SNAPSHOT_INSERT_CHUNK = 6;

function sourceTotalsFromRows(
  rows: BackfillStageInput["sourceStandingRows"]
): Map<number, StageTotals> {
  return new Map(
    (rows ?? []).map((r) => [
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

export function planStageSnapshotSql(
  input: BackfillStageInput,
  chain: TiebreakerKey[]
): { rounds: number[]; rows: number; statements: SnapshotSql[] } {
  const stageRow = input.stages.find((s) => s.id === input.stageId);
  const stageCfg = parseStageConfigJson(stageRow?.config_json ?? null);
  const stages = input.stages.map((s) => ({ ...s, name: null }));
  const carryRes = pickCarrySource(input.kind, input.sortOrder, stageCfg.carry, stages);

  let carry: { mode: CarryMode; carriedByEntry: Map<number, CarriedEntry> } | null = null;
  if (carryRes) {
    const sourceTotals =
      input.computedSourceTotals ?? sourceTotalsFromRows(input.sourceStandingRows);
    const carriedByEntry = new Map(
      [...sourceTotals.entries()].map(([entryId, totals]) => [
        entryId,
        applyCarryTotals(totals, carryRes.multiplier),
      ])
    );
    carry = { mode: carryRes.mode, carriedByEntry };
  }

  const snapshotRows = buildRankSnapshotRows({
    stageId: input.stageId,
    kind: input.kind,
    entries: input.entries,
    matches: input.matches,
    carry,
    deducts: input.deducts,
    chain,
    cardEvents: input.cardEvents,
    fairPlayCoeffs: input.fairPlayCoeffs,
  });
  const rounds = [...new Set(snapshotRows.map((r) => r.stageRound))].sort((a, b) => a - b);
  const statements: SnapshotSql[] = [];

  for (const round of rounds) {
    const roundRows = snapshotRows.filter((r) => r.stageRound === round);
    for (let i = 0; i < roundRows.length; i += SNAPSHOT_INSERT_CHUNK) {
      const chunk = roundRows.slice(i, i + SNAPSHOT_INSERT_CHUNK);
      const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ");
      statements.push({
        sql: SNAPSHOT_INSERT_HEAD + placeholders,
        params: chunk.flatMap((r) => [
          input.tournamentId,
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
        ]),
      });
    }
  }

  return { rounds, rows: snapshotRows.length, statements };
}

function sqlLiteral(value: string | number | null): string {
  if (value == null) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  return `'${value.replace(/'/g, "''")}'`;
}

function renderStatement(stmt: SnapshotSql): string {
  let index = 0;
  return stmt.sql.replace(/\?/g, () => sqlLiteral(stmt.params[index++] ?? null));
}

export function buildBackfillSql(inputs: BackfillStageInput[]): {
  sql: string[];
  summary: { tournamentId: number; stageId: number; rounds: number; rows: number }[];
} {
  const byTournament = new Map<number, BackfillStageInput[]>();
  for (const input of inputs) {
    const list = byTournament.get(input.tournamentId);
    if (list) list.push(input);
    else byTournament.set(input.tournamentId, [input]);
  }

  const sql: string[] = [];
  const summary: { tournamentId: number; stageId: number; rounds: number; rows: number }[] = [];

  for (const [tournamentId, stages] of byTournament) {
    sql.push(`DELETE FROM standing_rank_snapshot WHERE tournament_id = ${tournamentId}`);
    for (const input of stages) {
      const plan = planStageSnapshotSql(input, tiebreakersFromConfigJson(input.configJson));
      summary.push({
        tournamentId,
        stageId: input.stageId,
        rounds: plan.rounds.length,
        rows: plan.rows,
      });
      for (const stmt of plan.statements) sql.push(renderStatement(stmt));
    }
  }

  return { sql, summary };
}
