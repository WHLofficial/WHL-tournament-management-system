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

**v5.22.0** —— 赛程编排工作台 P1+P2：赛季规则可编辑并带 dryRun 影响预览；计划内钉子（`schedule_pin`）在求解、hash/CAS 与 publish 中生效，钉子冲突按有效池/容量/最小间隔预检；板面可钉住场次并解释当前落位的 blockers 与替代档位。完整条目见 [VERSIONS.md](VERSIONS.md)。
