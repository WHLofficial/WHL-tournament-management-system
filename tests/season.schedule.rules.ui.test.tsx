// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { readFileSync } from "node:fs";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import { SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
import { SeasonRulesDrawer } from "../src/pages/season/SeasonRulesDrawer";
import type { OverviewDto, RuleImpactDto, SeasonRuleDto } from "../src/pages/season/data";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ApiOpts = { method?: string; body?: unknown };
let apiCalls: { path: string; method: string; body?: unknown }[] = [];
let root: Root | null = null;
let host: HTMLDivElement | null = null;

/** 金色默认规则：consecutiveHomeExempt 故意取 false，用来区分「硬编码 true」与「继承 all」 */
const DEFAULT_RULE: Omit<SeasonRuleDto, "competition"> = {
  minGapHours: 48,
  softGapHours: 64,
  reportGapHours: 72,
  consecutiveHomeExempt: false,
  lastRoundSimultaneous: true,
};

function overviewFixture(rules: SeasonRuleDto[] = [{ competition: "all", ...DEFAULT_RULE }]): OverviewDto {
  return {
    season: { id: 1, name: "S9", weeks: 31 },
    counts: { segments: 0, matches: 0, scheduled: 0, unscheduled: 0, unmatched: 0, unplayable: 0 },
    segments: [],
    placements: [],
    unmatchedMatchIds: [],
    savedSegmentIds: [],
    violations: [],
    revisions: [],
    rules,
  };
}

/**
 * 试算夹具：all 是残差桶（池容量 / 未归类），不是总数；
 * top/sub/cup 三个赛事桶相加才等于上面的 totals（before 硬 2/软 1/报告 1）。
 */
function impactFixture(
  byCompetition: RuleImpactDto["byCompetition"] = [
    { competition: "all", before: { hard: 1, soft: 0, report: 0 }, after: { hard: 0, soft: 0, report: 0 } },
    { competition: "top", before: { hard: 1, soft: 0, report: 0 }, after: { hard: 0, soft: 0, report: 0 } },
    { competition: "sub", before: { hard: 0, soft: 1, report: 1 }, after: { hard: 0, soft: 1, report: 0 } },
  ],
): RuleImpactDto {
  return {
    before: { hard: 2, soft: 1, report: 1 },
    after: { hard: 0, soft: 1, report: 0 },
    delta: { hard: -2, soft: 0, report: -1 },
    byCompetition,
  };
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`找不到按钮「${label}」，当前有：${[...document.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim()).join(" / ")}`);
  return found as HTMLButtonElement;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

/** React 受控输入：绕过 value 的 patched setter，再派发 input 事件 */
async function typeNumber(el: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

/** 第 rowIndex 行（0=all，1=top…）的第 fieldIndex 个数字输入（0=最短，1=软提醒，2=报告） */
function numberInput(rowIndex: number, fieldIndex: number): HTMLInputElement {
  const row = document.querySelectorAll(".season-rule-row")[rowIndex];
  const input = row?.querySelectorAll<HTMLInputElement>('input[type="number"]')[fieldIndex];
  if (!input) throw new Error(`找不到第 ${rowIndex} 行的第 ${fieldIndex} 个数字输入`);
  return input;
}

type DrawerHarnessProps = {
  rules: SeasonRuleDto[];
  initialImpact: RuleImpactDto | null;
  onClearImpact: () => void;
};

/** 直挂抽屉：impact 由外层 state 持有，用来验证 rules 变化时 onClearImpact 真的清掉表格 */
function DrawerHarness({ rules, initialImpact, onClearImpact }: DrawerHarnessProps) {
  const [impact, setImpact] = useState<RuleImpactDto | null>(initialImpact);
  const clear = useCallback(() => {
    setImpact(null);
    onClearImpact();
  }, [onClearImpact]);
  return (
    <SeasonRulesDrawer
      open
      rules={rules}
      busy={false}
      impact={impact}
      message={null}
      onClose={() => {}}
      onPreview={() => {}}
      onSave={() => {}}
      onClearImpact={clear}
    />
  );
}

async function mountPage(): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <FeedbackProvider>
        <MemoryRouter initialEntries={["/admin/seasons/1/schedule"]}>
          <Routes>
            <Route path="/admin/seasons/:id/schedule" element={<SeasonSchedulePage />} />
          </Routes>
        </MemoryRouter>
      </FeedbackProvider>,
    );
  });
  await flush();
}

function unmountCurrent(): void {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  // 抽屉经 Modal Portal 到 body：兜底清掉残留层与滚动锁
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
}

function installApiMock(rules?: SeasonRuleDto[], impact: RuleImpactDto = impactFixture()): void {
  apiMock.mockImplementation(async (path: string, opts?: ApiOpts) => {
    apiCalls.push({ path, method: opts?.method ?? "GET", body: opts?.body });
    if (path === "/api/admin/seasons/1/schedule") return overviewFixture(rules);
    if (path === "/api/admin/seasons/1/schedule/rules" && opts?.method === "PUT") {
      const body = opts.body as { rules: SeasonRuleDto[]; dryRun?: boolean };
      if (body.dryRun) return { ok: true, dryRun: true, impact };
      return { ok: true, rules: body.rules };
    }
    throw new Error(`unexpected api call: ${opts?.method ?? "GET"} ${path}`);
  });
}

beforeEach(() => {
  apiCalls = [];
  installApiMock();
});

afterEach(() => {
  unmountCurrent();
  vi.restoreAllMocks();
});

describe("赛季规则抽屉", () => {
  it("打开规则抽屉，试算后显示前后变化", async () => {
    await mountPage();

    await click(button("规则与约束"));
    expect(document.querySelector(".season-rule-drawer")).not.toBeNull();
    expect(document.querySelectorAll(".season-rule-row")).toHaveLength(4);

    const globalMin = document.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    expect(globalMin).not.toBeNull();
    await typeNumber(globalMin!, "36");

    await click(button("试算影响"));
    const ruleCalls = apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule/rules" && c.method === "PUT");
    expect(ruleCalls).toHaveLength(1);
    expect(ruleCalls[0].body).toEqual({
      rules: [
        { competition: "all", ...DEFAULT_RULE, minGapHours: 36 },
        { competition: "top", ...DEFAULT_RULE, minGapHours: 36 },
        { competition: "sub", ...DEFAULT_RULE, minGapHours: 36 },
        { competition: "cup", ...DEFAULT_RULE, minGapHours: 36 },
      ],
      dryRun: true,
    });
    expect(document.body.textContent).toContain("硬冲突 2 → 0");
    expect(document.body.textContent).toContain("软提醒 1 → 1");
    expect(document.body.textContent).toContain("报告 1 → 0");
  });

  it("清空数字输入不会写成 0", async () => {
    await mountPage();
    await click(button("规则与约束"));

    const globalMin = document.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    expect(globalMin!.value).toBe("48");
    await typeNumber(globalMin!, "");

    // 受控输入：React 在事件后把 DOM 值还原成 state 里的 48，不会留下空值/0
    expect(globalMin!.value).toBe("48");
    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("保存规则发出全量四行并刷新总览", async () => {
    await mountPage();

    await click(button("规则与约束"));
    await click(button("保存规则"));

    const ruleCalls = apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule/rules" && c.method === "PUT");
    expect(ruleCalls).toHaveLength(1);
    expect(ruleCalls[0].body).toEqual({
      rules: [
        { competition: "all", ...DEFAULT_RULE },
        { competition: "top", ...DEFAULT_RULE },
        { competition: "sub", ...DEFAULT_RULE },
        { competition: "cup", ...DEFAULT_RULE },
      ],
    });
    expect(apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule").length).toBeGreaterThanOrEqual(2);
  });

  it("改全局行不影响单独配置过的赛事行", async () => {
    installApiMock([
      { competition: "all", ...DEFAULT_RULE },
      {
        competition: "top",
        minGapHours: 72,
        softGapHours: 80,
        reportGapHours: 96,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ]);
    await mountPage();
    await click(button("规则与约束"));

    const globalMin = document.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    await typeNumber(globalMin!, "36");
    await click(button("保存规则"));

    const ruleCalls = apiCalls.filter((c) => c.path === "/api/admin/seasons/1/schedule/rules" && c.method === "PUT");
    expect(ruleCalls).toHaveLength(1);
    const rules = (ruleCalls[0].body as { rules: SeasonRuleDto[] }).rules;
    const byCompetition = Object.fromEntries(rules.map((row) => [row.competition, row]));
    // 继承 all 的行跟着全局走
    expect(byCompetition.all.minGapHours).toBe(36);
    expect(byCompetition.sub.minGapHours).toBe(36);
    expect(byCompetition.cup.minGapHours).toBe(36);
    // 单独配置过的 top 行不被全局覆盖
    expect(byCompetition.top).toMatchObject({
      minGapHours: 72,
      softGapHours: 80,
      reportGapHours: 96,
      consecutiveHomeExempt: true,
      lastRoundSimultaneous: true,
    });
  });

  it("试算结果按赛事范围分桶：all 是容量/未归类残差，三赛事桶相加等于 totals", async () => {
    installApiMock(undefined, impactFixture());
    await mountPage();
    await click(button("规则与约束"));
    await click(button("试算影响"));

    // totals 行不变：总数仍是 all + 各赛事桶的总和
    expect(document.body.textContent).toContain("硬冲突 2 → 0");
    expect(document.body.textContent).toContain("软提醒 1 → 1");
    expect(document.body.textContent).toContain("报告 1 → 0");

    const table = document.querySelector(".season-rule-impact-table");
    expect(table).not.toBeNull();
    const rows = [...table!.querySelectorAll("tbody tr")];
    // 后端返回 all + 每个有场次的赛事（缺失桶按零），不是只回非零桶
    expect(rows.map((r) => r.querySelector("th")!.textContent)).toEqual([
      "容量/未归类",
      "顶级",
      "次级",
      "杯赛",
    ]);
    expect(rows[0].querySelector("th")!.getAttribute("title")).toBe("无赛事归属或档位容量类的违规");
    expect(rows[1].querySelector("th")!.getAttribute("title")).toBeNull();
    const cells = (row: Element) => [...row.querySelectorAll("td")].map((td) => td.textContent);
    // all 只装残差：before 硬 1；top 硬 1；sub 软 1/报告 1 —— 三桶相加 = totals
    expect(cells(rows[0])).toEqual(["1 → 0", "0 → 0", "0 → 0"]);
    expect(cells(rows[1])).toEqual(["1 → 0", "0 → 0", "0 → 0"]);
    expect(cells(rows[2])).toEqual(["0 → 0", "1 → 1", "1 → 0"]);
    expect(cells(rows[3])).toEqual(["0 → 0", "0 → 0", "0 → 0"]);
    expect(rows[3].className).toContain("is-zero");
    expect(rows[0].className).not.toContain("is-zero");
  });

  it("旧后端缺 byCompetition：影响表仍按四行零值渲染，不崩", async () => {
    const malformed = {
      before: { hard: 0, soft: 0, report: 0 },
      after: { hard: 0, soft: 0, report: 0 },
      delta: { hard: 0, soft: 0, report: 0 },
    } as unknown as RuleImpactDto;
    installApiMock(undefined, malformed);
    await mountPage();
    await click(button("规则与约束"));
    await click(button("试算影响"));

    const rows = [...document.querySelectorAll(".season-rule-impact-table tbody tr")];
    expect(rows).toHaveLength(4);
    expect(rows[0].querySelector("th")!.textContent).toBe("容量/未归类");
    for (const row of rows) {
      expect([...row.querySelectorAll("td")].map((td) => td.textContent)).toEqual([
        "0 → 0",
        "0 → 0",
        "0 → 0",
      ]);
      expect(row.className).toContain("is-zero");
    }
  });

  it("byCompetition 不是数组：影响表仍按四行零值渲染，不崩", async () => {
    const malformed = {
      before: { hard: 0, soft: 0, report: 0 },
      after: { hard: 0, soft: 0, report: 0 },
      delta: { hard: 0, soft: 0, report: 0 },
      byCompetition: "oops",
    } as unknown as RuleImpactDto;
    installApiMock(undefined, malformed);
    await mountPage();
    await click(button("规则与约束"));
    await click(button("试算影响"));

    const rows = [...document.querySelectorAll(".season-rule-impact-table tbody tr")];
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect([...row.querySelectorAll("td")].map((td) => td.textContent)).toEqual([
        "0 → 0",
        "0 → 0",
        "0 → 0",
      ]);
      expect(row.className).toContain("is-zero");
    }
  });

  it("覆盖全局的赛事行带「覆盖全部赛事」徽标，跟随全局的行没有", async () => {
    installApiMock([
      { competition: "all", ...DEFAULT_RULE },
      {
        competition: "top",
        minGapHours: 72,
        softGapHours: 80,
        reportGapHours: 96,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ]);
    await mountPage();
    await click(button("规则与约束"));

    const fieldsets = [...document.querySelectorAll(".season-rule-row")];
    expect(fieldsets).toHaveLength(4);
    expect(fieldsets[0].querySelector(".season-rule-badge")).toBeNull();
    expect(fieldsets[1].querySelector(".season-rule-badge")?.textContent).toBe("覆盖全部赛事");
    expect(fieldsets[2].querySelector(".season-rule-badge")).toBeNull();
    expect(fieldsets[3].querySelector(".season-rule-badge")).toBeNull();
  });

  it("试算后改任一字段会清掉旧的影响表，避免展示过期数字", async () => {
    await mountPage();
    await click(button("规则与约束"));
    await click(button("试算影响"));
    expect(document.querySelector(".season-rule-impact")).not.toBeNull();

    const globalMin = document.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    await typeNumber(globalMin!, "50");
    expect(document.querySelector(".season-rule-impact")).toBeNull();
  });

  it("抽屉打开时服务端 rules 变化：重建四行并清掉旧试算表", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const rulesA: SeasonRuleDto[] = [{ competition: "all", ...DEFAULT_RULE }];
    const rulesB: SeasonRuleDto[] = [{ competition: "all", ...DEFAULT_RULE, minGapHours: 40 }];
    const onClearImpact = vi.fn();

    await act(async () => {
      root!.render(
        <DrawerHarness rules={rulesA} initialImpact={impactFixture()} onClearImpact={onClearImpact} />,
      );
    });
    await flush();
    expect(document.querySelector(".season-rule-impact")).not.toBeNull();

    await act(async () => {
      root!.render(
        <DrawerHarness rules={rulesB} initialImpact={impactFixture()} onClearImpact={onClearImpact} />,
      );
    });
    await flush();

    expect(onClearImpact).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".season-rule-impact")).toBeNull();
    expect(document.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]')!.value).toBe("40");
  });

  it("非法行编辑后仍非法：行内错误不闪没；改到合法后错误消失", async () => {
    await mountPage();
    await click(button("规则与约束"));

    await typeNumber(numberInput(0, 0), "80");
    await click(button("试算影响"));
    expect(document.querySelectorAll(".season-rule-row")[0].className).toContain("is-invalid");

    // 改软提醒：80 ≤ 90 仍不满足 90 ≤ 72，行还是非法，错误必须留着
    await typeNumber(numberInput(0, 1), "90");
    expect(document.querySelectorAll(".season-rule-row")[0].className).toContain("is-invalid");
    expect(document.querySelectorAll(".season-rule-row")[0].textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");

    // 报告改到 120：80 ≤ 90 ≤ 120，错误整体消失
    await typeNumber(numberInput(0, 2), "120");
    expect(document.querySelectorAll(".season-rule-row")[0].className).not.toContain("is-invalid");
    expect(document.querySelector(".season-rule-error")).toBeNull();
  });

  it("软提醒 > 报告：试算/保存都拦住，行内与底部都报错", async () => {
    await mountPage();
    await click(button("规则与约束"));

    await typeNumber(numberInput(0, 1), "80");
    await click(button("试算影响"));

    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
    const allRow = document.querySelectorAll(".season-rule-row")[0];
    expect(allRow.className).toContain("is-invalid");
    expect(allRow.textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");
    const errors = [...document.querySelectorAll(".season-rule-error")];
    expect(errors.at(-1)!.textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");

    await click(button("保存规则"));
    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("只有单个非 all 行非法：只标该行并给出该赛事文案", async () => {
    installApiMock([
      { competition: "all", ...DEFAULT_RULE },
      {
        competition: "top",
        minGapHours: 72,
        softGapHours: 80,
        reportGapHours: 96,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ]);
    await mountPage();
    await click(button("规则与约束"));

    // top 72 ≤ 80 但 80 > 70
    await typeNumber(numberInput(1, 2), "70");
    await click(button("试算影响"));

    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
    const fieldsets = [...document.querySelectorAll(".season-rule-row")];
    expect(fieldsets[0].className).not.toContain("is-invalid");
    expect(fieldsets[1].className).toContain("is-invalid");
    expect(fieldsets[2].className).not.toContain("is-invalid");
    expect(fieldsets[3].className).not.toContain("is-invalid");
    expect(fieldsets[1].textContent).toContain("「顶级联赛」需满足 最短 ≤ 软提醒 ≤ 报告");
    expect([...document.querySelectorAll(".season-rule-error")].at(-1)!.textContent).toContain("「顶级联赛」");
  });

  it("试算后改非 all 行也会清掉旧影响表", async () => {
    installApiMock([
      { competition: "all", ...DEFAULT_RULE },
      {
        competition: "top",
        minGapHours: 72,
        softGapHours: 80,
        reportGapHours: 96,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ]);
    await mountPage();
    await click(button("规则与约束"));
    await click(button("试算影响"));
    expect(document.querySelector(".season-rule-impact")).not.toBeNull();

    await typeNumber(numberInput(1, 0), "70");
    expect(document.querySelector(".season-rule-impact")).toBeNull();
  });

  it("赛事行只与 all 差一个布尔值也显示「覆盖全部赛事」", async () => {
    installApiMock([
      { competition: "all", ...DEFAULT_RULE },
      { competition: "top", ...DEFAULT_RULE, consecutiveHomeExempt: true },
    ]);
    await mountPage();
    await click(button("规则与约束"));

    const fieldsets = [...document.querySelectorAll(".season-rule-row")];
    expect(fieldsets[0].querySelector(".season-rule-badge")).toBeNull();
    expect(fieldsets[1].querySelector(".season-rule-badge")?.textContent).toBe("覆盖全部赛事");
    expect(fieldsets[2].querySelector(".season-rule-badge")).toBeNull();
    expect(fieldsets[3].querySelector(".season-rule-badge")).toBeNull();
  });

  it("非法数字输入带 aria-invalid/aria-describedby，底部错误 role=alert", async () => {
    await mountPage();
    await click(button("规则与约束"));

    await typeNumber(numberInput(0, 0), "80");
    await click(button("试算影响"));

    const fieldset = document.querySelectorAll(".season-rule-row")[0];
    const inputs = [...fieldset.querySelectorAll<HTMLInputElement>('input[type="number"]')];
    expect(inputs).toHaveLength(3);
    for (const input of inputs) {
      expect(input.getAttribute("aria-invalid")).toBe("true");
      const describedBy = input.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(document.getElementById(describedBy!)?.textContent).toContain(
        "「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告",
      );
    }
    const bottom = [...document.querySelectorAll(".season-rule-error")].at(-1)!;
    expect(bottom.getAttribute("role")).toBe("alert");
  });

  it("合法时数字输入不带 aria-invalid/aria-describedby", async () => {
    await mountPage();
    await click(button("规则与约束"));
    const inputs = [...document.querySelectorAll<HTMLInputElement>('.season-rule-row input[type="number"]')];
    expect(inputs.length).toBe(12);
    for (const input of inputs) {
      expect(input.getAttribute("aria-invalid")).toBeNull();
      expect(input.getAttribute("aria-describedby")).toBeNull();
    }
  });

  it("最短 > 软提醒：试算/保存都不发请求，非法行和底部都出错误文案", async () => {
    await mountPage();
    await click(button("规则与约束"));

    const globalMin = document.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    await typeNumber(globalMin!, "80");
    await click(button("试算影响"));

    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
    const allRow = document.querySelectorAll(".season-rule-row")[0];
    expect(allRow.className).toContain("is-invalid");
    expect(allRow.textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");
    const errors = [...document.querySelectorAll(".season-rule-error")];
    // 行内错误（四个继承 all 的行都非法）+ 底部消息，不能只有其中一处
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.at(-1)!.textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");

    await click(button("保存规则"));
    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("CSS 契约：fixed layout + nowrap + 11px", () => {
    const styles = readFileSync("src/styles.css", "utf8");
    expect(styles).toMatch(/\.season-rule-impact-table \{[^}]*width: 100%;[^}]*table-layout: fixed;/);
    expect(styles).toMatch(/\.season-rule-impact-table th,\s*\n\s*\.season-rule-impact-table td \{[^}]*padding: 2px 4px;/);
    expect(styles).toMatch(/\.season-rule-impact-table th,\s*\n\s*\.season-rule-impact-table td \{[^}]*white-space: nowrap;/);
    expect(styles).toMatch(/\.season-rule-badge \{[^}]*font-size: 11px;/);
    expect(styles).toMatch(/\.season-rule-row\.is-invalid \{[^}]*border-color: var\(--hard\);/);
    // 零行用 text 色降低对比（>=4.5:1），不用 opacity 压灰
    expect(styles).toMatch(
      /\.season-rule-impact-table tbody tr\.is-zero \{ color: var\(--muted\); \}/,
    );
    expect(styles).not.toMatch(/season-rule-impact-table tbody tr\.is-zero[^}]*opacity/);
  });

  it("迁入统一 Modal：Portal 到 body、aria-labelledby 指向标题 h2、初始焦点在面板、无遮罩", async () => {
    await mountPage();
    await click(button("规则与约束"));

    const layer = document.querySelector<HTMLElement>("[data-whl-modal-layer]");
    expect(layer).not.toBeNull();
    expect(layer!.classList.contains("sp-page")).toBe(true);
    const dialog = document.querySelector<HTMLElement>(".season-rule-drawer");
    expect(dialog).not.toBeNull();
    expect(layer!.contains(dialog!)).toBe(true);
    // Portal：页面根容器内不残留抽屉
    expect(host!.querySelector(".season-rule-drawer")).toBeNull();

    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(dialog!.getAttribute("aria-labelledby")).toBe("season-rule-title");
    expect(dialog!.getAttribute("aria-label")).toBeNull();
    const title = document.getElementById("season-rule-title");
    expect(title?.tagName).toBe("H2");
    expect(title?.textContent).toBe("赛季规则");
    expect(dialog!.contains(title!)).toBe(true);
    // 初始焦点落在面板本身
    expect(document.activeElement).toBe(dialog);

    // 无视觉遮罩（不传 backdropClassName / closeOnBackdrop）
    expect(document.querySelector(".season-rule-backdrop")).toBeNull();
    expect(document.querySelector("[data-whl-modal-layer] .modal-backdrop")).toBeNull();
  });

  it("Esc 经 Modal 调用 onClose 关闭抽屉；busy 时仍可关闭", async () => {
    const pressEscape = async () => {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      await flush();
    };

    await mountPage();
    await click(button("规则与约束"));
    expect(document.querySelector(".season-rule-drawer")).not.toBeNull();
    await pressEscape();
    expect(document.querySelector(".season-rule-drawer")).toBeNull();

    // busy 时不加额外关闭守卫：Esc 仍调用 onClose
    unmountCurrent();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const onClose = vi.fn();
    await act(async () => {
      root!.render(
        <SeasonRulesDrawer
          open
          rules={[{ competition: "all", ...DEFAULT_RULE }]}
          busy
          impact={null}
          message={null}
          onClose={onClose}
          onPreview={() => {}}
          onSave={() => {}}
          onClearImpact={() => {}}
        />,
      );
    });
    await flush();
    expect(document.activeElement).toBe(document.querySelector(".season-rule-drawer"));
    await pressEscape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("open=false 仍返回 null：不渲染抽屉也不产生 Modal 层", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SeasonRulesDrawer
          open={false}
          rules={[{ competition: "all", ...DEFAULT_RULE }]}
          busy={false}
          impact={null}
          message={null}
          onClose={() => {}}
          onPreview={() => {}}
          onSave={() => {}}
          onClearImpact={() => {}}
        />,
      );
    });
    await flush();
    expect(document.querySelector(".season-rule-drawer")).toBeNull();
    expect(document.querySelector("[data-whl-modal-layer]")).toBeNull();
    expect(host.textContent).toBe("");
  });
});
