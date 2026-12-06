// 伤停生命周期存量回填（spec 2026-12-05 §13）
//
//   node scripts/backfill-injury-lifecycle.ts                 # dry-run：分类 + 逐条计划 + 人工清单
//   node scripts/backfill-injury-lifecycle.ts --remote        # 对远程库 dry-run（默认本地）
//   INJURY_BACKFILL_BACKUP=tmp/whl.sql node scripts/backfill-injury-lifecycle.ts \
//        --remote --commit --yes                              # 落库（必须带 ≥1MB 备份）
//
// 只处理 legacy_lifecycle = 1 的登记：0041 已把 return_day 统一 +1，这里按新口径
// 反推 D/N/R、校正字段、按 planner 补齐/撤销自动缺阵行，并做一次性结案。
// 存量一行 = 一个 SQL 文件（顺序执行，最后一条才是 legacy_lifecycle = 0 的提交标记）；
// 每批 15 条，单条失败即停并列进 tmp/injury-backfill-failed.json。
//
// 安全闸：--commit 必须 --yes + 24h 内的 dry-run 计划文件 + 逐条 fingerprint 未变；
// fingerprint 变了就标 stale（保留 legacy_lifecycle=1）交人工重跑。

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  buildBackfillPlanRow,
  type CandidateRow,
  type ClockRow,
  type ExistingRow,
  type LegacyRow,
  type PreparedRow,
} from "./lib/injury-backfill-plan.ts";
import { resolveInjuryWindow } from "../worker/lib/injuryLifecyclePlan.ts";
import { applySqlFile, queryD1 } from "./lib/d1.ts";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const commit = args.includes("--commit");
const yes = args.includes("--yes");
const noLegacyHeal = args.includes("--no-legacy-heal");
const allowSmallBackup = args.includes("--allow-small-backup");
const reportArg = valueOf("--report");
const now = new Date().toISOString();
const planFile = "tmp/injury-backfill-plan.json";
const staleFile = "tmp/injury-backfill-stale.json";
const failedFile = "tmp/injury-backfill-failed.json";
const reconcileFile = "tmp/injury-backfill-reconcile.json";
const rowDir = "tmp/injury-backfill";

if (args.includes("--help") || args.includes("-h")) {
  console.log(
    "用法：node scripts/backfill-injury-lifecycle.ts [--remote] [--commit --yes] " +
      "[--no-legacy-heal] [--report <md>] [--allow-small-backup]",
  );
  process.exit(0);
}

function valueOf(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function sqlStr(v: string | null): string {
  if (v == null) return "NULL";
  return `'${v.replace(/'/g, "''")}'`;
}

function sqlNum(v: number | null): string {
  return v == null ? "NULL" : String(v);
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

const LEGACY_SQL = `SELECT i.id, i.team_id, i.event_id, me.match_id AS event_match_id,
       i.out_days, i.return_day, i.calendar_season_id AS season_id,
       i.auto_expand, i.healed_at, i.healed_source, i.auto_heal_paused,
       i.last_recalc_at, m.kickoff_week, m.kickoff_day,
       p.name AS player_name, t.name AS team_name,
       ev.team_id AS event_team_id,
       rw.season_id AS resolved_season_id, s.weeks AS season_weeks,
       COALESCE(i.legacy_lifecycle, 0) AS legacy_lifecycle
  FROM injury i
  JOIN match_event me ON me.id = i.event_id
  JOIN entry ev ON ev.id = me.entry_id
  JOIN match m ON m.id = me.match_id
  JOIN player p ON p.id = i.player_id
  JOIN team t ON t.id = i.team_id
  LEFT JOIN stage_round_window srw
         ON srw.stage_id = m.stage_id
        AND srw.stage_round = m.round
        AND srw.leg = COALESCE(m.leg, 0)
  LEFT JOIN round_window rw ON rw.id = srw.window_id
  LEFT JOIN season s ON s.id = rw.season_id
 WHERE COALESCE(i.legacy_lifecycle, 0) = 1
 ORDER BY i.id`;

function candidatesSql(teamId: number, seasonId: number, eventMatchId: number, d: number, r: number): string {
  return `SELECT m.id AS match_id, m.status, m.kickoff_time,
       (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) AS day_index
  FROM match m
  JOIN stage_round_window srw
         ON srw.stage_id = m.stage_id
        AND srw.stage_round = m.round
        AND srw.leg = COALESCE(m.leg, 0)
  JOIN round_window rw ON rw.id = srw.window_id
 WHERE rw.season_id = ${seasonId}
   AND m.id <> ${eventMatchId}
   AND m.kickoff_week IS NOT NULL
   AND m.kickoff_day IS NOT NULL
   AND (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) > ${d}
   AND (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) < ${r}
   AND (m.home_entry_id IN (SELECT id FROM entry WHERE team_id = ${teamId})
     OR m.away_entry_id IN (SELECT id FROM entry WHERE team_id = ${teamId}))
 ORDER BY m.kickoff_week, m.kickoff_day, m.kickoff_time, m.id`;
}

function existingSql(injuryId: number): string {
  return `SELECT im.match_id, im.source, m.status
  FROM injury_miss im JOIN match m ON m.id = im.match_id
 WHERE im.injury_id = ${injuryId}
 ORDER BY im.match_id`;
}

function clockSql(teamId: number, seasonId: number): string {
  const pairs = JSON.stringify([[teamId, seasonId]]);
  return `WITH pairs AS (
  SELECT CAST(json_extract(value, '$[0]') AS INTEGER) AS team_id,
         CAST(json_extract(value, '$[1]') AS INTEGER) AS season_id
    FROM json_each(${sqlStr(pairs)})
), team_match AS (
  SELECT DISTINCT p.team_id, p.season_id, m.status,
         (m.kickoff_week - 1) * 7 + (m.kickoff_day - 1) AS day
    FROM pairs p
    JOIN round_window rw ON rw.season_id = p.season_id
    JOIN tournament t ON t.id = rw.tournament_id
    JOIN stage_round_window srw ON srw.window_id = rw.id
    JOIN match m ON m.stage_id = srw.stage_id
                AND m.round = srw.stage_round
                AND COALESCE(m.leg, 0) = srw.leg
    JOIN entry e ON e.team_id = p.team_id
                AND (e.id = m.home_entry_id OR e.id = m.away_entry_id)
), match_clock AS (
  SELECT team_id, season_id,
         MIN(CASE WHEN status = 'pending' AND day IS NOT NULL THEN day END) AS earliest_pending,
         MAX(CASE WHEN status = 'finished' AND day IS NOT NULL THEN day END) AS last_finished,
         MAX(CASE WHEN status IN ('pending', 'live') THEN 1 ELSE 0 END) AS has_open,
         COUNT(*) AS match_count
    FROM team_match
   GROUP BY team_id, season_id
), team_tournament AS (
  SELECT DISTINCT p.team_id, p.season_id, t.status
    FROM pairs p
    JOIN round_window rw ON rw.season_id = p.season_id
    JOIN tournament t ON t.id = rw.tournament_id
    JOIN entry e ON e.tournament_id = t.id AND e.team_id = p.team_id
), tournament_clock AS (
  SELECT team_id, season_id,
         MAX(CASE WHEN status != 'archived' THEN 1 ELSE 0 END) AS has_running_tournament
    FROM team_tournament
   GROUP BY team_id, season_id
)
SELECT p.team_id, p.season_id,
       mc.earliest_pending,
       mc.last_finished,
       COALESCE(mc.has_open, 0) AS has_open,
       COALESCE(mc.match_count, 0) AS match_count,
       COALESCE(tc.has_running_tournament, 0) AS has_running_tournament
  FROM pairs p
  LEFT JOIN match_clock mc
         ON mc.team_id = p.team_id AND mc.season_id = p.season_id
  LEFT JOIN tournament_clock tc
         ON tc.team_id = p.team_id AND tc.season_id = p.season_id`;
}

// ---------- 主流程 ----------

const legacy = queryD1<LegacyRow & { player_name: string | null; team_name: string | null }>(
  LEGACY_SQL,
  remote,
);
const displayById = new Map(
  legacy.map((r) => [r.id, { playerName: r.player_name, teamName: r.team_name }]),
);
console.log(`legacy_lifecycle=1 共 ${legacy.length} 条（${remote ? "remote" : "local"}）`);

const prepared: PreparedRow[] = [];
for (const row of legacy) {
  const seasonId = row.resolved_season_id ?? row.season_id ?? null;
  const window =
    seasonId != null && row.kickoff_week != null && row.kickoff_day != null
      ? resolveInjuryWindow(
          { outDays: row.out_days, returnDay: row.return_day },
          { kickoffWeek: row.kickoff_week, kickoffDay: row.kickoff_day },
        )
      : null;
  const candidates =
    seasonId != null && window != null
      ? queryD1<CandidateRow>(
          candidatesSql(row.team_id, seasonId, row.event_match_id, window.injuryDay, window.returnDay),
          remote,
        )
      : [];
  const existing = queryD1<ExistingRow>(existingSql(row.id), remote);
  const clock =
    seasonId != null ? (queryD1<ClockRow>(clockSql(row.team_id, seasonId), remote)[0] ?? null) : null;
  prepared.push(buildBackfillPlanRow(row, candidates, existing, clock, { now, noLegacyHeal }));
}

const writable = prepared.filter((p) => p.write);
const counts = {
  total: prepared.length,
  legacyRows: legacy.length,
  zeroMiss: prepared.filter((p) => p.keptMisses === 0 && p.added.length === 0).length,
  zeroMissWithOutDays: prepared.filter(
    (p) => p.keptMisses === 0 && p.added.length === 0 && p.outDays != null,
  ).length,
  zeroMissWithoutOutDays: prepared.filter(
    (p) => p.keptMisses === 0 && p.added.length === 0 && p.outDays == null,
  ).length,
  zeroMissSeasonClosed: prepared.filter(
    (p) => p.keptMisses === 0 && p.added.length === 0 && p.seasonClosed,
  ).length,
  // 以下计数只算真正会写库的行：人工清单行不写库（§13.6），dry-run 里看到的只是建议值。
  returnDayUpdated: writable.filter((p) => p.returnDay != null).length,
  missesAdded: writable.reduce((n, p) => n + p.added.length, 0),
  missesRemoved: writable.reduce((n, p) => n + p.removed.length, 0),
  healed: writable.filter((p) => p.healReason != null).length,
  healedByLegacyException: writable.filter((p) => p.healReason === "legacy_finished" || p.healReason === "legacy_zero_closed").length,
  unchanged: 0,
  manual: prepared.filter((p) => p.manualReason != null).length,
};

console.log(
  `分类：0 缺阵 ${counts.zeroMiss} / 补行 ${counts.missesAdded} / 撤行 ${counts.missesRemoved} / ` +
    `结案 ${counts.healed} / 待人工 ${counts.manual}`,
);
for (const p of prepared) {
  const bits = [
    `#${p.id}`,
    p.classification,
    `D=${p.injuryDay ?? "-"}`,
    `N=${p.outDays ?? "-"}`,
    `R=${p.returnDay ?? "-"}`,
    `+${p.added.length}/-${p.removed.length}`,
    p.healReason ? `heal=${p.healReason}` : "",
    p.manualReason ? `manual=${p.manualReason}` : "",
  ].filter(Boolean);
  console.log(`  ${bits.join(" ")}`);
}

const reportPath = reportArg ?? `tmp/injury-lifecycle-backfill-${now.slice(0, 10)}.md`;
mkdirSync(dirname(reportPath), { recursive: true });
const reportLines = [
  `# 伤停生命周期回填（${now}）`,
  "",
  `- 模式：${commit ? "commit" : "dry-run"}${remote ? " / remote" : " / local"}`,
  `- legacy_lifecycle=1：${counts.legacyRows}`,
  `- 0 缺阵行：${counts.zeroMiss}（有 out_days ${counts.zeroMissWithOutDays} / 无 out_days ${counts.zeroMissWithoutOutDays} / 赛季已关 ${counts.zeroMissSeasonClosed}）`,
  `- 缺阵行：+${counts.missesAdded} / -${counts.missesRemoved}`,
  `- 一次性结案：${counts.healed}（存量快照例外 ${counts.healedByLegacyException}）`,
  `- 待人工：${counts.manual}`,
  "",
  "| 登记 | 球员 | 球队 | 分类 | D | N | R | currentDay | 未完赛手工行 | 增 | 删 | 结案 | 人工原因 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...prepared.map((p) => {
    const d = displayById.get(p.id);
    return (
      `| #${p.id} | ${d?.playerName ?? "-"} | ${d?.teamName ?? "-"} | ${p.classification} | ` +
      `${p.injuryDay ?? "-"} | ${p.outDays ?? "-"} | ${p.returnDay ?? "-"} | ${p.currentDay ?? "-"} | ` +
      `${p.unfinishedManualMisses} | ${p.added.length} | ${p.removed.length} | ${p.healReason ?? "-"} | ${p.manualReason ?? "-"} |`
    );
  }),
  "",
];
writeFileSync(reportPath, reportLines.join("\n"));
console.log(`报告：${reportPath}`);

if (!commit) {
  // §13.5：计划文件只能由 dry-run 生成；commit 读回上一次 dry-run 的计划做指纹闸门。
  writeJson(planFile, {
    generatedAt: now,
    remote,
    noLegacyHeal,
    rows: prepared.map((p) => ({
      id: p.id,
      fingerprint: p.fingerprint,
      healReason: p.healReason,
      manualReason: p.manualReason,
      write: p.write,
      sql: p.sql,
    })),
    counts,
  });
  console.log(`计划文件：${planFile}`);
  console.log("dry-run：未写库。确认无误后加 --commit --yes（并设置 INJURY_BACKFILL_BACKUP）。");
  process.exit(0);
}

// ---------- commit 安全闸 ----------

if (!yes) {
  console.error("--commit 必须同时带 --yes（这是不可回滚的存量改写）。");
  process.exit(1);
}
const backup = process.env.INJURY_BACKFILL_BACKUP;
if (!backup || !existsSync(backup)) {
  console.error("缺少 INJURY_BACKFILL_BACKUP=<备份文件路径>：commit 前必须先备份。");
  process.exit(1);
}
const backupSize = statSync(backup).size;
if (backupSize < 1024 * 1024 && !allowSmallBackup) {
  console.error(
    `备份文件只有 ${backupSize} 字节（<1MB），不像一次真实导出；确认无误可加 --allow-small-backup。`,
  );
  process.exit(1);
}
if (!existsSync(planFile)) {
  console.error(`找不到 ${planFile}：先跑一次 dry-run。`);
  process.exit(1);
}
const savedPlan = JSON.parse(readFileSync(planFile, "utf8")) as {
  generatedAt: string;
  remote: boolean;
  rows: Array<{ id: number; fingerprint: string; sql: string }>;
};
if (savedPlan.remote !== remote) {
  console.error("计划文件的 --remote 标记与本次不一致，请重跑 dry-run。");
  process.exit(1);
}
const planAge = Date.now() - Date.parse(savedPlan.generatedAt);
if (!Number.isFinite(planAge) || planAge > 24 * 3600_000) {
  console.error("计划文件超过 24 小时，请重跑 dry-run。");
  process.exit(1);
}
const savedById = new Map(savedPlan.rows.map((r) => [r.id, r]));
const stale: Array<{ id: number; reason: string }> = [];
for (const p of prepared) {
  const saved = savedById.get(p.id);
  if (!saved) stale.push({ id: p.id, reason: "not_in_plan" });
  else if (saved.fingerprint !== p.fingerprint) stale.push({ id: p.id, reason: "fingerprint_changed" });
}
if (stale.length > 0) {
  writeJson(staleFile, { generatedAt: now, stale });
  console.error(`有 ${stale.length} 条登记在 dry-run 之后变了（见 ${staleFile}），整批不写。`);
  process.exit(1);
}

mkdirSync(rowDir, { recursive: true });
const failed: Array<{ id: number; error: string }> = [];
interface BatchRecon {
  batch: number;
  plannedAdded: number;
  actualAdded: number;
  plannedRemoved: number;
  actualRemoved: number;
  plannedHealed: number;
  actualHealed: number;
  guardBlocked: number[];
}
const recon: BatchRecon[] = [];
const guardBlockedIds: number[] = [];

function countLeft(): number | undefined {
  return queryD1<{ n: number }>(
    "SELECT COUNT(*) AS n FROM injury WHERE COALESCE(legacy_lifecycle, 0) = 1",
    remote,
  )[0]?.n;
}

// §13.6：人工清单行（manualReason != null）没有 SQL，commit 不执行、也不参与对账。
console.log(`可写 ${writable.length} 条，人工清单 ${prepared.length - writable.length} 条（只报告，不写库）`);
for (let i = 0; i < writable.length; i += 15) {
  const batch = writable.slice(i, i + 15);
  for (const p of batch) {
    const file = join(rowDir, `injury-${p.id}.sql`);
    writeFileSync(file, p.sql);
    try {
      applySqlFile(file, remote);
      process.stdout.write(`✓ #${p.id}\n`);
    } catch (err) {
      failed.push({ id: p.id, error: err instanceof Error ? err.message : String(err) });
      process.stdout.write(`✗ #${p.id}：${failed[failed.length - 1].error}\n`);
      break;
    }
  }
  if (failed.length > 0) break;

  // §13.2.1 批后对账：按本批 id 实测，和 planner 的 plannedAdded/plannedRemoved/plannedHealed 比对。
  const ids = batch.map((p) => p.id);
  const idList = ids.join(",");
  const present = new Set(
    queryD1<{ injury_id: number; match_id: number }>(
      `SELECT injury_id, match_id FROM injury_miss WHERE injury_id IN (${idList})`,
      remote,
    ).map((r) => `${r.injury_id}:${r.match_id}`),
  );
  const plannedAddedKeys = batch.flatMap((p) => p.added.map((m) => `${p.id}:${m}`));
  const plannedRemovedKeys = batch.flatMap((p) => p.removed.map((m) => `${p.id}:${m}`));
  const plannedHealIds = batch.filter((p) => p.healReason != null).map((p) => p.id);
  const healedIds = new Set(
    queryD1<{ id: number }>(
      `SELECT id FROM injury
        WHERE healed_at IS NOT NULL AND COALESCE(legacy_lifecycle, 0) = 0 AND id IN (${idList})`,
      remote,
    ).map((r) => r.id),
  );
  const guardBlocked = plannedHealIds.filter((id) => !healedIds.has(id));
  guardBlockedIds.push(...guardBlocked);
  const entry: BatchRecon = {
    batch: Math.floor(i / 15) + 1,
    plannedAdded: plannedAddedKeys.length,
    actualAdded: plannedAddedKeys.filter((k) => present.has(k)).length,
    plannedRemoved: plannedRemovedKeys.length,
    actualRemoved: plannedRemovedKeys.filter((k) => !present.has(k)).length,
    plannedHealed: plannedHealIds.length,
    actualHealed: plannedHealIds.length - guardBlocked.length,
    guardBlocked,
  };
  recon.push(entry);
  const mismatch =
    entry.actualAdded !== entry.plannedAdded ||
    entry.actualRemoved !== entry.plannedRemoved ||
    entry.actualHealed !== entry.plannedHealed;
  console.log(
    `批次 ${entry.batch} 完成，剩余 legacy ${countLeft() ?? "?"}；` +
      `+${entry.actualAdded}/${entry.plannedAdded} -${entry.actualRemoved}/${entry.plannedRemoved} ` +
      `healed ${entry.actualHealed}/${entry.plannedHealed}`,
  );
  if (mismatch) {
    console.error(`批次 ${entry.batch} 对账不一致（见 ${reconcileFile}），停止后续批次，不自动重试。`);
    break;
  }
}
if (failed.length > 0) {
  writeJson(failedFile, { generatedAt: now, failed });
  console.error(`回填中断（见 ${failedFile}）。已成功的行 legacy_lifecycle 已归零，重跑会跳过它们。`);
  process.exit(1);
}

const mismatched = recon.filter(
  (r) =>
    r.actualAdded !== r.plannedAdded ||
    r.actualRemoved !== r.plannedRemoved ||
    r.actualHealed !== r.plannedHealed,
);
if (mismatched.length > 0 || guardBlockedIds.length > 0) {
  writeJson(reconcileFile, { generatedAt: now, recon, guardBlockedIds });
  reportLines.push("", "## 批后对账（§13.2.1）", "");
  for (const r of recon) {
    reportLines.push(
      `- 批次 ${r.batch}：+${r.actualAdded}/${r.plannedAdded}，-${r.actualRemoved}/${r.plannedRemoved}，` +
        `healed ${r.actualHealed}/${r.plannedHealed}`,
    );
  }
  if (guardBlockedIds.length > 0) {
    reportLines.push(
      "",
      "## 结案守卫拦截（保持 legacy_lifecycle=1，需人工处理）",
      "",
      "| 登记 | 球员 | 球队 | 原因 |",
      "| --- | --- | --- | --- |",
      ...guardBlockedIds.map((id) => {
        const d = displayById.get(id);
        return `| #${id} | ${d?.playerName ?? "-"} | ${d?.teamName ?? "-"} | heal_guard_blocked |`;
      }),
    );
  }
  writeFileSync(reportPath, reportLines.join("\n"));
  console.error(
    `对账不一致或结案守卫命中 ${guardBlockedIds.length} 条（见 ${reconcileFile} / ${reportPath}），不自动重试。`,
  );
  process.exit(1);
}
console.log(`回填完成：剩余 legacy_lifecycle=1 共 ${countLeft() ?? 0} 条。`);
