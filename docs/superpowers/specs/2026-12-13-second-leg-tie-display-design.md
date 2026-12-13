# 次回合三态比分展示（赛程行 + 分享卡 + 淘汰赛对阵牌）

日期：2026-12-13
状态：待批准
范围：C 方案（次回合三态 + 全站统一到次回合主队视角）

## 意图

两回合淘汰赛的次回合在三处露出比分：赛程行、轮次分享卡（整轮 / 仅次回合）、次回合单场卡。现在次回合未开赛时不带首回合比分，读者看不出带着几比几的劣势/优势；赛中以 live 比分计入的总比分只零星出现；同时「总比分」在分享卡与赛程行里分属两套视角（分享卡/管理端对阵牌用首回合主队视角，赛程行用次回合主队视角），同一轮次的数字方向相反。目标是把次回合统一成一条可心算的读法：**首回合 x:y / 总比分 x:y 一律按次回合主队视角，且三态齐全**。

## 目标

- 次回合未开赛：主比分仍「- : -」，副行显示 `首回合 y:x`（次回合主队视角）。
- 次回合进行中：主比分显示实时比分，副行显示实时 `总比分 y:x`。
- 次回合完赛：副行显示 `总比分 y:x`（与现状一致）。
- 公开赛程、管理端赛程、轮次分享卡（整轮 / 仅次回合）、次回合单场卡按次回合主队视角；管理端淘汰赛对阵牌按行（首回合）视角——该表行主客恒为首回合，数字须与列同向。

## 非目标

- 不改首回合块/首回合行（首回合行保持只显示本场比分）。
- 不改单场淘汰赛、循环赛、轮空行的展示。
- 不改管理端比分录入、事件、晋级判定等任何数据逻辑。
- 不新增视觉样式（沿用现有 `mr-sub` 与分享卡小字字号/字色），不改卡片宽度与列布局。

## 反目标

- 「首回合」与「总比分」同时出现（未开赛无总比分，完赛无需首回合）。
- live 时把总比分也算成两回合完赛（会漏掉 live 进球）。
- 为统一视角而改动比分数据本身（只改展示方向）。

## 约束

- 中文文案；`首回合 1:2` 纯文本，无图标、无颜色区分，与「总比分」同字号同字色（14px `mr-sub` / 分享卡 20px、65% 墨、600 字重）。
- 副行纵向顺序：第 1 行「首回合 x:y」或「总比分 x:y」（二选一）→ 第 2 行「点球 a:b」→（轮次卡待开赛）开球时刻。
- 视角换算：次回合主队总比分 = `leg2.scoreHome + leg1.scoreAway` : `leg2.scoreAway + leg1.scoreHome`；首回合比分对调为 `leg1.scoreAway:leg1.scoreHome`；点球优先次回合，否则首回合对调。
- 轮空（`BYE_NOTE`）、缺 leg1、leg1 无比分 → 不显示副行。
- 测试用 vitest + RTL，模块内纯函数优先；不引入 e2e 截图。

## 方案（讨论结论）

- **A 最小补洞**：只补赛程行 pending 与轮次卡次回合段，单场卡维持旧口径。改动最小，但同一场仍有两套加法，放弃。
- **B 统一分享卡与赛程行**：把次回合单场卡也改成次回合视角，赛程行/轮次卡/单场卡一致；管理端对阵牌仍旧视角。可用，但管理端赛程与分享卡对同一轮次显示相反数字，留一处裂缝。
- **C（选中）B + 管理端淘汰赛对阵牌统一**：`KnockoutStageView.slotScoreLabel` 同步改为次回合视角，所有露出面同向。代价是 `tests/schedule.knockout.ui.test.tsx` 一条期望值翻转，可接受。
  - 实施修正：该表的**行主客来自首回合**（`legs[0]`，首轮还是可改位的草稿落位），翻数字会与左右列反向（列是甲、数字按乙），评审判定为可读性缺陷。最终取值：此表保留**行（首回合）视角**，pending 仍新增「首回合 x:y」、live/完赛仍出「总比分 x:y」，同行内可直接相加、与列同向；C 的「次回合视角」只适用于本身就是次回合的露出面（赛程次回合行、仅次回合分享卡、次回合单场卡）。

## 设计

### 1. 赛程行（公开 `PublicTournament` 赛程 / 管理端 `MatchesTab`）

`src/components/MatchScore.tsx`：

- 新增 `export function secondLegNote(m: MatchDTO, roundList: MatchDTO[]): string | null`
  - `m.leg !== 2`、`m.note === BYE_NOTE` → `null`；
  - 在 `roundList` 找同 `slot`、`leg === 1`、非轮空的兄弟；`leg1.scoreHome/scoreAway` 任一为 `null` → `null`；
  - `m.status === "pending" || m.scoreHome == null || m.scoreAway == null` → `首回合 ${leg1.scoreAway}:${leg1.scoreHome}`；
  - 否则 → `总比分 ${m.scoreHome + leg1.scoreAway}:${m.scoreAway + leg1.scoreHome}`。
- `MatchScore` 的 `agg: [number, number] | null` 入参改为 `tie: string | null`，渲染 `{tie && !bye && <span className="mr-sub">{tie}</span>}`；`computeAgg` 保留（`PublicTournament.tsx:80` 的 `matchupWinnerId` 仍用它判断晋级方）。
- 调用点：`PublicTournament.tsx`（首回合行 `tie={null}`、次回合行 `tie={secondLegNote(p.leg2!, rows)}`、平铺轮 `secondLegNote(m, rows)`、live-elsewhere 行 `null`）、`MatchesTab.tsx`（`tie={roundList ? secondLegNote(m, roundList) : null}`）、`PublicMatchDetail.tsx`（`tie={null}`）。

### 2. 分享卡（`src/lib/share.ts`）

- `tieScoreLabel(legs, perspective: 1 | 2 = 1)`：`perspective === 2` 时首回合对调、总比分用次回合视角、点球优先次回合；`1` 保持现值与现测试。
- `tieAggregate(legs)`：条件从「两回合都 finished」放宽为 `leg2.status !== "pending"` 且四个比分非空（live 的比分已由接口并入）。
- 新增 `secondLegNote(legs)`：`tieAggregate` 有值 → `总比分 h:a`；否则 leg1 比分齐 → `首回合 ${leg1.scoreAway}:${leg1.scoreHome}`；否则 `null`。
- `drawMatchLine`：`tieNote` 不再限 `finished`；有 `tieNote` 时画在 `subY`（第 1 副行），开球时刻改画 `subY + 23`，点球画 `subY + 23`，事件摘要 `sumY = subY + (tieNote ? 23 : 0)`；行高 `matchLineAdvance(sums) + (tieNote ? 23 : 0)`。
- `drawRoundCard`：次回合段副注改用 `secondLegNote(legsBySlot.get(m.slot) ?? [])`。
- `drawMatchCard`：`tie = tieScoreLabel(data.tieLegs, m.leg === 2 ? 2 : 1)`；未开赛仍 `vs` + 副注 `cy + 58`（有 tie 时不画「未开打」）；live 时 `进行中` 下移到 `cy + 88`（既有 `subY` 逻辑已覆盖）。

### 3. 管理端淘汰赛对阵牌（C，实施时修正为「与行同向」）

`src/components/KnockoutStageView.tsx` `slotScoreLabel`：首回合照首回合主客、总比分按**首回合主队视角**（`leg1.scoreHome + leg2.scoreAway : leg1.scoreAway + leg2.scoreHome`）、点球优先次回合但按首回合主客对调，其余分段与「—」规则不变；pending 只出「首回合 x:y」。原因见方案 C 的实施修正：该表行主客恒取首回合，数字必须与列同向。

公开页「进行中」区块（`PublicTournament` 的 `liveElsewhere`）与赛程 tab 同口径：次回合 live 行传 `secondLegNote(m, 该轮缓存行)`，缓存未命中留空。

## 测试

- `tests/share.tie.test.ts`：`tieScoreLabel` perspective=1 三例保持；新增 perspective=2（完赛例：`首回合 1:2 · 次回合 0:3 · 总比分 1:5`）、点球视角；`tieAggregate` 新增 live 用例；`secondLegNote` pending/live/缺 leg1 三例。
- `tests/public.schedule.ui.test.tsx`：次回合 pending 行出现 `首回合 …` 且不含 `总比分`；live 行出现 `总比分 …`。
- `tests/schedule.knockout.ui.test.tsx:266` 期望值改为 `首回合 2:1 · 次回合 1:1 · 总比分 3:2`（与行主客同向）。
- `tests/public.schedule.ui.test.tsx` 增「进行中区块的次回合行进带实时总比分」。
- 全量 `npx vitest run` + `npm run typecheck`。

## 留给实现者的判断

- `drawMatchCard` 中事件区起始 `rowsStart` 的 170/140 分支维持现状（tie 与副行并存时已让出空间）。
- 单场卡 `hasSub` 的 pending 分支（有 tie 时不画「未开打」）保持，不额外加开球时刻行。
- 分享卡文案为 canvas 绘制，无 DOM 测试；以纯函数测试 + typecheck 为验收线。
