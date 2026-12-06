#!/usr/bin/env node
// 按接口聚合 Analytics Engine 的 CPU 数据。
//
// 用法：
//   CLOUDFLARE_API_TOKEN=... npm run cpu:report -- --hours 1
//   npm run cpu:report -- --hours 0.25 --worker tour --min 10
//   npm run cpu:report -- --hours 24 --worker whl-club --json
//
// Token：Dashboard → My Profile → API Tokens → Create Custom Token，
// 权限 Account → Account Analytics → Read（只读即可）。
// 也可以在 Dashboard 的 Analytics Engine SQL 编辑器里跑 README 里的同一段 SQL。

const ACCOUNT_ID =
  process.env.CLOUDFLARE_ACCOUNT_ID ?? "47f02bad5907ee6539e8aff008a01cec";

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 本地开发直接复用 `wrangler login` 的 OAuth token；CI 里用 CLOUDFLARE_API_TOKEN。
// 只读 token，不打印、不落盘。
function wranglerOAuthToken() {
  const candidates = [
    process.env.APPDATA
      ? join(process.env.APPDATA, "xdg.config", ".wrangler", "config", "default.toml")
      : "",
    join(homedir(), ".wrangler", "config", "default.toml"),
    join(homedir(), ".config", ".wrangler", "config", "default.toml"),
    join(homedir(), "AppData", "Roaming", "xdg.config", ".wrangler", "config", "default.toml"),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const m = readFileSync(file, "utf8").match(/^oauth_token\s*=\s*"([^"]+)"/m);
    if (m) return m[1];
  }
  return null;
}

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const hours = Math.min(2160, Math.max(0.05, Number(arg("hours", "1"))));
const minutes = Math.max(3, Math.round(hours * 60));
const worker = arg("worker", "all");
const min = Math.max(0, Number(arg("min", "10")));
const limit = Math.min(100, Math.max(1, Math.round(Number(arg("limit", "30")))));
const asJson = args.includes("--json");

if (!/^[a-z0-9_-]+$/i.test(worker) && worker !== "all") {
  console.error("--worker 只接受 tour / whl-club / all");
  process.exit(1);
}
if (!Number.isFinite(min) || !Number.isFinite(limit)) {
  console.error("--min / --limit 必须是数字");
  process.exit(1);
}

const token = process.env.CLOUDFLARE_API_TOKEN ?? wranglerOAuthToken();
const usingOAuth = !process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error(
    [
      "缺少 CLOUDFLARE_API_TOKEN，也没找到 wrangler 的 OAuth 登录。",
      "",
      "本地先 `npx wrangler login`，或创建一个 API Token：",
      "Dashboard → My Profile → API Tokens → Create Custom Token，",
      "权限选 Account → Account Analytics → Read，然后：",
      "",
      "  CLOUDFLARE_API_TOKEN=... npm run cpu:report -- --hours 1",
      "",
      "也可以直接在 Dashboard 的 Analytics Engine SQL 编辑器里跑 README 里的 SQL。",
    ].join("\n"),
  );
  process.exit(1);
}

const where = [`timestamp >= NOW() - INTERVAL '${minutes}' MINUTE`];
if (worker !== "all") where.push(`blob1 = '${worker}'`);

const sql = `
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
  sumIf(_sample_interval, double1 >= ${min}) AS over_min
FROM whl_cpu
WHERE ${where.join(" AND ")}
GROUP BY blob1, blob2, blob3, blob5
ORDER BY over_min DESC, p99 DESC
LIMIT ${limit}
`.trim();

const res = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "text/plain",
    },
    body: sql,
    signal: AbortSignal.timeout(20_000),
  },
);

const body = await res.json().catch(() => ({}));
if (!res.ok || body.success === false) {
  if (res.status === 401 && usingOAuth) {
    console.error("OAuth token 可能已过期：先跑 `npx wrangler whoami` 刷新，或设置 CLOUDFLARE_API_TOKEN。\n");
  }
  console.error(`Analytics Engine SQL 失败（HTTP ${res.status}）`);
  console.error(JSON.stringify(body.errors ?? body, null, 2));
  process.exit(1);
}

const rows = body.data ?? body.result?.data ?? [];
if (asJson) {
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
}
if (rows.length === 0) {
  console.log(
    `最近 ${minutes} 分钟没有数据。确认 tail_consumers 已部署、Worker 有真实流量；` +
      `数据集首次写入后才会出现。`,
  );
  process.exit(0);
}

const num = (v, digits = 1) =>
  v === null || v === undefined || v === "" ? "-" : Number(v).toFixed(digits);

const header = [
  "worker",
  "route",
  "method",
  "limit",
  "req",
  "avg",
  "p50",
  "p95",
  "p99",
  "max",
  `>${min}ms`,
];
const table = rows.map((r) => [
  r.worker,
  r.route,
  r.method,
  r.limit || "-",
  String(r.requests ?? "-"),
  num(r.avg_ms),
  num(r.p50),
  num(r.p95),
  num(r.p99),
  num(r.max_ms),
  String(r.over_min ?? "-"),
]);

const widths = header.map((h, i) =>
  Math.max(h.length, ...table.map((row) => String(row[i] ?? "").length)),
);
const line = (row) =>
  row
    .map((cell, i) => String(cell ?? "").padEnd(widths[i]))
    .join("  ")
    .trimEnd();

console.log(
  `最近 ${minutes} 分钟 · ${worker === "all" ? "全部 Worker" : worker} · 按 >${min}ms 次数排序`,
);
console.log(line(header));
console.log(widths.map((w) => "-".repeat(w)).join("  "));
for (const row of table) console.log(line(row));
