import { describe, expect, it } from "vitest";
import { ApiError } from "../src/api";
import { pinErrorMessage } from "../src/pages/season/data";

// 钉子 409 的 conflicts 是服务端 JSON，形状不可信：任何非字符串 message 都必须回退到
// 基础文案，不能让「[object Object]」这类东西进 toast / 弹层。
describe("pinErrorMessage", () => {
  it("字符串 message 拼在基础文案后", () => {
    const e = new ApiError("钉子冲突", 409, "pin_conflict", [{ message: "第 2 天 10:00 已有场次" }]);
    expect(pinErrorMessage(e)).toBe("钉子冲突：第 2 天 10:00 已有场次");
  });

  it("普通 Error 用它的 message", () => {
    expect(pinErrorMessage(new Error("网络异常"))).toBe("网络异常");
  });

  it("非 Error / undefined 用默认文案", () => {
    expect(pinErrorMessage(undefined)).toBe("操作失败");
    expect(pinErrorMessage("boom")).toBe("操作失败");
  });

  const bare: Array<[string, unknown, string]> = [
    ["conflicts 不是数组（字符串）", new ApiError("钉子冲突", 409, "pin_conflict", "oops"), "钉子冲突"],
    ["conflicts 不是数组（对象）", new ApiError("钉子冲突", 409, "pin_conflict", { a: 1 }), "钉子冲突"],
    ["conflicts 不是数组（数字）", new ApiError("钉子冲突", 409, "pin_conflict", 42), "钉子冲突"],
    ["conflicts 不是数组（空串）", new ApiError("钉子冲突", 409, "pin_conflict", ""), "钉子冲突"],
    ["空数组", new ApiError("钉子冲突", 409, "pin_conflict", []), "钉子冲突"],
    ["第一项 null", new ApiError("钉子冲突", 409, "pin_conflict", [null]), "钉子冲突"],
    ["第一项 undefined 后面有合法项", new ApiError("钉子冲突", 409, "pin_conflict", [undefined, { message: "x" }]), "钉子冲突"],
    ["第一项是字符串", new ApiError("钉子冲突", 409, "pin_conflict", ["oops"]), "钉子冲突"],
    ["第一项 message 不是字符串", new ApiError("钉子冲突", 409, "pin_conflict", [{ message: 42 }]), "钉子冲突"],
    ["第一项是普通对象", new ApiError("钉子冲突", 409, "pin_conflict", [{ a: 1 }]), "钉子冲突"],
  ];

  it.each(bare)("%s：回退基础文案", (_name, error, expected) => {
    const text = pinErrorMessage(error);
    expect(text).toBe(expected);
    expect(text).not.toContain("[object Object]");
  });
});
