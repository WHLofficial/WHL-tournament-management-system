// @vitest-environment jsdom
// useTabParam：?tab= 为唯一真源——缺省用 replace 补齐、非法值就地纠正、点击 tab 走 push、
// drop 顺手清掉附属参数、ready=false 时先不写 URL（等数据/权限就绪）。
// 仓库未装 @testing-library，沿用 tests/public.qualifier.ui.test.tsx 的手搓根节点范式。
import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { useTabParam } from "../src/lib/useTabParam";

const TABS = ["a", "b"] as const;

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

function mount(node: React.ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

function rerender(node: React.ReactNode) {
  act(() => root!.render(node));
}

afterEach(() => {
  unmountCurrent();
});

function Probe({ ready = true }: { ready?: boolean }) {
  const { tab, setTab } = useTabParam({ tabs: TABS, fallback: "a", ready });
  const { search } = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <span data-tab={tab} data-search={search} />
      <button id="to-b" onClick={() => setTab("b")}>
        b
      </button>
      <button id="to-a" onClick={() => setTab("a")}>
        a
      </button>
      <button
        id="to-a-drop"
        onClick={() => setTab("a", { drop: ["segment", "tname"] })}
      >
        a
      </button>
      <button id="to-b-replace" onClick={() => setTab("b", { replace: true })}>
        b(replace)
      </button>
      <button id="back" onClick={() => navigate(-1)}>
        后退
      </button>
    </div>
  );
}

function app(
  entries: readonly string[],
  { initialIndex = 0, ready = true }: { initialIndex?: number; ready?: boolean } = {},
) {
  return (
    <MemoryRouter initialEntries={entries} initialIndex={initialIndex}>
      <Routes>
        <Route path="/x" element={<Probe ready={ready} />} />
      </Routes>
    </MemoryRouter>
  );
}

function read(): { tab: string; search: string } {
  const el = host!.querySelector("[data-tab]");
  if (!el) throw new Error("Probe 未渲染 data-tab");
  return {
    tab: el.getAttribute("data-tab") ?? "",
    search: el.getAttribute("data-search") ?? "",
  };
}

function click(id: string) {
  const button = host!.querySelector<HTMLButtonElement>(`#${id}`);
  if (!button) throw new Error(`按钮 #${id} 不存在`);
  act(() => button.click());
}

describe("useTabParam", () => {
  it("?tab=b 合法时原样采用，不动其他参数", () => {
    mount(app(["/x?tab=b&foo=1"]));
    expect(read()).toEqual({ tab: "b", search: "?tab=b&foo=1" });
  });

  it("缺 tab 时用 replace 补上默认值，保留其他参数", () => {
    mount(app(["/x?foo=1"]));
    expect(read()).toEqual({ tab: "a", search: "?foo=1&tab=a" });
  });

  it("tab 非法时回退默认值并纠正 URL", () => {
    mount(app(["/x?tab=z"]));
    expect(read()).toEqual({ tab: "a", search: "?tab=a" });
  });

  it("点击 tab 走 push（可后退），补齐默认值走 replace", () => {
    mount(app(["/x?tab=a&foo=1"]));
    click("to-b");
    expect(read()).toEqual({ tab: "b", search: "?tab=b&foo=1" });
    click("back");
    expect(read()).toEqual({ tab: "a", search: "?tab=a&foo=1" });
  });

  it("setTab 指向当前 tab 时是 no-op：不新增历史条目，后退回到上一页", () => {
    mount(app(["/x?tab=b", "/x?tab=a"], { initialIndex: 1 }));
    expect(read()).toEqual({ tab: "a", search: "?tab=a" });
    click("to-a");
    expect(read()).toEqual({ tab: "a", search: "?tab=a" });
    click("back");
    expect(read()).toEqual({ tab: "b", search: "?tab=b" });
  });

  it("setTab 按 drop 清掉附属参数", () => {
    mount(app(["/x?tab=b&segment=8&tname=X"]));
    click("to-a-drop");
    expect(read()).toEqual({ tab: "a", search: "?tab=a" });
  });

  it("补齐默认值走 replace：后退跳过被纠正的条目", () => {
    mount(app(["/x?tab=b", "/x?foo=1"], { initialIndex: 1 }));
    expect(read()).toEqual({ tab: "a", search: "?foo=1&tab=a" });
    click("back");
    expect(read()).toEqual({ tab: "b", search: "?tab=b" });
  });

  it("setTab replace:true 不新增历史条目", () => {
    mount(app(["/x?tab=b", "/x?tab=a"], { initialIndex: 1 }));
    expect(read()).toEqual({ tab: "a", search: "?tab=a" });
    click("to-b-replace");
    expect(read()).toEqual({ tab: "b", search: "?tab=b" });
    click("back");
    expect(read()).toEqual({ tab: "b", search: "?tab=b" });
  });

  it("ready=false 时先不补 tab，就绪后补上", () => {
    mount(app(["/x?foo=1"], { ready: false }));
    expect(read()).toEqual({ tab: "a", search: "?foo=1" });
    rerender(app(["/x?foo=1"], { ready: true }));
    expect(read()).toEqual({ tab: "a", search: "?foo=1&tab=a" });
  });
});
