# v5.14.0 管理端阵容「较上场」差异 · 实现计划

> 2026-11-28 起草。范围：只做 whl-tournament。
> 2026-11-29 复核：HEAD `86868e9` → `26c420b`（4 个排期/顶栏提交），lineup 相关文件未动，`worker/routes/admin/scoring.ts:831`、`src/pages/MatchesTab.tsx:1437`、`src/components/LineupView.tsx:69` 行号不变；版本仍是 5.13.1。
> 判级：**minor**（新增用户可见能力，口径见 `VERSIONS.md`「判级口径」）。package.json `5.13.1` → `5.14.0`。
> 术语以根目录 `GLOSSARY.md` 的「阵容与战术」「场次状态」两节为准。

## 0. 目标

1. 管理端单场阵容备案（比赛列表 →「阵容」→ `LineupPanel`）能看出本场相对**上一场**的变化：首发换了几人、谁上谁下、替补换了谁、战术码变没变。
2. 小改逐人标「新」；大改不逐人标，给加粗摘要 + 下场名单，避免满屏记号。
3. 不加迁移、不改教练端提交与公开端 lineup 接口；上一场完全由现有 `tactic_submission` 历史推导。

## 1. 裁决（F 表）

| # | 议题 | 裁决 | 依据 |
|---|---|---|---|
| F1 | 上一场 | 该队本场之前最近一场**已结束**的场次，跨赛事，按结束时间倒序；排除本场、排除草稿赛事；本场已结束时只取结束时间更早的（同刻按场次 id 小）。正在踢的那场不算，等它结束 | 用户口径「最近一场结束的比赛」；结束时间自 `0006` 起终场写入，改判会刷新 |
| F2 | 上一场没交阵容 | 往前落到该队最近一份交的阵容（等于那场沿用的阵容）；按结束时间倒序 join 提交，天然跳过没交的场次 | 沿用链的既有语义（`worker/routes/public.ts:1014` `buildTeamTactics`），不另算 |
| F3 | 看哪些 | 首发换人 + 替补换人 + 阵型 + 战术码；不拆防线高度/推进方式/角色 | 用户口径：阵型与战术参数的变化都反映在战术码里 |
| F4 | 战术码 | 只提示「变了 / 没变 / 上一场没存码」；不并列旧码、不解码参数 | 用户口径：只提示变/没变 |
| F5 | 分级 | 没变 / 小改（阵型没变且首发换 ≤3 人）/ 大改（阵型变了或首发换 ≥4 人）/ 换血（大改里继续出战 ≤2 人）。大改首发不标「新」，仍列下场；替补的「（新）」保留 | 用户口径：「2，而且一旦阵型改变，一定是有较大变动」 |
| F6 | 摆法 | 方案 1：就地标记 + 摘要行 + 下场行，不做单独对比块 | 管理端备案是「扫一眼查漏」，就地标记不用来回对照 |
| F7 | 样式 | 不改 `src/styles.css`，只用现有 `.muted` 与 `<b>` | 本轮不需要新样式；排期 WIP 已随 `cdc3de3` 落库，不再有混提交风险 |
| F8 | 明确不做 | 新表/迁移；教练端提交与公开端 lineup 接口；多基准切换（较上赛季、较同赛事）；阵容导出 | 控制本轮半径 |

## 2. 上一场怎么找

先取本场状态与结束时间：

```sql
SELECT m.status, m.finished_at FROM match m WHERE m.id = ?
```

再找该队上一场交的阵容（绑定：team_id, mid, curFinishedAt, curFinishedAt, curFinishedAt, mid）：

```sql
SELECT ts.form, ts.slots_json, ts.code
FROM tactic_submission ts
JOIN match m ON m.id = ts.match_id
JOIN stage s ON s.id = m.stage_id
JOIN tournament t ON t.id = s.tournament_id
WHERE ts.team_id = ?
  AND ts.match_id <> ?
  AND m.status = 'finished'
  AND m.finished_at IS NOT NULL
  AND t.status <> 'draft'
  AND (? IS NULL
       OR m.finished_at < ?
       OR (m.finished_at = ? AND m.id < ?))
ORDER BY m.finished_at DESC, m.id DESC
LIMIT 1
```

边界：

| 场景 | 口径 |
|---|---|
| 本场未开打 / 进行中 | 取该队最近一场已结束的场次（正在踢的那场不算） |
| 本场已结束（翻旧场次） | 只取结束时间早于本场；同刻按场次 id |
| 上一场没交阵容 | 往前落到更早一份，等于那场沿用的阵容 |
| 首场 / 没有已结束场次 | 没有上一场 → 不显示对比 |
| 上一场没存战术码 | 显示「上一场没存战术码」 |
| 首发不足 11（旧数据不全） | 按球员 id 比对，不套 11 人假设 |
| 球员改名/换号 | 按球员 id 认人；名字/号码现查 player 表（显示最新值，已删给 null）——`tactic_submission` 不存历史名号，F8 不新增表 |
| 两回合 | 次回合的上一场可能正是首回合 |
| 改判 | 结束时间刷新，上一场可能变成被改判那场；概率低，接受 |
| 草稿赛事 | 草稿赛事里的场次不算上一场；本场在草稿赛事里照常显示 |

## 3. 差异与分级

```ts
interface LineupDiffPlayerDTO {
  playerId: number;
  name: string | null;
  number: string | null;
  position?: string;            // 仅首发有
}
interface LineupDiffDTO {
  formChanged: boolean;
  codeChanged: boolean | null;  // null = 上一场没存码
  inStarters: LineupDiffPlayerDTO[];   // 本场有、上一场没有
  outStarters: LineupDiffPlayerDTO[];  // 上一场有、本场没有
  inBench: LineupDiffPlayerDTO[];
  outBench: LineupDiffPlayerDTO[];
}
```

`classifyLineupDiff(diff)`：

- `none`：首发、替补都没换，阵型没变，码没变。
- `overhaul`：大改且继续出战 ≤2。
- `big`：阵型变了，或首发换 ≥4 人。
- `small`：其余有变化的情况。

摘要文案（摘要行放在队名/阵型下）：

| 档位 | 文案 |
|---|---|
| `none` | `较上场：没变`（`.muted`） |
| 只变码 | `较上场：人没变 · 战术码变了` |
| `small` | `较上场：首发换 2 人 · 替补 +1/−1 · 战术码变了` |
| `big` | **`较上场：首发换 6 人（5 人继续出战）`** |
| `overhaul` | **`较上场：几乎全换（只剩 1 人继续出战）`** |

- 阵型变了时，末段写「阵型变了」，不再重复「战术码变了」。
- 上一场没存码时，末段写「上一场没存战术码」。
- 0 变化的段省略（不写「首发换 0 人」「替补 +0/−0」）。

标记：

- 小改：首发的新面孔标「新」，下一行 `下场：郑十（CB）、吴七（ST）`；替补新增名字后加「（新）」，有替补出再补一行 `替补出：王五`。
- 大改/换血：首发不标「新」，仍列下场；替补的「（新）」保留。

## 4. 改动清单

| 文件 | 改动 |
|---|---|
| `shared/types.ts` | 新增 `LineupDiffPlayerDTO` / `LineupDiffDTO`；`AdminMatchLineupDTO` 增 `homeDiff` / `awayDiff`（`LineupDiffDTO \| null`） |
| `shared/lineupDiff.ts`（新） | 纯函数 `diffLineupSlots(prev, cur)`（按球员 id 比对）与 `classifyLineupDiff(diff)` |
| `worker/lib/lineupDiff.ts`（新） | `loadPrevLineup(db, matchId, teamId)`：本场状态 → 上一场 SQL → `parseSlotsJson`（`worker/lib/lineup.ts:33`）→ 补球员名；`loadLineupDiff(db, matchId, teamId, cur)` |
| `worker/routes/admin/scoring.ts:831` | 现有 `Promise.all` 补主客 diff，返回 `homeDiff` / `awayDiff`（`lineup.home` 为 null 时给 null） |
| `src/components/LineupView.tsx` | `LineupSide` 增 `diff` prop：摘要行、首发「新」、下场行、替补「（新）」/替补出行；`LineupGrid` 透传 |
| `src/pages/MatchesTab.tsx:1437` | `LineupPanel` 把 `data.homeDiff` / `data.awayDiff` 传给 `LineupGrid` |
| `tests/lineupDiff.test.ts`（新） | 纯函数与分级：没变 / 换 1 人 / 换 3 人 / 换 4 人 / 阵型变 / 换血 / 没存码 / 旧数据缺人 |
| `tests/admin.lineupDiff.routes.test.ts`（新） | 上一场选择：最近结束、跳过没交的场次、跨赛事、排除草稿、翻旧场次、没有上一场；端点字段 |
| `package.json` / `VERSIONS.md` | 5.13.1 → 5.14.0；VERSIONS 增行（minor：新增用户可见能力） |
| `GLOSSARY.md` | 已落「阵容与战术」「场次状态」两节 |

## 5. 验收

1. `npm run typecheck` 0 error；`npm run test` 全绿且用例数不低于改动前基线；`npm run build` 成功。
2. 新增测试覆盖 §2 边界表与 §3 四档分级。
3. 无迁移：`tests/d1.ts` 的 `MIGRATION_FILES` 不变。
4. 手工过一遍（至少）：换 1 人、阵型变、首发换 5 人、换血、本场没交阵容、翻旧场次、两回合、草稿赛事。
5. 回退：去掉 `homeDiff` / `awayDiff` 与渲染分支即可，无数据影响。

## 6. 风险

- 改判刷新结束时间，可能把被改判那场变成上一场；概率低，规则说得通。
- 大改不标「新」，读者要从下场名单反推谁补上来；如果反馈不直观，再补「上场」名单。
- 旧阵容没存码只能给「没存码」，给不了「没变」。
- `src/styles.css` 本轮不改（排期改动已随 `cdc3de3`/`26c420b` 落库，工作区干净；仍不需要新样式，靠现有类与 `<b>`）。

## 7. 待办

- [ ] S1 `shared/types.ts` + `shared/lineupDiff.ts`（纯比对与分级）
- [ ] S2 `worker/lib/lineupDiff.ts` 上一场加载 + 管理端端点
- [ ] S3 `LineupView.tsx` / `MatchesTab.tsx` 渲染
- [ ] S4 纯函数测试
- [ ] S5 端点测试
- [ ] S6 三绿门禁
- [ ] S7 `VERSIONS.md` + `package.json`
- [ ] S8 手工过一遍八类场景
