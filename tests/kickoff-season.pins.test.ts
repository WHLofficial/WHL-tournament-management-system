// 赛季级排期：排期钉子（schedule_pin）接口。
// 钉子只改「哪一天哪一档」，不改窗口归属；已公布（locked_at 非空）的段冻结，
// 写入/取消都回 409。夹具自带一份夏季 top 档池（第 2、7 天 18:00 / 21:00 / 23:59），
// 避免复用 fullEnv 时被真实档池与已开赛冻结上下文干扰。
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyMigrations } from "./d1";
import { call, routeEnvOf } from "./kickoff-season.fixtures";

type PinDto = {
  matchId: number;
  segmentId: number;
  day: number;
  time: string;
  note: string | null;
  createdBy: number | null;
  createdAt: string;
};

type ConflictDto = {
  aMatchId: number;
  bMatchId: number | null;
  segmentId: number;
  day: number;
  time: string;
  reason: "pool" | "capacity" | "gap";
  teamId?: number;
  message: string;
};

type AuditRow = {
  actor_user_id: number | null;
  action: string;
  target_type: string;
  target_id: number;
  detail_json: string;
};

const iso = "2026-01-01T00:00:00Z";

/** 4 队小夹具：3 个联赛窗口（第 2 轮已公布）+ 可排/不可排的场次 + 夏季 top 档池。 */
function pinsEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, { upTo: "0045" });
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'admin', 0, 0)"
    )
    .run();
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S9', 31)").run();
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (13, 1, 'S9 | 顶级联赛', 'round_robin', 'running', 1, ?)"
    )
    .run(iso);
  sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (131, 13, 'round_robin', 1)").run();
  for (const [id, name] of [
    [1, "红队"],
    [2, "蓝队"],
    [3, "黄队"],
    [4, "绿队"],
  ] as const) {
    sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)").run(id, name, iso);
    sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, 13, ?, ?)").run(900 + id, id, id);
  }
  const slots = JSON.stringify([
    { time: "18:00", cap: 2 },
    { time: "21:00", cap: 2 },
    { time: "23:59", cap: 1 },
  ]);
  const insertPool = sqlite.prepare(
    "INSERT INTO time_pool (season_id, phase, competition, day, slots) VALUES (1, 'summer', 'top', ?, ?)"
  );
  insertPool.run(2, slots);
  insertPool.run(7, slots);

  const insertWindow = sqlite.prepare(
    `INSERT INTO round_window
       (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end, locked_at)
     VALUES (?, 1, 13, 'league', ?, NULL, 1, ?, ?, ?)`
  );
  insertWindow.run(201, 1, 1, 7, null);
  insertWindow.run(202, 2, 1, 2, "2026-11-01T00:00:00Z");
  insertWindow.run(203, 3, 1, 2, null);
  sqlite
    .prepare(
      `INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round)
       VALUES (131, 1, 0, 201, 1), (131, 2, 0, 202, 2), (131, 3, 0, 203, 3)`
    )
    .run();

  const insertMatch = sqlite.prepare(
    `INSERT INTO match
       (id, stage_id, round, slot, home_entry_id, away_entry_id, status,
        kickoff_week, kickoff_day, kickoff_time, kickoff_override, kickoff_reason)
     VALUES (?, 131, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertMatch.run(101, 1, 1, 901, 902, "pending", null, null, null, 0, null);
  insertMatch.run(102, 2, 1, 903, 904, "pending", null, null, null, 0, null);
  insertMatch.run(103, 3, 1, 901, 903, "pending", null, null, null, 0, null);
  // 没有 stage_round_window 映射的场次
  insertMatch.run(104, 99, 1, 901, 902, "pending", null, null, null, 0, null);
  // 已开打 / 越窗改期 / 未定双方球队
  // 105 不落开球时刻：落了就会被新钉子校验当成固定场，与 101 的 24h 间隔冲突；
  // 「已开打」的判据是 status，不是有没有时刻。
  insertMatch.run(105, 1, 2, 902, 904, "finished", null, null, null, 0, null);
  insertMatch.run(106, 1, 3, 901, 904, "pending", 5, 6, "20:00", 1, "转播");
  insertMatch.run(107, 1, 4, null, null, "pending", null, null, null, 0, null);
  // 108/109 与 101 同轮（段 201），用来测「同档容量够」与「同队间隔不足」。
  // 109 让队伍 1 打客场：与 101 主客场不同，不依赖任何连续主场口径。
  insertMatch.run(108, 1, 2, 903, 904, "pending", null, null, null, 0, null);
  insertMatch.run(109, 1, 2, 904, 901, "pending", null, null, null, 0, null);

  return { env: routeEnvOf(sqlite), sqlite };
}

const putPin = (env: Record<string, unknown>, matchId: number, body: unknown) =>
  call(env, `/api/admin/seasons/1/schedule/pins/${matchId}`, { method: "PUT", body: JSON.stringify(body) });

const deletePin = (env: Record<string, unknown>, matchId: number) =>
  call(env, `/api/admin/seasons/1/schedule/pins/${matchId}`, { method: "DELETE" });

const getSchedulePins = async (env: Record<string, unknown>) =>
  ((await (await call(env, "/api/admin/seasons/1/schedule/pins")).json()) as { pins: PinDto[] }).pins;

const getSchedule = async (env: Record<string, unknown>) =>
  (await (await call(env, "/api/admin/seasons/1/schedule")).json()) as { pins: PinDto[] };

const pinCount = (sqlite: DatabaseSync) =>
  (sqlite.prepare("SELECT COUNT(*) AS n FROM schedule_pin").get() as { n: number }).n;

const auditRows = (sqlite: DatabaseSync, action: string) =>
  sqlite
    .prepare("SELECT actor_user_id, action, target_type, target_id, detail_json FROM audit_log WHERE action = ?")
    .all(action) as AuditRow[];

describe("赛季排期钉子", () => {
  it("PUT 写钉子：总览带 pins，DELETE 清掉，两端各留一条审计", async () => {
    const { env, sqlite } = pinsEnv();
    const put = await putPin(env, 101, { segmentId: 201, day: 2, time: "18:00", note: "转播" });
    expect(put.status).toBe(200);
    const { pin } = (await put.json()) as { pin: PinDto };
    expect(pin).toMatchObject({
      matchId: 101,
      segmentId: 201,
      day: 2,
      time: "18:00",
      note: "转播",
      createdBy: 1,
    });
    expect(typeof pin.createdAt).toBe("string");
    // 落库的 created_at 必须就是响应里那条（写入路径显式给值，不靠回读）
    expect(
      sqlite.prepare("SELECT created_at FROM schedule_pin WHERE season_id = 1 AND match_id = 101").get()
    ).toEqual({ created_at: pin.createdAt });

    // 总览一次请求就要带 pins，不能再单发一趟
    expect((await getSchedule(env)).pins).toEqual([
      expect.objectContaining({ matchId: 101, segmentId: 201, day: 2, time: "18:00", note: "转播" }),
    ]);
    expect(await getSchedulePins(env)).toHaveLength(1);

    const [setAudit] = auditRows(sqlite, "schedule_pin_set");
    expect(setAudit).toMatchObject({
      actor_user_id: 1,
      action: "schedule_pin_set",
      target_type: "season",
      target_id: 1,
    });
    expect(JSON.parse(setAudit.detail_json)).toEqual({
      matchId: 101,
      segmentId: 201,
      day: 2,
      time: "18:00",
      note: "转播",
    });

    const del = await deletePin(env, 101);
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true });
    expect((await getSchedule(env)).pins).toEqual([]);

    const [clearAudit] = auditRows(sqlite, "schedule_pin_clear");
    expect(clearAudit).toMatchObject({
      actor_user_id: 1,
      action: "schedule_pin_clear",
      target_type: "season",
      target_id: 1,
    });
    expect(JSON.parse(clearAudit.detail_json)).toEqual({ matchId: 101 });
  });

  it("重复 PUT 是 upsert：覆盖档位、created_by 与 created_at，不新增行", async () => {
    const { env, sqlite } = pinsEnv();
    sqlite
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by, created_at)
         VALUES (1, 101, 201, 2, '18:00', '旧备注', NULL, '2026-01-01T00:00:00.000Z')`
      )
      .run();

    const res = await putPin(env, 101, { segmentId: 201, day: 2, time: "21:00", note: null });
    expect(res.status).toBe(200);
    const { pin } = (await res.json()) as { pin: PinDto };
    // 旧值固定为 2026-01-01；响应必须是本次写入的新时刻，且落库值与之相等
    expect(pin.createdAt).not.toBe("2026-01-01T00:00:00.000Z");
    expect(
      sqlite
        .prepare(
          "SELECT segment_id, day, time, note, created_by, created_at FROM schedule_pin WHERE match_id = 101"
        )
        .all()
    ).toEqual([
      { segment_id: 201, day: 2, time: "21:00", note: null, created_by: 1, created_at: pin.createdAt },
    ]);
    expect(auditRows(sqlite, "schedule_pin_set")).toHaveLength(1);
  });

  it("已公布段的钉子写入回 409，且不落库", async () => {
    const { env, sqlite } = pinsEnv();
    const res = await putPin(env, 102, { segmentId: 202, day: 2, time: "18:00" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain("已公布");
    expect(pinCount(sqlite)).toBe(0);
    expect(auditRows(sqlite, "schedule_pin_set")).toHaveLength(0);
  });

  it("已公布段的钉子取消回 409，钉子保留", async () => {
    const { env, sqlite } = pinsEnv();
    sqlite
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by)
         VALUES (1, 102, 202, 2, '18:00', NULL, 1)`
      )
      .run();

    const res = await deletePin(env, 102);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain("已公布");
    expect(pinCount(sqlite)).toBe(1);
    expect(auditRows(sqlite, "schedule_pin_clear")).toHaveLength(0);
  });

  it("钉子日期要落在该段窗口内，时刻要落在档位池里", async () => {
    const { env, sqlite } = pinsEnv();
    // 窗口 203 只开第 1-2 天，第 3 天越窗
    const outOfWindow = await putPin(env, 103, { segmentId: 203, day: 3, time: "18:00" });
    expect(outOfWindow.status).toBe(400);
    expect(((await outOfWindow.json()) as { message: string }).message).toContain("窗口");

    const outOfPool = await putPin(env, 101, { segmentId: 201, day: 2, time: "03:00" });
    expect(outOfPool.status).toBe(400);
    expect(((await outOfPool.json()) as { message: string }).message).toContain("可开球");
    expect(pinCount(sqlite)).toBe(0);
  });

  it("找不到场次回 404；无映射回 400；段号对不上回 404", async () => {
    const { env } = pinsEnv();
    const missing = await putPin(env, 9999, { segmentId: 201, day: 2, time: "18:00" });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { message: string }).message).toContain("不存在");

    const unmapped = await putPin(env, 104, { segmentId: 201, day: 2, time: "18:00" });
    expect(unmapped.status).toBe(400);
    expect(((await unmapped.json()) as { message: string }).message).toContain("没有对应");

    const wrongSegment = await putPin(env, 103, { segmentId: 201, day: 2, time: "18:00" });
    expect(wrongSegment.status).toBe(404);
    expect(((await wrongSegment.json()) as { message: string }).message).toContain("不属于");
  });

  it("不可用场次：已开打 / 越窗改期回 409，无双方球队回 400", async () => {
    const { env, sqlite } = pinsEnv();
    const body = { segmentId: 201, day: 2, time: "18:00" };

    const finished = await putPin(env, 105, body);
    expect(finished.status).toBe(409);
    expect(((await finished.json()) as { message: string }).message).toContain("已开打");

    const overridden = await putPin(env, 106, body);
    expect(overridden.status).toBe(409);
    expect(((await overridden.json()) as { message: string }).message).toContain("越窗");

    const noTeams = await putPin(env, 107, body);
    expect(noTeams.status).toBe(400);
    expect(((await noTeams.json()) as { message: string }).message).toContain("双方球队");
    expect(pinCount(sqlite)).toBe(0);
  });

  it("同档两颗钉子容量够（cap 2）：两颗都写得进，不按『同档』拒绝", async () => {
    const { env, sqlite } = pinsEnv();
    expect((await putPin(env, 101, { segmentId: 201, day: 2, time: "18:00" })).status).toBe(200);
    const second = await putPin(env, 108, { segmentId: 201, day: 2, time: "18:00" });
    expect(second.status).toBe(200);
    expect(pinCount(sqlite)).toBe(2);
  });

  it("钉子与已有钉子同队 3h 间隔：409 conflicts，候选钉子不落库", async () => {
    const { env, sqlite } = pinsEnv();
    expect((await putPin(env, 101, { segmentId: 201, day: 2, time: "18:00" })).status).toBe(200);

    const res = await putPin(env, 109, { segmentId: 201, day: 2, time: "21:00" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string; conflicts: ConflictDto[] };
    expect(body.message).toBe("钉子冲突");
    expect(body.conflicts).toEqual([
      // 冲突是「按钉子各算一次」：候选 109 两边各命中一条，调用方按 aMatchId 就能找到自己
      {
        aMatchId: 101,
        bMatchId: 109,
        segmentId: 201,
        day: 2,
        time: "18:00",
        reason: "gap",
        teamId: 1,
        message: "队伍 1 间隔 3.0h < 48h",
      },
      {
        aMatchId: 109,
        bMatchId: 101,
        segmentId: 201,
        day: 2,
        time: "21:00",
        reason: "gap",
        teamId: 1,
        message: "队伍 1 间隔 3.0h < 48h",
      },
    ]);
    expect(pinCount(sqlite)).toBe(1);
    expect(auditRows(sqlite, "schedule_pin_set")).toHaveLength(1);
  });

  it("钉子与不动场同档超容量：409 conflicts（capacity + gap），不落库", async () => {
    const { env, sqlite } = pinsEnv();
    sqlite
      .prepare(
        "UPDATE match SET status = 'finished', kickoff_week = 1, kickoff_day = 7, kickoff_time = '23:59' WHERE id = 105"
      )
      .run();

    const res = await putPin(env, 101, { segmentId: 201, day: 7, time: "23:59" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string; conflicts: ConflictDto[] };
    expect(body.message).toBe("钉子冲突");
    expect(body.conflicts).toEqual([
      {
        aMatchId: 101,
        bMatchId: null,
        segmentId: 201,
        day: 7,
        time: "23:59",
        reason: "capacity",
        message: "第 7 天 23:59 档超出容量 2/1",
      },
      {
        aMatchId: 101,
        bMatchId: 105,
        segmentId: 201,
        day: 7,
        time: "23:59",
        reason: "gap",
        teamId: 2,
        message: "队伍 2 间隔 0.0h < 48h",
      },
    ]);
    expect(pinCount(sqlite)).toBe(0);
  });

  it("库里的失效钉子不挡修复：已开打场次的旧钉子不计容量", async () => {
    const { env, sqlite } = pinsEnv();
    sqlite
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by)
         VALUES (1, 105, 201, 7, '23:59', NULL, 1)`
      )
      .run();

    const res = await putPin(env, 101, { segmentId: 201, day: 7, time: "23:59" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pin: PinDto };
    expect(body.pin).toMatchObject({ matchId: 101, segmentId: 201, day: 7, time: "23:59" });
    expect(pinCount(sqlite)).toBe(2);

    const preview = await call(env, "/api/admin/seasons/1/schedule/preview", {
      method: "POST",
      body: JSON.stringify({ segmentIds: [201] }),
    });
    expect(preview.status).toBe(200);
  });

  it("已公布段的旧钉子不算间隔：PUT 只按有效钉子校验", async () => {
    const { env, sqlite } = pinsEnv();
    // 202 在夹具里已公布；旧钉子是公布前留下的，写入后不再参与校验。
    sqlite
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by)
         VALUES (1, 102, 202, 2, '18:00', NULL, 1)`
      )
      .run();

    const res = await putPin(env, 103, { segmentId: 203, day: 2, time: "23:59" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pin: PinDto };
    expect(body.pin).toMatchObject({ matchId: 103, segmentId: 203, day: 2, time: "23:59" });
    expect(pinCount(sqlite)).toBe(2);

    const preview = await call(env, "/api/admin/seasons/1/schedule/preview", {
      method: "POST",
      body: JSON.stringify({ segmentIds: [203] }),
    });
    expect(preview.status).toBe(200);
  });

  it("override 只有标记没有时刻：仍按已改期拒绝，避免写出求解器会丢的钉子", async () => {
    const { env, sqlite } = pinsEnv();
    sqlite.prepare("UPDATE match SET kickoff_time = NULL WHERE id = 106").run();

    const res = await putPin(env, 106, { segmentId: 201, day: 2, time: "23:59" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe(
      "该场次已越窗改期，先取消改期再钉住"
    );
    expect(pinCount(sqlite)).toBe(0);
  });

  it("无双方球队的固定场也算容量：PUT 与 preview 同口径", async () => {
    const { env, sqlite } = pinsEnv();
    // 110 有轮次映射和真实时刻，但没定双方球队：求解器不会让它让位，固定占住 23:59 这一档。
    sqlite
      .prepare(
        `INSERT INTO match
           (id, stage_id, round, slot, home_entry_id, away_entry_id, status,
            kickoff_week, kickoff_day, kickoff_time, kickoff_override, kickoff_reason)
         VALUES (110, 131, 1, 5, NULL, NULL, 'pending', 1, 7, '23:59', 0, NULL)`
      )
      .run();

    const res = await putPin(env, 101, { segmentId: 201, day: 7, time: "23:59" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string; conflicts: ConflictDto[] };
    expect(body.message).toBe("钉子冲突");
    expect(body.conflicts).toEqual([
      {
        aMatchId: 101,
        bMatchId: null,
        segmentId: 201,
        day: 7,
        time: "23:59",
        reason: "capacity",
        message: "第 7 天 23:59 档超出容量 2/1",
      },
    ]);
    expect(pinCount(sqlite)).toBe(0);

    // 同一颗钉子直接落库后，preview 也必须回 409：写入校验和求解校验口径一致。
    sqlite
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by)
         VALUES (1, 101, 201, 7, '23:59', NULL, 1)`
      )
      .run();
    const preview = await call(env, "/api/admin/seasons/1/schedule/preview", {
      method: "POST",
      body: JSON.stringify({ segmentIds: [201] }),
    });
    expect(preview.status).toBe(409);
    const previewBody = (await preview.json()) as { message: string; conflicts: ConflictDto[] };
    expect(previewBody.message).toBe("钉子冲突");
    expect(previewBody.conflicts).toEqual([
      {
        aMatchId: 101,
        bMatchId: null,
        segmentId: 201,
        day: 7,
        time: "23:59",
        reason: "capacity",
        message: "第 7 天 23:59 档超出容量 2/1",
      },
    ]);
  });

  it("无关的旧钉子债务不挡别的场次：PUT 只校验涉及本场的冲突", async () => {
    const { env, sqlite } = pinsEnv();
    // 101 和 108 都钉在 cap 1 的 7 天 23:59，形成一笔与 109 无关的容量债。
    sqlite
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by)
         VALUES (1, 101, 201, 7, '23:59', NULL, 1), (1, 108, 201, 7, '23:59', NULL, 1)`
      )
      .run();
    expect(pinCount(sqlite)).toBe(2);

    const res = await putPin(env, 109, { segmentId: 201, day: 2, time: "18:00" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pin: PinDto };
    expect(body.pin).toMatchObject({ matchId: 109, segmentId: 201, day: 2, time: "18:00" });
    expect(pinCount(sqlite)).toBe(3);

    // 把 101 挪到 7 天 18:00（cap 2，且与 108 不共队），旧债解除，仍是 200。
    const moved = await putPin(env, 101, { segmentId: 201, day: 7, time: "18:00" });
    expect(moved.status).toBe(200);
    const movedBody = (await moved.json()) as { pin: PinDto };
    expect(movedBody.pin).toMatchObject({ matchId: 101, segmentId: 201, day: 7, time: "18:00" });
    expect(pinCount(sqlite)).toBe(3);

    const rows = sqlite
      .prepare("SELECT match_id, day, time FROM schedule_pin ORDER BY match_id")
      .all() as { match_id: number; day: number; time: string }[];
    expect(rows).toEqual([
      { match_id: 101, day: 7, time: "18:00" },
      { match_id: 108, day: 7, time: "23:59" },
      { match_id: 109, day: 2, time: "18:00" },
    ]);
  });

  it("末轮同开：原始池里有、折叠后没有的档位 409 pool；折叠档位 200", async () => {
    const { env, sqlite } = pinsEnv();
    const offFold = await putPin(env, 103, { segmentId: 203, day: 2, time: "18:00" });
    expect(offFold.status).toBe(409);
    const body = (await offFold.json()) as { message: string; conflicts: ConflictDto[] };
    expect(body.message).toBe("钉子冲突");
    expect(body.conflicts).toEqual([
      {
        aMatchId: 103,
        bMatchId: null,
        segmentId: 203,
        day: 2,
        time: "18:00",
        reason: "pool",
        message: "钉子时刻不在该段有效档位（末轮需同开）",
      },
    ]);
    expect(pinCount(sqlite)).toBe(0);

    const folded = await putPin(env, 103, { segmentId: 203, day: 2, time: "23:59" });
    expect(folded.status).toBe(200);
    expect(pinCount(sqlite)).toBe(1);
  });

  it("请求体严格校验：非法字段一律 400，不写库也不留审计", async () => {
    const { env, sqlite } = pinsEnv();
    const badBodies: unknown[] = [
      { segmentId: 0, day: 2, time: "18:00" },
      { segmentId: "201", day: 2, time: "18:00" },
      { segmentId: 1.5, day: 2, time: "18:00" },
      { segmentId: 201, day: 99, time: "18:00" },
      { segmentId: 201, day: 0, time: "18:00" },
      { segmentId: 201, day: 2.5, time: "18:00" },
      { segmentId: 201, day: 2, time: "9:00" },
      { segmentId: 201, day: 2, time: "24:00" },
      { segmentId: 201, day: 2, time: "18:60" },
      { segmentId: 201, day: 2, time: "18:00", note: "x".repeat(201) },
      { segmentId: 201, day: 2, time: "18:00", note: 42 },
    ];
    for (const body of badBodies) {
      const res = await putPin(env, 101, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(pinCount(sqlite)).toBe(0);
    expect(auditRows(sqlite, "schedule_pin_set")).toHaveLength(0);
  });

  it("取消不存在的钉子回 404；赛季不存在时列表回 404", async () => {
    const { env, sqlite } = pinsEnv();
    const res = await deletePin(env, 9999);
    expect(res.status).toBe(404);
    expect(auditRows(sqlite, "schedule_pin_clear")).toHaveLength(0);

    const missingSeason = await call(env, "/api/admin/seasons/999/schedule/pins");
    expect(missingSeason.status).toBe(404);
  });

  it("坏请求体：非 JSON / 数组 / null / 空 body 都回 400", async () => {
    const { env, sqlite } = pinsEnv();
    const path = "/api/admin/seasons/1/schedule/pins/101";
    const cases: Array<[string, string]> = [
      ["malformed", "{not json"],
      ["array", "[]"],
      ["null", "null"],
      ["empty", ""],
    ];
    for (const [label, body] of cases) {
      const res = await call(env, path, { method: "PUT", body });
      expect(res.status, label).toBe(400);
    }
    expect(pinCount(sqlite)).toBe(0);
  });

  it("边界值：day 7 / 200 字备注 / 23:59 可写，day 8 / 201 字 / 24:00 拒绝", async () => {
    const { env, sqlite } = pinsEnv();
    const day7 = await putPin(env, 101, { segmentId: 201, day: 7, time: "18:00", note: "x".repeat(200) });
    expect(day7.status).toBe(200);

    const lastMinute = await putPin(env, 101, { segmentId: 201, day: 2, time: "23:59", note: null });
    expect(lastMinute.status).toBe(200);

    const day8 = await putPin(env, 101, { segmentId: 201, day: 8, time: "18:00" });
    expect(day8.status).toBe(400);
    expect(((await day8.json()) as { message: string }).message).toBe("day 要是 1–7 的整数");

    const midnight = await putPin(env, 101, { segmentId: 201, day: 2, time: "24:00" });
    expect(midnight.status).toBe(400);
    expect(((await midnight.json()) as { message: string }).message).toBe("time 要是 HH:MM 格式");

    const longNote = await putPin(env, 101, { segmentId: 201, day: 2, time: "23:59", note: "x".repeat(201) });
    expect(longNote.status).toBe(400);
    expect(((await longNote.json()) as { message: string }).message).toContain("200 字");

    expect(
      sqlite.prepare("SELECT day, time, note FROM schedule_pin WHERE match_id = 101").all()
    ).toEqual([{ day: 2, time: "23:59", note: null }]);
  });

  it("PUT → DELETE → 再 DELETE：第二次 404，列表为空且只有一条 clear 审计", async () => {
    const { env, sqlite } = pinsEnv();
    expect((await putPin(env, 101, { segmentId: 201, day: 2, time: "18:00" })).status).toBe(200);
    expect((await deletePin(env, 101)).status).toBe(200);

    expect((await deletePin(env, 101)).status).toBe(404);
    expect(await getSchedulePins(env)).toEqual([]);
    expect(auditRows(sqlite, "schedule_pin_clear")).toHaveLength(1);
  });

  it("库层兜底：day/time 越界被 0045 的 CHECK 拒绝", () => {
    const { sqlite } = pinsEnv();
    const insert = sqlite.prepare(
      `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time)
       VALUES (1, 101, 201, ?, ?)`
    );
    expect(() => insert.run(8, "18:00")).toThrow(/CHECK/);
    expect(() => insert.run(0, "18:00")).toThrow(/CHECK/);
    expect(() => insert.run(2, "24:00")).toThrow(/CHECK/);
    expect(() => insert.run(2, "18:60")).toThrow(/CHECK/);
    expect(() => insert.run(2, "9:00")).toThrow(/CHECK/);
    expect(pinCount(sqlite)).toBe(0);
  });
});
