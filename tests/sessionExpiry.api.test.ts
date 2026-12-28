// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, UNAUTHORIZED_EVENT } from "../src/api";

function mock401() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ message: "请先登录" }) })),
  );
}
afterEach(() => vi.unstubAllGlobals());

describe("F2 401 全局广播边界", () => {
  it("业务接口 401 广播会话过期事件", async () => {
    mock401();
    const listener = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, listener);
    await expect(api("/api/teams")).rejects.toThrow("请先登录");
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(UNAUTHORIZED_EVENT, listener);
  });

  it("认证接口 401 不广播（匿名 /me 与登录密码错不触发跳转）", async () => {
    mock401();
    const listener = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, listener);
    await expect(api("/api/auth/login", { method: "POST", body: { name: "a", password: "b" } })).rejects.toThrow();
    await expect(api("/api/auth/me")).rejects.toThrow();
    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(UNAUTHORIZED_EVENT, listener);
  });
});
