import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "../api";
import { Page, SubmitButton, useSubmit } from "../components/ui";
import { AnnouncementAdmin } from "../components/AnnouncementAdmin";
import { ProxyGrantAdmin } from "../components/ProxyGrantAdmin";
import { FORMAT_HINT, FORMAT_LABEL, STATUS_LABEL } from "../labels";
import { COMPETITION_TYPES } from "../../shared/types";
import type { CompetitionType, SeasonStatus, TournamentDTO, TournamentFormat } from "../../shared/types";

/** 赛事类型文案：跟「S9 | 顶级联赛」的既有命名习惯一致，拼名称时直接用它 */
const COMPETITION_LABEL: Record<CompetitionType, string> = {
  league_premier: "顶级联赛",
  league_second: "次级联赛",
  champions_cup: "冠军杯",
  super_cup: "超级杯",
  qualifying: "资格赛",
};

/** GET /api/admin/seasons 里建赛事用得到的字段 */
type SeasonOption = { id: number; name: string; weeks: number; status: SeasonStatus };

/** 默认归属赛季：最近一个还没结算的赛季；没有就留空（老式赛事不归属赛季） */
function defaultSeasonId(seasons: SeasonOption[]): number | null {
  let latest: SeasonOption | null = null;
  for (const s of seasons) {
    if (s.status === "settled") continue;
    if (latest == null || s.id > latest.id) latest = s;
  }
  return latest?.id ?? null;
}

export function AdminTournaments() {
  const navigate = useNavigate();
  const [tournaments, setTournaments] = useState<TournamentDTO[] | null>(null);
  const [name, setName] = useState("");
  const [format, setFormat] = useState<TournamentFormat | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // 归属赛季 + 赛事类型：两个都给才写进提交体，都不给 = 老式赛事（历史赛事仍可建）
  const [seasons, setSeasons] = useState<SeasonOption[] | null>(null);
  const [seasonErr, setSeasonErr] = useState<string | null>(null);
  const [seasonId, setSeasonId] = useState<number | null>(null);
  const [competition, setCompetition] = useState<CompetitionType | "">("");
  // 名称只自动填一次思路：用户没动过输入框才填，改过就不再覆盖
  const [nameTouched, setNameTouched] = useState(false);
  const { busy, error, setError, run } = useSubmit();

  async function reload() {
    const data = await api<{ tournaments: TournamentDTO[] }>("/api/admin/tournaments");
    setTournaments(data.tournaments);
    setLoadErr(null);
  }
  useEffect(() => {
    // 拉失败不能显示成「还没有赛事」：管理员会以为赛事丢了
    reload().catch((e: unknown) => {
      setLoadErr(e instanceof Error ? e.message : "加载失败");
      setTournaments([]);
    });
  }, []);

  useEffect(() => {
    let alive = true;
    api<{ seasons: SeasonOption[] }>("/api/admin/seasons")
      .then((data) => {
        if (!alive) return;
        const list = [...data.seasons].sort((a, b) => b.id - a.id);
        setSeasons(list);
        setSeasonId(defaultSeasonId(list));
        setSeasonErr(null);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        // 赛季归属只是可选项：拉失败只影响能不能带归属，不能挡住建赛事
        setSeasons([]);
        setSeasonErr(e instanceof Error ? e.message : "加载失败");
      });
    return () => {
      alive = false;
    };
  }, []);

  const season = seasons?.find((s) => s.id === seasonId) ?? null;
  const competitionLabel = competition === "" ? null : COMPETITION_LABEL[competition];

  useEffect(() => {
    // 选完赛季 + 类型自动给出「S10 | 顶级联赛」；手改过名称就不再覆盖
    if (nameTouched) return;
    if (!season || !competitionLabel) {
      setName("");
      return;
    }
    setName(`${season.name} | ${competitionLabel}`);
  }, [nameTouched, season, competitionLabel]);

  // 同赛季同类型重复建赛：后端不拦，前端提示一句即可（不阻塞提交）
  const duplicate =
    seasonId != null &&
    competition !== "" &&
    (tournaments ?? []).some((t) => t.seasonId === seasonId && t.competitionType === competition);

  function create(e: FormEventLike) {
    e.preventDefault();
    void run(async () => {
      if (!name.trim()) throw new Error("请填写赛事名称");
      // 后端要求赛季与类型同时给；前端先拦一道，免得白跑一趟 400
      if ((seasonId == null) !== (competition === ""))
        throw new Error("赛季与赛事类型要么都选、要么都不选");
      const body: {
        name: string;
        format: TournamentFormat;
        seasonId?: number;
        competitionType?: CompetitionType;
      } = { name, format: format ?? "custom" };
      if (seasonId != null && competition !== "") {
        body.seasonId = seasonId;
        body.competitionType = competition;
      }
      const data = await api<{ id: number }>("/api/admin/tournaments", {
        method: "POST",
        body,
      });
      setName("");
      setNameTouched(false);
      setError(null);
      navigate(`/admin/t/${data.id}`);
    });
  }

  return (
    <Page>
      <div className="page-head">
        <h1>赛事管理</h1>
        <Link className="btn btn-ghost" to="/admin/teams">
          球队库
        </Link>
      </div>

      <div className="card">
        <h3>新建赛事</h3>
        <form onSubmit={create}>
          <label className="field">
            赛事名称
            <input
              value={name}
              onChange={(e) => {
                setNameTouched(true);
                setName(e.target.value);
              }}
              placeholder="例如：第五届 WHL 杯"
            />
          </label>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            <label className="field" style={{ flex: "1 1 180px" }}>
              归属赛季
              <select
                value={seasonId ?? ""}
                onChange={(e) => setSeasonId(e.target.value === "" ? null : Number(e.target.value))}
                style={{
                  display: "block",
                  width: "100%",
                  marginTop: 4,
                  padding: "8px 10px",
                  border: "1px solid #ccd5cd",
                  borderRadius: 8,
                  fontSize: 15,
                  color: "var(--ink)",
                  background: "#fff",
                }}
              >
                <option value="">不指定</option>
                {(seasons ?? []).map((s) => (
                  <option key={s.id} value={s.id} disabled={s.status === "settled"}>
                    {s.name}
                    {s.status === "settled" ? "（已结算）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" style={{ flex: "1 1 180px" }}>
              赛事类型
              <select
                value={competition}
                onChange={(e) => setCompetition(e.target.value as CompetitionType | "")}
                style={{
                  display: "block",
                  width: "100%",
                  marginTop: 4,
                  padding: "8px 10px",
                  border: "1px solid #ccd5cd",
                  borderRadius: 8,
                  fontSize: 15,
                  color: "var(--ink)",
                  background: "#fff",
                }}
              >
                <option value="">不指定</option>
                {COMPETITION_TYPES.map((c) => (
                  <option key={c} value={c}>
                    {COMPETITION_LABEL[c]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {seasonErr && <p className="muted">赛季列表加载失败（{seasonErr}），本次只能建不归属赛季的赛事。</p>}
          {/* 重复只提示：同赛季同类型可能是有意重建，别把管理员拦在门外 */}
          {duplicate && competitionLabel && (
            <p className="warn-msg">本赛季已有{competitionLabel}，确认要继续吗？</p>
          )}
          {error && <p className="error-msg" role="alert">{error}</p>}
          <SubmitButton busy={busy}>
            {format ? `以「${FORMAT_LABEL[format]}」创建` : "创建赛事"}
          </SubmitButton>
          <div className="template-divider">或使用以下模版</div>
          <div className="format-cards">
            {(Object.keys(FORMAT_LABEL) as TournamentFormat[])
              .filter((f) => f !== "custom")
              .map((f) => (
              <label key={f} className={`format-card${format === f ? " selected" : ""}`}>
                <input
                  type="radio"
                  name="format"
                  checked={format === f}
                  onChange={() => setFormat(f)}
                  onClick={() => {
                    // radio 已选中时再点不会触发 change，用 click 实现再点取消
                    if (format === f) setFormat(null);
                  }}
                />
                <strong>{FORMAT_LABEL[f]}</strong>
                <span>{FORMAT_HINT[f]}</span>
              </label>
            ))}
          </div>
        </form>
      </div>

      <AnnouncementAdmin />

      {(tournaments?.length ?? 0) > 0 && <ProxyGrantAdmin tournaments={tournaments ?? []} />}

      {loadErr && <p className="error-msg" role="alert">赛事列表加载失败：{loadErr}</p>}
      {tournaments === null ? (
        <p className="muted">加载中…</p>
      ) : tournaments.length === 0 ? (
        loadErr ? null : <p className="muted">还没有赛事，先创建一个。</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">赛事</th>
              <th scope="col">赛季</th>
              <th scope="col">类型</th>
              <th scope="col">赛制</th>
              <th scope="col">状态</th>
              <th scope="col">报名数</th>
            </tr>
          </thead>
          <tbody>
            {tournaments.map((t) => (
              <tr key={t.id} className="row-link" onClick={() => navigate(`/admin/t/${t.id}`)}>
                <td>
                  <Link to={`/admin/t/${t.id}`} onClick={(e) => e.stopPropagation()}>
                    {t.name}
                  </Link>
                </td>
                <td>{t.seasonName ?? "—"}</td>
                <td>{t.competitionType ? COMPETITION_LABEL[t.competitionType] : "—"}</td>
                <td>{FORMAT_LABEL[t.format]}</td>
                <td>
                  <span className={`status-badge st-${t.status}`}>{STATUS_LABEL[t.status]}</span>
                </td>
                <td>{t.entryCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

type FormEventLike = { preventDefault: () => void };
