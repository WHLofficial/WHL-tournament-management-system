// @vitest-environment jsdom
// 赛事管理首页的「阵容代打授权」卡：
//   整卡默认收起；展开后可按赛事（服务端）/状态/比赛/账号筛选；
//   每条授权默认收起，展开显示授权人、时间与「是否已有阵容」，生效行可撤销。
// 仓库没有 @testing-library，沿用 tests/season.schedule.ui.test.tsx 的手搓 createRoot harness。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProxyGrantAdmin } from "../src/components/ProxyGrantAdmin";
import type { AdminProxyGrantDTO, TournamentDTO } from "../shared/types";

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock("../src/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api")>();
  return { ...actual, api: apiMock };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TOURNAMENTS = [
  {
    id: 1,
    name: "S9 联赛",
    description: null,
    format: "round_robin",
    status: "running",
    createdAt: "2026-01-01T00:00:00Z",
    entryCount: 8,
    coverUrl: null,
  },
  {
    id: 2,
    name: "S9 冠军杯",
    description: null,
    format: "group_knockout",
    status: "running",
    createdAt: "2026-01-02T00:00:00Z",
    entryCount: 10,
    coverUrl: null,
  },
] as TournamentDTO[];

const ACTIVE: AdminProxyGrantDTO = {
  id: 1,
  matchId: 801,
  teamId: 10,
  teamName: "甲队",
  opponentName: "乙队",
  side: "home",
  tournamentId: 1,
  tournamentName: "S9 联赛",
  stageName: "预赛",
  round: 3,
  granteeUserId: 7,
  granteeName: "张三",
  granteeTeamName: "丙队",
  grantedBy: 1,
  grantedByName: "管理员",
  createdAt: "2026-12-01T10:00:00Z",
  revokedAt: null,
  active: true,
  submitted: true,
};

const REVOKED: AdminProxyGrantDTO = {
  ...ACTIVE,
  id: 2,
  matchId: 802,
  teamId: 11,
  teamName: "丁队",
  opponentName: "戊队",
  side: "away",
  granteeUserId: 8,
  granteeName: "李四",
  granteeTeamName: null,
  createdAt: "2026-11-20T10:00:00Z",
  revokedAt: "2026-11-21T10:00:00Z",
  active: false,
  submitted: false,
};

const EXPIRED: AdminProxyGrantDTO = {
  ...ACTIVE,
  id: 3,
  matchId: 803,
  teamId: 12,
  teamName: "己队",
  opponentName: "庚队",
  tournamentId: 2,
  tournamentName: "S9 冠军杯",
  stageName: "小组赛",
  round: 1,
  granteeUserId: 9,
  granteeName: "王五",
  granteeTeamName: "辛队",
  createdAt: "2026-11-10T10:00:00Z",
  active: false,
  submitted: false,
};

function mockApi(grants: AdminProxyGrantDTO[] = [ACTIVE, REVOKED, EXPIRED]) {
  apiMock.mockImplementation((path: string, opts?: { method?: string }) => {
    if (path === "/api/admin/proxy-grants/context") return Promise.resolve({ accounts: [] });
    if (path.startsWith("/api/admin/proxy-grants/") && opts?.method === "DELETE") {
      return Promise.resolve({ ok: true });
    }
    if (path.startsWith("/api/admin/proxy-grants") && (opts?.method ?? "GET") === "GET") {
      return Promise.resolve({ grants });
    }
    return Promise.reject(new Error(`unexpected ${opts?.method ?? "GET"} ${path}`));
  });
}

let root: Root;
let host: HTMLDivElement;

async function renderCard() {
  await act(async () => {
    root.render(<ProxyGrantAdmin tournaments={TOURNAMENTS} />);
  });
  await act(async () => {});
}

function change(el: Element, value: string) {
  if (el instanceof HTMLSelectElement) {
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  if (el instanceof HTMLInputElement) {
    // React 受控输入会读 value tracker；直接 el.value= 不会触发 onChange，必须走原型 setter。
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

beforeEach(async () => {
  mockApi();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  apiMock.mockReset();
});

describe("阵容代打授权卡", () => {
  it("整卡默认收起，摘要显示生效/记录数", async () => {
    await renderCard();
    const card = host.querySelector("details.proxy-grant-card") as HTMLDetailsElement;
    expect(card).toBeTruthy();
    expect(card.open).toBe(false);
    expect(card.querySelector("summary")?.textContent).toContain("1 条生效");
    expect(card.querySelector("summary")?.textContent).toContain("3 条记录");
  });

  it("按状态/比赛/账号筛选列表，每条授权默认收起", async () => {
    await renderCard();
    const card = host.querySelector("details.proxy-grant-card") as HTMLDetailsElement;
    card.open = true;

    expect(host.querySelectorAll("details.proxy-grant-item").length).toBe(3);
    const item = host.querySelector("details.proxy-grant-item") as HTMLDetailsElement;
    expect(item.open).toBe(false);

    const status = host.querySelector('select[aria-label="筛选状态"]') as HTMLSelectElement;
    await act(async () => change(status, "revoked"));
    expect(host.querySelectorAll("details.proxy-grant-item").length).toBe(1);
    expect(host.textContent).toContain("已撤销");
    expect(host.textContent).toContain("丁队");

    await act(async () => change(status, "all"));
    const match = host.querySelector('input[aria-label="搜索比赛"]') as HTMLInputElement;
    await act(async () => change(match, "冠军杯"));
    expect(host.querySelectorAll("details.proxy-grant-item").length).toBe(1);
    expect(host.textContent).toContain("S9 冠军杯");

    await act(async () => change(match, ""));
    const acct = host.querySelector('input[aria-label="搜索代打账号"]') as HTMLInputElement;
    await act(async () => change(acct, "李四"));
    expect(host.querySelectorAll("details.proxy-grant-item").length).toBe(1);
    expect(host.textContent).toContain("李四");
  });

  it("切换赛事只显示该赛事的授权", async () => {
    await renderCard();
    const card = host.querySelector("details.proxy-grant-card") as HTMLDetailsElement;
    card.open = true;
    const tour = host.querySelector('select[aria-label="筛选赛事"]') as HTMLSelectElement;
    await act(async () => change(tour, "2"));
    const rows = host.querySelectorAll("details.proxy-grant-item");
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain("己队");
    expect(rows[0].textContent).not.toContain("甲队");
  });

  it("展开单条授权显示授权人与阵容状态，并可撤销", async () => {
    await renderCard();
    const card = host.querySelector("details.proxy-grant-card") as HTMLDetailsElement;
    card.open = true;
    const item = host.querySelector("details.proxy-grant-item") as HTMLDetailsElement;
    item.open = true;

    expect(item.textContent).toContain("管理员");
    expect(item.textContent).toContain("已有阵容");

    const revoke = [...item.querySelectorAll("button")].find((b) => b.textContent === "撤销");
    expect(revoke).toBeTruthy();
    await act(async () => {
      revoke!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(apiMock).toHaveBeenCalledWith("/api/admin/proxy-grants/1", { method: "DELETE" });
  });

  it("筛选无结果时给出空态", async () => {
    await renderCard();
    const match = host.querySelector('input[aria-label="搜索比赛"]') as HTMLInputElement;
    await act(async () => change(match, "不存在的比赛"));
    expect(host.textContent).toContain("没有符合筛选条件的授权。");
  });
});
