import { useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { ROLE_LABEL, roleHome, useAuth } from "../auth";

// 页面容器；TopBar 由 App 全局挂载
export function Page({ children }: { children: ReactNode }) {
  return <main id="main-content" tabIndex={-1} className="container">{children}</main>;
}

export function RequireRole({ roles, children }: { roles: string[]; children: ReactNode }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return <Page>加载中…</Page>;
  if (!user) return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  if (!roles.includes(user.role))
    return (
      <Page>
        <h1>没有权限</h1>
        <p>这个页面需要 {roles.map((r) => ROLE_LABEL[r as keyof typeof ROLE_LABEL] ?? r).join(" / ")} 权限，当前账号是「{user.name}」（{ROLE_LABEL[user.role] ?? user.role}）。</p>
        <p>
          <Link to="/">返回首页</Link>
          {roleHome(user.role) !== "/" ? (
            <>
              {" · "}
              <Link to={roleHome(user.role)}>返回我的工作台</Link>
            </>
          ) : null}
        </p>
      </Page>
    );
  return <>{children}</>;
}

export function Field(props: {
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  autoComplete?: string;
}) {
  return (
    <label className="field">
      {props.label}
      <input
        type={props.type ?? "text"}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        autoComplete={props.autoComplete}
      />
    </label>
  );
}

export function SubmitButton({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <button className="btn" type="submit" disabled={busy}>
      {busy ? "处理中…" : children}
    </button>
  );
}

export function useSubmit() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : "出错了，请重试");
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, setError, run };
}

export function AuthForm({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Page>
      <div className="card auth-card">
        <h2>{title}</h2>
        {children}
      </div>
    </Page>
  );
}

export type { FormEvent };
