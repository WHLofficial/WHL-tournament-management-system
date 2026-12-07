// @vitest-environment jsdom
// 球队页伤停面板：集合没变时不回传 missMatchIds；改集合显式转手动；reopened/ignoredMiss 提示；
// 球队页已伤愈记录不再显示「还缺 N 场」。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { InjuryRegPanel } from "../src/components/InjuryRegPanel";
import { TeamDetailPage } from "../src/pages/TeamDetail";
import type {
  AdminInjuryMissDTO,
  InjuryMissCandidateDTO,
  InjurySaveResp,
  InjuryStatusDTO,
} from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let calls: Call[] = [];
let candidates: InjuryMissCandidateDTO[] = [];
let saveResponse: InjurySaveResp = { ok: true, id: 1, misses: [] };
let contextInjuries: InjuryStatusDTO[] = [];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function miss(over: Partial<AdminInjuryMissDTO> & { matchId: number }): AdminInjuryMissDTO {
  return {
    tournamentId: 11,
    tournamentName: "城市联赛",
    round: 3,
    stageKind: "round_robin",
    status: "pending",
    source: "auto",
    kickoffWeek: 2,
    kickoffDay: 2,
    kickoffTime: null,
    dayIndex: 8,
    ...over,
  };
}

function candidate(
  over: Partial<InjuryMissCandidateDTO> & { matchId: number },
): InjuryMissCandidateDTO {
  return {
    tournamentId: 11,
    tournamentName: "城市联赛",
    round: 3,
    stageKind: "round_robin",
    status: "pending",
    source: "auto",
    kickoffWeek: 2,
    kickoffDay: 2,
    kickoffTime: null,
    dayIndex: 8,
    homeTeamId: 10,
    awayTeamId: 20,
    homeTeamName: "东城联",
    awayTeamName: "南港FC",
    ...over,
  };
}

function injury(over: Partial<InjuryStatusDTO> & { id: number }): InjuryStatusDTO {
  return {
    teamId: 10,
    teamName: "东城联",
    playerId: 100,
    playerName: "林晓",
    position: "前锋",
    eventId: 900,
    severity: "minor",
    injuryName: "脚踝扭伤",
    note: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    fromMatchId: 900,
    fromLabel: "城市联赛 · 第 3 轮",
    misses: [],
    recoverPercent: 0,
    outDays: 14,
    returnDay: 15,
    calendarSeasonId: 7,
    currentDay: 15,
    autoExpand: true,
    ...over,
  };
}

function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <MemoryRouter initialEntries={["/admin/teams/10"]}>
        <Routes>
          <Route path="/admin/teams/:id" element={node} />
        </Routes>
      </MemoryRouter>,
    ),
  );
}

function rerender(node: ReactNode) {
  act(() =>
    root!.render(
      <MemoryRouter initialEntries={["/admin/teams/10"]}>
        <Routes>
          <Route path="/admin/teams/:id" element={node} />
        </Routes>
      </MemoryRouter>,
    ),
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function $<T extends Element = HTMLElement>(selector: string): T {
  const node = host!.querySelector<T>(selector);
  if (!node) throw new Error(`missing selector: ${selector}`);
  return node;
}

function $$(selector: string): HTMLElement[] {
  return [...host!.querySelectorAll<HTMLElement>(selector)];
}

function bodyText() {
  return (host!.textContent ?? "").replace(/\s+/g, " ").trim();
}

function buttonByText(label: string): HTMLButtonElement {
  const node = $$("button").find(
    (item) => (item.textContent ?? "").replace(/\s+/g, "").trim() === label,
  );
  if (!node) throw new Error(`missing button: ${label}`);
  return node;
}

function click(node: Element) {
  act(() => {
    node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(() => {
  calls = [];
  candidates = [
    candidate({ matchId: 902, status: "pending", round: 3 }),
    candidate({
      matchId: 901,
      status: "finished",
      round: 2,
      kickoffWeek: 1,
      kickoffDay: 5,
      dayIndex: 4,
    }),
  ];
  saveResponse = { ok: true, id: 1, misses: [] };
  contextInjuries = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ url, method, body });

      if (url.includes("/candidates")) return json({ candidates });
      if (url.includes("/context")) {
        return json({
          team: { id: 10, name: "东城联", logoUrl: null },
          players: [],
          codes: [],
          members: [],
          injuries: contextInjuries,
        });
      }
      if (method === "PUT" || method === "POST") return json(saveResponse);
      return json({ ok: true });
    }),
  );
});

afterEach(() => {
  const current = root;
  if (current) act(() => current.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.unstubAllGlobals();
});

describe("球队页伤停面板", () => {
  it("集合没变时保存只回传伤名/备注，不把自动登记误改成手动", async () => {
    const existing = injury({
      id: 1,
      state: "active",
      misses: [miss({ matchId: 901, status: "pending" })],
    });
    mount(
      <InjuryRegPanel
        eventId={null}
        teamId={10}
        severity="minor"
        playerName="林晓"
        existing={existing}
        busy={false}
        act={async (fn) => {
          await fn();
        }}
        onSaved={() => undefined}
      />,
    );
    await flush();

    click(buttonByText("保存登记"));
    await flush();

    const put = calls.find((call) => call.method === "PUT");
    expect(put?.url).toContain("/api/admin/injuries/1");
    expect(put?.body).toEqual({ injuryName: "脚踝扭伤", note: null });
    expect(put?.body).not.toHaveProperty("missMatchIds");
    expect(put?.body).not.toHaveProperty("autoExpand");
  });

  it("父组件 reload 换了服务端集合后，未动过的勾选仍按打开时快照判断（不误发过期 missMatchIds）", async () => {
    const seen: string[] = [];
    const panel = (existing: InjuryStatusDTO) => (
      <InjuryRegPanel
        eventId={null}
        teamId={10}
        severity="minor"
        playerName="林晓"
        existing={existing}
        busy={false}
        act={async (fn) => {
          const note = await fn();
          if (note) seen.push(note);
        }}
        onSaved={() => undefined}
      />
    );
    mount(
      panel(
        injury({
          id: 1,
          state: "active",
          misses: [miss({ matchId: 901, status: "pending" })],
        }),
      ),
    );
    await flush();

    // 模拟父页面保存后 reload：同一条登记，服务端集合已被别人改成空。
    rerender(panel(injury({ id: 1, state: "active", misses: [] })));
    await flush();

    click(buttonByText("保存登记"));
    await flush();

    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).toEqual({ injuryName: "脚踝扭伤", note: null });
    expect(put?.body).not.toHaveProperty("missMatchIds");
    expect(seen.join(" ")).not.toContain("重新打开");
  });

  it("保存成功后同步 baseline：紧接着再改备注不会重复发 missMatchIds", async () => {
    saveResponse = {
      ok: true,
      id: 1,
      misses: [miss({ matchId: 901, status: "pending" })],
    };
    mount(
      <InjuryRegPanel
        eventId={null}
        teamId={10}
        severity="minor"
        playerName="林晓"
        existing={injury({
          id: 1,
          state: "active",
          misses: [miss({ matchId: 901, status: "pending" })],
        })}
        busy={false}
        act={async (fn) => {
          await fn();
        }}
        onSaved={() => undefined}
      />,
    );
    await flush();

    click(buttonByText("保存登记"));
    await flush();
    click(buttonByText("保存登记"));
    await flush();

    const puts = calls.filter((call) => call.method === "PUT");
    expect(puts).toHaveLength(2);
    expect(puts[1].body).toEqual({ injuryName: "脚踝扭伤", note: null });
    expect(puts[1].body).not.toHaveProperty("missMatchIds");
  });

  it("改集合时显式转手动，并用 reopened 响应提示已重新打开", async () => {
    saveResponse = { ok: true, id: 1, misses: [], reopened: true };
    const seen: string[] = [];
    const existing = injury({
      id: 1,
      state: "healed",
      healedAt: "2026-12-05T08:00:00.000Z",
      healedSource: "manual",
      misses: [miss({ matchId: 901, status: "pending" })],
    });
    mount(
      <InjuryRegPanel
        eventId={null}
        teamId={10}
        severity="minor"
        playerName="林晓"
        existing={existing}
        busy={false}
        act={async (fn) => {
          const note = await fn();
          if (note) seen.push(note);
        }}
        onSaved={() => undefined}
      />,
    );
    await flush();

    const checkbox = $$(".injury-reg-matches input[type=checkbox]")[0] as HTMLInputElement;
    click(checkbox);
    await flush();
    expect(bodyText()).toContain("已伤愈，改场次会重新打开。");

    click(buttonByText("保存登记"));
    await flush();

    const put = calls.find((call) => call.method === "PUT");
    expect(put?.body).toEqual({
      injuryName: "脚踝扭伤",
      note: null,
      missMatchIds: [901, 902],
      autoExpand: false,
    });
    expect(seen[0]).toContain("已重新打开这条登记（缺阵集合有变化）。");
  });

  it("保存响应带 ignoredMissMatchIds 时提示自动登记集合未改", async () => {
    saveResponse = { ok: true, id: 1, misses: [], ignoredMissMatchIds: [902] };
    const seen: string[] = [];
    const existing = injury({
      id: 1,
      state: "active",
      misses: [miss({ matchId: 901, status: "pending" })],
    });
    mount(
      <InjuryRegPanel
        eventId={null}
        teamId={10}
        severity="minor"
        playerName="林晓"
        existing={existing}
        busy={false}
        act={async (fn) => {
          const note = await fn();
          if (note) seen.push(note);
        }}
        onSaved={() => undefined}
      />,
    );
    await flush();

    click(buttonByText("保存登记"));
    await flush();
    expect(seen[0]).toContain("自动登记只改备注时不会改缺阵集合。");
  });

  it("转会后的自动登记：主客按展示队判定，不在候选里的旧队缺阵行也显示", async () => {
    // 受伤队仍是东城联（10），展示队已转到南港FC（11）：候选与主客都跟展示队
    const existing = injury({
      id: 1,
      state: "active",
      displayTeamId: 11,
      displayTeamName: "南港FC",
      displayTeamLogoUrl: "/media/team/11.png",
      autoExpand: true,
      misses: [
        miss({
          matchId: 805,
          status: "finished",
          round: 1,
          kickoffWeek: 1,
          kickoffDay: 1,
          dayIndex: 1,
          source: "auto",
        }),
      ],
    });
    candidates = [
      candidate({
        matchId: 800,
        round: 3,
        homeTeamId: 11,
        awayTeamId: 12,
        homeTeamName: "南港FC",
        awayTeamName: "西城队",
      }),
      candidate({
        matchId: 804,
        round: 2,
        homeTeamId: 12,
        awayTeamId: 11,
        homeTeamName: "西城队",
        awayTeamName: "南港FC",
      }),
    ];
    mount(
      <InjuryRegPanel
        eventId={null}
        teamId={10}
        severity="minor"
        playerName="林晓"
        existing={existing}
        busy={false}
        act={async (fn) => {
          await fn();
        }}
        onSaved={() => undefined}
      />,
    );
    await flush();

    expect(calls.some((call) => call.url.includes("/candidates?injuryId=1"))).toBe(true);
    const rows = $$(".injury-reg-matches label");
    const home = rows.find((row) => (row.textContent ?? "").includes("第 3 轮"));
    expect(home?.textContent).toContain("vs 西城队（主）");
    const away = rows.find((row) => (row.textContent ?? "").includes("第 2 轮"));
    expect(away?.textContent).toContain("vs 西城队（客）");

    // 旧队场次不在候选里，但必须渲染出来，否则「已勾选」包含看不见的场
    expect(bodyText()).toContain("另有 1 场已登记，不在当前候选");
    const extra = rows.find((row) => (row.textContent ?? "").includes("第 1 轮"));
    expect(extra?.textContent).toContain("城市联赛");
    expect(extra?.textContent).toContain("已完赛");
    expect(extra?.textContent).toContain("（补录）");
    expect((extra!.querySelector("input") as HTMLInputElement).checked).toBe(true);
  });

  it("球队页已伤愈记录显示结案文案，不再显示还缺 N 场", async () => {
    contextInjuries = [
      injury({
        id: 1,
        state: "healed",
        healedAt: "2026-12-05T08:00:00.000Z",
        healedSource: "manual",
        misses: [miss({ matchId: 901, status: "pending" })],
      }),
    ];
    mount(<TeamDetailPage />);
    await flush();

    expect(bodyText()).toContain("缺阵 1 场已走完（已伤愈）");
    expect(bodyText()).not.toContain("还缺 1 场");
  });
});
