# Free 第二阶段 CPU 审计（P2-C）

- 状态：DONE（audit-only，未改生产代码/测试/路由/wrangler）
- worktree：`C:/Users/bhdjb/.zcode/worktrees/301f/WHL-free-phase2`
- 分支 / base：`feat/free-phase2` / `31e2947`
- 审计范围：P2-A、P2-B 之后仍留在 Worker 请求路径上的公开读、auth、管理写入、cron/后台
- 不做的事：不拆 finish 的同步重建链（brief 明确说语义不安全）；不重新测速；不部署

## 0. 结论摘要

1. P2-B 之后，读模型命中的公开读（`/standings`、`/toplists`、`/stats`、`/report`、`/feed`）在请求路径上只剩 1 次 D1 单行读（外加前置可见性/状态读）+ 字符串直出，没有 `build*`；feed 的 69–82ms 构建已移入 ComputeDO。这一组可以按 `<10ms` 处理（结构可证，非生产实测）。
2. 仍有一个确认的**结构性 >10ms** 请求路径：报分 finish 的 `runStageRebuildGuard` + `buildAutoFillPlan` + 积分榜级联 + 同步伤停重算（`worker/routes/admin/scoring.ts:337-359`、`worker/lib/rebuild-guard.ts:250-292`）。
3. `/feed?before=` 仍是访客请求内现算 `buildFeed`（`worker/routes/portal.ts:59`），与 P2-B 前实测 69–82ms 的是同一个构造器（`docs/superpowers/plans/2026-12-09-free-phase2.md:12`）。这是 P2-B 已知残留。
4. auth 每请求成本结构上很小：OIDC 模式 1 次 SHA-256（43 字节 token）+ 1 次 `oidc_session` 主键读 + 小对象 `JSON.parse`；没有 JWT 验签、没有网络请求。标 `<10ms likely`，不是实测。
5. cron 请求侧已收敛：5 分钟档 = 1 次 DO 自举 + 1 行 INSERT；整点档 = 1 行 INSERT。风险转移到 JobRunnerDO 的 30s 共享 CPU：一次 alarm 最多 10 个 job，其中 `cron-hourly` 自带 20s 的 sweep 预算（`worker/lib/cron-jobs.ts:69-73`、`worker/durable/job-runner.ts:10-11`）。
6. 不能宣称全栈 Free。仓库里没有生产 `cpuTime` 数据；除 feed 的 69–82ms 外，所有判定都是静态估计。`/matches`、`/round`、`/injuries`、admin 的 `toplists`/`stats`/`standings` 仍是 live 构建，规模随赛事增长，未量化。

## 1. 方法

### 1.1 实测 vs 静态计数

本次没有采到新的生产 CPU 数据：

- 仓库里唯一的 per-request CPU 实测是 `docs/superpowers/plans/2026-12-09-free-phase2.md:12` 的「feed 69–82ms」。那是 P2-B 之前的数字，本任务没有复测。
- `monitoring/cpu-tail/README.md:7` 说明了 Tail Worker 的 `cpuTime`/`wallTime` 才是按 URL 拆分的直接来源；仓库里只有采集器代码，没有采样数据。
- `wrangler.jsonc:80-82` 的 `tail_consumers` 是付费能力（注释「Tail Workers are Paid-only」）；P2-E 计划删除它，本任务没有动。
- 因此除 feed 外，本文所有 CPU 结论都是**静态计数**：D1 往返次数、batch 语句数、`JSON.parse`/`JSON.stringify` 次数、SHA-256 次数、循环上界、`build*` 调用、`waitUntil` 里挂的工作。
- 需要注意：D1 的网络等待不计入 Worker 的 `cpuTime`，只影响 `wallTime`；真正吃掉 10ms CPU 的是取回行数之后的 JS 解析/计算。所以下文把「D1 往返多」与「CPU 重」分开写。
- `performance.now()` 在 DO 纯 CPU 执行期间可能不前进（`worker/durable/compute.ts:60-62` 记录了 2026-12-06 的 50ms 版本被 reset），所以不能用墙钟循环去「量」CPU；这也是本任务不做本地 CPU 微基准的原因。

### 1.2 判定口径

| 判定 | 含义 |
| --- | --- |
| `<10ms proven` | 请求路径上只剩固定次数的单行读/直出，结构上不存在随数据规模增长的 JS 计算。是静态证明，不是生产实测。 |
| `<10ms likely` | 工作量有界，但没有生产 tail 证据；行数/claims 大小可能让极端情况变慢。 |
| `structural >10ms` | 计算随参赛队、场次、事件、下游阶段数线性增长，或内部带搜索/重建预算；请求内跑必然有超 10ms 的风险。 |
| `unknown` | 依赖真实数据量或外部条件，仓库里没有证据。 |

### 1.3 未知项（需要一次生产 tail 才能关闭）

- `oidc_session.claims` 的真实 JSON 大小（`worker/lib/session.ts:46-72` 全量 `JSON.parse`）。
- `/matches`、`/round`、`/injuries` 在真实赛事（136 场、48 队量级）下的行数与 `cpuTime`。
- finish 的 `autoFill` 在「小组末轮 + 全组重排」时的真实耗时。
- `cron-hourly` 的 20s sweep 与同轮最多 9 个读模型 job 叠加后的 alarm 实际耗时。
- 25,000 次 PBKDF2 在 Free 档的真实 CPU（仅 compat 登录路径，见 3.4）。

## 2. 公开读路径（P2-B 之后）

### 2.1 读模型命中：standings / toplists / stats / report

这四条走同一模式：前置一次可见性/状态读 → `readReadModel` 单行读 → 命中直接 `readModelResponse`；miss 且有 `COMPUTE` 时只入队一行并 503；没有 `COMPUTE`（测试/本地）才回退 live 构建。

- `/api/public/tournaments/:id/standings`：`worker/routes/public.ts:1419-1453`。1 次 tournament 可见性读（1425-1430）+ 1 次 `readReadModel(..., "standings", id)`（1432）；命中 `readModelResponse`；miss → `readModelMiss(c, "rebuild=standings&tid=...")`（1434）；无 COMPUTE → `readStageStandings`（1437）。
- `/api/public/tournaments/:id/toplists`：`worker/routes/public.ts:1455-1473`。tournament 读（1457-1462）+ 读模型（1464）；miss → 入队 `/toplists`（1466）；无 COMPUTE → `buildToplistsWithSuspension`（1470）。
- `/api/public/tournaments/:id/stats`：`worker/routes/public.ts:1486-1504`。tournament 读（1488-1492）+ 读模型（1495）；miss → 入队 `/stats`（1497）；无 COMPUTE → `buildStats`（1501）。
- `/api/public/matches/:mid/report`：`worker/routes/portal.ts:109-129`。1 次 `SELECT status FROM match`（114）+ 1 次读模型；miss → `readModelMiss`；无 COMPUTE → `buildMatchReport`（126，仅测试/本地）。

关键点：

- `readModelResponse` 直接 `c.body(body, 200, ...)`，不 `JSON.parse`、不重新序列化，并设 `cache-control: no-store` + `x-read-model: d1`（`worker/lib/read-model.ts:92-98`）。所以命中路径的 CPU 只有一次 D1 行读取与响应头构造。
- 这四条路由**没有挂 `pubCache`**，且响应是 `no-store`，所以每个访客请求都会到 Worker + D1（2 次读）。CPU 仍小，但 wall time 不会被边缘缓存兜住；这是现状，不是 P2-C 的改动项。
- miss 路径：`readModelMiss` 只做 1 行 `INSERT OR IGNORE INTO background_job`，失败也只记日志，然后返回 503 + `retry-after: 10`（`worker/lib/read-model.ts:124-139`）。入队本身不调 DO（`worker/lib/read-model.ts:100-109`）。
- 判定：`<10ms proven`（命中与 miss 都是固定次数操作）。注意这是「结构证明」，生产上仍需 tail 采样才能写「measured」。

### 2.2 feed / home

- `/api/public/feed`（无 `before`）：`worker/routes/portal.ts:54-67`。`readFeedSlice` 读 `public_read_model` 的 `feed/0` 单行（`worker/routes/portal.ts:41-52`）→ `JSON.parse` → `slice(0, limit)`；命中带 `x-read-model: d1`；挂了 `pubCache(300)`（54）。miss 且有 COMPUTE → 503（65）；无 COMPUTE → live `buildFeed`（66，测试/本地）。
- `/api/public/feed?before=`：`worker/routes/portal.ts:59` 直接 `buildFeed(c.env.DB, { limit, before })`。`buildFeed` 是两波并行、冷缓存 20–40 条查询的聚合器（`worker/lib/feedNews.ts:684-686`、索引查询 708-745+），也是 P2-B 计划里 69–82ms 的那个构造器。`pubCache(300)` 只把同一 URL 的重复请求挡在边缘；缓存冷/过期后的第一个 `?before` 请求仍会在请求内付这份 CPU。判定：`structural >10ms`，P2-B 已知残留。
- `/api/public/home`：`worker/routes/portal.ts:75-98`。先读 feed 切片；miss 且有 COMPUTE 时在跑其余段之前就 503（80）。命中后 `Promise.all` 四段（83-88）：`buildTournamentList`（1 条带相关子查询的 SELECT，`worker/routes/public.ts:40-68`）、`buildUpcomingList`（1 条 `LIMIT 120` 扫描 + 1 条队名查询，`worker/routes/public.ts:1236-1280`）、`buildAnnouncement`（1 条单行，`worker/routes/portal.ts:22-27`），随后 `buildReactionCounts`（1 条 `IN (<=50 ids)`，`worker/routes/interact.ts:198-218`）。合计约 6 次 D1 读 + 1 次 feed `JSON.parse` + 小对象序列化。
- `/home` 的判定：`<10ms likely`。P2-B 注释里「其余四段读面很小」是断言，不是测量（`worker/routes/portal.ts:72`）；`buildUpcomingList` 每次要扫 120 行 pending 比赛，`buildReactionCounts` 最多 50 个 id。数据量正常时很小，但这是本次唯一没有实测的公开聚合段。

### 2.3 matches / round / injuries（live 构建）

- `/api/public/tournaments/:id/matches`：`worker/routes/public.ts:456-517`，`pubCache(60)`（456）。1 次可见性 `COUNT(*)`（458-462），主查询按 `stageId`/`round` 过滤（479-486）；状态是 live 时 `fetchLiveScores`、带 `stageId`/`round` 时 `fetchPublicEvents` 并行（495-502）；淘汰赛再跑 `buildElimPlaceholders`（508，整阶段计算）。请求一个阶段/轮次时，返回行数 = 该阶段全部场次（可到三位数）。判定：`unknown`（没有该路由的实测；规模随阶段场次增长）。
- `/api/public/tournaments/:tid/round/:sid/:round`：`worker/routes/portal.ts:132-140`，`pubCache(300)`（132）。`buildRoundRecap`（`worker/lib/feedNews.ts:1272-1340+`）串行读 tournament / stage / 该轮应赛 count / 完赛场 / 最大轮次 / 事件行，再逐场 `computeMatchFacts`、`standingsSnapshot`（内部现算积分榜）、拼中文综述。7 次左右串行 D1 读，外加与场次/事件数成正比的处理。判定：`unknown`；大轮次（例如小组赛整轮几十场）有结构性风险。
- `/api/public/tournaments/:id/injuries`：`worker/routes/public.ts:1475-1484`，`pubCache(300)`（1475）。tournament 可见性读 + `listTournamentActiveInjuries`（1483）；后者并行 `listActiveInjuries`（一条大 JOIN，`worker/lib/injury.ts:436-469`）与赛事 teams（523-549），再按队分组、`localeCompare("zh")` 排序。行数 = 仍在伤停中的球员数，典型很小。判定：`<10ms likely`（有界但未测；没有上限截断）。

### 2.4 未列入 brief、但同样留在请求路径的 live 构建

以下不属于 P2-C 表格要求，但在「能否全栈 Free」的判断里不能忽略：

- `/api/public/tournaments/:id/matches/:mid`（`worker/routes/public.ts:638`）与 `/lineup`、`/h2h`、`/lineup-stats` 仍是 live，按单场规模小，但都未测。
- `/api/public/upcoming`、`/live`、`/recent`（`worker/routes/public.ts:1285/1290/1373`）有 `pubCache(60)`/`pubCache(30)` 之类的边缘兜底，但冷请求仍现算；`buildUpcomingList` 固定扫 120 行（1236-1257）。
- `/api/public/weekly`（`worker/routes/portal.ts:101-105`）与 `/announcement`（29-31）仍是 live，按周/单行，规模小。

## 3. Auth

### 3.1 OIDC 会话（生产模式）

- 入口：`worker/index.ts:21-23` 把所有非 `PUBLIC_PATHS`（`/api/public/`、`/api/media/`、`/api/interact/reactions`、`/api/internal/` 前缀）的 `/api/*` 请求先过 `attachUser`。
- `resolveOidcUser`（`worker/lib/session.ts:96-117`）：
  1. 从 `__Host-tour_session` cookie 取 token（97；`randomToken(32)` 生成 43 字符 base64url，`worker/lib/crypto.ts:51-56`）；
  2. `sha256Hex(token)`（`worker/lib/crypto.ts:16-19`，一次 `crypto.subtle.digest` + 64 次 `toString(16)` 拼接）；
  3. 一次单行 D1 查询：`SELECT sub, claims FROM oidc_session WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`（99-103）。`token_hash` 是主键（`migrations/0019_oidc_session.sql:6`），所以是主键点查；
  4. `parseClaims` 只做 `JSON.parse` + 类型校验（`worker/lib/session.ts:46-72`）；
  5. `Number(row.sub)` 校验后返回 `SessionUser`；permissions/role 全部来自 claims。
- 没有 JWT 验签，没有 JWKS 拉取，没有 user 表回查，没有网络请求。`isStaleOidcSession`（84-94）只在 `/api/auth/me` 的未登录分支再查一次同表（`worker/routes/auth.ts:101`），不是每请求。
- `getSessionUser`（133-156）先判断 `isOidc(c.env)`（生产 `wrangler.jsonc:59` 为 `"AUTH_MODE": "oidc"`），OIDC 模式不会落到 KV。
- 判定：`<10ms likely`。结构上是一次数十字节的 SHA-256 + 一次主键读 + 一次小 JSON 解析；D1 等待不计 CPU。没有生产 tail，所以不写 proven。

### 3.2 compat 模式（回滚路径）

- `getSessionUser` 的 compat 分支（`worker/lib/session.ts:136-155`）：cookie → `env.KV.get("sess:"+token)`（138）→ `JSON.parse`（140）→ 一次 `SELECT id, name, role, locked, must_change_pw FROM user WHERE id = ?`（141-145）。permissions 固定 `[]`（153），权限判定回落角色。
- 判定：`<10ms likely`。KV 读 + 一次 user 主键读；比 OIDC 多一次 KV 往返，CPU 仍然只有一次小 `JSON.parse`。生产默认不走这条，但它是明确的回滚路径。

### 3.3 中间件

- `attachUser`（`worker/middleware/auth.ts:6-9`）只调 `getSessionUser`；`requirePermission`（15-40）只读 `c.get("user")` 的 permissions/role；`requireAdmin`（44-50）、`requireSuperadmin`（52-58）、`requirePwChanged`（61-78）都是内存判断。管理台整体先过 `requirePermission("tour.match.manage")` + `requirePwChanged`（`worker/routes/admin.ts:39-40`）。没有隐藏的每请求 D1 扫描。

### 3.4 登录（范围外但相关）

- compat 登录 `POST /api/auth/login`（`worker/routes/auth.ts:32-55`）：IP 限流 KV 读（10/900s）→ 账号限流 KV 读（5/900s）→ 1 次 `SELECT ... FROM user WHERE name = ?`（47-49）→ `verifyPassword`：PBKDF2-SHA256 **25,000 次**（`worker/lib/crypto.ts:1`、21-49）→ `createSession` 写 KV。
- OIDC 模式下该端点只做 302 到认证中心（`worker/routes/auth.ts:34-35`），所以 25k PBKDF2 不在生产 OIDC 登录路径上。
- 判定：`unknown`。`worker/lib/crypto.ts:1` 的注释声称「免费档 CPU 预算内」，但仓库里没有该端点的实测；如果 compat 模式还要作为回滚路径保留，它应该进 tail 采样清单。

## 4. 写入 / 管理

### 4.1 finish（确认的结构性 >10ms）

`POST /api/admin/matches/:id/finish`（`worker/routes/admin/scoring.ts:181-425`）在**同一个请求**里完成：

1. 载入比赛上下文（193）、淘汰赛合法性断言（195）、未足席位拒绝（219）、算 live 比分与 winner（246）。
2. 构造终场 `UPDATE`（312-318），把「该阶段欠一次后续处理」的 pending mark、审计与终场写入放进同一批（330-359）。
3. `runStageRebuildGuard`（`worker/lib/rebuild-guard.ts:250-292`）：
   - 先 `DB.batch([...writeStmts, pendingMarkStmt, ...firstBatchExtra])`（264）；
   - 再 `runStageFollowUp`（269），最多 2 次尝试（178），逐步骤执行（201-216）；
   - 步骤 1（107-122）：读目标阶段 `kind`；阶段已删则整赛事重算，淘汰阶段在 `source==="scoring"` 时走 `buildAdvanceStmts`（晋级填位），否则走 `buildStandingsChainStmts`（积分榜链，含下游按 `sort_order` 的级联）；每个阶段约 6 次 D1 读（stage/entries/stages/totals/deducts/finished matches，`worker/lib/standings.ts:196-271`）再对每个 entry 一条 `INSERT`；
   - 步骤 2（127-151，仅 `source==="scoring"` 且有 `autoFill`）：`buildAutoFillPlan`——`takeRangePool` 读积分榜取人（`worker/routes/admin/schedule.ts:2311`）、`readTargetState` 读目标阶段（2329）、必要时 `DELETE FROM match`（2345）、`roundRobinSchedule` 以 `GROUP_BUDGET_MS=4000` 的预算生成（2351-2355）、每场一条 `INSERT INTO match`（2261-2266）；被替换阶段先取 `snapshotStageEntities`（139-145）；
   - 步骤 3（153-156）：只对步骤 2 实际填过的阶段重算榜（`filledStageIds`），清掉旧榜行；
   - 三个步骤都跑完后，219-223 对 `snapshots` 里的每个受影响阶段调 `recalcInjuriesForStage(db, stageId, "schedule_generate", snapshot, ...)`（`replacedStageIds` 并集用于返回值/日志，不是重算入参）；伤停重算先按 `(teamId, seasonId)` 逐实体查 injury id（`worker/lib/injuryTriggers.ts:152-166`，每个实体一次 D1 读），最多 50 条（38），每条 `recalcInjuryLifecycle` 内部预算放开（190-193），请求级 1500ms 是软预算（183-186，检查在每条之前）；
   - 失败记录 `last_error/attempts`（235-241），成功清 pending（280）。
4. `AdvancerError` 时回滚终场写入 + 清 mark，409（360-385）。
5. `followUpOk` 时 `publicTournamentUrls`（20 个 URL，`worker/lib/public-cache.ts:9-46`）+ `purgePublicUrls`（1 次外部 fetch，`worker/lib/public-cache.ts:52-85`）挂 `waitUntil`（`worker/routes/admin/scoring.ts:389-402`）；随后 1 行 `enqueueReadModelRebuild("rebuild=all&tid=&mid=")`（406-410）。
6. 响应 `standingsPending`/`regenerated`（414-420）。

判定：`structural >10ms`。计算量随「下游阶段数 × 每阶段 entry 数 + 自动回填场次数 + 受影响 (team, season) 数」增长；`roundRobinSchedule` 自身还有 4000ms 的搜索预算。**不声称实测**；这不是机械拆分能安全改的（brief:7：拆分会改 `regenerated`/`standingsPending`/淘汰赛 409 语义）。

### 4.2 event POST / PUT / DELETE

- `POST /api/admin/matches/:id/events`（`worker/routes/admin/scoring.ts:440-590`）：并行读比赛上下文/本队球员/进球数（464-485），校验类型、球员归属、助攻规则与红黄牌纪律，`DB.batch([INSERT match_event, auditStmt, (live) LIVE_SCORE_SQL])`（544-571）；完赛场再入队一行 `rebuild=toplists,stats,report`（574、117-123）；live 用 batch 结果算比分（575-585）。
- `DELETE /api/admin/matches/:id/events/:eventId`（593-657）：并行读事件/比赛/进球数（598-611）；挂伤停登记则 409 `injury_event_locked`（615-629）；`DB.batch([DELETE, audit, (live) 比分])`（632-643）；完赛入队（651）。
- `PUT /api/admin/matches/:id/events/:eventId`（661-849）：并行读事件/本队球员/红黄牌计数（684-719）；伤停锁定只允许改分钟/备注（723-745，409 带 injuryIds）；校验（746-781）；纪律裁决（783-793）；`DB.batch([UPDATE, audit(before/after), (live) 比分])`（797-836）；完赛入队（840）。
- 判定：`<10ms likely`，未实测。每条路径是固定次数的 D1 读写（3–7 读 + 1 批 2–3 条语句 + 至多 1 行入队），没有 `build*`。红牌/停赛分支会多读一次配置/计数，但仍是有界的。

### 4.3 其他同步伤停重算的调用点

`grep -rn "recalcInjuriesForMatches|recalcInjuriesForStage" worker/` 共 **18 个调用点**（不含 `worker/lib/injuryTriggers.ts` 的定义）。全部在写路径的 commit 之后同步执行；除 `rebuild-guard` 由调用方入队外，各路由随后紧跟一次 `enqueueReadModelRebuildSafe`：

- `worker/lib/rebuild-guard.ts:220`：所有 `runStageRebuildGuard` 的共用点（finish、schedule 的 `writeAndRebuild`、tournaments 的结转/扣分），`recalcInjuriesForStage(..., "schedule_generate", ...)`。
- `worker/routes/admin/kickoff.ts:682`（kickoff_commit）、`762`（kickoff_clear）、`932`（kickoff_restore）、`1023`（kickoff_clear）、`1135`（kickoff_patch）。
- `worker/routes/admin/kickoffSeason.ts:497`（season_commit）、`656`（restore）。
- `worker/routes/admin/schedule.ts:416`（stage_delete）、`748`/`764`（schedule_generate）、`1102`（bracket_change）、`1463`（group_move）、`1582`（schedule_add）、`1657`/`1793`（schedule_bulk）、`1931`（schedule_delete）、`2384`（schedule_clear）、`2528`（complete_double）。

残余状态：

- 伤停重算本身有上界（最多 50 条，每条前检查 1500ms 软预算，`worker/lib/injuryTriggers.ts:174-186`），但会先按实体逐个查 injury id（152-166），实体数随阶段参赛队数增长；单条 `recalcInjuryLifecycle` 内部还有多次读写。
- 这些写路径大多同时调用 `writeAndRebuild`（`worker/routes/admin/schedule.ts:1027-1036`），即和 finish 一样的积分榜级联 + 自动回填。所以「单场增删改」也不是纯 O(1)：`writeAndRebuild` 的结构性风险与 4.1 同源。
- 判定：批量/清空/整季 kickoff 类写路径 `structural >10ms`；单场 add/move/delete 的伤停部分 `<10ms likely`，但同一请求内的积分榜链使其整体仍属 `unknown`。本次没有逐条实测。

### 4.4 schedule 生成（P2-D 目标）

`POST /api/admin/tournaments/:id/stages/:stageId/generate`（`worker/routes/admin/schedule.ts:546-770`）：

- 单循环（639-664）：同步 `roundRobinSchedule` + 每场 `INSERT`，然后 `writeAndRebuild`（745）+ `recalcInjuriesForStage`（748）+ 入队（753）。
- 小组（665-759）：逐组 `roundRobinSchedule`，`loops=2` 时预算 4000ms（713），每场 `INSERT`；再 `writeAndRebuild`（762）+ 重算（764）+ 入队（768）。
- 双循环（604-637）：`createOrReuseScheduleJob` + `exec.waitUntil(runScheduleJob(env, jobId))`（631）；没有 `executionCtx` 时直接 `await`（634）。
- 常量：`GENERATE_BUDGET_MS=15000`、`GROUP_BUDGET_MS=4000`（775-776）。

判定：`structural >10ms`。单循环同步路径明确超风险；双循环的 `waitUntil` **不增加** Worker 的 10ms CPU 预算——它只延长 invocation 生命周期，重计算仍属于同一个 invocation。所以 P2-D 的「202 + 独立 schedule_job 状态机」不是可选项，是 Free 的前置条件。P2-D 未在本任务范围内。

## 5. Cron / 后台

- 5 分钟档（`worker/index.ts:86-100`）：`Promise.allSettled([ensureJobRunner(env), enqueueBackgroundJob(env.DB, "read-model", "rebuild=feed")])`。一次 DO `/ensure` 网络调用 + 一行 `INSERT OR IGNORE`；失败逐条打标签。判定：`<10ms proven`。
- 整点档（`worker/index.ts:102-107`）：只 `enqueueBackgroundJob(env.DB, "cron-hourly", "hourly")`，一行 INSERT。判定：`<10ms proven`。
- JobRunnerDO（`worker/durable/job-runner.ts:19-43`）：`alarm()` 先 `reapStaleBackgroundJobs`，再 `processBackgroundJobs(..., {limit: MAX_JOBS_PER_ALARM=10})`，最后 `setAlarm(now+10_000)`。DO alarm 默认 30s CPU（注释 10；`wrangler.jsonc:36-37`）。
- 消费是**串行**的：`processBackgroundJobs` 按 id 顺序 for 循环（`worker/lib/background-jobs.ts:99-124`），每个 handler 完整跑完才下一个；`cron-hourly` 与 `read-model` 共享这 30s。
- `runHourlyCron`（`worker/lib/cron-jobs.ts:40-81`）：freeze → sync/sweep（sweep 预算 20s、limit 80，69-73）与 account/heal/recover 并发 → allSettled（77）→ 最后入队 `rebuild=active&kinds=standings,toplists,stats`（80）。heal 里还会跑 `buildAutoFillPlan`（50，即 4.1 的同一构造器）。
- 读模型 job（`worker/lib/job-handlers.ts:16-19`）：`runReadModelJob` 调 ComputeDO；`rebuild=all` 串行构建 standings/toplists/stats（+ report），`rebuild=active` 对每个进行中赛事 × 每种 kind 串行构建（`worker/durable/compute.ts:225-301`）。单次 alarm 最多 10 个 job，如果其中混入 `cron-hourly`，20s sweep + 9 个重建可能超过 30s。
- 超时后果：`STALE_AFTER_MS=5min` 的 `reapStaleBackgroundJobs` 会把停在 running 的行置 `failed`（`worker/lib/background-jobs.ts:132-145`），**不会自动重跑**；只能等下一次写触发再入队。这是 P2-A 报告已记录的 concern（`.superpowers/sdd/2026-12-09-free-phase2/p2a-report.md` 的 Concerns 1），本次确认仍然成立。
- 判定：请求侧 `<10ms proven`；alarm 侧 `unknown`（30s 共享预算，需要 production tail 或 DO 日志才能量化）。

## 6. 汇总表

| 路径 | Auth | D1 读/写 | CPU 重活 | 判定 | 证据 / 下一步 |
| --- | --- | --- | --- | --- | --- |
| `GET /api/public/tournaments/:id/standings` | 公开 | 2R；miss +1 INSERT | 无（命中直出） | `<10ms proven` | `worker/routes/public.ts:1419-1453`；`worker/lib/read-model.ts:92-98,124-139` |
| `GET /api/public/tournaments/:id/toplists` | 公开 | 2R；miss +1 INSERT | 无 | `<10ms proven` | `worker/routes/public.ts:1455-1473` |
| `GET /api/public/tournaments/:id/stats` | 公开 | 2R；miss +1 INSERT | 无 | `<10ms proven` | `worker/routes/public.ts:1486-1504` |
| `GET /api/public/matches/:mid/report` | 公开 | 2R；miss +1 INSERT | 无 | `<10ms proven` | `worker/routes/portal.ts:109-129` |
| `GET /api/public/feed`（无 before） | 公开 | 1R | 1 次 feed JSON.parse + slice | `<10ms proven` | `worker/routes/portal.ts:54-67` |
| `GET /api/public/feed?before=` | 公开 | 20–40R（冷） | `buildFeed` 全量 | `structural >10ms` | `worker/routes/portal.ts:59`；`worker/lib/feedNews.ts:684-686`；plan:12 实测 69–82ms（P2-B 前） |
| `GET /api/public/home` | 公开 | 6R | 4 个 builder + reactions | `<10ms likely` | `worker/routes/portal.ts:75-98`；`worker/routes/public.ts:40-68,1236-1280`；`worker/routes/interact.ts:198-218` |
| `GET /api/public/tournaments/:id/matches` | 公开 | 2–4R | `fetchPublicEvents`/淘汰赛占位 | `unknown` | `worker/routes/public.ts:456-517`（`pubCache(60)`） |
| `GET /api/public/tournaments/:tid/round/:sid/:round` | 公开 | ~7R | `buildRoundRecap` + 逐场 facts + 现算榜 | `unknown` | `worker/routes/portal.ts:132-140`；`worker/lib/feedNews.ts:1272-1340+` |
| `GET /api/public/tournaments/:id/injuries` | 公开 | 3–4R | DTO 组装 + 排序 | `<10ms likely` | `worker/routes/public.ts:1475-1484`；`worker/lib/injury.ts:436-549` |
| 任意非 PUBLIC 的 `/api/*` | 会话 | OIDC 1R / compat 1 KV+1R | 1 次 SHA-256 + JSON.parse | `<10ms likely` | `worker/lib/session.ts:96-117,133-156`；`worker/index.ts:21-23` |
| `POST /api/auth/login`（compat） | 公开 | 2 KV + 1R；+1 KV | PBKDF2 25,000 次 | `unknown` | `worker/routes/auth.ts:32-55`；`worker/lib/crypto.ts:1,21-49` |
| `POST /api/admin/matches/:id/finish` | admin | 1 批写 + 级联 N INSERT；入队 1 INSERT | `runStageRebuildGuard` + `buildAutoFillPlan` + `buildStandingsForStagesStmts` + 伤停重算 | `structural >10ms` | `worker/routes/admin/scoring.ts:312-410`；`worker/lib/rebuild-guard.ts:250-292`；`worker/routes/admin/schedule.ts:2200-2365`；`worker/lib/standings.ts:191-448` |
| `POST/PUT/DELETE /api/admin/matches/:id/events...` | admin | 3–7R；1 批 2–3 条语句；完赛 +1 INSERT | 无 `build*` | `<10ms likely` | `worker/routes/admin/scoring.ts:440-590,593-657,661-849` |
| `POST /api/admin/tournaments/:id/stages/:sid/generate`（单循环） | admin | N INSERT + 级联 | `roundRobinSchedule` 同步 + `writeAndRebuild` + 伤停重算 | `structural >10ms` | `worker/routes/admin/schedule.ts:639-664`；P2-D 目标 |
| 同上的小组/双循环分支 | admin | N INSERT + 级联 | 逐组 `roundRobinSchedule`；`waitUntil` 不增 CPU 预算 | `structural >10ms` | `worker/routes/admin/schedule.ts:604-759`；P2-D 目标 |
| 其他批量/清空/整季写（伤停触发） | admin | 级联 N INSERT | 与 finish 同源的 `writeAndRebuild` + ≤50 条伤停重算 | `structural >10ms`（批量类）/ `unknown`（单场类） | 调用点见 4.3；`worker/lib/injuryTriggers.ts:152-207` |
| `*/5` cron | 无 | 1 DO 调用 + 1 INSERT | 无 | `<10ms proven` | `worker/index.ts:86-100` |
| 整点 cron | 无 | 1 INSERT | 无 | `<10ms proven` | `worker/index.ts:102-107` |
| JobRunnerDO alarm | 无 | 最多 10 job | `cron-hourly` 20s sweep + 读模型重建串行 | `unknown`（30s 共享） | `worker/durable/job-runner.ts:30-42`；`worker/lib/cron-jobs.ts:69-77`；`worker/lib/background-jobs.ts:99-124` |
| `GET /api/admin/tournaments/:id/standings` | admin | live 多读 | `readStageStandings` | `unknown` | `worker/routes/admin/tournaments.ts:311-323`（草稿可见） |
| `GET /api/admin/tournaments/:id/toplists` | admin | live 多读 | `buildToplistsWithSuspension` | `unknown` | `worker/routes/admin/tournaments.ts:1127-1137` |
| `GET /api/admin/tournaments/:id/stats` | admin | live 多读 | `buildStats` | `unknown` | `worker/routes/admin/tournaments.ts:1306-1316` |

## 7. 诚实结论

### 7.1 三个最大的剩余 Free 阻塞（在 P2-A/B 之后，P2-D 完成之后仍然成立）

1. **finish 的同步重建链**：`runStageRebuildGuard` + `buildAutoFillPlan` + 积分榜级联 + 同步伤停重算全在一个请求里，随下游阶段/报名数增长（`worker/routes/admin/scoring.ts:337-359`、`worker/lib/rebuild-guard.ts:250-292`）。它不是机械拆分能改的：`regenerated`/`standingsPending`/淘汰赛 409 语义都要保持（brief:7）。这是唯一已确认的结构性 >10ms 请求路径。
2. **`/feed?before=` 仍现算 `buildFeed`**（`worker/routes/portal.ts:59`）。它和 P2-B 前实测 69–82ms 的是同一个构造器（plan:12）；`pubCache(300)` 只降低命中率，不改变冷请求的 CPU。
3. **其余 live 公开构建与 admin live 榜单没有读模型/没有实测**：`/matches`、`/round`、`/injuries`，以及 admin 的 `toplists`/`stats`/`standings`。它们不一定都超 10ms，但仓库里没有证据，不能写「proven」；在拿到生产 tail 之前，不能宣称全栈 Free。

补充：P2-D（schedule generate 202 + 后台）本身是 Free 的前置条件；单循环同步路径明确超风险，双循环的 `waitUntil` 也不增加 10ms CPU 预算。P2-D 完成后，上面第 1、2、3 条仍然存在。

### 7.2 不能宣称的部分

- 没有生产 `cpuTime`/`wallTime` 采样；除 feed（69–82ms，P2-B 前）外，所有数字都是静态计数。
- `home` 的「其余四段读面很小」是 P2-B 注释里的断言（`worker/routes/portal.ts:72`），本次没有测。
- JobRunnerDO 的 30s 实际耗时、`cron-hourly` 与读模型 job 的混排影响，没有 production 证据。
- compat 登录的 25k PBKDF2 没有测；它不在生产 OIDC 登录路径上，但仍是回滚路径的请求 CPU。

### 7.3 建议的下一步（按优先级）

1. **P2-C2（新任务）**：把 finish 的 follow-up 改成 202 + `background_job`（或复用 `schedule_job` 的状态机），显式定义 `regenerated`/`standingsPending`/409 的异步语义；不要机械拆。
2. **P2-B2（新任务）**：给 `?before` 做按日/按游标分片的读模型，或在 Free 下改成 503 + 后台重建；至少先加一条 tail 采样证明当前冷请求的 `cpuTime`。
3. **P2-E 之前先采一次 tail**：用 `monitoring/cpu-tail`（付费能力）或 `wrangler tail` 的可用指标，覆盖 finish、`?before`、`/matches`、`/round`、`/injuries`、admin toplists/stats/standings、compat login；否则删掉 `tail_consumers` 后失去最后一条 per-route CPU 证据链。
4. **JobRunner 预算**：把 `cron-hourly` 与 read-model 分轮消费，或把 sweep 的 20s 预算下调；当前 10 job × 30s 共享，超时后 stale reap 只置 failed、不重跑（`worker/lib/background-jobs.ts:132-145`）。
5. **P2-D**：schedule generate 走 202 + 独立任务；单循环同步分支优先。

## 8. 审计边界与验证

- 本文件是唯一新增的 tracked 文件；`p2c-report.md` 写在 `.superpowers/sdd/2026-12-09-free-phase2/`（gitignored）。
- 未改生产代码、测试、路由、`wrangler.jsonc`、migrations；未新增依赖；未 dispatch subagent。
- `git diff --check`：见提交前验证输出（无空白错误）。
- 所有代码断言都带 `file:line`；没有编造生产 CPU 数字。
