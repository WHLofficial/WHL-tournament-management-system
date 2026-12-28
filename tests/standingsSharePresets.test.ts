// 积分榜分享卡列预设/自定义列纯函数：列定义、系统预设、TableCardData 生成、个人预设存储。
import { describe, expect, it } from "vitest";
import type { StandingGroupDTO, StandingRowDTO } from "../shared/types";
import type { TableCardData } from "../src/lib/share";
import {
  LOCKED_COLUMN_KEYS,
  MAX_PERSONAL_PRESETS,
  MIN_TABLE_CARD_WIDTH,
  PERSONAL_PRESETS_KEY,
  STANDINGS_SHARE_COLUMNS,
  SYSTEM_PRESETS,
  buildStandingsTableCardData,
  deletePersonalPreset,
  effectiveColumns,
  loadPersonalPresets,
  normalizeColumnKeys,
  savePersonalPreset,
  standingsCardWidth,
} from "../src/lib/standingsSharePresets";

function row(overrides: Partial<StandingRowDTO> = {}): StandingRowDTO {
  return {
    entryId: 1,
    teamId: 1,
    teamName: "阿森纳",
    teamLogoUrl: "/logo/a.png",
    seed: 1,
    played: 10,
    won: 7,
    drawn: 2,
    lost: 1,
    goalsFor: 21,
    goalsAgainst: 9,
    penWon: 0,
    penLost: 0,
    pts: 23,
    pointsDeducted: 0,
    carriedPts: 0,
    form: ["W", "W", "D", "L", "W"],
    nextOpponent: { teamId: 2, teamName: "切尔西", teamLogoUrl: "/logo/c.png" },
    rank: 1,
    ...overrides,
  };
}

function group(name: string, rows: StandingRowDTO[]): StandingGroupDTO {
  return { groupId: null, name, rows };
}

function makeStorage(initial?: string, opts: { failSet?: boolean } = {}) {
  let value = initial;
  return {
    getItem(key: string): string | null {
      return key === PERSONAL_PRESETS_KEY ? (value ?? null) : null;
    },
    setItem(key: string, next: string): void {
      if (opts.failSet) throw new Error("QuotaExceededError");
      if (key === PERSONAL_PRESETS_KEY) value = next;
    },
    peek(): string | undefined {
      return value;
    },
  };
}

describe("STANDINGS_SHARE_COLUMNS", () => {
  it("固定顺序、标签、权重与锁定标记与 spec 一致", () => {
    expect(STANDINGS_SHARE_COLUMNS.map((c) => [c.key, c.label, c.weight, c.locked])).toEqual([
      ["rank", "#", 40, true],
      ["team", "球队", 230, true],
      ["played", "赛", 54.5, true],
      ["won", "胜", 54.5, false],
      ["drawn", "平", 54.5, false],
      ["lost", "负", 54.5, false],
      ["gf", "进", 54.5, false],
      ["ga", "失", 54.5, false],
      ["gd", "净", 52, false],
      ["pts", "积分", 61, true],
      ["form", "近 5 场", 84, false],
      ["next", "下轮", 64, false],
    ]);
    expect(LOCKED_COLUMN_KEYS).toEqual(["rank", "team", "played", "pts"]);
  });
});

describe("SYSTEM_PRESETS", () => {
  it("顺序、名称与列集合与 spec 一致", () => {
    expect(SYSTEM_PRESETS.map((p) => [p.id, p.name])).toEqual([
      ["full", "完整"],
      ["standard", "标准"],
      ["minimal", "极简"],
    ]);
    expect(SYSTEM_PRESETS[0].columns).toEqual([
      "rank",
      "team",
      "played",
      "won",
      "drawn",
      "lost",
      "gf",
      "ga",
      "gd",
      "pts",
      "form",
      "next",
    ]);
    expect(SYSTEM_PRESETS[1].columns).toEqual([
      "rank",
      "team",
      "played",
      "won",
      "drawn",
      "lost",
      "gd",
      "pts",
    ]);
    expect(SYSTEM_PRESETS[2].columns).toEqual(["rank", "team", "played", "pts"]);
  });
});

describe("standingsCardWidth / effectiveColumns / normalizeColumnKeys", () => {
  it("三套系统预设的自动宽度（含已完赛完整预设去下轮）", () => {
    expect(MIN_TABLE_CARD_WIDTH).toBe(697);
    expect(standingsCardWidth(SYSTEM_PRESETS[0].columns, true)).toBe(954);
    expect(standingsCardWidth(SYSTEM_PRESETS[0].columns, false)).toBe(890);
    expect(standingsCardWidth(SYSTEM_PRESETS[1].columns, true)).toBe(697);
    expect(standingsCardWidth(SYSTEM_PRESETS[2].columns, true)).toBe(697);
  });

  it("空选从零开始仍补全锁定列；乱序重复未知 key 清洗为固定顺序；showNext=false 去掉 next", () => {
    expect(effectiveColumns([], true).map((c) => c.key)).toEqual([
      "rank",
      "team",
      "played",
      "pts",
    ]);
    expect(
      effectiveColumns(["next", "unknown", "team", "rank", "team", "pts"], true).map(
        (c) => c.key,
      ),
    ).toEqual(["rank", "team", "played", "pts", "next"]);
    expect(
      effectiveColumns(["rank", "team", "played", "pts", "next"], false).map((c) => c.key),
    ).toEqual(["rank", "team", "played", "pts"]);
  });

  it("normalizeColumnKeys 忽略非字符串/未知 key、自动补全锁定列并去重", () => {
    expect(normalizeColumnKeys([])).toEqual(["rank", "team", "played", "pts"]);
    expect(
      normalizeColumnKeys([
        "pts",
        "team",
        "unknown",
        "team",
        "rank",
        123 as unknown as string,
        null as unknown as string,
        "next",
      ]),
    ).toEqual(["rank", "team", "played", "pts", "next"]);
  });

  it("任意列组合宽度不低于最小宽度 697", () => {
    expect(standingsCardWidth([], true)).toBe(697);
    expect(standingsCardWidth(["gd"], true)).toBe(697);
    expect(MIN_TABLE_CARD_WIDTH).toBe(697);
  });
});

describe("buildStandingsTableCardData 单表", () => {
  const rows = [
    row(),
    row({
      entryId: 2,
      teamId: 3,
      teamName: "利物浦",
      teamLogoUrl: "/logo/l.png",
      rank: 2,
      played: 10,
      won: 6,
      drawn: 3,
      lost: 1,
      goalsFor: 18,
      goalsAgainst: 10,
      pts: 21,
      form: ["D", "W"],
      nextOpponent: null,
    }),
  ];
  const selected = ["rank", "team", "played", "won", "gf", "ga", "gd", "pts", "form", "next"];
  const zones: NonNullable<TableCardData["zones"]> = {
    style: "strip",
    rowColors: ["#0e7a46", null],
    legend: [{ color: "#0e7a46", name: "晋级", range: "1" }],
    dividers: [],
  };

  it("列/权重/宽度/关键列索引/行数据/圆点与队徽数据对齐", () => {
    const data = buildStandingsTableCardData(
      {
        tournamentName: "WHL 2026",
        stageName: "A组",
        url: "https://example.com/s",
        showNext: true,
        groups: [group("A", rows)],
        zones,
      },
      selected,
    );

    expect(data.columns).toEqual([
      "#",
      "球队",
      "赛",
      "胜",
      "进",
      "失",
      "净",
      "积分",
      "近 5 场",
      "下轮",
    ]);
    expect(data.colWidths).toEqual([40, 230, 54.5, 54.5, 54.5, 54.5, 52, 61, 84, 64]);
    expect(data.width).toBe(standingsCardWidth(selected, true));
    expect(data.width).toBe(845);
    expect(data.nameCol).toBe(1);
    expect(data.logoCol).toBe(1);
    expect(data.strongCol).toBe(7);
    expect(data.formCol).toBe(8);
    expect(data.badgeCol).toBe(9);

    expect(data.rows).toEqual([
      ["1", "阿森纳", "10", "7", "21", "9", "12", "23", "", ""],
      ["2", "利物浦", "10", "6", "18", "10", "8", "21", "", ""],
    ]);
    for (const r of data.rows ?? []) {
      for (const cell of r) expect(typeof cell).toBe("string");
    }

    expect(data.logos).toEqual(["/logo/a.png", "/logo/l.png"]);
    expect(data.forms).toEqual([
      ["W", "W", "D", "L", "W"],
      ["D", "W"],
    ]);
    expect(data.badges).toEqual([
      { name: "切尔西", logoUrl: "/logo/c.png" },
      null,
    ]);

    expect(data.title).toBe("A组积分榜");
    expect(data.tournamentName).toBe("WHL 2026");
    expect(data.coverUrl).toBeNull();
    expect(data.url).toBe("https://example.com/s");
    expect(data.zones).toBe(zones);
    expect(data.groups).toBeUndefined();
  });

  it("显式 coverUrl 透传", () => {
    const data = buildStandingsTableCardData(
      {
        tournamentName: "WHL",
        stageName: "循环赛",
        coverUrl: "/cover.png",
        url: "u",
        showNext: true,
        groups: [group("", rows)],
      },
      ["rank", "team", "played", "pts"],
    );
    expect(data.coverUrl).toBe("/cover.png");
    expect(data.title).toBe("循环赛积分榜");
  });

  it("选中 form 时缺少 form 字段的行在 forms 中对应空数组", () => {
    const noForm = row();
    delete noForm.form;
    const data = buildStandingsTableCardData(
      {
        tournamentName: "WHL",
        stageName: "循环赛",
        url: "u",
        showNext: true,
        groups: [group("", [noForm])],
      },
      ["rank", "team", "played", "pts", "form"],
    );
    expect(data.formCol).toBe(4);
    expect(data.forms).toEqual([[]]);
  });

  it("未选 form/next 时不写 formCol/forms/badgeCol/badges", () => {
    const data = buildStandingsTableCardData(
      {
        tournamentName: "WHL",
        stageName: "循环赛",
        url: "u",
        showNext: true,
        groups: [group("", rows)],
      },
      ["rank", "team", "played", "pts"],
    );
    expect(data.columns).toEqual(["#", "球队", "赛", "积分"]);
    expect(data.colWidths).toEqual([40, 230, 54.5, 61]);
    expect(data.width).toBe(697);
    expect(data.formCol).toBeUndefined();
    expect(data.forms).toBeUndefined();
    expect(data.badgeCol).toBeUndefined();
    expect(data.badges).toBeUndefined();
    expect("formCol" in data).toBe(false);
    expect("forms" in data).toBe(false);
    expect("badgeCol" in data).toBe(false);
    expect("badges" in data).toBe(false);
    expect(data.rows).toEqual([
      ["1", "阿森纳", "10", "23"],
      ["2", "利物浦", "10", "21"],
    ]);
  });

  it("showNext=false 且选中含 next 时不含下轮列、无 badgeCol/badges", () => {
    const data = buildStandingsTableCardData(
      {
        tournamentName: "WHL",
        stageName: "循环赛",
        url: "u",
        showNext: false,
        groups: [group("", rows)],
      },
      ["rank", "team", "played", "pts", "form", "next"],
    );
    expect(data.columns).toEqual(["#", "球队", "赛", "积分", "近 5 场"]);
    expect(data.colWidths).toEqual([40, 230, 54.5, 61, 84]);
    expect(data.width).toBe(697);
    expect(data.formCol).toBe(4);
    expect(data.forms).toEqual([
      ["W", "W", "D", "L", "W"],
      ["D", "W"],
    ]);
    expect(data.badgeCol).toBeUndefined();
    expect(data.badges).toBeUndefined();
    expect("badgeCol" in data).toBe(false);
    expect("badges" in data).toBe(false);
  });
});

describe("buildStandingsTableCardData 多组", () => {
  it("多组按组输出 groups、扁平数据对齐且 zones 同一引用", () => {
    const aRows = [
      row({ entryId: 1, teamName: "A1", teamLogoUrl: "/a1.png", rank: 1 }),
      row({ entryId: 2, teamName: "A2", teamLogoUrl: "/a2.png", rank: 2, nextOpponent: null }),
    ];
    const bRows = [row({ entryId: 3, teamName: "B1", teamLogoUrl: "/b1.png", rank: 1, form: ["L"] })];
    const emptyRows = [
      row({
        entryId: 4,
        teamName: "C1",
        teamLogoUrl: null,
        rank: 1,
        form: [],
        nextOpponent: { teamId: 9, teamName: "对手", teamLogoUrl: null },
      }),
    ];
    const zones: NonNullable<TableCardData["zones"]> = {
      style: "divider",
      rowColors: [null, null, null, null],
      legend: [],
      dividers: [{ afterRow: 1, color: "#1971c2", name: "淘汰线" }],
    };
    const selected = ["rank", "team", "played", "pts", "form", "next"];
    const data = buildStandingsTableCardData(
      {
        tournamentName: "WHL",
        stageName: "小组赛",
        url: "https://example.com/g",
        showNext: true,
        groups: [group("A", aRows), group("B", bRows), group("", emptyRows)],
        zones,
      },
      selected,
    );

    expect(data.columns).toEqual(["#", "球队", "赛", "积分", "近 5 场", "下轮"]);
    expect(data.rows).toBeUndefined();
    expect("rows" in data).toBe(false);
    expect(data.groups?.map((g) => g.label)).toEqual(["A 组", "B 组", "- 组"]);
    expect(data.groups?.map((g) => g.rows.length)).toEqual([2, 1, 1]);
    expect(data.groups?.[0].rows).toEqual([
      ["1", "A1", "10", "23", "", ""],
      ["2", "A2", "10", "23", "", ""],
    ]);
    expect(data.groups?.[2].rows).toEqual([["1", "C1", "10", "23", "", ""]]);
    for (const g of data.groups ?? []) {
      for (const r of g.rows) {
        expect(r.length).toBe(data.columns.length);
        for (const cell of r) expect(typeof cell).toBe("string");
      }
    }
    expect(data.nameCol).toBe(1);
    expect(data.logoCol).toBe(1);
    expect(data.strongCol).toBe(3);
    expect(data.formCol).toBe(4);
    expect(data.badgeCol).toBe(5);
    expect(data.logos).toEqual(["/a1.png", "/a2.png", "/b1.png", null]);
    expect(data.forms).toEqual([
      ["W", "W", "D", "L", "W"],
      ["W", "W", "D", "L", "W"],
      ["L"],
      [],
    ]);
    expect(data.badges).toEqual([
      { name: "切尔西", logoUrl: "/logo/c.png" },
      null,
      { name: "切尔西", logoUrl: "/logo/c.png" },
      { name: "对手", logoUrl: null },
    ]);
    expect(data.zones).toBe(zones);
  });
});

describe("loadPersonalPresets", () => {
  it("无 storage / getItem 抛错 / 坏 JSON / 非数组都返回空数组", () => {
    expect(loadPersonalPresets(null)).toEqual([]);
    expect(loadPersonalPresets(undefined)).toEqual([]);
    expect(
      loadPersonalPresets({
        getItem() {
          throw new Error("denied");
        },
      }),
    ).toEqual([]);
    expect(loadPersonalPresets(makeStorage("{not json"))).toEqual([]);
    expect(loadPersonalPresets(makeStorage(JSON.stringify({ a: 1 })))).toEqual([]);
    expect(loadPersonalPresets(makeStorage(JSON.stringify("str")))).toEqual([]);
  });

  it("过滤坏条目、未知列/非字符串列、保留名、超长名、重复 id，并清洗锁定列顺序", () => {
    const raw = [
      {
        id: "p1",
        name: " 我的预设 ",
        columns: ["pts", "team", "unknown", 42, "rank", "next"],
      },
      null,
      "str",
      [],
      { name: "缺id", columns: ["rank"] },
      { id: "", name: "空id", columns: ["rank"] },
      { id: 12, name: "数字id", columns: ["rank"] },
      { id: "p2", name: "   ", columns: ["rank"] },
      { id: "p3", name: "一二三四五六七八九十十一十", columns: ["rank"] },
      { id: "p4", name: "完整", columns: ["rank"] },
      { id: "p5", name: "标准", columns: ["rank"] },
      { id: "p6", name: "极简", columns: ["rank"] },
      { id: "p1", name: "重复id", columns: ["rank", "team", "played", "pts"] },
      { id: "p7", name: "列不是数组", columns: "rank" },
      { id: "p8", name: "一二三四五六七八九十十一", columns: ["gd"] },
    ];
    const loaded = loadPersonalPresets(makeStorage(JSON.stringify(raw)));
    expect(loaded).toEqual([
      {
        id: "p1",
        name: "我的预设",
        columns: ["rank", "team", "played", "pts", "next"],
      },
      {
        id: "p8",
        name: "一二三四五六七八九十十一",
        columns: ["rank", "team", "played", "gd", "pts"],
      },
    ]);
  });

  it("缺 name 或 name 非字符串的条目被丢弃", () => {
    const raw = [
      { id: "p-missing", columns: ["rank", "team", "played", "pts"] },
      { id: "p-number", name: 123, columns: ["rank", "team", "played", "pts"] },
      { id: "p-null", name: null, columns: ["rank", "team", "played", "pts"] },
      { id: "p-ok", name: "保留", columns: ["rank", "team", "played", "pts"] },
    ];
    expect(loadPersonalPresets(makeStorage(JSON.stringify(raw)))).toEqual([
      { id: "p-ok", name: "保留", columns: ["rank", "team", "played", "pts"] },
    ]);
  });

  it("超过 20 条只保留前 20", () => {
    const raw = Array.from({ length: 25 }, (_, i) => ({
      id: `p-${i}`,
      name: `预设${i}`,
      columns: ["rank", "team", "played", "pts"],
    }));
    const loaded = loadPersonalPresets(makeStorage(JSON.stringify(raw)));
    expect(loaded).toHaveLength(MAX_PERSONAL_PRESETS);
    expect(loaded.map((p) => p.id)).toEqual(raw.slice(0, 20).map((p) => p.id));
  });
});

describe("savePersonalPreset", () => {
  it("无 storage 返回不支持保存", () => {
    expect(savePersonalPreset(null, { name: "甲", columns: ["rank"] })).toEqual({
      ok: false,
      error: "当前浏览器不支持保存预设",
    });
  });

  it("名称为空/超长/保留名返回精确错误文案", () => {
    const storage = makeStorage();
    expect(savePersonalPreset(storage, { name: "   ", columns: ["rank"] })).toEqual({
      ok: false,
      error: "请输入预设名称",
    });
    expect(
      savePersonalPreset(storage, {
        name: "一二三四五六七八九十十一十",
        columns: ["rank"],
      }),
    ).toEqual({ ok: false, error: "预设名称最多 12 个字" });
    for (const reserved of ["完整", "标准", "极简", " 完整 "]) {
      expect(savePersonalPreset(storage, { name: reserved, columns: ["rank"] })).toEqual({
        ok: false,
        error: "「完整」「标准」「极简」是系统预设名，请换一个",
      });
    }
    expect(storage.peek()).toBeUndefined();
  });

  it("新建生成 p- 前缀 id、清洗列且保留下轮意图、写入后可重新 load", () => {
    const storage = makeStorage();
    const res = savePersonalPreset(storage, {
      name: " 我的预设 ",
      columns: ["next", "unknown", "team", "rank", "pts", "team"],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.preset.id.startsWith("p-")).toBe(true);
    expect(res.preset.name).toBe("我的预设");
    expect(res.preset.columns).toEqual(["rank", "team", "played", "pts", "next"]);
    expect(res.presets).toEqual([res.preset]);
    expect(loadPersonalPresets(storage)).toEqual([res.preset]);
    expect(storage.peek()).toBe(JSON.stringify([res.preset]));
  });

  it("无 id 新建可并存多条不同名预设", () => {
    const storage = makeStorage();
    const a = savePersonalPreset(storage, { name: "甲", columns: ["rank", "team", "played", "pts"] });
    const b = savePersonalPreset(storage, { name: "乙", columns: ["rank", "team", "played", "won", "pts"] });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.preset.id).not.toBe(b.preset.id);
    expect(loadPersonalPresets(storage).map((p) => p.name)).toEqual(["甲", "乙"]);
    expect(loadPersonalPresets(storage)).toHaveLength(2);
  });

  it("无 id 新建同名直接报错且不改存储", () => {
    const storage = makeStorage();
    const first = savePersonalPreset(storage, { name: "甲", columns: ["rank", "team", "played", "pts"] });
    expect(first.ok).toBe(true);
    const before = storage.peek();
    expect(savePersonalPreset(storage, { name: " 甲 ", columns: ["rank", "team", "played", "won", "pts"] }))
      .toEqual({ ok: false, error: "已有同名个人预设" });
    expect(storage.peek()).toBe(before);
    expect(loadPersonalPresets(storage)).toHaveLength(1);
  });

  it("按 id 更新保留 id，改列与改名均可；改名撞他条同名报错", () => {
    const storage = makeStorage();
    const a = savePersonalPreset(storage, { name: "甲", columns: ["rank", "team", "played", "pts"] });
    const b = savePersonalPreset(storage, { name: "乙", columns: ["rank", "team", "played", "pts"] });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    const unchanged = savePersonalPreset(storage, {
      id: a.preset.id,
      name: "甲",
      columns: ["rank", "team", "played", "pts"],
    });
    expect(unchanged.ok).toBe(true);
    if (!unchanged.ok) return;
    expect(unchanged.preset.id).toBe(a.preset.id);

    const updated = savePersonalPreset(storage, {
      id: a.preset.id,
      name: "甲改",
      columns: ["rank", "team", "played", "won", "pts"],
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.preset.id).toBe(a.preset.id);
    expect(updated.preset.name).toBe("甲改");
    expect(updated.preset.columns).toEqual(["rank", "team", "played", "won", "pts"]);
    expect(updated.presets).toHaveLength(2);
    expect(loadPersonalPresets(storage)).toEqual(updated.presets);

    const before = storage.peek();
    expect(savePersonalPreset(storage, { id: b.preset.id, name: "甲改", columns: ["rank"] }))
      .toEqual({ ok: false, error: "已有同名个人预设" });
    expect(storage.peek()).toBe(before);
  });

  it("按不存在的 id 更新报错且不改存储", () => {
    const storage = makeStorage();
    savePersonalPreset(storage, { name: "甲", columns: ["rank", "team", "played", "pts"] });
    const before = storage.peek();
    expect(savePersonalPreset(storage, { id: "p-missing", name: "乙", columns: ["rank", "team", "played", "pts"] }))
      .toEqual({ ok: false, error: "预设不存在，请刷新后重试" });
    expect(storage.peek()).toBe(before);
  });

  it("按 id 改名与另一条已有预设同名时返回冲突错误且不改存储", () => {
    const storage = makeStorage();
    const a = savePersonalPreset(storage, {
      name: "甲",
      columns: ["rank", "team", "played", "pts"],
    });
    const b = savePersonalPreset(storage, {
      name: "乙",
      columns: ["rank", "team", "played", "pts"],
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    const before = storage.peek();
    expect(
      savePersonalPreset(storage, { id: b.preset.id, name: "甲", columns: ["rank"] }),
    ).toEqual({ ok: false, error: "已有同名个人预设" });
    expect(storage.peek()).toBe(before);
  });

  it("已有 20 条时新建返回上限错误，但覆盖更新仍可保存", () => {
    const initial = Array.from({ length: MAX_PERSONAL_PRESETS }, (_, i) => ({
      id: `p-${i}`,
      name: `预设${i}`,
      columns: ["rank", "team", "played", "pts"],
    }));
    const storage = makeStorage(JSON.stringify(initial));
    expect(
      savePersonalPreset(storage, { name: "第二十一条", columns: ["rank"] }),
    ).toEqual({
      ok: false,
      error: "最多保存 20 个个人预设，请先删除不用的预设",
    });
    const updated = savePersonalPreset(storage, {
      id: "p-0",
      name: "改过的名字",
      columns: ["rank", "team", "played", "pts", "next"],
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.presets).toHaveLength(MAX_PERSONAL_PRESETS);
    expect(updated.presets[0].name).toBe("改过的名字");
  });

  it("setItem 抛错返回保存失败且原 storage 值未变", () => {
    const initial = JSON.stringify([
      { id: "p-0", name: "旧", columns: ["rank", "team", "played", "pts"] },
    ]);
    const storage = makeStorage(initial, { failSet: true });
    expect(
      savePersonalPreset(storage, { name: "新", columns: ["rank", "team", "played", "pts"] }),
    ).toEqual({ ok: false, error: "保存失败，请检查浏览器存储权限" });
    expect(storage.peek()).toBe(initial);
  });
});

describe("deletePersonalPreset", () => {
  it("删除后 load 不再含该条；不存在的 id 视为成功原样返回", () => {
    const storage = makeStorage();
    const a = savePersonalPreset(storage, {
      name: "甲",
      columns: ["rank", "team", "played", "pts"],
    });
    const b = savePersonalPreset(storage, {
      name: "乙",
      columns: ["rank", "team", "played", "pts"],
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    const del = deletePersonalPreset(storage, a.preset.id);
    expect(del).toEqual({ ok: true, presets: [b.preset] });
    expect(loadPersonalPresets(storage)).toEqual([b.preset]);

    const missing = deletePersonalPreset(storage, "p-missing");
    expect(missing).toEqual({ ok: true, presets: [b.preset] });
  });

  it("无 storage / setItem 抛错返回精确中文错误", () => {
    expect(deletePersonalPreset(null, "p-0")).toEqual({
      ok: false,
      error: "当前浏览器不支持保存预设",
    });
    const storage = makeStorage(
      JSON.stringify([{ id: "p-0", name: "旧", columns: ["rank", "team", "played", "pts"] }]),
      { failSet: true },
    );
    expect(deletePersonalPreset(storage, "p-0")).toEqual({
      ok: false,
      error: "删除失败，请检查浏览器存储权限",
    });
  });
});
