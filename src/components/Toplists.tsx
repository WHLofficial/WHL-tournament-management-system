import { useEffect, useState } from "react";
import { api } from "../api";
import { withReadModelRetry } from "../lib/retry";
import { ShareButton } from "./ShareButton";
import { TeamLogo } from "./TeamLogo";
import { drawTableCard } from "../lib/share";
import { CardIcon } from "./Cards";
import { recoverStageLabel } from "../../shared/injuries";
import type { InjuryWatchGroupDTO } from "../../shared/types";

interface PlayerRow {
  playerId: number;
  playerName: string;
  teamName: string;
  count: number;
}

interface InjuryRow extends PlayerRow {
  injured?: boolean;
}

/** 射手榜行：count 为总进球（含点球），penGoals 为其中点球数 */
interface ScorerRow extends PlayerRow {
  penGoals: number;
}

interface CardsPlayerRow {
  playerId: number;
  playerName: string;
  teamName: string;
  yellows: number;
  reds: number;
  suspended?: boolean;
}

interface TeamRow {
  teamId: number;
  teamName: string;
  count: number;
}

interface CardsTeamRow {
  teamId: number;
  teamName: string;
  yellows: number;
  reds: number;
  /** 公平竞赛积分（黄牌×系数 + 红牌×系数）；旧接口可能缺省 */
  fairPlay?: number;
}

interface ToplistsData {
  scorers: ScorerRow[];
  assists: PlayerRow[];
  cardsPlayers: CardsPlayerRow[];
  injuries: InjuryRow[];
  teamGoals: TeamRow[];
  teamConceded: TeamRow[];
  cleanSheets: TeamRow[];
  cardsTeams: CardsTeamRow[];
}

function RankTable({
  title,
  head,
  rows,
  action,
}: {
  title: string;
  head: string[];
  rows: React.ReactNode[][];
  action?: React.ReactNode;
}) {
  if (rows.length === 0) return null;
  return (
    <>
      <div className="rank-head">
        <h3>{title}</h3>
        {action}
      </div>
      <table className="table">
        <thead>
          <tr>
            {head.map((h) => (
              <th scope="col" key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

type Seg = "player" | "team";

interface ListDef {
  key: string;
  name: string;
  title: string;
  head: string[];
  rows: React.ReactNode[][];
  plain: string[][];
  colWidths: number[];
  nameCol: number[];
}

// 单赛事榜单：顶部球员榜/球队榜分段，左列菜单选具体榜单
export function Toplists({
  tid,
  base,
  share,
}: {
  tid: number;
  base: string;
  share?: { tournamentName: string; url: string; coverUrl?: string | null } | null;
}) {
  const [data, setData] = useState<ToplistsData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [watch, setWatch] = useState<InjuryWatchGroupDTO[] | null>(null);
  const [watchErr, setWatchErr] = useState<string | null>(null);
  const [seg, setSeg] = useState<Seg>("player");
  const [sel, setSel] = useState("scorers");

  useEffect(() => {
    let on = true;
    // 榜单是读模型：公开页遇到 503 要跨一个 alarm 周期重试；admin 同组件复用，admin 不重试
    const req =
      base === "/api/public"
        ? withReadModelRetry(() => api<ToplistsData>(`${base}/tournaments/${tid}/toplists`))
        : api<ToplistsData>(`${base}/tournaments/${tid}/toplists`);
    req
      .then((d) => {
        if (on) setData(d);
      })
      .catch((e) => {
        if (on) setErr(e instanceof Error ? e.message : "加载失败");
      });
    return () => {
      on = false;
    };
  }, [tid, base]);

  // 伤停动态是板块、不是榜单：单独拉一次，失败不挡榜单本身，但也不能静默成「本轮没有伤停」
  useEffect(() => {
    let on = true;
    setWatch(null);
    setWatchErr(null);
    api<{ groups: InjuryWatchGroupDTO[] }>(`${base}/tournaments/${tid}/injuries`)
      .then((d) => {
        if (on) setWatch(d.groups);
      })
      .catch((e: unknown) => {
        if (!on) return;
        setWatch([]);
        setWatchErr(e instanceof Error ? e.message : "加载失败");
      });
    return () => {
      on = false;
    };
  }, [tid, base]);

  if (err) return <p className="error-msg" role="alert">{err}</p>;
  if (!data) return <p className="muted">加载中…</p>;

  // 牌徽标用 CSS 画的纯色牌（与时间线一致）；分享卡 plain 文本仍用 emoji
  const cards = (y: number, r: number) => (
    <>
      {y > 0 && (
        <span title="黄牌" style={{ whiteSpace: "nowrap" }}>
          <CardIcon kind="yellow" /> {y}
        </span>
      )}
      {r > 0 && (
        <span title="红牌" style={{ marginLeft: y > 0 ? 8 : 0, whiteSpace: "nowrap" }}>
          <CardIcon kind="red" /> {r}
        </span>
      )}
    </>
  );

  const cardsText = (y: number, r: number) =>
    [y > 0 ? `${y}🟨` : "", r > 0 ? `${r}🟥` : ""].filter(Boolean).join(" ") || "0";

  // 射手榜进球列：总数（点球数），没点球就只写总数
  const goalText = (r: ScorerRow) => (r.penGoals > 0 ? `${r.count}(${r.penGoals})` : String(r.count));

  // 分享卡默认展示前 10（页面表格仍显示全部，行为不变）
  const cardTop10 = <R,>(rs: R[]) => rs.slice(0, 10);

  const playerLists: ListDef[] = [
    {
      key: "scorers",
      name: "射手榜",
      title: "射手榜",
      head: ["#", "球员", "球队", "进球"],
      rows: data.scorers.map((r, i) => [i + 1, r.playerName, r.teamName, goalText(r)]),
      plain: cardTop10(data.scorers).map((r, i) => [String(i + 1), r.playerName, r.teamName, goalText(r)]),
      colWidths: [0.5, 2.2, 2.0, 1],
      nameCol: [1, 2],
    },
    {
      key: "assists",
      name: "助攻榜",
      title: "助攻榜",
      head: ["#", "球员", "球队", "助攻"],
      rows: data.assists.map((r, i) => [i + 1, r.playerName, r.teamName, r.count]),
      plain: cardTop10(data.assists).map((r, i) => [String(i + 1), r.playerName, r.teamName, String(r.count)]),
      colWidths: [0.5, 2.2, 2.0, 1],
      nameCol: [1, 2],
    },
    {
      key: "cardsPlayers",
      name: "红黄牌榜",
      title: "红黄牌榜",
      head: ["#", "球员", "球队", "牌"],
      rows: data.cardsPlayers.map((r, i) => [
        i + 1,
        <>
          {r.playerName}
          {r.suspended && <span className="susp-badge">停赛中</span>}
        </>,
        r.teamName,
        cards(r.yellows, r.reds),
      ]),
      plain: cardTop10(data.cardsPlayers).map((r, i) => [
        String(i + 1),
        r.suspended ? `${r.playerName}（停赛中）` : r.playerName,
        r.teamName,
        cardsText(r.yellows, r.reds),
      ]),
      colWidths: [0.5, 2.2, 2.0, 1],
      nameCol: [1, 2],
    },
    {
      key: "injuries",
      name: "伤病榜",
      title: "伤病榜",
      head: ["#", "球员", "球队", "次数"],
      rows: data.injuries.map((r, i) => [
        i + 1,
        <>
          {r.playerName}
          {r.injured && <span className="injury-badge">伤停中</span>}
        </>,
        r.teamName,
        r.count,
      ]),
      plain: cardTop10(data.injuries).map((r, i) => [
        String(i + 1),
        r.injured ? `${r.playerName}（伤停中）` : r.playerName,
        r.teamName,
        String(r.count),
      ]),
      colWidths: [0.5, 2.2, 2.0, 1],
      nameCol: [1, 2],
    },
  ];

  const teamLists: ListDef[] = [
    {
      key: "teamGoals",
      name: "进球榜",
      title: "球队进球榜",
      head: ["#", "球队", "进球"],
      rows: data.teamGoals.map((r, i) => [i + 1, r.teamName, r.count]),
      plain: data.teamGoals.map((r, i) => [String(i + 1), r.teamName, String(r.count)]),
      colWidths: [0.5, 2.6, 1],
      nameCol: [1],
    },
    {
      key: "teamConceded",
      name: "失球榜",
      title: "球队失球榜（少者前）",
      head: ["#", "球队", "失球"],
      rows: data.teamConceded.map((r, i) => [i + 1, r.teamName, r.count]),
      plain: data.teamConceded.map((r, i) => [String(i + 1), r.teamName, String(r.count)]),
      colWidths: [0.5, 2.6, 1],
      nameCol: [1],
    },
    {
      key: "cleanSheets",
      name: "零封榜",
      title: "零封榜",
      head: ["#", "球队", "零封"],
      rows: data.cleanSheets.map((r, i) => [i + 1, r.teamName, r.count]),
      plain: data.cleanSheets.map((r, i) => [String(i + 1), r.teamName, String(r.count)]),
      colWidths: [0.5, 2.6, 1],
      nameCol: [1],
    },
    {
      key: "cardsTeams",
      name: "红黄牌榜",
      title: "球队红黄牌榜",
      head: ["#", "球队", "牌", "公平竞赛分"],
      rows: data.cardsTeams.map((r, i) => [
        i + 1,
        r.teamName,
        cards(r.yellows, r.reds),
        r.fairPlay ?? "—",
      ]),
      plain: data.cardsTeams.map((r, i) => [
        String(i + 1),
        r.teamName,
        cardsText(r.yellows, r.reds),
        r.fairPlay != null ? String(r.fairPlay) : "—",
      ]),
      colWidths: [0.5, 2.2, 1, 1.2],
      nameCol: [1],
    },
  ];

  const allEmpty =
    data.scorers.length +
      data.assists.length +
      data.cardsPlayers.length +
      data.injuries.length +
      data.teamGoals.length +
      data.teamConceded.length +
      data.cleanSheets.length +
      data.cardsTeams.length ===
    0;
  const watchSection = watchErr ? (
    <p className="error-msg" role="alert">伤停动态加载失败：{watchErr}</p>
  ) : (
    <InjuryWatchSection groups={watch ?? []} />
  );
  // 还没打完任何比赛，但可能已经有人登记伤停了——那种情况下板块仍要显示
  if (allEmpty) {
    return (
      <>
        <p className="muted">还没有比赛数据，打完比赛这里就有榜了。</p>
        {watchSection}
      </>
    );
  }

  const lists = seg === "player" ? playerLists : teamLists;
  const current = lists.find((l) => l.key === sel) ?? lists[0];

  const switchSeg = (s: Seg) => {
    setSeg(s);
    setSel(s === "player" ? "scorers" : "teamGoals");
  };

  return (
    <div className="toplists-tab">
      <div className="seg-control">
        <button
          type="button"
          className={seg === "player" ? "seg-btn active" : "seg-btn"}
          onClick={() => switchSeg("player")}
        >
          球员榜
        </button>
        <button
          type="button"
          className={seg === "team" ? "seg-btn active" : "seg-btn"}
          onClick={() => switchSeg("team")}
        >
          球队榜
        </button>
      </div>
      <div className="toplists-layout">
        <div className="toplist-menu">
          {lists.map((l) => (
            <button
              type="button"
              key={l.key}
              className={l.key === current.key ? "menu-item active" : "menu-item"}
              onClick={() => setSel(l.key)}
            >
              {l.name}
            </button>
          ))}
        </div>
        <div className="toplist-panel">
          {current.rows.length === 0 ? (
            <p className="muted">这项还没有数据，打完比赛就有了。</p>
          ) : (
            <RankTable
              title={current.title}
              head={current.head}
              rows={current.rows}
              action={
                share && (
                  <ShareButton
                    title={`分享「${current.title}」`}
                    url={share.url}
                    draw={(c) =>
                      drawTableCard(c, {
                        tournamentName: share.tournamentName,
                        title: current.title,
                        coverUrl: share.coverUrl ?? null,
                        columns: current.head,
                        colWidths: current.colWidths,
                        nameCol: current.nameCol,
                        rows: current.plain,
                        url: share.url,
                      })
                    }
                  />
                )
              }
            />
          )}
        </div>
      </div>
      {watchSection}
    </div>
  );
}

// 伤停动态：按队分组列出仍在伤停中的球员。
// 对外文案不写裸百分比（「伤愈 75%」很怪），用自然阶段词 + 进度条表达。
function InjuryWatchSection({ groups }: { groups: InjuryWatchGroupDTO[] }) {
  if (groups.length === 0) return null;
  return (
    <section className="inj-watch">
      <h3>伤停动态</h3>
      <p className="muted inj-watch-note">还在伤停中的球员。伤停按缺阵场次记。</p>
      <div className="inj-watch-groups">
        {groups.map((g) => (
          <div className="inj-watch-group" key={g.teamId}>
            <b className="inj-watch-team">
              <TeamLogo name={g.teamName} url={g.logoUrl} size={16} />
              {g.teamName}
            </b>
            <ul>
              {g.injuries.map((w) => {
                const rest = w.misses.filter((m) => m.status !== "finished").length;
                const stage = recoverStageLabel(w.recoverPercent);
                return (
                  <li key={w.playerId}>
                    <div className="iw-line">
                      <span className="iw-name">{w.playerName}</span>
                      <span className={`iw-sev${w.severity === "major" ? " iw-sev-major" : ""}`}>
                        {w.severity === "major" ? "重伤" : "轻伤"}
                      </span>
                      {w.injuryName && <span className="iw-hurt">{w.injuryName}</span>}
                      <span className="iw-rest">
                        还缺 {rest} 场 · {stage}
                      </span>
                    </div>
                    <div className="iw-bar" title={stage}>
                      <i style={{ width: `${Math.min(100, Math.max(5, w.recoverPercent))}%` }} />
                    </div>
                    <div className="iw-from">伤于 {w.injuredInLabel}</div>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
