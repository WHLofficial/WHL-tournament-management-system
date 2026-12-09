// 赛季级排期钉子（schedule_pin）读写。
//
// 钉子 = 「这场就放在这个段的这一天这一档」，排期器把它当硬约束；窗口归属仍由
// stage_round_window 决定，钉子只改档位，不搬窗口。已公布（locked_at 非空）的段冻结，
// 接口层据此回 409。写/删都与审计同批提交（auditStmt 并入 db.batch），避免脏账。
import { auditStmt } from "./audit";
import type { SeasonData } from "./kickoffSeason";

export type SeasonPin = {
  matchId: number;
  segmentId: number;
  day: number;
  time: string;
  note: string | null;
  createdBy: number | null;
  createdAt: string;
};

export type SeasonPinInput = {
  segmentId: number;
  day: number;
  time: string;
  note?: string | null;
};

export type PinTargetError = { message: string; status: 400 | 404 | 409 };

type PinRow = {
  match_id: number;
  segment_id: number;
  day: number;
  time: string;
  note: string | null;
  created_by: number | null;
  created_at: string;
};

const PIN_COLUMNS = `match_id, segment_id, day, time, note, created_by, created_at`;

function mapPin(row: PinRow): SeasonPin {
  return {
    matchId: row.match_id,
    segmentId: row.segment_id,
    day: row.day,
    time: row.time,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export async function listSeasonPins(db: D1Database, seasonId: number): Promise<SeasonPin[]> {
  const { results } = await db
    .prepare(
      `SELECT ${PIN_COLUMNS}
         FROM schedule_pin
        WHERE season_id = ?
        ORDER BY segment_id, day, time`
    )
    .bind(seasonId)
    .all<PinRow>();
  return results.map(mapPin);
}

/** 写钉子（upsert：一场一季一个钉子，改档即覆盖）；审计同批提交，返回值由输入构建。 */
export async function setSeasonPin(
  db: D1Database,
  seasonId: number,
  matchId: number,
  input: SeasonPinInput,
  createdBy: number | null
): Promise<SeasonPin> {
  // 写入后不再回读：读失败会把已提交的写入变成 500，且同一时刻也拿不到更可信的行。
  const createdAt = new Date().toISOString();
  const note = input.note ?? null;
  await db.batch([
    db
      .prepare(
        `INSERT INTO schedule_pin (season_id, match_id, segment_id, day, time, note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(season_id, match_id) DO UPDATE SET
           segment_id = excluded.segment_id,
           day        = excluded.day,
           time       = excluded.time,
           note       = excluded.note,
           created_by = excluded.created_by,
           created_at = excluded.created_at`
      )
      .bind(seasonId, matchId, input.segmentId, input.day, input.time, note, createdBy, createdAt),
    auditStmt(
      db,
      createdBy,
      "schedule_pin_set",
      seasonId,
      { matchId, segmentId: input.segmentId, day: input.day, time: input.time, note },
      "season"
    ),
  ]);
  return {
    matchId,
    segmentId: input.segmentId,
    day: input.day,
    time: input.time,
    note,
    createdBy,
    createdAt,
  };
}

/** 取消钉子：先读到才删（不存在的返回 false），删除与审计同批。 */
export async function clearSeasonPin(
  db: D1Database,
  seasonId: number,
  matchId: number,
  actorUserId: number | null
): Promise<boolean> {
  const existing = await db
    .prepare("SELECT match_id FROM schedule_pin WHERE season_id = ? AND match_id = ?")
    .bind(seasonId, matchId)
    .first<{ match_id: number }>();
  if (!existing) return false;

  const [deleted] = await db.batch([
    db.prepare("DELETE FROM schedule_pin WHERE season_id = ? AND match_id = ?").bind(seasonId, matchId),
    auditStmt(db, actorUserId, "schedule_pin_clear", seasonId, { matchId }, "season"),
  ]);
  return (deleted?.meta?.changes ?? 0) > 0;
}

/**
 * 写钉子前的目标校验：场次存在、有窗口映射、段未公布、日期在窗口内、时刻在档位池里、
 * 场次可排。返回 null 表示可以写。状态码：目标不存在（场次 / 段 / 段号不符）404，
 * 段已公布 / 场次已开打 / 越窗改期 409，其余参数问题 400。
 */
export function pinTargetError(
  data: SeasonData,
  matchId: number,
  input: SeasonPinInput
): PinTargetError | null {
  const match = data.matches.find((m) => m.id === matchId);
  if (!match) return { message: "场次不存在", status: 404 };
  if (match.segmentId == null) return { message: "该场次没有对应的轮次安排", status: 400 };
  if (match.segmentId !== input.segmentId) return { message: "场次不属于这个轮次安排", status: 404 };

  const segment = data.segments.find((s) => s.id === input.segmentId);
  if (!segment) return { message: "轮次安排不存在", status: 404 };
  if (segment.lockedAt) return { message: "该轮次安排已公布，不能钉住", status: 409 };
  if (input.day < segment.dayStart || input.day > segment.dayEnd) {
    return { message: "钉子日期不在该段窗口内", status: 400 };
  }

  const slots = data.pools.find((p) => p.segmentId === input.segmentId)?.pool[input.day] ?? [];
  if (!slots.some((s) => s.time === input.time)) {
    return { message: "该时刻不在这个段的可开球档位里", status: 400 };
  }

  if (match.homeTeamId == null || match.awayTeamId == null) {
    return { message: "场次没有双方球队", status: 400 };
  }
  if (match.override && match.kickoffTime != null) {
    return { message: "该场次已越窗改期，先取消改期再钉住", status: 409 };
  }
  if (match.status !== "pending") return { message: "场次已开打，不能钉住", status: 409 };
  return null;
}
