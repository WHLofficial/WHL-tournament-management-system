// @vitest-environment jsdom
// 资格赛管理端：建阶段表单（预览/提交）、阶段卡（GET 分树）、落位弹层（PUT）、清空（DELETE）、
// Q>4 默认折叠、全部树结束后手动加入下一阶段名册。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import ScheduleTab from "../src/pages/ScheduleTab";
import { FeedbackProvider } from "../src/components/FeedbackProvider";
import type {
  EntryDTO,
  MatchDTO,
  StageDTO,
  TournamentDetailDTO,
} from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let apiCalls: { path: string; method: string; body?: unknown }[] = [];
let root: Root | null = null;
let host: HTMLDivElement | null = null;
let reload: ReturnType<typeof vi.fn>;

function unmountCurrent() {
  const r = root;
  if (r) {
    act(() => {
      r.unmount();
    });
  }
  root = null;
  host?.remove();
  host = null;
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function click(el: Element) {
  await act(async () => {
    (el as HTMLElement).click();
  });
  await flush();
}

function text(): string {
  return host?.textContent ?? "";
}

function buttons(): HTMLButtonElement[] {
  return [...(host?.querySelectorAll("button") ?? [])] as HTMLButtonElement[];
}

function button(label: string): HTMLButtonElement {
  const found = buttons().find((b) => (b.textContent ?? "").trim() === label);
  if (!found)
    throw new Error(
      `找不到按钮「${label}」，当前有：${buttons()
        .map((b) => (b.textContent ?? "").trim())
        .join(" / ")}`
    );
  return found;
}

// React 19 的受控输入：直接赋值会被 value tracker 吞掉，必须走原型 setter 再派发 input。
function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function selectByLabel(label: string, value: string, scope: ParentNode | null = host) {
  const el = scope?.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
  if (!el) throw new Error(`找不到下拉「${label}」`);
  act(() => {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function inputByLabel(label: string): HTMLInputElement {
  const el = host?.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;
  if (el) return el;
  const byWrap = ([...(host?.querySelectorAll("label") ?? [])] as HTMLLabelElement[])
    .find((l) => (l.textContent ?? "").trim().startsWith(label))
    ?.querySelector("input");
  if (!byWrap) throw new Error(`找不到输入框「${label}」`);
  return byWrap;
}

// ---------- fixtures ----------

const ENTRIES: EntryDTO[] = Array.from({ length: 6 }, (_, i) => ({
  id: 11 + i,
  teamId: 101 + i,
  teamName: `${"甲乙丙丁戊己"[i]}队`,
  seed: i + 1,
  groupId: null,
  playerCount: 5,
  pointsDeducted: 0,
  teamLogoUrl: null,
}));

const SHAPE_6_2 = {
  n: 6,
  q: 2,
  band: "high" as const,
  trees: [
    { tree: 1, size: 3, rounds: 2, byes: 1, slotsRound1: 2 },
    { tree: 2, size: 3, rounds: 2, byes: 1, slotsRound1: 2 },
  ],
  totalMatches: 4,
  maxRounds: 2,
};

const SHAPE_10_5 = {
  n: 10,
  q: 5,
  band: "high" as const,
  trees: Array.from({ length: 5 }, (_, i) => ({
    tree: i + 1,
    size: 2,
    rounds: 1,
    byes: 0,
    slotsRound1: 1,
  })),
  totalMatches: 5,
  maxRounds: 1,
};

function match(over: Partial<MatchDTO>): MatchDTO {
  return {
    id: 200,
    stageId: 10,
    round: 1,
    slot: 1,
    treeNo: 1,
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
  };
}

// 6 进 2 全部打完：两棵树各一个轮空 + 两场，胜者甲队/丁队。
const FINISHED_MATCHES: MatchDTO[] = [
  match({
    id: 201,
    treeNo: 1,
    round: 1,
    slot: 1,
    homeEntryId: 11,
    awayEntryId: 12,
    homeTeamName: "甲队",
    awayTeamName: "乙队",
    scoreHome: 2,
    scoreAway: 0,
    status: "finished",
    winnerEntryId: 11,
  }),
  match({
    id: 202,
    treeNo: 1,
    round: 1,
    slot: 2,
    homeEntryId: 13,
    homeTeamName: "丙队",
    status: "finished",
    winnerEntryId: 13,
    note: "轮空",
  }),
  match({
    id: 203,
    treeNo: 1,
    round: 2,
    slot: 1,
    homeEntryId: 11,
    awayEntryId: 13,
    homeTeamName: "甲队",
    awayTeamName: "丙队",
    scoreHome: 3,
    scoreAway: 1,
    status: "finished",
    winnerEntryId: 11,
  }),
  match({
    id: 211,
    treeNo: 2,
    round: 1,
    slot: 1,
    homeEntryId: 14,
    awayEntryId: 15,
    homeTeamName: "丁队",
    awayTeamName: "戊队",
    scoreHome: 1,
    scoreAway: 0,
    status: "finished",
    winnerEntryId: 14,
  }),
  match({
    id: 212,
    treeNo: 2,
    round: 1,
    slot: 2,
    homeEntryId: 16,
    homeTeamName: "己队",
    status: "finished",
    winnerEntryId: 16,
    note: "轮空",
  }),
  match({
    id: 213,
    treeNo: 2,
    round: 2,
    slot: 1,
    homeEntryId: 14,
    awayEntryId: 16,
    homeTeamName: "丁队",
    awayTeamName: "己队",
    scoreHome: 1,
    scoreAway: 0,
    status: "finished",
    winnerEntryId: 14,
  }),
];

function qualifierStage(over: Partial<StageDTO> = {}): StageDTO {
  return {
    id: 10,
    kind: "qualifier",
    sortOrder: 1,
    name: null,
    config: { qualifyCount: 2, legs: 2 },
    entries: ENTRIES.map((e) => ({
      entryId: e.id,
      teamId: e.teamId,
      teamName: e.teamName,
      seed: e.seed,
      entrySource: "initial" as const,
      status: "active" as const,
      groupId: null,
      fromStageId: null,
    })),
    rosterState: "ok",
    ...over,
  };
}

function detail(stages: StageDTO[], entries: EntryDTO[] = ENTRIES): TournamentDetailDTO {
  return {
    tournament: {
      id: 1,
      name: "测试杯",
      description: null,
      format: "league",
      status: "draft",
      createdAt: "2026-10-01T00:00:00Z",
      entryCount: entries.length,
      coverUrl: null,
    },
    stages,
    groups: [],
    entries,
  };
}

type PrimeOpts = {
  stages?: StageDTO[];
  entries?: EntryDTO[];
  matches?: MatchDTO[];
  shape?: typeof SHAPE_6_2 | typeof SHAPE_10_5;
  slots?: { tree: number; slot: number; homeEntryId: number | null; awayEntryId: number | null }[];
};

function prime(opts: PrimeOpts = {}) {
  const matches = opts.matches ?? [];
  const shape = opts.shape ?? SHAPE_6_2;
  apiMock.mockImplementation(async (path: string, o?: { method?: string; body?: unknown }) => {
    const method = o?.method ?? "GET";
    apiCalls.push({ path, method, body: o?.body });
    if (path.endsWith("/qualifier")) {
      if (method === "GET") {
        return {
          config: { qualifyCount: shape.q, legs: 2 },
          shape,
          slots: opts.slots ?? [],
        };
      }
      return {};
    }
    if (path.endsWith("/entries")) {
      if (method === "GET") return { entries: [], rosterState: "ok" };
      return { added: 0, skipped: [] };
    }
    if (method === "GET" && path.endsWith("/matches")) return { matches, qualifiers: {} };
    if (method === "POST" && path.endsWith("/stages")) return { stageId: 10 };
    return {};
  });
}

function renderTab(opts: PrimeOpts = {}) {
  prime(opts);
  reload = vi.fn();
  mount(
    <FeedbackProvider>
      <ScheduleTab detail={detail(opts.stages ?? [], opts.entries)} reload={reload} />
    </FeedbackProvider>
  );
  return flush();
}

function calls(method: string, suffix: string) {
  return apiCalls.filter((c) => c.method === method && c.path.endsWith(suffix));
}

beforeEach(() => {
  apiCalls = [];
  window.sessionStorage.clear();
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
});

// ---------- tests ----------

describe("资格赛建阶段", () => {
  it("选资格赛后显示 6 进 2 的分树预览并提交 qualifier 阶段", async () => {
    await renderTab();
    await click(button("＋ 添加阶段"));
    selectByLabel("赛制", "qualifier");
    await flush();

    expect(text()).toContain("参赛队数");
    expect(text()).toContain("6");
    expect(text()).toContain("6 队 → 2 个名额 · 均衡分树（3+3）· 4 场 · 2 个轮空");

    // 改成 3 个名额：预览跟着变
    setInput(inputByLabel("晋级名额"), "3");
    await flush();
    expect(text()).toContain("6 队 → 3 个名额 · 均衡分树（2+2+2）· 3 场 · 0 个轮空");

    setInput(inputByLabel("晋级名额"), "2");
    await flush();
    expect(text()).toContain("6 队 → 2 个名额");

    await click(button("创建阶段"));
    const post = calls("POST", "/stages")[0];
    expect(post).toMatchObject({
      path: "/api/admin/tournaments/1/stages",
      body: { kind: "qualifier", qualifyCount: 2, legs: 2 },
    });
    expect(post.body).not.toHaveProperty("source");
    expect(post.body).not.toHaveProperty("thirdPlace");
  });

  it("晋级名额超过 floor(N/2) 时提交被拦下", async () => {
    await renderTab();
    await click(button("＋ 添加阶段"));
    selectByLabel("赛制", "qualifier");
    await flush();
    setInput(inputByLabel("晋级名额"), "4");
    await flush();
    expect(text()).toContain("1 到 3");
    await click(button("创建阶段"));
    expect(calls("POST", "/stages")).toHaveLength(0);
  });

  it("超过 32 队时不允许建资格赛", async () => {
    const many: EntryDTO[] = Array.from({ length: 33 }, (_, i) => ({
      id: 11 + i,
      teamId: 101 + i,
      teamName: `队${i + 1}`,
      seed: i + 1,
      groupId: null,
      playerCount: 5,
      pointsDeducted: 0,
      teamLogoUrl: null,
    }));
    await renderTab({ entries: many });
    await click(button("＋ 添加阶段"));
    selectByLabel("赛制", "qualifier");
    await flush();
    expect(text()).toContain("资格赛最多 32 支参赛队");
    await click(button("创建阶段"));
    expect(calls("POST", "/stages")).toHaveLength(0);
  });
});

describe("资格赛阶段卡", () => {
  it("从 GET 渲染标题与按树分组的轮次/轮空/已晋级", async () => {
    await renderTab({ stages: [qualifierStage()], matches: FINISHED_MATCHES });

    expect(text()).toContain("资格赛 · 6 队 → 2 名额");
    expect(text()).toContain("第 1 棵树（3 队）");
    expect(text()).toContain("第 2 棵树（3 队）");
    expect(text()).toContain("轮空");
    expect(text()).toContain("已晋级");
    expect(calls("GET", "/qualifier")).toHaveLength(1);
  });

  it("双回合树决赛按总比分选晋级队，不按次回合当场胜者", async () => {
    const twoLeg: MatchDTO[] = [
      // 树 1：首回合甲 2:0 丙，次回合丙 1:0 甲，总比分甲 2:1 晋级。
      match({
        id: 301,
        treeNo: 1,
        round: 2,
        slot: 1,
        leg: 1,
        homeEntryId: 11,
        awayEntryId: 13,
        homeTeamName: "甲队",
        awayTeamName: "丙队",
        scoreHome: 2,
        scoreAway: 0,
        status: "finished",
        winnerEntryId: 11,
      }),
      match({
        id: 302,
        treeNo: 1,
        round: 2,
        slot: 1,
        leg: 2,
        homeEntryId: 13,
        awayEntryId: 11,
        homeTeamName: "丙队",
        awayTeamName: "甲队",
        scoreHome: 1,
        scoreAway: 0,
        status: "finished",
        winnerEntryId: 13,
      }),
      // 树 2：丁两回合 1:0 胜己。
      match({
        id: 311,
        treeNo: 2,
        round: 2,
        slot: 1,
        leg: 1,
        homeEntryId: 14,
        awayEntryId: 16,
        homeTeamName: "丁队",
        awayTeamName: "己队",
        scoreHome: 1,
        scoreAway: 0,
        status: "finished",
        winnerEntryId: 14,
      }),
      match({
        id: 312,
        treeNo: 2,
        round: 2,
        slot: 1,
        leg: 2,
        homeEntryId: 16,
        awayEntryId: 14,
        homeTeamName: "己队",
        awayTeamName: "丁队",
        scoreHome: 0,
        scoreAway: 0,
        status: "finished",
        winnerEntryId: 14,
      }),
    ];
    await renderTab({ stages: [qualifierStage()], matches: twoLeg });

    expect(text()).toContain("已晋级 · 甲队");
    expect(text()).not.toContain("已晋级 · 丙队");
    // 每棵树只在聚合后的决赛行挂一个徽标（两回合共 4 行，不能出现 4 个或 2 个同队徽标）
    expect(text().match(/已晋级/g)).toHaveLength(2);
    const boxes = [...(host?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [])];
    expect(boxes).toHaveLength(2);
    expect(boxes.every((b) => b.checked)).toBe(true);
  });

  it("全部树结束后列出 Q 个胜者并手动加入下一阶段名册", async () => {
    const next: StageDTO = {
      id: 11,
      kind: "round_robin",
      sortOrder: 2,
      name: null,
      config: { loops: 1 },
      entries: [],
    };
    await renderTab({ stages: [qualifierStage(), next], matches: FINISHED_MATCHES });

    expect(text()).toContain("晋级名单");
    const boxes = [...(host?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [])];
    expect(boxes).toHaveLength(2);
    expect(boxes.every((b) => b.checked)).toBe(true);

    selectByLabel("加入阶段", "11");
    await click(button("加入下一阶段"));
    expect(calls("POST", "/stages/11/entries")[0]?.body).toEqual({ entryIds: [11, 14] });
  });

  it("Q>4 时树区块默认折叠，可展开", async () => {
    await renderTab({ stages: [qualifierStage()], shape: SHAPE_10_5, entries: [
      ...ENTRIES,
      ...Array.from({ length: 4 }, (_, i) => ({
        ...ENTRIES[i],
        id: 17 + i,
        teamId: 107 + i,
        teamName: `队${7 + i}`,
        seed: 7 + i,
      })),
    ] });

    expect(text()).toContain("资格赛 · 10 队 → 5 名额");
    expect(buttons().filter((b) => (b.textContent ?? "").trim() === "展开")).toHaveLength(5);
    expect(text()).not.toContain("还没有落位");

    await click(buttons().find((b) => (b.textContent ?? "").trim() === "展开")!);
    expect(text()).toContain("还没有落位");
  });
});

describe("资格赛落位与清空", () => {
  it("落位弹层填满 4 个槽位后 PUT slots（轮空用 null 客队）", async () => {
    await renderTab({ stages: [qualifierStage()], matches: [] });
    await click(button("落位"));

    // 落位弹层已迁入统一 Modal（Portal 到 body），用 document 查询
    const dialog = document.querySelector<HTMLElement>(".qualifier-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain("资格赛落位");
    const dialogButton = (label: string) => {
      const found = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => (b.textContent ?? "").trim() === label,
      );
      if (!found) throw new Error(`弹层里找不到按钮「${label}」`);
      return found;
    };
    const save = dialogButton("保存落位");
    expect(save.disabled).toBe(true);

    selectByLabel("第 1 棵树第 1 场主队", "11", dialog);
    selectByLabel("第 1 棵树第 1 场客队", "12", dialog);
    selectByLabel("第 1 棵树第 2 场主队", "13", dialog);
    selectByLabel("第 1 棵树第 2 场客队", "bye", dialog);
    selectByLabel("第 2 棵树第 1 场主队", "14", dialog);
    selectByLabel("第 2 棵树第 1 场客队", "15", dialog);
    selectByLabel("第 2 棵树第 2 场主队", "16", dialog);
    selectByLabel("第 2 棵树第 2 场客队", "bye", dialog);

    expect(dialogButton("保存落位").disabled).toBe(false);
    await click(dialogButton("保存落位"));

    expect(calls("PUT", "/qualifier")[0]).toMatchObject({
      path: "/api/admin/tournaments/1/stages/10/qualifier",
      body: {
        slots: [
          { tree: 1, slot: 1, homeEntryId: 11, awayEntryId: 12 },
          { tree: 1, slot: 2, homeEntryId: 13, awayEntryId: null },
          { tree: 2, slot: 1, homeEntryId: 14, awayEntryId: 15 },
          { tree: 2, slot: 2, homeEntryId: 16, awayEntryId: null },
        ],
      },
    });
  });

  it("清空赛程先弹确认框：取消不发 DELETE，确认后才 DELETE qualifier", async () => {
    // 清空只对未开打的场次开放（服务端 started>0 会 409）
    await renderTab({
      stages: [qualifierStage()],
      matches: [match({ id: 301, treeNo: 1, round: 1, slot: 1, homeEntryId: 11, awayEntryId: 12 })],
    });

    const confirmButton = (label: string) => {
      const found = [
        ...document.querySelectorAll<HTMLButtonElement>(".feedback-confirm-actions button"),
      ].find((b) => (b.textContent ?? "").trim() === label);
      if (!found) throw new Error(`确认框里找不到按钮「${label}」`);
      return found;
    };

    await click(button("清空赛程"));
    const dialog = document.querySelector<HTMLElement>(".feedback-confirm-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector(".feedback-confirm-message")?.textContent).toBe(
      "清空资格赛全部场次？",
    );
    expect(confirmButton("确认").classList.contains("btn-danger")).toBe(true);

    await click(confirmButton("取消"));
    expect(document.querySelector(".feedback-confirm-dialog")).toBeNull();
    expect(calls("DELETE", "/qualifier")).toHaveLength(0);

    await click(button("清空赛程"));
    expect(document.querySelector<HTMLElement>(".feedback-confirm-message")?.textContent).toBe(
      "清空资格赛全部场次？",
    );
    await click(confirmButton("确认"));
    expect(document.querySelector(".feedback-confirm-dialog")).toBeNull();
    expect(calls("DELETE", "/qualifier")).toHaveLength(1);
    expect(calls("DELETE", "/qualifier")[0].path).toBe(
      "/api/admin/tournaments/1/stages/10/qualifier",
    );
  });
});
