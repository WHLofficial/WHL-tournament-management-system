# 次回合副注的露出面收敛（整轮卡去重 + 单场页补注 + 资格赛单场卡取数）

日期：2026-12-13
状态：待批准

## 意图

上一批已把「次回合」的比分表达统一为三种状态：未开赛露首回合比分、赛中/赛后露实时总比分。收尾时发现三处露出面不一致：

1. 整轮分享卡（首回合段 + 次回合段）里，次回合段未开赛时又印一遍「首回合 1:2」，而首回合段就在上一段，重复；
2. 公开单场详情页（`src/pages/PublicMatchDetail.tsx`）的比分行固定 `tie={null}`，次回合页没有任何副注；
3. 单场页的分享卡只在 `stageKind === "elim"` 时取另一回合，资格赛两回合被排除；且过滤只按 `slot`，资格赛多棵树同 slot 会串场。

## 目标 / 非目标

目标：

- 整轮卡次回合段：未开赛不再印「首回合 x:y」；赛中/赛后仍印「总比分 x:y」。
- 单场页次回合：补副注，规则与赛程行一致（未开赛首回合、赛中/赛后总比分）。
- 单场页分享卡：两回合取数覆盖资格赛，并按树号隔离。

非目标：

- 不改赛程页次回合行、仅次回合轮次卡（未开赛仍印首回合）、单场分享卡现有文案。
- 不改管理端对阵牌（已按行视角定稿）。
- 不动排期里的 4、7 项。

## 约束

- 现有口径：次回合视角 = `leg2.scoreHome + leg1.scoreAway : leg2.scoreAway + leg1.scoreHome`；首回合按次回合主队视角对调。
- `src/lib/share.ts` 的 `tieSubNote` 保持「pending → 首回合、否则总比分」，因为仅次回合卡与赛程行仍依赖它。
- 公开单场 DTO 已含 `stageId / round / slot / treeNo / leg / stageKind`，无需改接口。

## 方案

只加一个判定函数，让「首回合」只出现在看不到首回合比分的地方：

| 露出面 | 未开赛 | 赛中 / 赛后 |
| --- | --- | --- |
| 整轮卡 · 次回合段 | 不印副注 | 总比分 |
| 仅次回合卡 | 首回合 x:y | 总比分 |
| 赛程页次回合行 | 首回合 x:y | 总比分 |
| 单场页 · 次回合 | 首回合 x:y | 总比分 |
| 单场页分享卡 | 首回合 x:y | 总比分 |

### 实现点

1. `src/lib/share.ts` 新增导出：

   ```ts
   export function sectionTieNote(
     mode: "full" | "first" | "second",
     leg: number | null,
     status: ShareMatch["status"],
     legs: ShareMatch[],
   ): string | null {
     if (leg !== 2) return null;
     if (mode === "full" && status === "pending") return null;
     return tieSubNote(legs);
   }
   ```

   `drawRoundCard` 的「次回合」段改调它；其余不动。纯函数便于测试，也避免把 canvas 当测试面。

2. `src/pages/PublicMatchDetail.tsx`：

   - 取另一回合的条件从 `m.stageKind === "elim" && m.leg != null` 放宽为 `m.leg != null`；
   - 过滤改为 `x.stageId === m.stageId && x.round === m.round && x.treeNo === m.treeNo && x.slot === m.slot && x.leg != null`；
   - 取到的 `legs` 存 state，页面比分行 `tie={m.leg === 2 && legs.length >= 2 ? secondLegNote(m, legs) : null}`（复用 `src/components/MatchScore.tsx` 的既有函数，pending → 首回合、live/finished → 总比分）；
   - 分享卡 `tieLegs` 直接用同一份 `legs`，删掉淘汰赛专属判断。

### 测试

- `tests/share.tie.test.ts`：`sectionTieNote` 三条——整轮 pending → null；仅次回合 pending → 「首回合 1:2」；整轮 live → 「总比分 1:5」。
- 新建 `tests/public.match.detail.ui.test.tsx`（沿用 `tests/public.schedule.ui.test.tsx` 的 react-dom/client + act 范式，mock `../src/api`）：
  1. 淘汰赛次回合 pending：页面出现「首回合 1:2」；
  2. 同一场改 live：出现「总比分 2:2」且不再出现首回合；
  3. 资格赛两棵树同 slot：另一棵树的比分不得进入本场副注（断言显示本树首回合）。
- 分享卡取数属浏览器 canvas 路径，沿用既有口径：抽出的纯函数测行为，draw 路径靠 typecheck + 页面用例覆盖取数条件。

## 风险

- 单场页多一次同轮请求；失败时静默无副注，不影响页面主体（与分享卡现有降级一致）。
- 整轮卡只按 `mode === "full"` 去重，`first`/`second` 行为不变，回归面小。

## 验收

`npm run typecheck` 干净；`npx vitest run` 全量通过（基线 162 文件 / 2139 通过、8 跳过）。
