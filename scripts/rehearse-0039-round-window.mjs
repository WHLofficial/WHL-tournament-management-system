#!/usr/bin/env node
// 0039 迁移演练：在【生产库副本】上执行 migrations/0039_round_window_stage_mapping.sql
// （plan §6 发布顺序里的「上线前演练」；docs/superpowers/plans/2026-11-30-round-window-stage-mapping-plan.md）
//
// 安全约定：脚本绝不写生产库——只对源文件做只读复制（连同 -wal/-shm），全程只在临时目录的副本上执行，
// 结束后删除临时目录。源库路径默认指向本地 miniflare D1 副本，可用 --db <path> 覆盖。
//
// 输出（每项 PASS/FAIL，任一 FAIL 进码 1）：
//   1. stage_round_window 映射行数与各 stage 分布
//      （注意：plan §3.2 写 56 行=stage7 3 行，但生产数据 stage7 有 5 个 (round,leg) 组合，
//       3 行会让 6 场次回合成为 unmapped、违反「无 unmapped」验收——实际回填 58=22+14+6+6+2+3+5）
//   2. stage3/4 决赛阶段共享同组 6 个窗口
//   3. stage5 升级附加赛 display_round 全 NULL、窗口 round=0 leg 1/2
//   4. unmapped=0：233 场全部能按 (stage_id, round, COALESCE(leg,0)) 查到窗口
//   5. schedule_snapshot / schedule_revision / schedule_revision_assignment 行数不变
//      （外加：全部既有表行数逐表对比 + 重复键 + 幂等二跑 + PRAGMA foreign_key_check）
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DB = join(
  REPO_ROOT,
  ".wrangler/state/v3/d1/miniflare-D1DatabaseObject/e6abd70bd1ba3d03e70d404a63295a7fbb9342361e020114e066a4318e09379b.sqlite",
);
const MIGRATION_0039 = join(REPO_ROOT, "migrations/0039_round_window_stage_mapping.sql");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const source = resolve(arg("db", DEFAULT_DB));
const migrationSql = await (await import("node:fs")).readFileSync(MIGRATION_0039, "utf8");

if (!existsSync(source)) {
  console.error(`[rehearse-0039] 找不到生产库副本：${source}`);
  console.error("用 --db <sqlite 路径> 指定（本地 miniflare D1 副本通常在 .wrangler/state/v3/d1/miniflare-D1DatabaseObject/ 下）。");
  process.exit(1);
}
if (!existsSync(MIGRATION_0039)) {
  console.error(`[rehearse-0039] 找不到迁移文件：${MIGRATION_0039}`);
  process.exit(1);
}

// —— 1. 只读复制到临时目录（连同 wal/shm），之后只碰副本 ——
const work = mkdtempSync(join(tmpdir(), "rehearse-0039-"));
const copy = join(work, "replica.sqlite");
try {
  copyFileSync(source, copy);
  for (const ext of ["-wal", "-shm"]) {
    if (existsSync(source + ext)) copyFileSync(source + ext, copy + ext);
  }
} catch (err) {
  rmSync(work, { recursive: true, force: true });
  throw err;
}
console.log(`[rehearse-0039] 源（只读，未打开写入）：${source}`);
console.log(`[rehearse-0039] 副本工作目录：${work}\n`);

let failures = 0;
const check = (label, ok, detail) => {
  failures += ok ? 0 : 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` —— ${detail}` : ""}`);
};

try {
  const db = new DatabaseSync(copy);
  db.exec("PRAGMA foreign_keys = ON");

  const all = (sql, ...params) => db.prepare(sql).all(...params).map((r) => ({ ...r }));
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const tableCounts = () => {
    const out = new Map();
    for (const { name } of all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")) {
      out.set(name, get(`SELECT COUNT(*) AS n FROM "${name}"`).n);
    }
    return out;
  };

  const pre = tableCounts();
  const preSnap = pre.get("schedule_snapshot");
  const preRev = pre.get("schedule_revision");
  const preAsg = pre.get("schedule_revision_assignment");
  const preMatches = pre.get("match");

  // —— 2. 执行 0039（两遍：第二遍验证幂等） ——
  db.exec(migrationSql);
  const first = get("SELECT COUNT(*) AS n FROM stage_round_window").n;
  db.exec(migrationSql);
  const second = get("SELECT COUNT(*) AS n FROM stage_round_window").n;

  // —— 3. 映射行数与分布 ——
  const perStage = all(
    "SELECT stage_id, COUNT(*) AS rows_n FROM stage_round_window GROUP BY stage_id ORDER BY stage_id",
  );
  const total = get("SELECT COUNT(*) AS n FROM stage_round_window").n;
  console.log("[rehearse-0039] stage_round_window 分布：");
  for (const s of perStage) console.log(`  stage ${s.stage_id}: ${s.rows_n} 行`);
  const expect = new Map([
    [1, 22],
    [2, 14],
    [3, 6],
    [4, 6],
    [5, 2],
    [6, 3],
    [7, 5],
  ]);
  const shapeOk =
    total === 58 && perStage.length === expect.size && perStage.every((s) => expect.get(s.stage_id) === s.rows_n);
  check(
    `映射行数（plan §3.2 写 56；实际 58=22+14+6+6+2+3+5，stage7 有 5 个 (round,leg) 组合，56 与「无 unmapped」互斥）`,
    shapeOk,
    `total=${total}`,
  );
  check("幂等：0039 执行两遍行数不变（INSERT OR IGNORE + IF NOT EXISTS）", first === second, `${first} → ${second}`);

  // —— 4. stage3/4 共享同组 6 窗口 ——
  const w = (stageId) =>
    all(
      `SELECT window_id FROM stage_round_window WHERE stage_id=? ORDER BY window_id`,
      stageId,
    ).map((r) => r.window_id);
  const w3 = w(3);
  const w4 = w(4);
  const sharedOk =
    w3.length === 6 &&
    w4.length === 6 &&
    w3.every((id, i) => id === w4[i]) &&
    w(5).length === 2 &&
    w(7).length === 5;
  check("stage3/4 决赛阶段共享同组 6 个窗口（stage5=2、stage7=5）", sharedOk, `stage3=[${w3}] stage4=[${w4}]`);

  // —— 5. stage5 附加赛：display NULL、窗口 round=0 leg 1/2 ——
  const s5 = all(
    `SELECT srw.stage_round, srw.leg, srw.window_id, srw.display_round, rw.round, rw.leg AS win_leg
     FROM stage_round_window srw JOIN round_window rw ON rw.id = srw.window_id
     WHERE srw.stage_id = 5 ORDER BY srw.leg`,
  );
  const s5Ok =
    s5.length === 2 &&
    s5.every((r) => r.display_round === null && r.round === 0 && r.leg === r.win_leg) &&
    s5[0].leg === 1 &&
    s5[1].leg === 2;
  check(
    "stage5 升级附加赛：display_round 全 NULL、窗口 playoff round=0 leg 1/2（不显示轮次数字的数据依据）",
    s5Ok,
    JSON.stringify(s5.map((r) => ({ win: r.window_id, leg: r.leg, display: r.display_round, round: r.round }))),
  );

  // —— 6. unmapped=0：233 场全部可映射 ——
  const unmapped = all(
    `SELECT m.id FROM match m
     LEFT JOIN stage_round_window srw
       ON srw.stage_id = m.stage_id AND srw.stage_round = m.round AND srw.leg = COALESCE(m.leg, 0)
     WHERE srw.window_id IS NULL ORDER BY m.id`,
  );
  check(
    `unmapped=0（全部 ${preMatches} 场按 (stage_id, round, COALESCE(leg,0)) 命中窗口）`,
    preMatches === 233 && unmapped.length === 0,
    `match=${preMatches} unmapped=${unmapped.length}${unmapped.length ? ` [${unmapped.map((r) => r.id).join(",")}]` : ""}`,
  );

  // —— 7. 快照/版本行数不变 + 全部既有表行数不变 + 重复键 + FK ——
  const post = tableCounts();
  const drift = [...pre.entries()].filter(([name, n]) => post.get(name) !== n);
  check(
    "schedule_snapshot / schedule_revision / schedule_revision_assignment 行数不变",
    post.get("schedule_snapshot") === preSnap &&
      post.get("schedule_revision") === preRev &&
      post.get("schedule_revision_assignment") === preAsg,
    `snapshot ${preSnap}→${post.get("schedule_snapshot")} revision ${preRev}→${post.get("schedule_revision")} assignment ${preAsg}→${post.get("schedule_revision_assignment")}`,
  );
  check(
    "全部既有表行数逐表零漂移（0039 对既有表零写入）",
    drift.length === 0,
    drift.length ? drift.map(([n, a]) => `${n}: ${a}→${post.get(n)}`).join(", ") : `${pre.size} 张表全等`,
  );
  const dups = all(
    `SELECT stage_id, stage_round, leg, COUNT(*) AS n FROM stage_round_window
     GROUP BY stage_id, stage_round, leg HAVING n > 1`,
  );
  check("无重复 (stage_id, stage_round, leg)（表主键兜底）", dups.length === 0);
  const fkBad = all("PRAGMA foreign_key_check");
  check("PRAGMA foreign_key_check 干净", fkBad.length === 0);

  db.close();
} finally {
  try {
    rmSync(work, { recursive: true, force: true });
    console.log(`\n[rehearse-0039] 已清理临时目录（真库未动）：${work}`);
  } catch {
    console.error(`\n[rehearse-0039] 临时目录清理失败，请手动删除：${work}`);
  }
}

console.log(failures === 0 ? "\n[rehearse-0039] 全部通过" : `\n[rehearse-0039] ${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
