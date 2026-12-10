import { describe, expect, it } from "vitest";
import { envWithQualifier, envWithRoster, post } from "./qualifier.helpers";

const API = "/api/admin/tournaments/1/stages";

function seedSeason(sqlite: ReturnType<typeof envWithRoster>["sqlite"]) {
  sqlite.prepare("INSERT INTO season (id, name, weeks) VALUES (1, 'S', 10)").run();
}

function seedWindow(
  sqlite: ReturnType<typeof envWithRoster>["sqlite"],
  id: number,
  stream: string,
  round: number,
  leg: number | null
) {
  sqlite
    .prepare(
      "INSERT INTO round_window (id, season_id, tournament_id, stream, round, leg, week, day_start, day_end) VALUES (?, 1, 1, ?, ?, ?, ?, 6, 7)"
    )
    .run(id, stream, round, leg, round);
}

describe("POST /:id/stages · qualifier", () => {
  it("从报名队建首阶段资格赛，回填 stage_entry 并映射 qualifier 窗口", async () => {
    const { sqlite, env } = envWithRoster(6);
    seedSeason(sqlite);
    seedWindow(sqlite, 20, "qualifier", 1, null);
    seedWindow(sqlite, 21, "qualifier", 2, null);
    // 其它 stream 的窗口不应被资格赛映射顺带写入
    seedWindow(sqlite, 22, "league", 1, null);

    const res = await post(env, API, { kind: "qualifier", qualifyCount: 2, legs: 1 });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      ok: boolean;
      stageId: number;
      sortOrder: number;
      shape: { trees: { size: number }[] };
    };
    expect(body.ok).toBe(true);
    expect(body.sortOrder).toBe(1);
    expect(body.shape.trees.map((t) => t.size)).toEqual([3, 3]);

    const rows = sqlite
      .prepare(
        "SELECT stage_round, leg, window_id, display_round FROM stage_round_window WHERE stage_id = ? ORDER BY stage_round, leg"
      )
      .all(body.stageId);
    expect(rows).toEqual([
      { stage_round: 1, leg: 0, window_id: 20, display_round: 1 },
      { stage_round: 2, leg: 0, window_id: 21, display_round: 2 },
    ]);

    const entryCount = sqlite
      .prepare("SELECT COUNT(*) AS n FROM stage_entry WHERE stage_id = ? AND status = 'active'")
      .get(body.stageId) as { n: number };
    expect(entryCount.n).toBe(6);
  });

  it("拒绝非首阶段资格赛与超上限的晋级名额", async () => {
    const { sqlite, env } = envWithRoster(6);
    sqlite
      .prepare(
        "INSERT INTO stage (id, tournament_id, kind, sort_order, config_json) VALUES (99, 1, 'round_robin', 1, '{}')"
      )
      .run();

    let res = await post(env, API, { kind: "qualifier", qualifyCount: 2 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe("资格赛只能作为第一阶段");

    sqlite.prepare("DELETE FROM stage WHERE id = 99").run();
    res = await post(env, API, { kind: "qualifier", qualifyCount: 4 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("晋级名额需在 1 到");
  });

  it("默认 legs=2、qualifyCount=2 并写入 config", async () => {
    const { sqlite, env } = envWithRoster(6);
    const res = await post(env, API, { kind: "qualifier" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { stageId: number };
    const stage = sqlite
      .prepare("SELECT config_json FROM stage WHERE id = ?")
      .get(body.stageId) as { config_json: string };
    expect(JSON.parse(stage.config_json)).toEqual({ legs: 2, qualifyCount: 2 });
  });

  it("拒绝非法 legs、非空取人规则和不足 2 支报名队", async () => {
    const { env } = envWithRoster(6);
    let res = await post(env, API, { kind: "qualifier", legs: 3 });
    expect(res.status).toBe(400);

    res = await post(env, API, { kind: "qualifier", source: { take: 4 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe(
      "资格赛第一阶段不需要取人规则"
    );

    const small = envWithRoster(1);
    res = await post(small.env, API, { kind: "qualifier" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("参赛队数需在 2 到 32");
  });

  it("拒绝资格赛自动生成对阵（落位走资格赛接口）", async () => {
    const { env } = envWithQualifier(6, 2);
    const res = await post(env, `${API}/10/generate`, {});
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toBe(
      "资格赛阶段请使用资格赛落位接口"
    );
  });
});
