// @vitest-environment jsdom
// 球队红黄牌榜展示公平竞赛分：有值显示数字，旧数据缺 fairPlay 显示 —，分享卡列数一致。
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
    { teamId: 1, teamName: "甲队", yellows: 2, reds: 1, fairPlay: 4 },
    // 旧数据/旧读模型可能没有 fairPlay 字段
    { teamId: 2, teamName: "乙队", yellows: 1, reds: 0 },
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

describe("Toplists 球队红黄牌榜公平竞赛分", () => {
  it("表头有「公平竞赛分」，有值显示数字，旧数据缺 fairPlay 显示 —；其他球队榜不变", async () => {
    prime();
    mount(<Toplists tid={7} base="/api/admin" />);
    await flush();
    await flush();

    await clickButton(".seg-control button", "球队榜");
    expect(headers()).toEqual(["#", "球队", "进球"]);

    await clickButton(".toplist-menu button", "红黄牌榜");
    expect(headers()).toEqual(["#", "球队", "牌", "公平竞赛分"]);
    const tableRows = rows();
    expect(tableRows).toHaveLength(2);
    expect(tableRows[0][0]).toBe("1");
    expect(tableRows[0][1]).toBe("甲队");
    expect(tableRows[0][3]).toBe("4");
    expect(tableRows[1][1]).toBe("乙队");
    expect(tableRows[1][3]).toBe("—");
  });

  it("分享卡列数一致：columns / colWidths / rows 都是 4 列，缺 fairPlay 用 —", async () => {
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
    expect(data.columns).toEqual(["#", "球队", "牌", "公平竞赛分"]);
    expect(data.colWidths).toHaveLength(4);
    expect(data.rows).toHaveLength(2);
    expect(data.rows.every((r) => r.length === 4)).toBe(true);
    expect(data.rows[0][2]).toBe("2🟨 1🟥");
    expect(data.rows[0][3]).toBe("4");
    expect(data.rows[1][2]).toBe("1🟨");
    expect(data.rows[1][3]).toBe("—");
  });
});
