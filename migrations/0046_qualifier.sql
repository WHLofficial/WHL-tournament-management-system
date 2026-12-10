-- 0046 资格赛（qualifier）：stage.kind 与 round_window.stream 各加一个枚举值，
-- match 增加 tree_no（资格赛「第几棵树」，1..qualifyCount；非资格赛场次为 NULL）。
--
-- SQLite 改不了 CHECK，只能重建两张表。stage / round_window 都被大量子表以
-- ON DELETE CASCADE 引用，直接用「新建表 → 拷贝 → DROP 旧表」的做法，DROP 那一步
-- 会把 match / standing / schedule_pin 等全部级联删掉；而 `ALTER TABLE ... RENAME`
-- 在 foreign_keys=ON 时会把子表的 REFERENCES 改写成旧表名（legacy_alter_table 只
-- 影响 trigger/view，不阻止 REFERENCES 重写），随后 DROP 旧表同样会级联。
-- 因此沿用 0004_format_custom.sql 的写法：先把所有会被牵连的表整体快照成 *_bak，
-- 重建完父表后再按依赖顺序灌回，并把 SET NULL 掉的引用关系补回去。
-- 设计依据：docs/superpowers/specs/2026-12-10-qualifier-configurable-design.md §4.1。
--
-- 注意：*_bak 是 `CREATE TABLE AS SELECT`，只保列序、不保约束，回灌一律用
-- 位置式 INSERT ... SELECT *，所以列顺序必须与 0045 时点完全一致。

PRAGMA defer_foreign_keys = TRUE;

-- 1. 快照全部会被 DROP 波及的表（stage/round_window 及其级联后代），
--    外加两张「父行没事、但子行引用被 SET NULL」的表用于事后修引用。
CREATE TABLE stage_bak AS SELECT * FROM stage;
CREATE TABLE round_window_bak AS SELECT * FROM round_window;
CREATE TABLE group_bak AS SELECT * FROM "group";
CREATE TABLE entry_bak AS SELECT * FROM entry;
CREATE TABLE match_bak AS SELECT * FROM match;
CREATE TABLE stage_entry_bak AS SELECT * FROM stage_entry;
CREATE TABLE stage_round_window_bak AS SELECT * FROM stage_round_window;
CREATE TABLE standing_bak AS SELECT * FROM standing;
CREATE TABLE points_deduction_bak AS SELECT * FROM points_deduction;
CREATE TABLE match_event_bak AS SELECT * FROM match_event;
CREATE TABLE injury_bak AS SELECT * FROM injury;
CREATE TABLE injury_miss_bak AS SELECT * FROM injury_miss;
CREATE TABLE tactic_submission_bak AS SELECT * FROM tactic_submission;
CREATE TABLE motm_vote_bak AS SELECT * FROM motm_vote;
CREATE TABLE lineup_proxy_grant_bak AS SELECT * FROM lineup_proxy_grant;
CREATE TABLE schedule_pin_bak AS SELECT * FROM schedule_pin;
CREATE TABLE schedule_snapshot_bak AS SELECT * FROM schedule_snapshot;
CREATE TABLE schedule_revision_assignment_bak AS SELECT * FROM schedule_revision_assignment;

-- 2. motm_vote.match_id 是唯一一个 ON DELETE NO ACTION 的引用：行本身不在级联
--    链上，但只要它还指着 match，外键检查就会让 DROP TABLE stage 失败。
--    先清空，回灌 match 之后再插回（行已快照）。
DELETE FROM motm_vote;

-- 2b. points_deduction.stage_id 可空：stage_id IS NULL 的全局扣分不随 DROP 级联，
--     会与回灌的同一 id 冲突。先清空，后面按快照原样插回。
DELETE FROM points_deduction;

-- 3. 重建 stage：kind 加 qualifier；name 列来自 0008_stage_name.sql，必须保留。
DROP TABLE stage;
CREATE TABLE stage (
  id            INTEGER PRIMARY KEY,
  tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('elim', 'round_robin', 'group', 'qualifier')),
  sort_order    INTEGER NOT NULL,
  config_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  name          TEXT
);
INSERT INTO stage SELECT * FROM stage_bak;
CREATE INDEX IF NOT EXISTS idx_stage_tournament ON stage(tournament_id);

-- 4. 重建 round_window：stream 加 qualifier；索引与 0031 保持一致。
DROP TABLE round_window;
CREATE TABLE round_window (
  id            INTEGER PRIMARY KEY,
  season_id     INTEGER NOT NULL REFERENCES season(id) ON DELETE CASCADE,
  tournament_id INTEGER NOT NULL REFERENCES tournament(id) ON DELETE CASCADE,
  stream        TEXT NOT NULL CHECK (stream IN ('league', 'playoff', 'group', 'elim', 'qualifier')),
  round         INTEGER NOT NULL,
  leg           INTEGER,
  week          INTEGER NOT NULL CHECK (week >= 1),
  day_start     INTEGER NOT NULL CHECK (day_start BETWEEN 1 AND 7),
  day_end       INTEGER NOT NULL CHECK (day_end BETWEEN day_start AND 7),
  slot_override TEXT,
  locked_at     TEXT
);
INSERT INTO round_window SELECT * FROM round_window_bak;
CREATE UNIQUE INDEX IF NOT EXISTS ux_round_window ON round_window(tournament_id, stream, round, COALESCE(leg, 0));
CREATE INDEX IF NOT EXISTS idx_round_window_tournament ON round_window(tournament_id, stream, round);

-- 5. 按依赖顺序灌回子表（父行先于子行），全部用快照里的行原样恢复。
INSERT INTO "group" SELECT * FROM group_bak;
INSERT INTO match SELECT * FROM match_bak;
INSERT INTO match_event SELECT * FROM match_event_bak;
INSERT INTO injury SELECT * FROM injury_bak;
INSERT INTO injury_miss SELECT * FROM injury_miss_bak;
INSERT INTO tactic_submission SELECT * FROM tactic_submission_bak;
INSERT INTO motm_vote SELECT * FROM motm_vote_bak;
INSERT INTO lineup_proxy_grant SELECT * FROM lineup_proxy_grant_bak;
INSERT INTO stage_entry SELECT * FROM stage_entry_bak;
INSERT INTO stage_round_window SELECT * FROM stage_round_window_bak;
INSERT INTO standing SELECT * FROM standing_bak;
INSERT INTO points_deduction SELECT * FROM points_deduction_bak;
INSERT INTO schedule_pin SELECT * FROM schedule_pin_bak;
INSERT INTO schedule_snapshot SELECT * FROM schedule_snapshot_bak;

-- 6. 修两处 ON DELETE SET NULL：删 "group" 时 entry.group_id 被清空，
--    删 round_window 时 schedule_revision_assignment.segment_id 被清空。
UPDATE entry SET group_id = (SELECT b.group_id FROM entry_bak b WHERE b.id = entry.id);
UPDATE schedule_revision_assignment SET segment_id =
  (SELECT b.segment_id FROM schedule_revision_assignment_bak b
    WHERE b.revision_id = schedule_revision_assignment.revision_id
      AND b.match_id = schedule_revision_assignment.match_id);

-- 7. 快照用完即删（迁移结束时库里不留 *_bak）。
DROP TABLE stage_bak;
DROP TABLE round_window_bak;
DROP TABLE group_bak;
DROP TABLE entry_bak;
DROP TABLE match_bak;
DROP TABLE stage_entry_bak;
DROP TABLE stage_round_window_bak;
DROP TABLE standing_bak;
DROP TABLE points_deduction_bak;
DROP TABLE match_event_bak;
DROP TABLE injury_bak;
DROP TABLE injury_miss_bak;
DROP TABLE tactic_submission_bak;
DROP TABLE motm_vote_bak;
DROP TABLE lineup_proxy_grant_bak;
DROP TABLE schedule_pin_bak;
DROP TABLE schedule_snapshot_bak;
DROP TABLE schedule_revision_assignment_bak;

-- 8. 资格赛的「第几棵树」。ADD COLUMN 是纯增量操作，不动既有行（默认 NULL）。
ALTER TABLE match ADD COLUMN tree_no INTEGER;
CREATE INDEX IF NOT EXISTS idx_match_stage_tree ON match(stage_id, tree_no, round, slot);
