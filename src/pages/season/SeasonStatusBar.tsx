// 赛季工作台状态条（设计稿 §7.0）：把「当前是哪个赛季、处于生命周期哪一段、最后一次跟
// Club 对账是什么时候」放在排期页标题下面，并把切换赛季 / 立即同步放在同一行。
// 状态本身只读；settled 的「只读」由这里显式说出来，页面据此隐藏编辑入口。
import { SEASON_STATUS_TEXT, type SeasonAdminDto } from "./data";

/** 同步时间只显示本地时分的 HH:mm；没同步过或坏值给「尚未同步」 */
export function syncTimeText(iso: string | null): string {
  if (!iso) return "尚未同步";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "尚未同步";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export type SeasonStatusBarProps = {
  current: SeasonAdminDto | null;
  /** 赛季下拉的选项（GET /api/admin/seasons）；为空时不渲染下拉 */
  seasons: SeasonAdminDto[];
  onSelect: (seasonId: number) => void;
  onSync: () => void;
  syncing: boolean;
  /** 同步失败的后端文案；成功反馈走页面 toast */
  error?: string | null;
};

export function SeasonStatusBar({
  current,
  seasons,
  onSelect,
  onSync,
  syncing,
  error,
}: SeasonStatusBarProps) {
  const status = current?.status ?? null;

  // 一个赛季都没有（Club 还没建/同步失败）时也保留整条：给一句等待说明和兜底同步按钮，
  // 不要静默隐藏，否则用户看不到「为什么没有 S10」。
  if (seasons.length === 0) {
    return (
      <section className="season-status-bar" aria-label="赛季工作台">
        <div className="season-status-main">
          <span className="season-status-empty">还没有赛季，等待 Club 创建或点立即同步</span>
        </div>
        {error && (
          <p className="season-status-error" role="alert">
            {error}
          </p>
        )}
        <div className="season-status-actions">
          <button className="btn ghost" type="button" disabled={syncing} onClick={onSync}>
            {syncing ? "同步中…" : "立即同步"}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="season-status-bar" aria-label="赛季工作台">
      <div className="season-status-main">
        <strong className="season-status-name">{current?.name ?? "—"}</strong>
        {status && <span className={`season-status-state is-${status}`}>{SEASON_STATUS_TEXT[status]}</span>}
        <span className="season-status-sync">
          {current?.clubSyncedAt ? `最后同步 ${syncTimeText(current.clubSyncedAt)}` : "尚未同步"}
        </span>
        {status === "settled" && (
          <span className="season-status-readonly" role="status">
            本赛季已结算，赛历只读
          </span>
        )}
      </div>
      {error && (
        <p className="season-status-error" role="alert">
          {error}
        </p>
      )}
      <div className="season-status-actions">
        {seasons.length > 0 && (
          <select
            className="season-status-select"
            aria-label="切换赛季"
            value={current?.id ?? ""}
            onChange={(e) => {
              const id = Number(e.target.value);
              if (Number.isInteger(id) && id > 0 && id !== current?.id) onSelect(id);
            }}
          >
            {!current && <option value="">切换赛季</option>}
            {seasons.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {SEASON_STATUS_TEXT[s.status]}
              </option>
            ))}
          </select>
        )}
        <button className="btn ghost" type="button" disabled={syncing} onClick={onSync}>
          {syncing ? "同步中…" : "立即同步"}
        </button>
      </div>
    </section>
  );
}
