import { useEffect, useState } from "react";
import type { RuleImpactDto, SeasonRuleDto } from "./data";

type RuleCompetition = SeasonRuleDto["competition"];

type SeasonRulesDrawerProps = {
  open: boolean;
  rules: SeasonRuleDto[];
  busy: boolean;
  impact: RuleImpactDto | null;
  message: string | null;
  onClose: () => void;
  onPreview: (rules: SeasonRuleDto[]) => void;
  onSave: (rules: SeasonRuleDto[]) => void;
};

/** 与 worker/lib/kickoffSeason.ts 的 DEFAULT_SEASON_RULE 同值；all 行缺失时兜底 */
const DEFAULT_RULE: Omit<SeasonRuleDto, "competition"> = {
  minGapHours: 48,
  softGapHours: 64,
  reportGapHours: 72,
  consecutiveHomeExempt: true,
  lastRoundSimultaneous: true,
};

const ROWS: Array<{ key: RuleCompetition; label: string; hint: string }> = [
  { key: "all", label: "全部赛事", hint: "没单独配置的赛事都走这一行" },
  { key: "top", label: "顶级联赛", hint: "" },
  { key: "sub", label: "次级联赛", hint: "" },
  { key: "cup", label: "冠军杯", hint: "" },
];

/** R11：抽屉永远四行；缺失的非 all 行继承 all 行，all 缺失用默认值 */
function ruleRows(rules: SeasonRuleDto[]): SeasonRuleDto[] {
  const all: SeasonRuleDto = {
    competition: "all",
    ...DEFAULT_RULE,
    ...rules.find((r) => r.competition === "all"),
  };
  return ROWS.map(({ key }) => {
    if (key === "all") return all;
    const own = rules.find((r) => r.competition === key);
    return own ? { ...own, competition: key } : { ...all, competition: key };
  });
}

/** 除 competition 外的五项是否一致：用来判断某赛事行是否还在「跟随全局」 */
function sameRuleValues(a: SeasonRuleDto, b: SeasonRuleDto): boolean {
  return (
    a.minGapHours === b.minGapHours &&
    a.softGapHours === b.softGapHours &&
    a.reportGapHours === b.reportGapHours &&
    a.consecutiveHomeExempt === b.consecutiveHomeExempt &&
    a.lastRoundSimultaneous === b.lastRoundSimultaneous
  );
}

export function SeasonRulesDrawer({
  open,
  rules,
  busy,
  impact,
  message,
  onClose,
  onPreview,
  onSave,
}: SeasonRulesDrawerProps) {
  const [rows, setRows] = useState<SeasonRuleDto[]>(() => ruleRows(rules));

  // 每次打开/总览刷新都按服务端四行重建；编辑中 rows 变但不碰 rules，不会被重置
  useEffect(() => {
    if (!open) return;
    setRows(ruleRows(rules));
  }, [open, rules]);

  if (!open) return null;

  const patchRow = (competition: RuleCompetition, patch: Partial<SeasonRuleDto>) => {
    setRows((prev) => {
      const prevAll = prev.find((r) => r.competition === "all");
      return prev.map((row) => {
        if (row.competition === competition) return { ...row, ...patch };
        // 改全局行时，仍与旧全局值一致的赛事行跟着走；单独改过的行保持独立
        if (competition === "all" && prevAll && sameRuleValues(row, prevAll)) {
          return { ...prevAll, ...patch, competition: row.competition };
        }
        return row;
      });
    });
  };

  const setGap = (competition: RuleCompetition, field: "minGapHours" | "softGapHours" | "reportGapHours", raw: string) => {
    // 清空输入框时 onChange 给的是 ""，Number("") 是 0（会通过 isInteger），必须单独挡掉
    if (raw.trim() === "") return;
    const value = Number(raw);
    if (!Number.isInteger(value)) return;
    patchRow(competition, { [field]: value });
  };

  return (
    <aside className="season-rule-drawer" aria-label="赛季规则">
      <div className="season-rule-head">
        <div>
          <h2>赛季规则</h2>
          <p className="muted">改完先试算，再保存；保存会全量替换当前赛季的四行规则。</p>
        </div>
        <button type="button" className="season-close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="season-rule-rows">
        {ROWS.map(({ key, label, hint }) => {
          const row = rows.find((r) => r.competition === key) ?? { competition: key, ...DEFAULT_RULE };
          return (
            <fieldset className="season-rule-row" key={key}>
              <legend>{label}</legend>
              {hint && <p className="muted">{hint}</p>}
              <label>
                最短间隔（小时）
                <input
                  type="number"
                  min={1}
                  max={336}
                  step={1}
                  value={row.minGapHours}
                  disabled={busy}
                  onChange={(e) => setGap(key, "minGapHours", e.target.value)}
                />
              </label>
              <label>
                软提醒间隔（小时）
                <input
                  type="number"
                  min={1}
                  max={336}
                  step={1}
                  value={row.softGapHours}
                  disabled={busy}
                  onChange={(e) => setGap(key, "softGapHours", e.target.value)}
                />
              </label>
              <label>
                报告间隔（小时）
                <input
                  type="number"
                  min={1}
                  max={336}
                  step={1}
                  value={row.reportGapHours}
                  disabled={busy}
                  onChange={(e) => setGap(key, "reportGapHours", e.target.value)}
                />
              </label>
              <label className="season-rule-check">
                <input
                  type="checkbox"
                  checked={row.consecutiveHomeExempt}
                  disabled={busy}
                  onChange={(e) => patchRow(key, { consecutiveHomeExempt: e.target.checked })}
                />
                两连主免检
              </label>
              <label className="season-rule-check">
                <input
                  type="checkbox"
                  checked={row.lastRoundSimultaneous}
                  disabled={busy}
                  onChange={(e) => patchRow(key, { lastRoundSimultaneous: e.target.checked })}
                />
                末轮同时开球
              </label>
            </fieldset>
          );
        })}
      </div>

      <div className="season-rule-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => onPreview(rows)}>
          试算影响
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => onSave(rows)}>
          保存规则
        </button>
      </div>

      {impact && (
        <div className="season-rule-impact">
          <p>
            硬冲突 {impact.before.hard} → {impact.after.hard}
          </p>
          <p>
            软提醒 {impact.before.soft} → {impact.after.soft}
          </p>
          <p>
            报告 {impact.before.report} → {impact.after.report}
          </p>
        </div>
      )}
      {message && <p className="season-rule-error">{message}</p>}
    </aside>
  );
}
