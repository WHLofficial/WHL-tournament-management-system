import { describe, expect, it } from "vitest";
import { stageTitle } from "../src/lib/stageTitle";

describe("stageTitle", () => {
  it("covers all four stage kinds with the existing Chinese labels", () => {
    expect(stageTitle).toEqual({
      elim: "淘汰赛",
      round_robin: "循环赛",
      group: "小组赛",
      qualifier: "资格赛",
    });
  });
});
