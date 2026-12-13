# 次回合副注露出面收敛 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 整轮分享卡次回合段未开赛不再重复首回合比分；公开单场页次回合补副注；单场页分享卡的两回合取数覆盖资格赛并按树号隔离。

**Architecture:** 在 `src/lib/share.ts` 加一个纯函数决定「整轮/仅次回合」各段的副注；把单场页取另一回合的逻辑抽成可测的 `tieLegsFor`，页面与分享卡共用同一份数据。

**Tech Stack:** React 18 + TypeScript + Vite；vitest + jsdom（react-dom/client + act 手搓根节点，仓库未装 testing-library）；canvas 分享图无 DOM 测试。

**Spec:** `docs/superpowers/specs/2026-12-13-second-leg-note-surfaces-design.md`

## Global Constraints

- 次回合视角公式：总比分 `leg2.scoreHome + leg1.scoreAway : leg2.scoreAway + leg1.scoreHome`；首回合对调 `leg1.scoreAway:leg1.scoreHome`。
- `tieSubNote` 的「pending → 首回合、否则总比分」语义保持不变。
- 只改：整轮卡次回合段、单场页、单场页分享卡取数。赛程行、仅次回合卡、管理端对阵牌不动。
- 全部中文文案；提交信息沿用 `feat(...)` / `fix(...)`。

## Review Focus

- 整轮卡 `mode === "full"` 且 pending 时不得出现任何副注；`second` 模式必须仍出「首回合」。
- 单场页只有 `leg === 2` 才显示副注；小组赛、首回合页、轮空不得出现。
- 另一回合请求失败时页面正常渲染，只是没有副注。
- 资格赛同一 slot 在不同树：副注必须只取本树数据。
- 分享卡的 `tieLegs` 必须按 leg 升序（`tieScoreLabel` 以 `legs[0]` 当首回合）。

---

### Task 1: `sectionTieNote` 与整轮卡去重

**Files:**
- Modify: `src/lib/share.ts`（`tieSubNote` 之后新增导出；`drawRoundCard` 的次回合段 `:1030-1037`）
- Test: `tests/share.tie.test.ts`

**Interfaces:**
- Consumes: `ShareMatch`、`tieSubNote(legs: ShareMatch[]): string | null`
- Produces: `sectionTieNote(mode: "full" | "first" | "second", leg: number | null, status: ShareMatch["status"], legs: ShareMatch[]): string | null`

- [ ] **Step 1: 写失败测试**

在 `tests/share.tie.test.ts` 末尾追加（fixture 复用文件内 `leg1` / `leg2` 构造方式）：

```ts
describe("sectionTieNote", () => {
  it("整轮卡次回合段未开赛不重复首回合比分", () => {
    expect(sectionTieNote("full", 2, "pending", [leg1, { ...leg2, status: "pending", scoreHome: null, scoreAway: null }])).toBeNull();
  });
  it("仅次回合卡未开赛仍印首回合", () => {
    expect(sectionTieNote("second", 2, "pending", [leg1, { ...leg2, status: "pending", scoreHome: null, scoreAway: null }])).toBe("首回合 1:2");
  });
  it("整轮卡次回合段赛中也印总比分", () => {
    expect(sectionTieNote("full", 2, "live", [leg1, { ...leg2, status: "live" }])).toBe("总比分 1:5");
  });
});
```

（`leg1` = 首回合主队 2:1、`leg2` = 次回合主队 0:3 的既有 fixture；`leg1`/`leg2` 变量名以文件现有写法为准。）

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/share.tie.test.ts`
Expected: FAIL — `sectionTieNote is not a function` / 未导出。

- [ ] **Step 3: 实现**

`src/lib/share.ts` 中新增：

```ts
/** 轮次卡某一段的副注：整轮模式的次回合段不重复上一段已有的首回合比分 */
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

`drawRoundCard` 次回合段改为：

```ts
tieNote = sectionTieNote(mode, m.leg ?? null, m.status, legsBySlot.get(m.slot) ?? []) ?? undefined;
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/share.tie.test.ts`
Expected: PASS（原有用例 + 新增 3 条）。

- [ ] **Step 5: 提交**

```bash
git add src/lib/share.ts tests/share.tie.test.ts
git commit -m "fix(share): 整轮卡次回合段未开赛不再重复首回合比分"
```

---

### Task 2: 单场页副注与分享卡取数

**Files:**
- Modify: `src/pages/PublicMatchDetail.tsx`（分享卡取数 `:170-205`；比分行 `:237`）
- Test: `tests/public.match.detail.ui.test.tsx`（新建）

**Interfaces:**
- Consumes: `secondLegNote(m: MatchDTO, roundList: MatchDTO[]): string | null`（`src/components/MatchScore.tsx`）、`matchToShare(m: MatchDTO): ShareMatch`（`src/lib/share.ts`）
- Produces: `export function tieLegsFor(m: MatchDTO, list: MatchDTO[]): MatchDTO[]`（从 `PublicMatchDetail.tsx` 导出，按 `stageId + round + treeNo + slot` 过滤、`leg` 升序、最多两条）

- [ ] **Step 1: 写失败测试**

新建 `tests/public.match.detail.ui.test.tsx`，沿用 `tests/public.schedule.ui.test.tsx` 的 `vi.hoisted` + `vi.mock("../src/api")` + `createRoot/act` 范式：

```tsx
const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

const m = (over: Partial<MatchDTO>): MatchDTO => ({
  id: 1, stageId: 7, round: 2, slot: 3, treeNo: null, leg: 2,
  homeEntryId: 11, awayEntryId: 12, homeTeamName: "甲", awayTeamName: "乙",
  scoreHome: null, scoreAway: null, penHome: null, penAway: null,
  status: "pending", winnerEntryId: null, note: null, stageKind: "elim",
  ...over,
});

function renderAt(path = "/t/1/match/2") {
  // MemoryRouter + Routes -> <Route path="/t/:id/match/:mid" element={<PublicMatchDetail />} />
}

it("淘汰赛次回合未开赛显示首回合比分", async () => {
  const leg1 = m({ id: 3, leg: 1, status: "finished", scoreHome: 2, scoreAway: 1 });
  const leg2 = m({ id: 2 });
  apiMock.mockImplementation((url: string) => {
    if (/\/matches\/\d+$/.test(url)) return Promise.resolve({ match: leg2, absences: { home: [], away: [] } });
    if (url.includes("/matches?")) return Promise.resolve({ matches: [leg1, leg2] });
    return Promise.resolve({ tournament: { name: "杯", coverUrl: null } });
  });
  await renderAt();
  expect(host?.textContent).toContain("首回合 1:2");
});

it("次回合赛中显示实时总比分", async () => {
  const leg1 = m({ id: 3, leg: 1, status: "finished", scoreHome: 2, scoreAway: 1 });
  const leg2 = m({ id: 2, status: "live", scoreHome: 1, scoreAway: 1 });
  // mock 同上，mac.ts 返回 leg2
  await renderAt();
  expect(host?.textContent).toContain("总比分 2:3");
  expect(host?.textContent).not.toContain("首回合");
});

it("tieLegsFor 只取本树同 slot 两回合并按 leg 升序", () => {
  const a = m({ id: 3, leg: 1 });
  const b = m({ id: 2 });
  const otherTree = m({ id: 9, treeNo: 2, leg: 1 });
  const otherSlot = m({ id: 8, slot: 4, leg: 1 });
  expect(tieLegsFor(b, [otherTree, b, a, otherSlot]).map((x) => x.id)).toEqual([3, 2]);
});

it("首回合页不显示对阵另一回合的副注", async () => {
  const leg1 = m({ id: 3, leg: 1, status: "live", scoreHome: 1, scoreAway: 0 });
  const leg2 = m({ id: 2 });
  // mock 同上，mac.ts 返回 leg1
  await renderAt("/t/1/match/3");
  expect(host?.textContent).not.toContain("首回合");
  expect(host?.textContent).not.toContain("总比分");
});

it("另一回合拉取失败时页面照常渲染", async () => {
  const leg2 = m({ id: 2 });
  apiMock.mockImplementation((url: string) => {
    if (/\/matches\/\d+$/.test(url)) return Promise.resolve({ match: leg2, absences: { home: [], away: [] } });
    if (url.includes("/matches?")) return Promise.reject(new Error("boom"));
    return Promise.resolve({ tournament: { name: "杯", coverUrl: null } });
  });
  await renderAt();
  expect(host?.textContent).toContain("甲"); // 队伍名照常渲染，只是没有副注
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/public.match.detail.ui.test.tsx`
Expected: FAIL —— 页面无「首回合」文本 / `tieLegsFor` 未导出。

- [ ] **Step 3: 实现取数**

`src/pages/PublicMatchDetail.tsx` 顶部导出：

```ts
export function tieLegsFor(m: MatchDTO, list: MatchDTO[]): MatchDTO[] {
  return list
    .filter(
      (x) =>
        x.stageId === m.stageId &&
        x.round === m.round &&
        (x.treeNo ?? null) === (m.treeNo ?? null) &&
        x.slot === m.slot &&
        x.leg != null,
    )
    .sort((a, b) => (a.leg ?? 0) - (b.leg ?? 0))
    .slice(0, 2);
}
```

组件内加 state 与 effect（依赖用原始值，避免每次轮询重拉）：

```ts
const [legs, setLegs] = useState<MatchDTO[]>([]);
useEffect(() => {
  if (!m || m.leg == null) { setLegs([]); return; }
  let dead = false;
  api<{ matches: MatchDTO[] }>(`/api/public/tournaments/${tid}/matches?stageId=${m.stageId}&round=${m.round}`)
    .then((b) => { if (!dead) setLegs(tieLegsFor(m, b.matches)); })
    .catch(() => { if (!dead) setLegs([]); });
  return () => { dead = true; };
}, [tid, m?.id, m?.stageId, m?.round, m?.slot, m?.treeNo, m?.leg]);
```

比分行：

```tsx
<MatchScore m={m} tie={m.leg === 2 ? secondLegNote(m, legs) : null} />
```

- [ ] **Step 4: 分享卡共用同一份数据**

把 `:176-192` 的 `stageKind === "elim"` 分支与请求删掉，改为：

```ts
const tieLegs = legs.length >= 2
  ? legs.map((x) => (x.id === m.id ? matchToShare(m) : matchToShare(x)))
  : undefined;
```

- [ ] **Step 5: 跑测试与类型检查**

Run: `npx vitest run tests/public.match.detail.ui.test.tsx tests/share.tie.test.ts && npm run typecheck`
Expected: PASS；typecheck 无输出错误。

- [ ] **Step 6: 全量回归**

Run: `npx vitest run`
Expected: 全部通过（基线 162 文件 / 2139 通过、8 跳过 + 新增用例）。若既有断言出现「整轮卡 pending 首回合」，按新规则更新该断言并在提交信息说明。

- [ ] **Step 7: 提交（含设计/计划文档）**

```bash
git add src/pages/PublicMatchDetail.tsx tests/public.match.detail.ui.test.tsx
git commit -m "feat(public): 单场页次回合补副注，分享卡两回合取数覆盖资格赛"
git add -f docs/superpowers/specs/2026-12-13-second-leg-note-surfaces-design.md docs/superpowers/plans/2026-12-13-second-leg-note-surfaces.md
git commit -m "docs: 次回合副注露出面收敛的设计与计划"
```
