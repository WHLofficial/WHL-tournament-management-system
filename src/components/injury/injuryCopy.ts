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
    returningUnit: (week: number | null) => (week == null ? "人 · —" : `人 · 第 ${week} 周`),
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

  // lifecycle spec §11.6：状态徽标追加文案（awaiting / active 的补充原因）。
  stateAwaiting: "待排期",
  stateAwaitingManual: "待排期（手动）",
  stateAwaitingPaused: "待排期（已暂停）",
  stateAwaitingLive: "待补行（有进行中）",
  stateManualNoReturn: "无复出日（手动）",
  stateMissingDuration: "缺伤停天数",
  stateLegacy: "存量待回填",

  backlog: {
    badge: (n: number) => `${n} 场未记录`,
    title: (live: number, finished: number) => `进行中 ${live} 场 / 已完赛 ${finished} 场`,
    window: (live: number, finished: number) =>
      `窗口内还有 ${live} 场进行中、${finished} 场已完赛没有缺阵记录。`,
    live: (n: number) => `${n} 场进行中还没有缺阵记录，重算会补行并冻结。`,
    finished: (m: number) => `${m} 场已完赛没有缺阵记录，可用「补录已完赛场次」补。`,
  },

  heal: {
    trigger: "标记伤愈",
    undo: "撤销伤愈",
    confirm: "标记伤愈后不再计入伤停统计；已开赛/已完赛的缺阵历史保留。继续？",
    confirmVoid: (m: number) =>
      `将作废 ${m} 场未开打的缺阵记录（保留已开赛/已完赛）。继续？`,
    voided: (m: number) => `已作废 ${m} 场未开打的缺阵记录。`,
    undoConfirm: "撤销伤愈后会重新按赛历显示伤停状态。继续？",
    auto: "自动伤愈",
    manual: "手动伤愈",
    legacy: "存量结案",
    conflict: (n: number) =>
      `窗口内仍有 ${n} 场未开打/进行中且没有缺阵记录；已伤愈记录不会自动撤销，也不会自动补行。`,
    voidResidual: (m: number) => `还有 ${m} 场未开打的缺阵记录未作废，请再次标记伤愈。`,
    manualHint: "手动登记不会自动结案；需要时请手动标记伤愈。",
    paused: "已暂停自动伤愈；重算或保存自动模式后恢复。",
    reopened: "已重新打开这条登记（缺阵集合有变化）。",
    reopenWarn: "已伤愈，改场次会重新打开。",
  },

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
    currentTeam: (name: string) => `现队：${name}`,
    extraMisses: (n: number) => `另有 ${n} 场已登记，不在当前候选`,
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
    poolEmpty: (maxOutDays: number) =>
      `当前天数没有匹配伤名。请把伤停天数改到 1–${maxOutDays} 天，或补充伤病库。`,
    pickName: "请选择伤名后再保存。",
    noCandidates: "该队还没有比赛，缺阵场次可以之后再补。",
    seasonMappingMissing: "该事件比赛缺少赛季映射，无法自动展开；请手动勾选。",
    kickoffMissing: "该事件比赛缺少开球时间，无法自动展开；请手动勾选。",
    noMatchesInWindow: "该窗口没有比赛。",
    fallback: "random.org 不可用，已用本地随机。",
    manualNoReturn: "无复出日，可手动标记伤愈。",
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
    note: "只替换未开打/进行中的自动场次；自动伤愈可能被撤销或写入，不改伤停天数。",
    confirm: "确认重算",
    added: "新增",
    removed: "移除",
    manual: "手动勾选的登记不能按赛历重算。",
    urgent: "立即重算",
    diff: (added: number, removed: number) => `新增 ${added} 场，移除 ${removed} 场`,
    frozen: "已开打的场次会保留，不参与增删。",
    skipped: (n: number) => `${n} 场已开打/已完赛，未按计划写入。`,
    partial: "还有场次未处理完，稍后自动继续；可再点一次重算。",
  },

  backfill: {
    trigger: "补录已完赛场次",
    confirm: "只补窗口内还没有缺阵行的已完赛比赛，不改已冻结记录。继续？",
  },

  progress: {
    outsideWindow: (n: number) => `含 ${n} 场窗口外手工勾选`,
  },

  save: {
    ignoredMiss: "自动登记只改备注时不会改缺阵集合。",
  },

  toast: {
    saved: "已保存伤停登记",
    created: "已创建伤停登记",
    revoked: "已撤销伤停登记",
    recalculatedDiff: (added: number, removed: number) =>
      `已按当前赛历重算：新增 ${added} 场，移除 ${removed} 场`,
    healed: "已标记伤愈",
    unhealed: "已撤销伤愈",
    backfilled: "已补录已完赛场次",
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
