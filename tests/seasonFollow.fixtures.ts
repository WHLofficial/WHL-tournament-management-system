// 赛季跟随 / 赛历编辑测试共用的最小夹具。
// Task 3（赛季 API）与 Task 5（窗口 CRUD）都从这里导入，避免测试文件互相 import。
// 数据口径按 0049：S9 已绑定 Club（club_season=9）且对齐 running，赛事 13 隶属 S9。
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV } from "./d1";

const iso = "2026-01-01T00:00:00Z";

/**
 * S9：31 周、running，一场赛事（13，顶级联赛）+ 一个 round_robin 阶段（13），
 * 一条第 12 周的联赛窗口（供「weeks 不能小于最大窗口周次」与锁定窗口测试）。
 * opts.lockWeek：等于该周的窗口写 locked_at（Task 5 的「已公布窗口只读」）。
 */
export function freshSeasonEnv(opts: { lockWeek?: number } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite
    .prepare(
      "INSERT INTO season (id, name, weeks, club_season, status) VALUES (1, 'S9', 31, 9, 'running')"
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at, season_id, competition_type)
       VALUES (13, 1, 'S9 | 顶级联赛', 'round_robin', 'running', 1, ?, 1, 'league_premier')`
    )
    .run(iso);
  sqlite
    .prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (13, 13, 'round_robin', 1)")
    .run();
  sqlite
    .prepare(
      `INSERT INTO round_window
         (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end, locked_at)
       VALUES (10, 1, 13, 'league', 11, NULL, 12, 6, 7, ?)`
    )
    .run(opts.lockWeek === 12 ? iso : null);

  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 1 })]]);
  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

export const call = (env: Record<string, unknown>, path: string, init?: RequestInit) =>
  app.request(
    path,
    { ...init, headers: { "Content-Type": "application/json", Cookie: "whl_session=tok-admin" } },
    env
  );

export const post = (env: Record<string, unknown>, path: string, body?: unknown) =>
  call(env, path, {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });

export const patch = (env: Record<string, unknown>, path: string, body?: unknown) =>
  call(env, path, {
    method: "PATCH",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
