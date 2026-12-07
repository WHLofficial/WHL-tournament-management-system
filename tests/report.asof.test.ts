// Task 3：战报「赛前」上下文按该场完赛时刻 as-of 计算——目标场同阶段、同轮或更晚轮次
// （同轮按 slot）的完赛贡献都要从当前 standing/射手总数里扣掉，后续比赛不得改写旧战报。
//
// fixture 是一个四队单循环（阶段 70，entry 500 甲 / 501 乙 / 502 丙 / 503 丁）：
//   R1 slot1 甲 5:0 丁（mid 798）
//   R1 slot2 丙 1:0 乙（mid 797）
//   R2 slot1 甲 1:0 乙（本场，mid 800）
//   R3 slot1 丙 10:0 丁（mid 799）
// 全部完赛后当前榜：丙 6 分（净胜 +11）第 1、甲 6 分（净胜 +6）第 2——R3 的 10:0 把丙送上榜首。
// 战报 800 的赛前榜必须回到开球时刻：甲 3 分第 1、丙 0 分。
// （比 brief 多一场 R1 丙 1:0 乙：target 的客队乙需要赛前有出场，否则 report 的赛前上下文整段不出。）
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { applyMigrations, createTestD1, insertPlayer } from "./d1";
import { buildMatchReport } from "../worker/lib/report";
import { standingsSnapshot } from "../worker/lib/context";

function reportAsOfDb(): { db: ReturnType<typeof createTestD1>; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  const iso = "2026-01-01T00:00:00Z";
  for (const u of [1, 2, 3]) {
    sqlite
      .prepare("INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, '', 'x', 'admin', 0, 0)")
      .run(u, `用户${u}`);
  }
  for (const [id, name] of [
    [10, "甲队"],
    [11, "乙队"],
    [12, "丙队"],
    [13, "丁队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
  }
  for (const [id, team, name] of [
    [100, 10, "甲前锋"],
    [300, 12, "丙前锋"],
    [301, 12, "丙中场"],
    [302, 12, "丙替补"],
  ] as const) {
    insertPlayer(sqlite, { id, teamId: team, name });
  }
  sqlite
    .prepare("INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (7, 1, '联赛', 'round_robin', 'running', 1)")
    .run();
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (70, 7, 'round_robin', 1)").run();
  for (const [id, team, seed] of [
    [500, 10, 1],
    [501, 11, 2],
    [502, 12, 3],
    [503, 13, 4],
  ] as const) {
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 7, ?, ?)").run(id, team, seed);
  }

  // 当前 standing 表：四场全部完赛后的值（丙凭 R3 的 10:0 以净胜球压过甲）
  const st = sqlite.prepare(
    "INSERT INTO standing (stage_id, group_id, entry_id, played, won, drawn, lost, pts, gf, ga, pen_won, pen_lost) VALUES (70, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)",
  );
  st.run(500, 2, 2, 0, 0, 6, 6, 0); // 甲
  st.run(501, 2, 0, 0, 2, 0, 0, 2); // 乙
  st.run(502, 2, 2, 0, 0, 6, 11, 0); // 丙
  st.run(503, 2, 0, 0, 2, 0, 0, 15); // 丁

  const mk = sqlite.prepare(
    "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, score_home, score_away, status, finished_at) VALUES (?, 70, ?, ?, ?, ?, ?, ?, 'finished', ?)",
  );
  const t = (day: number) => new Date(Date.UTC(2026, 0, day, 12)).toISOString();
  mk.run(798, 1, 1, 500, 503, 5, 0, t(3));
  mk.run(797, 1, 2, 502, 501, 1, 0, t(3));
  mk.run(800, 2, 1, 500, 501, 1, 0, t(5)); // 本场
  mk.run(799, 3, 1, 502, 503, 10, 0, t(7));

  const goal = sqlite.prepare(
    "INSERT INTO match_event (id, match_id, entry_id, player_id, type, minute, assist_player_id, method, assist_method, created_by) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1)",
  );
  // 甲前锋：R1 5 粒点球 + 本场 1 球；丙前锋/丙中场只在 R3 各进 5 球。
  // 点球数做并列决胜：若本场后进球没被扣掉，丙两人会以「同球数点球少」压过甲前锋。
  [5, 10, 15, 20, 25].forEach((minute, i) => goal.run(1 + i, 798, 500, 100, "pen_goal", minute));
  [1, 2, 3, 4, 5].forEach((minute, i) => goal.run(10 + i, 799, 502, 300, "goal", minute));
  [6, 7, 8, 9, 10].forEach((minute, i) => goal.run(20 + i, 799, 502, 301, "goal", minute));
  goal.run(30, 797, 502, 302, "goal", 50);
  goal.run(31, 800, 500, 100, "goal", 60);

  return { db: createTestD1(sqlite), sqlite };
}

describe("战报赛前上下文 as-of", () => {
  it("战报 800 的赛前榜回到开球时刻：甲队第 1，不被 R3 的 10:0 改写成第 2", async () => {
    const { db } = reportAsOfDb();
    // 前提：当前榜丙第 1、甲第 2（R3 把丙送上榜首）
    const snap = await standingsSnapshot(db, 70);
    expect(snap!.byEntry.get(502)!.rank).toBe(1);
    expect(snap!.byEntry.get(500)!.rank).toBe(2);

    const first = await buildMatchReport(db, 800);
    expect(first).not.toBeNull();
    const ctx = first!.context.join("");
    expect(ctx).toContain("第 1");
    expect(ctx).not.toContain("第 2 位");
  });

  it("射手基线同样 as-of：只在 R3 进球的球员不改变本场赛前排名", async () => {
    const { db } = reportAsOfDb();
    const rep = await buildMatchReport(db, 800);
    const text = rep!.paragraphs.join("");
    // 本场进球后甲前锋 6 球仍居首（丙两人 5 球）；赛前他也是 5 球第 1。
    // 若只扣本场、不扣 R3，丙前锋/丙中场会以同球数点球少排到前面，文案变成「登顶射手榜」。
    expect(text).toMatch(/继续领跑射手榜|依旧第一/);
    expect(text).not.toContain("登顶射手榜");
    expect(text).not.toContain("升至头名");
  });
});
