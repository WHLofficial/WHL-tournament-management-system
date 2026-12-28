import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router";
import { api } from "../api";
import { useAuth } from "../auth";
import { AuthForm, Field, SubmitButton, useSubmit } from "../components/ui";
import type { MeResp } from "../../shared/types";

export function Register() {
  const { refresh, loading, authMode, authHome, user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  // 被 RequireRole 踢过来时带着原路径，注册完送回去
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  const { busy, error, run } = useSubmit();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [signupCode, setSignupCode] = useState("");
  const [email, setEmail] = useState("");

  // OIDC 模式：注册收口到认证中心（邀请码/开放注册语义不变）
  useEffect(() => {
    if (!loading && !user && authMode === "oidc" && authHome) {
      window.location.href = `${authHome}/register`;
    }
  }, [loading, user, authMode, authHome]);

  // 认证模式没回来前先等一下，避免表单闪一下又被跳走
  if (loading) {
    return (
      <AuthForm title="注册">
        <p className="hint">加载中…</p>
      </AuthForm>
    );
  }
  // 已登录还停在注册页直接送回原路径，OIDC 模式也一样
  if (user) return <Navigate to={from} replace />;
  if (authMode === "oidc") {
    return (
      <AuthForm title="注册">
        <p className="hint">注册已统一到 WHL 认证中心，正在跳转…</p>
        <p className="hint" style={{ marginTop: 12 }}>
          没有自动跳转？<a href={authHome ? `${authHome}/register` : "/"}>点这里继续</a>
        </p>
      </AuthForm>
    );
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      if (password !== password2) throw new Error("两次输入的密码不一致");
      await api<MeResp>("/api/auth/register", {
        method: "POST",
        body: { name, password, signupCode: signupCode.trim(), email: email.trim() || undefined },
      });
      await refresh();
      navigate(from);
    });
  }

  return (
    <AuthForm title="注册">
      <form onSubmit={onSubmit}>
        <Field label="昵称" value={name} onChange={setName} autoComplete="username" />
        <Field
          label="密码（至少 8 位，同时包含字母和数字）"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
        />
        <Field
          label="确认密码"
          type="password"
          value={password2}
          onChange={setPassword2}
          autoComplete="new-password"
        />
        <Field
          label="注册码（选填）"
          value={signupCode}
          onChange={setSignupCode}
          placeholder="8 位注册码"
        />
        <Field label="邮箱（选填）" type="email" value={email} onChange={setEmail} />
        {error && <p className="error-msg" role="alert">{error}</p>}
        <SubmitButton busy={busy}>注册</SubmitButton>
      </form>
      <p className="hint" style={{ marginTop: 12 }}>
        已有账号？<Link to="/login" state={location.state}>去登录</Link>
      </p>
    </AuthForm>
  );
}
