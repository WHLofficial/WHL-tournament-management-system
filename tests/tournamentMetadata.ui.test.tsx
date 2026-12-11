// @vitest-environment jsdom
// 新建赛事时的「赛季 + 赛事类型」（任务 8）：
//   1) 赛季下拉默认选最近一个准备中/进行中的赛季；
//   2) 选完赛季 + 类型自动填「S10 | 顶级联赛」，手改过名称就不再覆盖；
//   3) 提交体带 seasonId + competitionType，两者都不选时维持老式建赛事；
//   4) 同赛季同类型重复建赛不拦截，只在表单下给黄色提示；
//   5) 列表补「赛季 / 类型」两列，历史赛事显示 —；
//   6) 赛季列表拉失败也不挡住建赛事（不归属赛季）。
// 仓库未装 @testing-library，沿用 tests/season.schedule.pins.ui.test.tsx 的 react-dom/client + act 手搓根节点范式。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { AdminTournaments } from "../src/pages/AdminTournaments";
import type { TournamentDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------- fixtures ----------

type SeasonFixture = {
  id: number;
  name: string;
  weeks: number;
  status: "preparing" | "running" | "settled";
  clubSeason: number | null;
  clubSyncedAt: string | null;
  tournamentCount: number;
};

function season(over: Partial<SeasonFixture> & { id: number; name: string }): SeasonFixture {
  return {
    weeks: 31,
    status: "preparing",
    clubSeason: null,
    clubSyncedAt: null,
    tournamentCount: 0,
    ...over,
  };
}

function tournament(over: Partial<TournamentDTO> & { id: number; name: string }): TournamentDTO {
  return {
    description: null,
    format: "round_robin",
    status: "running",
    createdAt: "2026-11-01T00:00:00.000Z",
    entryCount: 8,
    coverUrl: null,
    ...over,
  };
}

/** 管理页面上除赛事列表外还会挂公告/代打面板，按路径给最小响应，漏配就报错（宁可红也不要静默） */
function prime(
  over: { seasons?: SeasonFixture[]; seasonsError?: string; tournaments?: TournamentDTO[] } = {},
) {
  apiMock.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (path === "/api/admin/seasons") {
      if (over.seasonsError) throw new Error(over.seasonsError);
      return { seasons: over.seasons ?? [] };
    }
    if (path === "/api/admin/tournaments") {
      if ((init?.method ?? "GET") === "POST") return { id: 42 };
      return { tournaments: over.tournaments ?? [] };
    }
    if (path === "/api/admin/announcements") return { announcements: [] };
    if (path === "/api/admin/proxy-grants") return { grants: [] };
    throw new Error(`未预期的接口调用：${path}`);
  });
}

// ---------- 手搓渲染根 ----------

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter initialEntries={["/admin"]}>
        <Routes>
          <Route path="/admin" element={<AdminTournaments />} />
          <Route path="/admin/t/:id" element={<p>赛事详情占位</p>} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return flush();
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function text(): string {
  return host?.textContent ?? "";
}

/** 文案完全等于 text 的第一个元素（表单在列表之前，先命中下拉里的 option） */
function screenText(label: string): HTMLElement {
  const found = [...(host?.querySelectorAll<HTMLElement>("*") ?? [])].find(
    (el) => (el.textContent ?? "").trim() === label,
  );
  if (!found) throw new Error(`页面上找不到「${label}」，当前文本：${text()}`);
  return found;
}

async function click(target: HTMLElement | string) {
  const el =
    typeof target === "string"
      ? [...(host?.querySelectorAll("button") ?? [])].find(
          (b) => (b.textContent ?? "").trim() === target,
        )
      : target;
  if (!el) throw new Error(`页面上找不到按钮「${String(target)}」`);
  await act(async () => {
    el.click();
  });
  await flush();
}

/** React 受控 select：可传 <select>，也可传按文案找到的 <option>；绕过 value 的 patched setter 再派发 change */
async function select(target: HTMLElement, value: string) {
  const el = target instanceof HTMLSelectElement ? target : target.closest("select");
  if (!el) throw new Error(`「${target.textContent ?? ""}」不在下拉里`);
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
}

/** 按字段文案找它包裹的 input/select（页面用的是 label.field 包裹式） */
function field(label: string): HTMLElement {
  const found = [...(host?.querySelectorAll<HTMLLabelElement>("label") ?? [])].find((l) =>
    (l.textContent ?? "").trim().startsWith(label),
  );
  if (!found) throw new Error(`找不到字段「${label}」，当前文本：${text()}`);
  return found;
}

function seasonSelect(): HTMLSelectElement {
  const el = field("归属赛季").querySelector("select");
  if (!el) throw new Error("归属赛季下拉不存在");
  return el as HTMLSelectElement;
}

function inputValue(label: string): string {
  const el = field(label).querySelector("input");
  if (!el) throw new Error(`字段「${label}」里没有输入框`);
  return (el as HTMLInputElement).value;
}

async function setInput(label: string, value: string) {
  const el = field(label).querySelector("input") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
}

function createBody(): Record<string, unknown> {
  const call = apiMock.mock.calls.find(
    ([path, init]) =>
      path === "/api/admin/tournaments" &&
      (init as { method?: string } | undefined)?.method === "POST",
  );
  if (!call) throw new Error("没有发出创建赛事的请求");
  return (call[1] as { body: Record<string, unknown> }).body;
}

function headers(): string[] {
  return [...(host?.querySelectorAll("thead th") ?? [])].map((th) => (th.textContent ?? "").trim());
}

function rowOf(name: string): HTMLTableRowElement {
  const row = [...(host?.querySelectorAll("tbody tr") ?? [])].find((r) =>
    (r.textContent ?? "").includes(name),
  );
  if (!row) throw new Error(`表格里找不到「${name}」这一行，当前文本：${text()}`);
  return row as HTMLTableRowElement;
}

function cells(row: HTMLTableRowElement): string[] {
  return [...row.querySelectorAll("td")].map((td) => (td.textContent ?? "").trim());
}

beforeEach(() => {
  apiMock.mockReset();
});

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
});

// ---------- 用例 ----------

describe("新建赛事：赛季与赛事类型", () => {
  it("默认选准备中/进行中的赛季，选类型自动填名称，提交带上归属并跳详情", async () => {
    prime({
      seasons: [season({ id: 3, name: "S9", status: "settled" }), season({ id: 2, name: "S10" })],
    });
    await mount();

    // 已结算的 S9 不作为默认，最近一个准备中的 S10 选中
    expect(seasonSelect().value).toBe("2");
    const settledOption = [...seasonSelect().options].find((o) => (o.textContent ?? "").includes("S9"));
    expect(settledOption?.disabled).toBe(true);

    await select(await screenText("顶级联赛"), "league_premier");
    expect(inputValue("赛事名称")).toBe("S10 | 顶级联赛");

    await click("创建赛事");

    expect(apiMock).toHaveBeenCalledWith(
      "/api/admin/tournaments",
      expect.objectContaining({
        method: "POST",
        body: expect.objectContaining({
          name: "S10 | 顶级联赛",
          format: "custom",
          seasonId: 2,
          competitionType: "league_premier",
        }),
      }),
    );
    // 老行为保留：建完直接进赛事详情
    expect(text()).toContain("赛事详情占位");
  });

  it("清空赛季和类型后，自动填的名称不残留", async () => {
    prime({ seasons: [season({ id: 2, name: "S10" })] });
    await mount();

    await select(screenText("顶级联赛"), "league_premier");
    expect(inputValue("赛事名称")).toBe("S10 | 顶级联赛");

    await select(seasonSelect(), "");
    await select(field("赛事类型").querySelector("select") as HTMLSelectElement, "");
    expect(inputValue("赛事名称")).toBe("");
  });

  it("手改过名称后，换类型不再覆盖名称", async () => {
    prime({ seasons: [season({ id: 2, name: "S10" })] });
    await mount();

    await select(screenText("顶级联赛"), "league_premier");
    expect(inputValue("赛事名称")).toBe("S10 | 顶级联赛");

    await setInput("赛事名称", "第十届 WHL 杯");
    await select(screenText("冠军杯"), "champions_cup");
    expect(inputValue("赛事名称")).toBe("第十届 WHL 杯");

    await click("创建赛事");
    expect(createBody()).toMatchObject({
      name: "第十届 WHL 杯",
      seasonId: 2,
      competitionType: "champions_cup",
    });
  });

  it("同赛季同类型重复建赛不拦截，只在表单下给黄色提示", async () => {
    prime({
      seasons: [season({ id: 2, name: "S10" })],
      tournaments: [
        tournament({
          id: 21,
          name: "S10 | 顶级联赛",
          seasonId: 2,
          competitionType: "league_premier",
          seasonName: "S10",
        }),
      ],
    });
    await mount();

    await select(screenText("顶级联赛"), "league_premier");
    const warn = host!.querySelector(".warn-msg");
    expect((warn?.textContent ?? "").trim()).toBe("本赛季已有顶级联赛，确认要继续吗？");

    // 提示不阻塞提交
    await click("创建赛事");
    expect(createBody()).toMatchObject({ seasonId: 2, competitionType: "league_premier" });
  });

  it("列表补赛季/类型两列，历史赛事显示 —", async () => {
    prime({
      tournaments: [
        tournament({
          id: 21,
          name: "S10 | 顶级联赛",
          seasonId: 2,
          competitionType: "league_premier",
          seasonName: "S10",
        }),
        tournament({ id: 14, name: "第九届 WHL 杯" }),
      ],
    });
    await mount();

    expect(headers()).toEqual(["赛事", "赛季", "类型", "赛制", "状态", "报名数"]);
    expect(cells(rowOf("S10 | 顶级联赛"))).toEqual([
      "S10 | 顶级联赛",
      "S10",
      "顶级联赛",
      "循环赛",
      "进行中",
      "8",
    ]);
    // 未回填的历史赛事：两列都是 —
    expect(cells(rowOf("第九届 WHL 杯")).slice(0, 3)).toEqual(["第九届 WHL 杯", "—", "—"]);
  });

  it("赛季列表拉失败也不挡住建赛事，且不传归属字段", async () => {
    prime({ seasonsError: "赛季接口 500" });
    await mount();

    expect(text()).toContain("赛季列表加载失败");
    await setInput("赛事名称", "应急杯");
    await click("创建赛事");

    const body = createBody();
    expect(body).toEqual({ name: "应急杯", format: "custom" });
    expect(body).not.toHaveProperty("seasonId");
    expect(body).not.toHaveProperty("competitionType");
  });

  it("只选类型不选赛季时给出提示，不发请求", async () => {
    prime({ seasons: [season({ id: 2, name: "S10" })] });
    await mount();

    await setInput("赛事名称", "无赛季杯");
    await select(seasonSelect(), "");
    await select(screenText("顶级联赛"), "league_premier");
    expect(inputValue("赛事名称")).toBe("无赛季杯");

    await click("创建赛事");
    expect(text()).toContain("赛季与赛事类型要么都选、要么都不选");
    expect(
      apiMock.mock.calls.some(
        ([path, init]) =>
          path === "/api/admin/tournaments" &&
          (init as { method?: string } | undefined)?.method === "POST",
      ),
    ).toBe(false);
  });
});
