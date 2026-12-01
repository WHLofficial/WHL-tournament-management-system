// @vitest-environment jsdom
// 首屏先取 team；绑定成功后再并行取 season/status/player-stats，失败隔离；
// 未绑队/team 失败时不发另外三份请求。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MyTeamDTO } from "../shared/types";
import { useMyTeamData, type MyTeamData } from "../src/pages/myteam/useMyTeamData";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));
vi.mock("../src/api", () => ({ api: apiMock }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TEAM: MyTeamDTO = {
  id: 1,
  name: "本队",
  logoUrl: null,
  players: [],
  members: [],
  entries: [],
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let latest: MyTeamData | null = null;

function Probe() {
  latest = useMyTeamData();
  return null;
}

function mount() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(<Probe />));
}

beforeEach(() => {
  apiMock.mockReset();
  latest = null;
});

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  root = null;
  host?.remove();
  host = null;
});

function setup() {
  const team = deferred<{ team: MyTeamDTO | null }>();
  const season = deferred<{ season: null }>();
  const status = deferred<{ tournaments: never[]; tournamentId: null; yellowThreshold: number; players: never[]; injuries: never[] }>();
  const stats = deferred<{ season: number | null; players: never[]; degraded: boolean }>();
  apiMock.mockImplementation((path: string) => {
    if (path === "/api/coach/me/team") return team.promise;
    if (path === "/api/coach/me/season") return season.promise;
    if (path === "/api/coach/me/status") return status.promise;
    if (path === "/api/coach/me/player-stats") return stats.promise;
    return Promise.reject(new Error(`unexpected ${path}`));
  });
  return { team, season, status, stats };
}


describe("useMyTeamData", () => {
  it("挂载先只取 team，绑定成功后才并行发另外三份", async () => {
    setup();
    mount();
    expect(apiMock.mock.calls.map((c) => c[0])).toEqual(["/api/coach/me/team"]);

    await act(async () => {
      apiMock.mock.results[0].value; // team deferred，先不 resolve
      await Promise.resolve();
    });
    expect(apiMock.mock.calls.map((c) => c[0])).toEqual(["/api/coach/me/team"]);
  });

  it("team 绑定成功后再并行取 season/status/player-stats", async () => {
    const { team, season, status, stats } = setup();
    mount();
    await act(async () => {
      team.resolve({ team: TEAM });
      await team.promise;
      await Promise.resolve();
    });
    expect(apiMock.mock.calls.map((c) => c[0]).sort()).toEqual([
      "/api/coach/me/player-stats",
      "/api/coach/me/season",
      "/api/coach/me/status",
      "/api/coach/me/team",
    ]);

    await act(async () => {
      season.resolve({ season: null });
      status.resolve({ tournaments: [], tournamentId: null, yellowThreshold: 5, players: [], injuries: [] });
      stats.resolve({ season: 2026, players: [], degraded: false });
      await Promise.allSettled([season.promise, status.promise, stats.promise]);
      await Promise.resolve();
    });
    expect(latest?.team).toEqual(TEAM);
    expect(latest?.season).toBeNull();
    expect(latest?.status).toBeTruthy();
    expect(latest?.playerStats).toBeTruthy();
  });

  it("season/status/player-stats 各自失败隔离，team 仍展示", async () => {
    const { team, season, status, stats } = setup();
    mount();
    await act(async () => {
      team.resolve({ team: TEAM });
      await team.promise;
      await Promise.resolve();
    });

    await act(async () => {
      season.resolve({ season: null });
      status.reject(new Error("伤停炸了"));
      stats.reject(new Error("数据炸了"));
      await Promise.allSettled([season.promise, status.promise, stats.promise]);
      await Promise.resolve();
    });

    expect(latest?.team).toEqual(TEAM);
    expect(latest?.teamErr).toBeNull();
    expect(latest?.season).toBeNull();
    expect(latest?.seasonErr).toBeNull();
    expect(latest?.status).toBeUndefined();
    expect(latest?.statusErr).toBe("伤停炸了");
    expect(latest?.playerStats).toBeUndefined();
    expect(latest?.playerStatsErr).toBe("数据炸了");
  });

  it("team 失败时不再请求其它三份，工作台保持空绑定态", async () => {
    const { team, season, status, stats } = setup();
    mount();
    await act(async () => {
      team.reject(new Error("球队炸了"));
      await Promise.allSettled([team.promise]);
    });
    expect(apiMock.mock.calls.map((c) => c[0])).toEqual(["/api/coach/me/team"]);
    expect(latest?.team).toBeNull();
    expect(latest?.teamErr).toBe("球队炸了");
    expect(latest?.season).toBeNull();
    expect(latest?.status).toBeUndefined();
    expect(latest?.playerStats).toBeUndefined();
    // 三个 deferred 从未被消费，测试结束前显式清掉，避免悬挂。
    season.resolve({ season: null });
    status.resolve({ tournaments: [], tournamentId: null, yellowThreshold: 5, players: [], injuries: [] });
    stats.resolve({ season: 2026, players: [], degraded: false });
    await Promise.allSettled([season.promise, status.promise, stats.promise]);
  });

  it("team 返回 null（未绑队）时不再请求其它三份", async () => {
    const { team, season, status, stats } = setup();
    mount();
    await act(async () => {
      team.resolve({ team: null });
      await team.promise;
      await Promise.resolve();
    });
    expect(apiMock.mock.calls.map((c) => c[0])).toEqual(["/api/coach/me/team"]);
    expect(latest?.team).toBeNull();
    expect(latest?.season).toBeNull();
    expect(latest?.status).toBeUndefined();
    expect(latest?.playerStats).toBeUndefined();
    season.resolve({ season: null });
    status.resolve({ tournaments: [], tournamentId: null, yellowThreshold: 5, players: [], injuries: [] });
    stats.resolve({ season: 2026, players: [], degraded: false });
    await Promise.allSettled([season.promise, status.promise, stats.promise]);
  });
});
