# 次回合三态比分展示 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 两回合淘汰赛的次回合在赛程行、轮次分享卡、单场分享卡上，未开赛显示「首回合 y:x」、进行中显示实时「总比分 y:x」、完赛显示「总比分 y:x」，全部按次回合主队视角；管理端对阵牌同样补齐三态，但按行（首回合）视角显示，保证数字与左右列同向。

**Architecture:** 文案只在两处产出——`src/lib/share.ts` 的纯函数（分享卡）与 `src/components/MatchScore.tsx` 的 `secondLegNote`（React 赛程行）；绘制层（`drawMatchLine` / `drawRoundCard` / `drawMatchCard`）只消费文案，不重算比分。`slotScoreLabel` 按同一视角公式翻转。视角公式唯一：总比分 `leg2.scoreHome + leg1.scoreAway : leg2.scoreAway + leg1.scoreHome`，首回合对调为 `leg1.scoreAway:leg1.scoreHome`。

**Tech Stack:** TypeScript、React、vitest + jsdom（仓库手搓 `react-dom/client` 根节点，无 @testing-library）、canvas 2d。

**Spec:** `docs/superpowers/specs/2026-12-13-second-leg-tie-display-design.md`

## Global Constraints

- 三态文案固定：`首回合 y:x`（次回合 pending）、`总比分 y:x`（次回合 live/finished）；两者互斥。
- 副行纵向顺序：第 1 行首回合或总比分 → 第 2 行 `点球 a:b` →（轮次卡待开赛）开球时刻；有副注时后续行整体下移 23px。
- 纯文本、无图标/颜色区分；赛程行用现有 `mr-sub` 样式，分享卡 20px、`ink(0.65)`、600 字重。
- 轮空（`BYE_NOTE`）、缺 leg1、leg1 任一方比分 `null` → 不显示副注。
- 点球视角：视角 2 优先次回合点球，否则首回合对调；视角 1 保持现值（先 leg1 原样，再 leg2 原样）。
- 不改比分录入、晋级判定、卡片宽高常量、CSS；不动首回合行/块。
- 中文文案与提交信息；不 push；每个任务独立提交。

## Review Focus

- 次回合 pending 却算出总比分（或 live 却退回首回合）——三态互斥的边界，`tests/share.tie.test.ts` 的 `secondLegNote` 用例与 `tests/public.schedule.ui.test.tsx` 两条 UI 用例钉住。
- 缺 leg1 / leg1 无比分时编出「首回合 -:-」——`secondLegNote` 的 null 用例钉住。
- 轮空行冒出「首回合」副注——`tests/match-score.note.test.ts` 钉住。
- 次回合已有点球且 live/完赛：副行顺序须为「总比分 → 点球」——`tieScoreLabel(..., 2)` 点球用例钉住。
- 单回合轮次（leg 全 null）的轮次卡：不得出现任何副注——`secondLegNote` 缺 leg 用例与既有 `roundCardSections` 用例钉住。被截断到 12 场的轮次卡只是不画多余行，副注仍按 `data.matches` 全量数据出现（数据在手就该显示）。

---

### Task 1: 分享卡文案纯函数（视角 + live 聚合 + 次回合副注）

**Files:**
- Modify: `src/lib/share.ts:101-163`
- Test: `tests/share.tie.test.ts`

**Interfaces:**
- Produces:
  - `tieScoreLabel(legs: ShareMatch[], perspective?: 1 | 2): string | null`（默认 1，保持旧值）
  - `tieAggregate(legs: ShareMatch[]): { home: number; away: number } | null`（`leg2.status !== "pending"` 且有四个比分即可）
  - `secondLegNote(legs: ShareMatch[]): string | null`

- [ ] **Step 1: 写失败测试**

在 `tests/share.tie.test.ts` 的 `tieScoreLabel` describe 内追加两个用例，`tieAggregate` 内追加一个，文件末尾新增 `secondLegNote` describe（import 里加 `secondLegNote`）：

```ts
it("perspective=2：首回合与总比分都按次回合主队视角", () => {
  expect(tieScoreLabel([leg(1, 2, 1), leg(2, 0, 3)], 2)).toBe(
    "首回合 1:2 · 次回合 0:3 · 总比分 1:5",
  );
});

it("perspective=2：点球优先取次回合的一侧", () => {
  expect(
    tieScoreLabel(
      [leg(1, 1, 1, { penHome: 5, penAway: 4 }), leg(2, 2, 2, { penHome: 4, penAway: 3 })],
      2,
    ),
  ).toBe("首回合 1:1 · 次回合 2:2 · 总比分 3:3 · 点球 4:3");
});

it("次回合 live 时按实时比分汇总", () => {
  expect(tieAggregate([leg(1, 2, 1), leg(2, 1, 0, { status: "live" })])).toEqual({
    home: 2,
    away: 2,
  });
});

describe("secondLegNote", () => {
  it("未开赛露首回合（次回合主队视角）", () => {
    expect(secondLegNote([leg(1, 2, 1), leg(2, null, null, { status: "pending" })])).toBe(
      "首回合 1:2",
    );
  });

  it("进行中与完赛露总比分", () => {
    expect(secondLegNote([leg(1, 2, 1), leg(2, 1, 0, { status: "live" })])).toBe("总比分 2:2");
    expect(secondLegNote([leg(1, 2, 1), leg(2, 0, 3)])).toBe("总比分 1:5");
  });

  it("缺首回合或首回合无比分返回 null", () => {
    expect(secondLegNote([leg(2, 0, 3)])).toBeNull();
    expect(secondLegNote([leg(1, null, null), leg(2, 0, 3)])).toBeNull();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/share.tie.test.ts`
Expected: FAIL（`secondLegNote` 未导出；`tieScoreLabel` 第二参数不生效；live 聚合返回 null）

- [ ] **Step 3: 实现**

`src/lib/share.ts`：
- `tieScoreLabel` 增加 `perspective: 1 | 2 = 1` 第二参数。数字取值统一走 `const v = (x: number | null) => (x == null ? "-" : String(x))`；`perspective === 2` 时首回合文本为 `` `首回合 ${v(leg1.scoreAway)}:${v(leg1.scoreHome)}` ``，总比分为 `` `总比分 ${leg2.scoreHome + leg1.scoreAway}:${leg2.scoreAway + leg1.scoreHome}` ``，点球优先 `leg2.penHome/penAway`、否则用 leg1 点球对调；`perspective === 1` 保持现有文本与点球优先级（先 leg1 原样、再 leg2 原样）。
- `tieAggregate` 把 `if (leg1.status !== "finished" || leg2.status !== "finished") return null;` 改为 `if (leg2.status === "pending") return null;`，其余（四分值判空、次回合视角求和）不动。
- 新增：

```ts
/** 次回合行副注：已开打给总比分，未开赛给首回合（均为次回合主队视角） */
export function secondLegNote(legs: ShareMatch[]): string | null {
  const leg1 = legs.find((l) => l.leg === 1);
  const leg2 = legs.find((l) => l.leg === 2);
  if (!leg1 || !leg2) return null;
  const agg = tieAggregate(legs);
  if (agg) return `总比分 ${agg.home}:${agg.away}`;
  if (leg1.scoreHome == null || leg1.scoreAway == null) return null;
  return `首回合 ${leg1.scoreAway}:${leg1.scoreHome}`;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/share.tie.test.ts`
Expected: PASS（原有 5 条 + 新增 6 条）

- [ ] **Step 5: 提交**

```bash
git add src/lib/share.ts tests/share.tie.test.ts
git commit -m "feat(share): 两回合文案支持次回合视角与实时总比分"
```

---

### Task 2: 赛程行副注（MatchScore + 三处调用点）

**Files:**
- Modify: `src/components/MatchScore.tsx:27-47`（新增 `secondLegNote`，`MatchScore` 改 `tie` 入参；`computeAgg` 保留）
- Modify: `src/pages/PublicTournament.tsx:12` `:489` `:611-637` `:677` `:694` `:706`
- Modify: `src/pages/MatchesTab.tsx:4` `:611` `:703-721` `:753`
- Modify: `src/pages/PublicMatchDetail.tsx:237`
- Test: `tests/match-score.note.test.ts`（新建）、`tests/public.schedule.ui.test.tsx`

**Interfaces:**
- Consumes: 无
- Produces: `secondLegNote(m: MatchDTO, roundList: MatchDTO[]): string | null`；`MatchScore({ m, tie }: { m: MatchDTO; tie: string | null })`

- [ ] **Step 1: 写失败测试**

新建 `tests/match-score.note.test.ts`：

```ts
import { describe, expect, it } from "vitest";
import { secondLegNote } from "../src/components/MatchScore";
import type { MatchDTO } from "../shared/types";

const m = (over: Partial<MatchDTO> = {}): MatchDTO => ({
  id: 1,
  stageId: 9,
  round: 1,
  slot: 1,
  treeNo: null,
  leg: null,
  homeEntryId: null,
  awayEntryId: null,
  homeTeamName: null,
  awayTeamName: null,
  scoreHome: null,
  scoreAway: null,
  penHome: null,
  penAway: null,
  status: "pending",
  winnerEntryId: null,
  note: null,
  ...over,
});

const leg1 = m({ id: 11, slot: 1, leg: 1, scoreHome: 2, scoreAway: 1, status: "finished" });

describe("secondLegNote", () => {
  it("次回合未开赛：首回合按次回合主队视角对调", () => {
    expect(secondLegNote(m({ id: 12, slot: 1, leg: 2 }), [leg1])).toBe("首回合 1:2");
  });

  it("次回合 live / finished：总比分为次回合主队视角", () => {
    expect(
      secondLegNote(m({ id: 12, slot: 1, leg: 2, status: "live", scoreHome: 1, scoreAway: 0 }), [leg1]),
    ).toBe("总比分 2:2");
    expect(
      secondLegNote(
        m({ id: 12, slot: 1, leg: 2, status: "finished", scoreHome: 0, scoreAway: 3 }),
        [leg1],
      ),
    ).toBe("总比分 1:5");
  });

  it("首回合行、缺首回合、轮空：不出副注", () => {
    expect(secondLegNote(leg1, [leg1])).toBeNull();
    expect(secondLegNote(m({ id: 12, slot: 1, leg: 2 }), [])).toBeNull();
    expect(secondLegNote(m({ id: 13, slot: 1, leg: 2, note: "轮空" }), [leg1])).toBeNull();
  });
});
```

在 `tests/public.schedule.ui.test.tsx` 的 `RoundMatches（赛程行渲染）` describe 内追加：

```ts
it("次回合未开赛：副行显示首回合比分（次回合主队视角）", () => {
  renderRound("elim", [
    match({ id: 81, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
    match({ id: 82, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1, homeTeamName: "上海", awayTeamName: "北京" }),
  ]);
  const row = blocks()[1].rows[0];
  expect(row.textContent).toContain("首回合 1:2");
  expect(row.textContent).not.toContain("总比分");
});

it("次回合进行中：副行显示实时总比分", () => {
  renderRound("elim", [
    match({ id: 83, slot: 1, leg: 1, homeEntryId: 1, awayEntryId: 2, homeTeamName: "北京", awayTeamName: "上海", scoreHome: 2, scoreAway: 1, status: "finished", winnerEntryId: 1 }),
    match({ id: 84, slot: 1, leg: 2, homeEntryId: 2, awayEntryId: 1, homeTeamName: "上海", awayTeamName: "北京", scoreHome: 1, scoreAway: 0, status: "live" }),
  ]);
  const row = blocks()[1].rows[0];
  expect(row.textContent).toContain("总比分 2:2");
  expect(row.textContent).not.toContain("首回合");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/match-score.note.test.ts tests/public.schedule.ui.test.tsx`
Expected: FAIL（`secondLegNote` 未导出；两条 UI 用例找不到副注文本）

- [ ] **Step 3: 实现**

`src/components/MatchScore.tsx`：保留 `computeAgg`（`PublicTournament.tsx:80` 的 `matchupWinnerId` 仍用），新增：

```ts
/** 次回合行副注：未开赛给首回合比分，已开打给总比分（均按次回合主队视角） */
export function secondLegNote(m: MatchDTO, roundList: MatchDTO[]): string | null {
  if (m.leg !== 2 || m.note === BYE_NOTE) return null;
  const leg1 = roundList.find(
    (x) => x.id !== m.id && x.slot === m.slot && x.leg === 1 && x.note !== BYE_NOTE,
  );
  if (!leg1 || leg1.scoreHome == null || leg1.scoreAway == null) return null;
  if (m.status === "pending" || m.scoreHome == null || m.scoreAway == null) {
    return `首回合 ${leg1.scoreAway}:${leg1.scoreHome}`;
  }
  return `总比分 ${m.scoreHome + leg1.scoreAway}:${m.scoreAway + leg1.scoreHome}`;
}
```

`MatchScore` 签名改为 `({ m, tie }: { m: MatchDTO; tie: string | null })`，把 `{agg && !bye && <span className="mr-sub">总比分 {agg[0]}:{agg[1]}</span>}` 换成 `{tie && !bye && <span className="mr-sub">{tie}</span>}`。

调用点：
- `PublicTournament.tsx`：`PublicMatchRow` 的 `agg: [number, number] | null` 改成 `tie: string | null` 并传给 `<MatchScore m={m} tie={tie} />`；平铺分支 `tie={secondLegNote(m, rows)}`；首回合块 `tie={null}`；次回合块 `tie={secondLegNote(p.leg2!, rows)}`；「进行中」区 `tie={null}`；import 改为 `{ MatchScore, computeAgg, secondLegNote }`（`computeAgg` 仍被 `matchupWinnerId` 使用）。
- `MatchesTab.tsx`：`MatchRow` 的 `agg` 参数/类型改为 `tie: string | null`，`<MatchScore m={m} tie={tie} />`；`renderRow` 传 `tie={roundList ? secondLegNote(m, roundList) : null}`；import 改为 `{ MatchScore, secondLegNote }`。
- `PublicMatchDetail.tsx:237`：`<MatchScore m={m} tie={null} />`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/match-score.note.test.ts tests/public.schedule.ui.test.tsx`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/components/MatchScore.tsx src/pages/PublicTournament.tsx src/pages/MatchesTab.tsx src/pages/PublicMatchDetail.tsx tests/match-score.note.test.ts tests/public.schedule.ui.test.tsx
git commit -m "feat(schedule): 次回合行显示首回合比分或实时总比分"
```

---

### Task 3: 分享卡绘制接线（轮次卡 / 单场卡 / 对阵行）

**Files:**
- Modify: `src/lib/share.ts:649-752`（`drawMatchLine`）、`:1001-1011`（`drawRoundCard` 行构建）、`:813`（`drawMatchCard` 的 tie）

**Interfaces:**
- Consumes: Task 1 的 `tieScoreLabel(legs, perspective)`、`secondLegNote(legs)`
- Produces: 无新导出（`drawRoundCard` / `drawMatchCard` 签名不变）

- [ ] **Step 1: 改 `drawMatchLine` 副注为三态**

把 `if (tieNote && m.status === "finished")` 的条件去掉，改为 `if (tieNote)`：`tieNote` 画在 `subY`；`pending && kickoff` 的 `fillText(m.kickoff, cx, subY)` 改为 `subY + (tieNote ? 23 : 0)`；`hasPen` 且无 `tieNote` 时仍画 `subY`，有 `tieNote` 时画 `subY + 23`；事件摘要 `const sumY = subY + (tieNote ? 23 : 0);`。

- [ ] **Step 2: 改 `drawRoundCard` 的次回合段副注来源**

`if (sec.label === "次回合" && m.slot != null)` 块内删掉 `tieAggregate` 计算，改为 `const tieNote = secondLegNote(legsBySlot.get(m.slot) ?? []) ?? undefined;`（`advance` 公式不变，仍 `matchLineAdvance(sums) + (tieNote ? 23 : 0)`）。

- [ ] **Step 3: 改 `drawMatchCard` 的视角**

`:813` 改为 `const tie = data.tieLegs && data.tieLegs.length >= 2 ? tieScoreLabel(data.tieLegs, m.leg === 2 ? 2 : 1) : null;`（其余 pending `vs` / 副注 `cy + 58` / live `subY = tie ? cy + 88 : cy + 58` 分支不动）。

- [ ] **Step 4: 验证**

Run: `npm run typecheck && npx vitest run tests/share.tie.test.ts tests/public.schedule.ui.test.tsx`
Expected: typecheck 无输出错误、全部 PASS

- [ ] **Step 5: 提交**

```bash
git add src/lib/share.ts
git commit -m "feat(share): 轮次卡与单场卡按三态绘制次回合副注"
```

---

### Task 4: 管理端淘汰赛对阵牌补齐三态（视角修正：与行同向）
### Task 4: 管理端淘汰赛对阵牌补齐三态（视角修正：与行同向）

> 评审修正（2026-12-13）：本表行主客取 `legs[0]`（首回合），首轮还是可改位的草稿落位；原计划「文案翻成次回合视角」会让数字与左右列反向。最终保留行（首回合）视角，只补 pending 的「首回合 x:y」，live/完赛的总比分与列同向。测试期望相应为 `首回合 2:1 · 次回合 1:1 · 总比分 3:2`、`首回合 2:0 · 次回合 1:0 · 总比分 2:1`、`首回合 2:1`。

**Files:**
- Modify: `src/components/KnockoutStageView.tsx:106-134`（`slotScoreLabel`）
- Test: `tests/schedule.knockout.ui.test.tsx`

**Interfaces:**
- Consumes: 视角公式（首回合对调、总比分次回合视角）
- Produces: 无签名变化（`slotScoreLabel(legs: MatchDTO[]): string`）

- [ ] **Step 1: 写失败测试**

`tests/schedule.knockout.ui.test.tsx`：把第 5 行的 `import KnockoutStageView from "../src/components/KnockoutStageView";` 改为 `import KnockoutStageView, { slotScoreLabel } from "../src/components/KnockoutStageView";`，新增 describe：

```ts
describe("slotScoreLabel 视角", () => {
  it("两回合完赛：首回合对调、总比分按次回合主队视角", () => {
    const legs = [
      match({ id: 1, leg: 1, scoreHome: 2, scoreAway: 1, status: "finished" }),
      match({ id: 2, leg: 2, scoreHome: 1, scoreAway: 1, status: "finished" }),
    ];
    expect(slotScoreLabel(legs)).toBe("首回合 1:2 · 次回合 1:1 · 总比分 2:3");
  });

  it("次回合进行中：带实时总比分", () => {
    const legs = [
      match({ id: 1, leg: 1, scoreHome: 2, scoreAway: 0, status: "finished" }),
      match({ id: 2, leg: 2, scoreHome: 1, scoreAway: 0, status: "live" }),
    ];
    expect(slotScoreLabel(legs)).toBe("首回合 0:2 · 次回合 1:0 · 总比分 1:2");
  });

  it("次回合未开赛：只出首回合（对调后）", () => {
    const legs = [
      match({ id: 1, leg: 1, scoreHome: 2, scoreAway: 1, status: "finished" }),
      match({ id: 2, leg: 2 }),
    ];
    expect(slotScoreLabel(legs)).toBe("首回合 1:2");
  });
});
```

并把 `:266` 的期望改为 `expect(text()).toContain("首回合 1:2 · 次回合 1:1 · 总比分 2:3");`

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/schedule.knockout.ui.test.tsx`
Expected: FAIL（三例文案仍为旧视角、UI 期望不匹配）

- [ ] **Step 3: 实现**

`slotScoreLabel`：两回合分支里 `首回合` 用 `dash(leg1.scoreAway)}:${dash(leg1.scoreHome)`；`总比分` 改为 `${dash(two.scoreHome + leg1.scoreAway)}:${dash(two.scoreAway + leg1.scoreHome)}`（无 null 时直接数字）；点球优先 `two.penHome/penAway`，否则 `leg1.penHome/penAway` 对调显示。单回合分支与 `"—"` 规则不变。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/schedule.knockout.ui.test.tsx tests/share.tie.test.ts tests/public.schedule.ui.test.tsx`
Expected: PASS

- [ ] **Step 5: 全量验证**

Run: `npm run typecheck && npx vitest run`
Expected: typecheck 通过、全量测试通过

- [ ] **Step 6: 提交**

```bash
git add src/components/KnockoutStageView.tsx tests/schedule.knockout.ui.test.tsx
git commit -m "feat(knockout): 淘汰赛对阵牌总比分统一为次回合视角"
git add -f docs/superpowers/specs/2026-12-13-second-leg-tie-display-design.md docs/superpowers/plans/2026-12-13-second-leg-tie-display.md
git commit -m "docs: 次回合三态比分设计与实施计划"
```
