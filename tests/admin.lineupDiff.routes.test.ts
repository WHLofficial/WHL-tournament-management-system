// 管理端阵容「较上场」差异路由测试（v5.14.0）：兼容模式会话驱动真实 app，AUTH_DB 手建空壳绑定。
// 只钉 worker/lib/lineupDiff.ts 的上一场选择口径（计划 §2 边界表）与 DTO 字段：
// 最近结束的一场、跳过没交阵容的场次、跨赛事也算、草稿赛事不算、翻旧场次只取更早（同刻按 id 小）、
// 没有上一场 homeDiff/awayDiff 为 null、in/out 首发的 name/number 与 codeChanged 三态（变/没变/没存码）。
import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import app from "../worker/index";
import { hashPassword } from "../worker/lib/crypto";
import { FORMS } from "../shared/tactics";
import type { AdminMatchLineupDTO, LineupDiffDTO, LineupDiffPlayerDTO } from "../shared/types";
import { applyMigrations, createTestD1, createTestKV, insertPlayer } from "./d1";

let userHash = "";

// 认证中心极简镜像：管理端 lineup 只查 DB user 角色，镜像放空壳保证 env 形状齐全
function authMirror(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    `CREATE TABLE account (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
     CREATE TABLE team (id INTEGER PRIMARY KEY, name TEXT NOT NULL, tour_team_id INTEGER, created_at TEXT NOT NULL);
     CREATE TABLE team_binding (account_id INTEGER NOT NULL, team_id INTEGER NOT NULL, bound_via TEXT NOT NULL, bound_at TEXT NOT NULL, PRIMARY KEY (account_id, team_id));`,
  );
  sqlite
    .prepare("INSERT INTO account (id, name, created_at) VALUES (3, '管理员', '2026-01-01T00:00:00Z')")
    .run();
  return createTestD1(sqlite);
}

// 红队名册 100..114 → 红1..红15 / 号码 1..15；A 原班 11 人，B/C 各只换掉末尾两人
const RED_A = [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110];
const RED_B = [100, 101, 102, 103, 104, 105, 106, 107, 108, 111, 112];
const RED_C = [100, 101, 102, 103, 104, 105, 106, 107, 108, 113, 114];

// 三赛事：7 联赛(running) / 8 杯赛(running) / 9 表演赛(draft)，stage 与红蓝两队 entry 一一对应
const STAGES: Record<number, { tournamentId: number; homeEntry: number; awayEntry: number }> = {
  70: { tournamentId: 7, homeEntry: 500, awayEntry: 501 },
  80: { tournamentId: 8, homeEntry: 600, awayEntry: 601 },
  90: { tournamentId: 9, homeEntry: 700, awayEntry: 701 },
};

function freshEnv() {
  const sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite);
  sqlite
    .prepare(
      "INSERT INTO user (id, name, email, password_hash, role, locked, must_change_pw) VALUES (3, '管理员', '', ?, 'admin', 0, 0)",
    )
    .run(userHash);
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (10, 1, '红队', '2026-01-01T00:00:00Z')").run();
  sqlite.prepare("INSERT INTO team (id, org_id, name, created_at) VALUES (11, 1, '蓝队', '2026-01-01T00:00:00Z')").run();
  for (let i = 0; i < 15; i++) {
    insertPlayer(sqlite, { id: 100 + i, teamId: 10, name: `红${i + 1}`, number: String(i + 1) });
  }
  for (let i = 0; i < 11; i++) {
    insertPlayer(sqlite, { id: 200 + i, teamId: 11, name: `蓝${i + 1}` });
  }
  const t = sqlite.prepare(
    "INSERT INTO tournament (id, org_id, name, format, status, created_by, created_at) VALUES (?, 1, ?, 'round_robin', ?, 3, '2026-01-01T00:00:00Z')",
  );
  t.run(7, "联赛", "running");
  t.run(8, "杯赛", "running");
  t.run(9, "表演赛", "draft");
  const s = sqlite.prepare("INSERT INTO stage (id, tournament_id, kind, sort_order) VALUES (?, ?, 'round_robin', 1)");
  for (const [stageId, st] of Object.entries(STAGES)) s.run(Number(stageId), st.tournamentId);
  const e = sqlite.prepare("INSERT INTO entry (id, tournament_id, team_id, seed) VALUES (?, ?, ?, ?)");
  for (const { tournamentId, homeEntry, awayEntry } of Object.values(STAGES)) {
    e.run(homeEntry, tournamentId, 10, 1);
    e.run(awayEntry, tournamentId, 11, 2);
  }
  const kv = new Map<string, string>([["sess:tok-admin", JSON.stringify({ userId: 3 })]]);
  const env: Record<string, unknown> = {
    DB: createTestD1(sqlite),
    AUTH_DB: authMirror(),
    KV: createTestKV(kv) as unknown as KVNamespace,
    MEDIA: {} as never,
    ASSETS: {} as never,
  };
  return { env, sqlite };
}

type Env = Record<string, unknown>;

// 红队主场的整场：finished_at 非空即 finished，null 即 pending（未开打 → 取最近结束无上界）
function insertMatch(sqlite: DatabaseSync, id: number, stageId: number, finishedAt: string | null): void {
  const { homeEntry, awayEntry } = STAGES[stageId];
  sqlite
    .prepare(
      "INSERT INTO match (id, stage_id, round, slot, home_entry_id, away_entry_id, status, finished_at) VALUES (?, ?, 1, 1, ?, ?, ?, ?)",
    )
    .run(id, stageId, homeEntry, awayEntry, finishedAt ? "finished" : "pending", finishedAt);
}

const FORM = "433";
// 按阵型位序配满 11 名首发（本套测试只比首发，不造替补）
function starterSlots(form: string, pids: number[]) {
  const def = FORMS.find((f) => f.value === form);
  if (!def || def.pos.length !== pids.length) throw new Error(`阵型 ${form} 与测试名单不匹配`);
  return def.pos.map((p, i) => ({ lid: p.lid, position: p.position, player_id: pids[i] }));
}

// 直接落 tactic_submission（管理端备案视角不走教练提交口）：created_by 挂管理员 id=3
function insertSub(
  sqlite: DatabaseSync,
  matchId: number,
  teamId: number,
  o: { pids: number[]; form?: string; code?: string },
): void {
  const form = o.form ?? FORM;
  sqlite
    .prepare(
      "INSERT INTO tactic_submission (match_id, team_id, created_by, form, slots_json, code, assign_json, proxy_grant_id) VALUES (?, ?, 3, ?, ?, ?, '{}', NULL)",
    )
    .run(matchId, teamId, form, JSON.stringify(starterSlots(form, o.pids)), o.code ?? "");
}

async function getLineup(env: Env, matchId: number): Promise<AdminMatchLineupDTO> {
  const res = await app.request(
    `/api/admin/matches/${matchId}/lineup`,
    { headers: { Cookie: "whl_session=tok-admin" } },
    env,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as AdminMatchLineupDTO;
}

// in/out 条目按球员 id 排成 [id, name, number, position]：钉字段值，不钉条目顺序
function named(
  ps: LineupDiffPlayerDTO[],
): [number, string | null, string | null, string | null][] {
  return ps
    .map(
      (p) =>
        [p.playerId, p.name, p.number, p.position ?? null] as [
          number,
          string | null,
          string | null,
          string | null,
        ],
    )
    .sort((a, b) => a[0] - b[0]);
}

beforeAll(async () => {
  userHash = await hashPassword("TestPass123");
});

describe("管理端阵容较上场（上一场选择）", () => {
  it("a) 取最近结束的一场：01-17 的 801 压过 01-10 的 800", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z");
    insertMatch(sqlite, 801, 70, "2026-01-17T10:00:00Z");
    insertMatch(sqlite, 802, 70, null);
    insertSub(sqlite, 800, 10, { pids: RED_A, code: "OLD" });
    insertSub(sqlite, 801, 10, { pids: RED_B, code: "PREV" });
    insertSub(sqlite, 802, 10, { pids: RED_C, code: "CUR" });

    const data = await getLineup(env, 802);
    const diff = data.homeDiff as LineupDiffDTO;
    // 上一场是 801：out = 801 有而本场没有的 111/112（选错成 800 会得到 109/110）
    expect(named(diff.outStarters)).toEqual([
      [111, "红12", "12", "ST"],
      [112, "红13", "13", "LW"],
    ]);
    expect(named(diff.inStarters)).toEqual([
      [113, "红14", "14", "ST"],
      [114, "红15", "15", "LW"],
    ]);
    expect(diff.formChanged).toBe(false);
    expect(diff.codeChanged).toBe(true); // PREV → CUR
    expect(data.homeCode).toBe("CUR");
  });

  it("b) 最近结束的 801 没交阵容：沿结束时间往前落到 800 那份（沿用链）", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z");
    insertMatch(sqlite, 801, 70, "2026-01-17T10:00:00Z");
    insertMatch(sqlite, 802, 70, null);
    // 上一场（801）用 4-4-2 且不交阵容：证明跳过没交的场次、落到了更早的 442 基准
    insertSub(sqlite, 800, 10, { pids: RED_A, code: "OLD", form: "442" });
    insertSub(sqlite, 802, 10, { pids: RED_C, code: "CUR" });

    const diff = (await getLineup(env, 802)).homeDiff as LineupDiffDTO;
    expect(named(diff.outStarters)).toEqual([
      [109, "红10", "10", "ST"],
      [110, "红11", "11", "ST"], // 442 的末两位都是 ST
    ]);
    expect(named(diff.inStarters)).toEqual([
      [113, "红14", "14", "ST"],
      [114, "红15", "15", "LW"],
    ]);
    expect(diff.formChanged).toBe(true); // 442 → 433
    expect(diff.codeChanged).toBe(true);
  });

  it("c) 另一赛事的更近场次也算：杯赛(t8)的 801 压过联赛(t7)的 800", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z");
    insertMatch(sqlite, 801, 80, "2026-01-17T10:00:00Z");
    insertMatch(sqlite, 802, 70, null);
    insertSub(sqlite, 800, 10, { pids: RED_A, code: "OLD" });
    insertSub(sqlite, 801, 10, { pids: RED_B, code: "CUR" }); // 与本场同码
    insertSub(sqlite, 802, 10, { pids: RED_C, code: "CUR" });

    const diff = (await getLineup(env, 802)).homeDiff as LineupDiffDTO;
    expect(named(diff.outStarters)).toEqual([
      [111, "红12", "12", "ST"],
      [112, "红13", "13", "LW"],
    ]);
    expect(diff.codeChanged).toBe(false); // 跨赛事取到的 801 与本场同码
    expect(diff.formChanged).toBe(false);
  });

  it("d) 草稿赛事的场次不算：表演赛(t9 draft)的 801 更近也跳过，落到联赛的 800", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z");
    insertMatch(sqlite, 801, 90, "2026-01-17T10:00:00Z"); // draft 赛事，更近也不算
    insertMatch(sqlite, 802, 70, null);
    insertSub(sqlite, 800, 10, { pids: RED_A, code: "OLD" });
    insertSub(sqlite, 801, 10, { pids: RED_B, code: "PREV" });
    insertSub(sqlite, 802, 10, { pids: RED_C, code: "CUR" });

    const diff = (await getLineup(env, 802)).homeDiff as LineupDiffDTO;
    expect(named(diff.outStarters)).toEqual([
      [109, "红10", "10", "ST"],
      [110, "红11", "11", "LW"],
    ]);
    expect(diff.codeChanged).toBe(true);
  });

  it("e) 翻旧场次（本场已结束）：只取结束时间更早的，同刻按场次 id 小", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z");
    insertMatch(sqlite, 802, 70, "2026-01-17T10:00:00Z");
    insertMatch(sqlite, 803, 70, "2026-01-17T10:00:00Z"); // 与 802 同刻
    insertMatch(sqlite, 804, 70, "2026-01-20T10:00:00Z"); // 比本场(803)更晚结束，不算
    insertSub(sqlite, 800, 10, { pids: RED_A, code: "OLD" });
    insertSub(sqlite, 802, 10, { pids: RED_B, code: "SAME" });
    insertSub(sqlite, 803, 10, { pids: RED_C, code: "CUR" });
    insertSub(sqlite, 804, 10, { pids: RED_A, code: "LATER" });

    // 翻 803：804 更晚、803 是自己、800 更早——同刻的 802（id 更小）胜出
    const d803 = (await getLineup(env, 803)).homeDiff as LineupDiffDTO;
    expect(named(d803.outStarters)).toEqual([
      [111, "红12", "12", "ST"],
      [112, "红13", "13", "LW"],
    ]);
    expect(d803.codeChanged).toBe(true); // SAME → CUR

    // 翻 802：803 同刻但 id 更大、804 更晚，都不得计入 → 落到 800
    const d802 = (await getLineup(env, 802)).homeDiff as LineupDiffDTO;
    expect(named(d802.outStarters)).toEqual([
      [109, "红10", "10", "ST"],
      [110, "红11", "11", "LW"],
    ]);
  });

  it("f) 没有可比对象（更早场次没交阵容）→ homeDiff/awayDiff 为 null", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z"); // 结束了但谁都没交
    insertMatch(sqlite, 802, 70, null);
    insertSub(sqlite, 802, 10, { pids: RED_A, code: "CUR" }); // 本场必须交，否则 lineup.home 直接 null

    const data = await getLineup(env, 802);
    expect(data.home).not.toBeNull(); // 防呆：home 在场，diff 的 null 确实来自「没有上一场」
    expect(data.homeDiff).toBeNull();
    expect(data.away).toBeNull(); // 蓝队本场没交，away 整个为 null
    expect(data.awayDiff).toBeNull();
  });

  it("g) in/out 带本/上场的名字号码；上一场没存码 → codeChanged=null", async () => {
    const { env, sqlite } = freshEnv();
    insertMatch(sqlite, 800, 70, "2026-01-10T10:00:00Z");
    insertMatch(sqlite, 802, 70, null);
    insertSub(sqlite, 800, 10, { pids: RED_A, code: "" }); // 上一场没存战术码
    insertSub(sqlite, 802, 10, { pids: RED_B, code: "CUR" });

    const diff = (await getLineup(env, 802)).homeDiff as LineupDiffDTO;
    expect(diff.codeChanged).toBeNull(); // null = 上一场没存码，不是「没变」
    // out 只在上一场出现：名字/号码按 id 现查 player 表，位置取上一场
    expect(named(diff.outStarters)).toEqual([
      [109, "红10", "10", "ST"],
      [110, "红11", "11", "LW"],
    ]);
    // in 取本场 DTO 的人：名字/号码/位置都是本场的
    expect(named(diff.inStarters)).toEqual([
      [111, "红12", "12", "ST"],
      [112, "红13", "13", "LW"],
    ]);
    expect(diff.inBench).toEqual([]);
    expect(diff.outBench).toEqual([]);
    expect(diff.formChanged).toBe(false);
  });
});
