// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { readFileSync } from "node:fs";
import { SeasonSchedulePage } from "../src/pages/season/SeasonSchedulePage";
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

function impactFixture(byCompetition: RuleImpactDto["byCompetition"] = []): RuleImpactDto {
  return {
    before: { hard: 2, soft: 1, report: 1 },
    after: { hard: 0, soft: 1, report: 0 },
    delta: { hard: -2, soft: 0, report: -1 },
    byCompetition,
  };
}

function button(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll("button") ?? [])].find((b) => (b.textContent ?? "").trim() === label);
  if (!found) throw new Error(`找不到按钮「${label}」，当前有：${[...(host?.querySelectorAll("button") ?? [])].map((b) => (b.textContent ?? "").trim()).join(" / ")}`);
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

async function mountPage(): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/admin/seasons/1/schedule"]}>
        <Routes>
          <Route path="/admin/seasons/:id/schedule" element={<SeasonSchedulePage />} />
        </Routes>
      </MemoryRouter>,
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

    await click(button("规则"));
    expect(host!.querySelector(".season-rule-drawer")).not.toBeNull();
    expect(host!.querySelectorAll(".season-rule-row")).toHaveLength(4);

    const globalMin = host!.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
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
    expect(host!.textContent).toContain("硬冲突 2 → 0");
    expect(host!.textContent).toContain("软提醒 1 → 1");
    expect(host!.textContent).toContain("报告 1 → 0");
  });

  it("清空数字输入不会写成 0", async () => {
    await mountPage();
    await click(button("规则"));

    const globalMin = host!.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    expect(globalMin!.value).toBe("48");
    await typeNumber(globalMin!, "");

    // 受控输入：React 在事件后把 DOM 值还原成 state 里的 48，不会留下空值/0
    expect(globalMin!.value).toBe("48");
    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("保存规则发出全量四行并刷新总览", async () => {
    await mountPage();

    await click(button("规则"));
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
    await click(button("规则"));

    const globalMin = host!.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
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

  it("试算结果按赛事范围分桶：四行 before → after，零行置灰", async () => {
    installApiMock(undefined, {
      before: { hard: 2, soft: 1, report: 1 },
      after: { hard: 0, soft: 1, report: 0 },
      delta: { hard: -2, soft: 0, report: -1 },
      byCompetition: [
        { competition: "all", before: { hard: 2, soft: 1, report: 1 }, after: { hard: 0, soft: 1, report: 0 } },
        { competition: "top", before: { hard: 1, soft: 0, report: 0 }, after: { hard: 0, soft: 0, report: 0 } },
        { competition: "sub", before: { hard: 1, soft: 1, report: 1 }, after: { hard: 0, soft: 1, report: 0 } },
      ],
    });
    await mountPage();
    await click(button("规则"));
    await click(button("试算影响"));

    const table = host!.querySelector(".season-rule-impact-table");
    expect(table).not.toBeNull();
    const rows = [...table!.querySelectorAll("tbody tr")];
    // 后端只回非零桶；前端固定展示 all/top/sub/cup 四行，缺失桶按零
    expect(rows.map((r) => r.querySelector("th")!.textContent)).toEqual(["全部赛事", "顶级", "次级", "杯赛"]);
    const cells = (row: Element) => [...row.querySelectorAll("td")].map((td) => td.textContent);
    expect(cells(rows[0])).toEqual(["2 → 0", "1 → 1", "1 → 0"]);
    expect(cells(rows[1])).toEqual(["1 → 0", "0 → 0", "0 → 0"]);
    expect(cells(rows[2])).toEqual(["1 → 0", "1 → 1", "1 → 0"]);
    expect(cells(rows[3])).toEqual(["0 → 0", "0 → 0", "0 → 0"]);
    expect(rows[3].className).toContain("is-zero");
    expect(rows[0].className).not.toContain("is-zero");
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
    await click(button("规则"));

    const fieldsets = [...host!.querySelectorAll(".season-rule-row")];
    expect(fieldsets).toHaveLength(4);
    expect(fieldsets[0].querySelector(".season-rule-badge")).toBeNull();
    expect(fieldsets[1].querySelector(".season-rule-badge")?.textContent).toBe("覆盖全部赛事");
    expect(fieldsets[2].querySelector(".season-rule-badge")).toBeNull();
    expect(fieldsets[3].querySelector(".season-rule-badge")).toBeNull();
  });

  it("试算后改任一字段会清掉旧的影响表，避免展示过期数字", async () => {
    await mountPage();
    await click(button("规则"));
    await click(button("试算影响"));
    expect(host!.querySelector(".season-rule-impact")).not.toBeNull();

    const globalMin = host!.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    await typeNumber(globalMin!, "50");
    expect(host!.querySelector(".season-rule-impact")).toBeNull();
  });

  it("最短 > 软提醒：试算/保存都不发请求，非法行和底部都出错误文案", async () => {
    await mountPage();
    await click(button("规则"));

    const globalMin = host!.querySelector<HTMLInputElement>('.season-rule-row input[type="number"]');
    await typeNumber(globalMin!, "80");
    await click(button("试算影响"));

    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
    const allRow = host!.querySelectorAll(".season-rule-row")[0];
    expect(allRow.className).toContain("is-invalid");
    expect(allRow.textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");
    const errors = [...host!.querySelectorAll(".season-rule-error")];
    // 行内错误（四个继承 all 的行都非法）+ 底部消息，不能只有其中一处
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.at(-1)!.textContent).toContain("「全部赛事」需满足 最短 ≤ 软提醒 ≤ 报告");

    await click(button("保存规则"));
    expect(apiCalls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("375px：影响表/徽标/非法行样式在场且表格按窄栏压缩", () => {
    const styles = readFileSync("src/styles.css", "utf8");
    expect(styles).toMatch(/\.season-rule-impact-table \{[^}]*width: 100%;[^}]*table-layout: fixed;/);
    expect(styles).toMatch(/\.season-rule-impact-table th,\s*\n\s*\.season-rule-impact-table td \{[^}]*padding: 2px 4px;/);
    expect(styles).toMatch(/\.season-rule-badge \{[^}]*font-size: 11px;/);
    expect(styles).toMatch(/\.season-rule-row\.is-invalid \{[^}]*border-color: var\(--hard\);/);
  });
});
