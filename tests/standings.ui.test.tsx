// @vitest-environment jsdom
// 积分榜网页表「下轮」列：未完成阶段在「近 5 场」后渲染对手队徽/「—」，finished 阶段整列隐藏；
// 多组/分隔线/图例的 colSpan 跟随列数；分享卡参数与网页同口径（加宽 954 + 队徽列）。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { StandingsTables } from "../src/pages/StandingsTab";
import type { TableCardData } from "../src/lib/share";
import type {
  RankZone,
  RankZoneSettings,
  StageStandingDTO,
  StandingRowDTO,
} from "../shared/types";

const { drawTableCardMock } = vi.hoisted(() => ({ drawTableCardMock: vi.fn() }));
vi.mock("../src/lib/share", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/share")>();
  return { ...actual, drawTableCard: drawTableCardMock };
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

afterEach(() => {
  unmountCurrent();
  drawTableCardMock.mockReset();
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
    expect(img.getAttribute("alt")).toBe("乙队");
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
    expect(fallback.getAttribute("aria-label")).toBe("戊队");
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
    expect(tr.querySelectorAll("td")).toHaveLength(11);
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
    expect(table.querySelector("tbody tr")?.querySelectorAll("td")).toHaveLength(12);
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
    await act(async () => {
      (host!.querySelector("button.share-btn") as HTMLButtonElement).click();
    });
    await flush();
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
    await act(async () => {
      (host!.querySelector("button.share-btn") as HTMLButtonElement).click();
    });
    await flush();
    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const done = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(done.width).toBeUndefined();
    expect(done.badgeCol).toBeUndefined();
    expect(done.badges).toBeUndefined();
    expect(done.columns).toHaveLength(11);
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
    await act(async () => {
      (host!.querySelector("button.share-btn") as HTMLButtonElement).click();
    });
    await flush();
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
});
