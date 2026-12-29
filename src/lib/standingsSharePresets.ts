// 积分榜分享卡列预设、自定义列与 TableCardData 纯函数库：
// 列定义/系统预设、按选中列裁剪分享卡数据、个人预设读写 localStorage（受控 storage 便于单测）。
import type { StandingGroupDTO, StandingRowDTO } from "../../shared/types";
import type { TableCardData } from "./share";

export type ColumnKey =
  | "rank"
  | "team"
  | "played"
  | "won"
  | "drawn"
  | "lost"
  | "gf"
  | "ga"
  | "gd"
  | "pts"
  | "form"
  | "next";

export interface StandingsShareColumn {
  key: ColumnKey;
  label: string;
  weight: number;
  locked: boolean;
}

export interface StandingsSharePreset {
  id: string;
  name: string;
  columns: ColumnKey[];
}

// 固定顺序 + 分享卡列宽权重（沿用既有分享卡权重；权重和 + 96 即画布宽度）
export const STANDINGS_SHARE_COLUMNS: readonly StandingsShareColumn[] = [
  { key: "rank", label: "#", weight: 40, locked: true },
  { key: "team", label: "球队", weight: 230, locked: true },
  { key: "played", label: "赛", weight: 54.5, locked: true },
  { key: "won", label: "胜", weight: 54.5, locked: false },
  { key: "drawn", label: "平", weight: 54.5, locked: false },
  { key: "lost", label: "负", weight: 54.5, locked: false },
  { key: "gf", label: "进", weight: 54.5, locked: false },
  { key: "ga", label: "失", weight: 54.5, locked: false },
  { key: "gd", label: "净", weight: 52, locked: false },
  { key: "pts", label: "积分", weight: 61, locked: true },
  { key: "form", label: "近 5 场", weight: 84, locked: false },
  { key: "next", label: "下轮", weight: 64, locked: false },
];

export const LOCKED_COLUMN_KEYS: readonly ColumnKey[] = STANDINGS_SHARE_COLUMNS.filter(
  (c) => c.locked,
).map((c) => c.key);

export const SYSTEM_PRESETS: readonly StandingsSharePreset[] = [
  { id: "full", name: "完整", columns: STANDINGS_SHARE_COLUMNS.map((c) => c.key) },
  {
    id: "standard",
    name: "标准",
    columns: ["rank", "team", "played", "won", "drawn", "lost", "gd", "pts"],
  },
  { id: "minimal", name: "极简", columns: ["rank", "team", "played", "pts"] },
];

export const PERSONAL_PRESETS_KEY = "whl.standingsSharePresets.v1";
export const MAX_PERSONAL_PRESETS = 20;
export const MIN_TABLE_CARD_WIDTH = 697;

// 两侧各 48 边距；与 share.ts 的 HEAD_X * 2 一致
const CARD_SIDE_PADDING = 96;
const RESERVED_PRESET_NAMES = new Set(["完整", "标准", "极简"]);

/** 清洗列选择：忽略未知/非字符串 key，强制补全锁定列，按固定顺序去重返回。 */
export function normalizeColumnKeys(keys: readonly string[]): ColumnKey[] {
  const wanted = new Set<string>();
  for (const k of keys) {
    if (typeof k === "string") wanted.add(k);
  }
  return STANDINGS_SHARE_COLUMNS.filter((c) => c.locked || wanted.has(c.key)).map((c) => c.key);
}

/** 实际展示列：清洗后，阶段已结束（showNext=false）时去掉「下轮」。 */
export function effectiveColumns(
  selectedKeys: readonly string[],
  showNext: boolean,
): StandingsShareColumn[] {
  const keys = new Set<ColumnKey>(normalizeColumnKeys(selectedKeys));
  if (!showNext) keys.delete("next");
  return STANDINGS_SHARE_COLUMNS.filter((c) => keys.has(c.key));
}

/** 画布宽度：96 + 有效列权重和，不低于最小宽度 697。 */
export function standingsCardWidth(selectedKeys: readonly string[], showNext: boolean): number {
  const sum = effectiveColumns(selectedKeys, showNext).reduce((acc, c) => acc + c.weight, 0);
  return Math.max(MIN_TABLE_CARD_WIDTH, Math.round(CARD_SIDE_PADDING + sum));
}

export interface StandingsShareInput {
  tournamentName: string;
  stageName: string;
  coverUrl?: string | null;
  url: string;
  showNext: boolean;
  groups: StandingGroupDTO[];
  zones?: TableCardData["zones"];
}

function standingCell(r: StandingRowDTO, key: ColumnKey): string {
  switch (key) {
    case "rank":
      return String(r.rank);
    case "team":
      return r.teamName;
    case "played":
      return String(r.played);
    case "won":
      return String(r.won);
    case "drawn":
      return String(r.drawn);
    case "lost":
      return String(r.lost);
    case "gf":
      return String(r.goalsFor);
    case "ga":
      return String(r.goalsAgainst);
    case "gd":
      return String(r.goalsFor - r.goalsAgainst);
    case "pts":
      return String(r.pts);
    case "form":
    case "next":
      // 近 5 场与下轮由 share.ts 按 formCol/badgeCol 画圆点/队徽，文本留空占位
      return "";
  }
}

function projectRows(rows: StandingRowDTO[], cols: StandingsShareColumn[]): string[][] {
  return rows.map((r) => cols.map((c) => standingCell(r, c.key)));
}

/** 按选中列裁剪当前阶段的分享卡数据（单表 rows / 多组 groups、zones 原样透传）。 */
export function buildStandingsTableCardData(
  input: StandingsShareInput,
  selectedKeys: readonly string[],
): TableCardData {
  const cols = effectiveColumns(selectedKeys, input.showNext);
  const allRows = input.groups.flatMap((g) => g.rows);
  const indexOf = (key: ColumnKey): number => cols.findIndex((c) => c.key === key);
  const has = (key: ColumnKey): boolean => cols.some((c) => c.key === key);

  const data: TableCardData = {
    tournamentName: input.tournamentName,
    title: `${input.stageName}积分榜`,
    coverUrl: input.coverUrl ?? null,
    columns: cols.map((c) => c.label),
    colWidths: cols.map((c) => c.weight),
    width: standingsCardWidth(selectedKeys, input.showNext),
    url: input.url,
    nameCol: indexOf("team"),
    logoCol: indexOf("team"),
    strongCol: indexOf("pts"),
    logos: allRows.map((r) => r.teamLogoUrl),
  };
  if (has("form")) {
    data.formCol = indexOf("form");
    data.forms = allRows.map((r) => r.form ?? []);
  }
  if (has("next")) {
    data.badgeCol = indexOf("next");
    data.badges = allRows.map((r) =>
      r.nextOpponent
        ? { name: r.nextOpponent.teamName, logoUrl: r.nextOpponent.teamLogoUrl }
        : null,
    );
  }
  if (input.groups.length > 1) {
    data.groups = input.groups.map((g) => ({
      label: `${g.name || "-"} 组`,
      rows: projectRows(g.rows, cols),
    }));
  } else {
    data.rows = projectRows(allRows, cols);
  }
  if (input.zones !== undefined) data.zones = input.zones;
  return data;
}

export type PersonalPresetStorage = Pick<Storage, "getItem"> | null | undefined;
export type PersonalPresetWriteStorage = Pick<Storage, "getItem" | "setItem"> | null | undefined;

function isValidPresetName(name: string): boolean {
  return name.length >= 1 && name.length <= 12 && !RESERVED_PRESET_NAMES.has(name);
}

/** 读取个人预设：坏 JSON/非数组/坏条目都忽略，返回清洗后的有效列表（最多 20 条）。 */
export function loadPersonalPresets(storage: PersonalPresetStorage): StandingsSharePreset[] {
  if (!storage) return [];
  let parsed: unknown;
  try {
    const raw = storage.getItem(PERSONAL_PRESETS_KEY);
    if (raw == null) return [];
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: StandingsSharePreset[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (out.length >= MAX_PERSONAL_PRESETS) break;
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string") continue;
    const id = rec.id.trim();
    if (!id || seen.has(id)) continue;
    if (typeof rec.name !== "string") continue;
    const name = rec.name.trim();
    if (!isValidPresetName(name)) continue;
    if (!Array.isArray(rec.columns)) continue;
    seen.add(id);
    out.push({ id, name, columns: normalizeColumnKeys(rec.columns) });
  }
  return out;
}

export type SavePresetResult =
  | { ok: true; preset: StandingsSharePreset; presets: StandingsSharePreset[] }
  | { ok: false; error: string };

/** 保存个人预设：带 id 时必须命中已有条目并更新（保留 id），无 id 时按名称新建。 */
export function savePersonalPreset(
  storage: PersonalPresetWriteStorage,
  input: { id?: string; name: string; columns: readonly string[] },
): SavePresetResult {
  if (!storage) return { ok: false, error: "当前浏览器不支持保存预设" };
  const name = input.name.trim();
  if (!name) return { ok: false, error: "请输入预设名称" };
  if (name.length > 12) return { ok: false, error: "预设名称最多 12 个字" };
  if (RESERVED_PRESET_NAMES.has(name)) {
    return { ok: false, error: "「完整」「标准」「极简」是系统预设名，请换一个" };
  }

  const presets = loadPersonalPresets(storage);
  const inputId = typeof input.id === "string" ? input.id.trim() : "";

  let targetIndex = -1;
  if (inputId) {
    targetIndex = presets.findIndex((p) => p.id === inputId);
    if (targetIndex < 0) return { ok: false, error: "预设不存在，请刷新后重试" };
    if (presets.some((p, i) => i !== targetIndex && p.name === name)) {
      return { ok: false, error: "已有同名个人预设" };
    }
  } else {
    if (presets.some((p) => p.name === name)) {
      return { ok: false, error: "已有同名个人预设" };
    }
    if (presets.length >= MAX_PERSONAL_PRESETS) {
      return { ok: false, error: "最多保存 20 个个人预设，请先删除不用的预设" };
    }
  }

  const preset: StandingsSharePreset = {
    id:
      targetIndex >= 0
        ? presets[targetIndex].id
        : `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    columns: normalizeColumnKeys(input.columns),
  };
  const next = presets.slice();
  if (targetIndex >= 0) next[targetIndex] = preset;
  else next.push(preset);

  try {
    storage.setItem(PERSONAL_PRESETS_KEY, JSON.stringify(next));
  } catch {
    return { ok: false, error: "保存失败，请检查浏览器存储权限" };
  }
  return { ok: true, preset, presets: next };
}

export type DeletePresetResult =
  | { ok: true; presets: StandingsSharePreset[] }
  | { ok: false; error: string };

/** 删除个人预设：id 不存在视为成功，原样返回当前列表。 */
export function deletePersonalPreset(
  storage: PersonalPresetWriteStorage,
  id: string,
): DeletePresetResult {
  if (!storage) return { ok: false, error: "当前浏览器不支持保存预设" };
  const presets = loadPersonalPresets(storage).filter((p) => p.id !== id);
  try {
    storage.setItem(PERSONAL_PRESETS_KEY, JSON.stringify(presets));
  } catch {
    return { ok: false, error: "删除失败，请检查浏览器存储权限" };
  }
  return { ok: true, presets };
}
