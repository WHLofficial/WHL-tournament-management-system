// @vitest-environment jsdom
// 事件时间线：有助攻时进球队员首行必须与图标/分钟同高对齐（不能按两行整体居中导致上移）。
import { describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { EventTimeline } from "../src/components/EventTimeline";
import type { PublicMatchEventDTO } from "../shared/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const css = readFileSync("src/styles.css", "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{[^}]*\\}`));
  return m?.[0] ?? "";
}

describe("EventTimeline 助攻行对齐契约", () => {
  it("事件信息块改为顶部对齐，图标/分钟与球员首行统一 18px 高", () => {
    const info = rule(".evt-info");
    expect(info).toMatch(/align-items:\s*flex-start/);
    expect(info).not.toMatch(/align-items:\s*center/);

    expect(rule(".evt-min")).toMatch(/line-height:\s*18px/);
    expect(rule(".evt-icon")).toMatch(/height:\s*18px/);
    expect(rule(".evt-main")).toMatch(/min-height:\s*18px/);
    expect(rule(".evt-name")).toMatch(/line-height:\s*18px/);
    // 助攻仍在独立的第二行，沿用球员名缩进（主客镜像）
    expect(rule(".evt-assist")).toMatch(/display:\s*block/);
    expect(rule(".evt-assist")).toMatch(/padding-left:\s*24px/);
  });

  it("移动端不让信息块把 .evt-who 整体折到下一行，保持图标/分钟与球员首行同行", () => {
    const infoBlocks = [...css.matchAll(/\.evt-info\s*\{[^}]*\}/g)].map((m) => m[0]);
    expect(infoBlocks.length).toBeGreaterThanOrEqual(2);
    expect(infoBlocks.every((b) => !/flex-wrap:\s*wrap/.test(b))).toBe(true);
    const whoBlocks = [...css.matchAll(/\.evt-who\s*\{[^}]*\}/g)].map((m) => m[0]);
    expect(whoBlocks.some((b) => /min-width:\s*0/.test(b))).toBe(true);
  });

  it("有助攻的进球渲染为「首行球员/图标 + 第二行助攻」，结构不改", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const events: PublicMatchEventDTO[] = [
      {
        id: 1,
        type: "goal",
        minute: 45,
        side: "home",
        playerName: "Moise Kean",
        assistPlayerName: "Hakan Çalhanoğlu",
      },
      {
        id: 2,
        type: "goal",
        minute: 55,
        side: "home",
        playerName: "Hakan Çalhanoğlu",
        assistPlayerName: null,
      },
    ];
    act(() => {
      root.render(<EventTimeline events={events} />);
    });
    const lines = host.querySelectorAll(".evt-line");
    expect(lines).toHaveLength(2);
    const first = lines[0];
    expect(first.querySelector(".evt-main .evt-name")?.textContent).toBe("Moise Kean");
    expect(first.querySelector(".evt-assist")?.textContent).toContain("Hakan Çalhanoğlu");
    expect(first.querySelector(".evt-assist")?.getAttribute("title")).toBe("助攻");
    // 助手独立于首行 evt-main 之外
    expect(first.querySelector(".evt-main .evt-assist")).toBeNull();
    // 无助攻的第二条仍然没有助攻行
    expect(lines[1].querySelector(".evt-assist")).toBeNull();

    act(() => root.unmount());
    host.remove();
  });
});
