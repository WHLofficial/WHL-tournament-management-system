# 轮次排名走势图（Tour + Club）— 设计

日期：2026-12-28
状态：已确认（方案 3 快照表 + 提交/重建时更新；Tour 图表落点为数据页签 + 我的球队右栏，2026-12-28 用户确认；视觉方案 A「多队背景线 + 选中队高亮」；图表库采用 Recharts）

## 意图与原因

Tour（赛事系统）的积分榜目前只显示当前名次；Club（俱乐部系统）也只代理当前的名次、积分和胜平负。希望两边都能看到**逐轮的名次变化**，回答「这支球队/这个组从第 1 轮到现在的排名怎么走的」。

用户已确认的方向：

- 排名走势来自比赛赛果回放；历史数据不假设有现成的逐轮快照。
- 采用**方案 3**：新增排名快照表，在完赛/改赛果/扣分/手动重建积分榜时更新；页面只读快照；历史数据可回填；Club 复用 Tour 的排名数据，不重算。
- 赛季末的升班/降班/杯赛正赛资格等标记是后续议题，本图**不做**这些标记。
- 图表实现采用 **Recharts**：两边都在各自 `package.json` 新增 `recharts`（^3.11.3，React 19 兼容）并更新 lockfile；不引入其它图表库，不再手写 SVG 折线图。

## 范围

**做**

1. Tour D1 新表 `standing_rank_snapshot`（migration `0052_standing_rank_snapshot.sql`）及快照生成逻辑，随积分榜重算一起写入。
2. Tour `/api/public/tournaments/:id/standings` 与 `/api/admin/tournaments/:id/standings` 返回的每个积分榜行增加可选 `rankTrend`；读模型缓存同步包含（无需新接口/新 `ReadModelKind`）。
3. Tour 数据页签组件 `StatsDashboard`（公开 `/t/:id?tab=stats` 与管理端赛事管理「数据」tab 共用）展示「排名走势」多队图（方案 A，带阶段/小组与球队下拉）；「我的球队」页 `/my-team` 右栏「赛季状态」卡下方展示本队单队走势图。
4. Tour `/api/coach/me/season` 的 `season.summary` 附带 `rankTrend`（复用 `readStageStandings` 已挂的快照，不新增接口），供 `/my-team` 右栏单队图使用。
5. Club 代理接口 `GET /clubs/:id/standing` 在原有当前名次基础上附带该队的 `trend`；Club 详情「战绩」页签的联赛排名区展示单队排名走势。
6. 历史赛事回填脚本（dry-run 默认，远程写入用 `--remote --commit --yes`，按赛事可通过 `--tournament <id>` 过滤），以及回填后读模型重建/上线步骤说明。
7. Tour 与 Club 各新增 `recharts`（^3.11.3）依赖并更新 lockfile；两端图表组件用 Recharts 的 `LineChart` 实现。

**不做**

- 淘汰赛、资格赛阶段（standings 本身只针对 `group` / `round_robin` 阶段）；不做淘汰赛对阵图或资格赛排名走势。
- 不做升班/降班/杯赛资格等事件标记；不在积分榜表格下方、榜单/射手榜/单场里添加走势图；不新增独立页面或路由。
- 不改变任何排名规则（同分链、相互战绩、带入积分、扣分等全部沿用现有实现）。
- 不改积分榜表格列、分享卡绘制（`StandingsShareButton`/分享预设）与现有当前名次接口字段；`StandingsTables` 组件保持原样。
- 不新增独立走势图 API；不引入 Recharts 之外的图表库或图表封装库；不做跨赛季排名（不同赛季/不同阶段之间不拼接）。

## 已定决策

- **快照粒度**：按「阶段 + 小组 + 阶段内轮次」保存全部球队的名次；只给已完整结束的轮次写快照，不做轮次进行中的临时点。
- **快照语义**：轮次结束后的最终名次。`match.round` 是阶段内轮次（1..N），与 `stage_round_window` 的展示轮次可能不同（如次级联赛决赛阶段 stage_round 1..6 对应 display_round 15..20）；API 同时给出 `round` 与 `displayRound`，UI 优先用 `displayRound` 显示。
- **写入时机**：不单独搞定时任务。凡是重算 `standing` 的路径（完赛结算、赛果修正、改分/扣分、手动重建、级联重算）都同时重写快照；与积分榜写入同一次提交。
- **读取方式**：快照只被 `readStageStandings` 读一次并挂到行上；公开端读模型和 club 代理都通过现有 standings 响应自然获得。
- **必要的轮次前缀**：从最小轮次开始按顺序检查，遇到第一轮「有场次不是 `finished`」就停止；只输出此前连续完整轮次的快照，不输出跨过未完成轮次的后续轮次。
- **历史回填**：用同一套快照纯计算逻辑从 `match` 已完赛记录回放生成；旧赛事没有快照不影响新逻辑，上线后一次性回填。
- **Tour 展示位置（用户 2026-12-28 确认）**：只在「数据」页签（`StatsDashboard`，公开与管理端共用）与 `/my-team` 右栏（`SeasonRail`）展示；积分榜表格下方不展示、不修改 `StandingsTables`。数据页签展示多队方案 A（阶段/小组 + 球队下拉）；MyTeam 右栏只画本队单线。
- **图表风格（已确认方案 A）**：数据页签每组一张「多队浅色背景参考线 + 当前选中队高亮主线」的图，右侧/下方下拉切换球队（2026-12-28 visual companion 确认）；Club 与 MyTeam 只画本队单线。都要求桌面/390px 手机可用、可键盘操作、无横向溢出。
- **图表实现**：两端都用 Recharts 3.x 的 `ResponsiveContainer` + `LineChart` + `Line` + `XAxis`/`YAxis` + `CartesianGrid` + 自定义 `Tooltip` content；不封装额外通用图表框架。Recharts 不提供的钉住/键盘读数由卡片内自有状态和读数区实现，不依赖其内部 DOM。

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

- 默认 dry-run：列出会处理的赛事/阶段/完整轮次数与预计行数，不写库；本地库用 `npx vite-node scripts/backfill-standing-rank-snapshots.ts`，远程先 `--remote` dry-run 核对，写入需同时带 `--commit --yes`（`--remote --commit --yes`）。脚本依赖 worker TS 模块，直接 `node` 运行会因无扩展名 `shared/types` 导入失败，必须经 `vite-node`（已加入 devDependencies）。
- 可选参数 `--tournament <id>` 按赛事过滤（生产回填建议按赛事分批 commit）；调用与 worker 相同的快照纯计算（不复制规则）。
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
- `CoachMeSeasonResp`（`/api/coach/me/season`）的 `season.summary` 新增 `rankTrend: StandingTrendPointDTO[]`：`buildMeSeason` 已经调用 `readStageStandings` 并定位 `standingRow`，直接附上 `standingRow?.rankTrend ?? []`；无积分榜行（淘汰赛/未开赛）为 `[]`。不新增接口/不额外查询。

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

### Tour：数据页签 `StatsDashboard` + 我的球队右栏 `SeasonRail`

组件与位置：

- 依赖：Tour 根 `package.json` 新增 `recharts@^3.11.3`（React 19 peer 兼容，安装后更新 lockfile）。
- 新增 `src/components/RankTrendChart.tsx`（Tour 前端，用 Recharts 实现）；纯数据整形放在 `src/lib/rankTrend.ts`（不入库、不含 React）：输入 `rows: TrendTeamInput[]` 输出 Recharts 用的扁平 data 行 `{ round, label, t_<teamId>: rank|null }` 与 `series` 元数据（按当前名次排序，选中队置末便于画在最上层）、`rounds` 标签表。
  - 组件 props：`rows: TrendTeamInput[]`、`mode?: "multi" | "single"`（默认 `"multi"`）、`title?: string`（默认「排名走势」）、`height?: number`（默认 multi 236 / single 180）、`className?: string`。
  - `TrendTeamInput = { teamId: number; teamName: string; teamLogoUrl?: string | null; rankTrend?: StandingTrendPointDTO[] }`，与 `StandingRowDTO` 结构兼容（数据页签可直接传 `group.rows`；MyTeam 右栏构造单元素数组）。
  - `mode="single"`：无球队下拉、无背景灰线，仅画本队墨绿主线，卡片更紧凑，其余坐标/tooltip/钉住/键盘/隐藏表/空态与 multi 相同。
- 数据页签（`src/components/StatsDashboard.tsx`，公开 `/t/:id?tab=stats` 与管理端赛事管理「数据」tab 共用）：
  - 独立请求 `GET ${base}/tournaments/${tid}/standings`（public 走 `withReadModelRetry`；admin 直取），与 `/stats` 请求互不阻塞；loading 显示「加载中…」，失败显示「排名走势暂不可用」，不影响其它统计区块。
  - 在「概览」区块后新增 `<h3>排名走势</h3>` 区块。把 `standings: StageStandingDTO[]` 扁平为阶段×小组选项（key `${stageId}:${groupId ?? 0}`，label 为阶段名 + 多组时「 · 组名」）；仅一个选项时不渲染选择器，多个时渲染 `<select aria-label="选择阶段或小组">`；默认选第一个含非空有效 `rankTrend` 的选项（都空则第一个）。
  - 选中项渲染 `<RankTrendChart rows={selectedGroup.rows} />`；无 standings 分组/所有组无有效趋势时显示 muted 占位「暂无排名走势（首轮全部结束后生成）」，不画空图。
  - 不修改 `StandingsTables` / `StandingsTab.tsx` / 积分榜页签。
- 我的球队页（`/my-team`）右栏 `src/pages/myteam/SeasonRail.tsx`：
  - 仅当 `season && !seasonErr && season.summary.rank != null` 时，在「赛季状态」卡与「最近五场」卡之间新增 `<RankTrendChart className="mt-rank-trend" rows={[{ teamId: season.team.id, teamName: season.team.name, teamLogoUrl: season.team.logoUrl, rankTrend: season.summary.rankTrend }]} mode="single" title="排名走势" height={176} />`；淘汰赛/无排名/加载失败不渲染该卡。
  - 有 ranking 但 `rankTrend` 为空时卡内显示空态「暂无排名走势（首轮全部结束后生成）」。右栏 320px 宽，卡片不横向溢出；移动端右栏折为整行时同样适用。
  - 数据来自 `/api/coach/me/season` 的 `season.summary.rankTrend`，不新增请求。

图表设计（Recharts，multi 为视觉方案 A；single 复用同一组件与交互）：

- 卡片头：标题 `title`（默认「排名走势」），multi 模式副标题说明（如「名次越靠上越好 · 浅色线为其他球队」）+ 右侧/下方一个球队下拉 `<select aria-label="查看球队排名走势">`（选项：该组全部球队，按当前名次顺序）；默认选中当前第 1 名（或首个有趋势的队），切换后立即高亮对应球队。single 模式只显示标题。
- 数据/坐标：
  - X 轴：Recharts `XAxis`，`dataKey="round"`（该组所有快照轮次并集，按 `round` 升序），每个点按轮次类别等距排列；`tickFormatter` 把 `round` 显示为 `displayRound ?? round` 的「第 N 轮」，用 `minTickGap`/`interval` 控制轮次多时只显示首尾+中间抽样标签，避免 390px 重叠。
  - Y 轴：Recharts `YAxis`，`reversed` + `domain={[1, teamCount]}`，`allowDecimals={false}`，整数名次刻度（1 顶部、球队数底部）；球队多时段用 `ticks` 只保留 1、最后一名与中间隔行刻度；`width` 约 28–32px。
  - `LineChart data={data}` 外包 `<ResponsiveContainer width="100%" height={height}>`（multi 默认 236、single 默认 180；MyTeam 传 176），父容器 `min-width: 0; width: 100%`；由 Recharts 按实际像素布局，轴/刻度字号 ≥12px，390px 与 320px 右栏无横向滚动。
- 线条与视觉：
  - 背景队（仅 multi 模式）：每队一条 Recharts `<Line type="monotone" dataKey="t_<teamId>" ... />`，`stroke="var(--muted)"`（中性灰/墨色）、`strokeWidth={1.25}`、`strokeOpacity={0.35}`、`dot={false}`、`activeDot={false}`、`connectNulls={false}`；背景线颜色不用来区分球队。single 模式不画背景队。
  - 选中队：同一份数据上追加一条 `Line` 并置于最后，`stroke="var(--pitch)"`、`strokeWidth={2.25}`、`dot={{ r: 3.5, strokeWidth: 2, stroke: "var(--card)", fill: "var(--pitch)" }}`、`activeDot={{ r: 5 }}`；切换球队只换高亮，不重排数据/坐标。
  - 全部 `Line` 设 `isAnimationActive={false}`（截图/测试结果确定，也避免动效可访问性问题）；`LineChart margin={{ top: 8, right: 12, bottom: 4, left: 0 }}`；`CartesianGrid vertical={false} stroke="var(--border)" strokeOpacity={0.6}`。
- 交互与 tooltip：
  - 桌面鼠标悬停：Recharts `Tooltip`（`trigger="hover"`，`cursor={{ stroke: "var(--border)" }}`）+ 自定义 `content`；按 Recharts 吸附的最近轮次只显示**选中队**的一项：`第 N 轮`、`第 X 名`、`Y 分`、`净胜 +Z`、`已赛 W 场`（从该轮 `payload` 中按选中队 `dataKey` 取值）；`wrapperStyle` 限制在卡片内（`maxWidth: "100%"`、不溢出、不遮挡下拉）。
  - 触屏：点按图表用 `LineChart onClick` 状态里的活动轮次（或点最近点）钉住该轮，再次点同轮/点空白取消；钉住内容用卡片内固定读数区展示（不依赖 Recharts tooltip 的 hover 生命周期），触屏无悬停也可读。
  - 键盘：图表容器 `role="group"`、`tabIndex=0`（下拉在前，tab 顺序自然）；←/→ 逐轮移动、Home/End 到首尾轮、Esc 清除；当前读数渲染在卡片内 `<div className="rank-trend-readout" role="status" aria-live="polite">`（第 N 轮、第 X 名、Y 分、净胜、已赛），并用受控的 `<ReferenceLine x={当前轮次} stroke="var(--pitch)" strokeOpacity={0.35} />`（Recharts）标记；悬停与钉住/键盘读数二选一优先显示，不叠加。
  - 动态 `aria-label` 摘要（如「球队 X 的排名走势：第 1 轮第 3 名，…，最后第 1 名」）；另提供视觉隐藏的数据表（轮次 / 名次 / 积分 / 净胜）作为等价替代。
  - 颜色不是唯一信息：multi 模式下拉选中队名、tooltip/读数提供数字、轴标签与说明；主/背景线对比满足图形 3:1。selected/background 高亮在灰阶下仍有粗细差异。
- 空/边界：只有 1 个轮次快照时 Recharts 线不连段，选中队仍显示单个圆点 + 读数区提示（tooltip 可用）；球队缺失点（理论不会出现，快照为每组全队）`connectNulls={false}` 跳过；两队同分同名次时按现有 rank 排序列出；无 `rankTrend` 字段按空数组处理。
- 样式使用现有 Tour tokens（`--pitch` / `--ink` / `--muted` / `--border` / `--card` / 字体），类名用 `rank-trend-*` 前缀，放到 `src/styles.css` 积分榜/数据页样式附近；`.mt-rank-trend` 适配右栏卡片风格与 320px 宽度。390px 布局下按钮/下拉、卡片和图不溢出，轴刻度不裁切。管理端、公开页与 MyTeam 共用样式。

### Club：战绩页签联赛排名区单队走势

- 依赖：Club 根 `package.json` 新增 `recharts@^3.11.3` 并更新 lockfile。
- 位置：`web/src/pages/club/ResultsTab.tsx`「联赛排名」卡内，现有名次 HeroStat / 胜平负 / 进失球摘要下方新增「轮次排名走势」卡片；新增 `web/src/pages/club/ClubRankTrend.tsx`（Recharts）：`ResponsiveContainer width="100%" height={200}` + `LineChart` + 单条 `Line` + `XAxis`/`YAxis`/`CartesianGrid`/`Tooltip`。没有 `standing` 时保持现状不渲染。
- 图表：单队折线（俱乐部主色/现有 accent token，`strokeWidth={2.25}`，圆点 `dot` 白描边，`activeDot` 放大，`isAnimationActive={false}`），Y 轴 `reversed`、`domain={[1, yMax]}`、`yMax = Math.max(2, standing.position ?? 1, ...trend.map(p => p.rank))`（保证至少 2 档显示斜率，且覆盖历史最差名次），`allowDecimals={false}`，整数刻度含 1 与最大；X 轴 `dataKey="round"`、`tickFormatter` 用 `displayRound ?? round` 显示「第 N 轮」；`CartesianGrid vertical={false}`；高度 200px、390px 不溢出、字号 ≥12px。
- 交互：自定义 `Tooltip content`（宽度限制在卡片内），字段与 Tour 一致（轮次、名次、积分、净胜、已赛）；触屏点按钉住、键盘 ←/→/Home/End/Esc、卡片内 `aria-live` 读数区、`ReferenceLine` 标记当前轮、动态 `aria-label` 摘要与视觉隐藏数据表，均与 Tour 同结构（两端各自实现，不跨仓库共享代码）。
- 空态：有 `standing` 但 `trend` 为空/缺省 → 卡片内一行说明「暂无排名走势（首轮全部结束后生成）」，不画空图，不影响现有摘要和战绩列表；历史旧数据无快照时回填前即落此空态。
- 旧的「联赛排名」卡片不重做其它部分（hero 字段、扣分说明、近期战绩保持原样）。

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

- `src/lib/rankTrend.ts` 纯函数单测：轮次并集/排序、`displayRound` 标签、扁平 dataKey、选中队 series 置尾、缺失值 null、单轮数据。
- `RankTrendChart` 单测（独立行替换 `StandingsTables` 测试）：multi 模式有趋势时出现标题/下拉，切换球队后 dropdown 值、动态 `aria-label`/隐藏数据表/读数随选中队变化（不依赖 Recharts 内部 SVG path 结构）；无数据占位（不渲染下拉/图）；single 模式无下拉、仅一队数据、标题可覆盖；单轮/多队边界；显示轮次映射标签（次级 15–20 显示第 15 轮等）。
- `StatsDashboard` 集成测试：公开与管理端都渲染「排名走势」区块；mock `/standings` 多阶段多组时出现阶段/小组选择器并默认选首个有趋势组，切换后更新图表；`/standings` 失败显示「排名走势暂不可用」且其余统计区块仍渲染；无数据/空 `rankTrend` 显示空态；不改 `StandingsTables`/积分榜页签。
- `coach.status.routes.test.ts`：`/api/coach/me/season` 的 `summary.rankTrend` 等于该队在榜行的快照点，无榜行/淘汰赛为空数组；`myteam.ui.test.tsx`：有赛季且有排名时右栏渲染单队走势卡（无球队下拉），`rankTrend` 空时显示空态，淘汰赛/无排名不渲染卡片。
- Recharts 在 jsdom 下依赖 `ResizeObserver` 和真实尺寸：测试补 `ResizeObserver` mock（或 stub 容器宽高）使 `ResponsiveContainer` 渲染出图表，否则只断言头部/下拉/空态；不把 Recharts 内部实现细节当契约。
- 交互：键盘左右/Home/End 切换读数、触屏/鼠标 tooltip（组件测试可驱动读数状态；真实 hover/tap 在 Playwright 验收）；空/单轮/多队边界。
- 视觉验收（必须）：真实浏览器 + 真实/本地 API 截图桌面 1440 与手机 390，检查公开赛事「数据」页签、管理端赛事管理「数据」tab、`/my-team` 右栏：Recharts 图正常渲染、图中文字 ≥12px、无横向滚动、tooltip/读数不溢出、主/背景线可区分、长队名/多队刻度不重叠、选中队线条在背景线之上（方案 A）、MyTeam 右栏卡片在 320px 宽度不挤压变形；截图附汇报。

**Club**

- worker 单测/routes：`pickStanding` 返回 `trend`（有 rankTrend、无则 []）、当前 `standing` 字段与旧行为一致；缓存响应含 trend；旧 tour 响应缺字段仍可用（trend 空）。
- web：`ResultsTab` 有趋势时渲染走势图（单线 + 读数），缺趋势/空数组空态；现有「战绩页签」断言不回归；390px 无溢出。测试补充 fixture（`ClubDetail.test.tsx` 的 `stubApi` standing 加 trend）；jsdom 同样补 `ResizeObserver` mock/stub 尺寸，图表断言以下拉/读数/隐藏数据表/`aria-label` 为主。
- 视觉验收：Club 详情「战绩」桌面 1440 与手机 390 真实截图检查（Recharts 渲染、字号、tooltip/读数、无溢出、空态）。

**回归**

- `npm run typecheck`、相关 vitest、全量 vitest、`npm run build`（Tour）；Club 按项目脚本 `tsc`/`vitest`/`build`。确认 Recharts 安装后两端 lockfile 更新、构建成功并记录主包体积变化（若 Vite chunk 警告显著增大需在汇报中说明）。提交前 review；push/部署等明确指令。

## 上线与回滚

1. Tour：应用 migration `0052`（本地/远程）→ 部署 worker 与前端 → 先 `npx vite-node scripts/backfill-standing-rank-snapshots.ts --remote` dry-run 核对，再按赛事分批 `--remote --tournament <id> --commit --yes` 回填 → 触发 standings 读模型重建/预热（现有 `rebuild=standings&tid=<id>` 或管理端重建入口）→ 抽查公开接口 `rankTrend` 与页面。
2. Club：确认 Tour 线上 `/standings` 已带 `rankTrend` 后部署 club worker + web（`TOUR_API_BASE` 指向同源）；旧缓存 5 分钟内自然失效，必要时手动清缓存。
3. 回滚：Tour 回滚 worker/前端后可选保留新表；Club 回滚代码后旧 `ClubStanding` 无 `trend` 正常；无破坏性数据迁移。
4. 版本号与 VERSIONS.md 按仓库发布惯例在实现阶段处理。
