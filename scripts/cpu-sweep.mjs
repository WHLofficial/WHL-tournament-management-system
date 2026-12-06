#!/usr/bin/env node
// 手动覆盖慢接口：按清单打一遍，带 ?cb= 强制绕过边缘缓存，让请求真正进 Worker。
// Tail Worker 记录 cpuTime；打完后用 `npm run cpu:report` 看结果。
//
// 用法：
//   npm run cpu:sweep
//   npm run cpu:sweep -- --scope public --repeat 5
//   WHL_COOKIE='whl_session=...' npm run cpu:sweep -- --scope admin
//
// 只发 GET；清单里不要放有副作用的写接口。Cookie 只放请求头，不打印。

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
}

const base = arg("base", "https://tour.whleague.win").replace(/\/+$/, "");
const scope = arg("scope", "all");
const repeat = Math.min(50, Math.max(1, Math.round(Number(arg("repeat", "1")))));
const manifestPath = arg("manifest", join(here, "cpu-sweep.paths.json"));
const json = args.includes("--json");
const cacheBust = !args.includes("--no-cache-bust");
const cookie = process.env.WHL_COOKIE ?? arg("cookie", "");

if (!["public", "admin", "all"].includes(scope)) {
  console.error("--scope 只接受 public / admin / all");
  process.exit(1);
}
if (!Number.isFinite(repeat)) {
  console.error("--repeat 必须是数字");
  process.exit(1);
}
if (!existsSync(manifestPath)) {
  console.error(`清单不存在：${manifestPath}`);
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const paths =
  scope === "public"
    ? manifest.public ?? []
    : scope === "admin"
      ? manifest.admin ?? []
      : [...(manifest.public ?? []), ...(manifest.admin ?? [])];

if (scope !== "public" && !cookie) {
  console.error("提示：没有 WHL_COOKIE / --cookie，管理端请求会 401/403，只测到鉴权层。\n");
}

function withCb(path, i) {
  if (!cacheBust) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}cb=${Date.now()}-${i}`;
}

const rows = [];
let networkErrors = 0;
for (let round = 0; round < repeat; round++) {
  for (const raw of paths) {
    const url = raw.startsWith("http") ? raw : `${base}${raw}`;
    const target = withCb(url, round);
    const started = performance.now();
    try {
      const res = await fetch(target, {
        headers: cookie ? { Cookie: cookie } : undefined,
        redirect: "manual",
      });
      // 读掉 body，确保请求完整走完；这些清单都是 JSON，体积可控。
      await res.arrayBuffer();
      rows.push({
        path: raw,
        status: res.status,
        wallMs: Math.round(performance.now() - started),
      });
    } catch (e) {
      networkErrors++;
      rows.push({
        path: raw,
        status: 0,
        wallMs: Math.round(performance.now() - started),
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

if (json) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  const width = Math.max(4, ...rows.map((r) => r.path.length));
  console.log(`${scope} · ${repeat} 轮 · ${paths.length} 条路径 · ${base}${cacheBust ? " · 带 cb" : ""}`);
  console.log(`${"path".padEnd(width)}  status  wall`);
  for (const r of rows) {
    console.log(
      `${r.path.padEnd(width)}  ${String(r.status).padStart(6)}  ${String(r.wallMs).padStart(4)}ms` +
        (r.error ? `  ${r.error}` : ""),
    );
  }
}

const ok = rows.filter((r) => r.status >= 200 && r.status < 300).length;
const client = rows.filter((r) => r.status >= 400 && r.status < 500).length;
const server = rows.filter((r) => r.status >= 500).length;
console.log(
  `\n汇总：2xx ${ok} · 4xx ${client} · 5xx ${server} · 网络错误 ${networkErrors}；` +
    `等几秒后跑 npm run cpu:report -- --hours 0.25`,
);
if (scope !== "public" && !cookie && rows.some((r) => r.status === 401 || r.status === 403)) {
  console.log("管理端被鉴权挡住：请从浏览器 DevTools 复制 Cookie，设为 WHL_COOKIE 后重跑。");
}
