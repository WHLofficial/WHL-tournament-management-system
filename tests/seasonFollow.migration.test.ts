import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { applyMigrations } from "./d1";

function before47() {
  const db = new DatabaseSync(":memory:");
  applyMigrations(db, { upTo: "0046" });
  // tournament.org_id / created_by 有外键：org 1 由 0001 种下，user 1 需测试自建。
  db.prepare("INSERT INTO user (id,name,email,password_hash,role,locked,must_change_pw) VALUES (1,'管理员','','x','admin',0,0)").run();
  db.prepare("INSERT INTO season (id,name,weeks) VALUES (1,'S9',31)").run();
  db.prepare("INSERT INTO season (id,name,weeks) VALUES (2,'S8',31)").run();
  // 非严格 S<整数> 的名字不能被回填成 9/1，否则部分唯一索引会撞车。
  db.prepare("INSERT INTO season (id,name,weeks) VALUES (3,'S9 附加赛',31)").run();
  db.prepare("INSERT INTO season (id,name,weeks) VALUES (4,'S01',31)").run();
  db.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (1,1,'S9 | 顶级联赛','round_robin','running',1)").run();
  db.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (2,1,'S9 | 次级联赛','round_robin','running',1)").run();
  db.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (3,1,'S9 | 冠军杯','group_knockout','running',1)").run();
  db.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (4,1,'S10 | 冠军杯','group_knockout','draft',1)").run();
  db.prepare("INSERT INTO tournament (id,org_id,name,format,status,created_by) VALUES (5,1,'S9 | 顶级联赛 常规赛','round_robin','running',1)").run();
  return db;
}

it("backfills S9 and leaves future-season draft unbound", () => {
  const db = before47();
  db.exec(readFileSync("migrations/0049_season_club_follow.sql", "utf8"));
  const s9 = db.prepare("SELECT club_season,status,club_synced_at FROM season WHERE id=1").get() as {
    club_season: number;
    status: string;
    club_synced_at: string;
  };
  expect(s9).toMatchObject({ club_season: 9, status: "running" });
  // 仓库统一 ISO 时间（UTC，毫秒 + Z），不能是 datetime('now') 的本地时间串。
  expect(s9.club_synced_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // 其他赛季只写 club_season，状态保持默认 preparing，未同步。
  expect(db.prepare("SELECT club_season,status,club_synced_at FROM season WHERE id=2").get()).toEqual({
    club_season: 8,
    status: "preparing",
    club_synced_at: null,
  });
  // 只认严格 S<十进制整数>：S9 附加赛 / S01 不绑定 Club 赛季。
  expect(db.prepare("SELECT club_season FROM season WHERE id=3").get()).toEqual({ club_season: null });
  expect(db.prepare("SELECT club_season FROM season WHERE id=4").get()).toEqual({ club_season: null });
  expect(db.prepare("SELECT season_id,competition_type FROM tournament WHERE id=1").get()).toEqual({ season_id: 1, competition_type: "league_premier" });
  expect(db.prepare("SELECT season_id,competition_type FROM tournament WHERE id=2").get()).toEqual({ season_id: 1, competition_type: "league_second" });
  expect(db.prepare("SELECT season_id,competition_type FROM tournament WHERE id=3").get()).toEqual({ season_id: 1, competition_type: "champions_cup" });
  expect(db.prepare("SELECT season_id,competition_type FROM tournament WHERE id=4").get()).toEqual({ season_id: null, competition_type: "champions_cup" });
  // 含匹配：「顶级联赛 常规赛」也要识别为 league_premier。
  expect(db.prepare("SELECT season_id,competition_type FROM tournament WHERE id=5").get()).toEqual({ season_id: 1, competition_type: "league_premier" });
});

it("rejects invalid status/type and duplicate club season", () => {
  const db = before47();
  db.exec(readFileSync("migrations/0049_season_club_follow.sql", "utf8"));
  expect(() => db.prepare("UPDATE season SET status='paused' WHERE id=1").run()).toThrow();
  expect(() => db.prepare("UPDATE tournament SET competition_type='friendly' WHERE id=1").run()).toThrow();
  expect(() => db.prepare("INSERT INTO season (name,weeks,club_season) VALUES ('S10',31,9)").run()).toThrow();
});
