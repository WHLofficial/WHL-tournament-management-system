import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { applyMigrations, createTestD1, createTestKV } from "./d1";
import { sourceRange } from "../worker/routes/admin/schedule";

const ISO = "2026-01-01T00:00:00Z";
const AUTH = { Cookie: "whl_session=tok-admin", "Content-Type": "application/json" };
type Env = Record<string, unknown>;

// 赛事 10：阶段 100 预赛（无取人规则）、101 冲刺组（默认取 100 的第 1-4 名）。
// 建新阶段时 sortOrder = 3，新阶段的隐式来源 = 101（紧邻上一阶段）。
function env10() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite.prepare(
    "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (1, '管理员', '', 'x', 'superadmin', 0, 0)"
  ).run();
  sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (10, 1, 'T10', 'round_robin', 'draft', 1, ?)"
  ).run(ISO);
  const st = sqlite.prepare(
    "INSERT INTO stage (id, tournament_id, kind, sort_order, name, config_json) VALUES (?, 10, ?, ?, ?, ?)"
  );
  st.run(100, "round_robin", 1, "预赛", "{}");
  st.run(
    101,
    "round_robin",
    2,
    "冲刺组",
    JSON.stringify({ source: { from: 1, to: 4, fromStage: 100 } })
  );
  const env: Env = {
    DB: createTestD1(sqlite),
    KV: createTestKV(new Map([["sess:tok-admin", JSON.stringify({ userId: 1 })]])),
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

const addStage = (env: Env, body: unknown) =>
  app.request("/api/admin/tournaments/10/stages", {
    method: "POST", headers: AUTH, body: JSON.stringify(body),
  }, env);

describe("建阶段：取人区间校验", () => {
  it("与已有区间重叠 → 400，消息指出冲突阶段", async () => {
    const { env } = env10();
    const res = await addStage(env, { kind: "round_robin", source: { from: 3, to: 6, fromStage: 100 } });
    expect(res.status).toBe(400);
    const message = ((await res.json()) as { message: string }).message;
    expect(message).toContain("重叠");
    expect(message).toContain("冲刺组");
  });

  it("sourceRange：take 归一化为 [1,take]，cross 不参与区间", () => {
    expect(sourceRange({ source: { take: 4 } })).toEqual({ from: 1, to: 4 });
    expect(sourceRange({ source: { from: 3, to: 6 } })).toEqual({ from: 3, to: 6 });
    expect(sourceRange({ source: { cross: ["A1-B2"] } })).toBeNull();
  });

  it("不重叠但留空洞 → 201 + warnings 指明第 5 名", async () => {
    const { env } = env10();
    const res = await addStage(env, { kind: "round_robin", source: { from: 6, to: 8, fromStage: 100 } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings?: string[] };
    expect(body.warnings).toEqual(["第 5 名没有被任何后续阶段取用"]);
  });

  it("区间紧邻无空洞 → 201 + warnings 为空数组", async () => {
    const { env } = env10();
    const res = await addStage(env, { kind: "round_robin", source: { from: 5, to: 8, fromStage: 100 } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings?: string[] };
    expect(body.warnings).toEqual([]);
  });

  it("多个名次空洞 → warnings 逐段列出（复数模板）", async () => {
    const { env, sqlite } = env10();
    sqlite
      .prepare("UPDATE stage SET config_json = ? WHERE id = 101")
      .run(JSON.stringify({ source: { from: 3, to: 4, fromStage: 100 } }));
    const res = await addStage(env, { kind: "round_robin", source: { from: 6, to: 8, fromStage: 100 } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings?: string[] };
    expect(body.warnings).toEqual([
      "第 1-2 名没有被任何后续阶段取用",
      "第 5 名没有被任何后续阶段取用",
    ]);
  });

  it("take + fromStage：校验口径与落库来源一致（隐式上一阶段），不算重叠", async () => {
    const { env } = env10();
    const res = await addStage(env, { kind: "round_robin", source: { take: 4, fromStage: 100 } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { warnings?: string[] };
    expect(body.warnings).toEqual([]);
  });

  it("不同来源阶段的相同区间 → 不算重叠", async () => {
    const { env } = env10();
    const res = await addStage(env, {
      kind: "round_robin",
      source: { from: 1, to: 4, fromStage: 101 },
    });
    expect(res.status).toBe(201);
    expect(Array.isArray(((await res.json()) as { warnings?: string[] }).warnings)).toBe(true);
  });

  it("已有阶段隐式来源（UI 默认）重叠 → 400", async () => {
    const { env, sqlite } = env10();
    sqlite.prepare("UPDATE stage SET config_json = ? WHERE id = 101")
      .run(JSON.stringify({ source: { from: 1, to: 4 } }));
    const res = await addStage(env, { kind: "round_robin", source: { from: 3, to: 6, fromStage: 100 } });
    expect(res.status).toBe(400);
  });

  it("新阶段省略 fromStage：隐式来源是紧邻上一阶段，与更早阶段同区间不算重叠", async () => {
    const { env } = env10();
    const res = await addStage(env, { kind: "round_robin", source: { from: 1, to: 4 } });
    expect(res.status).toBe(201);
    expect(Array.isArray(((await res.json()) as { warnings?: string[] }).warnings)).toBe(true);
  });
});
