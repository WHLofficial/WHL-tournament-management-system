import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pub = readFileSync("src/pages/PublicTournament.tsx", "utf8");
const tm = readFileSync("src/pages/TournamentManage.tsx", "utf8");

describe("A4 公开页 / 管理赛事页 tab 状态", () => {
  it("公开赛事页 5 个 tab 用 tablist/tab/aria-selected", () => {
    expect(pub).toContain('<nav className="tabs" role="tablist" aria-label="赛事页签">');
    expect(pub).toContain('role="tab"');
    expect(pub).toContain("aria-selected={tab === key}");
  });
  it("管理赛事页 tab 同规范", () => {
    expect(tm).toContain('<nav className="tabs" role="tablist" aria-label="赛事管理页签">');
    expect(tm).toContain('role="tab"');
    expect(tm).toContain("aria-selected={tab === key}");
  });
});
