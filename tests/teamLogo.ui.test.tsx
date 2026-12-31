// @vitest-environment jsdom
// M7 队徽可访问语义：默认装饰性（img alt="" / fallback aria-hidden，避免与相邻队名重复播报）；
// 传入 alt 时保留 img alt 与 fallback role=img + aria-label；图片加载失败回退到首字。
import { afterEach, describe, expect, it } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TeamLogo } from "../src/components/TeamLogo";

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

afterEach(unmountCurrent);

function mount(node: ReactNode) {
  unmountCurrent();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

describe("M7 TeamLogo 可访问语义", () => {
  it("有图且未传 alt：img alt 为空、无 role/aria-label/title（装饰性）", () => {
    mount(<TeamLogo name="红队" url="/logo.png" size={32} />);
    const img = host!.querySelector("img.team-logo") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("/logo.png");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.alt).toBe("");
    expect(img.hasAttribute("role")).toBe(false);
    expect(img.hasAttribute("aria-label")).toBe(false);
    expect(img.hasAttribute("title")).toBe(false);
    expect(img.style.width).toBe("32px");
  });

  it("有图且传 alt：img 使用传入 alt", () => {
    mount(<TeamLogo name="红队" url="/logo.png" alt="A队" />);
    const img = host!.querySelector("img.team-logo") as HTMLImageElement;
    expect(img.getAttribute("alt")).toBe("A队");
    expect(img.alt).toBe("A队");
    expect(img.hasAttribute("role")).toBe(false);
    expect(img.hasAttribute("aria-label")).toBe(false);
    expect(img.hasAttribute("title")).toBe(false);
  });

  it("无图 fallback 默认装饰性：aria-hidden=true、无 role/aria-label/title，仍显示首字", () => {
    for (const url of [null, undefined]) {
      mount(<TeamLogo name="蓝队" url={url} size={24} />);
      expect(host!.querySelector("img.team-logo")).toBeNull();
      const fallback = host!.querySelector(".team-logo-fallback") as HTMLElement;
      expect(fallback.textContent).toBe("蓝");
      expect(fallback.getAttribute("aria-hidden")).toBe("true");
      expect(fallback.hasAttribute("role")).toBe(false);
      expect(fallback.hasAttribute("aria-label")).toBe(false);
      expect(fallback.hasAttribute("title")).toBe(false);
    }
  });

  it("无图 fallback 传 alt：role=img、aria-label=alt、无 aria-hidden/title", () => {
    mount(<TeamLogo name="蓝队" url={null} alt="A队" />);
    const fallback = host!.querySelector(".team-logo-fallback") as HTMLElement;
    expect(fallback.textContent).toBe("蓝");
    expect(fallback.getAttribute("role")).toBe("img");
    expect(fallback.getAttribute("aria-label")).toBe("A队");
    expect(fallback.hasAttribute("aria-hidden")).toBe(false);
    expect(fallback.hasAttribute("title")).toBe(false);
  });

  it("图片加载失败切 fallback：默认装饰性；传 alt 时 fallback 保留可读名称", () => {
    mount(<TeamLogo name="红队" url="/bad.png" />);
    const img = host!.querySelector("img.team-logo") as HTMLImageElement;
    expect(img).not.toBeNull();
    act(() => {
      img.dispatchEvent(new Event("error", { bubbles: true }));
    });
    expect(host!.querySelector("img.team-logo")).toBeNull();
    let fallback = host!.querySelector(".team-logo-fallback") as HTMLElement;
    expect(fallback.textContent).toBe("红");
    expect(fallback.getAttribute("aria-hidden")).toBe("true");
    expect(fallback.hasAttribute("role")).toBe(false);
    expect(fallback.hasAttribute("aria-label")).toBe(false);
    expect(fallback.hasAttribute("title")).toBe(false);

    mount(<TeamLogo name="红队" url="/bad.png" alt="红队" />);
    const img2 = host!.querySelector("img.team-logo") as HTMLImageElement;
    expect(img2.getAttribute("alt")).toBe("红队");
    act(() => {
      img2.dispatchEvent(new Event("error", { bubbles: true }));
    });
    fallback = host!.querySelector(".team-logo-fallback") as HTMLElement;
    expect(fallback.textContent).toBe("红");
    expect(fallback.getAttribute("role")).toBe("img");
    expect(fallback.getAttribute("aria-label")).toBe("红队");
    expect(fallback.hasAttribute("aria-hidden")).toBe(false);
    expect(fallback.hasAttribute("title")).toBe(false);
  });
});
