// 0039 之后 stage_round_window 有三个写入方：0039 一次性回填、导赛历同步
// （kickoffCalendar.buildCalendarSql，见 kickoff-calendar.test.ts 183-325）、
// 阶段重建同步（schedule.ts POST /:id/stages，本文件钉的就是它）。
// 复审 HIGH「映射表只读不写」的收口：管理员删掉阶段（级联清映射）后重建，
// 映射行按该赛事既有窗口自动补回，与 0039 回填/导赛历同步产出的行同构；
// 没导过赛历的赛事建阶段不报错、0 行，等导赛历再补。
import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { buildCalendarSql, mapCalendarCsv } from "../worker/lib/kickoffCalendar";
import { createTestD1, createTestKV, sqlAll, sqlGet } from "./d1";
import { seedS9 } from "./s9Schedule.fixtures";

const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
type Env = Record<string, unknown>;

// seedS9 铺的是 running 态；阶段结构调整只在 draft/registering 放行，先降回可编辑态
function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  seedS9(sqlite); // 全量迁移 + S9：3 赛事 / 7 stage / 52 窗 / 58 映射 / 233 场（全部 pending）
  sqlite.prepare("UPDATE tournament SET status = 'draft'").run();
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const post = (env: Env, path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: AUTH, body: JSON.stringify(body) }, env);
const del = (env: Env, path: string) => app.request(path, { method: "DELETE", headers: AUTH }, env);

type MappingRow = {
  stage_id: number;
  stage_round: number;
  leg: number;
  window_id: number;
  display_round: number | null;
};

const mappingsOf = (sqlite: DatabaseSync, stageId: number) =>
  sqlAll<MappingRow>(
    sqlite,
    "SELECT stage_id, stage_round, leg, window_id, display_round FROM stage_round_window WHERE stage_id = ? ORDER BY stage_round, leg",
    stageId
  );

const totalMappings = (sqlite: DatabaseSync) =>
  sqlGet<{ n: number }>(sqlite, "SELECT COUNT(*) AS n FROM stage_round_window")?.n ?? -1;

const stageIdOf = async (res: Response) => ((await res.json()) as { stageId: number }).stageId;

// 与 kickoff-calendar.test.ts 的 s9CalendarCsv 同一份 S9 赛历（超级杯不计窗口）
function s9CalendarCsv(): string {
  const lines = ["season,week,day_start,day_end,label,category", "S9,3,6,6,超级杯,杯赛"];
  for (let r = 1; r <= 22; r++) lines.push(`S9,${r + 4},6,7,顶级联赛${r},顶级联赛`);
  for (let r = 1; r <= 20; r++) lines.push(`S9,${r + 9},6,7,次级联赛${r},次级联赛`);
  lines.push("S9,30,2,3,次级附加赛首回合,次级联赛");
  lines.push("S9,30,6,7,次级附加赛次回合,次级联赛");
  for (let r = 1; r <= 3; r++) lines.push(`S9,${r + 7},2,3,冠军杯小组赛${r},冠军杯`);
  lines.push("S9,20,2,3,冠军杯1/4赛首回合,冠军杯");
  lines.push("S9,22,2,3,冠军杯1/4赛次回合,冠军杯");
  lines.push("S9,24,2,3,冠军杯半决赛首回合,冠军杯");
  lines.push("S9,25,2,3,冠军杯半决赛次回合,冠军杯");
  lines.push("S9,31,6,6,冠军杯决赛,冠军杯");
  return `${lines.join("\n")}\n`;
}

describe("POST /:id/stages · stage_round_window 同步（0039 之后阶段重建的常规写入方）", () => {
  it("决赛阶段删了重建：6 行映射按既有窗口补回，display 15..20，与 stage4 同构", async () => {
    const { env, sqlite } = freshEnv();
    // 删 stage3（次级 冲刺组）：它的 6 行映射随 stage 级联消失，stage4 的 6 行保留
    expect((await del(env, "/api/admin/tournaments/2/stages/3")).status).toBe(200);
    expect(mappingsOf(sqlite, 3)).toHaveLength(0);
    expect(mappingsOf(sqlite, 4)).toHaveLength(6);

    const res = await post(env, "/api/admin/tournaments/2/stages", {
      kind: "round_robin",
      loops: 2,
      source: { from: 1, to: 4, fromStage: 2 },
    });
    expect(res.status).toBe(201);
    const newStage = await stageIdOf(res);
    expect(newStage).not.toBe(3);
    // 补回的 6 行 = 0039 给 stage3 的那 6 行（窗口 37..42、display 15..20），只是 stage_id 换新
    const rows = mappingsOf(sqlite, newStage);
    expect(rows.map((r) => [r.stage_round, r.leg, r.window_id, r.display_round])).toEqual([
      [1, 0, 37, 15],
      [2, 0, 38, 16],
      [3, 0, 39, 17],
      [4, 0, 40, 18],
      [5, 0, 41, 19],
      [6, 0, 42, 20],
    ]);
    expect(mappingsOf(sqlite, 4).map((r) => [r.stage_round, r.leg, r.window_id, r.display_round])).toEqual(
      rows.map((r) => [r.stage_round, r.leg, r.window_id, r.display_round])
    );
    // 级联删 6 行、同步补 6 行：总量回到 58
    expect(totalMappings(sqlite)).toBe(58);
  });

  it("顶级联赛阶段删了重建：22 行 league 映射补回", async () => {
    const { env, sqlite } = freshEnv();
    expect((await del(env, "/api/admin/tournaments/1/stages/1")).status).toBe(200);
    const res = await post(env, "/api/admin/tournaments/1/stages", { kind: "round_robin", loops: 2 });
    expect(res.status).toBe(201);
    const rows = mappingsOf(sqlite, await stageIdOf(res));
    expect(rows).toHaveLength(22);
    expect(rows.map((r) => [r.stage_round, r.window_id, r.display_round])).toEqual(
      Array.from({ length: 22 }, (_, i) => [i + 1, i + 1, i + 1])
    );
    expect(totalMappings(sqlite)).toBe(58);
  });

  it("升级附加赛（elim）删了重建：playoff round=0 两窗回归，stage_round=1、display NULL", async () => {
    const { env, sqlite } = freshEnv();
    expect((await del(env, "/api/admin/tournaments/2/stages/5")).status).toBe(200);
    const res = await post(env, "/api/admin/tournaments/2/stages", {
      kind: "elim",
      legs: 2,
      source: { from: 2, to: 3, fromStage: 4 },
    });
    expect(res.status).toBe(201);
    const rows = mappingsOf(sqlite, await stageIdOf(res));
    expect(rows.map((r) => [r.stage_round, r.leg, r.window_id, r.display_round])).toEqual([
      [1, 1, 43, null],
      [1, 2, 44, null],
    ]);
    // 次级没有 elim 流窗口：附加赛窗口之外一行都不多补
    expect(rows).toHaveLength(2);
    expect(totalMappings(sqlite)).toBe(58);
  });

  it("冠军杯小组/淘汰都删了重建：group 3 行、elim 5 行补回", async () => {
    const { env, sqlite } = freshEnv();
    expect((await del(env, "/api/admin/tournaments/3/stages/6")).status).toBe(200);
    expect((await del(env, "/api/admin/tournaments/3/stages/7")).status).toBe(200);
    // 小组赛必须是第一阶段：两个阶段都删掉后重建
    const g = await post(env, "/api/admin/tournaments/3/stages", {
      kind: "group",
      groupCount: 5,
      groupSize: 4,
      qualifyPerGroup: 2,
    });
    expect(g.status).toBe(201);
    expect(mappingsOf(sqlite, await stageIdOf(g)).map((r) => [r.stage_round, r.leg, r.window_id, r.display_round])).toEqual([
      [1, 0, 45, 1],
      [2, 0, 46, 2],
      [3, 0, 47, 3],
    ]);
    // 淘汰赛：1/4 决赛、半决赛各两回合 + 决赛单场 = 5 行
    const e = await post(env, "/api/admin/tournaments/3/stages", {
      kind: "elim",
      legs: 2,
      finalLegs: 1,
      source: { cross: ["A1-B2", "B1-A2", "C1-D2", "D1-C2", "E1-A2"] },
    });
    expect(e.status).toBe(201);
    expect(mappingsOf(sqlite, await stageIdOf(e)).map((r) => [r.stage_round, r.leg, r.window_id, r.display_round])).toEqual([
      [1, 1, 48, 1],
      [1, 2, 49, 1],
      [2, 1, 50, 2],
      [2, 2, 51, 2],
      [3, 0, 52, 3],
    ]);
    expect(totalMappings(sqlite)).toBe(58);
  });

  it("没导过赛历的赛事建阶段：201、映射 0 行，不报错", async () => {
    const { env, sqlite } = freshEnv();
    sqlite
      .prepare(
        "INSERT INTO tournament (id, org_id, name, format, status, created_by) VALUES (9, 1, 'S10 | 顶级联赛', 'round_robin', 'draft', 1)"
      )
      .run();
    const res = await post(env, "/api/admin/tournaments/9/stages", { kind: "round_robin", loops: 2 });
    expect(res.status).toBe(201);
    const sid = await stageIdOf(res);
    expect(mappingsOf(sqlite, sid)).toHaveLength(0);
    expect(totalMappings(sqlite)).toBe(58);
  });

  it("重建补的行与导赛历同步共存：重导 S9 赛历不插重、不覆盖重建行", async () => {
    const { env, sqlite } = freshEnv();
    // 删掉 stage3 重建 → 换了新 stage_id 的 6 行
    expect((await del(env, "/api/admin/tournaments/2/stages/3")).status).toBe(200);
    const res = await post(env, "/api/admin/tournaments/2/stages", {
      kind: "round_robin",
      loops: 2,
      source: { from: 1, to: 4, fromStage: 2 },
    });
    expect(res.status).toBe(201);
    const newStage = await stageIdOf(res);
    const rebuilt = mappingsOf(sqlite, newStage);
    expect(rebuilt).toHaveLength(6);

    // 再走导赛历同步（同一条 SQL 路径，import-calendar 脚本用的就是它）
    const mapping = mapCalendarCsv(s9CalendarCsv());
    expect(mapping.errors).toEqual([]);
    sqlite.exec(buildCalendarSql(mapping));
    // 不插重（总量仍 58）、重建行的窗口/display 原样保留
    expect(totalMappings(sqlite)).toBe(58);
    expect(mappingsOf(sqlite, newStage)).toEqual(rebuilt);
    // 导赛历同步还给共享同批窗口的 stage4 保留原行
    expect(mappingsOf(sqlite, 4)).toHaveLength(6);
  });
});
