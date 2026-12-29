// 排名快照存量回填（standings 排名趋势 Task 4）
//
// 必须用 vite-node 运行：worker/lib/standings.ts 使用无扩展名相对导入，
// 直接 `node scripts/backfill-standing-rank-snapshots.ts` 会报 ERR_MODULE_NOT_FOUND（找不到 shared/types）。
//
//   npx vite-node scripts/backfill-standing-rank-snapshots.ts                    # dry-run：打印全部 group/round_robin 阶段计划
//   npx vite-node scripts/backfill-standing-rank-snapshots.ts --tournament 8     # 只处理赛事 8
//   npx vite-node scripts/backfill-standing-rank-snapshots.ts --remote           # 对远程库 dry-run
//   npx vite-node scripts/backfill-standing-rank-snapshots.ts --commit --yes [--remote]  # 写库（--commit 必须同时带 --yes）
//
// 只写 standing_rank_snapshot：按 tournament 先清旧快照，再按纯计算重插；
// 不重算/不改写 standing，不重建读模型（回填后需触发 standings 读模型重建）。

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackfillStageInput } from "./lib/standingsBackfill.ts";
import type { SnapshotEntryRow, SnapshotMatchRow } from "../worker/lib/standings.ts";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const commit = args.includes("--commit");
const yes = args.includes("--yes");

function valueOf(flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const next = args[i + 1];
  return next && !next.startsWith("--") ? next : undefined;
}

function usage(): void {
  console.log(
    "用法：npx vite-node scripts/backfill-standing-rank-snapshots.ts [--tournament <id>] [--remote] [--commit --yes]\n" +
      "  必须用 vite-node 运行：直接 `node scripts/backfill-standing-rank-snapshots.ts` 会因无扩展名相对导入报 ERR_MODULE_NOT_FOUND。\n" +
      "  默认 dry-run（只读）：读取阶段/场次/源积分榜/扣分，打印每阶段轮次与行数汇总。\n" +
      "  --tournament <id>  只处理指定赛事（缺省处理全部含 group/round_robin 阶段的赛事）。\n" +
      "  --remote           对远程 D1 执行（缺省本地 D1）。\n" +
      "  --commit --yes     写库（--commit 必须同时带 --yes）：先按赛事清空旧快照，再重插计算行。\n" +
      "  只写 standing_rank_snapshot，不触碰 standing；回填后请重建 standings 读模型。"
  );
}

if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}

let tournamentId: number | null = null;
if (args.includes("--tournament")) {
  const raw = valueOf("--tournament");
  if (!raw || !/^\d+$/.test(raw) || Number(raw) <= 0) {
    console.error("--tournament 需要一个正整数赛事 id。");
    process.exit(1);
  }
  tournamentId = Number(raw);
}
if (commit && !yes) {
  console.error("--commit 必须同时带 --yes（回填会先删该赛事旧快照再重插）。");
  process.exit(1);
}

const { buildBackfillSql } = await import("./lib/standingsBackfill.ts");
const { parseStageConfigJson, pickCarrySource } = await import("../worker/lib/standings.ts");
const { applySqlFile, queryD1 } = await import("./lib/d1.ts");

type StageRow = {
  id: number;
  tournament_id: number;
  kind: string;
  name: string | null;
  sort_order: number;
  config_json: string | null;
  tconfig: string | null;
};
type EntryRow = {
  id: number;
  tournament_id: number;
  group_id: number | null;
  team_id: number;
  seed: number;
};
type GroupRow = { id: number; stage_id: number };
type MatchRow = SnapshotMatchRow & { stage_id: number };
type StandingSourceRow = {
  stage_id: number;
  entry_id: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  gf: number;
  ga: number;
  pts: number;
};
type DeductionRow = { stage_id: number | null; entry_id: number; points: number };

const tournamentFilter = tournamentId == null ? "" : ` AND st.tournament_id = ${tournamentId}`;
const stageRows = queryD1<StageRow>(
  `SELECT st.id, st.tournament_id, st.kind, st.name, st.sort_order, st.config_json, t.config_json AS tconfig
   FROM stage st
   JOIN tournament t ON t.id = st.tournament_id
   WHERE st.kind IN ('group', 'round_robin')${tournamentFilter}
   ORDER BY st.tournament_id, st.sort_order, st.id`,
  remote
);
if (stageRows.length === 0) {
  console.log(
    tournamentId == null
      ? "没有 group / round_robin 阶段，无需回填。"
      : `赛事 ${tournamentId} 没有 group / round_robin 阶段，无需回填。`
  );
  process.exit(0);
}

const tournamentIds = [...new Set(stageRows.map((s) => s.tournament_id))];
const stageIds = stageRows.map((s) => s.id);

const entryRows = queryD1<EntryRow>(
  `SELECT id, tournament_id, group_id, team_id, seed FROM entry
   WHERE tournament_id IN (${tournamentIds.join(",")})
   ORDER BY tournament_id, id`,
  remote
);
const groupRows = queryD1<GroupRow>(
  `SELECT id, stage_id FROM "group"
   WHERE stage_id IN (${stageIds.join(",")})
   ORDER BY stage_id, id`,
  remote
);
const matchRows = queryD1<MatchRow>(
  `SELECT stage_id, round, status, note, home_entry_id, away_entry_id,
          score_home, score_away, pen_home, pen_away, walkover_side
   FROM match
   WHERE stage_id IN (${stageIds.join(",")})
   ORDER BY stage_id, round, id`,
  remote
);
const standingRows = queryD1<StandingSourceRow>(
  `SELECT st.stage_id, e.id AS entry_id, st.played, st.won, st.drawn, st.lost,
          st.gf, st.ga, st.pts, st.pen_won, st.pen_lost
   FROM standing st
   JOIN entry e ON e.id = st.entry_id
   WHERE st.stage_id IN (${stageIds.join(",")})
   ORDER BY st.stage_id, e.id`,
  remote
);

const deductionsByTournament = new Map<number, DeductionRow[]>();
for (const tid of tournamentIds) {
  const tidStageIds = stageRows.filter((s) => s.tournament_id === tid).map((s) => s.id);
  deductionsByTournament.set(
    tid,
    queryD1<DeductionRow>(
      `SELECT d.stage_id, d.entry_id, d.points
       FROM points_deduction d
       JOIN entry e ON e.id = d.entry_id
       WHERE e.tournament_id = ${tid}
         AND (d.stage_id IS NULL OR d.stage_id IN (${tidStageIds.join(",")}))
       ORDER BY d.entry_id, d.stage_id`,
      remote
    )
  );
}

const entriesByTournament = new Map<number, EntryRow[]>();
for (const e of entryRows) {
  const list = entriesByTournament.get(e.tournament_id);
  if (list) list.push(e);
  else entriesByTournament.set(e.tournament_id, [e]);
}
const groupIdsByStage = new Map<number, Set<number>>();
for (const g of groupRows) {
  const set = groupIdsByStage.get(g.stage_id);
  if (set) set.add(g.id);
  else groupIdsByStage.set(g.stage_id, new Set([g.id]));
}
const matchesByStage = new Map<number, SnapshotMatchRow[]>();
for (const m of matchRows) {
  const row: SnapshotMatchRow = {
    round: m.round,
    status: m.status,
    note: m.note,
    home_entry_id: m.home_entry_id,
    away_entry_id: m.away_entry_id,
    score_home: m.score_home,
    score_away: m.score_away,
    pen_home: m.pen_home,
    pen_away: m.pen_away,
    walkover_side: m.walkover_side,
  };
  const list = matchesByStage.get(m.stage_id);
  if (list) list.push(row);
  else matchesByStage.set(m.stage_id, [row]);
}
const standingByStage = new Map<number, StandingSourceRow[]>();
for (const r of standingRows) {
  const list = standingByStage.get(r.stage_id);
  if (list) list.push(r);
  else standingByStage.set(r.stage_id, [r]);
}

function toEntryRow(e: EntryRow): SnapshotEntryRow {
  return { id: e.id, team_id: e.team_id, group_id: e.group_id, seed: e.seed };
}

function entriesForStage(stage: StageRow, allEntries: EntryRow[]): SnapshotEntryRow[] {
  if (stage.kind === "group") {
    const groupIds = groupIdsByStage.get(stage.id) ?? new Set<number>();
    return allEntries
      .filter((e) => e.group_id != null && groupIds.has(e.group_id))
      .map(toEntryRow);
  }
  const stageCfg = parseStageConfigJson(stage.config_json);
  if (stageCfg.source != null) {
    const seen = new Set<number>();
    for (const m of matchesByStage.get(stage.id) ?? []) {
      if (m.home_entry_id != null) seen.add(m.home_entry_id);
      if (m.away_entry_id != null) seen.add(m.away_entry_id);
    }
    const scoped = allEntries.filter((e) => seen.has(e.id)).map(toEntryRow);
    if (scoped.length > 0) return scoped;
  }
  return allEntries.map(toEntryRow);
}

const inputs: BackfillStageInput[] = [];
for (const stage of stageRows) {
  const allEntries = entriesByTournament.get(stage.tournament_id) ?? [];
  const allStages = stageRows.filter((s) => s.tournament_id === stage.tournament_id);
  const deducts = new Map<number, number>();
  for (const d of deductionsByTournament.get(stage.tournament_id) ?? []) {
    if (d.stage_id === null || d.stage_id === stage.id) {
      deducts.set(d.entry_id, (deducts.get(d.entry_id) ?? 0) + d.points);
    }
  }
  const carry = pickCarrySource(
    stage.kind,
    stage.sort_order,
    parseStageConfigJson(stage.config_json).carry,
    allStages
  );
  const sourceStandingRows = carry
    ? (standingByStage.get(carry.fromStageId) ?? []).map((r) => ({
        entry_id: r.entry_id,
        played: r.played,
        won: r.won,
        drawn: r.drawn,
        lost: r.lost,
        gf: r.gf,
        ga: r.ga,
        pts: r.pts,
      }))
    : undefined;

  inputs.push({
    tournamentId: stage.tournament_id,
    stageId: stage.id,
    kind: stage.kind === "group" ? "group" : "round_robin",
    sortOrder: stage.sort_order,
    configJson: stage.tconfig,
    stages: allStages.map((s) => ({
      id: s.id,
      kind: s.kind,
      sort_order: s.sort_order,
      config_json: s.config_json,
    })),
    entries: entriesForStage(stage, allEntries),
    matches: matchesByStage.get(stage.id) ?? [],
    sourceStandingRows,
    deducts,
  });
}

const built = buildBackfillSql(inputs);
const totalRows = built.summary.reduce((sum, s) => sum + s.rows, 0);

console.log(
  `排名快照回填计划：${inputs.length} 个阶段 / ${tournamentIds.length} 个赛事，` +
    `共 ${built.sql.length} 条 SQL、${totalRows} 行（${remote ? "remote" : "local"}，${commit ? "commit" : "dry-run"}）`
);
for (const s of built.summary) {
  console.log(`  赛事 ${s.tournamentId} / 阶段 ${s.stageId}：${s.rounds} 轮，${s.rows} 行`);
}
console.log(
  "回填后请触发/执行 standings 读模型重建（rebuild=all 或管理端重建）以刷新缓存；本脚本只写排名快照，不修改 standing。"
);

if (!commit) {
  console.log("dry-run：未写库。确认无误后加 --commit --yes。");
  process.exit(0);
}

const outFile = join(tmpdir(), "whl-standing-rank-snapshot-backfill.sql");
writeFileSync(outFile, built.sql.map((s) => `${s};`).join("\n") + "\n", "utf8");
console.log(
  `--commit：写入 ${outFile}（${built.sql.length} 条语句），应用到${remote ? "远程" : "本地"} D1……`
);
applySqlFile(outFile, remote);

const counts = queryD1<{
  tournament_id: number;
  stage_id: number;
  n: number;
  rounds: number;
}>(
  `SELECT tournament_id, stage_id, COUNT(*) AS n, COUNT(DISTINCT stage_round) AS rounds
   FROM standing_rank_snapshot
   WHERE tournament_id IN (${tournamentIds.join(",")})
   GROUP BY tournament_id, stage_id
   ORDER BY tournament_id, stage_id`,
  remote
);
const snapshotTotal = counts.reduce((sum, r) => sum + Number(r.n), 0);
console.log(`回填后快照确认：赛事 ${tournamentIds.join(",")} 共 ${snapshotTotal} 行`);
for (const r of counts) {
  console.log(
    `  赛事 ${r.tournament_id} / 阶段 ${r.stage_id}：${r.rounds} 轮，${r.n} 行`
  );
}
