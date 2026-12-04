// 伤病名库：静态编目（无隐藏状态），口径见
// docs/superpowers/specs/2026-12-01-injury-schedule-integration-design.md §8 / 附录 A。
//
// 目录从「伤名 + 档位 + 权重」改为「伤名 + 部位 + 类型 + 天区间 + 权重」：
// - 先抽 out_days，再在「minDays <= outDays <= maxDays」的 active 条目里按 weight 抽名；
// - weight 1–4 只表示发生频率（4 很常见、1 少见），不是严重度，也不参与天数计算；
// - 轻/重事件（injury_minor / injury_major）只决定 out_days 的分布，不决定候选名池。

export type InjurySeverity = "minor" | "major";

export type InjuryBodyPart =
  | "head_face"
  | "neck"
  | "shoulder"
  | "arm"
  | "torso"
  | "back"
  | "hip"
  | "groin"
  | "thigh"
  | "knee"
  | "lower_leg"
  | "ankle"
  | "foot"
  | "hand_wrist"
  | "elbow"
  | "other";

export type InjuryType =
  | "contusion"
  | "laceration"
  | "sprain"
  | "strain"
  | "tightness"
  | "tendinopathy"
  | "tear"
  | "fracture"
  | "stress_fracture"
  | "dislocation"
  | "concussion"
  | "cartilage"
  | "nerve"
  | "disc"
  | "hernia"
  | "impingement"
  | "overuse"
  | "inflammation"
  | "other";

export interface InjuryCatalogItem {
  name: string; // 唯一；旧记录改名后不强制迁移
  bodyPart: InjuryBodyPart;
  injuryType: InjuryType;
  minDays: number;
  maxDays: number;
  weight: number; // 1–4，发生频率，不是严重度
  active: boolean; // false = 只允许旧记录保留，不允许新选
}

/**
 * 兼容旧路由的查找结果：目录条目本身没有 severity（spec §8.1），
 * 但 `worker/routes/admin/injuries.ts` 仍按事件档位校验伤名，故只在查找时派生。
 * @deprecated 新写路径不再用 severity 选名；仅旧路由/旧面板过渡期使用。
 */
export interface InjuryCatalogLookup extends InjuryCatalogItem {
  severity: InjurySeverity;
}

/** 数据库 / 目录的硬上限：任何 out_days 都不得超过它。 */
export const INJURY_HARD_MAX_OUT_DAYS = 84;
/** 当前抽选开关：切 84 只改这一行（见 spec §8.1）。 */
export const INJURY_MAX_OUT_DAYS = 53;
/** 目录变更必须同步 +1；旧 draw.catalogVersion 不阻断读取。 */
export const INJURY_CATALOG_VERSION = 4;

export type InjuryDurationPolicy = "two_stage_53" | "buckets_84";

export type InjuryFallbackReason =
  | "timeout"
  | "http_500"
  | "rpc_error"
  | "quota_low"
  | "disabled";

/** draw 只是审计元数据，不参与复算；服务端不接受客户端用 draw 反推伤名/天数。 */
export interface InjuryDrawV2 {
  v: 2;
  catalogVersion: number;
  maxOutDays: 53 | 84;
  durationPolicy: InjuryDurationPolicy;
  durationFirst?: number;
  durationSecond?: number;
  durationTicket?: number;
  durationBucket?: string;
  nameTicket: number;
  nameTotal: number;
  namePoolCount: number;
  fallback?: InjuryFallbackReason;
  /** 读取时按当前目录版本计算，不落库；true = 该 draw 由旧目录版本抽出。 */
  catalogStale?: boolean;
  randomOrg?: {
    completionTime?: string;
    bitsUsed?: number;
    requestsLeft?: number;
  };
}

/** 目录空档（例如 outDays 无任何覆盖条目）：路由层映射为 500 catalog_gap。 */
export class InjuryCatalogGapError extends Error {
  readonly code = "catalog_gap";
  readonly outDays: number;

  constructor(outDays: number) {
    super(`catalog_gap: out_days=${outDays} 没有任何 active 伤名覆盖`);
    this.name = "InjuryCatalogGapError";
    this.outDays = outDays;
  }
}

// 137 条，与 spec 附录 A 逐行一致；全部 active。顺序即抽名累计顺序，不要随意重排。
export const INJURY_CATALOG: InjuryCatalogItem[] = [
  { name: "脑震荡", bodyPart: "head_face", injuryType: "concussion", minDays: 14, maxDays: 21, weight: 3, active: true },
  { name: "鼻骨骨折", bodyPart: "head_face", injuryType: "fracture", minDays: 7, maxDays: 14, weight: 1, active: true },
  { name: "眼眶骨折", bodyPart: "head_face", injuryType: "fracture", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "下颌骨骨折", bodyPart: "head_face", injuryType: "fracture", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "颈部扭伤", bodyPart: "neck", injuryType: "sprain", minDays: 5, maxDays: 20, weight: 1, active: true },
  { name: "颈椎间盘突出", bodyPart: "neck", injuryType: "disc", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "颈部神经刺痛", bodyPart: "neck", injuryType: "nerve", minDays: 1, maxDays: 7, weight: 1, active: true },
  { name: "肩部挫伤", bodyPart: "shoulder", injuryType: "contusion", minDays: 1, maxDays: 4, weight: 1, active: true },
  { name: "肩锁关节扭伤", bodyPart: "shoulder", injuryType: "sprain", minDays: 5, maxDays: 20, weight: 1, active: true },
  { name: "肩锁关节脱位", bodyPart: "shoulder", injuryType: "dislocation", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "肩关节脱位", bodyPart: "shoulder", injuryType: "dislocation", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "肩袖拉伤", bodyPart: "shoulder", injuryType: "strain", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "肩袖撕裂", bodyPart: "shoulder", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "肩关节盂唇撕裂", bodyPart: "shoulder", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "锁骨骨折", bodyPart: "shoulder", injuryType: "fracture", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "肋骨挫伤", bodyPart: "torso", injuryType: "contusion", minDays: 3, maxDays: 10, weight: 2, active: true },
  { name: "肋骨骨裂", bodyPart: "torso", injuryType: "fracture", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "胸肌拉伤", bodyPart: "torso", injuryType: "strain", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "腹部拉伤", bodyPart: "torso", injuryType: "strain", minDays: 7, maxDays: 21, weight: 2, active: true },
  { name: "腹斜肌拉伤", bodyPart: "torso", injuryType: "strain", minDays: 7, maxDays: 21, weight: 2, active: true },
  { name: "肋骨软骨炎", bodyPart: "torso", injuryType: "inflammation", minDays: 7, maxDays: 21, weight: 1, active: true },
  { name: "腰部扭伤", bodyPart: "back", injuryType: "strain", minDays: 2, maxDays: 10, weight: 2, active: true },
  { name: "腰椎间盘突出", bodyPart: "back", injuryType: "disc", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "髋部挫伤", bodyPart: "hip", injuryType: "contusion", minDays: 1, maxDays: 7, weight: 2, active: true },
  { name: "髋屈肌拉伤", bodyPart: "hip", injuryType: "strain", minDays: 5, maxDays: 14, weight: 2, active: true },
  { name: "髋关节盂唇撕裂", bodyPart: "hip", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "髋关节撞击", bodyPart: "hip", injuryType: "impingement", minDays: 14, maxDays: 35, weight: 2, active: true },
  { name: "髂腰肌炎", bodyPart: "hip", injuryType: "inflammation", minDays: 7, maxDays: 21, weight: 1, active: true },
  { name: "腹股沟不适", bodyPart: "groin", injuryType: "tightness", minDays: 1, maxDays: 4, weight: 3, active: true },
  { name: "腹股沟拉伤", bodyPart: "groin", injuryType: "strain", minDays: 8, maxDays: 20, weight: 2, active: true },
  { name: "内收肌拉伤", bodyPart: "groin", injuryType: "strain", minDays: 8, maxDays: 21, weight: 3, active: true },
  { name: "内收肌撕裂", bodyPart: "groin", injuryType: "tear", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "腹股沟运动疝", bodyPart: "groin", injuryType: "hernia", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "耻骨炎", bodyPart: "groin", injuryType: "inflammation", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "大腿不适", bodyPart: "thigh", injuryType: "tightness", minDays: 1, maxDays: 4, weight: 3, active: true },
  { name: "大腿挫伤", bodyPart: "thigh", injuryType: "contusion", minDays: 2, maxDays: 7, weight: 3, active: true },
  { name: "腿筋不适", bodyPart: "thigh", injuryType: "tightness", minDays: 1, maxDays: 4, weight: 3, active: true },
  { name: "大腿前侧拉伤", bodyPart: "thigh", injuryType: "strain", minDays: 8, maxDays: 21, weight: 3, active: true },
  { name: "大腿后侧拉伤", bodyPart: "thigh", injuryType: "strain", minDays: 8, maxDays: 21, weight: 4, active: true },
  { name: "股直肌撕裂", bodyPart: "thigh", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "大腿肌肉撕裂", bodyPart: "thigh", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "腘绳肌近端撕裂", bodyPart: "thigh", injuryType: "tear", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "膝盖挫伤", bodyPart: "knee", injuryType: "contusion", minDays: 2, maxDays: 7, weight: 3, active: true },
  { name: "膝关节滑膜炎", bodyPart: "knee", injuryType: "inflammation", minDays: 7, maxDays: 21, weight: 2, active: true },
  { name: "髌腱炎", bodyPart: "knee", injuryType: "tendinopathy", minDays: 10, maxDays: 28, weight: 2, active: true },
  { name: "髌股疼痛综合征", bodyPart: "knee", injuryType: "overuse", minDays: 7, maxDays: 28, weight: 3, active: true },
  { name: "髂胫束综合征", bodyPart: "knee", injuryType: "overuse", minDays: 7, maxDays: 28, weight: 2, active: true },
  { name: "膝关节内侧副韧带撕裂", bodyPart: "knee", injuryType: "tear", minDays: 14, maxDays: 35, weight: 2, active: true },
  { name: "膝关节外侧副韧带撕裂", bodyPart: "knee", injuryType: "tear", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "前交叉韧带撕裂", bodyPart: "knee", injuryType: "tear", minDays: 30, maxDays: 84, weight: 1, active: true },
  { name: "后交叉韧带撕裂", bodyPart: "knee", injuryType: "tear", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "半月板损伤", bodyPart: "knee", injuryType: "cartilage", minDays: 21, maxDays: 45, weight: 2, active: true },
  { name: "髌骨脱位", bodyPart: "knee", injuryType: "dislocation", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "膝盖骨裂", bodyPart: "knee", injuryType: "fracture", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "膝关节软骨损伤", bodyPart: "knee", injuryType: "cartilage", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "膝关节后外侧角损伤", bodyPart: "knee", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "髌腱断裂", bodyPart: "knee", injuryType: "tear", minDays: 40, maxDays: 84, weight: 1, active: true },
  { name: "股四头肌腱断裂", bodyPart: "knee", injuryType: "tear", minDays: 40, maxDays: 84, weight: 1, active: true },
  { name: "小腿不适", bodyPart: "lower_leg", injuryType: "tightness", minDays: 1, maxDays: 4, weight: 3, active: true },
  { name: "小腿拉伤", bodyPart: "lower_leg", injuryType: "strain", minDays: 14, maxDays: 28, weight: 3, active: true },
  { name: "小腿肌肉撕裂", bodyPart: "lower_leg", injuryType: "tear", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "胫骨骨膜炎", bodyPart: "lower_leg", injuryType: "overuse", minDays: 5, maxDays: 21, weight: 2, active: true },
  { name: "腓骨骨折", bodyPart: "lower_leg", injuryType: "fracture", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "胫骨应力性骨折", bodyPart: "lower_leg", injuryType: "stress_fracture", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "脚踝挫伤", bodyPart: "ankle", injuryType: "contusion", minDays: 2, maxDays: 7, weight: 3, active: true },
  { name: "踝关节扭伤", bodyPart: "ankle", injuryType: "sprain", minDays: 5, maxDays: 21, weight: 4, active: true },
  { name: "高位踝扭伤", bodyPart: "ankle", injuryType: "sprain", minDays: 28, maxDays: 42, weight: 2, active: true },
  { name: "三角韧带损伤", bodyPart: "ankle", injuryType: "tear", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "跟腱炎", bodyPart: "ankle", injuryType: "tendinopathy", minDays: 5, maxDays: 21, weight: 2, active: true },
  { name: "跟腱断裂", bodyPart: "ankle", injuryType: "tear", minDays: 40, maxDays: 84, weight: 1, active: true },
  { name: "踝关节骨折", bodyPart: "ankle", injuryType: "fracture", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "脚趾挫伤", bodyPart: "foot", injuryType: "contusion", minDays: 1, maxDays: 5, weight: 2, active: true },
  { name: "跟骨挫伤", bodyPart: "foot", injuryType: "contusion", minDays: 3, maxDays: 10, weight: 2, active: true },
  { name: "足底筋膜炎", bodyPart: "foot", injuryType: "inflammation", minDays: 7, maxDays: 42, weight: 2, active: true },
  { name: "足底筋膜撕裂", bodyPart: "foot", injuryType: "tear", minDays: 21, maxDays: 45, weight: 1, active: true },
  { name: "跖骨骨折", bodyPart: "foot", injuryType: "fracture", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "第五跖骨骨折", bodyPart: "foot", injuryType: "fracture", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "Lisfranc损伤", bodyPart: "foot", injuryType: "tear", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "跟骨骨折", bodyPart: "foot", injuryType: "fracture", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "脚趾骨折", bodyPart: "foot", injuryType: "fracture", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "足舟骨应力性骨折", bodyPart: "foot", injuryType: "stress_fracture", minDays: 28, maxDays: 84, weight: 1, active: true },
  { name: "手指扭伤", bodyPart: "hand_wrist", injuryType: "sprain", minDays: 1, maxDays: 7, weight: 2, active: true },
  { name: "手指戳伤", bodyPart: "hand_wrist", injuryType: "contusion", minDays: 1, maxDays: 4, weight: 1, active: true },
  { name: "手指脱位", bodyPart: "hand_wrist", injuryType: "dislocation", minDays: 7, maxDays: 21, weight: 1, active: true },
  { name: "手指骨折", bodyPart: "hand_wrist", injuryType: "fracture", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "指骨骨折", bodyPart: "hand_wrist", injuryType: "fracture", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "手指肌腱断裂", bodyPart: "hand_wrist", injuryType: "tear", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "拇指尺侧副韧带扭伤", bodyPart: "hand_wrist", injuryType: "sprain", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "手腕挫伤", bodyPart: "hand_wrist", injuryType: "contusion", minDays: 1, maxDays: 7, weight: 2, active: true },
  { name: "腕关节扭伤", bodyPart: "hand_wrist", injuryType: "sprain", minDays: 5, maxDays: 20, weight: 2, active: true },
  { name: "腕舟骨骨折", bodyPart: "hand_wrist", injuryType: "fracture", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "腕三角纤维软骨损伤", bodyPart: "hand_wrist", injuryType: "cartilage", minDays: 14, maxDays: 35, weight: 1, active: true },
  { name: "掌骨骨折", bodyPart: "hand_wrist", injuryType: "fracture", minDays: 21, maxDays: 42, weight: 1, active: true },
  { name: "肘关节扭伤", bodyPart: "elbow", injuryType: "sprain", minDays: 5, maxDays: 20, weight: 1, active: true },
  { name: "下颌挫伤", bodyPart: "head_face", injuryType: "contusion", minDays: 3, maxDays: 8, weight: 2, active: true },
  { name: "头部挫伤", bodyPart: "head_face", injuryType: "contusion", minDays: 5, maxDays: 10, weight: 2, active: true },
  { name: "面部裂伤", bodyPart: "head_face", injuryType: "laceration", minDays: 3, maxDays: 13, weight: 1, active: true },
  { name: "头部裂伤", bodyPart: "head_face", injuryType: "laceration", minDays: 3, maxDays: 13, weight: 1, active: true },
  { name: "下颌脱位", bodyPart: "head_face", injuryType: "dislocation", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "手臂割伤", bodyPart: "arm", injuryType: "laceration", minDays: 3, maxDays: 8, weight: 1, active: true },
  { name: "腕部骨折", bodyPart: "hand_wrist", injuryType: "fracture", minDays: 14, maxDays: 53, weight: 1, active: true },
  { name: "前臂骨折", bodyPart: "arm", injuryType: "fracture", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "上臂骨折", bodyPart: "arm", injuryType: "fracture", minDays: 30, maxDays: 53, weight: 1, active: true },
  { name: "手部挫伤", bodyPart: "hand_wrist", injuryType: "contusion", minDays: 1, maxDays: 4, weight: 2, active: true },
  { name: "腕部肌腱炎", bodyPart: "hand_wrist", injuryType: "inflammation", minDays: 1, maxDays: 4, weight: 2, active: true },
  { name: "手部割伤", bodyPart: "hand_wrist", injuryType: "laceration", minDays: 3, maxDays: 8, weight: 1, active: true },
  { name: "手部骨折", bodyPart: "hand_wrist", injuryType: "fracture", minDays: 28, maxDays: 53, weight: 1, active: true },
  { name: "腕部韧带撕裂", bodyPart: "hand_wrist", injuryType: "tear", minDays: 28, maxDays: 53, weight: 1, active: true },
  { name: "胸肌肌腱炎", bodyPart: "torso", injuryType: "inflammation", minDays: 3, maxDays: 8, weight: 1, active: true },
  { name: "腰背肌拉伤", bodyPart: "back", injuryType: "strain", minDays: 21, maxDays: 53, weight: 1, active: true },
  { name: "腰椎应力性骨折", bodyPart: "back", injuryType: "stress_fracture", minDays: 35, maxDays: 53, weight: 1, active: true },
  { name: "腹部肌肉撕裂", bodyPart: "torso", injuryType: "tear", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "胸肌撕裂", bodyPart: "torso", injuryType: "tear", minDays: 28, maxDays: 53, weight: 1, active: true },
  { name: "腹股沟撕裂", bodyPart: "groin", injuryType: "tear", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "骨盆应力性骨折", bodyPart: "hip", injuryType: "stress_fracture", minDays: 30, maxDays: 53, weight: 1, active: true },
  { name: "骨盆骨折", bodyPart: "hip", injuryType: "fracture", minDays: 42, maxDays: 84, weight: 1, active: true },
  { name: "股四头肌腱炎", bodyPart: "thigh", injuryType: "inflammation", minDays: 4, maxDays: 14, weight: 1, active: true },
  { name: "大腿割伤", bodyPart: "thigh", injuryType: "laceration", minDays: 5, maxDays: 15, weight: 1, active: true },
  { name: "大腿拉伤", bodyPart: "thigh", injuryType: "strain", minDays: 4, maxDays: 42, weight: 2, active: true },
  { name: "臀肌拉伤", bodyPart: "hip", injuryType: "strain", minDays: 7, maxDays: 42, weight: 2, active: true },
  { name: "股四头肌拉伤", bodyPart: "thigh", injuryType: "strain", minDays: 14, maxDays: 42, weight: 2, active: true },
  { name: "腘绳肌撕裂", bodyPart: "thigh", injuryType: "tear", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "股骨骨折", bodyPart: "thigh", injuryType: "fracture", minDays: 42, maxDays: 84, weight: 1, active: true },
  { name: "膝关节扭伤", bodyPart: "knee", injuryType: "sprain", minDays: 3, maxDays: 8, weight: 2, active: true },
  { name: "膝韧带扭伤", bodyPart: "knee", injuryType: "sprain", minDays: 14, maxDays: 53, weight: 2, active: true },
  { name: "膝肌腱炎", bodyPart: "knee", injuryType: "inflammation", minDays: 10, maxDays: 20, weight: 1, active: true },
  { name: "膝韧带撕裂", bodyPart: "knee", injuryType: "tear", minDays: 42, maxDays: 84, weight: 1, active: true },
  { name: "胫部挫伤", bodyPart: "lower_leg", injuryType: "contusion", minDays: 1, maxDays: 4, weight: 2, active: true },
  { name: "小腿割伤", bodyPart: "lower_leg", injuryType: "laceration", minDays: 5, maxDays: 17, weight: 1, active: true },
  { name: "跟腱拉伤", bodyPart: "ankle", injuryType: "strain", minDays: 14, maxDays: 53, weight: 1, active: true },
  { name: "跟腱撕裂", bodyPart: "ankle", injuryType: "tear", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "小腿骨折", bodyPart: "lower_leg", injuryType: "fracture", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "胫骨骨折", bodyPart: "lower_leg", injuryType: "fracture", minDays: 42, maxDays: 84, weight: 1, active: true },
  { name: "足部扭伤", bodyPart: "foot", injuryType: "sprain", minDays: 7, maxDays: 28, weight: 2, active: true },
  { name: "足部挫伤", bodyPart: "foot", injuryType: "contusion", minDays: 1, maxDays: 4, weight: 2, active: true },
  { name: "踝韧带撕裂", bodyPart: "ankle", injuryType: "tear", minDays: 42, maxDays: 53, weight: 1, active: true },
  { name: "足部应力性骨折", bodyPart: "foot", injuryType: "stress_fracture", minDays: 30, maxDays: 53, weight: 1, active: true },
];

const byName = new Map(INJURY_CATALOG.map((it) => [it.name, it]));

export function findInjuryCatalog(name: string): InjuryCatalogLookup | null {
  const item = byName.get(name);
  if (!item) return null;
  // 仅兼容旧路由的档位校验：按 minDays 粗分（>=14 视为重伤档），不参与抽选。
  return { ...item, severity: item.minDays >= 14 ? "major" : "minor" };
}

// 事件类型 ↔ 档位：只决定 out_days 的分布（轻伤 1–18，重伤 11–53/84），不决定候选名池。
export function severityOfEventType(type: "injury_minor" | "injury_major"): InjurySeverity {
  return type === "injury_minor" ? "minor" : "major";
}

/**
 * 天数优先的候选池：active 且 minDays <= outDays <= maxDays。
 * 1 天伤也在这里有覆盖（目录不区分「knocks」）；outDays 非法时返回空数组。
 */
export function injuryPoolForDays(outDays: number): InjuryCatalogItem[] {
  if (!Number.isInteger(outDays) || outDays < 1 || outDays > INJURY_HARD_MAX_OUT_DAYS) {
    return [];
  }
  return INJURY_CATALOG.filter(
    (it) => it.active && it.minDays <= outDays && outDays <= it.maxDays,
  );
}

/**
 * 真正用于抽名的池：在 injuryPoolForDays 基础上摘掉刚抽到的名字；
 * 若摘完为空（该天数只有一条覆盖）则回退到完整池，保证一定能抽到名字。
 */
export function injuryDrawPool(
  outDays: number,
  avoidInjuryName?: string | null,
): InjuryCatalogItem[] {
  const pool = injuryPoolForDays(outDays);
  if (!avoidInjuryName) return pool;
  const rest = pool.filter((it) => it.name !== avoidInjuryName);
  return rest.length > 0 ? rest : pool;
}

/**
 * 按累计权重命中第 ticket 个名额（1..sum(weight)），顺序 = 目录顺序。
 * ticket 必须由注入的 randomInt(1, total) 产生；池空抛 catalog_gap。
 */
export function pickInjuryNameAt(
  outDays: number,
  ticket: number,
  avoidInjuryName?: string | null,
): InjuryCatalogItem {
  const pool = injuryDrawPool(outDays, avoidInjuryName);
  if (pool.length === 0) throw new InjuryCatalogGapError(outDays);
  const total = pool.reduce((sum, it) => sum + it.weight, 0);
  if (!Number.isInteger(ticket) || ticket < 1 || ticket > total) {
    throw new RangeError(`pickInjuryNameAt: ticket=${ticket} 超出 1..${total}`);
  }
  let acc = 0;
  for (const it of pool) {
    acc += it.weight;
    if (ticket <= acc) return it;
  }
  /* istanbul ignore next -- ticket 已校验，循环必然命中 */
  throw new RangeError(`pickInjuryNameAt: ticket=${ticket} 未命中`);
}

// 对外文案用自然阶段，不写裸百分比（「伤愈 75%」读起来很怪）；
// 管理端表格里仍可直接显示百分比。
export function recoverStageLabel(percent: number): string {
  if (percent >= 100) return "已伤愈";
  if (percent >= 75) return "接近复出";
  if (percent >= 40) return "恢复中";
  if (percent > 0) return "刚受伤不久";
  return "刚开始缺阵";
}
