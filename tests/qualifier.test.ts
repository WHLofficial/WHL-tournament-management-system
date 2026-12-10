import { describe, expect, it } from "vitest";
import { qualifierShape, QualifierError } from "../worker/lib/qualifier";

const sizes = (n: number, q: number) => qualifierShape(n, q).trees.map((t) => t.size);

describe("qualifierShape", () => {
  it.each([
    [6, 1, "low", [6]],
    [6, 2, "high", [3, 3]],
    [8, 2, "quarter", [4, 4]],
    [10, 2, "low", [4, 6]],
    [12, 2, "low", [4, 8]],
    [12, 4, "high", [3, 3, 3, 3]],
    [12, 5, "high", [2, 2, 2, 3, 3]],
    [10, 3, "high", [3, 3, 4]],
    [13, 2, "low", [6, 7]],
    [14, 3, "low", [4, 4, 6]],
    [16, 4, "quarter", [4, 4, 4, 4]],
    [10, 5, "high", [2, 2, 2, 2, 2]],
  ])("%i -> %i (%s)", (n, q, band, expected) => {
    const s = qualifierShape(n, q);
    expect(s.band).toBe(band);
    expect(s.trees.map((t) => t.size)).toEqual(expected);
    expect(s.totalMatches).toBe(n - q);
    expect(s.trees.every((t) => t.byes === 2 ** Math.ceil(Math.log2(t.size)) - t.size)).toBe(true);
  });

  it.each([
    [4, 1, "quarter", [4]],   // Q/N 恰好 1/4
    [7, 2, "high", [3, 4]],   // 刚高于 1/4
    [8, 4, "high", [2, 2, 2, 2]], // Q/N 恰好 1/2
    [9, 2, "low", [4, 5]],    // 刚低于 1/4
    [8, 3, "high", [2, 3, 3]],
  ])("boundary %i -> %i (%s)", (n, q, band, expected) => {
    const s = qualifierShape(n, q);
    expect(s.band).toBe(band);
    expect(s.trees.map((t) => t.size)).toEqual(expected);
  });

  it("rejects q > floor(n/2), n < 2, n > 32", () => {
    expect(() => qualifierShape(6, 4)).toThrow(QualifierError);
    expect(() => qualifierShape(1, 1)).toThrow(QualifierError);
    expect(() => qualifierShape(33, 2)).toThrow(QualifierError);
  });
});
