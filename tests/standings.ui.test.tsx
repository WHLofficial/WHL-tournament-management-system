// @vitest-environment jsdom
// 积分榜网页表「下轮」列：未完成阶段在「近 5 场」后渲染对手队徽/「—」，finished 阶段整列隐藏；
// 多组/分隔线/图例的 colSpan 跟随列数；分享卡改走 StandingsShareButton 预设菜单（完整/标准/极简/自定义列），
// drawTableCard 收到按所选列裁剪后的 TableCardData。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import StandingsTab, { StandingsTables } from "../src/pages/StandingsTab";
import type { TableCardData } from "../src/lib/share";
import type {
  RankZone,
  RankZoneSettings,
  StageStandingDTO,
  StandingRowDTO,
} from "../shared/types";

const { drawTableCardMock, apiMock } = vi.hoisted(() => ({
  drawTableCardMock: vi.fn(),
  apiMock: vi.fn(),
}));
vi.mock("../src/lib/share", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/share")>();
  return { ...actual, drawTableCard: drawTableCardMock };
});
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  // 分享弹窗打开后会把 canvas 转 dataURL（jsdom 未实现）与探测 canShare；stub 掉避免噪音
  HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,";
  HTMLCanvasElement.prototype.toBlob = function (cb) {
    cb(new Blob(["x"], { type: "image/png" }));
  };
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function unmountCurrent() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
}

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

async function openSharePreset(container: HTMLElement, name: string) {
  const shareBtn = container.querySelector("button.share-btn") as HTMLButtonElement;
  await act(async () => {
    shareBtn.click();
  });
  const item = [...container.querySelectorAll('[role="menuitem"]')].find(
    (el) => el.textContent?.trim() === name,
  ) as HTMLButtonElement;
  expect(item).toBeTruthy();
  await act(async () => {
    item.click();
  });
  await flush();
}

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
  drawTableCardMock.mockReset();
  apiMock.mockReset();
  window.localStorage.clear();
});

function row(over: Partial<StandingRowDTO> = {}): StandingRowDTO {
  return {
    entryId: 1,
    teamId: 1,
    teamName: "甲队",
    teamLogoUrl: null,
    seed: 1,
    played: 3,
    won: 2,
    drawn: 1,
    lost: 0,
    goalsFor: 5,
    goalsAgainst: 1,
    penWon: 0,
    penLost: 0,
    pts: 7,
    pointsDeducted: 0,
    carriedPts: 0,
    fairPlay: 0,
    form: ["W", "D", "W"],
    nextOpponent: null,
    rank: 1,
    ...over,
  };
}

function stage(over: Partial<StageStandingDTO> = {}): StageStandingDTO {
  return {
    stageId: 7,
    kind: "group",
    name: null,
    sortOrder: 1,
    groups: [{ groupId: 21, name: "A", rows: [] }],
    carry: null,
    finished: false,
    ...over,
  };
}

function zone(over: Partial<RankZone> = {}): RankZone {
  return {
    id: "z1",
    name: "晋级",
    from: 1,
    to: 1,
    color: "#16a34a",
    enabled: true,
    scope: { kind: "all" },
    ...over,
  };
}

describe("StandingsTables 下轮列", () => {
  it("未完成阶段：表头有「下轮」，有对手画 20px 队徽（title/aria-label），无对手画「—」", () => {
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({
              entryId: 1,
              teamId: 1,
              teamName: "甲队",
              rank: 1,
              nextOpponent: {
                teamId: 2,
                teamName: "乙队",
                teamLogoUrl: "https://cdn.example/b.png",
              },
            }),
            row({ entryId: 2, teamId: 2, teamName: "丙队", rank: 2, nextOpponent: null }),
            row({
              entryId: 3,
              teamId: 3,
              teamName: "丁队",
              rank: 3,
              nextOpponent: { teamId: 4, teamName: "戊队", teamLogoUrl: null },
            }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} />);
    const table = host!.querySelector("table.standings-table")!;
    const headers = [...table.querySelectorAll("thead th")];
    expect(headers).toHaveLength(12);
    expect(headers[10]?.textContent?.trim()).toBe("近 5 场");
    expect(headers[11]?.textContent?.trim()).toBe("下轮");
    expect(headers.at(-1)?.textContent?.trim()).toBe("下轮");
    expect(table.querySelector("thead th.next-col")?.textContent?.trim()).toBe("下轮");

    const trs = [...table.querySelectorAll("tbody tr")];
    expect(trs).toHaveLength(3);

    // 有队徽 URL：外层标题/可访问名 + 内层 20px img
    const opp1 = trs[0].querySelector("td.next-col .next-opp")!;
    expect(opp1.getAttribute("title")).toBe("下一场对手：乙队");
    expect(opp1.getAttribute("aria-label")).toBe("下一场对手：乙队");
    expect(opp1.getAttribute("role")).toBe("img");
    const img = opp1.querySelector("img.team-logo") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("https://cdn.example/b.png");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.style.width).toBe("20px");
    expect(img.style.height).toBe("20px");

    // 无 nextOpponent：muted「—」且带 title，不渲染 .next-opp
    const cell2 = trs[1].querySelector("td.next-col")!;
    expect(cell2.querySelector(".next-opp")).toBeNull();
    const dash = cell2.querySelector("span.muted")!;
    expect(dash.textContent).toBe("—");
    expect(dash.getAttribute("title")).toBe("暂无下一场对手");

    // 有对手但缺徽：TeamLogo 色块首字回落
    const opp3 = trs[2].querySelector("td.next-col .next-opp")!;
    expect(opp3.getAttribute("title")).toBe("下一场对手：戊队");
    expect(opp3.getAttribute("aria-label")).toBe("下一场对手：戊队");
    const fallback = opp3.querySelector(".team-logo-fallback")!;
    expect(fallback.textContent).toBe("戊");
    expect(fallback.getAttribute("aria-hidden")).toBe("true");
    expect(fallback.hasAttribute("aria-label")).toBe(false);
  });

  it("finished: true 阶段：不渲染「下轮」表头与单元格，列数回到 11", () => {
    const st = stage({
      finished: true,
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({
              entryId: 1,
              nextOpponent: { teamId: 2, teamName: "乙队", teamLogoUrl: null },
            }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} />);
    const table = host!.querySelector("table.standings-table")!;
    expect(table.querySelectorAll("thead th")).toHaveLength(11);
    expect(table.querySelector("th.next-col")).toBeNull();
    expect(table.querySelector("td.next-col")).toBeNull();
    expect(table.querySelector(".next-opp")).toBeNull();
    expect(table.textContent).not.toContain("下轮");
    const tr = table.querySelector("tbody tr")!;
    expect(tr.children).toHaveLength(11);
  });

  it("finished 缺省（旧接口）视为未打完：仍显示「下轮」列", () => {
    const st: StageStandingDTO = {
      stageId: 8,
      kind: "round_robin",
      name: null,
      sortOrder: 1,
      groups: [{ groupId: null, name: "", rows: [row()] }],
      carry: null,
    };
    mount(<StandingsTables standings={[st]} />);
    const table = host!.querySelector("table.standings-table")!;
    const headers = [...table.querySelectorAll("thead th")];
    expect(headers).toHaveLength(12);
    expect(headers[10]?.textContent?.trim()).toBe("近 5 场");
    expect(headers[11]?.textContent?.trim()).toBe("下轮");
    expect(table.querySelector("th.next-col")?.textContent?.trim()).toBe("下轮");
    expect(table.querySelector("tbody tr")?.children).toHaveLength(12);
  });

  it("多组阶段：每张表都有「下轮」列，分隔线 colSpan 跟随动态列数", () => {
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({ entryId: 1, teamId: 1, teamName: "甲队", rank: 1 }),
            row({ entryId: 2, teamId: 2, teamName: "乙队", rank: 2 }),
          ],
        },
        {
          groupId: 22,
          name: "B",
          rows: [
            row({ entryId: 3, teamId: 3, teamName: "丙队", rank: 1 }),
            row({ entryId: 4, teamId: 4, teamName: "丁队", rank: 2 }),
          ],
        },
      ],
    });
    const settings: RankZoneSettings = { style: "divider", zones: [zone()] };
    mount(<StandingsTables standings={[st]} rankZones={settings} />);
    const tables = [...host!.querySelectorAll("table.standings-table")];
    expect(tables).toHaveLength(2);
    for (const t of tables) {
      const headers = [...t.querySelectorAll("thead th")];
      expect(headers).toHaveLength(12);
      expect(headers[10]?.textContent?.trim()).toBe("近 5 场");
      expect(headers[11]?.textContent?.trim()).toBe("下轮");
      expect(t.querySelector("th.next-col")?.textContent?.trim()).toBe("下轮");
      const dividerCell = t.querySelector("tr.standings-divider td") as HTMLTableCellElement;
      expect(dividerCell).not.toBeNull();
      expect(dividerCell.colSpan).toBe(12);
      expect(dividerCell.textContent).toContain("晋级");
    }
  });

  it("strip 图例 colSpan 跟随列数：未完成 12、finished 11", () => {
    const settings: RankZoneSettings = { style: "strip", zones: [zone()] };
    const rows = [row({ rank: 1 })];
    mount(
      <StandingsTables
        standings={[stage({ groups: [{ groupId: 21, name: "A", rows }] })]}
        rankZones={settings}
      />,
    );
    let legendCell = host!.querySelector("tfoot td") as HTMLTableCellElement;
    expect(legendCell).not.toBeNull();
    expect(legendCell.colSpan).toBe(12);
    expect(legendCell.textContent).toContain("晋级");

    mount(
      <StandingsTables
        standings={[
          stage({ finished: true, groups: [{ groupId: 21, name: "A", rows }] }),
        ]}
        rankZones={settings}
      />,
    );
    legendCell = host!.querySelector("tfoot td") as HTMLTableCellElement;
    expect(legendCell).not.toBeNull();
    expect(legendCell.colSpan).toBe(11);
  });

  it("分享卡参数：未完成阶段加宽 954 并传队徽列数据；finished 阶段保持默认 890", async () => {
    const share = {
      tournamentName: "2026 春季联赛",
      url: "https://example.com/t/1?tab=standings",
    };
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({
              entryId: 1,
              teamName: "甲队",
              nextOpponent: {
                teamId: 2,
                teamName: "乙队",
                teamLogoUrl: "https://cdn.example/b.png",
              },
            }),
            row({ entryId: 2, teamName: "丙队", nextOpponent: null }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} share={share} />);
    await openSharePreset(host!, "完整");
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.width).toBe(954);
    expect(data.badgeCol).toBe(11);
    expect(data.columns).toHaveLength(12);
    expect(data.columns[11]).toBe("下轮");
    expect(data.colWidths).toHaveLength(12);
    expect(data.colWidths?.[11]).toBe(64);
    expect(data.rows).toHaveLength(2);
    expect(data.rows?.[0]).toHaveLength(12);
    expect(data.rows?.[0]?.[11]).toBe("");
    expect(data.badges).toEqual([
      { name: "乙队", logoUrl: "https://cdn.example/b.png" },
      null,
    ]);
    // 原有字段全部保留
    expect(data.nameCol).toBe(1);
    expect(data.logoCol).toBe(1);
    expect(data.formCol).toBe(10);
    expect(data.strongCol).toBe(9);
    expect(data.logos).toEqual([null, null]);
    expect(data.forms).toEqual([
      ["W", "D", "W"],
      ["W", "D", "W"],
    ]);
    expect(data.zones).toBeUndefined();
    expect(data.url).toBe(share.url);

    drawTableCardMock.mockReset();
    mount(<StandingsTables standings={[{ ...st, finished: true }]} share={share} />);
    await openSharePreset(host!, "完整");
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const done = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(done.width).toBe(890);
    expect(done.badgeCol).toBeUndefined();
    expect(done.badges).toBeUndefined();
    expect(done.columns).toHaveLength(11);
    expect(done.columns).not.toContain("下轮");
    expect(done.colWidths).toHaveLength(11);
    expect(done.rows?.[0]).toHaveLength(11);
  });

  it("多组阶段分享卡：rows 不传，groups 按组分块，badges 按组/行顺序展平", async () => {
    const share = {
      tournamentName: "2026 春季联赛",
      url: "https://example.com/t/1?tab=standings",
    };
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({
              entryId: 1,
              teamName: "甲队",
              nextOpponent: {
                teamId: 3,
                teamName: "丙队",
                teamLogoUrl: "https://cdn.example/c.png",
              },
            }),
            row({ entryId: 2, teamName: "乙队", nextOpponent: null }),
          ],
        },
        {
          groupId: 22,
          name: "B",
          rows: [
            row({
              entryId: 3,
              teamName: "丙队",
              nextOpponent: { teamId: 1, teamName: "甲队", teamLogoUrl: null },
            }),
            row({ entryId: 4, teamName: "丁队", nextOpponent: null }),
            row({ entryId: 5, teamName: "戊队", nextOpponent: null }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} share={share} />);
    await openSharePreset(host!, "完整");
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.width).toBe(954);
    expect(data.badgeCol).toBe(11);
    expect(data.rows).toBeUndefined();
    expect(data.groups).toHaveLength(2);
    expect(data.groups?.[0]?.label).toBe("A 组");
    expect(data.groups?.[0]?.rows).toHaveLength(2);
    expect(data.groups?.[1]?.label).toBe("B 组");
    expect(data.groups?.[1]?.rows).toHaveLength(3);
    // 分组行与单表同宽（12 列），下轮列为空文本占位
    for (const block of data.groups ?? []) {
      for (const r of block.rows) {
        expect(r).toHaveLength(12);
        expect(r[11]).toBe("");
      }
    }
    // badges 按组/行顺序展平（A 组 2 行 + B 组 3 行）
    expect(data.badges).toEqual([
      { name: "丙队", logoUrl: "https://cdn.example/c.png" },
      null,
      { name: "甲队", logoUrl: null },
      null,
      null,
    ]);
  });

  it("阶段标题分享按钮：share 存在时渲染「分享」，缺失或为 null 时不渲染", () => {
    const st = stage({ groups: [{ groupId: 21, name: "A", rows: [row()] }] });
    mount(<StandingsTables standings={[st]} />);
    expect(host!.querySelector("button.share-btn")).toBeNull();
    mount(<StandingsTables standings={[st]} share={null} />);
    expect(host!.querySelector("button.share-btn")).toBeNull();

    mount(
      <StandingsTables
        standings={[st]}
        share={{ tournamentName: "2026 春季联赛", url: "https://example.com/t/1?tab=standings" }}
      />,
    );
    const btn = host!.querySelector(
      "h3.stage-head button.share-btn",
    ) as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    expect(btn!.textContent?.trim()).toBe("分享");
    expect(btn!.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn!.getAttribute("aria-expanded")).toBe("false");
  });

  it("菜单选「极简」：分享卡按 4 列裁剪为 697px，弹窗标题与关闭按钮保持", async () => {
    const share = {
      tournamentName: "2026 春季联赛",
      url: "https://example.com/t/1?tab=standings",
    };
    const st = stage({
      name: "A组",
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({ entryId: 1, rank: 1, teamName: "甲队", played: 3, pts: 7 }),
            row({ entryId: 2, rank: 2, teamName: "乙队", played: 4, pts: 5 }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} share={share} />);
    await act(async () => {
      (host!.querySelector("button.share-btn") as HTMLButtonElement).click();
    });
    expect(
      [...host!.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim()),
    ).toEqual(["完整", "标准", "极简", "自定义列…"]);
    const minimal = [...host!.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.textContent?.trim() === "极简",
    ) as HTMLButtonElement;
    await act(async () => {
      minimal.click();
    });
    await flush();
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.width).toBe(697);
    expect(data.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(data.colWidths).toEqual([40, 230, 54.5, 61]);
    expect(data.rows).toEqual([
      ["1", "甲队", "3", "7"],
      ["2", "乙队", "4", "5"],
    ]);
    expect(data.formCol).toBeUndefined();
    expect(data.badgeCol).toBeUndefined();
    const dialog = document.querySelector(".share-dialog")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector(".share-dialog-head h3")?.textContent).toBe("分享「A组积分榜」");
    await act(async () => {
      (dialog.querySelector("button.share-close") as HTMLButtonElement).click();
    });
    expect(document.querySelector(".share-dialog")).toBeNull();
  });

  it("finished 阶段选「完整」：分享卡去掉下轮为 11 列 890，列设置「下轮」禁用且保持勾选", async () => {
    const share = {
      tournamentName: "2026 春季联赛",
      url: "https://example.com/t/1?tab=standings",
    };
    const st = stage({
      finished: true,
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({
              entryId: 1,
              nextOpponent: { teamId: 2, teamName: "乙队", teamLogoUrl: null },
            }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} share={share} />);
    await openSharePreset(host!, "完整");
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.width).toBe(890);
    expect(data.columns).toHaveLength(11);
    expect(data.columns).not.toContain("下轮");
    expect(data.badgeCol).toBeUndefined();
    expect(data.badges).toBeUndefined();
    expect(data.colWidths).toHaveLength(11);

    const toggle = document.querySelector(".share-columns-toggle") as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      toggle.click();
    });
    const nextLabel = [...document.querySelectorAll(".share-columns-item")].find(
      (el) => el.textContent?.trim() === "下轮",
    ) as HTMLLabelElement | undefined;
    expect(nextLabel).toBeTruthy();
    const nextCheckbox = nextLabel!.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(nextCheckbox.disabled).toBe(true);
    expect(nextCheckbox.checked).toBe(true);
    expect(document.querySelector(".share-dialog")!.textContent).toContain(
      "阶段已结束，下轮暂不显示",
    );
  });

  it("多组阶段选「标准」：groups 各行按 8 列裁剪，zones 行色仍按组/行扁平对齐", async () => {
    const share = {
      tournamentName: "2026 春季联赛",
      url: "https://example.com/t/1?tab=standings",
    };
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({ entryId: 1, teamId: 1, teamName: "甲队", rank: 1 }),
            row({ entryId: 2, teamId: 2, teamName: "乙队", rank: 2 }),
          ],
        },
        {
          groupId: 22,
          name: "B",
          rows: [
            row({ entryId: 3, teamId: 3, teamName: "丙队", rank: 1 }),
            row({ entryId: 4, teamId: 4, teamName: "丁队", rank: 2 }),
            row({ entryId: 5, teamId: 5, teamName: "戊队", rank: 3 }),
          ],
        },
      ],
    });
    const settings: RankZoneSettings = { style: "strip", zones: [zone()] };
    mount(<StandingsTables standings={[st]} share={share} rankZones={settings} />);
    await openSharePreset(host!, "标准");
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.width).toBe(697);
    expect(data.columns).toEqual(["#", "球队", "赛", "胜", "平", "负", "净", "积分"]);
    expect(data.colWidths).toEqual([40, 230, 54.5, 54.5, 54.5, 54.5, 52, 61]);
    expect(data.rows).toBeUndefined();
    expect(data.groups).toHaveLength(2);
    expect(data.groups?.[0]?.label).toBe("A 组");
    expect(data.groups?.[1]?.label).toBe("B 组");
    expect(data.groups?.[0]?.rows[0]).toEqual(["1", "甲队", "3", "2", "1", "0", "4", "7"]);
    for (const block of data.groups ?? []) {
      for (const r of block.rows) {
        expect(r).toHaveLength(8);
      }
    }
    expect(data.zones?.style).toBe("strip");
    expect(data.zones?.rowColors).toHaveLength(5);
    expect(data.formCol).toBeUndefined();
    expect(data.badgeCol).toBeUndefined();
  });

  it("自定义列…：列设置面板默认展开，仅锁定列进入分享卡数据", async () => {
    const share = {
      tournamentName: "2026 春季联赛",
      url: "https://example.com/t/1?tab=standings",
    };
    const st = stage({ groups: [{ groupId: 21, name: "A", rows: [row()] }] });
    mount(<StandingsTables standings={[st]} share={share} />);
    await openSharePreset(host!, "自定义列…");
    expect(document.querySelector(".share-columns-panel")).not.toBeNull();
    const locked = ["#", "球队", "赛", "积分"];
    const items = [...document.querySelectorAll(".share-columns-item")] as HTMLLabelElement[];
    expect(items).toHaveLength(12);
    for (const item of items) {
      const input = item.querySelector('input[type="checkbox"]') as HTMLInputElement;
      const label = item.textContent?.trim() ?? "";
      if (locked.includes(label)) {
        expect(input.checked).toBe(true);
        expect(input.disabled).toBe(true);
      } else {
        expect(input.checked).toBe(false);
      }
    }
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.width).toBe(697);
    expect(data.columns).toEqual(locked);
    expect(data.rows).toEqual([["1", "甲队", "3", "7"]]);
  });

  it("640px 媒体查询：积分榜下轮列与近 5 场一起隐藏", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
    expect(css).toMatch(/\.standings-table\s+\.next-col\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.standings-table\s+\.form-col\s*\{[^}]*display:\s*none/);
    expect(css).not.toContain("「下轮」列窄屏不隐藏");
  });
});

describe("StandingsTables M4 表头语义", () => {
  it("主表：列头全部 th[scope=col]，队名是 th[scope=row] 且保留队徽与队名", () => {
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({ entryId: 1, teamId: 1, teamName: "甲队", rank: 1 }),
            row({ entryId: 2, teamId: 2, teamName: "乙队", rank: 2 }),
          ],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} />);
    const table = host!.querySelector("table.standings-table")!;
    const headers = [...table.querySelectorAll("thead th")];
    expect(headers).toHaveLength(12);
    expect(headers.every((th) => th.getAttribute("scope") === "col")).toBe(true);
    expect(table.querySelectorAll('thead th[scope="col"]')).toHaveLength(12);
    // 队名不再用 td，全部改为行头
    expect(table.querySelectorAll("td.team-col")).toHaveLength(0);
    const rowHeads = [...table.querySelectorAll('tbody th[scope="row"]')];
    expect(rowHeads).toHaveLength(2);
    for (const th of rowHeads) {
      expect(th.tagName).toBe("TH");
      expect(th.classList.contains("team-col")).toBe(true);
      expect(th.querySelector(".cell-with-logo")).not.toBeNull();
    }
    expect(rowHeads[0].textContent).toContain("甲队");
    expect(rowHeads[0].querySelector(".team-logo-fallback")?.textContent).toBe("甲");
    expect(rowHeads[1].textContent).toContain("乙队");
    // 行结构保持：排名仍是 TD，队名行头位于第 2 列，整行 12 格
    const firstRow = table.querySelector("tbody tr")!;
    expect(firstRow.children).toHaveLength(12);
    expect(firstRow.children[0].tagName).toBe("TD");
    expect(firstRow.children[1]).toBe(rowHeads[0]);
  });

  it("分组表：每张表列头 th[scope=col]，队名行头 th[scope=row] 含队徽与文本", () => {
    const st = stage({
      groups: [
        {
          groupId: 21,
          name: "A",
          rows: [
            row({
              entryId: 1,
              teamId: 1,
              teamName: "甲队",
              rank: 1,
              teamLogoUrl: "https://cdn.example/a.png",
            }),
          ],
        },
        {
          groupId: 22,
          name: "B",
          rows: [row({ entryId: 2, teamId: 2, teamName: "乙队", rank: 1 })],
        },
      ],
    });
    mount(<StandingsTables standings={[st]} />);
    const tables = [...host!.querySelectorAll("table.standings-table")];
    expect(tables).toHaveLength(2);
    const expectedNames = ["甲队", "乙队"];
    tables.forEach((t, i) => {
      const headers = [...t.querySelectorAll("thead th")];
      expect(headers).toHaveLength(12);
      expect(headers.every((th) => th.getAttribute("scope") === "col")).toBe(true);
      expect(t.querySelectorAll("td.team-col")).toHaveLength(0);
      const rowHeads = [...t.querySelectorAll('tbody th[scope="row"]')];
      expect(rowHeads).toHaveLength(1);
      expect(rowHeads[0].classList.contains("team-col")).toBe(true);
      expect(rowHeads[0].textContent).toContain(expectedNames[i]);
    });
    const logo = tables[0].querySelector('tbody th[scope="row"] img.team-logo') as HTMLImageElement;
    expect(logo).not.toBeNull();
    expect(logo.getAttribute("src")).toBe("https://cdn.example/a.png");
    expect(logo.getAttribute("alt")).toBe("");
  });
});

describe("StandingsTables 排名段分隔线文字色", () => {
  it("亮底选黑字、暗底选白字", () => {
    const st = stage({ groups: [{ groupId: 21, name: "A", rows: [row({ rank: 1 })] }] });
    mount(
      <StandingsTables
        standings={[st]}
        rankZones={{ style: "divider", zones: [zone({ color: "#16a34a" })] }}
      />,
    );
    let label = host!.querySelector("tr.standings-divider .standings-divider-label") as HTMLElement;
    expect(label).not.toBeNull();
    expect(label.style.color).toBe("rgb(0, 0, 0)");

    mount(
      <StandingsTables
        standings={[st]}
        rankZones={{ style: "divider", zones: [zone({ color: "#dc2626" })] }}
      />,
    );
    label = host!.querySelector("tr.standings-divider .standings-divider-label") as HTMLElement;
    expect(label).not.toBeNull();
    expect(label.style.color).toBe("rgb(255, 255, 255)");
  });
});

describe("StandingsTables 同分说明（公平竞赛积分系数）", () => {
  const st = stage({ groups: [{ groupId: 21, name: "A", rows: [row()] }] });

  function noteText(): string {
    return host!.querySelector(".standings-note")?.textContent ?? "";
  }

  it("旧响应（无 tiebreakers、无 fairPlay）：默认链 + 默认系数 1/3", () => {
    mount(<StandingsTables standings={[st]} />);
    expect(noteText()).toContain(
      "排名依次比较积分、净胜球、进球数、相互战绩；仍相同则比较公平竞赛积分（黄牌×1 + 红牌×3，低者靠前），再按报名顺序排列。",
    );
  });

  it("chain=[] 且传自定义 fairPlay：说明未启用其他规则并显示传入系数", () => {
    mount(<StandingsTables standings={[st]} tiebreakers={[]} fairPlay={{ yellow: 2, red: 3 }} />);
    expect(noteText()).toContain(
      "当前未启用其他同分规则，积分相同先比较公平竞赛积分（黄牌×2 + 红牌×3，低者靠前），再按报名顺序排列。",
    );
  });

  it("配置了同分链且传 fairPlay：链后比较公平竞赛积分并显示传入系数", () => {
    mount(
      <StandingsTables standings={[st]} tiebreakers={["h2h", "gd"]} fairPlay={{ yellow: 0, red: 5 }} />,
    );
    expect(noteText()).toContain(
      "排名依次比较积分、相互战绩、净胜球；仍相同则比较公平竞赛积分（黄牌×0 + 红牌×5，低者靠前），再按报名顺序排列。",
    );
  });
});

describe("StandingsTab 加载公平竞赛系数", () => {
  const st = stage({ groups: [{ groupId: 21, name: "A", rows: [row()] }] });

  it("响应带 fairPlay：按该系数渲染同分说明", async () => {
    apiMock.mockResolvedValue({
      standings: [st],
      rankZones: null,
      tiebreakers: [],
      fairPlay: { yellow: 2, red: 3 },
    });
    mount(<StandingsTab tournamentId={7} />);
    await flush();
    await flush();
    expect(apiMock).toHaveBeenCalledWith("/api/admin/tournaments/7/standings");
    const note = host!.querySelector(".standings-note")?.textContent ?? "";
    expect(note).toContain("公平竞赛积分");
    expect(note).toContain("黄牌×2 + 红牌×3");
    expect(note).toContain("低者靠前");
    expect(note).toContain("当前未启用其他同分规则");
  });

  it("旧响应没有 fairPlay：回退默认系数 1/3", async () => {
    apiMock.mockResolvedValue({ standings: [st], rankZones: null, tiebreakers: ["gd"] });
    mount(<StandingsTab tournamentId={7} />);
    await flush();
    await flush();
    expect(host!.querySelector(".standings-note")?.textContent).toContain(
      "排名依次比较积分、净胜球；仍相同则比较公平竞赛积分（黄牌×1 + 红牌×3，低者靠前），再按报名顺序排列。",
    );
  });
});
