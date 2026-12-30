// @vitest-environment jsdom
// QualifierPlacementDialog 迁入统一 Modal：Portal/aria/初始焦点/Esc/遮罩不关闭/saving 防误关/保存流程。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import QualifierPlacementDialog from "../src/components/QualifierPlacementDialog";
import type { QualifierShape } from "../worker/lib/qualifier";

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

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const SHAPE: QualifierShape = {
  n: 4,
  q: 1,
  band: "quarter",
  trees: [{ tree: 1, size: 4, rounds: 2, byes: 0, slotsRound1: 2 }],
  totalMatches: 3,
  maxRounds: 2,
};

const ROSTER = [
  { id: 11, name: "甲队" },
  { id: 12, name: "乙队" },
  { id: 13, name: "丙队" },
  { id: 14, name: "丁队" },
];

function renderDialog(overrides: { onClose?: () => void; onSaved?: () => void } = {}) {
  const props = {
    tid: 1,
    stageId: 2,
    shape: SHAPE,
    slots: [],
    roster: ROSTER,
    onClose: overrides.onClose ?? vi.fn(),
    onSaved: overrides.onSaved ?? vi.fn(),
  };
  mount(<QualifierPlacementDialog {...props} />);
  return props;
}

function buttonByText(label: string): HTMLButtonElement {
  const node = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!node) throw new Error(`找不到按钮「${label}」`);
  return node;
}

function selectByLabel(label: string, value: string) {
  const el = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!el) throw new Error(`找不到下拉「${label}」`);
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function fillAllSlots() {
  selectByLabel("第 1 棵树第 1 场主队", "11");
  selectByLabel("第 1 棵树第 1 场客队", "12");
  selectByLabel("第 1 棵树第 2 场主队", "13");
  selectByLabel("第 1 棵树第 2 场客队", "14");
}

function escape() {
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
}

function mouseDown(target: EventTarget, button = 0) {
  act(() => {
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button }));
  });
}

beforeEach(() => {
  apiMock.mockReset();
});

afterEach(() => {
  unmountCurrent();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
});

describe("QualifierPlacementDialog 迁移统一 Modal", () => {
  it("渲染为统一 Modal：role/aria-modal/labelledby 指向标题 h3、初始焦点在面板；Esc 关闭、遮罩 mousedown 不关闭", () => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    renderDialog({ onClose, onSaved });

    const dialog = document.querySelector<HTMLElement>(".qualifier-dialog");
    expect(dialog).not.toBeNull();
    expect(document.querySelector("[data-whl-modal-layer] .qualifier-dialog")).toBe(dialog);
    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(dialog!.getAttribute("aria-labelledby")).toBe("qualifier-placement-title");
    const title = document.getElementById("qualifier-placement-title");
    expect(title?.tagName).toBe("H3");
    expect(title?.textContent).toBe("资格赛落位");
    expect(dialog!.contains(title!)).toBe(true);
    expect(document.activeElement).toBe(dialog);

    const backdrop = document.querySelector<HTMLElement>(".modal-backdrop");
    expect(backdrop).not.toBeNull();
    expect(backdrop!.contains(dialog!)).toBe(true);
    // 无背景关闭：在 .modal-backdrop 上按主键也不关闭
    mouseDown(backdrop!);
    expect(onClose).not.toHaveBeenCalled();

    // 遮罩上是定位层，不是 dialog 内部；Esc 仍请求关闭
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("保存挂起时 Esc/遮罩不关闭、取消与保存按钮禁用；保存完成后 onSaved 与 onClose 照常执行", async () => {
    const pending = deferred();
    apiMock.mockReturnValue(pending.promise);
    const onClose = vi.fn();
    const onSaved = vi.fn();
    renderDialog({ onClose, onSaved });

    fillAllSlots();
    expect(buttonByText("保存落位").disabled).toBe(false);

    await act(async () => {
      buttonByText("保存落位").click();
    });

    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock.mock.calls[0][0]).toBe("/api/admin/tournaments/1/stages/2/qualifier");
    expect(apiMock.mock.calls[0][1]).toMatchObject({ method: "PUT" });
    expect(apiMock.mock.calls[0][1].body).toEqual({
      slots: [
        { tree: 1, slot: 1, homeEntryId: 11, awayEntryId: 12 },
        { tree: 1, slot: 2, homeEntryId: 13, awayEntryId: 14 },
      ],
    });
    expect(buttonByText("取消").disabled).toBe(true);
    expect(buttonByText("保存落位").disabled).toBe(true);

    escape();
    mouseDown(document.querySelector<HTMLElement>(".modal-backdrop")!);
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    await flush();

    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
