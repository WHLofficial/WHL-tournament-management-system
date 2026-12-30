// 走势图 carry 链解析 / 跨阶段合成 helper 单测。
// 钉住：只有有效 carry（multiplier>0）、取人来源与 carry 源一致且区间可推导时才拼接；
// 其余情况一律保持阶段内走势；合成不修改缓存/原始点对象。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  readStageRankTrends,
  readStageStandings,
  readStageTrendWithLineage,
  resolveStageTrendChain,
  type TrendStageRow,
} from "../worker/lib/standings";
import type { StandingTrendPointDTO } from "../shared/types";
import { applyMigrations, createTestD1 } from "./d1";

const TID = 9;

type PointSeed = { entryId: number; stageRound: number; displayRound: number | null; rank: number };

/** 快照种子（entry, stageRound, displayRound, rank）；displayRound 由 stage_round_window 映射决定 */
function point(
  entryId: number,
  stageRound: number,
  displayRound: number | null,
  rank: number
): PointSeed {
  return { entryId, stageRound, displayRound, rank };
}

/** 预期走势点：与 freshEnv 写入的快照字段一一对应（localRank 是偏移前的 pts/goalDiff 口径） */
function trendPoint(
  stageRound: number,
  displayRound: number | null,
  rank: number,
  localRank = rank
): StandingTrendPointDTO {
  return {
    round: stageRound,
    displayRound,
    rank,
    played: stageRound,
    pts: localRank * 3,
    goalDiff: localRank,
  };
}

function insertSnapshot(sqlite: DatabaseSync, stageId: number, p: PointSeed): void {
  sqlite
    .prepare(
      `INSERT INTO standing_rank_snapshot
       (tournament_id, stage_id, group_key, stage_round, entry_id, team_id, rank, played, won, drawn, lost, goals_for, goals_against, pts, points_deducted)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, ?, 0)`
    )
    .run(
      TID,
      stageId,
      p.stageRound,
      p.entryId,
      p.entryId - 191,
      p.rank,
      p.stageRound,
      p.rank,
      p.rank,
      p.rank * 3
    );
}

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .run(1, "超管", "", "x", "superadmin", 0, 0);
  const iso = "2026-02-01T00:00:00Z";
  for (let i = 0; i < 8; i++) {
    sqlite
      .prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (?, 1, ?, ?)")
      .run(10 + i, `队${i + 1}`, iso);
  }
  sqlite
    .prepare(
      "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, ?, 'running', 1, ?)"
    )
    .run(TID, "次级联赛", "group_knockout", iso);

  const st = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, ?, ?, ?, ?, ?)"
  );
  st.run(20, TID, "round_robin", 1, "预赛", "{}");
  st.run(
    21,
    TID,
    "round_robin",
    2,
    "冲刺组",
    JSON.stringify({
      source: { from: 1, to: 4, fromStage: 20 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    })
  );
  st.run(
    22,
    TID,
    "round_robin",
    3,
    "挑战组",
    JSON.stringify({
      source: { from: 5, to: 8, fromStage: 20 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    })
  );

  const entry = sqlite.prepare(
    "INSERT INTO entry (id, tournament_id, team_id, seed, group_id) VALUES (?, ?, ?, ?, ?)"
  );
  for (let i = 0; i < 8; i++) entry.run(201 + i, TID, 10 + i, i + 1, null);

  const standing = sqlite.prepare(
    "INSERT INTO standing (stage_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (let i = 0; i < 8; i++) standing.run(20, 201 + i, 2, 1, 0, 1, i * 3, i, 0);
  for (let i = 0; i < 4; i++) standing.run(21, 201 + i, 1, 1, 0, 0, 3, 1, 0);
  for (let i = 0; i < 4; i++) standing.run(22, 205 + i, 1, 0, 0, 1, 0, 0, 1);

  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S1', 20)").run();
  const rw = sqlite.prepare(
    "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const srw = sqlite.prepare(
    "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, ?, ?, ?)"
  );
  const addWindow = (id: number, stageId: number, stageRound: number, displayRound: number) => {
    rw.run(id, 1, TID, "league", id, null, 1, 1, 1);
    srw.run(stageId, stageRound, 0, id, displayRound);
  };
  addWindow(1, 20, 1, 1);
  addWindow(2, 20, 2, 2);
  addWindow(15, 21, 1, 15);
  addWindow(16, 22, 1, 16);

  // stage20 两轮名次 1..8（第二轮轮转：entry201→2、entry205→6）
  for (let i = 0; i < 8; i++) {
    insertSnapshot(sqlite, 20, point(201 + i, 1, 1, i + 1));
    insertSnapshot(sqlite, 20, point(201 + i, 2, 2, ((i + 1) % 8) + 1));
  }
  // stage21 第 1 轮 displayRound 15，名次 1..4；stage22 无快照（按需在测试里插入）
  for (let i = 0; i < 4; i++) {
    insertSnapshot(sqlite, 21, point(201 + i, 1, 15, i + 1));
  }

  return { sqlite, db: createTestD1(sqlite) };
}

function setStageConfig(sqlite: DatabaseSync, stageId: number, config: unknown): void {
  sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = ?").run(JSON.stringify(config), stageId);
}

function stageRow(
  id: number,
  sort_order: number,
  config: unknown = {},
  kind = "round_robin"
): TrendStageRow {
  return {
    id,
    kind,
    name: null,
    sort_order,
    config_json: config == null ? null : JSON.stringify(config),
  };
}

function baseStages(): TrendStageRow[] {
  return [
    stageRow(20, 1),
    stageRow(21, 2, {
      source: { from: 1, to: 4, fromStage: 20 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    }),
    stageRow(22, 3, {
      source: { from: 5, to: 8, fromStage: 20 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    }),
  ];
}

function withConfig(stages: TrendStageRow[], id: number, config: unknown): TrendStageRow[] {
  return stages.map((s) =>
    s.id === id ? { ...s, config_json: config == null ? null : JSON.stringify(config) } : s
  );
}

function withStage(
  stages: TrendStageRow[],
  id: number,
  patch: Partial<TrendStageRow>
): TrendStageRow[] {
  return stages.map((s) => (s.id === id ? { ...s, ...patch } : s));
}

function multiLevelStages(): TrendStageRow[] {
  return [
    ...baseStages(),
    stageRow(23, 4, {
      source: { from: 3, to: 4, fromStage: 21 },
      carry: { mode: "record", multiplier: 1, fromStage: 21 },
    }),
  ];
}

describe("resolveStageTrendChain", () => {
  it("stage20 无 carry（根阶段）→ null", () => {
    expect(resolveStageTrendChain(baseStages(), 20)).toBeNull();
  });

  it("有效 carry 链返回 root→target 与各段偏移", () => {
    const stages = baseStages();
    expect(resolveStageTrendChain(stages, 21)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 21, offset: 0 },
    ]);
    expect(resolveStageTrendChain(stages, 22)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 22, offset: 4 },
    ]);
  });

  it("carry mode=points 且 multiplier=1 同样有效", () => {
    const stages = withConfig(baseStages(), 21, {
      source: { from: 1, to: 4, fromStage: 20 },
      carry: { mode: "points", multiplier: 1, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 21)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 21, offset: 0 },
    ]);
  });

  it("carry multiplier=0 视为不带入 → null", () => {
    const stages = withConfig(baseStages(), 21, {
      source: { from: 1, to: 4, fromStage: 20 },
      carry: { mode: "record", multiplier: 0, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 21)).toBeNull();
  });

  it("carry 缺 fromStage → 取紧邻的前一个 round_robin 阶段", () => {
    const stages = withConfig(baseStages(), 21, {
      source: { from: 1, to: 4 },
      carry: { mode: "record", multiplier: 1 },
    });
    expect(resolveStageTrendChain(stages, 21)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 21, offset: 0 },
    ]);
  });

  it("source 缺省 → 继承全部（from=1）", () => {
    const stages = withConfig(baseStages(), 21, {
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 21)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 21, offset: 0 },
    ]);
  });

  it("旧 source.take:4 → from=1", () => {
    const stages = withConfig(baseStages(), 21, {
      source: { take: 4, fromStage: 20 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 21)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 21, offset: 0 },
    ]);
  });

  it("source.entries / source.cross 字段存在（即使为空）→ null", () => {
    const base = baseStages();
    for (const source of [
      { entries: [], fromStage: 20 },
      { cross: {}, fromStage: 20 },
      { entries: [], from: 1, to: 4, fromStage: 20 },
    ]) {
      const stages = withConfig(base, 21, {
        source,
        carry: { mode: "record", multiplier: 1, fromStage: 20 },
      });
      expect(resolveStageTrendChain(stages, 21)).toBeNull();
    }
  });

  it("source 为非对象数组/原始值 → null", () => {
    const base = baseStages();
    for (const source of [[], [20], "20", 20, true]) {
      const stages = withConfig(base, 21, {
        source,
        carry: { mode: "record", multiplier: 1, fromStage: 20 },
      });
      expect(resolveStageTrendChain(stages, 21)).toBeNull();
    }
  });

  it("source fromStage 与 carry 源不一致 → null", () => {
    const stages = withConfig(baseStages(), 22, {
      source: { from: 1, to: 4, fromStage: 21 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 22)).toBeNull();
  });

  it("source fromStage 指向更晚或不存在的阶段 → null", () => {
    const base = baseStages();
    for (const fromStage of [22, 99, "abc"]) {
      const stages = withConfig(base, 21, {
        source: { from: 1, to: 4, fromStage },
        carry: { mode: "record", multiplier: 1, fromStage: 20 },
      });
      expect(resolveStageTrendChain(stages, 21)).toBeNull();
    }
  });

  it("目标阶段 kind=group → null", () => {
    const stages = withStage(baseStages(), 21, { kind: "group" });
    expect(resolveStageTrendChain(stages, 21)).toBeNull();
  });

  it("前一阶段是 group 而 carry 源是更早的 round_robin → 来源不一致 null", () => {
    const stages = [
      stageRow(19, 1),
      stageRow(20, 2, {}, "group"),
      stageRow(21, 3, {
        carry: { mode: "record", multiplier: 1, fromStage: 19 },
      }),
    ];
    expect(resolveStageTrendChain(stages, 21)).toBeNull();
  });

  it("无 carry 但 source 指向阶段 20 → 不拼接（null）", () => {
    const stages = withConfig(baseStages(), 21, {
      source: { from: 1, to: 4, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 21)).toBeNull();
  });

  it("非法 from/to/take 区间 → null", () => {
    const base = baseStages();
    for (const source of [
      { from: 0, to: 4, fromStage: 20 },
      { from: 4, to: 3, fromStage: 20 },
      { from: 1, fromStage: 20 },
      { to: 4, fromStage: 20 },
      { from: 1.5, to: 4, fromStage: 20 },
      { from: 1, to: "x", fromStage: 20 },
      { take: 0, fromStage: 20 },
      { take: 2.5, fromStage: 20 },
    ]) {
      const stages = withConfig(base, 21, {
        source,
        carry: { mode: "record", multiplier: 1, fromStage: 20 },
      });
      expect(resolveStageTrendChain(stages, 21)).toBeNull();
    }
  });

  it("多级链逐级累加 offset：20 → 21 → 23", () => {
    expect(resolveStageTrendChain(multiLevelStages(), 23)).toEqual([
      { stageId: 20, offset: 0 },
      { stageId: 21, offset: 0 },
      { stageId: 23, offset: 2 },
    ]);
  });

  it("上游链非法（stage21 source 不一致）→ stage21 与 stage23 都 null", () => {
    const stages = withConfig(multiLevelStages(), 21, {
      source: { from: 1, to: 4, fromStage: 22 },
      carry: { mode: "record", multiplier: 1, fromStage: 20 },
    });
    expect(resolveStageTrendChain(stages, 21)).toBeNull();
    expect(resolveStageTrendChain(stages, 23)).toBeNull();
  });

  it("上游 stage21 有 multiplier>0 但 fromStage 不存在 → stage21 与 stage23 都 null（不能把 stage21 当根）", () => {
    const stages = withConfig(multiLevelStages(), 21, {
      source: { from: 1, to: 4, fromStage: 20 },
      carry: { mode: "record", multiplier: 1, fromStage: 99 },
    });
    expect(resolveStageTrendChain(stages, 21)).toBeNull();
    expect(resolveStageTrendChain(stages, 23)).toBeNull();
  });

  it("环/前向 carry 配置（fromStage = 自己或更晚阶段）→ null", () => {
    for (const fromStage of [21, 22]) {
      const stages = withConfig(baseStages(), 21, {
        source: { from: 1, to: 4, fromStage: 20 },
        carry: { mode: "record", multiplier: 1, fromStage },
      });
      expect(resolveStageTrendChain(stages, 21)).toBeNull();
    }
    for (const fromStage of [21, 22]) {
      const stages = withConfig(baseStages(), 21, {
        source: { from: 1, to: 4, fromStage },
        carry: { mode: "record", multiplier: 1, fromStage: 20 },
      });
      expect(resolveStageTrendChain(stages, 21)).toBeNull();
    }
  });
});

describe("readStageTrendWithLineage", () => {
  it("stage21 entry201：stage20 历史 + 本阶段点按 displayRound 排序，rank 保持，domain=8，overall=true", async () => {
    const { db } = freshEnv();
    const lineage = await readStageTrendWithLineage(db, TID, 21);

    expect(lineage.pointsByEntry.get(201)).toEqual([
      trendPoint(1, 1, 1),
      trendPoint(2, 2, 2),
      trendPoint(1, 15, 1),
    ]);
    expect(lineage.pointsByEntry.get(202)).toEqual([
      trendPoint(1, 1, 2),
      trendPoint(2, 2, 3),
      trendPoint(1, 15, 2),
    ]);
    // 上游独有的 entry 也在并集里（stage21 只有 201–204）
    expect(lineage.pointsByEntry.get(205)).toEqual([
      trendPoint(1, 1, 5),
      trendPoint(2, 2, 6),
    ]);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(true);
  });

  it("stage22 无本阶段快照：返回 stage20 历史，entry205 名次 5,6 保持，domain=8，overall=true", async () => {
    const { db } = freshEnv();
    const lineage = await readStageTrendWithLineage(db, TID, 22);

    expect(lineage.pointsByEntry.get(205)).toEqual([
      trendPoint(1, 1, 5),
      trendPoint(2, 2, 6),
    ]);
    expect(lineage.pointsByEntry.get(206)).toEqual([
      trendPoint(1, 1, 6),
      trendPoint(2, 2, 7),
    ]);
    expect(lineage.pointsByEntry.size).toBe(8);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(true);
  });

  it("stage22 有本阶段快照：local rank1 + 偏移 4 → 总名次 5，displayRound 16 追加在末尾", async () => {
    const { sqlite, db } = freshEnv();
    insertSnapshot(sqlite, 22, point(205, 1, 16, 1));

    const lineage = await readStageTrendWithLineage(db, TID, 22);

    expect(lineage.pointsByEntry.get(205)).toEqual([
      trendPoint(1, 1, 5),
      trendPoint(2, 2, 6),
      trendPoint(1, 16, 5, 1),
    ]);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(true);
  });

  it("stage20 无 carry → 原始阶段内走势，domain=8，overall=false", async () => {
    const { db } = freshEnv();
    const lineage = await readStageTrendWithLineage(db, TID, 20);

    expect(lineage.pointsByEntry.get(201)).toEqual([
      trendPoint(1, 1, 1),
      trendPoint(2, 2, 2),
    ]);
    expect(lineage.pointsByEntry.size).toBe(8);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(false);
  });

  it("无 carry（即使 source 指向 stage20）→ 原始本阶段点不变，domain=4，overall=false", async () => {
    const { sqlite, db } = freshEnv();
    setStageConfig(sqlite, 21, { source: { from: 1, to: 4, fromStage: 20 } });

    const lineage = await readStageTrendWithLineage(db, TID, 21);
    const raw = await readStageRankTrends(db, TID, 21);

    expect(lineage.pointsByEntry).toEqual(raw);
    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
    expect(lineage.pointsByEntry.size).toBe(4);
    expect(lineage.rankDomainMax).toBe(4);
    expect(lineage.rankTrendOverall).toBe(false);
  });

  it("上游点缺 displayRound → 整个目标阶段回退原始本阶段点（domain=4，overall=false）", async () => {
    const { sqlite, db } = freshEnv();
    sqlite
      .prepare("UPDATE stage_round_window SET display_round = NULL WHERE stage_id = 20 AND stage_round = 2")
      .run();

    const lineage = await readStageTrendWithLineage(db, TID, 21);

    expect(lineage.pointsByEntry.size).toBe(4);
    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
    expect(lineage.pointsByEntry.get(204)).toEqual([trendPoint(1, 15, 4)]);
    expect(lineage.rankDomainMax).toBe(4);
    expect(lineage.rankTrendOverall).toBe(false);
  });

  it("目标阶段点缺 displayRound → 回退原始本阶段点（保留 null displayRound）", async () => {
    const { sqlite, db } = freshEnv();
    sqlite
      .prepare("UPDATE stage_round_window SET display_round = NULL WHERE stage_id = 21 AND stage_round = 1")
      .run();

    const lineage = await readStageTrendWithLineage(db, TID, 21);

    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, null, 1)]);
    expect(lineage.pointsByEntry.size).toBe(4);
    expect(lineage.rankDomainMax).toBe(4);
    expect(lineage.rankTrendOverall).toBe(false);
  });

  it("拼接后 displayRound 冲突（stage20 轮 2 也映射成 15）→ 回退原始本阶段点", async () => {
    const { sqlite, db } = freshEnv();
    sqlite
      .prepare("UPDATE stage_round_window SET display_round = 15 WHERE stage_id = 20 AND stage_round = 2")
      .run();

    const lineage = await readStageTrendWithLineage(db, TID, 21);

    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
    expect(lineage.pointsByEntry.size).toBe(4);
    expect(lineage.rankDomainMax).toBe(4);
    expect(lineage.rankTrendOverall).toBe(false);
  });

  it("source entries / cross / 来源不一致 → 回退阶段内", async () => {
    for (const config of [
      { source: { entries: [] }, carry: { mode: "record", multiplier: 1, fromStage: 20 } },
      { source: { cross: {} }, carry: { mode: "record", multiplier: 1, fromStage: 20 } },
      {
        source: { from: 1, to: 4, fromStage: 22 },
        carry: { mode: "record", multiplier: 1, fromStage: 20 },
      },
    ]) {
      const { sqlite, db } = freshEnv();
      setStageConfig(sqlite, 21, config);

      const lineage = await readStageTrendWithLineage(db, TID, 21);

      expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
      expect(lineage.pointsByEntry.size).toBe(4);
      expect(lineage.rankDomainMax).toBe(4);
      expect(lineage.rankTrendOverall).toBe(false);
    }
  });

  it("复用请求内缓存：预置 stage20 的 sentinel Promise 时直接使用，不重复读取", async () => {
    const { db } = freshEnv();
    const sentinelPoint: StandingTrendPointDTO = {
      round: 1,
      displayRound: 1,
      rank: 99,
      played: 1,
      pts: 297,
      goalDiff: 99,
    };
    const sentinelMap = new Map<number, StandingTrendPointDTO[]>([[201, [sentinelPoint]]]);
    const sentinelPromise = Promise.resolve(sentinelMap);
    const sentinelCount = Promise.resolve(8);
    const trends = new Map<number, Promise<Map<number, StandingTrendPointDTO[]>>>([
      [20, sentinelPromise],
    ]);
    const counts = new Map<number, Promise<number>>([[20, sentinelCount]]);

    const lineage = await readStageTrendWithLineage(db, TID, 21, { trends, counts });

    expect(trends.get(20)).toBe(sentinelPromise);
    expect(counts.get(20)).toBe(sentinelCount);
    expect(trends.has(21)).toBe(true);
    expect(counts.has(21)).toBe(true);
    expect(lineage.pointsByEntry.get(201)).toEqual([
      { ...sentinelPoint, rank: 99 },
      trendPoint(1, 15, 1),
    ]);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(true);
    // 原始 sentinel 点对象未被改写
    expect(sentinelMap.get(201)).toEqual([sentinelPoint]);
    expect(sentinelMap.get(201)![0]).toBe(sentinelPoint);
  });

  it("并发 Promise.all 共享缓存：stage21 与 stage22 看到一致的根阶段数据，缓存不重复查询", async () => {
    const { db } = freshEnv();
    const sentinelPoint201: StandingTrendPointDTO = {
      round: 1,
      displayRound: 1,
      rank: 99,
      played: 1,
      pts: 297,
      goalDiff: 99,
    };
    const sentinelPoint205: StandingTrendPointDTO = {
      round: 1,
      displayRound: 1,
      rank: 88,
      played: 1,
      pts: 264,
      goalDiff: 88,
    };
    const sentinelMap = new Map<number, StandingTrendPointDTO[]>([
      [201, [sentinelPoint201]],
      [205, [sentinelPoint205]],
    ]);
    const sentinelPromise = Promise.resolve(sentinelMap);
    const sentinelCount = Promise.resolve(8);
    const trends = new Map<number, Promise<Map<number, StandingTrendPointDTO[]>>>([
      [20, sentinelPromise],
    ]);
    const counts = new Map<number, Promise<number>>([[20, sentinelCount]]);

    const [l20, l21, l22] = await Promise.all([
      readStageTrendWithLineage(db, TID, 20, { trends, counts }),
      readStageTrendWithLineage(db, TID, 21, { trends, counts }),
      readStageTrendWithLineage(db, TID, 22, { trends, counts }),
    ]);

    expect(trends.get(20)).toBe(sentinelPromise);
    expect(counts.get(20)).toBe(sentinelCount);
    expect(trends.size).toBe(3);
    expect(counts.size).toBe(3);
    // stage20 自身无链 → 原样返回 sentinel（fallback）
    expect(l20.pointsByEntry.get(201)).toEqual([sentinelPoint201]);
    expect(l20.rankDomainMax).toBe(8);
    expect(l20.rankTrendOverall).toBe(false);
    // stage21 / stage22 都从同一缓存看到 entry205 的根阶段点
    expect(l21.pointsByEntry.get(205)).toEqual([{ ...sentinelPoint205, rank: 88 }]);
    expect(l22.pointsByEntry.get(205)).toEqual([{ ...sentinelPoint205, rank: 88 }]);
    expect(l21.pointsByEntry.get(205)).toEqual(l22.pointsByEntry.get(205));
    expect(l21.pointsByEntry.get(201)).toEqual([
      { ...sentinelPoint201, rank: 99 },
      trendPoint(1, 15, 1),
    ]);
    // 缓存里的原始点未被改写
    expect(sentinelPoint205.rank).toBe(88);
    expect(sentinelMap.get(205)![0]).toBe(sentinelPoint205);
  });

  it("回退不修改缓存的 sentinel 点对象（deep-compare before/after）", async () => {
    const { db } = freshEnv();
    const sentinelPoint: StandingTrendPointDTO = {
      round: 1,
      displayRound: 15,
      rank: 99,
      played: 1,
      pts: 297,
      goalDiff: 99,
    };
    const sentinelMap = new Map<number, StandingTrendPointDTO[]>([[201, [sentinelPoint]]]);
    const before = structuredClone([...sentinelMap.entries()]);
    const trends = new Map<number, Promise<Map<number, StandingTrendPointDTO[]>>>([
      [20, Promise.resolve(sentinelMap)],
    ]);
    const counts = new Map<number, Promise<number>>([[20, Promise.resolve(8)]]);

    const lineage = await readStageTrendWithLineage(db, TID, 21, { trends, counts });

    // stage20 sentinel display15 与 stage21 display15 冲突 → 回退原始 stage21
    expect(lineage.rankTrendOverall).toBe(false);
    expect(lineage.rankDomainMax).toBe(4);
    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
    expect(lineage.pointsByEntry.size).toBe(4);
    expect([...sentinelMap.entries()]).toEqual(before);
    expect(sentinelMap.get(201)![0]).toBe(sentinelPoint);
    expect(sentinelPoint).toEqual({
      round: 1,
      displayRound: 15,
      rank: 99,
      played: 1,
      pts: 297,
      goalDiff: 99,
    });
  });

  it("多级链 stage23 offset=2：目标 rank1 → 总名次 3，stage20 上游 entry203 rank3 保持", async () => {
    const { sqlite, db } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(
        23,
        TID,
        "round_robin",
        4,
        "总决赛",
        JSON.stringify({
          source: { from: 3, to: 4, fromStage: 21 },
          carry: { mode: "record", multiplier: 1, fromStage: 21 },
        })
      );
    const standing = sqlite.prepare(
      "INSERT INTO standing (stage_id, entry_id, played, won, drawn, lost, pts, gf, ga) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    standing.run(23, 203, 1, 1, 0, 0, 3, 1, 0);
    standing.run(23, 204, 1, 0, 0, 1, 0, 0, 1);
    sqlite
      .prepare(
        "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(17, 1, TID, "league", 17, null, 1, 1, 1);
    sqlite
      .prepare(
        "INSERT INTO stage_round_window (stage_id, stage_round, leg, window_id, display_round) VALUES (?, ?, ?, ?, ?)"
      )
      .run(23, 1, 0, 17, 17);
    insertSnapshot(sqlite, 23, point(203, 1, 17, 1));

    const lineage = await readStageTrendWithLineage(db, TID, 23);

    expect(lineage.pointsByEntry.get(203)).toEqual([
      trendPoint(1, 1, 3),
      trendPoint(2, 2, 4),
      trendPoint(1, 15, 3),
      trendPoint(1, 17, 3, 1),
    ]);
    expect(lineage.pointsByEntry.get(204)).toEqual([
      trendPoint(1, 1, 4),
      trendPoint(2, 2, 5),
      trendPoint(1, 15, 4),
    ]);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(true);
  });

  it("链有效但上游无快照：仍返回本阶段点并保持 overall=true、domain=根域", async () => {
    const { sqlite, db } = freshEnv();
    sqlite.prepare("DELETE FROM standing_rank_snapshot WHERE stage_id = 20").run();

    const lineage = await readStageTrendWithLineage(db, TID, 21);

    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
    expect(lineage.pointsByEntry.size).toBe(4);
    expect(lineage.rankDomainMax).toBe(8);
    expect(lineage.rankTrendOverall).toBe(true);
  });

  it("opts.stages 可注入阶段列表（不读库内阶段配置）", async () => {
    const { db } = freshEnv();
    const stages = withConfig(baseStages(), 21, { source: { from: 1, to: 4, fromStage: 20 } });

    const lineage = await readStageTrendWithLineage(db, TID, 21, { stages });

    expect(lineage.rankTrendOverall).toBe(false);
    expect(lineage.pointsByEntry.get(201)).toEqual([trendPoint(1, 15, 1)]);
    expect(lineage.rankDomainMax).toBe(4);
  });

  it("无积分榜行且无快照的阶段：domain 省略（undefined），overall=false", async () => {
    const { sqlite, db } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(24, TID, "round_robin", 5, "空阶段", "{}");

    const lineage = await readStageTrendWithLineage(db, TID, 24);

    expect(lineage.pointsByEntry.size).toBe(0);
    expect(lineage.rankDomainMax).toBeUndefined();
    expect(lineage.rankTrendOverall).toBe(false);
  });
});

describe("readStageStandings 跨阶段走势接线", () => {
  it("stage21/stage22 榜行走势接入 stage20 历史，rankDomainMax=8、rankTrendOverall=true；stage20 保持阶段内", async () => {
    const { db } = freshEnv();
    const boards = await readStageStandings(db, TID);
    const board = (id: number) => {
      const found = boards.find((b) => b.stageId === id);
      if (!found) throw new Error(`stage ${id} 不在积分榜中`);
      return found;
    };
    const row = (stageId: number, entryId: number) => {
      const found = board(stageId).groups[0].rows.find((r) => r.entryId === entryId);
      if (!found) throw new Error(`entry ${entryId} 不在 stage ${stageId} 榜中`);
      return found;
    };

    // stage20：无 carry → 阶段内走势，domain=阶段行数 8，overall=false
    expect(board(20).groups[0].rankDomainMax).toBe(8);
    expect(board(20).groups[0].rankTrendOverall).toBe(false);
    expect(row(20, 201).rankTrend).toEqual([trendPoint(1, 1, 1), trendPoint(2, 2, 2)]);

    // stage21：stage20 历史 + 本阶段点，domain=根阶段规模 8，overall=true
    expect(board(21).groups[0].rankDomainMax).toBe(8);
    expect(board(21).groups[0].rankTrendOverall).toBe(true);
    expect(row(21, 201).rankTrend).toEqual([
      trendPoint(1, 1, 1),
      trendPoint(2, 2, 2),
      trendPoint(1, 15, 1),
    ]);
    expect(row(21, 204).rankTrend).toEqual([
      trendPoint(1, 1, 4),
      trendPoint(2, 2, 5),
      trendPoint(1, 15, 4),
    ]);
  });

  it("stage22 无本阶段快照仍出 stage20 历史（名次 5..8）；有快照时本阶段名次按 +4 映射", async () => {
    const { sqlite, db } = freshEnv();
    insertSnapshot(sqlite, 22, point(205, 1, 16, 1)); // 组内第 1 → 总名次 5
    const boards = await readStageStandings(db, TID);
    const stage22 = boards.find((b) => b.stageId === 22);
    if (!stage22) throw new Error("stage 22 不在积分榜中");
    expect(stage22.groups[0].rankDomainMax).toBe(8);
    expect(stage22.groups[0].rankTrendOverall).toBe(true);
    const row = (entryId: number) => {
      const found = stage22.groups[0].rows.find((r) => r.entryId === entryId);
      if (!found) throw new Error(`entry ${entryId} 不在 stage 22 榜中`);
      return found;
    };

    // 无本阶段快照：只有 stage20 历史（entry206 名次 6、7）
    expect(row(206).rankTrend).toEqual([trendPoint(1, 1, 6), trendPoint(2, 2, 7)]);
    // 有本阶段快照：stage20 历史 + 偏移 4 后的本阶段点
    expect(row(205).rankTrend).toEqual([
      trendPoint(1, 1, 5),
      trendPoint(2, 2, 6),
      trendPoint(1, 16, 5, 1),
    ]);
    expect(row(208).rankTrend).toEqual([trendPoint(1, 1, 8), trendPoint(2, 2, 1)]);
  });
});
