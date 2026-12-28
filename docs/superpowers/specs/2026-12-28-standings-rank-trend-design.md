# 轮次排名走势图（Tour + Club）— 设计

日期：2026-12-28
状态：待用户确认定稿（用户已选定方案 3：快照表 + 提交/重建时更新；其余细节由我按本文档决定）

## 意图与原因

Tour（赛事系统）的积分榜目前只显示当前名次；Club（俱乐部系统）也只代理当前的名次、积分和胜平负。希望两边都能看到**逐轮的名次变化**，回答「这支球队/这个组从第 1 轮到现在的排名怎么走的」。

用户已确认的方向：

- 排名走势来自比赛赛果回放；历史数据不假设有现成的逐轮快照。
- 采用**方案 3**：新增排名快照表，在完赛/改赛果/扣分/手动重建积分榜时更新；页面只读快照；历史数据可回填；Club 复用 Tour 的排名数据，不重算。
- 赛季末的升班/降班/杯赛正赛资格等标记是后续议题，本图**不做**这些标记。
- 不引入图表库；两边沿用现有站点手写 SVG 的做法与画风。

## 范围

**做**

1. Tour D1 新表 `standing_rank_snapshot`（migration `0052_standing_rank_snapshot.sql`）及快照生成逻辑，随积分榜重算一起写入。
2. Tour `/api/public/tournaments/:id/standings` 与 `/api/admin/tournaments/:id/standings` 返回的每个积分榜行增加可选 `rankTrend`；读模型缓存同步包含（无需新接口/新 `ReadModelKind`）。
3. Tour 积分榜组件 `StandingsTables`（公开赛事页与管理端积分榜共用）在每个小组积分榜下方展示「轮次排名走势」图。
4. Club 代理接口 `GET /clubs/:id/standing` 在原有当前名次基础上附带该队的 `trend`；Club 详情「战绩」页签的联赛排名区展示单队排名走势。
5. 历史赛事回填脚本（dry-run 默认，可 `--remote --commit`），以及回填后读模型重建/上线步骤说明。

**不做**

- 淘汰赛、资格赛阶段（standings 本身只针对 `group` / `round_robin` 阶段）；不做淘汰赛对阵图或资格赛排名走势。
- 不做升班/降班/杯赛资格等事件标记；不做积分榜以外的走势图（榜单、射手榜、单场）。
- 不改变任何排名规则（同分链、相互战绩、带入积分、扣分等全部沿用现有实现）。
- 不改积分榜表格列、分享卡绘制（`StandingsShareButton`/分享预设）与现有当前名次接口字段。
- 不新增独立走势图 API；不新增图表依赖；不做跨赛季排名（不同赛季/不同阶段之间不拼接）。

## 已定决策

- **快照粒度**：按「阶段 + 小组 + 阶段内轮次」保存全部球队的名次；只给已完整结束的轮次写快照，不做轮次进行中的临时点。
- **快照语义**：轮次结束后的最终名次。`match.round` 是阶段内轮次（1..N），与 `stage_round_window` 的展示轮次可能不同（如次级联赛决赛阶段 stage_round 1..6 对应 display_round 15..20）；API 同时给出 `round` 与 `displayRound`，UI 优先用 `displayRound` 显示。
- **写入时机**：不单独搞定时任务。凡是重算 `standing` 的路径（完赛结算、赛果修正、改分/扣分、手动重建、级联重算）都同时重写快照；与积分榜写入同一次提交。
- **读取方式**：快照只被 `readStageStandings` 读一次并挂到行上；公开端读模型和 club 代理都通过现有 standings 响应自然获得。
- **必要的轮次前缀**：从最小轮次开始按顺序检查，遇到第一轮「有场次不是 `finished`」就停止；只输出此前连续完整轮次的快照，不输出跨过未完成轮次的后续轮次。
- **历史回填**：用同一套快照纯计算逻辑从 `match` 已完赛记录回放生成；旧赛事没有快照不影响新逻辑，上线后一次性回填。
- **图表风格**：Tour 每组一张「多队背景线 + 当前选中队高亮」的图，球队可切换；Club 只画本队单线。都要求桌面/390px 手机可用、可键盘操作、无横向溢出。

## 数据模型

新增 `migrations/0052_standing_rank_snapshot.sql`：

```sql
CREATE TABLE standing_rank_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL,
  stage_id INTEGER NOT NULL,
  group_key INTEGER NOT NULL DEFAULT 0,  -- 0 = round_robin/无小组；group 阶段写 group_id
  stage_round INTEGER NOT NULL,          -- match.round（阶段内轮次）
  entry_id INTEGER NOT NULL,
  team_id INTEGER NOT NULL,
  rank INTEGER NOT NULL,                 -- 1 = 榜首
  played INTEGER NOT NULL,
  won INTEGER NOT NULL,
  drawn INTEGER NOT NULL,
  lost INTEGER NOT NULL,
  goals_for INTEGER NOT NULL,
  goals_against INTEGER NOT NULL,
  pts INTEGER NOT NULL,
  points_deducted INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tournament_id, stage_id, group_key, stage_round, entry_id)
);

CREATE INDEX idx_standing_rank_snapshot_tournament
  ON standing_rank_snapshot (tournament_id, stage_id, stage_round);
```

说明：

- 每个阶段、每个小组、每个完整轮次保存**该组全部球队**的快照（本轮轮空的球队也保留，名次不变）。
- `group_key=0` 代表无分组（`standing.group_id` 为 null 的 round_robin 阶段）；真实 group id 为正整数，不会冲突。
- 不存阶段/小组/球队名称、不存 `display_round`：名称读 `entry`/`team` 当前值，展示轮次读 `stage_round_window`，避免改名/调整展示轮次后图上的标签过期。
- 字段与 `standing` 当前行同口径（含扣分与带入后的 `pts`）；`goalsAgainst` 一并保存便于 tooltip 以后扩展，本版 tooltip 至少使用 rank/played/pts/净胜球。
- 迁移只有新表/索引，无数据迁移；D1 表小（如 16 队 × 22 轮 ≈ 352 行/阶段）。

## 快照生成与生命周期

### 纯计算（唯一口径）

在 `worker/lib/standings.ts` 内抽出/复用同一套积分与排序计算，避免第二套排名规则：

- 复用 `computeStageStandings` 的得分规则（胜 3 平 1、点球决胜 2/1、双弃权、walkover、`applyCarry` 带入、`readStageDeducts` 扣分）和 `sortStandRows` 的同分链（含按「截至该轮的已完赛相互战绩」重排）。
- 快照计算需要的输入：阶段（kind/分组）、球队/entry 集、该阶段所有场次的 `round/status` 与已完赛场次的比分、带入、扣分、同分链。
- 轮次完整性：
  1. 取该阶段出现过的 `round` 升序序列；
  2. 逐轮检查：若该轮存在任何 `status != 'finished'` 的场次，立即停止；
  3. 对该轮之前的每个完整轮次 `r`：以 `round <= r` 的已完赛场次累计统计 + 带入 + 扣分 → 调用同一排序函数 → 写该组所有 entry 的排名行。
- 淘汰赛/资格赛阶段不产生快照；重新计算时清掉这些阶段的旧快照（避免阶段从积分制改为淘汰赛后残留）。
- 支持双回合/同轮多场：同一 `round` 的所有场次都 finished 后只生成一次该轮快照。

### 写入路径

- 改造 `computeStageStandings`（`worker/lib/standings.ts`）：
  - 读取/保留该阶段所有场次的轮次与状态（不只已完赛），并保留已完赛场次的 `round`；
  - 在返回的 `stmts` 里先 `DELETE FROM standing_rank_snapshot WHERE tournament_id = ? AND stage_id = ?`，再插入本阶段各完整轮次的快照行（每个阶段一条删除语句；插入可用一条/若干条按 D1 参数上限拆分的多行 INSERT，或 json_each，实现时保持语句数少）；
  - 这样它与 `DELETE FROM standing` + `INSERT INTO standing` 处于同一批 statements，和积分榜同批提交；`buildStandingsForStagesStmts` / `buildStandingsForOneStageStmts` / `buildStandingsChainStmts` 的全部调用方自动覆盖：
    - 完赛结算 `finish-job-runner` 的 `phaseStandings` / `phaseRestat` / `phaseScoring` 后续重算；
    - 管理端手动「重建积分榜」；
    - 赛果修正、扣分/带入变更后的级联重算；
    - `rebuild-guard` 触发的 follow-up 步骤。
- 不需要改 `compute.ts` 的 rebuild 路由或 `ReadModelKind`：`buildStandingsBody` 读 `readStageStandings`，自然读到刚更新的快照；读模型 `standings` 缓存体里自然带上 `rankTrend`。
- 无 COMPUTE 的本地/测试路径同样直接调 `readStageStandings`，读到的也是同一张表的数据。
- 幂等：同一赛事/阶段重复重算先删后插，结果只取决于当前赛果与规则。
- 性能：单阶段计算量 = 轮次数 × 排序场次数（最多几十轮、几支到十几支球队），纯 JS 计算，无逐队查询；额外的数据库语句仅每阶段 1 条 DELETE + 若干 INSERT，不增加逐轮 SELECT。

### 回填与读模型刷新

新增 `scripts/backfill-standing-rank-snapshots.ts`（沿用 `scripts/lib/d1.ts` 的 `queryD1`/`applySqlFile` 约定）：

- 默认 dry-run：列出会处理的赛事/阶段/完整轮次数与预计行数，不写库；`--remote --commit` 才执行。
- 可选参数按赛季/赛事 id 过滤；调用与 worker 相同的快照纯计算（不复制规则）。
- 回填只写 `standing_rank_snapshot`；完成后还需要让既有 `public_read_model kind='standings'` 缓存重建（否则公开接口仍返回旧缓存体，除非缓存过期）。上线步骤里列出：部署迁移/worker → 回填 → 对赛季内赛事触发 standings 读模型重建（现有 `rebuild=standings&tid=` / 管理端重建入口）→ 预热/验证。
- 回滚：新增表和可选字段是向后兼容的；代码回滚后多余表无害，无需 drop table。

## 接口与类型

### Tour（`shared/types.ts`）

```ts
export type StandingTrendPointDTO = {
  round: number;                 // 阶段内轮次
  displayRound: number | null;   // stage_round_window 的展示轮次；无映射为 null
  rank: number;
  played: number;
  pts: number;
  goalDiff: number;              // goalsFor - goalsAgainst
};

export type StandingRowDTO = {
  // ...现有字段不变
  /** 各完整轮次结束后的排名快照；旧响应/无数据时缺省或为空数组 */
  rankTrend?: StandingTrendPointDTO[];
};
```

- `readStageStandings(db, tournamentId)`：
  - 新增一条批量查询读取该赛事全部快照行（`ORDER BY stage_id, group_key, stage_round`），按 entry_id 挂到对应 `StandingRowDTO.rankTrend`；
  - `displayRound` 用 `stage_round_window`（关联 `round_window` 的 `season_id`）按 `(stage_id, stage_round)` 取 `MAX(display_round)`，与现有轮次展示口径一致；无映射填 `null`；
  - 没有快照的行返回 `rankTrend: []`（字段存在但空数组）。
- `/api/public/tournaments/:id/standings`（读模型 / 无 COMPUTE 现算两路）与 `/api/admin/tournaments/:id/standings` 都直接走 `readStageStandings`，响应形状只在行上多了 `rankTrend`；`rankZones` / `tiebreakers` / `carry` / `nextOpponent` overlay 不变，不加新路由。
- 公开读模型：`kind='standings'` 的 body 现在包含 `rankTrend`；已存在的缓存会在正常重建/预热后带上，不新增 kind。

### Club（`whl-club-operations-platform`）

`src/contract/batch4.ts` 的 `ClubStanding`（响应）：

```ts
export type ClubStandingTrendPoint = {
  round: number;
  displayRound: number | null;
  rank: number;
  played: number;
  pts: number;
  goalDiff: number;
};

// 现有 {
//   standing: { tournamentId, stageName, groupName, position, played, won, drawn, lost, goalsFor, goalsAgainst, pts, pointsDeducted } | null;
//   note: string | null;
// }
// 新增（可选，旧 tour/旧缓存时缺省按 [] 处理）：
trend?: ClubStandingTrendPoint[];
```

- `src/worker/routes/clubs.ts` 的 `loadStanding` / `pickStanding`：
  - `pickStanding` 在命中行时同时取出 `row.rankTrend`，过滤/拷贝成 `trend`（`round, displayRound, rank, played, pts, goalDiff`），保留现有 `standing` 当前值（`position` 口径不变；现有 `row.rank` 已有值时仍以当前行的展示字段为准，避免顺手改变 old 行为）；
  - 未命中/无 `TOUR_API_BASE`/请求失败时保留现有 `note` 与 `standing:null`，`trend` 返回 `[]`（或不返回，前端按 `?? []` 处理）；
  - 缓存键不变（`clubs:standing:<id>`，300s TTL），缓存 JSON 自然包含 `trend`；`pickStanding` 若原先是纯函数，入参/返回同步扩展并补单元测试。
- Club 前端 `web/src/lib/queries.ts` 的 `useClubStanding` 类型跟随 `ClubStanding`；`ResultsTab` 读取 `standing` 与 `trend`。

## UI 设计

### Tour：`StandingsTables` 每组下方「轮次排名走势」

组件与位置：

- 新增 `src/components/RankTrendChart.tsx`（Tour 前端，手写 SVG，无新依赖）。
- `src/pages/StandingsTab.tsx` 的 `StandingsTables`：在每个 `RankZoneTable` 下方渲染 `<RankTrendChart rows={group.rows} />`（同一组件同时服务公开赛事页 `PublicTournament.tsx` 与管理端积分榜）。
- 若该组所有行 `rankTrend` 都为空：显示一行 muted 占位「暂无排名走势（首轮全部结束后生成）」（不加空图）；完成过至少一轮时渲染图。
- 不改 `StandingsTables` 的入参接口，不增加额外请求；数据随 standings 一起来。

图表设计：

- 卡片头：标题「轮次排名走势」，副标题说明（如「名次越靠上越好 · 浅色线为其他球队」），右侧/下方一个球队下拉 `<select aria-label="查看球队排名走势">`（选项：该组全部球队，按当前名次顺序）；默认选中当前第 1 名，切换后立即高亮对应球队。
- 坐标系：
  - X 轴 = 该组有快照的轮次（取并集，按 `round` 升序），标签使用 `displayRound ?? round`，写作「第 N 轮」；轮次数多时自动抽样显示首尾与中间若干标签避免重叠；一个点落在对应轮次位置。
  - Y 轴 = 名次，**1 在顶部**、该组球队数在底部（`yMax = rows.length`）；横向浅网格线 + 整数名次刻度；球队多时刻度可隔行省略（1 与最后一名必显）。
  - 绘图容器用 `ResizeObserver` 读取真实像素宽度后按实际像素坐标绘制（高度约 220–260px），**不要**用固定大 viewBox 整体缩放导致 390px 下文字小于 12px；手机上没有横向滚动。
- 线条：
  - 该组所有有数据的球队画细浅色参考折线（中性灰/墨色，保证可见但不抢视线，颜色不用来区分球队）；
  - 当前选中球队画高对比粗主线（品牌绿 `--pitch`）与每个轮次圆点（白描边）；切换球队只换高亮，不重排数据；
  - 点与线都有 `vector-effect: non-scaling-stroke`（若用 viewBox 方案）或直接像素坐标。
- 交互与无障碍：
  - 桌面鼠标移动到绘图区：按最近的轮次吸附竖线 + 显示 HTML tooltip（`第 N 轮`、`第 X 名`、`Y 分`、`净胜 +Z`、`已赛 W 场`）；移出隐藏。
  - 触屏：点按高亮线上圆点或绘图区吸附并钉住 tooltip，点其他位置取消；tooltip 在卡片内定位不溢出。
  - 键盘：图表容器 `tabIndex=0`，左右方向键在各轮次间移动、Home/End 到首尾轮、Esc 清除；tab 顺序上球队下拉在前；图表有动态 `aria-label` 摘要（如「球队 X 的排名走势：第 1 轮第 3 名，…，最后第 1 名」），轮次读数变化通过 `aria-live="polite"` 文本播报；另提供视觉隐藏的数据表（轮次 / 名次 / 积分 / 净胜）作为等价替代。
  - 颜色不是唯一信息：tooltip/读数提供数字，轴标签与图例说明；主/背景对比满足图形 3:1。
- 空/边界：只有 1 个轮次快照时画单点 + 提示线（不画无意义折线，仍可 tooltip）；球队中途无数据点（理论不会出现，快照为每组全队）跳过缺失点并在图例/摘要显示最后有效轮次；两队同分同名次时按现有 rank 排序列出。
- 样式使用现有 Tour tokens（`--pitch` / `--ink` / `--muted` / `--border` / `--card` / 字体），类名用 `rank-trend-*` 前缀，放到 `src/styles.css` 积分榜样式附近；390px 布局下按钮/下拉与图不溢出。管理端与公开页共用样式。

### Club：战绩页签联赛排名区单队走势

- 位置：`web/src/pages/club/ResultsTab.tsx`「联赛排名」卡内，现有名次 HeroStat / 胜平负 / 进失球摘要下方新增「轮次排名走势」卡片（`ClubRankTrend` 组件，手写 SVG，无新依赖）；没有 `standing` 时保持现状不渲染。
- 图表：单队折线（俱乐部主色/现有 accent token），Y 轴名次 1 在顶部、范围到 `max(当前名次, trend 各点最高名次)`（至少 2 档以显示斜率），X 轴轮次标签 `displayRound ?? round`；圆点 + 鼠标/触摸/键盘读数 tooltip 与 Tour 同结构（轮次、名次、积分、净胜、已赛）；`aria-label` 摘要 + 视觉隐藏数据表；390px 不溢出、字号 ≥12px。
- 空态：有 `standing` 但 `trend` 为空/缺省 → 卡片内一行说明「暂无排名走势（首轮全部结束后生成）」，不画空图，不影响现有摘要和战绩列表。
- 一处旧的「联赛排名」卡片不重做其它部分（hero 字段、扣分说明、近期战绩保持原样）。

## 测试与验收

**worker / Tour（vitest + 本地 D1）**

1. 快照纯函数/集成：
   - round_robin、group（多组）阶段：逐轮快照行数、rank 正确，最后一轮 rank 与 `standing` 当前 rank 一致；
   - 未完赛/进行中轮次阻断：该轮及之后轮次不产生快照，之前完整轮次保留；
   - 积分规则覆盖：胜平负、点球决胜（2/1）、双弃权、walkover、带入（carry）、扣分；同分时链（gd/gf/h2h）在中间轮次与最终一致；
   - 再算幂等、赛果修正后旧快照被替换（变短的完整轮次前缀会删掉多余轮次）；淘汰赛/资格赛无快照、转 kind 后旧快照清除；
   - 阶段内 `round` 与 `stage_round_window.display_round` 映射（无映射为 null）。
2. `readStageStandings` / API：
   - `/api/public/tournaments/:id/standings`、`/api/admin/tournaments/:id/standings` 每行带 `rankTrend`（顺序按 round 升序，空数据为 `[]`），displayRound 正确；
   - 读模型缓存体包含 `rankTrend`（rebuild standings 后读出），无 COMPUTE 现算一致；
   - 未新增路由/不影响 rankZones、tiebreakers、nextOpponent。
3. 回填脚本：dry-run 不写库、commit 生成与在线计算一致的快照（本地 D1 fixture 测试或单测纯 helper）。

**Tour UI**

- `StandingsTables` renders：每组有趋势时出现「轮次排名走势」，球队下拉可切换高亮（断言 polyline/aria-label/tooltip 数据变化）；无数据占位；多个组各一张图；公开页与管理端都能渲染。
- 交互：键盘左右/Home/End 切换读数、触屏/鼠标 tooltip（可在 jsdom 模拟事件）；空/单轮/多队边界；显示轮次映射标签（次级 15–20 显示第 15 轮等）。
- 视觉验收（必须）：真实浏览器 + 真实/本地 API 截图桌面 1440 与手机 390，检查公开赛事积分榜 + 管理端积分榜：图中文字 ≥12px、无横向滚动、tooltip 不溢出、主/背景线可区分、长队名/多队刻度不重叠；截图附汇报。

**Club**

- worker 单测/routes：`pickStanding` 返回 `trend`（有 rankTrend、无则 []）、当前 `standing` 字段与旧行为一致；缓存响应含 trend；旧 tour 响应缺字段仍可用（trend 空）。
- web：`ResultsTab` 有趋势时渲染走势图（单线 + 读数），缺趋势/空数组空态；现有「战绩页签」断言不回归；390px 无溢出。测试补充 fixture（`ClubDetail.test.tsx` 的 `stubApi` standing 加 trend）。
- 视觉验收：Club 详情「战绩」桌面 1440 与手机 390 真实截图检查（字号、tooltip、无溢出）。

**回归**

- `npm run typecheck`、相关 vitest、全量 vitest、`npm run build`（Tour）；Club 按项目脚本 `tsc`/`vitest`/`build`。提交前 review；push/部署等明确指令。

## 上线与回滚

1. Tour：应用 migration `0052`（本地/远程）→ 部署 worker 与前端 → 运行 `scripts/backfill-standing-rank-snapshots.ts --remote`（先 dry-run 核对）→ 触发 standings 读模型重建/预热（现有 `rebuild=standings&tid=<id>` 或管理端重建入口）→ 抽查公开接口 `rankTrend` 与页面。
2. Club：确认 Tour 线上 `/standings` 已带 `rankTrend` 后部署 club worker + web（`TOUR_API_BASE` 指向同源）；旧缓存 5 分钟内自然失效，必要时手动清缓存。
3. 回滚：Tour 回滚 worker/前端后可选保留新表；Club 回滚代码后旧 `ClubStanding` 无 `trend` 正常；无破坏性数据迁移。
4. 版本号与 VERSIONS.md 按仓库发布惯例在实现阶段处理。
