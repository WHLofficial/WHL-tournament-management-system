import { describe, expect, it, vi } from "vitest";
import { handleTail, normalizeRoute, type TailEvent } from "./index";

type Item = TailEvent;

function fetchItem(
  url: string,
  cpu = 12,
  wall = 17,
  script = "tour",
): Item {
  return {
    scriptName: script,
    outcome: "ok",
    cpuTime: cpu,
    wallTime: wall,
    event: { request: { url, method: "GET" } },
  };
}

describe("normalizeRoute", () => {
  it("把数字段收敛成 :id", () => {
    expect(normalizeRoute("/api/public/tournaments/1/standings")).toBe(
      "/api/public/tournaments/:id/standings",
    );
    expect(normalizeRoute("/api/admin/matches/800")).toBe(
      "/api/admin/matches/:id",
    );
  });

  it("把 UUID 段收敛成 :id", () => {
    expect(
      normalizeRoute("/api/public/matches/0f8fad5b-d9cb-469f-a165-70867728950e/report"),
    ).toBe("/api/public/matches/:id/report");
  });

  it("去掉尾部斜杠，保留普通路径", () => {
    expect(normalizeRoute("/api/health/")).toBe("/api/health");
    expect(normalizeRoute("/api/health")).toBe("/api/health");
    expect(normalizeRoute("/")).toBe("/");
  });
});

describe("handleTail", () => {
  it("写入归一化路由、方法和 cpuTime/wallTime", () => {
    const writeDataPoint = vi.fn();
    handleTail(
      [
        fetchItem(
          "https://tour.whleague.win/api/public/tournaments/1/standings?limit=20&cb=1",
        ),
      ],
      { CPU: { writeDataPoint } },
    );

    expect(writeDataPoint).toHaveBeenCalledWith({
      indexes: ["tour"],
      blobs: [
        "tour",
        "/api/public/tournaments/:id/standings",
        "GET",
        "ok",
        "20",
      ],
      doubles: [12, 17],
    });
  });

  it("跳过没有 request 的事件（cron/告警等）", () => {
    const writeDataPoint = vi.fn();
    handleTail(
      [
        {
          scriptName: "tour",
          outcome: "ok",
          cpuTime: 1,
          wallTime: 1,
          event: null,
        },
      ],
      { CPU: { writeDataPoint } },
    );
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("单次 invocation 最多写 250 个点", () => {
    const writeDataPoint = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const events = Array.from({ length: 300 }, (_, i) =>
        fetchItem(`https://tour.whleague.win/api/health?i=${i}`, i, i + 1),
      );
      handleTail(events, { CPU: { writeDataPoint } });
      expect(writeDataPoint).toHaveBeenCalledTimes(250);
      expect(warn).toHaveBeenCalledWith(
        "cpu-tail: dropping 50 event(s) due to the 250-point cap",
      );
    } finally {
      warn.mockRestore();
    }
  });
});
