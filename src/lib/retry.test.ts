// 读模型未命中时服务端返回 503，JobRunnerDO 每 10s 消费一次：前端必须跨至少一个 alarm 周期重试，
// 否则冷 miss 的 503 会直接甩给用户。这里只钉 helper 的契约，组件接线靠 typecheck + 手工路径。
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { READ_MODEL_RETRY_DELAYS, withReadModelRetry } from "./retry";

const e503 = () => new ApiError("读模型重建中", 503, "read_model_missing");
const e500 = () => new ApiError("服务暂时不可用（500）", 500, "error");
const e404 = () => new ApiError("内容不存在或已被删除", 404, "error");

afterEach(() => {
  vi.useRealTimers();
});

describe("withReadModelRetry", () => {
  it("503 → 503 → 成功：调用 3 次，分别等 1s、5s", async () => {
    vi.useFakeTimers();
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(e503())
      .mockRejectedValueOnce(e503())
      .mockResolvedValueOnce("ok");

    const p = withReadModelRetry(fn);
    expect(fn).toHaveBeenCalledTimes(1);

    // 第一次重试要等满 1s
    await vi.advanceTimersByTimeAsync(999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);

    // 第二次重试要等满 5s
    await vi.advanceTimersByTimeAsync(4999);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(3);

    await expect(p).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("503 连续 4 次：最后一次不吞，抛原 ApiError，共调用 4 次", async () => {
    vi.useFakeTimers();
    const last = e503();
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(e503())
      .mockRejectedValueOnce(e503())
      .mockRejectedValueOnce(e503())
      .mockRejectedValueOnce(last);

    const p = withReadModelRetry(fn);
    // 先挂上断言再推进定时器：否则最终 reject 会先被 vitest 记成 unhandled rejection
    const rejected = expect(p).rejects.toBe(last);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);

    await rejected;
    expect(fn).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("500 / 404 / 普通 Error 不重试：只调用 1 次、不等待", async () => {
    vi.useFakeTimers();
    const failures = [e500(), e404(), new Error("boom")];
    for (const failure of failures) {
      const fn = vi.fn<() => Promise<string>>().mockRejectedValueOnce(failure);
      await expect(withReadModelRetry(fn)).rejects.toBe(failure);
      expect(fn).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("自定义 delays 按给定顺序生效", async () => {
    vi.useFakeTimers();
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(e503())
      .mockRejectedValueOnce(e503())
      .mockResolvedValueOnce("ok");

    const p = withReadModelRetry(fn, [10, 20]);

    await vi.advanceTimersByTimeAsync(9);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(19);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(3);

    await expect(p).resolves.toBe("ok");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("默认延迟覆盖一个 10s alarm 周期", () => {
    expect(READ_MODEL_RETRY_DELAYS).toEqual([1000, 5000, 10000]);
  });
});
