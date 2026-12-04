// 伤停管理页文案（docs/superpowers/specs/2026-12-04-injury-management-ui-design.md §9 Copy Deck）。
// 除变量外逐字使用；组件里不要再散落字符串，避免与 spec 漂移。
import type { InjuryBodyPart, InjurySeverity } from "../../../shared/injuries";

export const COPY = {
  h1: "伤停管理",
  newInjury: "新建伤停登记",

  kpi: {
    activeLabel: "伤停中",
    activeUnit: "名球员",
    pendingLabel: "待建登记",
    pendingUnit: "条伤病事件",
    returningLabel: "本周复出",
    returningUnit: (week: number) => `人 · 第 ${week} 周`,
    autoLabel: "自动展开",
    autoUnit: "条登记",
    pendingAria: (n: number) => `查看 ${n} 条待建伤病登记`,
  },

  panelRecords: "伤停登记",
  panelPending: "待建登记",
  tabsLabel: "伤停登记筛选",
  tabs: {
    active: "伤停中",
    all: "全部",
    healed: "已伤愈",
  } as const,

  searchPlaceholder: "搜球员 / 球队 / 伤名",
  filterTournamentAll: "全部赛事",
  filterTeamAll: "全部球队",
  filterModeAll: "全部方式",
  reset: "重置",
  clearFilters: "清除筛选",

  table: {
    playerTeam: "球员 / 球队",
    injury: "伤情",
    out: "伤停",
    progress: "缺阵进度",
    mode: "方式",
    action: "操作",
    edit: "编辑登记",
    view: "查看登记",
  },

  pendingCreate: "建立登记",
  pendingEmptyTitle: "当前没有待建登记",
  pendingEmptyBody: "新的伤病事件出现后，会在这里等待建立伤停登记。",
  noPendingEvents: "当前没有待建登记的伤病事件",

  emptyTitle: "没有符合条件的伤停记录",
  emptyBody: "换个筛选条件，或直接新建一条伤停登记。",

  severity: {
    minor: "轻伤",
    major: "重伤",
  } satisfies Record<InjurySeverity, string>,

  modeAuto: "自动展开",
  modeManual: "手动勾选",
  healedBadge: "已伤愈",

  drawer: {
    close: "关闭",
    days: (n: number) => `${n} 天`,
    reRoll: "重新抽取",
    roll: "抽取伤病",
    rolling: "抽取中…",
    manualEntry: "手动填写",
    outDays: "伤停天数",
    injuryName: "伤名",
    daysFirst: "先填伤停天数，再选伤名。",
    note: "备注",
    candidateMeta: (days: number, count: number) => `${days} 天 · ${count} 个候选`,
    absentMatches: "缺阵场次",
    autoHint: (days: number) => `已按 ${days} 天自动勾选`,
    manualHint: "已改手动；保存后不再随赛历重算。",
    groupCount: (n: number) => `${n} 场`,
    sourceAuto: "自动展开",
    sourceManual: "手动勾选",
    footer: (mode: "auto" | "manual", days: number, count: number) =>
      `${mode === "auto" ? "自动展开" : "手动勾选"} · ${days} 天 · ${count} 场`,
    footerNoDays: (mode: "auto" | "manual", count: number) =>
      `${mode === "auto" ? "自动展开" : "手动勾选"} · — 天 · ${count} 场`,
    revoke: "撤销",
    cancel: "取消",
    save: "保存登记",
    saving: "保存中…",
  },

  hints: {
    poolEmpty: "当前天数没有匹配伤名。请调整伤停天数，或补充伤病库。",
    pickName: "请选择伤名后再保存。",
    noCandidates: "该队还没有比赛，缺阵场次可以之后再补。",
    seasonMappingMissing: "该事件比赛缺少赛季映射，无法自动展开；请手动勾选。",
    kickoffMissing: "该事件比赛缺少开球时间，无法自动展开；请手动勾选。",
    noMatchesInWindow: "该窗口没有比赛。",
    fallback: "random.org 不可用，已用本地随机。",
  },

  confirms: {
    dirtyClose: "有未保存的修改，确定关闭吗？",
    revoke: "撤销后不再计入伤停统计，确定撤销这条登记？",
    // 切回自动会覆盖手动勾选；spec §5.6 要求先确认，mockup 提供了这句确认文案。
    switchAuto: "切回自动会按当前天数重算缺阵场次，替换现有勾选。继续？",
  },

  recalc: {
    trigger: "按当前赛历重算",
    title: "按当前赛历重算",
    note: "只替换缺阵场次，不改伤停天数。",
    confirm: "确认重算",
    added: "新增",
    removed: "移除",
    manual: "手动勾选的登记不能按赛历重算。",
  },

  toast: {
    saved: "已保存伤停登记",
    created: "已创建伤停登记",
    revoked: "已撤销伤停登记",
    recalculated: "已按当前赛历重算",
  },

  selectEvent: "选择伤病事件",
  refresh: "刷新中…",
  retry: "重试",
  matchStatus: {
    pending: "未开打",
    live: "进行中",
    finished: "已完赛",
  } as const,
  home: "主场",
  away: "客场",
  vsTbd: "vs 待定",
} as const;

export const BODY_PART_LABELS: Record<InjuryBodyPart, string> = {
  head_face: "头面部",
  neck: "颈部",
  shoulder: "肩部",
  arm: "手臂",
  torso: "躯干",
  back: "背部",
  hip: "髋部",
  groin: "腹股沟",
  thigh: "大腿",
  knee: "膝部",
  lower_leg: "小腿",
  ankle: "踝部",
  foot: "足部",
  hand_wrist: "手腕",
  elbow: "肘部",
  other: "其他",
};
