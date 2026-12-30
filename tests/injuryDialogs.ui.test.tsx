// @vitest-environment jsdom
// InjuryEventPicker / InjuryRecalcDialog 迁入统一 Modal：Portal/aria/初始焦点、
// Esc 与遮罩 mousedown 的关闭语义（含 busy 防误关与按钮禁用）、关闭后焦点归还 opener。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { InjuryEventPicker } from "../src/components/injury/InjuryEventPicker";
import {
  InjuryRecalcDialog,
  type InjuryRecalcDialogProps,
} from "../src/components/injury/InjuryRecalcDialog";
import type { InjuryEventCandidateDTO } from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const openers: HTMLButtonElement[] = [];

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

function createOpener(): HTMLButtonElement {
  const opener = document.createElement("button");
  opener.type = "button";
  opener.textContent = "打开弹层";
  document.body.appendChild(opener);
  openers.push(opener);
  return opener;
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

function queryButton(scope: ParentNode, label: string): HTMLButtonElement | null {
  return (
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => (b.textContent ?? "").trim() === label,
    ) ?? null
  );
}

function buttonIn(scope: ParentNode, label: string): HTMLButtonElement {
  const node = queryButton(scope, label);
  if (!node) throw new Error(`找不到按钮「${label}」`);
  return node;
}

const EVENT: InjuryEventCandidateDTO = {
  eventId: 900,
  matchId: 700,
  tournamentId: 11,
  tournamentName: "城市联赛",
  round: 3,
  stageKind: "round_robin",
  matchStatus: "finished",
  teamId: 10,
  teamName: "东城联",
  playerId: 100,
  playerName: "林晓",
  severity: "minor",
  minute: 67,
  opponentName: "南港FC",
  finishedAt: "2026-01-01T00:00:00.000Z",
};

function renderRecalc(overrides: Partial<InjuryRecalcDialogProps> = {}) {
  const props: InjuryRecalcDialogProps = {
    added: ["林晓 · 第 2 轮", "林晓 · 第 3 轮"],
    removed: ["周野 · 第 1 轮"],
    skippedCount: 1,
    partial: false,
    backlog: null,
    busy: false,
    error: null,
    done: false,
    onCancel: vi.fn(),
    onConfirm: vi.fn(),
    ...overrides,
  };
  mount(<InjuryRecalcDialog {...props} />);
  return props;
}

afterEach(() => {
  unmountCurrent();
  for (const el of openers.splice(0)) el.remove();
  for (const el of document.querySelectorAll("[data-whl-modal-layer]")) el.remove();
  document.body.style.overflow = "";
});

describe("InjuryEventPicker 迁移统一 Modal", () => {
  it("渲染为统一 Modal：role/aria-modal/labelledby 指向标题 h3、初始焦点在面板、事件内容保留", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    mount(<InjuryEventPicker events={[EVENT]} onSelect={onSelect} onClose={onClose} />);

    const dialog = document.querySelector<HTMLElement>(".injury-modal");
    expect(dialog).not.toBeNull();
    expect(document.querySelector("[data-whl-modal-layer] .injury-modal")).toBe(dialog);
    expect(dialog!.classList.contains("injury-picker")).toBe(true);
    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    const titleId = dialog!.getAttribute("aria-labelledby");
    expect(titleId).toBeTruthy();
    const title = document.getElementById(titleId!);
    expect(title?.tagName).toBe("H3");
    expect(title?.textContent).toBe("选择伤病事件");
    expect(dialog!.contains(title!)).toBe(true);
    expect(document.activeElement).toBe(dialog);

    const item = dialog!.querySelector<HTMLButtonElement>(".injury-picker-item");
    expect(item).not.toBeNull();
    expect(item!.textContent).toContain("林晓");
    expect(item!.textContent).toContain("东城联");
    expect(item!.textContent).toContain("城市联赛 · 第 3 轮 vs 南港FC · 第 67 分钟");

    act(() => item!.click());
    expect(onSelect).toHaveBeenCalledWith(EVENT);
    expect(onClose).not.toHaveBeenCalled();

    act(() => buttonIn(dialog!, "取消").click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Esc 与遮罩 mousedown 调 onClose、面板内 mousedown 不关闭；卸载后焦点归还 opener", () => {
    const opener = createOpener();
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const onClose = vi.fn();
    mount(<InjuryEventPicker events={[EVENT]} onSelect={vi.fn()} onClose={onClose} />);

    const dialog = document.querySelector<HTMLElement>(".injury-modal")!;
    const wrap = document.querySelector<HTMLElement>(".injury-modal-wrap")!;
    expect(wrap.contains(dialog)).toBe(true);
    expect(document.activeElement).toBe(dialog);

    mouseDown(dialog.querySelector(".injury-picker-item")!);
    mouseDown(dialog);
    expect(onClose).not.toHaveBeenCalled();

    // 非主键不触发，主键遮罩空白处触发
    mouseDown(wrap, 2);
    expect(onClose).not.toHaveBeenCalled();
    mouseDown(wrap);
    expect(onClose).toHaveBeenCalledTimes(1);

    escape();
    expect(onClose).toHaveBeenCalledTimes(2);

    unmountCurrent();
    expect(document.activeElement).toBe(opener);
  });
});

describe("InjuryRecalcDialog 迁移统一 Modal", () => {
  it("渲染为统一 Modal：aria-labelledby 指向标题 h3、初始焦点在面板、文案与按钮保留", () => {
    renderRecalc();

    const dialog = document.querySelector<HTMLElement>(".injury-modal");
    expect(dialog).not.toBeNull();
    expect(document.querySelector("[data-whl-modal-layer] .injury-modal")).toBe(dialog);
    expect(dialog!.getAttribute("role")).toBe("dialog");
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    const titleId = dialog!.getAttribute("aria-labelledby");
    expect(titleId).toBeTruthy();
    const title = document.getElementById(titleId!);
    expect(title?.tagName).toBe("H3");
    expect(title?.textContent).toBe("按当前赛历重算");
    expect(dialog!.contains(title!)).toBe(true);
    expect(document.activeElement).toBe(dialog);

    expect(dialog!.textContent).toContain(
      "只替换未开打/进行中的自动场次；自动伤愈可能被撤销或写入，不改伤停天数。",
    );
    expect(dialog!.textContent).toContain("新增 2 场，移除 1 场");
    expect(dialog!.textContent).toContain("1 场已开打/已完赛，未按计划写入。");
    expect(buttonIn(dialog!, "取消").disabled).toBe(false);
    expect(buttonIn(dialog!, "确认重算").disabled).toBe(false);
  });

  it("busy=false：Esc 与遮罩 mousedown 调 onCancel、面板内 mousedown 不关闭；卸载后焦点归还 opener", () => {
    const opener = createOpener();
    opener.focus();
    expect(document.activeElement).toBe(opener);

    const { onCancel } = renderRecalc();
    const dialog = document.querySelector<HTMLElement>(".injury-modal")!;
    const wrap = document.querySelector<HTMLElement>(".injury-modal-wrap")!;
    expect(wrap.contains(dialog)).toBe(true);
    expect(document.activeElement).toBe(dialog);

    mouseDown(dialog);
    mouseDown(dialog.querySelector(".injury-modal-note")!);
    expect(onCancel).not.toHaveBeenCalled();

    mouseDown(wrap, 2);
    expect(onCancel).not.toHaveBeenCalled();
    mouseDown(wrap);
    expect(onCancel).toHaveBeenCalledTimes(1);

    escape();
    expect(onCancel).toHaveBeenCalledTimes(2);

    unmountCurrent();
    expect(document.activeElement).toBe(opener);
  });

  it("busy=true：Esc 与遮罩 mousedown 都不调 onCancel，取消/确认按钮禁用", () => {
    const { onCancel, onConfirm } = renderRecalc({ busy: true });
    const dialog = document.querySelector<HTMLElement>(".injury-modal")!;
    expect(buttonIn(dialog, "取消").disabled).toBe(true);
    expect(buttonIn(dialog, "确认重算").disabled).toBe(true);

    const wrap = document.querySelector<HTMLElement>(".injury-modal-wrap")!;
    mouseDown(wrap);
    expect(onCancel).not.toHaveBeenCalled();
    escape();
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("done=true：只保留关闭按钮，点击关闭与 Esc 都走 onCancel", () => {
    const { onCancel } = renderRecalc({ done: true, added: [], removed: [] });
    const dialog = document.querySelector<HTMLElement>(".injury-modal")!;
    expect(queryButton(dialog, "取消")).toBeNull();
    expect(queryButton(dialog, "确认重算")).toBeNull();
    const close = buttonIn(dialog, "关闭");
    expect(close.disabled).toBe(false);

    act(() => close.click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    escape();
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
