import type { StageDTO } from "../../shared/types";

export const stageTitle: Record<StageDTO["kind"], string> = {
  elim: "淘汰赛",
  round_robin: "循环赛",
  group: "小组赛",
  qualifier: "资格赛",
};
