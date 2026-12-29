import { describe, expect, it, vi } from "vitest";

const { qrcodeLoaded } = vi.hoisted(() => ({ qrcodeLoaded: vi.fn() }));

vi.mock("qrcode", () => {
  qrcodeLoaded();
  return { default: { toCanvas: vi.fn() } };
});

describe("share.ts qrcode loading", () => {
  it("does not load qrcode at module import time", async () => {
    await import("../src/lib/share");
    expect(qrcodeLoaded).not.toHaveBeenCalled();
  });
});
