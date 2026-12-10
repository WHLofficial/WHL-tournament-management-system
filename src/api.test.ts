// @vitest-environment jsdom
// src/api 的错误契约：服务端 409 钉子冲突会在 body 里带 conflicts 数组，
// 客户端要把它原样挂到 ApiError 上（后续钉子弹层直接读，不用再解析 response）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "./api";

const response = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api 错误体", () => {
  it("409 响应里的 conflicts 数组挂到 ApiError.conflicts", async () => {
    const conflicts = [
      {
        aMatchId: 9001,
        bMatchId: null,
        segmentId: 201,
        day: 2,
        time: "18:00",
        reason: "capacity",
        message: "第 2 天 18:00 档超出容量 2/1",
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(409, { message: "钉子冲突", conflicts }))
    );

    const err = await api("/api/admin/seasons/1/schedule/pins/9001", {
      method: "PUT",
      body: { segmentId: 201, day: 2, time: "18:00" },
    }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(ApiError);
    if (!(err instanceof ApiError)) return;
    expect(err.message).toBe("钉子冲突");
    expect(err.status).toBe(409);
    expect(err.code).toBe("error");
    expect(err.conflicts).toEqual(conflicts);
  });

  it("conflicts 不是数组时保持 undefined", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response(409, { message: "钉子冲突", conflicts: { bad: true } }))
    );

    const err = await api("/api/admin/seasons/1/schedule/pins/9001", { method: "PUT" }).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(ApiError);
    if (!(err instanceof ApiError)) return;
    expect(err.conflicts).toBeUndefined();
  });
});
