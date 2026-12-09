// P1：赛季规则读写与影响试算（后端）。
// 规则落在 season_rule 表；GET 总览永远带 'all' 行（库里没存就用内置默认值），
// PUT 全量替换（同一 batch 写审计 + updated_by）；dryRun 只做「旧规则 vs 新规则」
// 体检对比，不写库。校验以 DB 为权威：间隔 1..336，布尔字段必须是 JSON 布尔。
import { describe, expect, it } from "vitest";
import type { SeasonRule, SeasonRuleImpact } from "../worker/lib/kickoffSeason";
import { call, freshEnv } from "./kickoff-season.fixtures";

type Sqlite = ReturnType<typeof freshEnv>["sqlite"];

type StoredRuleRow = {
  competition: string;
  min_gap_hours: number;
  soft_gap_hours: number;
  report_gap_hours: number;
  consecutive_home_exempt: number;
  last_round_simultaneous: number;
  updated_by: string | null;
};

type AuditRow = {
  actor_user_id: number | null;
  action: string;
  target_type: string | null;
  target_id: number | null;
  detail_json: string | null;
};

// R8：36h 下限能消掉 freshEnv 里 40h 的整季硬冲突；helper 只在本文件里用。
const ALL_WITH_MIN_36: SeasonRule = {
  competition: "all",
  minGapHours: 36,
  softGapHours: 64,
  reportGapHours: 72,
  consecutiveHomeExempt: true,
  lastRoundSimultaneous: true,
};

// 两个布尔都关掉，用来验证存储层的 0/1 与回读的 false。
const TOP_WITH_FLAGS_OFF: SeasonRule = {
  competition: "top",
  minGapHours: 48,
  softGapHours: 64,
  reportGapHours: 72,
  consecutiveHomeExempt: false,
  lastRoundSimultaneous: false,
};

const putBody = (env: Record<string, unknown>, body: unknown) =>
  call(env, "/api/admin/seasons/1/schedule/rules", {
    method: "PUT",
    body: JSON.stringify(body),
  });

const putRules = (env: Record<string, unknown>, rules: SeasonRule[], dryRun?: boolean) =>
  putBody(env, dryRun === undefined ? { rules } : { rules, dryRun });

const getRules = async (env: Record<string, unknown>): Promise<SeasonRule[]> => {
  const res = await call(env, "/api/admin/seasons/1/schedule");
  expect(res.status).toBe(200);
  const body = (await res.json()) as { rules: SeasonRule[] };
  return body.rules;
};

const storedRows = (sqlite: Sqlite): StoredRuleRow[] =>
  sqlite
    .prepare(
      `SELECT competition, min_gap_hours, soft_gap_hours, report_gap_hours,
              consecutive_home_exempt, last_round_simultaneous, updated_by
         FROM season_rule
        ORDER BY competition`
    )
    .all() as StoredRuleRow[];

const rowOf = (r: SeasonRule, updatedBy: string | null = "1"): StoredRuleRow => ({
  competition: r.competition,
  min_gap_hours: r.minGapHours,
  soft_gap_hours: r.softGapHours,
  report_gap_hours: r.reportGapHours,
  consecutive_home_exempt: r.consecutiveHomeExempt ? 1 : 0,
  last_round_simultaneous: r.lastRoundSimultaneous ? 1 : 0,
  updated_by: updatedBy,
});

const audits = (sqlite: Sqlite): AuditRow[] =>
  sqlite
    .prepare(
      `SELECT actor_user_id, action, target_type, target_id, detail_json
         FROM audit_log ORDER BY id`
    )
    .all() as AuditRow[];

const bucketSums = (impact: SeasonRuleImpact) => {
  const zero = () => ({ hard: 0, soft: 0, report: 0 });
  const acc = { before: zero(), after: zero() };
  for (const bucket of impact.byCompetition) {
    for (const key of ["before", "after"] as const) {
      acc[key].hard += bucket[key].hard;
      acc[key].soft += bucket[key].soft;
      acc[key].report += bucket[key].report;
    }
  }
  return acc;
};

describe("赛季规则：读写与影响试算", () => {
  it("GET rules 总是带 all 默认行", async () => {
    const { env } = freshEnv();
    const res = await call(env, "/api/admin/seasons/1/schedule");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rules: SeasonRule[] };
    expect(body.rules[0]).toMatchObject({
      competition: "all",
      minGapHours: 48,
      softGapHours: 64,
      reportGapHours: 72,
      consecutiveHomeExempt: true,
      lastRoundSimultaneous: true,
    });
  });

  it("PUT 缺 all → 400，GET 仍返回默认 all", async () => {
    const { env } = freshEnv();
    const res = await putRules(env, [TOP_WITH_FLAGS_OFF]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("all");
    expect((await getRules(env)).find((r) => r.competition === "all")?.minGapHours).toBe(48);
  });

  it("PUT dryRun 返回 pinned impact 且不落库", async () => {
    const { env, sqlite } = freshEnv();
    const first = await putRules(env, [ALL_WITH_MIN_36], true);
    expect(first.status).toBe(200);
    const body = (await first.json()) as {
      ok?: boolean;
      dryRun?: boolean;
      impact?: SeasonRuleImpact;
    };
    expect(body.dryRun).toBe(true);
    // 探针确认的整季数值：默认 48h 下 40h 的两连主间隔是 hard，
    // 降到 36h 后两连主豁免让 soft 也不报，只剩 report。
    const expected: SeasonRuleImpact = {
      before: { hard: 1, soft: 0, report: 0 },
      after: { hard: 0, soft: 0, report: 1 },
      delta: { hard: -1, soft: 0, report: 1 },
      byCompetition: [
        {
          competition: "all",
          before: { hard: 0, soft: 0, report: 0 },
          after: { hard: 0, soft: 0, report: 0 },
        },
        {
          competition: "top",
          before: { hard: 1, soft: 0, report: 0 },
          after: { hard: 0, soft: 0, report: 1 },
        },
      ],
    };
    expect(body.impact).toEqual(expected);
    // 分桶求和必须等于总数（两个方向都校验）。
    expect(bucketSums(body.impact!)).toEqual({ before: expected.before, after: expected.after });
    // 同一候选跑两次，结果完全一致（纯只读）。
    const second = await putRules(env, [ALL_WITH_MIN_36], true);
    expect(await second.json()).toEqual(body);
    expect((await getRules(env))[0].minGapHours).toBe(48);
    // 默认值来自代码兜底，不是表里的初始化行：dryRun 之后表里还是 0 行。
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM season_rule").get()).toEqual({ n: 0 });
  });

  it("dryRun 按赛事覆盖规则试算：all 48 + top 36 → hard 0；all 36 + top 48 → hard 1", async () => {
    const { env } = freshEnv();
    const permissive = await putRules(
      env,
      [
        { ...ALL_WITH_MIN_36, minGapHours: 48, softGapHours: 64, reportGapHours: 72 },
        { ...ALL_WITH_MIN_36, competition: "top", minGapHours: 36 },
      ],
      true
    );
    expect(permissive.status).toBe(200);
    const permissiveBody = (await permissive.json()) as { impact?: SeasonRuleImpact };
    expect(permissiveBody.impact?.after).toEqual({ hard: 0, soft: 0, report: 1 });
    expect(
      permissiveBody.impact?.byCompetition.find((b) => b.competition === "top")?.after
    ).toEqual({ hard: 0, soft: 0, report: 1 });

    const strict = await putRules(
      env,
      [
        { ...ALL_WITH_MIN_36, minGapHours: 36 },
        { ...ALL_WITH_MIN_36, competition: "top", minGapHours: 48 },
      ],
      true
    );
    expect(strict.status).toBe(200);
    const strictBody = (await strict.json()) as { impact?: SeasonRuleImpact };
    expect(strictBody.impact?.after).toEqual({ hard: 1, soft: 0, report: 0 });
    expect(strictBody.impact?.byCompetition.find((b) => b.competition === "top")?.after).toEqual({
      hard: 1,
      soft: 0,
      report: 0,
    });
  });

  it("PUT 正式写入是全量替换", async () => {
    const { env } = freshEnv();
    // 先写两行，确认 top 行真的落库，第二次 PUT 会把它整行删掉（全量替换，不是逐行 upsert）。
    expect((await putRules(env, [ALL_WITH_MIN_36, TOP_WITH_FLAGS_OFF])).status).toBe(200);
    const first = await getRules(env);
    expect(first).toHaveLength(2);
    expect(first.find((r) => r.competition === "top")).toEqual(TOP_WITH_FLAGS_OFF);

    await putRules(env, [ALL_WITH_MIN_36]);
    const rules = await getRules(env);
    expect(rules).toHaveLength(1);
    expect(rules[0].minGapHours).toBe(36);
    expect(rules.some((r) => r.competition === "top")).toBe(false);
  });

  it("PUT 间隔越界 0/-1/1.5/337 → 400，已存规则原样保留；169 合法", async () => {
    const { env, sqlite } = freshEnv();
    expect((await putRules(env, [ALL_WITH_MIN_36, TOP_WITH_FLAGS_OFF])).status).toBe(200);
    const intact = [rowOf(ALL_WITH_MIN_36), rowOf(TOP_WITH_FLAGS_OFF)];

    for (const minGapHours of [0, -1, 1.5, 337]) {
      // 337 时 soft/report 一起抬高，确保唯一失败点是上限而不是区间顺序。
      const rule: SeasonRule =
        minGapHours === 337
          ? { ...ALL_WITH_MIN_36, minGapHours, softGapHours: 337, reportGapHours: 337 }
          : { ...ALL_WITH_MIN_36, minGapHours };
      const res = await putRules(env, [rule]);
      expect(res.status, `minGapHours=${minGapHours}`).toBe(400);
      expect(((await res.json()) as { message: string }).message).toContain("1..336");
      expect(storedRows(sqlite), `minGapHours=${minGapHours}`).toEqual(intact);
    }

    // 169 在 1..336 内，必须放行。
    const ok = await putRules(env, [
      { ...ALL_WITH_MIN_36, minGapHours: 169, softGapHours: 169, reportGapHours: 169 },
    ]);
    expect(ok.status).toBe(200);
    expect((await getRules(env))[0].minGapHours).toBe(169);
  });

  it("PUT 布尔字段必须是 JSON 布尔，false 存 0", async () => {
    const { env, sqlite } = freshEnv();
    const invalidFlags: Array<{ name: string; flags: Record<string, unknown> }> = [
      { name: "缺失", flags: {} },
      { name: '"false"', flags: { consecutiveHomeExempt: "false", lastRoundSimultaneous: "false" } },
      { name: "null", flags: { consecutiveHomeExempt: null, lastRoundSimultaneous: null } },
      { name: "1", flags: { consecutiveHomeExempt: 1, lastRoundSimultaneous: 1 } },
      { name: "[]", flags: { consecutiveHomeExempt: [], lastRoundSimultaneous: [] } },
    ];
    for (const c of invalidFlags) {
      const rule = {
        competition: "all",
        minGapHours: 36,
        softGapHours: 64,
        reportGapHours: 72,
        ...c.flags,
      } as unknown as SeasonRule;
      const res = await putRules(env, [rule]);
      expect(res.status, c.name).toBe(400);
      expect(((await res.json()) as { message: string }).message, c.name).toContain("必须是布尔值");
    }

    const falseRule: SeasonRule = {
      ...ALL_WITH_MIN_36,
      consecutiveHomeExempt: false,
      lastRoundSimultaneous: false,
    };
    expect((await putRules(env, [falseRule])).status).toBe(200);
    expect((await getRules(env))[0]).toEqual(falseRule);
    expect(storedRows(sqlite)).toEqual([rowOf(falseRule)]);
  });

  it("PUT 拒绝倒序/脏元素/重复/未知赛事/非数组，且已存规则原样保留", async () => {
    const { env, sqlite } = freshEnv();
    expect((await putRules(env, [ALL_WITH_MIN_36, TOP_WITH_FLAGS_OFF])).status).toBe(200);
    const intact = [rowOf(ALL_WITH_MIN_36), rowOf(TOP_WITH_FLAGS_OFF)];

    const cases: Array<{ name: string; body: unknown; message: string }> = [
      {
        name: "min > soft",
        body: { rules: [{ ...ALL_WITH_MIN_36, minGapHours: 72 }] },
        message: "间隔必须满足 min <= soft <= report",
      },
      {
        name: "report < soft",
        body: { rules: [{ ...ALL_WITH_MIN_36, reportGapHours: 48 }] },
        message: "间隔必须满足 min <= soft <= report",
      },
      { name: "null 元素", body: { rules: [null] }, message: "规则格式不合法" },
      { name: "数字元素", body: { rules: [42] }, message: "规则格式不合法" },
      { name: "空对象元素", body: { rules: [{}] }, message: "未知赛事类型" },
      {
        name: "字符串数字",
        body: { rules: [{ ...ALL_WITH_MIN_36, minGapHours: "48" }] },
        message: "1..336 的整数",
      },
      { name: "rules 是字符串", body: { rules: "x" }, message: "rules 必须是数组" },
      { name: "rules 是对象", body: { rules: {} }, message: "rules 必须是数组" },
      { name: "rules 是 null", body: { rules: null }, message: "rules 必须是数组" },
      {
        name: "重复赛事",
        body: { rules: [ALL_WITH_MIN_36, ALL_WITH_MIN_36] },
        message: "赛事类型重复",
      },
      {
        name: "未知赛事",
        body: { rules: [{ ...ALL_WITH_MIN_36, competition: "misc" }] },
        message: "未知赛事类型",
      },
      {
        name: "超上限 337",
        body: {
          rules: [{ ...ALL_WITH_MIN_36, minGapHours: 337, softGapHours: 337, reportGapHours: 337 }],
        },
        message: "1..336 的整数",
      },
    ];
    for (const c of cases) {
      const res = await putBody(env, c.body);
      expect(res.status, c.name).toBe(400);
      expect(((await res.json()) as { message: string }).message, c.name).toContain(c.message);
      expect(storedRows(sqlite), c.name).toEqual(intact);
    }
  });

  it("PUT 写 season_rule_update 审计并记录 updated_by", async () => {
    const { env, sqlite } = freshEnv();
    expect((await putRules(env, [ALL_WITH_MIN_36, TOP_WITH_FLAGS_OFF])).status).toBe(200);
    expect(storedRows(sqlite)).toEqual([rowOf(ALL_WITH_MIN_36), rowOf(TOP_WITH_FLAGS_OFF)]);

    let rows = audits(sqlite);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_user_id: 1,
      action: "season_rule_update",
      target_type: "season",
      target_id: 1,
    });
    const firstDetail = JSON.parse(String(rows[0].detail_json)) as {
      before: SeasonRule[];
      after: SeasonRule[];
    };
    // 表本来是空的：before 是代码兜底的默认 all 行，after 是本次请求。
    expect(firstDetail.before).toHaveLength(1);
    expect(firstDetail.before[0]).toMatchObject({
      competition: "all",
      minGapHours: 48,
      softGapHours: 64,
      reportGapHours: 72,
      consecutiveHomeExempt: true,
      lastRoundSimultaneous: true,
    });
    expect(firstDetail.after).toEqual([ALL_WITH_MIN_36, TOP_WITH_FLAGS_OFF]);

    // 第二次写：before 必须是上一次真实落库的两行（不是默认值），after 是本次请求。
    expect((await putRules(env, [ALL_WITH_MIN_36])).status).toBe(200);
    rows = audits(sqlite);
    expect(rows).toHaveLength(2);
    const secondDetail = JSON.parse(String(rows[1].detail_json)) as {
      before: SeasonRule[];
      after: SeasonRule[];
    };
    expect(secondDetail.before).toEqual([ALL_WITH_MIN_36, TOP_WITH_FLAGS_OFF]);
    expect(secondDetail.after).toEqual([ALL_WITH_MIN_36]);
    expect(storedRows(sqlite)).toEqual([rowOf(ALL_WITH_MIN_36)]);
  });

  it("PUT 未知赛季 → 404，非法 id → 400", async () => {
    const { env } = freshEnv();
    const missing = await call(env, "/api/admin/seasons/999/schedule/rules", {
      method: "PUT",
      body: JSON.stringify({ rules: [ALL_WITH_MIN_36] }),
    });
    expect(missing.status).toBe(404);
    const badId = await call(env, "/api/admin/seasons/abc/schedule/rules", {
      method: "PUT",
      body: JSON.stringify({ rules: [ALL_WITH_MIN_36] }),
    });
    expect(badId.status).toBe(400);
  });

  it("PUT 空 body / 坏 JSON → 400 而不是 500", async () => {
    const { env } = freshEnv();
    const empty = await call(env, "/api/admin/seasons/1/schedule/rules", {
      method: "PUT",
      body: "",
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { message: string }).message).toContain("rules 必须是数组");
    const broken = await call(env, "/api/admin/seasons/1/schedule/rules", {
      method: "PUT",
      body: "{oops",
    });
    expect(broken.status).toBe(400);
  });
});
