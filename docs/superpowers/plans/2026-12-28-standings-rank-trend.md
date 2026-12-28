# 轮次排名走势图（Tour + Club）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Tour 公开/管理积分榜和 Club 战绩页都能展示「每轮结束后的联赛排名走势图」：后端以快照表保存每阶段每组每队每轮名次，前端用 Recharts 绘制（Tour 多队背景线 + 选中队高亮，方案 A；Club 单队线）。

**Architecture:** 新增 `standing_rank_snapshot` 表，由 `worker/lib/standings.ts` 的积分榜重算链路同批写入（复用一套纯计分/排序函数），读取端在 `readStageStandings` 批量挂 `rankTrend` 点列；Club 通过既有代理接口把命中行的 `rankTrend` 转成 `trend`。前端各自新增 Recharts 图表组件与纯数据处理函数。回填脚本只写快照，随后重建 standings 读模型。

**Tech Stack:** TypeScript、Cloudflare Workers/D1 (SQLite)、Hono、Vitest + node:sqlite（Tour worker 测试）或 D1 测试夹具、React 19、Vite 6、Recharts ^3.11.3、手写 CSS。

**Spec:** `docs/superpowers/specs/2026-12-28-standings-rank-trend-design.md`

---

## Global Constraints

- 以 spec 为唯一需求来源；按本计划任务顺序执行，每个任务独立提交（每个 Task 的 commit 步骤）。
- Tour 实现从 `main` 最新提交 `58299e2` 拉独立分支/worktree；Club 仓库 `C:/Users/bhdjb/whlProgram/WHL-club-operations-platform` 当前工作区已有大量未提交改动与未跟踪文件，**必须从 `HEAD` (`8e57c8c`) 建独立 worktree**，绝不清理或顺手提交既有改动。
- 不新增图表库以外的依赖；两端只加 `recharts@^3.11.3`；不引入 ECharts/Chart.js/uPlot/日期库。
- 不改既有积分榜接口路由、响应字段名与 `ReadModelKind`；`rankTrend`/`trend` 缺失时保持向后兼容（返回 `[]` 或省略，按 spec）。
- 不修改 Club 现有 standing 摘要字段语义；`position` 仍为行下标+1。
- 不加部署、push、线上回填执行、版本号 bump（合并/发布阶段按各仓惯例处理）。
- 遵守 superpowers TDD：先写失败测试并运行确认失败 → 最小实现 → 运行通过 → 提交。只读产品代码检查用代码阅读或现有测试，不靠肉眼验收。
- 中文文案、现有代码风格与注释密度；不新增无必要抽象；同时更新既有测试夹具与断言，不删除既有覆盖。

---

## Review Focus

实现需要让以下 5 类未覆盖风险各有对应测试任务（类型标注仅用于追踪，不是测试注解）：

1. **轮空（`BYE_NOTE`）场次仍 pending 时会阻断整轮快照** → Task 1 的轮空测试：只有轮空 pending 的轮次不生成且不阻塞下一轮；含真实场次的轮次在真实场次全完赛后生成。
2. **阶段改为淘汰/资格赛后残留旧快照继续展示** → Task 2 的清理测试：`buildStandingsForOneStageStmts` 与 `buildStandingsForStagesStmts` 对 `elim`/`qualifier` 阶段发出删除快照语句并清空旧行。
3. **展示轮次映射缺失或同一阶段轮次存在多 leg 映射时取错 `displayRound`** → Task 3 的 API 测试：多映射取 `MAX(display_round)`，无映射为 `null`；`round` 仍为非法时该点被忽略。另外 h2h 同分链必须截至该轮而非全阶段 → Task 1 的 h2h 翻转测试。
4. **Club 代理遇到旧响应无 `rankTrend` 或畸形点导致契约脏数据/破坏既有字段** → Task 7 测试：旧响应 `trend=[]`；非法点被过滤；非命中/失败分支保持原 body 精确；缓存值包含 `trend`。
5. **Recharts 在 390px 多队/长队名/单轮/空数据或 jsdom 无 `ResizeObserver` 时崩溃、溢出、无法键盘读数** → Task 5/6/8 单测（mock `ResizeObserver`、单点/空数据/切换回查）与 Task 9 的 1440/390 真实浏览器截图验收。

---

## File Structure

### Tour (`C:/Users/bhdjb/.zcode/worktrees/.../WHL-standings-trend-spec`，从 `main` 新建实现 worktree)

- Create `migrations/0052_standing_rank_snapshot.sql`
- Modify `worker/lib/standings.ts` — 导出共享计分 helper、`buildRankSnapshotRows`、重算写快照/清理、读取挂 `rankTrend`
- Modify `shared/types.ts` — `StandingTrendPointDTO`、`StandingRowDTO.rankTrend?`
- Create `scripts/lib/standingsBackfill.ts` — 回填纯规划逻辑与 SQL 生成
- Create `scripts/backfill-standing-rank-snapshots.ts` — CLI（dry-run / `--remote --commit`）
- Create `src/lib/rankTrend.ts` — 图表数据纯函数
- Create `src/components/RankTrendChart.tsx` — Recharts 图表组件
- Modify `src/pages/StandingsTab.tsx` — 每组表格后挂图表
- Modify `src/styles.css` — rank-trend 样式
- Modify `package.json`、`package-lock.json` — recharts
- Tests: Create `tests/standings.snapshot.test.ts`、`tests/standings.snapshot.write.test.ts`、`tests/standings.rankTrend.api.test.ts`、`tests/standings.backfill.test.ts`、`tests/rankTrend.test.ts`、`tests/rankTrend.ui.test.tsx`；Modify `tests/standings.ui.test.tsx`、`tests/readModel.rebuild.test.ts`

### Club (`C:/Users/bhdjb/whlProgram/WHL-club-operations-platform` 的独立 worktree)

- Modify `src/contract/batch4.ts` — `ClubStandingTrendPoint`、`ClubStanding.trend?`
- Modify `src/worker/routes/clubs.ts` — `pickStanding` 解析 trend、`loadStanding` 透传
- Modify `web/src/pages/club/ResultsTab.tsx` — 摘要下挂图表
- Create `web/src/lib/clubRankTrend.ts` — 数据净化纯函数
- Create `web/src/pages/club/ClubRankTrend.tsx` — 单队 Recharts 图
- Modify `web/src/styles.css` — 图表样式
- Modify `package.json`、`package-lock.json` — recharts
- Tests: Modify `tests/clubs-detail.test.ts`、`web/src/pages/ClubDetail.test.tsx`；Create `web/src/lib/clubRankTrend.test.ts`、`web/src/pages/club/ClubRankTrend.test.tsx`

---

## Task 1: 快照表 migration 与纯快照计算 `buildRankSnapshotRows`

**Files:**
- Create: `migrations/0052_standing_rank_snapshot.sql`
- Modify: `worker/lib/standings.ts`（类型、共享计分 helper、纯快照函数）
- Create: `tests/standings.snapshot.test.ts`

**Interfaces:**
- Consumes: 现有 `FinishedMatchRow`、`CarryMode`、`TiebreakerKey`、`sortStandRows`、`BYE_NOTE`、`CarriedEntry`、`StageTotals`。
- Produces（均在 `worker/lib/standings.ts` 导出）：
  - `type StandingScoring = { played: number; won: number; drawn: number; lost: number; gf: number; ga: number; pts: number; penWon: number; penLost: number }`
  - `export function scoreStandingMatches(entryIds: Iterable<number>, matches: FinishedMatchRow[]): Map<number, StandingScoring>`
  - `export function applyCarryTotals(src: StageTotals, multiplier: number): CarriedEntry`（把现有私有 `applyCarry` 导出；调用点同步替换，行为不变）
  - `type SnapshotEntryRow = { id: number; team_id: number; group_id: number | null; seed: number }`
  - `type SnapshotMatchRow = { round: number; status: string; note: string | null; home_entry_id: number | null; away_entry_id: number | null; score_home: number | null; score_away: number | null; pen_home: number | null; pen_away: number | null; walkover_side: string | null }`
  - `type RankSnapshotRow = { stageId: number; groupKey: number; stageRound: number; entryId: number; teamId: number; rank: number; played: number; won: number; drawn: number; lost: number; goalsFor: number; goalsAgainst: number; pts: number; pointsDeducted: number }`
  - `export function buildRankSnapshotRows(input: { stageId: number; kind: "group" | "round_robin"; entries: SnapshotEntryRow[]; matches: SnapshotMatchRow[]; carry: { mode: CarryMode; carriedByEntry: Map<number, CarriedEntry> } | null; deducts: Map<number, number>; chain: TiebreakerKey[] }): RankSnapshotRow[]`

- [ ] **Step 1: 写失败测试（migration schema + 轮次前缀/轮空）**

新建 `tests/standings.snapshot.test.ts`，顶部 `import { DatabaseSync } from "node:sqlite"; import { applyMigrations } from "./helpers/migrations"; import { buildRankSnapshotRows, scoreStandingMatches } from "../worker/lib/standings"; import { BYE_NOTE } from "../shared/matchNotes";`（若 `applyMigrations` helper 路径不同，以 `tests/standings.rebuild.test.ts` 顶部导入为准）。

第一个 `it("migration 0052 建立快照表与唯一约束")`：`const db = new DatabaseSync(":memory:"); applyMigrations(db);` 查询 `PRAGMA table_info(standing_rank_snapshot)` 的列名集合等于 `["id","tournament_id","stage_id","group_key","stage_round","entry_id","team_id","rank","played","won","drawn","lost","goals_for","goals_against","pts","points_deducted"]`；插入一条后重复插入同 `(tournament_id,stage_id,group_key,stage_round,entry_id)` 断言抛错。

第二个 `it("只生成连续完整轮次前缀，忽略轮空 pending")`：构造 4 个 entries（`600→team 10 seed1`、`601→11 seed2`、`602→12 seed3`、`603→13 seed4`，`group_id:null`），matches：
- round 1：`600 vs 601 2-0 finished`、`602 vs 603 1-0 finished`
- round 2：`600 vs 602 0-1 finished`、`601 vs 603 1-0 finished`
- round 3：`600 vs null note=BYE_NOTE status=pending`（唯一一场，不应生成第 3 轮）
调用 `buildRankSnapshotRows({ stageId: 80, kind: "round_robin", entries, matches, carry: null, deducts: new Map(), chain: ["gd","gf","h2h"] })`。断言：
- `rows.filter(r => r.stageRound === 1).map(r => [r.entryId, r.rank])` 为 `[[600,1],[602,2],[603,3],[601,4]]`（同 3 分比净胜：600 +2、602 +1；0 分里 603 -1 高于 601 -2）
- round 2 排名 `[[602,1],[600,2],[601,3],[603,4]]`
- `rows.every(r => r.stageRound <= 2)`，且每轮 4 条（含轮空队）。

第三个 `it("某轮含 pending 真实场次时该轮及后续不生成；轮内轮空不阻塞")`：在上一场景把 round 2 的 `601 vs 603` 改成 `status:"live"` → 只返回 round 1 的 4 条；再恢复 finished 并在 round 3 加一场 `603 vs 602 0-0 finished`（与轮空场同轮）→ 返回 round 1、2、3 共 12 条，round 3 两队 602/603 各加 1 分。再在 round 4 留一场 pending 真实场次 → 仍只到 round 3。

- [ ] **Step 2: 运行测试确认失败**

Run: `./node_modules/.bin/vitest run tests/standings.snapshot.test.ts`
Expected: FAIL，报 `standing_rank_snapshot` 表不存在以及 `buildRankSnapshotRows` 未导出。

- [ ] **Step 3: 写 migration**

新建 `migrations/0052_standing_rank_snapshot.sql`（沿用 0051 的 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` 风格）：

```sql
CREATE TABLE IF NOT EXISTS standing_rank_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
  stage_id INTEGER NOT NULL REFERENCES stage(id) ON DELETE CASCADE,
  group_key INTEGER NOT NULL DEFAULT 0,
  stage_round INTEGER NOT NULL,
  entry_id INTEGER NOT NULL REFERENCES entry(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES team(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL,
  played INTEGER NOT NULL,
  won INTEGER NOT NULL,
  drawn INTEGER NOT NULL,
  lost INTEGER NOT NULL,
  goals_for INTEGER NOT NULL,
  goals_against INTEGER NOT NULL,
  pts INTEGER NOT NULL,
  points_deducted INTEGER NOT NULL DEFAULT 0,
  UNIQUE(tournament_id, stage_id, group_key, stage_round, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_standing_rank_snapshot_stage_round
  ON standing_rank_snapshot(tournament_id, stage_id, stage_round);
```

（若实际 `stage`/`entry`/`team` 表名或迁移风格不同，以 0001/0051 为准；列名与唯一键不得改。）

- [ ] **Step 4: 实现共享计分 helper 与 `buildRankSnapshotRows`**

在 `worker/lib/standings.ts`：
1. 导出 `StandingScoring` 与 `scoreStandingMatches(entryIds, matches)`：把现有 `computeStageStandings` 里 L297-345 的计分循环抽出，行为逐条保持：缺 entry 跳过；`walkover_side === "both"` 双方 `lost++`、0 分、不计进失球；有比分累加 `gf/ga`；胜 3 / 负 0；平分且双方点球均非 null 且不等 → 双方 `drawn++`，点胜 `pts += 2, penWon++`，点负 `pts += 1, penLost++`；其余平分各 `pts += 1`。对所有 `entryIds` 初始化为全 0 行。
2. 导出 `applyCarryTotals`（原 `applyCarry` 改名，保持 `Math.round(raw * multiplier)` 与 record 字段拷贝）。
3. 实现 `buildRankSnapshotRows`：
   - 过滤真实场次：`isReal = (m) => COALESCE(note,"") !== BYE_NOTE && m.home_entry_id != null && m.away_entry_id != null`。
   - 按 `round` 升序得 `rounds`（仅真实场次出现的轮次），逐轮检查该轮所有真实场次是否 `status === "finished"`；第一轮不完整即 `break`（只保留此前轮次）。
   - 对每个完整轮次 `r`：用 `scoreStandingMatches(entries.map(e=>e.id), matches.filter(m => isReal(m) && m.status==="finished" && m.round <= r))` 得到累计战绩；叠加 `carry`（`carriedByEntry.get(entryId)`，无则不加）与 `deducts.get(entryId) ?? 0`：`played/won/drawn/lost/gf/ga` 加 carry 的 `played/.../gf/ga`，`pts = scored.pts + carryPts - deduct`。
   - 构造临时 `StandRow` 列表（`entryId/teamId/groupId/seed/.../pointsDeducted/rank:0`），按 `kind === "group" ? (groupId ?? 0) : 0` 分组；每组调用 `sortStandRows(rows, chain, h2hRows)`，其中 `h2hRows` 为截至 `r` 已完赛真实场次的 `FinishedMatchRow[]`（字段 `home_entry_id/away_entry_id/score_home/score_away/pen_home/pen_away/walkover_side`，需再映射/构造）。`sortStandRows` 内部最后写入 `rank = idx + 1`。
   - 产出 `RankSnapshotRow`：`stageId` 取入参；`groupKey` 见上；`stageRound: r`；`entryId: row.entryId`；`teamId`；`rank`；`played/won/drawn/lost/goalsFor: row.gf/goalsAgainst: row.ga/pts/pointsDeducted`。
4. 保持现有 `computeStageStandings` 编译通过（下一步再改为调用 helper；若同一步改，确保行为不变）。

- [ ] **Step 5: 运行测试确认通过（并且现有 standings 测试不回归）**

Run: `./node_modules/.bin/vitest run tests/standings.snapshot.test.ts tests/standings.rebuild.test.ts tests/standings.carry.test.ts tests/standings.form.test.ts`
Expected: 全 PASS。

- [ ] **Step 6: 补充边界测试（计分/带入/扣分/分组/h2h 截至该轮）**

在 `tests/standings.snapshot.test.ts` 追加：
- `it("双弃权/点球/带入/扣分按现有规则写进快照字段")`：2 队 entries 600/601，round1 600 点球 1-1（pen 4-3）胜 601 → 600 行 `{drawn:1, pts:2, pen?不计列, rank:1}`、601 `{drawn:1, pts:1}`；另建 fixture：双弃权 `walkover_side:"both", score 3-0` → 两队 `lost:1, gf:0, ga:0, pts:0`。带入测试：entry 600 carried `{pts:10, played:2, won:2, drawn:0, lost:0, gf:4, ga:1}`，deducts `{601:2}`，round1 `600 1-0 601`，`chain:[]` → 600 行 `{played:3, won:3, goalsFor:5, goalsAgainst:1, pts:13, pointsDeducted:0, rank:1}`，601 `{played:1, lost:1, gf:0, ga:1, pts:-2, pointsDeducted:2, rank:2}`。
- `it("h2h 排名按截至该轮的交锋计算")`：2 队 600/601，round1 `600 1-0 601`，round2 `601 1-0 600`，`chain:["h2h"]`；round1 600 rank1；round2 两队同 3 分同净胜，h2h 小循环 601 占优 → round2 601 rank1、600 rank2（证明不是拿全阶段交锋结果算早期轮次）。再补同场景 `chain:[]`（`["none"]` 已归一）时 round2 按 seed：600 rank1、601 rank2。
- `it("group 按 group_key 分桶，round_robin 强制 group_key=0")`：3 队，600/601 `group_id:900`、602 `group_id:901`，round1 600 胜 602 → group 生成 900 与 901 两组各 2/1 行、各自 rank 从 1 起；同输入 `kind:"round_robin"` 所有行 `groupKey===0` 且排名按积分跨原组混排（602 为 0 分排第 3，而非组内第 1）。

Run: `./node_modules/.bin/vitest run tests/standings.snapshot.test.ts`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add migrations/0052_standing_rank_snapshot.sql worker/lib/standings.ts tests/standings.snapshot.test.ts
git commit -m "feat(standings): 排名快照表与逐轮排名纯计算"
```

---

## Task 2: 重算链路同批写快照并清理失效阶段

**Files:**
- Modify: `worker/lib/standings.ts`
- Create: `tests/standings.snapshot.write.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `buildRankSnapshotRows`、`scoreStandingMatches`、`applyCarryTotals`、`RankSnapshotRow`。
- Produces：
  - `computeStageStandings(db, stageId, computedTotals?)` 的 `stmts` 变为「保持现有 `standing` DELETE+INSERT 不变，随后 `DELETE FROM standing_rank_snapshot WHERE stage_id = ?` + 分块 `INSERT INTO standing_rank_snapshot(tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted) VALUES (...)`」；`computeStageStandings` 仍返回 `{ stmts, totals }`，淘汰阶段仍返 `null`。
  - `buildStandingsForOneStageStmts(db, stageId)` 对 `elim`/`qualifier` 返回 `[DELETE FROM standing_rank_snapshot WHERE stage_id = ?]`（而非 `[]`）。
  - `buildStandingsForStagesStmts(db, tournamentId, stageIds)` 返回数组**开头**始终包含 `DELETE FROM standing_rank_snapshot WHERE tournament_id = ? AND stage_id IN (SELECT id FROM stage WHERE tournament_id = ? AND kind IN ('elim','qualifier'))`（两个 `?` 同 tournamentId），即使 `stageIds` 为空或阶段全淘汰。

- [ ] **Step 1: 写失败测试**

新建 `tests/standings.snapshot.write.test.ts`，复用 `tests/standings.rebuild.test.ts` 的 SQLite + `applyMigrations` + `createTestD1` 夹具/建库 helper（可抽本地 fixture 函数；比赛 8 阶段 80 rr entries 600-605 teams 10-15，或直接复制该测试的最小 `freshEnv`）。至少写 5 个 `it`：

1. `it("buildStandingsForOneStageStmts 写入每轮快照、含轮空/进行中规则且幂等")`：
   - 阶段 80 场景：round1、round2 均有已完赛真实场次，round3 仅一场 pending 真实场次；`db.batch(await buildStandingsForOneStageStmts(db, 80))` 后查 `standing_rank_snapshot WHERE stage_id=80 ORDER BY stage_round,rank`：只有 round1/2、每轮含该阶段全部 entries（即便有队轮空）；再执行一次同一 rebuild → 行数/内容完全一致（幂等无重复）。
   - 再把 round2 某场 `UPDATE match SET status='pending' WHERE ...` 后 rebuild → 只剩 round1 快照，round2 旧快照已删。
2. `it("阶段改为 elim/qualifier 时清理旧快照")`：先跑 stage 80 生成快照；`UPDATE stage SET kind='elim' WHERE id=80`；调用 `db.batch(await buildStandingsForOneStageStmts(db, 80))` → `SELECT COUNT(*) FROM standing_rank_snapshot WHERE stage_id=80` 为 0；恢复 kind 重建快照，再 `UPDATE stage SET kind='qualifier'` 并 `db.batch(await buildStandingsForStagesStmts(db, 8, []))` → 仍为 0（证明 forStages 即使空 targets 也清理）。
3. `it("buildStandingsForStagesStmts 级联重算同时写快照，且与单阶段结果一致")`：阶段 80 完整比赛，`buildStandingsForStagesStmts(db, 8, [80])` 与另建数据库 `buildStandingsForOneStageStmts` 后快照行集合相同；同时 `standing` 表仍按原规则写入（回归断言原有排名/积分）。
4. `it("快照排序使用赛事 tiebreakers 配置（h2h 按轮次生效）")`：阶段 80 仅 600/601 两场（round1 600 胜 601、round2 601 胜 600），`UPDATE tournament SET config_json='{"tiebreakers":["h2h"]}' WHERE id=8`；rebuild 后 round1 600 rank1，round2 601 rank1；再改回 `config_json` 无 h2h（或 `{"tiebreakers":["none"]}`）→ round2 600（seed 小）rank1。验证重算链路把 `getTiebreakers` 传给了 `buildRankSnapshotRows`。
5. `it("超过 100 参数时快照 INSERT 分块仍完整写库")`：构造一个阶段超过 10 队（如 12 entries × 2 轮 = 24 行）确保语句按 ≤6 行/句分块，batch 后行数 = 24；或对 3 轮，检查无 SQLite 参数上限错误。

- [ ] **Step 2: 运行测试确认失败**

Run: `./node_modules/.bin/vitest run tests/standings.snapshot.write.test.ts`
Expected: FAIL（快照表无写入行/无清理）。

- [ ] **Step 3: 改 `computeStageStandings` 与查询**

在 `worker/lib/standings.ts`：
- 参赛查询三支都补 `e.team_id, e.seed`（保留 `id, group_id`）。
- 把 finished 查询改为查询本阶段所有非 BYE 场次：`SELECT id, round, status, note, home_entry_id, away_entry_id, score_home, score_away, pen_home, pen_away, walkover_side FROM match WHERE stage_id = ? AND status IN ('finished','live','pending')` 或按现有状态集合（以实际 schema/代码为准，必要排除 canceled 等非真实场次；轮空也保留给 builder 识别，或直接 `COALESCE(note,'') != ?` 过滤 BYE 后传入——两种都可，但最终 `buildRankSnapshotRows` 要拿到真实 pending 场次）。现有 standings 计算仍只把 `status==='finished'` 且 `walkover_side` 等输入 `scoreStandingMatches`。
- 用 `scoreStandingMatches(entries.map(e=>e.id), finishedMatches)` 替代原计分循环；按原逻辑组合 rows/totals（record/points carry、deduct），生成原有 standing 语句不变。
- 调用 `buildRankSnapshotRows({ stageId, kind: stage.kind === "group" ? "group" : "round_robin", entries, matches: allStageMatches, carry: carriedByEntry?..., deducts, chain: await getTiebreakers(db, stage.tournament_id) })`（若 `computeStageStandings` 内不取 chain，可多做一次 `getTiebreakers` 查询；`carry` 传入 `{mode: carryRes.mode, carriedByEntry}`，无源阶段可传 `null` 或空 map + mode）。注意 `buildRankSnapshotRows` 内部会按 `carry.carriedByEntry` 叠加，不需要再乘 multiplier（multiplier 已在 `applyCarryTotals` 完成）。
- 在 `stmts` 追加 `DELETE FROM standing_rank_snapshot WHERE stage_id = ?`，然后把快照按每 6 行一条 INSERT 分块追加（15 列 × 6 = 90 参数）。插入列固定为 migration 的 15 列，值来自 `RankSnapshotRow`（`stageId` 列不重复写两次，按列名对应）。
- 保持 totals 返回供链式 carry 使用（totals 是原 `StageTotals` 语义，不含快照）。

- [ ] **Step 4: 改 stage 级清理**

- `buildStandingsForOneStageStmts`：查询后若 `!stage` 仍 `return []`；若 `stage.kind === "elim" || stage.kind === "qualifier"`（`isKnockoutKind(stage.kind)` 若可用）则 `return [{ sql: "DELETE FROM standing_rank_snapshot WHERE stage_id = ?", params: [stageId] }]`（按项目 D1 stmt 形状，`stmt()`/`db.prepare` helper 以现有代码用法为准）。
- `buildStandingsForStagesStmts`：函数一开始先构造 `stmts: Stmt[] = [cleanupStmt]`，cleanup SQL：`DELETE FROM standing_rank_snapshot WHERE tournament_id = ? AND stage_id IN (SELECT id FROM stage WHERE tournament_id = ? AND kind IN ('elim','qualifier'))`，参数 `[tournamentId, tournamentId]`；之后按原逻辑向同一 `stmts` 追加 standing+快照语句并最终返回；`targets` 为空时也返回该 cleanup 数组，不再提前 `return []`。
- 注意现有 `buildStandingsForStagesStmts` 可能用 helper `stmts.push` 与返回值类型；保持一致，不改变 `buildStandingsChainStmts` 签名。

- [ ] **Step 5: 运行测试确认通过**

Run: `./node_modules/.bin/vitest run tests/standings.snapshot.write.test.ts tests/standings.snapshot.test.ts tests/standings.rebuild.test.ts tests/standings.carry.test.ts tests/standings.form.test.ts tests/standings.next.test.ts`
Expected: 全 PASS。若现有测试对 `buildStandingsForStagesStmts` 空数组长度有精确断言，更新为「首条 cleanup + 原语句」并保留语义断言。

- [ ] **Step 6: 提交**

```bash
git add worker/lib/standings.ts tests/standings.snapshot.write.test.ts
git commit -m "feat(standings): 积分榜重算同批写入或清理排名快照"
```

---

## Task 3: 读取 API 挂载 `rankTrend`（含展示轮次、公开/管理/读模型）

**Files:**
- Modify: `shared/types.ts`
- Modify: `worker/lib/standings.ts`
- Create: `tests/standings.rankTrend.api.test.ts`
- Modify: `tests/readModel.rebuild.test.ts`

**Interfaces:**
- Consumes: Task 1/2 快照表、`readStageStandings`、`buildStandingsBody`、public/admin standings 路由、`stage_round_window`/`round_window` 表。
- Produces：
  - `shared/types.ts`：
    ```ts
    export interface StandingTrendPointDTO {
      round: number;
      displayRound: number | null;
      rank: number;
      played: number;
      pts: number;
      goalDiff: number;
    }
    ```
    `StandingRowDTO` 增 `rankTrend?: StandingTrendPointDTO[];`（不动旧字段）。
  - `worker/lib/standings.ts`：`readStandings(db, stageId, chain?, rankTrendByEntry?: Map<number, StandingTrendPointDTO[]>)` 或等价内部函数——最终 `readStageStandings` 返回的每行 `rankTrend` 永远为数组（无快照 `[]`）；`readStandings` 单独调用时默认无趋势或按需查询（由调用方决定，公开 `readStageStandings` 必须有）。`readStageStandings` 批量查快照与展示轮次后为每行挂 `rankTrend`。
  - 查询展示轮次（一次/阶段批量，而非每行）：在 `readStageStandings` 每 stage：
    ```sql
    SELECT srs.entry_id, srs.stage_round AS round, srs.rank, srs.played, srs.pts,
           (srs.goals_for - srs.goals_against) AS goalDiff,
           (SELECT MAX(srw.display_round) FROM stage_round_window srw
             WHERE srw.stage_id = srs.stage_id AND srw.stage_round = srs.stage_round) AS displayRound
    FROM standing_rank_snapshot srs
    WHERE srs.tournament_id = ? AND srs.stage_id = ?
    ORDER BY srs.entry_id, srs.stage_round
    ```
    `displayRound` 为 null 时保持 null（不要把 `null` 透明掉）；点数全部为 number；按 entry 分组（或直接 join entry 拿 entry_id）挂到对应 `StandRow.rankTrend`；某行没有快照时 `[]`。`attachNextOpponents`/`overlayNextOnStandingsBody` 不得丢失 `rankTrend`（JSON round-trip 保留）。

- [ ] **Step 1: 写失败 API测试**

新建 `tests/standings.rankTrend.api.test.ts`（夹具见 `tests/standings.rebuild.test.ts` 的赛事 8/9；需要 D1 + `freshEnv`/`createDoCtx` 模式用于读模型测试，也可拆分到 step 4）。初始测试：
1. `it("readStageStandings 为每行挂 rankTrend：轮次升序、displayRound 取 MAX、无映射 null、无快照 []")`：
   - 用赛事 9 阶段 81 group A（entries 610/611 等，group 900；先确保 fixture 中 group 结构）插入 `standing_rank_snapshot` 行：entry 610 round1 rank2 played1 pts0 gd?-2，round2 rank1 played2 pts3 gd+1；entry 611 仅 round1，无 round2 快照；entry 612 无任何快照。
   - 插入 `round_window`（若 schema 需要 season_id/tournament_id/stream/round 等必填列按 `migrations/0039`/`0046` 定义填齐；可用最小有效值）两条 + `stage_round_window(stage_id=81, stage_round=1, leg=1, window_id=?, display_round=16)`、`stage_round_window(stage_id=81, stage_round=1, leg=2, window_id=?, display_round=17)`；stage_round 2 不插映射。
   - `const out = await readStageStandings(db, 9)` 找 stage 81/group A：entry 610 的 `rankTrend` 为 `[{round:1,displayRound:17,rank:2,played:1,pts:0,goalDiff:-2},{round:2,displayRound:null,rank:1,played:2,pts:3,goalDiff:1}]`（MAX=17）；同组其他行无快照 `rankTrend: []`（不是 undefined）。
   - 断言普通 `readStageStandings` 响应每个 StandingRowDTO 均有 `Array.isArray(row.rankTrend) === true`。
2. `it("公开与管理积分榜响应均返回 rankTrend")`：用 `app.request("/api/public/tournaments/9/standings", {}, env)` 取 body，找 entry 610 行断言 `rankTrend` 存在且值同 step 1（公开路由先读 read model 还是 fallback：若未预热走 fallback；也测 `readReadModel` 命中路径可省略，step 4 覆盖）；管理路由 `app.request("/api/admin/tournaments/9/standings", { headers: AUTH }, env)`（`AUTH` 常量/登录方式照抄 `tests/standings.carry.test.ts` L138 的用法）同样断言。
3. `it("overlayNextOnStandingsBody 保留 rankTrend")`：构造带 `rankTrend` 的 `StageStandingDTO[]` JSON body + 一场 pending 比赛，调用 `overlayNextOnStandingsBody(db, 9, body)` 后 parse，断言 `rankTrend` 值与数组不变且 `nextOpponent` 已挂。

- [ ] **Step 2: 运行测试确认失败**

Run: `./node_modules/.bin/vitest run tests/standings.rankTrend.api.test.ts`
Expected: FAIL（`rankTrend` undefined / 类型不存在）。

- [ ] **Step 3: 实现 DTO 与读取挂载**

- `shared/types.ts` 在 `StandingRowDTO` 定义上方加 `StandingTrendPointDTO`，在 row 定义里加 `rankTrend?: StandingTrendPointDTO[];`（若 `StandingRowDTO` 字段有 DB 映射 helper，如 `toStandingRowDTO`，同步保留新字段；`grep "StandingRowDTO"` 找所有构造点，避免 TypeScript 报缺少/丢失字段；`attachNextOpponents` 返回值按对象展开，确保不新建丢失字段的对象）。
- `worker/lib/standings.ts`：`readStageStandings` 在每阶段 `Promise.all` 中并行查询快照点列（按 `tournamentId, stageId` 一次查询，必要时再查展示轮次，或一条带相关子查询的 SQL 如上方）；按 `entryId` 建 `Map<number, StandingTrendPointDTO[]>` 并赋值 `row.rankTrend = map.get(row.entryId) ?? []`（注意 `StandRow`→DTO 映射处是否生成新对象：在 DTO 映射处挂，而不是只挂内部 `StandRow` 后丢掉）。无快照阶段仍所有行 `[]`。
- 确保 `readReadModel` 缓存 body 自动含 `rankTrend`（无需改 `buildStandingsBody`；`readStageStandings` 已产出）。

- [ ] **Step 4: 扩展读模型测试**

在 `tests/readModel.rebuild.test.ts`：
- 新增 `it("rebuild=all 的 standings 读模型包含快照 rankTrend 并保留 nextOpponent overlay")`：先按 fixture 赛事 8 让阶段 80 两场完赛并跑 `buildStandingsForStagesStmts` 生成 round1 快照（或直接在测试中插入 snapshot 行，但优先走 rebuild 路径更真实）；触发 `computeDo` `rebuild=all&tid=8&mid=800`（照抄文件内 L24 测试模式）；`JSON.parse(await readReadModel(env.DB,"standings",8))` 的 `standings[0].groups[0].rows` 每行有 `rankTrend` 数组、entry 600 的点 `{round:1,rank,played,pts,goalDiff}` 正确；再通过 `/api/public/tournaments/8/standings`（copy L187 模式）断言响应同样携带且 pending 轮 `nextOpponent` 与 `rankTrend` 并存。

Run: `./node_modules/.bin/vitest run tests/standings.rankTrend.api.test.ts tests/readModel.rebuild.test.ts`
Expected: PASS。

- [ ] **Step 5: 类型检查与相关回归**

Run: `npm run typecheck && ./node_modules/.bin/vitest run tests/standings.*.test.ts tests/readModel.*.test.ts`
Expected: PASS（若 `tests/standings.ui.test.tsx` 等共享 fixture 类型受影响，补 `rankTrend` 不破坏既有断言）。

- [ ] **Step 6: 提交**

```bash
git add shared/types.ts worker/lib/standings.ts tests/standings.rankTrend.api.test.ts tests/readModel.rebuild.test.ts
git commit -m "feat(standings): 积分榜读取与读模型挂载 rankTrend"
```

---

## Task 4: 回填纯逻辑与 CLI 脚本（只写快照，不直接改积分榜/读模型）

**Files:**
- Create: `scripts/lib/standingsBackfill.ts`
- Create: `scripts/backfill-standing-rank-snapshots.ts`
- Create: `tests/standings.backfill.test.ts`

**Interfaces:**
- Consumes: `buildStandingsForStagesStmts`（只读其计算逻辑或复用 `buildRankSnapshotRows`）、`getTiebreakers`/`tiebreakersFromConfigJson`、`readStageTotals`、`readStageDeducts`、`BYE_NOTE`；现有 `scripts/lib/d1.ts` 的 `queryD1`/`applySqlFile` 与 `scripts/backfill-kickoff.ts` CLI 模式。
- Produces（`scripts/lib/standingsBackfill.ts`，纯 TS 不触网、不依赖 Cloudflare 运行时）：
  - `export type SnapshotSql = { sql: string; params: (string | number | null)[] }`
  - `export type BackfillStageInput = { tournamentId: number; stageId: number; kind: "group" | "round_robin"; sortOrder: number; configJson: string | null; stages: { id: number; kind: string; sort_order: number; config_json: string | null }[]; entries: SnapshotEntryRow[]; matches: SnapshotMatchRow[]; sourceStandingRows?: { entry_id: number; played: number; won: number; drawn: number; lost: number; gf: number; ga: number; pts: number }[]; deducts: Map<number, number>; computedSourceTotals?: Map<number, StageTotals> }`
  - `export function planStageSnapshotSql(input: BackfillStageInput, chain: TiebreakerKey[]): { rounds: number[]; rows: number; sql: string[] }`（或返回 `SnapshotSql[]`；统一选一种并在 script 与 test 使用；建议返回 `{ rounds, statements: SnapshotSql[] }`，`rounds` 用于 dry-run 报告）
  - `export function buildBackfillSql(inputs: BackfillStageInput[]): { sql: string[]; summary: { tournamentId: number; stageId: number; rounds: number; rows: number }[] }`（产出字符串 SQL 语句：按 tournament 先 `DELETE FROM standing_rank_snapshot WHERE tournament_id = ...` 一次，再 INSERT 所有计算行；值必须正确转义，使用 `scripts/backfill-injury-lifecycle.ts` 的 `sqlStr()` 或按数值拼接）
- 说明：回填只生成快照 `DELETE/INSERT` 语句；不重写 `standing`，不重建读模型（spec 要求回填后触发/提示重建 standings 读模型，脚本完成后打印提示）。

- [ ] **Step 1: 写失败单测**

新建 `tests/standings.backfill.test.ts`（node:sqlite + applyMigrations + createTestD1）：
1. `it("planStageSnapshotSql 复用纯计算：完整轮次/轮空/带入/扣分与写入路径一致")`：用 Task 1 的 fixture（赛事 9 阶段 81 group，或自建 round_robin 4 队 2 轮 + 轮空）构造 `BackfillStageInput`，调用 `planStageSnapshotSql(input, ["gd","gf","h2h"])`，断言 `rounds` 为 `[1,2]`、`rows` 等于 4×2，生成的 `statements` 执行到干净 DB 后 `SELECT` 出的行与 `buildRankSnapshotRows` 结果逐字段一致。再构造带 `sourceStandingRows`（record carry 模式）与 `deducts` 的输入，断言源队字段按照 `computeStageStandings` 相同规则（`carriedByEntry = applyCarryTotals(sourceTotals, multiplier)`；无 `computedSourceTotals` 时用 `sourceStandingRows` 组装 `StageTotals`/`CarriedEntry`）叠加到快照 fields；验证与 worker 写入路径相同 fixture 的结果一致（可以并排运行 `buildStandingsForOneStageStmts` 在另一 DB 的 snapshot 结果比较，若 stage 依赖复杂可只对比 `buildRankSnapshotRows` 期望）。
2. `it("buildBackfillSql 幂等：按 tournament DELETE 旧快照后重插，只输出快照语句")`：两个 tournament inputs 生成 SQL，执行一次与两次后 snapshot 表内容相同且无 `standing` 表写入（可 spy/检查 SQL 不含 `INSERT INTO standing `）；`summary` 聚合每阶段 rounds/rows。
3. `it("回填只读赛果：未完成轮次与 BYE pending 行为与写入路径一致")`：round2 有一场 pending 真实场 → 仅 round1；round2 只有轮空 pending + 另一场 finished → 包含 round2；测试 `planStageSnapshotSql` 的 `rounds` 与 `rows`。

- [ ] **Step 2: 运行测试确认失败**

Run: `./node_modules/.bin/vitest run tests/standings.backfill.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `scripts/lib/standingsBackfill.ts`**

- 从 `../../worker/lib/standings.ts` 导入 `buildRankSnapshotRows`、`applyCarryTotals`、`tiebreakersFromConfigJson`、`type StageTotals`、`type CarriedEntry`、`type SnapshotEntryRow`、`type SnapshotMatchRow`、`type TiebreakerKey`（检查 `standings.ts` 模块顶层是否能在 node 直接 import：无 `cloudflare:workers` 等运行时导入，只有 shared 类型/BYE_NOTE/mediaUrl 等 pure；如有运行时依赖则把 `buildRankSnapshotRows` 等放纯模块再导出，避免循环）。
- `planStageSnapshotSql`：解析 chain（用传入 chain 或 `tiebreakersFromConfigJson(input.configJson)`；调用方传最终值）；解析 carry：
  - `configJson` 用 `parseStageConfigJson`/`pickCarrySource`（需要 allStages，由 `BackfillStageInput.stages` 提供）得到 `{from, mode, multiplier}`（与 `computeStageStandings` 一致）；
  - 若 `input.computedSourceTotals` 有 from 阶段则 `applyCarryTotals(map.get(from), multiplier)`，否则用 `input.sourceStandingRows` 转 `StageTotals`（raw=pts, played/won/drawn/lost/gf/ga）再 `applyCarryTotals`；`carry = {mode, carriedByEntry}` 或 null；deducts 直接传。
  - 调 `buildRankSnapshotRows`，按输入中的每个完整轮次（从 result 取 distinct `stageRound` 升序）产出 INSERT 语句；`rows` = 结果总条数；SQL 单条语句与 worker 的 `INSERT INTO standing_rank_snapshot(tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted) VALUES (...)` 列顺序一致，多条拼成分号分隔或返回语句数组（script 写文件时拼接；测试用 `db.exec` 需能执行）。数值全部 `sqlLiteral`，字符串仅 kind 等控制值不来自用户输入，无需 name。
- `buildBackfillSql`：按 tournament 分组，每个 tournament 生成一条 `DELETE FROM standing_rank_snapshot WHERE tournament_id = <id>`，随后各阶段语句；summary 返回 stage 级 rounds（distinct round count）与 rows。确保只输出 `standing_rank_snapshot` 语句。

- [ ] **Step 4: 实现 CLI `scripts/backfill-standing-rank-snapshots.ts`**

参考 `scripts/backfill-kickoff.ts`：
- 解析 flags：`--remote`、`--commit`、可选 `--tournament <id>`（默认全部）；`--commit` 时必须有确认输出；默认 dry-run 只读打印。
- `queryD1` 读取：
  - 所有（或指定）拥有 `stage.kind IN ('group','round_robin')` 的 tournament 与 stages：`SELECT st.id,st.tournament_id,st.kind,st.name,st.sort_order,st.config_json,t.config_json AS tconfig FROM stage st JOIN tournament t ON t.id=st.tournament_id WHERE st.kind IN ('group','round_robin') ... ORDER BY st.tournament_id, st.sort_order, st.id`；
  - `entry`：`SELECT id,tournament_id,group_id,team_id,seed FROM entry WHERE tournament_id IN (...) ORDER BY tournament_id,id`；
  - `match`：**match 表没有 tournament_id**，必须按阶段列出；`SELECT stage_id,round,status,note,home_entry_id,away_entry_id,score_home,score_away,pen_home,pen_away,walkover_side FROM match WHERE stage_id IN (...) ORDER BY stage_id,round,id`（`stageIds` 来自上一查询）；无需 `stage_id` 在 match 表存在以外的列；
  - 源积分榜 for carry record：查询 `standing` joined `entry`（`SELECT st.stage_id,e.id AS entry_id,st.played,st.won,st.drawn,st.lost,st.gf,st.ga,st.pts,st.pen_won,st.pen_lost FROM standing st JOIN entry e ON e.id=st.entry_id WHERE st.stage_id IN (...) ORDER BY st.stage_id,e.id`）按 stage 分组作为 `sourceStandingRows`；deducts：`points_deduction` 表列是 `(id, entry_id, stage_id NULL=全赛事, points)`，按现有 `readStageDeducts` 口径查询本项目所有阶段：`SELECT d.stage_id,d.entry_id,d.points FROM points_deduction d JOIN entry e ON e.id=d.entry_id WHERE e.tournament_id = ? AND (d.stage_id IS NULL OR d.stage_id IN (stageIds))`，再在内存中为每个 stage 聚合 `d.stage_id IS NULL OR d.stage_id = stageId` 的 `SUM(points)` 得 `deducts` Map。
  - `configJson` 取 tournament 表的 `config_json` 传给 `tiebreakersFromConfigJson`；回填脚本的 `chain` 取自 tournament 配置，不是 stage 配置（stage.config_json 用于 carry）。
  - 若需要 computedSourceTotals（链式 record carry 源阶段可能有 computed totals，例如源是 points cap 阶段？实际 `computeStageStandings` 的 `computedTotals` 是当前重建计算值的缓存；回填时源积分榜 `standing` 已是最终物化值，直接读 standing 源即可覆盖 `computedTotals` 场景），按 `input.computedSourceTotals` 为空即可。
- 组装每个 stage 的 `BackfillStageInput`，用 `tiebreakersFromConfigJson(t.config_json)` 计算 chain（`["none"]` 归一为空链），调用 `buildBackfillSql`；dry-run 打印每 stage 的 rounds/rows 汇总与总语句数，不写库；`--commit` 把生成 SQL 写入 `join(tmpdir(), "whl-standing-rank-snapshot-backfill.sql")`，`applySqlFile(file, remote)` 执行，随后 `queryD1` 输出总数/抽查确认。打印提示「回填后请触发/执行 standings 读模型重建（rebuild=all 或管理端重建）以刷新缓存」；脚本只写快照不触碰 standing。
- Script 可被 `tsc -p tsconfig.worker.json` 覆盖则确认类型（若 tsconfig 不含 scripts，按已有 `backfill-kickoff.ts` 同样检查方式；运行 `node scripts/backfill-standing-rank-snapshots.ts --help` 或 `--tournament 8` dry-run 确认 CLI 输出；没有本地 D1 时 `--help` 即可验证解析；不要对远程/本地执行 `--commit`）。

Run: `./node_modules/.bin/vitest run tests/standings.backfill.test.ts && npm run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add scripts/lib/standingsBackfill.ts scripts/backfill-standing-rank-snapshots.ts tests/standings.backfill.test.ts
git commit -m "feat(standings): 排名快照回填脚本与可测试规划逻辑"
```

---

## Task 5: Tour 前端数据纯函数 `rankTrend.ts` 与 Recharts 依赖

**Files:**
- Modify: `package.json`、`package-lock.json`
- Create: `src/lib/rankTrend.ts`
- Create: `tests/rankTrend.test.ts`

**Interfaces:**
- Consumes: `StandingTrendPointDTO`（或本地入参同形）、`StandingRowDTO`（可选 `teamId/teamName/teamLogoUrl/rankTrend`）。
- Produces（`src/lib/rankTrend.ts`）：
  - `export type TrendTeamInput = { teamId: number; teamName: string; teamLogoUrl?: string | null; rankTrend?: StandingTrendPointDTO[] }`
  - `export type TrendRound = { round: number; label: string }`（label=`第 ${displayRound ?? round} 轮`）
  - `export type TrendSeriesPoint = { round: number; displayRound: number | null; label: string; rank: number; played: number; pts: number; goalDiff: number }`
  - `export type TrendTeam = TrendTeamInput & { points: TrendSeriesPoint[] }`
  - `export function buildRankTrendModel(rows: TrendTeamInput[]): { rounds: TrendRound[]; teams: TrendTeam[]; roundCount: number }`
    - 过滤每队 `rankTrend` 中 `round` 正整数且有限（去重按 round 保留首个/最后？按 round 升序；若重复 round 去重保留最后或第一个——spec 未定义，选保留第一个并排序）；丢弃非法点（round/rank 非正整数、played 负/非整数、pts/goalDiff 非有限数、displayRound 非整数且非 null）；全队合并 rounds 集合升序；每队 `points` 按 rounds 升序只含有数据的点；`teams` 保持传入顺序（通常积分榜名次顺序）并保留 `teamId/teamName/teamLogoUrl`；`roundCount = rounds.length`。
  - `export function defaultTrendTeam(teams: TrendTeam[]): TrendTeam | null`：返回 `teams[0] ?? null`（积分榜第一行）。
  - `export function trendExtent(teams: TrendTeam[]): { minRank: number; maxRank: number }`：所有点 rank 的 min/max（给 Y 轴反转域用；空数组时 `{minRank:1,maxRank:1}`）。
  - `export function rankTickValues(maxRank: number): number[]`：返回连续整数 `1..maxRank`（若 `maxRank <= 0` 返回 `[1]`；上限建议在组件侧控制，spec 要求连续整数刻度；大队伍数时最多展示全部整数？保持纯函数连续，如超过 20 在组件旋转/缩字号，不截断数据）。
  - `export function teamTrendColor(index: number): string`：确定性调色板（至少 8 个向量色，保证选中队样式由组件强调；颜色用于 `<Line stroke>` 与圆点）。

- [ ] **Step 1: 写失败单测**

新建 `tests/rankTrend.test.ts`（Vitest，无需 jsdom）：
- `buildRankTrendModel` 正常：3 队，entry 顺序为积分榜序；A 的 rankTrend round1 `{rank:2,displayRound:16,played:1,pts:0,goalDiff:-1}`、round3 `{rank:1,displayRound:null,played:3,pts:7,goalDiff:4}`；B claims round1 displayRound 16 rank1；C 无 trend / trend undefined。断言 `rounds` 为 `[{round:1,label:"第 16 轮"},{round:3,label:"第 3 轮"}]`，A/B 点在，C `points=[]`，`defaultTrendTeam` 为 A，`trendExtent` `{minRank:1,maxRank:2}`，`rankTickValues(2)` `[1,2]`，非法点（rank 0 / round -1 / pts NaN / displayRound 1.5）被过滤且不影响其他点。
- `buildRankTrendModel` 空数组/全无 trend → `{rounds:[],teams:[],roundCount:0}`、`defaultTrendTeam` null、extent `{1,1}`、ticks `[1]`。
- `teamTrendColor` 多索引确定性且返回非空不同色（至少前 8 个不同）。

Run: `./node_modules/.bin/vitest run tests/rankTrend.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 2: 安装依赖**

Run（Tour 实现 worktree 根）：`npm install recharts@^3.11.3`
Expected: `package.json` dependencies 增 `"recharts": "^3.11.3"`，`package-lock.json` 更新；`npm ls recharts` 显示 3.11.x 且无 peer 冲突。

- [ ] **Step 3: 实现 `src/lib/rankTrend.ts`**

按 Interfaces 实现，全部纯函数、无副作用；参数点过滤用 Number.isFinite/Number.isInteger；rounds 去重升序；`points` 每队从 `rankTrend` 取出合法点并按 rounds 升序排列（缺失的轮次不出现在该队 points 中，折线用 connectNulls=false 或不连接，组件层处理）。

Run: `./node_modules/.bin/vitest run tests/rankTrend.test.ts`
Expected: PASS。

- [ ] **Step 4: 提交**

```bash
git add package.json package-lock.json src/lib/rankTrend.ts tests/rankTrend.test.ts
git commit -m "feat(standings-ui): 排名走势数据纯函数并引入 Recharts"
```

---

## Task 6: Tour `RankTrendChart`（方案 A）与积分表集成

**Files:**
- Create: `src/components/RankTrendChart.tsx`
- Modify: `src/pages/StandingsTab.tsx`、`src/styles.css`
- Create: `tests/rankTrend.ui.test.tsx`
- Modify: `tests/standings.ui.test.tsx`

**Interfaces:**
- Consumes: Task 5 的 `buildRankTrendModel`、`defaultTrendTeam`、`trendExtent`、`rankTickValues`、`teamTrendColor`、`TrendTeam`；`recharts`（`ResponsiveContainer`、`LineChart`、`Line`、`XAxis`、`YAxis`、`CartesianGrid`、`Tooltip`、`ReferenceLine`）。
- Produces：
  - `src/components/RankTrendChart.tsx`：`export default function RankTrendChart({ rows }: { rows: StandingRowDTO[] })`（或 `TrendTeamInput[]`，从 `StandingRowDTO` 取 `teamId/teamName/teamLogoUrl/rankTrend`）；**每个积分表下方一张卡**（由 `StandingsTables` 在 `<RankZoneTable>` 后渲染）。
  - 组件行为（spec 方案 A）：
    - `const model = useMemo(() => buildRankTrendModel(rows), [rows]);`
    - 无数据（`model.teams.length === 0 || model.roundCount === 0 || model.teams.every(t => t.points.length===0)`）→ 渲染 card 标题「排名走势」+ 空态文案「暂无排名走势（首轮全部结束后生成）」，不渲染 Recharts。
    - 否则：`<section className="rank-trend-card" aria-label="排名走势">` 标题 + `<label>` 队名下拉 `<select aria-label="查看球队">` 选项为 `model.teams`（默认 `defaultTrendTeam(model.teams)`，受控 `selectedTeamId` state；rows 变化时若当前选中队不在 model 中则重置为默认）。下拉选项文案 `第 ${index+1} 名 · ${teamName}`（index 按 rows 顺序）。
    - 图表容器 `.rank-trend-plot` 内 `<ResponsiveContainer width="100%" height={260}>`（移动端由 CSS 高度或固定 240/260 保证可读；不要在未测环境直接依赖 `window` 宽度）。`<LineChart data={chartData} margin={{top:8,right:16,bottom:8,left:0}} accessibilityLayer>`：
      - `chartData`：按 `model.rounds` 每轮一行 `{round, label, ...每队 rank 字段}`？为保证缺轮不连线，建议每队一条 `<Line data={team.points} dataKey="rank" xAxisId="round" ...>`? 注意 Recharts 多条 Line 各自 data 需要 `data` 不同；更简单：构造 shared `chartData = model.rounds.map(r => ({round:r.round,label:r.label, ...Object.fromEntries(model.teams.map(t => [`team_${t.teamId}`, t.points.find(p=>p.round===r.round)?.rank]))}))`；`<XAxis dataKey="label" />`，每条 `<Line type="linear" dataKey={`team_${t.teamId}`} connectNulls={false} ...>`。为无障碍/自定义 tooltip 还需保留点对象（可用 `active` payload 或另建 `pointByRoundTeam` map + tooltip `label` 查 round 原对象）。
      - XAxis `dataKey="label"`，`tick` 样式；YAxis `reversed domain={[minRank, maxRank]}` **注意 rank 1 应在顶部**：Recharts YAxis `reversed` 使小值在上；`domain={[trendExtent.minRank, trendExtent.maxRank]}`，`allowDecimals={false}`，`ticks={rankTickValues(maxRank)}`，宽队数时 `tick` 字号/宽度（如 maxRank>10 时 `fontSize:10`）。
      - 背景线：所有队 `Line dot={false} activeDot={false} stroke={teamTrendColor(i)} strokeWidth={selected?2.8:1.2} strokeOpacity={selected?1:0.28} isAnimationActive={false} connectNulls={false}`；选中队置顶渲染（先画未选中、再画选中）保证可见。
      - `ReferenceLine`：选中队平均值线？spec 要求参考线「均线或保级线——不适用就不画，不编造业务线」：有 `rankZones` 才可画晋级/降级线，但 RankTrendChart 入参不含 rankZones；因此本组件不画业务含义 ReferenceLine（如不放无意义参考线）；仅可用 `CartesianGrid strokeDasharray="3 3" vertical={false}`。不要伪造保级线。
      - 自定义 `Tooltip`：`content` 自渲染 `.rank-trend-tooltip`，显示轮次 label、每行队伍色点 + 队名 + `第 N 名` + `M 分` + `净胜 +X`（使用模型点；若某队该轮无点不显示）；Recharts 在触屏/点击时 `trigger="click"`？配 `trigger="hover"` + `defaultIndex`/自定义 pinned 状态：spec 要求触屏轻点钉住、再次轻点取消。实现方式：Recharts chart `onClick`（或 wrapper 捕获点击）用 `activeLabel`/最近 round 设置 `pinnedRound` state；`Tooltip` 根据 pinnedRound 覆盖；`<LineChart ... onClick={...}>` 里的 `activePayload`/`activeLabel` 可用；同时选中队读数区显示。作为最小可靠实现：在组件 state 维护 `pinnedRound: number | null`，`useEffect`/`onClick` 从 Recharts `CategoricalChartState` 的 `activeLabel` 或 `activePayload` 取 round（若不可靠，用 `label` 映射回 round）；tooltip `trigger={pinnedRound ? "click" : "hover"}` 或传自定义 `active`/`payload`；保证测试中点击图表/点后 `钉住` 文案/读数出现（jsdom 可 mock ResponsiveContainer 尺寸）。
      - 键盘读数：wrapper `div.rank-trend-plot` `tabIndex={0}` `onKeyDown`：←/→ 在 `model.rounds` 移动 `activeIndex`（pinned 或 keyboardIndex），Home/End 首尾，Esc 清除钉住；默认 `activeIndex` 为最后有数据的一轮？spec 要求默认显示选中队最后一个点读数。设置 `readoutRound` = pinnedRound ?? keyboardIndex ?? 最后一轮有选中队点的 round；下方 `.rank-trend-readout` `role="status" aria-live="polite"` 文本：`第 16 轮后：球队名 第 2 名 · 1 场 · 0 分 · 净胜 -2`（或最后一轮）；键盘操作时更新并显示。
      - 隐蔽数据表：`<table className="sr-only rank-trend-table">`（或 `.visually-hidden`；styles.css 若已有 `.sr-only`/`.visually-hidden` 则复用，否则新增 `.rank-trend-table{position:absolute;...}`），caption `球队 排名走势（表格）`，每队一行或每点一行，包含轮次 label 与名次；供读屏与测试 `getByRole("table")` 校验。
      - 点击钉住：点击图表/某点后固定 tooltip 到该轮，再次点同一轮取消；选中队切换保留钉住轮次（若该队该轮无点则 tooltip 仅显示有点队伍/读数说明无数据？读数区若选中队无点显示「该轮无数据」并保持钉住）。触屏点击用同一 `onClick`。
      - 所有 `<Line>` `isAnimationActive={false}`。
      - 图表宽/高容器 `.rank-trend-plot` `width:100%`，CSS `min-width:0`；不要在页面任意位置 `overflow-x` 撑开；移动端卡片内边距/字号调整，`select` 宽不溢出（max-width:100%）。
  - `StandingsTables`：在 `div.standings-grid` 内每个 group 外层包 `<div className="standings-group" key={g.groupId ?? 0}>`（或 key 放到 Fragment/React.Fragment），包含 `<RankZoneTable .../>` 与 `<RankTrendChart rows={g.rows} />`；不加新表格列/不改原表格结构文案；单组也包 wrapper 以应用 CSS gap。`RankZoneTable` 原 key 保留/移到 wrapper，确保 DOM 测试仍能找到 table/caption。
  - `src/styles.css` 在 `.standings-grid` 附近加 `.standings-group`（纵向 flex/grid gap 8px, min-width:0）、`.rank-trend-card`（背景 `#fff`，边框 `1px solid var(--border)`，圆角 12px，padding 14px 16px）、`.rank-trend-head`、`.rank-trend-select`（font 13px，border/radius 用现有 token，max-width 100%）、`.rank-trend-plot`（outline focus-visible 用品牌色）、`.rank-trend-readout`、`.rank-trend-tooltip`、移动端媒体查询（max-width 640px padding 12px、select 布局纵向）。不修改全局 body 或其它页面样式。

- [ ] **Step 1: 写失败组件测试 + 集成断言**

新建 `tests/rankTrend.ui.test.tsx`（顶部 `// @vitest-environment jsdom`；手搓 `react-dom/client` + `act`，照 `tests/standings.ui.test.tsx` 的 `mount/flush/unmount` helper）：
- setup：`(globalThis as any).ResizeObserver = class { observe(){} unobserve(){} disconnect(){} }`；mock `recharts` 的 `ResponsiveContainer` 以便 jsdom 渲染（`vi.mock("recharts", async (orig) => { const mod = await orig(); return { ...mod, ResponsiveContainer: ({children}: any) => <div data-testid="chart-box">{children}</div> }; })`——注意 `children` 可能为函数，若是函数传 `{width:720,height:260}`；保留其余真组件，使 `<svg>` 的 `<title>`/text/button 可查；如真 Recharts 在 jsdom 复杂，可 mock `LineChart`/`Line` 为带 `data-testid`/`data-key`/`data-opacity` 的 svg 子树，但至少测试组件对模型生成的关键属性：线条数量、选中 strokeOpacity 1 vs 背景 0.28、YAxis reversed/ticks 传入—可通过捕获 props mock 记录）。
- 测试：
  1. `it("渲染方案 A：所有队有背景线（未选中细浅），选中队粗墨绿；切换下拉后高亮/读数变化")`：fixture 3 队 rows（真实 StandingRowDTO 形态，含 teamId/teamName/rankTrend），mount `<RankTrendChart rows={rows}/>`；断言 select 存在且默认选第 1 队；所有队 line 存在（数量=3）且背景 line class/opacity 标记，选中队 line `data-active="true"` 或 style `stroke-width` 更粗/`stroke-opacity` 高；change select 到第 2 队 → 高亮切换、readout 文本含第 2 队名与 `第 X 名`。用 data-testid/data-team-id 属性让测试稳定。
  2. `it("空数据/单轮/部分队缺轮次安全渲染")`：空 rows / 全空 trend → 显示「暂无排名走势（首轮全部结束后生成）」，无 select/无图表且无异常；单轮（rounds length 1）→ 图与表格渲染、select 可用、无除零/NaN；某队无 trend 不参与选择器选项？按 spec 所有队都进图与选择器（team 列表=rows；无 trend 队选中后图表为空/或 line 无点，但选择器允许选择，readout 显示空态文案「暂无排名走势」? 组件整体非空态，选中队无点显示「该轮无数据」/`暂无排名走势`；实现明确并在测试断言不崩）。选一个无数据队后不崩且 readout 文本含队名/该队无数据提示。
  3. `it("触屏点击钉住、再点取消；键盘 ←→ Home End Esc 更新读数")`：在图表 wrapper 点击某轮（可用自定义 tooltip 激活或 `handlePinRound(round)` 通过 Recharts onClick mock；测试可直接触发 wrapper 的 `onClick`/自定义按钮？为可测性给组件加 `data-testid="rank-trend-plot"`，并暴露内部 `<LineChart onClick>` 的真实点击模拟困难：可给组件实现 `onClick` 处理函数并让测试调用 wrapper dispatch click；Recharts onClick 通过 mock LineChart 调用 props.onClick({activeLabel: label}) 模拟）。断言点击后出现 `钉住` tooltip/`aria-pressed` 或 readout 更新，第二次同轮点击取消（tooltip 消失/`钉住`文案消失）；键盘：wrapper focus `fireEvent.keyDown(plot,{key:"ArrowLeft"})` 读数切到上一轮、`Home` 第一轮、`End` 最后一轮、`Escape` 清钉住；`ArrowLeft` 到边界不越界；readout `role="status" aria-live="polite"` 存在。
  4. `it("隐藏数据表包含每队每轮名次")`：`getByRole("table")` 或 querySelector `.rank-trend-table` 行数/内容覆盖各队与轮次。
- 修改 `tests/standings.ui.test.tsx`（或新建集成断言在同文件）：在 `StandingsTables` 渲染 fixture（现有 `stage()`/`row()` helper，补 `rankTrend` 字段）后，断言每个积分表后跟 `.rank-trend-card`（两组 fixture 时有 2 张图/空态卡），空 trend 时显示空态文案；无 rankTrend 字段时不报错并显示空态。随后跑测试确认失败（`npm run test -- tests/rankTrend.ui.test.tsx tests/standings.ui.test.tsx`）。

- [ ] **Step 2: 运行测试确认失败**

Run: `./node_modules/.bin/vitest run tests/rankTrend.ui.test.tsx tests/standings.ui.test.tsx`
Expected: FAIL（组件不存在/未渲染图表）。

- [ ] **Step 3: 实现 `src/components/RankTrendChart.tsx` 与 `StandingsTables` 集成 + CSS**

按 Interfaces 完整实现；注意：
- Recharts import 仅从 `"recharts"`，避免深路径导致产物问题；组件默认导出供懒加载/测试使用。
- `rows` 可能是共享对象导致 `useMemo` 依赖变化；用 `rows` 引用 + `model` 稳定即可；`selectedTeamId` 用 `useState<number | null>(null)`，在 `useEffect` 中若 `selectedTeamId` 为 null 或不存于 `model.teams` 则设置默认队 id（`defaultTrendTeam`）；避免每次 render setState 循环。
- 颜色/线条：`teamTrendColor(index)` 返回可读色，背景线 opacity 0.28；选中线 `#0e7a46`? 可用色函数对选中队用固定主色（如 `var(--pitch)`/`#0e7a46`），其它队调色板；CSS 中定义 fallback；不要硬编码 brand hex 多套不一致——用 `#0e7a46`（与 `--pitch` 一致）或 CSS variable value in style; Recharts stroke 需要具体颜色字符串，选 `#0e7a46`。
- Y 轴反转让 rank 1 在顶部；domain `[minRank, maxRank]`；`ticks=rankTickValues(maxRank)`；如果 selectedTeam 的点 rank 超出 extent 已含所有队。
- Tooltip 自定义 content：确保输出包含轮次 label、每队名/名次/积分/净胜，样式 `.rank-trend-tooltip`（背景白、边框、阴影、字号 12px，`max-width` 防溢出）。Recharts Tooltip `wrapperStyle` 不设置导致自动定位溢出；移动端可用 `allowEscapeViewBox={{x:true,y:true}}`? 避免溢出 viewport：设置 `wrapperStyle={{outline:"none", zIndex:10}}`, `offset={12}`, `portal`? Recharts Tooltip portal 可能不需要；CSS tooltip max-width:min(260px, calc(100vw - 32px)); 位置由 Recharts 计算但卡片内溢出隐藏? `.rank-trend-card{overflow:visible}`; `.rank-trend-plot` 不要 overflow hidden，避免裁 tooltip；页面无横向滚动由测试/截图验证。
- `pinnedRound` + `onClick`：Recharts `LineChart onClick={(state) => { const label = state?.activeLabel; const round = model.rounds.find(r => r.label === label)?.round ?? state?.activePayload?.[0]?.payload?.round; if (round != null) setPinnedRound(prev => prev === round ? null : round); }}`；Tooltip `active={pinnedRound != null ? true : undefined}` 非标准？Recharts Tooltip 有 `active` prop（受控显示）可用 `active={pinnedRound !== null}` 与 `payload`/`label` 自定？更稳妥：自定义 tooltip content 始终可用默认 hover；pinned 状态通过 `active` + `payload` 构造自 `model` 对应 round（Recharts Tooltip 接受 `payload` prop? Tooltip props `active`, `payload`, `label`）。若 API 版本差异导致无法传，可改为在卡片内渲染独立 `.rank-trend-pin` tooltip 面板（固定展示 pinnedRound 信息）并同时保留 Recharts Tooltip hover；测试断言该面板即可。选简单可靠实现：**自渲染钉住信息块** `.rank-trend-tooltip`（当 `pinnedRound != null` 或键盘 active 时显示在图表下/覆盖层），Recharts 的 `Tooltip` 传 `content={<ChartTooltip rows=... selectedTeamId=... />}` 处理 hover；这样钉住不依赖 Recharts 内部 Tooltip 控制。Spec「点过某点显示详情的 tooltip、再点一次或按 Esc 收起」通过该 `.rank-trend-tooltip` 元素满足。实现时确保点击图表（`LineChart onClick` / wrapper onClick 捕获）可设置/取消 `pinnedRound`；键盘 share 同状态。测试用 mock 的 LineChart 调用 `props.onClick({activeLabel})` 或 wrapper 点击。若 LineChart onClick 与点具体数据点交互有偏差，可后续截图验收调整，但保留测试与可访问性。
- 文字标签：`<span className="rank-trend-title">排名走势</span>` 或 `<h4>`；卡片内不重复表格组名（表已有 caption）；截图验收时确认层级。

Run: `./node_modules/.bin/vitest run tests/rankTrend.ui.test.tsx tests/standings.ui.test.tsx tests/rankTrend.test.ts`
Expected: PASS（若 Recharts ESM/CJS vitest 兼容问题，检查 vitest 配置 `deps.inline`/`server.deps.inline` 或 mock；不要绕开测试删断言）。

- [ ] **Step 4: 运行 Tour 前端相关与 tsc**

Run: `npm run typecheck && ./node_modules/.bin/vitest run tests/standings.ui.test.tsx tests/rankTrend.ui.test.tsx tests/rankTrend.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/components/RankTrendChart.tsx src/pages/StandingsTab.tsx src/styles.css tests/rankTrend.ui.test.tsx tests/standings.ui.test.tsx
git commit -m "feat(standings-ui): 积分表下方接入 Recharts 排名走势图（方案 A）"
```

---

## Task 7: Club 合约与代理透传 `trend`

**Files:**
- Modify: `src/contract/batch4.ts`
- Modify: `src/worker/routes/clubs.ts`
- Modify: `tests/clubs-detail.test.ts`

**Interfaces:**
- Consumes: Tour `/standings` 响应 `StandingRowDTO.rankTrend`、现有 Club `ClubStanding`/`StandingDto`/`pickStanding`/`loadStanding`。
- Produces：
  - `src/contract/batch4.ts`：
    ```ts
    export interface ClubStandingTrendPoint {
      round: number;
      displayRound: number | null;
      rank: number;
      played: number;
      pts: number;
      goalDiff: number;
    }
    ```
    `ClubStanding` 增 `trend?: ClubStandingTrendPoint[];`（不改 `standing`/`note` 字段）。
  - `src/worker/routes/clubs.ts`：
    - `export function parseClubStandingTrend(raw: unknown): ClubStandingTrendPoint[]`（或路由文件内 helper；导出便于测试）：仅接受数组；每个元素为对象且 `round` 正整数、`rank` 正整数、`played` 非负整数、`pts` 有限数（允许负数）、`goalDiff` 有限数、`displayRound` 为整数或 `null`；不满足丢弃；按 `round` 升序排序/去重（重复 round 保留第一条）并 `Object.freeze`? 不必；返回新对象仅含六字段。
    - `export function pickStanding(body: unknown, teamName: string, tournamentId: number): { standing: StandingDto; trend: ClubStandingTrendPoint[] } | null`
    - `loadStanding(env, clubId)` 命中时返回 `{ standing, note: null, trend } as ClubStanding`（与类型 `{standing,note,trend?}` 结构兼容；未命中/失败返回保持 `{standing:null,note}` 不加 trend 字段或 `trend`? **选择不添加 trend 到未命中/失败分支，保持现有精确断言**；成功且无 rankTrend 时 `trend: []`）。
  - 缓存 `clubs:standing:${id}` 缓存整个对象自动含 trend；无需改 TTL/缓存键。

- [ ] **Step 1: 写失败测试**

在 `tests/clubs-detail.test.ts`（先读现有 OutstandingPayload/fetch stub helpers 以复用）新增：
1. `it("standing 代理把命中行的 rankTrend 转为 trend（合法点过滤、排序、旧响应空数组）")`：扩展 `standingsPayload` 可传入 rows 完整字段（或局部覆盖 B 行的 `rankTrend`）：赛事 8 响应中 team B 的 row 带 `rankTrend: [{round:2,displayRound:null,rank:1,played:2,pts:4,goalDiff:2},{round:1,displayRound:16,rank:2,played:1,pts:1,goalDiff:0},{round:0,displayRound:16,rank:2,played:1,pts:1,goalDiff:0},{round:3,displayRound:1.5,rank:1,played:2,pts:4,goalDiff:2}]`；stub fetch + 调用 `/api/clubs/:id/standing`：断言 `body.standing.standing` 旧字段（position 等）不变、`body.standing.note` 为 null、`body.standing.trend` 为按 round 排序的两个合法点 `[{round:1,displayRound:16,rank:2,played:1,pts:1,goalDiff:0},{round:2,displayRound:null,rank:1,played:2,pts:4,goalDiff:2}]`。再测一行无 `rankTrend` → `trend: []`（而不是缺省/undefined）。
2. `it("未命中/上游失败/未配置行为不变")`：teamName 不命中 → body 精确 `{standing:null,note:...}`（无 `trend` 字段）；stub fetch reject/非 200 → 现有失败 note 保持不变且无 trend；未配置 TOUR_API_BASE → `{standing:null,note:'排名暂不可用'}` 精确。缓存命中测试：连续请求两次，第二次不再 fetch 且 body 含 trend（`vi.stubGlobal('fetch')` call count 1）。
3. `it("pickStanding/parseClubStandingTrend 过滤畸形行与点")`：直接 import 函数，传 null/数组缺失/rankTrend 非数组/点字段类型错（字符串 rank、缺失 played、displayRound 非整数、rank 0、round -1）→ 丢弃对应点/空数组；row 缺失 teamName/rows 非数组 → pickStanding null。

- [ ] **Step 2: 运行确认失败**

Run: `./node_modules/.bin/vitest run tests/clubs-detail.test.ts`
Expected: FAIL（trend 缺失/类型未导出）。

- [ ] **Step 3: 实现合约与解析**

- `batch4.ts` 加类型与字段。
- `clubs.ts` 实现 `parseClubStandingTrend`: `Array.isArray` 校验；循环检查 `typeof p === "object" && p !== null`，用 `const v = p as Record<string, unknown>`；Number 检查用 `typeof v.round === "number" && Number.isInteger(v.round) && v.round > 0`；`rank` 同理正整数；`played` Number.isInteger && >=0；`pts`/`goalDiff` `Number.isFinite`；`displayRound`：`v.displayRound === null || (typeof === "number" && Number.isInteger)` 否则丢弃该点（不要静默改 null）；通过后 push 新对象；按 round 升序、重复 round 先入为主（可用 Map<number, point>，遍历原顺序 `if (!map.has(p.round)) map.set(...)`，最后按 round sort）。`rankTrend` 不存在/非数组 → `[]`。
- `pickStanding`：匹配 row 后返回 `{ standing: {...原字段}, trend: parseClubStandingTrend(row.rankTrend) }`（保持原 position=index+1 及类型校验；`row` 对象类型用 `Record<string, unknown>` 证明字段安全）。`StandingDto` 不变。
- `loadStanding`：`const picked = pickStanding(body, teamName, tournamentId)`；命中返回 `{ standing: picked.standing, note: null, trend: picked.trend }`；未命中保留 `{standing:null, note: ...}`；异常 catch 分支保持原样。`ClubStanding` 返回类型更新。
- 现有测试中任何 `pickStanding` 直接调用/期望旧返回形状的补 `{standing,trend}` 解构；`standingsPayload` 保留默认无 rankTrend 兼容旧断言。

Run: `./node_modules/.bin/vitest run tests/clubs-detail.test.ts`
Expected: PASS（含既有 club standing 全部测试）。

- [ ] **Step 4: 类型检查与提交**

Run: `npm run typecheck`
Expected: PASS（Club 的 typecheck 含 web/worker/tests 配置）。

```bash
git add src/contract/batch4.ts src/worker/routes/clubs.ts tests/clubs-detail.test.ts
git commit -m "feat(club): standing 代理返回 rankTrend 趋势点"
```

---

## Task 8: Club 前端单队趋势图（Recharts）与 ResultsTab 集成

**Files:**
- Modify: `package.json`、`package-lock.json`
- Create: `web/src/lib/clubRankTrend.ts`
- Create: `web/src/pages/club/ClubRankTrend.tsx`
- Modify: `web/src/pages/club/ResultsTab.tsx`、`web/src/styles.css`
- Create: `web/src/lib/clubRankTrend.test.ts`
- Create: `web/src/pages/club/ClubRankTrend.test.tsx`
- Modify: `web/src/pages/ClubDetail.test.tsx`

**Interfaces:**
- Consumes: `ClubStandingTrendPoint`、`ClubStanding`、Recharts ^3.11.3（与 Tour 独立安装，同版本）、`ResultsTab` 的 `standing` prop。
- Produces：
  - `web/src/lib/clubRankTrend.ts`：
    - `export type ClubTrendPoint = { round: number; displayRound: number | null; label: string; rank: number; played: number; pts: number; goalDiff: number }`
    - `export function normalizeClubTrend(points?: ClubStandingTrendPoint[] | null): ClubTrendPoint[]`：与后端相同合法性过滤/排序/round 去重；`label = "第 " + (displayRound ?? round) + " 轮"`；空/非法 → `[]`。
    - `export function clubTrendExtent(points: ClubTrendPoint[]): { minRank: number; maxRank: number }`（空 `{1,1}`）。
  - `web/src/pages/club/ClubRankTrend.tsx`：默认导出 `ClubRankTrend({ trend }: { trend?: ClubStandingTrendPoint[] | null })`：
    - `const points = normalizeClubTrend(trend)`；`points.length === 0` → 渲染占位块（`.club-trend-empty`）文案「暂无排名走势（首轮全部结束后生成）」；否则渲染 `.club-trend-card` 标题「联赛排名走势」+ `<ResponsiveContainer width="100%" height={220}>` `<LineChart data={points} margin=...>`：
      - XAxis `dataKey="label"`；YAxis `reversed domain={[minRank,maxRank]} allowDecimals={false} ticks=1..maxRank`（连续整数）；CartesianGrid vertical false；Line `dataKey="rank"` `type="linear"` `stroke="#0e7a46"` `strokeWidth={2.5}` `dot={{r:3,fill:"#0e7a46"}}` `activeDot={{r:5}}` `isAnimationActive={false}` `connectNulls={false}`；
      - Tooltip 自定义内容：`第 16 轮后：第 N 名 · M 分 · 净胜 +X`（含 played? 可 `· K 场`；按 spec tooltip 含轮次、名次、积分、净胜，队名由标题/上下文给出），触屏/键盘：单队图整图一个 `aria-label` 描述，外包 `.club-trend-card`；为简洁可加 `role="img"` + `aria-label="联赛排名走势：第1轮第2名…"` + 隐藏数据表（spec 要求无障碍表格与键盘读数；单队无选择器，给 wrapper `tabIndex=0` + ←→/Home/End 移动 activeIndex，读区区 `role="status" aria-live="polite"` 默认最后一点，Esc 隐藏/恢复默认? 按 spec：键盘可读，显示简单读数区 `.club-trend-readout`；Recharts Tooltip 支持 keyboard? 我们实现与 Tour 类似但更简单：activeIndex state + readout，图表外 `<div className="club-trend-readout">`，键盘事件更新 activeIndex；隐藏 `<table>` 列轮次/名次/积分/净胜）。
      - no animation。
  - `ResultsTab.tsx`：在联赛排名 `.club-sub` 中 `standing` 非空时，`.club-summary` 之后（或 `.club-sub` 内摘要下方）渲染 `<ClubRankTrend trend={standing.trend} />`；`standing === null` 时仍只显示 note（不渲染图表）；不改变现有 HeroStat/DetailLine/近期战绩结构和文案。需要 `import ClubRankTrend from "./ClubRankTrend"`（路径按现有页面目录结构确认，ResultsTab 在 `web/src/pages/club/ResultsTab.tsx`）。
  - CSS `web/src/styles.css` 在 `.club-sub`/`.club-hero` 附近加 `.club-trend-card`、`.club-trend-title`、`.club-trend-plot`、`.club-trend-readout`、`.club-trend-empty`、`.club-trend-tooltip`、`.club-trend-table` 隐藏样式与移动端调整；颜色用现有 token/`#0e7a46` 主色；`min-width:0`；卡片不设 overflow hidden 以免裁 tooltip；移动端图表高度 200px 左右/容器 padding 合适。

- [ ] **Step 1: 写失败纯函数与组件测试**

- 新建 `web/src/lib/clubRankTrend.test.ts`（Vitest 默认 node 环境即可，纯函数）：`normalizeClubTrend` 过滤/排序/去重/label（displayRound null 用 round：round3→「第 3 轮」，round1 displayRound16→「第 16 轮」；重复 round 先入为主；非法点丢弃；空 undefined/null→[]）；`clubTrendExtent` 正常与空。
- 新建 `web/src/pages/club/ClubRankTrend.test.tsx`（顶部 `// @vitest-environment jsdom`，用 `@testing-library/react`，mock ResizeObserver 与 recharts 的 ResponsiveContainer 如 Task 6 以支持 jsdom）：空/undefined trend → 显示「暂无排名走势（首轮全部结束后生成）」且不崩；有点数据 → 标题「联赛排名走势」、图表容器/svg 渲染、隐藏数据表存在、readout 默认最后一点、键盘 ArrowLeft/Home/End 改读数、触屏/点击?（单队图可点击某点或通过 mock Tooltip 显示；至少测点击 wrapper/line chart 显示 tooltip 文案含「第 16 轮后」与名次/积分/净胜，再点同轮收起或保持；实现同 Tour：pinnedRound state + `.club-trend-tooltip`；确保测试可触发）；单点趋势不崩。
- 修改 `web/src/pages/ClubDetail.test.tsx`：新测 `it("战绩页签显示联赛排名走势，无 trend 显示空态/没有趋势时不崩")`：沿用 `stubApi` standing fixture，给 standing 加 `trend`（2-3 点）→ 切到战绩 tab 后断言标题「联赛排名走势」/readout/表格或点数存在；另一场景 standing 无 `trend` → 显示空态文案；再确认原有 `联赛第 2 名` 等断言仍通过（更新任何因新 DOM 文案重复冲突的 `getByText`；保持旧字段）。
- 跑测试确认失败：`./node_modules/.bin/vitest run web/src/lib/clubRankTrend.test.ts web/src/pages/club/ClubRankTrend.test.tsx web/src/pages/ClubDetail.test.tsx`。

- [ ] **Step 2: 安装 Recharts（Club 根目录）**

Run（Club 实现 worktree 根）：`npm install recharts@^3.11.3`；确认 `package.json`/`package-lock.json` 增依赖，`npm ls recharts` 3.11.x。

- [ ] **Step 3: 实现纯函数、组件与集成**

按 Interfaces 实现；注意 Club 的根 tsconfig 覆盖 `web/src`，组件导入路径与现有 `ResultsTab.tsx` 一致；Recharts 类型导入避免编译问题（`import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip } from "recharts";`）。`ResultsTab` 空 standing 分支保持纯 note；`standing` 类型已是 `ClubStanding | null`，tee `standing.trend` 可选。CSS 变量若 Club 样式无 `--pitch` 用 `#0e7a46`；检查移动端 `@media (max-width: 640px)` 追加样式。

Run: `./node_modules/.bin/vitest run web/src/lib/clubRankTrend.test.ts web/src/pages/club/ClubRankTrend.test.tsx web/src/pages/ClubDetail.test.tsx`
Expected: PASS。

- [ ] **Step 4: Club 类型检查 + 提交**

Run: `npm run typecheck`
Expected: PASS。

```bash
git add package.json package-lock.json web/src/lib/clubRankTrend.ts web/src/pages/club/ClubRankTrend.tsx web/src/pages/club/ResultsTab.tsx web/src/styles.css web/src/lib/clubRankTrend.test.ts web/src/pages/club/ClubRankTrend.test.tsx web/src/pages/ClubDetail.test.tsx
git commit -m "feat(club-ui): 战绩页联赛排名走势图"
```

---

## Task 9: 全量验证、真实浏览器视觉验收与最终检查

**Files:**
- 不改功能文件，除非验收发现 bug（用 TDD 补测试再修，按对应 Task 提交规范）。
- 截图输出到临时目录（例如系统 tmp 或 `.superpowers/`，不提交测试截图/临时文件）。

**Interfaces:**
- Consumes: Tasks 1-8 全部产出。
- Produces: 验证证据（测试输出摘要、构建体积变化、截图路径/结论、待用户执行的上线与回填清单）。

- [ ] **Step 1: Tour 全量验证**

在 Tour 实现 worktree：
Run: `npm run typecheck && npm run test && npm run build`
Expected: 全部 PASS（记录 tests 数量、构建输出行；`vite build` 成功）。注意记录加入 Recharts 前后主 JS gzip 体积变化（从 build 输出前后对比；若超预算/异常大块，检查是否 tree-shake 导入，必要时在最终汇报中如实说明）。

- [ ] **Step 2: Club 全量验证**

在 Club 实现 worktree：
Run: `npm run typecheck && npm run test && npm run build`
Expected: 全部 PASS。

- [ ] **Step 3: 真实浏览器截图验收（1440 与 390）**

启动/使用本地 dev 服务（Tour 前端/Worker 本地，Club 本地 dev；如涉及真实登录/数据用本地管理员 fixture 或临时数据，不要改生产数据；可参考既有 Playwright 视觉脚本/手动浏览器方式）。需截取并检查：
1. Tour 公开积分榜（含已生成快照的赛事/阶段/多组）1440 宽与 390 宽：每组表格下方图卡正常，默认选中积分榜第一队，背景线浅、选中队粗墨绿，Y 轴 1 在顶部，X 轴「第 N 轮」，无横向溢出，卡片布局在 `standings-grid` 中整齐（两列/单列）。
2. 操作验收：切换下拉到第二队，高亮/读数更新；hover 显示 tooltip（轮次/队名/名次/积分/净胜）；触屏模拟点某点钉住、再点取消；键盘 Tab 聚焦图表，←→/Home/End/Esc 更新读数与钉住；检查空态赛事（首轮未完成）显示「暂无排名走势（首轮全部结束后生成）」。若某场景本地数据无法构造，用可控 fixture/测试覆盖并说明；不要跳过 1440/390 截图本身。
3. Tour 管理端积分榜同页签/同 StandingsTables 也显示图表（确认无样式错位）。
4. Club 战绩页签联赛排名卡 1440/390：单队图标题/线/圆点/读数正常；旧 HeroStat/DetailLine 与近期战绩不重叠；无 trend（旧缓存/上游无字段）显示空态；长队名/窄屏不溢出。截图结论记录到最终汇报（路径、viewports、检查点）。

- [ ] **Step 4: 最终 code review & 清理**

- 对照 spec「测试策略 / 验收与上线 / 回归风险」逐条自查：是否所有快照写入入口都清理旧行（检查 `grep -n "buildStandingsFor.*Stmts" worker` 所有调用方是否都覆盖）；`computeStageStandings` 写入后 totals 语义未变；`StandingRowDTO` 其它构造点已保留 rankTrend；Club 只改 worktree 无既有脏文件被带入（`git status` 检查只包含本任务文件）；两个 worktree 无临时文件/调试日志/未跟踪产物；README/docs 无需改（可选在 spec 索引或既有 changelog 按仓库惯例，如无惯例不加）。
- 若发现缺陷：回对应 Task 补失败测试→修复→跑相关与全量→追加 commit。
- 输出最终交付摘要（分支/worktree 路径、各 Task commit、测试计数、构建体积变化、截图结论、未做事项：未 push/部署/版本 bump/线上回填执行，以及上线步骤提示：执行 migration 0052 + 回填脚本 dry-run/commit + 触发 standings 读模型重建）。

---

## Self-Review（计划完稿检查）

- Spec coverage：migration schema/唯一键/索引（Task 1）；连续完整轮次 + 轮空 + h2h 截至该轮（Task 1）；重算同批写快照、淘汰清理、容错幂等（Task 2）；`StandingTrendPointDTO`/`rankTrend` 读模型/公开/管理/overlay 保留（Task 3）；回填 helper/CLI/dry-run、仅写快照、幂等、重建读模型提示（Task 4）；Recharts 依赖/纯函数（Task 5）；Tour 方案 A（多队浅线+选中高亮+下拉+tooltip/触屏钉住/键盘/隐藏表格/Y 反转/X 展示轮次/空态/无动画/CSS 响应式）（Task 6）；Club 代理 trend/契约/过滤/缓存兼容（Task 7）；Club 单队图+ResultsTab 集成+空态/无障碍/Recharts（Task 8）；两端 typecheck/test/build/1440+390 真实浏览器截图/体积记录/清理（Task 9）。版本号与 VERSIONS 按“合并发布阶段”处理，不在实现分支擅自 bump。
- Placeholder scan：计划不含 "TODO/TBD/implement later"；所有测试/实现/命令给出具体位置与断言目标；对不确定的既有 fixture/SQL 表列处标注“以现有代码为准”并要求读现有模式，不是功能占位。
- Type consistency：`StandingTrendPointDTO`/`ClubStandingTrendPoint` 均 `{round, displayRound, rank, played, pts, goalDiff}`；`buildRankSnapshotRows` 输入/输出类型与 Task 2/4 调用一致；`pickStanding` 新返回结构在 Task 7 调用点更新；`TrendTeamInput`/`TrendSeriesPoint` 与组件 consume 一致。
