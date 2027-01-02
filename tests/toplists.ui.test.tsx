// @vitest-environment jsdom
// 球队红黄牌榜不再展示公平竞赛分：页面表与分享卡均为 3 列，顺序严格跟随接口返回，不按 fairPlay 重排。
// 仓库未装 @testing-library，沿用 tests/standings.ui.test.tsx 的 react-dom/client + act 手搓范式。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Toplists } from "../src/components/Toplists";
import type { TableCardData } from "../src/lib/share";

const { apiMock, drawTableCardMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
  drawTableCardMock: vi.fn(),
}));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});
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

async function clickButton(selector: string, label: string) {
  const btn = [...(host?.querySelectorAll<HTMLButtonElement>(selector) ?? [])].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!btn) throw new Error(`找不到按钮「${label}」（${selector}）`);
  await act(async () => {
    btn.click();
  });
  await flush();
}

interface CardsTeamFixture {
  teamId: number;
  teamName: string;
  yellows: number;
  reds: number;
  fairPlay?: number;
}

function cardsTeams(): CardsTeamFixture[] {
  return [
    // 旧数据/旧读模型可能没有 fairPlay 字段：缺字段不崩，也不展示
    { teamId: 1, teamName: "甲队", yellows: 2, reds: 1 },
    // fairPlay 故意高于甲队：前端若按 fairPlay 重排会让乙队跑到第一，期望严格跟随数组顺序
    { teamId: 2, teamName: "乙队", yellows: 1, reds: 0, fairPlay: 9 },
  ];
}

function prime(teams: CardsTeamFixture[] = cardsTeams()) {
  apiMock.mockImplementation(async (path: string) => {
    if (path === "/api/admin/tournaments/7/toplists") {
      return {
        scorers: [],
        assists: [],
        cardsPlayers: [],
        injuries: [],
        teamGoals: [{ teamId: 1, teamName: "甲队", count: 5 }],
        teamConceded: [],
        cleanSheets: [],
        cardsTeams: teams,
      };
    }
    if (path === "/api/admin/tournaments/7/injuries") return { groups: [] };
    throw new Error(`未预期的接口调用：${path}`);
  });
}

function headers(): string[] {
  return [...(host?.querySelectorAll(".toplist-panel thead th") ?? [])].map((th) =>
    (th.textContent ?? "").trim(),
  );
}

function rows(): string[][] {
  return [...(host?.querySelectorAll(".toplist-panel tbody tr") ?? [])].map((tr) =>
    [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").trim()),
  );
}

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  for (const el of document.querySelectorAll("[data-whl-portal]")) el.remove();
  document.body.style.overflow = "";
  drawTableCardMock.mockReset();
  apiMock.mockReset();
});

describe("Toplists 球队红黄牌榜（不展示公平竞赛分）", () => {
  it("表头仅「# / 球队 / 牌」，每行 3 列且严格跟随接口顺序；页面不出现「公平竞赛分」", async () => {
    prime();
    mount(<Toplists tid={7} base="/api/admin" />);
    await flush();
    await flush();

    await clickButton(".seg-control button", "球队榜");
    expect(headers()).toEqual(["#", "球队", "进球"]);

    await clickButton(".toplist-menu button", "红黄牌榜");
    expect(headers()).toEqual(["#", "球队", "牌"]);
    const tableRows = rows();
    expect(tableRows).toHaveLength(2);
    expect(tableRows.every((r) => r.length === 3)).toBe(true);
    // 表内牌列为 CSS 牌图标 + 数字（emoji 只用于分享卡 plain 文本）
    expect(tableRows[0]).toEqual(["1", "甲队", "2 1"]);
    expect(tableRows[1]).toEqual(["2", "乙队", "1"]);
    expect(host?.textContent).not.toContain("公平竞赛分");

    const trs = host?.querySelectorAll(".toplist-panel tbody tr") ?? [];
    expect(trs[0].querySelectorAll(".fcard-yellow")).toHaveLength(1);
    expect(trs[0].querySelectorAll(".fcard-red")).toHaveLength(1);
    expect(trs[1].querySelectorAll(".fcard-yellow")).toHaveLength(1);
    expect(trs[1].querySelectorAll(".fcard-red")).toHaveLength(0);
  });

  it("分享卡 3 列：columns / colWidths / rows 与页面一致，牌列用 emoji 文本", async () => {
    prime();
    mount(
      <Toplists
        tid={7}
        base="/api/admin"
        share={{
          tournamentName: "测试杯",
          url: "https://example.test/t/7?tab=toplists",
          coverUrl: null,
        }}
      />,
    );
    await flush();
    await flush();

    await clickButton(".seg-control button", "球队榜");
    await clickButton(".toplist-menu button", "红黄牌榜");
    await clickButton(".share-btn", "分享");
    await flush();
    await flush();

    expect(drawTableCardMock).toHaveBeenCalledTimes(1);
    const data = drawTableCardMock.mock.calls[0][1] as TableCardData;
    expect(data.title).toBe("球队红黄牌榜");
    expect(data.columns).toEqual(["#", "球队", "牌"]);
    expect(data.colWidths).toEqual([0.5, 2.6, 1]);
    expect(data.rows).toHaveLength(2);
    expect(data.rows.every((r) => r.length === 3)).toBe(true);
    expect(data.rows[0][2]).toBe("2🟨 1🟥");
    expect(data.rows[1][2]).toBe("1🟨");
  });
});
