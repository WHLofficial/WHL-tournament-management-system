// P1：赛季规则读写与影响试算（后端）。
// 规则落在 season_rule 表；GET 总览永远带 'all' 行（库里没存就用内置默认值），
// PUT 全量替换；dryRun 只做「旧规则 vs 新规则」体检对比，不写库。
import { describe, expect, it } from "vitest";
import { call, freshEnv } from "./kickoff-season.fixtures";

type RuleDto = {
  competition: "all" | "top" | "sub" | "cup";
  minGapHours: number;
  softGapHours: number;
  reportGapHours: number;
  consecutiveHomeExempt: boolean;
  lastRoundSimultaneous: boolean;
};

type ImpactCounts = { hard: number; soft: number; report: number };

type ImpactDto = {
  before: ImpactCounts;
  after: ImpactCounts;
  delta: ImpactCounts;
  byCompetition: Array<{
    competition: RuleDto["competition"];
    before: ImpactCounts;
    after: ImpactCounts;
  }>;
};

// R8：36h 下限能消掉 freshEnv 里 40h 的整季硬冲突；helper 只在本文件里用。
const ALL_WITH_MIN_36: RuleDto = {
  competition: "all",
  minGapHours: 36,
  softGapHours: 64,
  reportGapHours: 72,
  consecutiveHomeExempt: true,
  lastRoundSimultaneous: true,
};

const putRules = (
  env: Record<string, unknown>,
  rules: RuleDto[],
  dryRun?: boolean
) =>
  call(env, "/api/admin/seasons/1/schedule/rules", {
    method: "PUT",
    body: JSON.stringify(dryRun === undefined ? { rules } : { rules, dryRun }),
  });

const getRules = async (env: Record<string, unknown>): Promise<RuleDto[]> => {
  const res = await call(env, "/api/admin/seasons/1/schedule");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { rules: RuleDto[] };
  return body.rules;
};

describe("赛季规则：读写与影响试算", () => {
  it("GET rules 总是带 all 默认行", async () => {
    const { env } = freshEnv();
    const res = await call(env, "/api/admin/seasons/1/schedule");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rules: RuleDto[] };
    expect(body.rules[0]).toMatchObject({
      competition: "all",
      minGapHours: 48,
      softGapHours: 64,
      reportGapHours: 72,
      consecutiveHomeExempt: true,
      lastRoundSimultaneous: true,
    });
  });

  it("PUT 缺 all → 400，GET 仍是旧值", async () => {
    const { env } = freshEnv();
    const res = await putRules(env, [
      {
        competition: "top",
        minGapHours: 40,
        softGapHours: 60,
        reportGapHours: 70,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("all");
    expect((await getRules(env)).find((r) => r.competition === "all")?.minGapHours).toBe(48);
  });

  it("PUT dryRun 返回 impact 且不落库", async () => {
    const { env, sqlite } = freshEnv();
    const res = await putRules(env, [ALL_WITH_MIN_36], true);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dryRun?: boolean; impact?: ImpactDto };
    expect(body.dryRun).toBe(true);
    expect(body.impact?.after).toEqual(expect.objectContaining({ hard: expect.any(Number) }));
    expect((await getRules(env))[0].minGapHours).toBe(48);
    // 默认值来自代码兜底，不是表里的初始化行：dryRun 之后表里还是 0 行。
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM season_rule").get()).toEqual({ n: 0 });
  });

  it("PUT 正式写入是全量替换", async () => {
    const { env } = freshEnv();
    // 先写两行，确认第二次 PUT 会把旧的 top 行整行删掉（全量替换，不是逐行 upsert）。
    await putRules(env, [
      ALL_WITH_MIN_36,
      {
        competition: "top",
        minGapHours: 48,
        softGapHours: 64,
        reportGapHours: 72,
        consecutiveHomeExempt: true,
        lastRoundSimultaneous: true,
      },
    ]);
    await putRules(env, [ALL_WITH_MIN_36]);
    const rules = await getRules(env);
    expect(rules).toHaveLength(1);
    expect(rules[0].minGapHours).toBe(36);
  });

  it("PUT minGapHours 0 → 400，规则与表都不变", async () => {
    // R9：DB 是权威（CHECK min_gap_hours > 0 且 soft/report >= min），三档下限是 1，不是 0。
    const { env, sqlite } = freshEnv();
    const res = await putRules(env, [{ ...ALL_WITH_MIN_36, minGapHours: 0 }]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("1..168");
    expect((await getRules(env))[0].minGapHours).toBe(48);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM season_rule").get()).toEqual({ n: 0 });
  });

  it("PUT 空 body / 坏 JSON → 400 而不是 500", async () => {
    const { env } = freshEnv();
    const empty = await call(env, "/api/admin/seasons/1/schedule/rules", {
      method: "PUT",
      body: "",
    });
    expect(empty.status).toBe(400);
    const broken = await call(env, "/api/admin/seasons/1/schedule/rules", {
      method: "PUT",
      body: "{oops",
    });
    expect(broken.status).toBe(400);
  });
});
