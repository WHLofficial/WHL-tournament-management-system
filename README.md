# WHL 足球赛事管理系统（tour）

面向 WHL 社区的赛事管理平台：赛事报名、阶段编排（循环赛 / 小组赛 / 淘汰赛 / 多阶段串接）、手动与自动排程、比分录入与晋级、积分榜、公开赛程页，以及伤停与新闻等周边能力。

## 技术栈

- 运行时：Cloudflare Workers + Hono + D1（SQLite）+ KV
- 前端：React 19 + React Router + Vite
- 测试：Vitest + `node:sqlite`（内存库跑真实迁移）

## 本地开发

```bash
npm install
npm run db:migrate:local   # 初始化本地 D1
npm run dev                # Worker，默认 http://127.0.0.1:8790
npm run dev:web            # Vite 前端开发服务器
```

常用检查：

```bash
npm test          # 全量测试
npm run typecheck # Worker + 前端类型检查
npm run build     # 生产构建
```

部署：`npm run deploy`（需要已登录 Cloudflare，`wrangler.jsonc` 里的 D1 / KV / DO 资源已配置）。远程迁移用 `npm run db:migrate:remote`；迁移文件在 `migrations/`，按编号追加，不要改历史迁移。

## 文档

- [PRD.md](PRD.md)：产品需求与功能范围
- [TECH_DESIGN.md](TECH_DESIGN.md)：架构、数据模型与编排/晋级设计
- [TEST_PLAN.md](TEST_PLAN.md)：测试计划与回归范围
- [VERSIONS.md](VERSIONS.md)：版本记录与判级口径（changelog）
- [GLOSSARY.md](GLOSSARY.md)：领域术语
- [BUG_REPORTS.md](BUG_REPORTS.md)：缺陷台账
- [MOBILE_PLAN.md](MOBILE_PLAN.md) / [PERF_PLAN.md](PERF_PLAN.md)：移动端与性能专项

设计与实施记录在 `docs/`（部分文件因 `.gitignore` 规则不随仓库分发）。

## 当前版本

**v5.24.0** —— 终场异步 + 伤停分片 + 资格赛：终场/改判改为 202 + `finish_job` 阶段机（每 alarm 一个 phase，预算 28 查询/25s），伤停重算改 scan→chunk（每 chunk 2 条），读模型在任务终态入队；新增 `stage_settling` 409 闸门与后台结算 UI；同时保留 v5.23.0 的可配置资格赛（N 2..32、Q 1..floor(N/2)，三档拆树、轮空/手动落位/双回合/自动晋级）。完整条目见 [VERSIONS.md](VERSIONS.md)。

## 当前分支状态

- 分支 `main`：已合并 `feat/finish-injury-async`，含 `0047_finish_job.sql`、`0048_injury_recalc_scope.sql`。公开 standings/toplists/stats/report 读 D1 读模型；请求路径不再执行终场重建、伤停重算或赛程生成。
- 残余：`cron-hourly` 的全量预热仍可能超过 Free 的 50 查询/次上限，留给下一阶段拆分。
