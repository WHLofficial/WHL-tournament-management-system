import { useEffect, useState } from "react";
import { api } from "../api";
import { useAuth } from "../auth";
import { useTimeFmt } from "../lib/datetime";
import { Page, SubmitButton, useSubmit } from "../components/ui";

type SignupCodeRow = {
  /** 认证中心注册码表主键就是 sha256，没有自增 id：这里是码哈希的前 12 位指纹，只当行标识用 */
  id: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  createdAt: string;
};

// 注册码状态：看次数与过期时间，明码不可回查
function codeStatus(r: SignupCodeRow) {
  const expired = r.expiresAt !== null && new Date(r.expiresAt).getTime() < Date.now();
  if (expired) return "已过期";
  if (r.maxUses !== null && r.usedCount >= r.maxUses) return "已用完";
  return "可用";
}

export function AdminCodes() {
  const { dateTime } = useTimeFmt();
  const { user } = useAuth();
  const isSuper = user?.role === "superadmin";
  const [rows, setRows] = useState<SignupCodeRow[] | null>(null);
  const [maxUses, setMaxUses] = useState("1");
  const [hours, setHours] = useState("24");
  const [newCode, setNewCode] = useState<string | null>(null);
  const [allowOpen, setAllowOpen] = useState<boolean | null>(null);
  const [toggleErr, setToggleErr] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const gen = useSubmit();
  // 「不限」是注册码语义（缺省即不过期/不限次），不是格式化回退，所以保留在组件里
  const fmt = (t: string | null) => (t ? dateTime(t) : "不限");

  async function load() {
    const [d, s] = await Promise.all([
      api<{ codes: SignupCodeRow[] }>("/api/admin/signup-codes"),
      api<{ allowOpenReg: boolean }>("/api/admin/org-settings"),
    ]);
    setRows(d.codes);
    setAllowOpen(s.allowOpenReg);
    setLoadErr(null);
  }

  useEffect(() => {
    // 拉失败时开关会停在「关」，而它看起来和「线上就是关」一模一样
    load().catch((e: unknown) => {
      setLoadErr(e instanceof Error ? e.message : "加载失败");
      setRows([]);
    });
  }, []);

  async function toggleOpen(checked: boolean) {
    const prev = allowOpen;
    setAllowOpen(checked);
    try {
      await api("/api/admin/org-settings", {
        method: "PUT",
        body: { allowOpenReg: checked },
      });
      setToggleErr(null);
    } catch (err) {
      setAllowOpen(prev);
      setToggleErr(err instanceof Error ? err.message : "保存失败");
    }
  }

  function generate(e: React.FormEvent) {
    e.preventDefault();
    void gen.run(async () => {
      const d = await api<{ code: string }>("/api/admin/signup-codes", {
        method: "POST",
        body: {
          maxUses: maxUses === "" ? null : Number(maxUses),
          expiresInHours: hours === "" ? null : Number(hours),
        },
      });
      setNewCode(d.code);
      await load();
    });
  }

  return (
    <Page>
      <div className="page-head">
        <h1>注册码</h1>
      </div>
      <p className="hint">
        注册码选填：有码注册可直接绑队；开关打开后没码也能注册，会建「观众」账号（锁定绑队，需在账号管理解锁）。
        明码只在生成时显示一次，库里的哈希查不回来——发给要注册的人就行。
      </p>

      {loadErr && (
        <p className="error-msg" role="alert">
          注册码与开关状态加载失败：{loadErr}。下面开关显示为「关」不代表线上状态，请刷新页面重试。
        </p>
      )}

      <div className="card">
        <h3>无码注册</h3>
        <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="checkbox"
            checked={allowOpen ?? false}
            disabled={allowOpen === null || !isSuper}
            onChange={(e) => void toggleOpen(e.target.checked)}
          />
          允许无注册码注册（观众号，锁定绑队，账号管理里可解锁）
        </label>
        {!isSuper && <p className="muted">开关仅超管可改。</p>}
        {toggleErr && <p className="error-msg" role="alert">{toggleErr}</p>}
      </div>

      <div className="card">
        <h3>生成注册码</h3>
        <form className="inline-form" onSubmit={generate}>
          <label>
            可用次数{" "}
            <input
              className="input"
              type="number"
              min="1"
              style={{ width: "5em" }}
              value={maxUses}
              onChange={(e) => setMaxUses(e.target.value)}
              placeholder="不限"
            />
          </label>
          <label>
            有效期（小时）{" "}
            <input
              className="input"
              type="number"
              min="1"
              style={{ width: "5em" }}
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              placeholder="不限"
            />
          </label>
          <SubmitButton busy={gen.busy}>生成</SubmitButton>
        </form>
        {gen.error && <p className="error-msg" role="alert">{gen.error}</p>}
        {newCode && (
          <p className="code-reveal">
            新注册码（只显示这一次，赶紧复制）：
            <strong className="code-text">{newCode}</strong>
          </p>
        )}
      </div>

      <div className="card">
        <h3>最近生成的注册码</h3>
        {rows === null ? (
          <p className="muted">加载中…</p>
        ) : rows.length === 0 ? (
          loadErr ? null : <p className="muted">还没有生成过注册码。</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">生成时间</th>
                <th scope="col">已用 / 上限</th>
                <th scope="col">过期时间</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{fmt(r.createdAt)}</td>
                  <td>
                    {r.usedCount} / {r.maxUses ?? "不限"}
                  </td>
                  <td>{fmt(r.expiresAt)}</td>
                  <td>{codeStatus(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Page>
  );
}