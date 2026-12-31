import { useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import type { RuleImpactCounts, RuleImpactDto, SeasonRuleDto } from "./data";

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
  /** 任一字段被改动后调用：hook 侧清掉旧的试算结果，避免表格展示过期数字 */
  onClearImpact: () => void;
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

/** 试算表的范围短名（窄栏也能单行放下，不折行） */
const IMPACT_LABELS: Record<RuleCompetition, string> = {
  all: "容量/未归类",
  top: "顶级",
  sub: "次级",
  cup: "杯赛",
};

/** all 是残差桶，不是总数：解释它装的是哪两类违规 */
const IMPACT_TITLES: Partial<Record<RuleCompetition, string>> = {
  all: "无赛事归属或档位容量类的违规",
};

const ZERO_COUNTS: RuleImpactCounts = { hard: 0, soft: 0, report: 0 };

type OrderIssue = { competitions: RuleCompetition[]; message: string };

/** 每行都要 最短 ≤ 软提醒 ≤ 报告；否则保存后体检口径会自相矛盾，先在前端挡掉 */
function orderIssueOf(rows: SeasonRuleDto[]): OrderIssue | null {
  const competitions: RuleCompetition[] = [];
  let message = "";
  for (const { key, label } of ROWS) {
    const row = rows.find((r) => r.competition === key);
    if (!row) continue;
    if (row.minGapHours <= row.softGapHours && row.softGapHours <= row.reportGapHours) continue;
    competitions.push(key);
    if (!message) message = `「${label}」需满足 最短 ≤ 软提醒 ≤ 报告`;
  }
  return competitions.length > 0 ? { competitions, message } : null;
}

/**
 * byCompetition 回 all + 每个有场次的赛事（可能缺桶，旧后端可能整个缺键）；
 * all 是容量/未归类残差，不是总数。这里固定四行，缺失桶按 0 展示并置灰。
 */
function ImpactTable({ impact }: { impact: RuleImpactDto }) {
  const buckets = Array.isArray(impact.byCompetition) ? impact.byCompetition : [];
  const rows = ROWS.map(({ key }) => {
    const bucket = buckets.find((item) => item.competition === key);
    const before = bucket?.before ?? ZERO_COUNTS;
    const after = bucket?.after ?? ZERO_COUNTS;
    const zero =
      before.hard + before.soft + before.report + after.hard + after.soft + after.report === 0;
    return { key, before, after, zero };
  });
  return (
    <table className="season-rule-impact-table">
      <thead>
        <tr>
          <th scope="col">范围</th>
          <th scope="col">硬</th>
          <th scope="col">软</th>
          <th scope="col">报告</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ key, before, after, zero }) => (
          <tr key={key} className={zero ? "is-zero" : undefined}>
            <th scope="row" title={IMPACT_TITLES[key]}>
              {IMPACT_LABELS[key]}
            </th>
            <td>
              {before.hard} → {after.hard}
            </td>
            <td>
              {before.soft} → {after.soft}
            </td>
            <td>
              {before.report} → {after.report}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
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
  onClearImpact,
}: SeasonRulesDrawerProps) {
  const [rows, setRows] = useState<SeasonRuleDto[]>(() => ruleRows(rules));
  const [orderIssue, setOrderIssue] = useState<OrderIssue | null>(null);
  // 记录上次应用的服务端规则：用来区分「首次打开」与「打开期间总览刷新」
  const serverRulesRef = useRef(rules);

  // 每次打开/总览刷新都按服务端四行重建；编辑中 rows 变但不碰 rules，不会被重置
  useEffect(() => {
    if (!open) return;
    const serverRulesChanged = serverRulesRef.current !== rules;
    serverRulesRef.current = rules;
    setRows(ruleRows(rules));
    setOrderIssue(null);
    // 总览刷新后旧试算数字已不对应当前服务端规则，清掉避免误读
    if (serverRulesChanged) onClearImpact();
  }, [open, rules, onClearImpact]);

  if (!open) return null;

  const patchRow = (competition: RuleCompetition, patch: Partial<SeasonRuleDto>) => {
    // 数字一改，上一次试算就不作数了：清掉旧表格，避免用户对着过期结果点保存
    onClearImpact();
    const prevAll = rows.find((r) => r.competition === "all");
    const nextRows = rows.map((row) => {
      if (row.competition === competition) return { ...row, ...patch };
      // 改全局行时，仍与旧全局值一致的赛事行跟着走；单独改过的行保持独立
      if (competition === "all" && prevAll && sameRuleValues(row, prevAll)) {
        return { ...prevAll, ...patch, competition: row.competition };
      }
      return row;
    });
    setRows(nextRows);
    // 已显示错误时按改后的行重算：仍非法的行继续标红，不因一次编辑闪没
    setOrderIssue((prevIssue) => (prevIssue ? orderIssueOf(nextRows) : null));
  };

  const setGap = (competition: RuleCompetition, field: "minGapHours" | "softGapHours" | "reportGapHours", raw: string) => {
    // 清空输入框时 onChange 给的是 ""，Number("") 是 0（会通过 isInteger），必须单独挡掉
    if (raw.trim() === "") return;
    const value = Number(raw);
    if (!Number.isInteger(value)) return;
    patchRow(competition, { [field]: value });
  };

  /** 试算/保存前的客户端校验：有非法行就不发请求，错误留在行内 */
  const guardOrder = (): boolean => {
    const issue = orderIssueOf(rows);
    setOrderIssue(issue);
    return issue === null;
  };

  const allRow = rows.find((r) => r.competition === "all") ?? null;

  return (
    <Modal
      labelledBy="season-rule-title"
      scopeClassName="sp-page"
      dialogClassName="season-rule-drawer"
      closeOnEsc
      onRequestClose={onClose}
    >
      <div className="season-rule-head">
        <div>
          <h2 id="season-rule-title">赛季规则</h2>
          <p className="muted">改完先试算，再保存；保存会全量替换当前赛季的四行规则。</p>
        </div>
        <button type="button" className="season-close" aria-label="关闭" onClick={onClose}>
          ×
        </button>
      </div>

      <div className="season-rule-rows">
        {ROWS.map(({ key, label, hint }) => {
          const row = rows.find((r) => r.competition === key) ?? { competition: key, ...DEFAULT_RULE };
          const overridden = key !== "all" && allRow != null && !sameRuleValues(row, allRow);
          const invalid = orderIssue?.competitions.includes(key) ?? false;
          const errorId = `season-rule-error-${key}`;
          return (
            <fieldset className={`season-rule-row${invalid ? " is-invalid" : ""}`} key={key}>
              <legend>
                {label}
                {overridden && <span className="season-rule-badge">覆盖全部赛事</span>}
              </legend>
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
                  aria-invalid={invalid ? "true" : undefined}
                  aria-describedby={invalid ? errorId : undefined}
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
                  aria-invalid={invalid ? "true" : undefined}
                  aria-describedby={invalid ? errorId : undefined}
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
                  aria-invalid={invalid ? "true" : undefined}
                  aria-describedby={invalid ? errorId : undefined}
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
                两连主只免软提醒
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
              {invalid && (
                <p className="season-rule-error" id={errorId}>
                  「{label}」需满足 最短 ≤ 软提醒 ≤ 报告
                </p>
              )}
            </fieldset>
          );
        })}
      </div>

      <div className="season-rule-actions">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            if (guardOrder()) onPreview(rows);
          }}
        >
          试算影响
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={() => {
            if (guardOrder()) onSave(rows);
          }}
        >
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
          <ImpactTable impact={impact} />
        </div>
      )}
      {(orderIssue || message) && (
        <p className="season-rule-error" role="alert">
          {orderIssue?.message ?? message}
        </p>
      )}
    </Modal>
  );
}
