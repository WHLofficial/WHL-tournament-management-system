# Free 第二阶段预检（P2-E）

- 状态：DONE（config + docs；未部署、未 push）
- worktree：`C:/Users/bhdjb/.zcode/worktrees/301f/WHL-free-phase2`
- 分支 / base：`feat/free-phase2` / `3fc9150`（P2-D2 的 `fix(schedule): 赛程任务改由 JobRunnerDO 消费`）
- 任务：移除 Paid-only 的 Tail Worker 挂载，按官方 Free 限额把仓库现状过一遍，给出可核对的预检
- 依据：`docs/superpowers/reports/2026-12-09-free-phase2-cpu-audit.md`（P2-C 静态审计）+ 本任务对 P2-D2 后代码的复核
- 不做的事：不部署、不重新测 CPU、不把静态估计写成 `measured`；不改 `worker/`、`src/`、`tests/`、migrations

## 0. 结论摘要

1. `wrangler.jsonc` 的 `tail_consumers` 与相关注释已删除；`observability`、`placement`、`triggers.crons`、DO/R2/D1 绑定、compatibility date 全部保留。
2. 公开读模型命中路径（`/standings`、`/toplists`、`/stats`、`/report`、无 `before` 的 `/feed`）在 Free 的 10ms/50 查询口径下是 Free-shaped（结构可证，非生产实测）。
3. **不能宣称全栈 Free**。`finish` 的同步重建链既结构性 >10ms，又可能超过 50 D1 queries/invocation（**硬阻塞**）；`/feed?before` 仍现算 `buildFeed`；单循环 `round_robin loops=1` 生成仍同步；`/matches`、`/round`、`/injuries`、admin 榜单等 live 路由与 compat 登录未量化。
4. Tail 移除后不再有 per-route `cpuTime` 采集；`monitoring/cpu-tail/` 代码保留，回 Paid 后手动部署并重新挂 `tail_consumers`。

## 1. 官方 Free 限额（2026-12-09 核对）

核对页面：

- Workers：<https://developers.cloudflare.com/workers/platform/limits/>
- D1 limits：<https://developers.cloudflare.com/d1/platform/limits/>
- D1 pricing：<https://developers.cloudflare.com/d1/platform/pricing/>
- Durable Objects pricing：<https://developers.cloudflare.com/durable-objects/platform/pricing/>
- Durable Objects limits：<https://developers.cloudflare.com/durable-objects/platform/limits/>

### 1.1 Workers Free

| 限额 | 值 |
| --- | --- |
| 请求 | 100,000 / 天 |
| HTTP invocation CPU | 10 ms |
| Cron Trigger invocation CPU | 10 ms |
| Cron Triggers / account | 5 |
| 单次 invocation 子请求（subrequests） | 50 |
| 内存 / isolate | 128 MB |

### 1.2 D1 Free

| 限额 | 值 |
| --- | --- |
| 行读取 | 5,000,000 / 天 |
| 行写入 | 100,000 / 天 |
| 单库存储 | 500 MB |
| 账号存储 | 5 GB |
| 单次 Worker invocation 的 D1 queries | 50 |
| 单条查询最长执行时间 | 30 s |

### 1.3 Durable Objects Free

| 限额 | 值 |
| --- | --- |
| 请求 | 100,000 / 天 |
| Duration | 13,000 GB-s / 天 |
| SQLite 行读取 | 5,000,000 / 天 |
| SQLite 行写入 | 100,000 / 天 |
| 存储 | 5 GB（账号总量） |

补充：

- Free 只提供 **SQLite-backed** DO。本仓库 `wrangler.jsonc:44-47` 的 migrations 用 `new_sqlite_classes`（`ComputeDO` v1、`JobRunnerDO` v2），口径一致。
- Free 的 HTTP Worker invocation 是 10ms CPU；SQLite-backed DO 的 request/alarm 默认 30s CPU（`wrangler.jsonc:36-37` 注释、官方 DO limits）。重计算放 DO 是这条预算差的合法出口。
- JobRunnerDO 的 alarm 间隔 10s（`worker/durable/job-runner.ts:7`）：86,400 / 10 = **8,640 alarms/天**，低于 100,000 DO requests/天；每次 alarm 还会调 ComputeDO 重建读模型，仍共享同一个 100k/天。
- 13,000 GB-s/天：按 128MB × 0.1s × 8,640 ≈ 110 GB-s；`cron-hourly` 的 20s sweep 按 24 次 × 20s × 0.128GB ≈ 61 GB-s。静态量级远低于上限，但实际 alarm 时长未测。

## 2. 仓库映射

### 2.1 Cron：2 个，请求侧很轻

- `wrangler.jsonc:71-73`：`triggers.crons = ["0 * * * *", "*/5 * * * *"]`，2 <= 5。
- `worker/index.ts:82-111`：
  - `*/5`：`Promise.allSettled([ensureJobRunner(env), enqueueBackgroundJob(env.DB, "read-model", "rebuild=feed")])`（`worker/index.ts:86-100`）——1 次 DO `/ensure` + 1 行 `INSERT OR IGNORE`。
  - 整点：只 `enqueueBackgroundJob(env.DB, "cron-hourly", "hourly")`（`worker/index.ts:102-107`）——1 行 INSERT。
  - cron 自己不再 `waitUntil` 重任务；名册同步、伤停 sweep、账号投影、欠账补跑、僵尸任务判死都由 JobRunnerDO 消费（`worker/lib/cron-jobs.ts`）。
- 判定：请求侧 `<10ms proven`（P2-C 审计的静态口径）。
- 注意：`enqueueBackgroundJob` 本身不 ensure DO（`worker/lib/read-model.ts:100-109` 注释明确「请求路径不碰 DO，启动由 5 分钟 cron 负责」）。若 alarm 尚未挂上，新入队的 schedule/read-model 任务最多等 **一个 5 分钟 ensure 周期**；这是可接受但需要知晓的延迟。

### 2.2 公开读模型

| 路径 | D1 读 | 请求内计算 | 判定 |
| --- | --- | --- | --- |
| `/api/public/tournaments/:id/standings` | 2（可见性 + 读模型单行） | 命中直接 `c.body`，无 `build*` | `<10ms proven`（结构） |
| `/api/public/tournaments/:id/toplists` | 2 | 同上 | `<10ms proven` |
| `/api/public/tournaments/:id/stats` | 2 | 同上 | `<10ms proven` |
| `/api/public/matches/:mid/report` | 2（比赛 status + 读模型） | 同上 | `<10ms proven` |
| `/api/public/feed`（无 `before`） | 1 | 1 次 `JSON.parse` + `slice` | `<10ms proven` |
| `/api/public/home` | ~6 | 4 个 builder + reactions | `<10ms likely`，未实测 |
| `/api/public/feed?before=` | 20–40（冷） | 请求内 `buildFeed` 全量 | **structural >10ms** |

证据：

- 读模型四条：`worker/routes/public.ts:1419-1453`、`1455-1473`、`1486-1504`，`worker/routes/portal.ts:109-129`；命中由 `worker/lib/read-model.ts:92-98` 直接回 body。
- `/home`：`worker/routes/portal.ts:75-98`（`buildTournamentList`、`buildUpcomingList` 120 行扫描、`buildAnnouncement`、`buildReactionCounts` ≤50 ids）。
- `/feed?before=`：`worker/routes/portal.ts:54-67`，第 59 行直接 `buildFeed(c.env.DB, { limit, before })`；计划文档记录过 69–82ms（`docs/superpowers/plans/2026-12-09-free-phase2.md:12`），但该数字没有样本、查询计划或复现命令可复核，不作为实测证据，只按结构判 `structural >10ms`。`pubCache(300)` 只挡重复 URL，冷请求仍付全量 CPU。

D1 查询面：以上都在 Free 的 50 queries/invocation 以内（`/feed?before` 的 20–40 次读也低于 50）。`/feed?before` 的问题是 CPU，不是查询数。计数口径按 D1 限额页：一次 `db.batch` 记为一次查询，其中的多条 statement 不重复计数；本报告所有 query 估算都按此口径（写批次不按 statement 展开）。

### 2.3 schedule 小组/双循环（P2-D2 之后）

- 双循环：`worker/routes/admin/schedule.ts:607-630`。同步预检通过后 `createOrReuseScheduleJob`（活跃任务复用/异 mode 409）→ `enqueueScheduleJob` → `202 { jobId, status: "pending" }`。
- 小组：`worker/routes/admin/schedule.ts:660-696`，同一套建/复用 + 入队 + 202。
- 入队：`enqueueScheduleJob`（`worker/routes/admin/schedule.ts:720-736`）只做一行 `INSERT OR IGNORE INTO background_job`；失败把 `schedule_job` 置 failed 并回 500。
- 消费：`worker/lib/job-handlers.ts:14-26` 把 kind `schedule` 映射到 `runScheduleJob`；由 JobRunnerDO alarm 消费（`worker/durable/job-runner.ts:19-43`），DO 有 30s CPU。
- `rg "waitUntil\(runScheduleJob" worker` 无匹配：请求路径不再挂 `waitUntil` 执行生成。
- 判定：请求侧 Free-shaped（只建任务 + 入队，无 `roundRobinSchedule`/批量 INSERT/`writeAndRebuild`）。
- 延迟边界：若 JobRunnerDO 的 alarm 尚未挂上，任务等下一次 `*/5` cron 的 `ensureJobRunner`，最多约 5 分钟（见 2.1）。
- UI 观感：`src/pages/ScheduleTab.tsx:203` 轮询 60s 后放弃并提示「任务仍在后台运行」；冷任务最多要等 5 分钟 ensure 周期，所以用户会在任务仍在正常运行时先看到超时文案，需要刷新页面才能看到结果。属于体验问题，不是正确性问题。
- 残留：单循环 `loops=1` 仍是同步路径（`worker/routes/admin/schedule.ts:633-658`：`roundRobinSchedule(poolList.length, 1)` + 每场 INSERT，随后 `writeAndRebuild` + 伤停重算），结构性 >10ms，未由 P2-D2 覆盖。

### 2.4 finish：结构性 >10ms，且可能超过 50 D1 queries（硬阻塞）

`POST /api/admin/matches/:id/finish`（`worker/routes/admin/scoring.ts:181-425`）在**同一个请求**内完成：

1. `loadMatchCtx` 1 次 JOIN 读；淘汰赛 `assertBracketReady` 再读首轮全部场次（`worker/routes/admin/scoring.ts:71-108`）。
2. `runStageRebuildGuard`（`worker/lib/rebuild-guard.ts:250-292`）：
   - 主写入 + pending mark 同批；
   - `stageFollowUpSteps`（`worker/lib/rebuild-guard.ts:101-164`）先读目标阶段，再走 `buildAdvanceStmts` 或 `buildStandingsChainStmts`；
   - `buildStandingsForStagesStmts`（`worker/lib/standings.ts:410-448`）按 `sort_order` 重算本阶段及所有下游积分阶段；每个阶段 `computeStageStandings`（`worker/lib/standings.ts:197-290`）约 **6 次 D1 读**（stage、entries、stages 列表、carry totals、deducts、finished matches），再对每个 entry 生成 INSERT；
   - `buildAutoFillPlan`（`worker/routes/admin/schedule.ts:2319+`）：`takeRangePool`、`readTargetState`、必要时 `snapshotStageEntities` + `DELETE FROM match` + 每场 INSERT，`roundRobinSchedule` 自带 4,000ms 搜索预算；
   - `restat` 再对实际填过的阶段跑一次榜链；
   - 伤停重算：`injuryIdsForEntities` 每个 `(team, season)` 一次 D1 读（`worker/lib/injuryTriggers.ts:150-166`），最多 50 条 injury，每条 `recalcInjuryLifecycle` 内部还有读写，请求级 1,500ms 只是软预算。
3. 成功后再入队 1 行读模型重建；公开缓存 purge 挂 `waitUntil`（外部 fetch，不占 D1）。

CPU 判定：`structural >10ms`（P2-C 已确认；P2-A/B/D 未改变）。

D1 判定（按 `db.batch` 计一次查询的口径重算）：**可能超过 50 queries/invocation，但单阶段场景未必**。读路径逐个计数：基础 3–5 次读 + 每个下游积分阶段约 6 次读；4 个下游积分阶段约 30 次，`restat` 再跑一遍榜链、`autoFill` 的取人/目标状态读、伤停按实体逐个查 id（最多 50 次，每次还各有内部读写）叠加后，多阶段/淘汰级联会越过 50。写路径（榜行、场次 INSERT）成批提交，按 batch 计数后不再是「每个 entry 一次」，所以此前按 statement 展开的高估要打折。结论不变：**未测量，不能排除越界；即使 CPU 未来被搬进 DO，这条请求的 D1 查询数仍是独立的 Free 风险，按硬阻塞处理。**

### 2.5 DO 执行侧

- `JobRunnerDO`：SQLite-backed；`MAX_JOBS_PER_ALARM=10`，串行消费（`worker/lib/background-jobs.ts:88-151`），alarm 10s 自续（`worker/durable/job-runner.ts:7-43`）。
- 两阶段调度（P2-D3）：`runJobRunnerRound`（`worker/lib/background-jobs.ts:163-184`）先查本轮开始前有没有 pending 的 `cron-hourly`；有就整轮只跑非 schedule 任务，schedule 留到 10s 后的下一轮；没有才补跑，且每轮最多一条 schedule。动机是 CPU 预算：`cron-hourly` 自带 20s sweep（`worker/lib/cron-jobs.ts:69-77`），schedule 的非对称搜索在独立复审的固定时钟探针里（2026-12-09）中位数/最大值是 16 队 1.5s/19.2s、20 队 3.0s/26.3s；`scripts/bench-double-schedule.mjs` 的用例把 n=16/20 的预算分别封顶在 10s/15s，测得均值/最大值 16 队 2.9s/9.6s、20 队 15.3s/15.5s。两者都支持风险判断，但数字不可互换：探针不封顶预算、固定时钟；bench 只计时 `generateDouble` 搜索、受 `budgetMs` 封顶。最坏情况下同轮 20s + 26.3s 会超过 DO 的 30s CPU；alarm 被杀时 `finally` 里的续挂也跑不到，执行器会直接停摆。新调度保证两者不同轮，但「26.3s 搜索 + 超时清理/读模型」仍在 30s 边缘，单轮预算依旧是运营风险，不是请求路径阻塞。
- `budgetMs` 只是搜索内部的软预算：时钟被冻结或搜索计数提前收敛时，实际耗时不等于预算；它不能当作 DO CPU 的硬保护，30s 平台限制才是上限。
- 超时判死：超时后 `STALE_AFTER_MS=5min` 只把 running 置 failed，不自动重跑（`worker/lib/background-jobs.ts:190-203`）。这是运营风险，不是请求路径阻塞。
- `ComputeDO`：DO 30s CPU 预算内做榜单/feed 重建（`worker/durable/compute.ts:54-62`）；D1 rows read/write 与 DO SQLite rows 读写的日额度需要随重建频率观察，当前仓库无生产计数。

### 2.6 Tail 与观测

- 生产 `wrangler.jsonc` 已无 `tail_consumers`；主 Worker 无 Analytics Engine binding（只有 `monitoring/cpu-tail/wrangler.jsonc:16`）。
- 本分支不部署 `whl-cpu-tail` / `whl_cpu`；tail 移除后，per-route CPU 证据链在生产上中断，后续只能靠 `wrangler tail`/日志或重新回 Paid 采样。
- `monitoring/cpu-tail/README.md` 已加分支状态说明；监控代码保留。

## 3. 判定

- **公开读模型路径是 Free-shaped**：读模型命中 1–2 次 D1 读 + 字符串直出；`/home` ~6 次读；cron 只入队；小组/双循环 generate 只入队 + 202。这些是结构证明，不是生产 `measured`。
- **没有证明全栈 Free**。明确残留：
  1. `finish` 的 `runStageRebuildGuard` + `autoFill`：结构性 >10ms，且可能超过 50 D1 queries/invocation——**硬阻塞**。
  2. `/feed?before=`：请求内 `buildFeed`，冷路径 20–40 次 D1 读，结构性 >10ms。
  3. 单循环 `round_robin loops=1` 生成：同步 `roundRobinSchedule` + 批量写 + 级联重建，结构性 >10ms。
  4. 未量化的 live 路由：`/matches`、`/round`、`/injuries`、admin `toplists`/`stats`/`standings`；compat 登录的 25,000 次 PBKDF2；JobRunnerDO 30s 共享预算。
  5. 生产 `cpuTime` 数据不存在，本报告所有 CPU 判定均为静态计数；tail 移除后采集能力也不在分支内。

因此：**可以说「公开读模型路径已按 Free 形状收敛」，不能说「全栈已可降 Free」。**

## 4. 本任务变更

- `wrangler.jsonc`：删除 `tail_consumers` 数组与「降 Free 前删掉本段」注释；保留 `observability.enabled`、`placement`、`triggers.crons`、DO/R2/D1 绑定、compatibility date。
- `monitoring/cpu-tail/README.md`：加 `feat/free-phase2` 分支状态说明（不部署监控 Worker/数据集；回 Paid 手动部署并重新挂载；代码保留）。
- 新增本报告（`docs/` 被 gitignore，按 P2-C 先例 force-add 本文件）。未改 `worker/`、`src/`、`tests/`、migrations。

## 5. 验证记录

- `npx wrangler deploy --dry-run --outdir "$TEMP/whl-free-dryrun"`（Git Bash，输出目录在 worktree 外，跑完删除）：退出码 0，wrangler 4.128.0；解析出 COMPUTE/JOB_RUNNER/KV/DB/AUTH_DB/MEDIA/ASSETS 与 vars；绑定列表无 Tail Consumer。
- `rg -n "tail_consumers|whl-cpu-tail" wrangler.jsonc monitoring/cpu-tail/README.md`：`wrangler.jsonc` 无匹配；README 的匹配只出现在分支状态说明、监控文件清单、Paid 部署说明与回滚说明中（预期保留）。
- `npm run build`：退出码 0，`✓ built in 2.13s`；仅有既有的 >500kB chunk 警告。
- `git diff --check`：无输出（干净）。
- `npm test`：`1654 passed | 7 skipped`，1 个失败 suite 为既有的 `tests/season.calendar.mobileNote.static.test.ts`（缺 gitignored `docs/mockups/season-calendar.html`），与本次 config-only 改动无关。

## 6. 边界与已知事项

- dry-run 只证明配置可解析，不发生认证/部署。
- `docs/`、`.superpowers/` 均为 gitignored；本报告按 P2-C 的做法只 force-add 报告本身。
- 任务派发提到 `AGENTS.md`，但 worktree 与其父仓库均无该文件；本次按 `.superpowers/sdd/2026-12-09-free-phase2/global-constraints.md` 执行。
- P2-D2 若在本任务期间落地修复提交，不 rebase；本报告基于 `3fc9150`，由协调者排序提交。
