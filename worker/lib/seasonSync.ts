// 赛季跟随 Club：拉 /api/seasons（全部赛季状态）与 /api/seasons/latest（最新赛季及赛事绑定），
// 更新 Tour 历史赛季状态、按 Club 最新赛季建 S<n>、并把名字命中的孤儿赛事收养进来。
//
// 幂等是可重跑的前提：每小时 cron 可能连续失败/重试，任何一步重复执行都不能新增赛季、
// 改绑已归属其他赛季的赛事，或覆盖人工设置过的 weeks。绑定异常只记进 issues，不回滚赛季。
import type { CompetitionType, SeasonStatus } from "../../shared/types";

export type ClubSeasonStatus = SeasonStatus;
export type ClubSeasonSummary = { season: number; status: ClubSeasonStatus };
export type ClubSeasonLatest = {
  season: { season: number; status: ClubSeasonStatus } | null;
  tournaments: Array<{ id: number; tournamentId: number; competitionType: string | null }>;
};
export type ClubSeasonPayload = { all: ClubSeasonSummary[]; latest: ClubSeasonLatest };
export type SeasonSyncResult = {
  skipped?: "no-club" | "no-club-season" | "settled-without-tour-season";
  createdSeason?: number;
  updatedSeasons: number;
  adoptedTournamentIds: number[];
  issues: string[];
};

/** 无人值守的同步，对方挂住必须变成一条可观察的失败分支 */
const FETCH_TIMEOUT_MS = 10_000;
/** 没有历史 Tour 赛季可参照时的新赛季周数（与 0031 迁移的存量口径一致） */
const DEFAULT_WEEKS = 31;

const COMPETITION_TYPES: readonly CompetitionType[] = [
  "league_premier",
  "league_second",
  "champions_cup",
  "super_cup",
  "qualifying",
];

function isSeasonStatus(v: unknown): v is SeasonStatus {
  return v === "preparing" || v === "running" || v === "settled";
}

function isCompetitionType(v: unknown): v is CompetitionType {
  return typeof v === "string" && (COMPETITION_TYPES as readonly string[]).includes(v);
}

/**
 * 按赛事名回填类型，口径与 0049 迁移的 CASE 一致：只看「S<n> | 」之后的后缀，
 * 用 includes 容忍「顶级联赛 常规赛」这类带后辍的名字。认不出返回 null（不写库）。
 */
function competitionTypeFromName(name: string): CompetitionType | null {
  const sep = name.indexOf(" | ");
  const label = sep >= 0 ? name.slice(sep + 3) : name;
  if (label.includes("顶级联赛")) return "league_premier";
  if (label.includes("次级联赛")) return "league_second";
  if (label.includes("冠军杯")) return "champions_cup";
  if (label.includes("超级杯")) return "super_cup";
  if (label.includes("资格赛")) return "qualifying";
  return null;
}

type SeasonsBody = { seasons?: ClubSeasonSummary[] };
type LatestBody = { season?: ClubSeasonLatest["season"]; tournaments?: ClubSeasonLatest["tournaments"] };

/**
 * 并行拉两个公开端点。非 200 或顶层形状坏掉就抛（半截数据当全量用会把状态写坏）；
 * 未配置 CLUB_API_BASE 返回空 payload，由 syncClubSeasonFromApi 标记 no-club。
 */
export async function fetchClubSeasonPayload(env: { CLUB_API_BASE?: string }): Promise<ClubSeasonPayload> {
  const base = (env.CLUB_API_BASE ?? "").trim().replace(/\/+$/, "");
  if (!base) return { all: [], latest: { season: null, tournaments: [] } };

  const get = async (path: string): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`俱乐部平台赛季接口 ${path} 返回 HTTP ${res.status}`);
    return res.json();
  };

  const [allBody, latestBody] = (await Promise.all([
    get("/api/seasons"),
    get("/api/seasons/latest"),
  ])) as [SeasonsBody | null, LatestBody | null];

  if (!Array.isArray(allBody?.seasons) || !latestBody || typeof latestBody !== "object") {
    throw new Error("俱乐部平台赛季接口返回格式异常");
  }
  return {
    all: allBody.seasons,
    latest: {
      season: latestBody.season ?? null,
      tournaments: Array.isArray(latestBody.tournaments) ? latestBody.tournaments : [],
    },
  };
}

/** 按 payload.all 更新全部已有 club_season 的赛季（含历史赛季），返回命中的行数 */
async function syncAllSeasonStatuses(
  db: D1Database,
  all: ClubSeasonSummary[],
  syncedAt: string,
  issues: string[],
): Promise<number> {
  const statements: D1PreparedStatement[] = [];
  for (const entry of all) {
    if (!Number.isInteger(entry?.season) || entry.season <= 0) {
      issues.push(`Club 赛季号无效：${String(entry?.season)}`);
      continue;
    }
    if (!isSeasonStatus(entry.status)) {
      issues.push(`Club 赛季 S${entry.season} 的状态无效：${String(entry.status)}`);
      continue;
    }
    statements.push(
      db
        .prepare("UPDATE season SET status = ?, club_synced_at = ? WHERE club_season = ?")
        .bind(entry.status, syncedAt, entry.season),
    );
  }
  if (statements.length === 0) return 0;
  const results = await db.batch(statements);
  return results.reduce((sum, r) => sum + Number(r.meta.changes ?? 0), 0);
}

export async function syncClubSeason(db: D1Database, payload: ClubSeasonPayload): Promise<SeasonSyncResult> {
  const issues: string[] = [];
  const syncedAt = new Date().toISOString();
  const updatedSeasons = await syncAllSeasonStatuses(db, payload.all ?? [], syncedAt, issues);

  const latestSeason = payload.latest?.season ?? null;
  if (!latestSeason) {
    return { skipped: "no-club-season", updatedSeasons, adoptedTournamentIds: [], issues };
  }

  const seasonNo = latestSeason.season;
  if (!Number.isInteger(seasonNo) || seasonNo <= 0) {
    issues.push(`Club 最新赛季号无效：${String(seasonNo)}`);
    return { skipped: "no-club-season", updatedSeasons, adoptedTournamentIds: [], issues };
  }
  if (!isSeasonStatus(latestSeason.status)) {
    issues.push(`Club 最新赛季 S${seasonNo} 的状态无效：${String(latestSeason.status)}`);
    return { skipped: "no-club-season", updatedSeasons, adoptedTournamentIds: [], issues };
  }

  const name = `S${seasonNo}`;
  // 先按 club_season 找；再按名字找并把绑定补上（迁移前手建的 S10 属于这种）。
  let existing = await db
    .prepare("SELECT id, weeks FROM season WHERE club_season = ?")
    .bind(seasonNo)
    .first<{ id: number; weeks: number }>();
  if (!existing) {
    const byName = await db
      .prepare("SELECT id, weeks FROM season WHERE name = ?")
      .bind(name)
      .first<{ id: number; weeks: number }>();
    if (byName) {
      await db
        .prepare("UPDATE season SET club_season = ? WHERE id = ? AND club_season IS NULL")
        .bind(seasonNo, byName.id)
        .run();
      existing = byName;
    }
  }

  let seasonId: number;
  let createdSeason: number | undefined;
  if (existing) {
    seasonId = existing.id;
    // 只跟状态与同步时间；weeks 是人工资产，不允许被同步覆盖。
    await db
      .prepare("UPDATE season SET status = ?, club_synced_at = ? WHERE id = ?")
      .bind(latestSeason.status, syncedAt, seasonId)
      .run();
  } else if (latestSeason.status === "settled") {
    // Club 已结算但 Tour 从未有过这个赛季：不创建只读空赛季。
    return { skipped: "settled-without-tour-season", updatedSeasons, adoptedTournamentIds: [], issues };
  } else {
    const prev = await db
      .prepare("SELECT weeks FROM season WHERE club_season IS NOT NULL ORDER BY club_season DESC LIMIT 1")
      .first<{ weeks: number }>();
    const weeks = prev?.weeks ?? DEFAULT_WEEKS;
    const inserted = await db
      .prepare("INSERT INTO season (name, weeks, club_season, status, club_synced_at) VALUES (?, ?, ?, ?, ?)")
      .bind(name, weeks, seasonNo, latestSeason.status, syncedAt)
      .run();
    seasonId = Number(inserted.meta.last_row_id);
    createdSeason = seasonNo;
  }

  // 校验 Club 的赛事绑定：tournamentId 必须在本仓存在，competitionType 必须在枚举内。
  // 合法类型按本地赛事 id 记下来，收养时优先采用；非法值只报告，绝不写库。
  const boundTypes = new Map<number, CompetitionType>();
  for (const bind of payload.latest?.tournaments ?? []) {
    if (bind.competitionType !== null && !isCompetitionType(bind.competitionType)) {
      issues.push(`Club 绑定 ${bind.id} 的赛事类型无效：${String(bind.competitionType)}`);
    }
    const tournamentId = Number(bind.tournamentId);
    if (!Number.isInteger(tournamentId) || tournamentId <= 0) {
      issues.push(`Club 绑定 ${bind.id} 的 tournamentId 无效：${String(bind.tournamentId)}`);
      continue;
    }
    const row = await db
      .prepare("SELECT id, name, season_id, competition_type FROM tournament WHERE id = ?")
      .bind(tournamentId)
      .first<{ id: number; name: string; season_id: number | null; competition_type: CompetitionType | null }>();
    if (!row) {
      issues.push(`missing：Club 绑定的 Tour 赛事 ${tournamentId} 不存在`);
      continue;
    }
    if (isCompetitionType(bind.competitionType)) {
      // 绑定与现状不一致只报告、不写库（赛事可能被人手动改过，自动纠正会覆盖人工决策）。
      if (row.season_id !== null && row.season_id !== seasonId) {
        issues.push(
          `wrongSeason：赛事 ${row.id}（${row.name}）属于赛季 ${row.season_id}，Club 绑定到 ${name}（season_id=${seasonId}）`,
        );
      }
      if (row.competition_type !== null && row.competition_type !== bind.competitionType) {
        issues.push(
          `mismatch：赛事 ${row.id}（${row.name}）类型为 ${row.competition_type}，Club 绑定为 ${bind.competitionType}`,
        );
      }
      boundTypes.set(tournamentId, bind.competitionType);
    }
  }

  // 按名字前缀收养孤儿赛事；已属于别的赛季只报告、不改绑，属于本季则保持幂等。
  const adopted: number[] = [];
  const matches = await db
    .prepare("SELECT id, name, season_id FROM tournament WHERE name LIKE ?")
    .bind(`${name} | %`)
    .all<{ id: number; name: string; season_id: number | null }>();
  for (const t of matches.results ?? []) {
    if (t.season_id === seasonId) continue;
    if (t.season_id !== null) {
      issues.push(`赛事 ${t.id}（${t.name}）已属于赛季 ${t.season_id}，未改绑到 ${name}`);
      continue;
    }
    const type = boundTypes.get(t.id) ?? competitionTypeFromName(t.name);
    const changed = await db
      .prepare(
        "UPDATE tournament SET season_id = ?, competition_type = COALESCE(competition_type, ?) WHERE id = ? AND season_id IS NULL",
      )
      .bind(seasonId, type, t.id)
      .run();
    if (Number(changed.meta.changes) > 0) adopted.push(t.id);
  }

  return { createdSeason, updatedSeasons, adoptedTournamentIds: adopted, issues };
}

/** cron / 管理端入口：无 base 直接 skip（不报错），其余交给 fetch + sync */
export async function syncClubSeasonFromApi(env: {
  DB: D1Database;
  CLUB_API_BASE?: string;
}): Promise<SeasonSyncResult> {
  if (!(env.CLUB_API_BASE ?? "").trim()) {
    return { skipped: "no-club", updatedSeasons: 0, adoptedTournamentIds: [], issues: [] };
  }
  const payload = await fetchClubSeasonPayload(env);
  return syncClubSeason(env.DB, payload);
}
