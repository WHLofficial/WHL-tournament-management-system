# whl-cpu-tail

按接口看 Cloudflare Workers 的真实 CPU time。一个 Tail Worker 同时消费 `tour` 和 `whl-club` 的 invocation 事件，写进 Analytics Engine 数据集 `whl_cpu`；用 SQL 按 `worker + route + method + limit` 聚合。

> **分支状态（`feat/free-phase2`）**：生产 `wrangler.jsonc` 已移除 `tail_consumers`；本分支**不部署**监控 Worker 与数据集（`whl-cpu-tail`、`whl_cpu` 不由本分支创建）。日后回到 Paid 需要恢复 CPU 采样时，手动执行下面的部署步骤并把 `tail_consumers` 加回主 Worker 后重新部署。监控代码保留在本目录，不随分支删除。

## 为什么不用 Workers Metrics

Cloudflare 自带的 Workers Metrics 只有整体 CPU 分位，**不能按 URL/path 拆**；GraphQL Analytics 也没有 URL 维度。Tail Worker 的 `TraceItem` 带 `cpuTime` / `wallTime` / `scriptName` / `request.url`，这是拿到 per-request CPU 的直接来源。

## 文件

- `monitoring/cpu-tail/src/index.ts`：`tail()` 接收事件，归一化路径（数字/UUID → `:id`），写 Analytics Engine。
- `monitoring/cpu-tail/wrangler.jsonc`：Worker `whl-cpu-tail`，绑定数据集 `whl_cpu`。
- `scripts/cpu-report.mjs`：查询并打印 top 接口；支持 `--hours` / `--worker` / `--min` / `--json`。

## 部署

Tail Worker 必须先存在，生产者才能挂 `tail_consumers`：

```bash
npx wrangler deploy -c monitoring/cpu-tail/wrangler.jsonc
```

然后在生产 Worker 的 `wrangler.jsonc` 加：

```jsonc
"tail_consumers": [{ "service": "whl-cpu-tail" }]
```

并重新部署该 Worker。当前只接 `tour`；验证有数据后再给 `whl-club` 加同一条。

## 查询

本地已 `npx wrangler login` 时，脚本会直接复用 wrangler 的 OAuth token（只读本地配置，不打印）；CI 或换机器时再用 API Token：Dashboard → My Profile → API Tokens → Create Custom Token，权限 `Account → Account Analytics → Read`。

```bash
npm run cpu:report -- --hours 1
npm run cpu:report -- --hours 0.25 --worker tour --min 10
npm run cpu:report -- --hours 24 --worker whl-club --json
```

也可以直接在 Dashboard 的 Analytics Engine SQL 编辑器跑：

```sql
SELECT
  blob1 AS worker,
  blob2 AS route,
  blob3 AS method,
  blob5 AS limit,
  sum(_sample_interval) AS requests,
  sum(double1 * _sample_interval) / sum(_sample_interval) AS avg_ms,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50,
  quantileExactWeighted(0.95)(double1, _sample_interval) AS p95,
  quantileExactWeighted(0.99)(double1, _sample_interval) AS p99,
  max(double1) AS max_ms,
  sumIf(_sample_interval, double1 >= 10) AS over_10ms
FROM whl_cpu
WHERE timestamp >= NOW() - INTERVAL '60' MINUTE
GROUP BY blob1, blob2, blob3, blob5
ORDER BY over_10ms DESC, p99 DESC
LIMIT 30
```

## 数据形状

- `indexes`: `[scriptName]`（分片/采样按 Worker）
- `blobs`: `[scriptName, route, method, outcome, limit]`
- `doubles`: `[cpuTime, wallTime]`，单位 ms
- 路径中的数字/UUID 段归一化成 `:id`；query 只保留 `limit`，不记录 header/IP/body。

## 手动覆盖

Tail 只记录真实 invocation；低频接口 24h 内可能没有数据。用 sweep 强制打一遍（自动加 `?cb=` 绕过边缘缓存）：

```bash
# 公开接口，3 轮
npm run cpu:sweep -- --scope public --repeat 3

# 管理端需要登录态；Cookie 只放请求头、不打印
WHL_COOKIE='whl_session=...' npm run cpu:sweep -- --scope admin --repeat 2
```

清单在 `scripts/cpu-sweep.paths.json`，只放 GET；写接口不要放进去。打完后等几秒再跑 `npm run cpu:report`。

## 限制与回滚

- **Tail Workers 仅 Workers Paid/Enterprise 可用**。用户当前 Paid 到 2027-01-04；降 Free 前必须摘掉 `tail_consumers` 并重新部署生产 Worker，再删除 `whl-cpu-tail`。
- Analytics Engine：单次 invocation 最多 250 个数据点（Tail Worker 通常一次一条事件）；数据保留 3 个月。当前 100% 写入，流量大时再加确定性采样 + 权重。
- 回滚：删生产 Worker `wrangler.jsonc` 的 `tail_consumers` → 重新部署；`npx wrangler delete whl-cpu-tail`。`whl_cpu` 数据集可留可删。
