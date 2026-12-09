-- 0045：赛季级排期钉子（schedule_pin）。
-- 设计见 docs/superpowers/plans/2026-12-08-schedule-editor-p1p2.md。
--
-- 钉子只固定「哪一天、哪一档」，窗口归属仍由 stage_round_window 决定；
-- 排期器求解时把钉子当硬约束，PATCH 改期与预演/提交都不改动它。
-- 主键 (season_id, match_id)：一场在一个赛季最多一个钉子；改档 = upsert。
-- segment_id 级联删除跟随窗口，match 删除跟随场次；created_by 置空保留审计痕迹。
-- locked_at 非空的段不允许写/取消钉子（接口层 409），所以表里不需要锁标记。
-- day/time 的 CHECK 是库层兜底，与接口层校验口径一致（24 小时制 00:00–23:59），防绕接口的导入。
-- 注意 GLOB 的字符类不能写成 [0-2]，那会放过 24:00；用两段 OR 精确到 23:59。

CREATE TABLE IF NOT EXISTS schedule_pin (
  season_id  INTEGER NOT NULL REFERENCES season(id) ON DELETE CASCADE,
  match_id   INTEGER NOT NULL REFERENCES match(id) ON DELETE CASCADE,
  segment_id INTEGER NOT NULL REFERENCES round_window(id) ON DELETE CASCADE,
  day        INTEGER NOT NULL CHECK (day BETWEEN 1 AND 7),
  time       TEXT NOT NULL CHECK (time GLOB '[01][0-9]:[0-5][0-9]' OR time GLOB '2[0-3]:[0-5][0-9]'),
  note       TEXT,
  created_by INTEGER REFERENCES user(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (season_id, match_id)
);

CREATE INDEX IF NOT EXISTS idx_schedule_pin_segment ON schedule_pin(season_id, segment_id);
