// @vitest-environment jsdom
// 公开单场页：次回合副注（首回合比分 / 实时总比分）与两回合取数（资格赛按树隔离）。
// 仓库未装 @testing-library，沿用 tests/public.schedule.ui.test.tsx 的 react-dom/client + act 范式。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import PublicMatchDetail, { tieLegsFor } from "../src/pages/PublicMatchDetail";
import type { MatchDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function unmountCurrent() {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function m(over: Partial<MatchDTO> = {}): MatchDTO {
  return {
    id: 2,
    stageId: 7,
    round: 2,
    slot: 3,
    treeNo: null,
    leg: 2,
    homeEntryId: null,
    awayEntryId: null,
    homeTeamName: "甲",
    awayTeamName: "乙",
    scoreHome: null,
    scoreAway: null,
    penHome: null,
    penAway: null,
    status: "pending",
    winnerEntryId: null,
    note: null,
    stageKind: "elim",
    events: [],
    ...over,
  };
}

async function renderAt(path: string, detail: MatchDTO, roundMatches: MatchDTO[]) {
  apiMock.mockImplementation((url: string) => {
    if (/\/matches\/\d+$/.test(url)) {
      return Promise.resolve({ match: detail, absences: { home: [], away: [] } });
    }
    if (url.includes("/matches?")) return Promise.resolve({ matches: roundMatches });
    if (url.includes("/lineup")) return Promise.resolve({});
    return Promise.resolve({ tournament: { name: "杯", coverUrl: null } });
  });
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/t/:id/match/:mid" element={<PublicMatchDetail />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  await flush();
  await flush();
}

afterEach(() => {
  unmountCurrent();
  apiMock.mockReset();
});

describe("PublicMatchDetail 次回合副注", () => {
  it("淘汰赛次回合未开赛显示首回合比分（次回合主队视角）", async () => {
    const leg1 = m({ id: 3, leg: 1, status: "finished", scoreHome: 2, scoreAway: 1 });
    const leg2 = m({ id: 2 });
    await renderAt("/t/1/match/2", leg2, [leg1, leg2]);
    expect(host?.textContent).toContain("首回合 1:2");
    expect(host?.querySelector(".mr-scorebox")?.textContent).not.toContain("首回合");
    expect(host?.querySelector(".md-tie-line")?.textContent).toContain("首回合 1:2");
  });

  it("次回合赛中显示实时总比分", async () => {
    const leg1 = m({ id: 3, leg: 1, status: "finished", scoreHome: 2, scoreAway: 1 });
    const leg2 = m({ id: 2, status: "live", scoreHome: 1, scoreAway: 1 });
    await renderAt("/t/1/match/2", leg2, [leg1, leg2]);
    expect(host?.textContent).toContain("总比分 2:3");
    expect(host?.textContent).not.toContain("首回合");
    expect(host?.querySelector(".mr-scorebox")?.textContent).not.toContain("总比分");
    expect(host?.querySelector(".md-tie-line")?.textContent).toContain("总比分 2:3");
  });

  it("首回合页不显示对阵另一回合的副注", async () => {
    const leg1 = m({ id: 3, leg: 1, status: "live", scoreHome: 1, scoreAway: 0 });
    const leg2 = m({ id: 2 });
    await renderAt("/t/1/match/3", leg1, [leg1, leg2]);
    expect(host?.textContent).not.toContain("首回合");
    expect(host?.textContent).not.toContain("总比分");
  });

  it("另一回合拉取失败时页面照常渲染", async () => {
    const leg2 = m({ id: 2 });
    apiMock.mockImplementation((url: string) => {
      if (/\/matches\/\d+$/.test(url)) {
        return Promise.resolve({ match: leg2, absences: { home: [], away: [] } });
      }
      if (url.includes("/matches?")) return Promise.reject(new Error("boom"));
      return Promise.resolve({ tournament: { name: "杯", coverUrl: null } });
    });
    unmountCurrent();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() =>
      root!.render(
        <MemoryRouter initialEntries={["/t/1/match/2"]}>
          <Routes>
            <Route path="/t/:id/match/:mid" element={<PublicMatchDetail />} />
          </Routes>
        </MemoryRouter>,
      ),
    );
    await flush();
    await flush();
    expect(host?.textContent).toContain("甲");
    expect(host?.textContent).not.toContain("首回合");
  });
});

describe("tieLegsFor", () => {
  it("只取本树同 slot 两回合并按 leg 升序", () => {
    const leg1 = m({ id: 3, leg: 1 });
    const leg2 = m({ id: 2 });
    const otherTree = m({ id: 9, treeNo: 2, leg: 1 });
    const otherSlot = m({ id: 8, slot: 4, leg: 1 });
    expect(tieLegsFor(leg2, [otherTree, leg2, leg1, otherSlot]).map((x) => x.id)).toEqual([3, 2]);
  });

  it("非两回合行返回空", () => {
    expect(tieLegsFor(m({ leg: null }), [m({ leg: 1 }), m({ leg: null })])).toEqual([]);
  });
});
