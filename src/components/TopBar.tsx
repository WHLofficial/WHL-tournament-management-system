import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { ROLE_LABEL, useAuth } from "../auth";
import { setTzPref, tzLabel, useTzPref, type TzPref } from "../lib/datetime";
import { GUESS_URL } from "../lib/links";
import { CreditsButton } from "./Credits";

/** 账号相关的三个工具页收进「账号与审计」下拉；组里只剩一项时直接当普通链接显示 */
type NavItem = { to: string; label: string };
/** 平铺导航与折叠面板共用的项定义：show 控制可见性，on 为当前页高亮 */
type ShownNavItem = NavItem & { show: boolean; on: boolean };

// 显示时区三档，默认北京时间（偏好持久化在 localStorage，见 lib/datetime.ts）
const TZ_OPTIONS: readonly [TzPref, string][] = [
  ["asia/shanghai", "北京时间"],
  ["utc", "UTC"],
  ["system", "跟随浏览器"],
];

export function TopBar() {
  const { user, loading, logout, authMode, authHome } = useAuth();
  const { pathname } = useLocation();
  const forced = user?.mustChangePassword === true;
  const isAdmin = user?.role === "admin" || user?.role === "superadmin";
  // 登出两段式确认：点一下进入待确认，再点才真登出，5 秒不点自动还原
  const [confirming, setConfirming] = useState(false);
  // 登出状态播报（常驻 polite live region）：确认提示 / 超时提示，关闭菜单时清空
  const [logoutNotice, setLogoutNotice] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const accountBtnRef = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);
  // 下拉：Esc 关闭并归还焦点、点外部关闭（不抢焦点）、换页自动收起
  useEffect(() => {
    if (!menuOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setMenuOpen(false);
        accountBtnRef.current?.focus();
      }
    }
    function onDown(e: MouseEvent) {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [menuOpen]);
  // 右上角 ≡ 菜单：平铺的时区三档与登出并进这里，未登录也可见（公开页的时间显示对所有访客
  // 生效），交互与折叠导航面板同款（Esc / 点外部关闭）
  const tz = useTzPref();
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement | null>(null);
  const userBtnRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!userMenuOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setUserMenuOpen(false);
        userBtnRef.current?.focus();
      }
    }
    function onDown(e: MouseEvent) {
      if (!userMenuRef.current?.contains(e.target as Node)) setUserMenuOpen(false);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [userMenuOpen]);
  useEffect(() => {
    setMenuOpen(false);
    setUserMenuOpen(false);
  }, [pathname]);
  // ≡ 菜单关闭（Esc / 点外部 / 路由 / 打开账号面板）时若仍在确认态：清 timer、复位并清播报。
  // 超时发生在菜单保持展开期间，不触发本 effect，超时提示不会被立刻清掉。
  useEffect(() => {
    if (userMenuOpen) return;
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setConfirming(false);
    setLogoutNotice("");
  }, [userMenuOpen]);
  function requestLogout() {
    if (!confirming) {
      setConfirming(true);
      setLogoutNotice("再点一次确认退出，5 秒内自动取消");
      timer.current = window.setTimeout(() => {
        timer.current = null;
        setConfirming(false);
        setLogoutNotice("退出确认已超时，已取消");
      }, 5000);
      return;
    }
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setConfirming(false);
    setLogoutNotice("");
    void logout();
    // 登出已生效，别让弹层停在匿名态；确认文案只在菜单内展示，一击后仍保持展开
    setUserMenuOpen(false);
  }

  const accountMenu: NavItem[] = [
    { to: "/admin/codes", label: "注册码" },
    ...(user?.role === "superadmin"
      ? [
          { to: "/admin/accounts", label: "账号管理" },
          { to: "/admin/audit", label: "审计日志" },
        ]
      : []),
  ];
  // 平铺导航与窄屏菜单共用这一份项定义（平铺放不下的宽度段整体折叠，见 .user-menu-nav 断点）。
  // 当前页高亮：赛事管理只管 /admin 与赛事详情（/admin/t/:id），其余按前缀认领
  const canAdmin = user != null && !forced && isAdmin;
  const navItems: ShownNavItem[] = [
    { to: "/tactics", label: "战术板", show: !forced, on: pathname === "/tactics" },
    { to: "/my-team", label: "我的球队", show: user != null && !forced, on: pathname.startsWith("/my-team") },
    { to: "/admin", label: "赛事管理", show: canAdmin, on: pathname === "/admin" || pathname.startsWith("/admin/t/") },
    { to: "/admin/seasons", label: "赛季排期", show: canAdmin, on: pathname.startsWith("/admin/seasons") },
    { to: "/admin/teams", label: "球队库", show: canAdmin, on: pathname.startsWith("/admin/teams") },
    { to: "/admin/injuries", label: "伤停管理", show: canAdmin, on: pathname.startsWith("/admin/injuries") },
    ...accountMenu.map((m) => ({ to: m.to, label: m.label, show: canAdmin, on: pathname.startsWith(m.to) })),
  ];
  const shownNav = navItems.filter((n) => n.show);
  // 折叠档位按身份定（平铺导航放得下的最小宽度随链接数增长，档位宽度 = 各身份的实测单行临界）：
  // superadmin（6 链接 + 「账号与审计」下拉）≤1253 折叠；admin（7 链接，注册码平铺）≤1100 折叠；
  // 普通用户 / 教练（2 链接）≤900 折叠；匿名（1 链接）与强制改密（0 链接）任何宽度都放得下，
  // 绝不折叠——顶栏不挂档位类，汉堡开关常驻 DOM 但 CSS 永不显示它。
  const navTier =
    user == null || forced
      ? null
      : user.role === "superadmin"
        ? "nav-wide"
        : user.role === "admin"
          ? "nav-mid"
          : "nav-compact";
  // 平铺导航（桌面）：账号组收进下拉，其余项平铺；折叠面板仍用全量 shownNav（触达面板不做二级导航）
  const isAccount = (n: ShownNavItem) => accountMenu.some((m) => m.to === n.to);
  const mainShown = shownNav.filter((n) => !isAccount(n));
  const accountShown = shownNav.filter(isAccount);
  const cls = (active: boolean) => (active ? "on" : undefined);

  return (
    <header className={navTier ? `topbar ${navTier}` : "topbar"}>
      <Link to="/" className="brand">
        <img className="brand-logo" src="/assets/brand/whl-badge-96.webp" alt="WHL 徽章" />
        <span>WHL 赛事系统</span>
      </Link>
      <nav className="nav-links">
        {mainShown.map((item) => (
          <Fragment key={item.to}>
            {/* 个人入口与管理入口之间的细线：管理组第一项（赛事管理）之前 */}
            {item.to === "/admin" ? <span className="nav-sep" aria-hidden="true" /> : null}
            <Link to={item.to} className={cls(item.on)} aria-current={item.on ? "page" : undefined}>
              {item.label}
            </Link>
          </Fragment>
        ))}
        {accountShown.length === 1 ? (
          <Link
            to={accountShown[0].to}
            className={cls(accountShown[0].on)}
            aria-current={accountShown[0].on ? "page" : undefined}
          >
            {accountShown[0].label}
          </Link>
        ) : accountShown.length > 1 ? (
          /* 「账号与审计」下拉：账号组三项不逐个平铺；当前页落在组内任一项时按钮同步高亮 */
          <div className="nav-menu" ref={menuRef}>
            <button
              ref={accountBtnRef}
              type="button"
              className={`nav-menu-btn${accountShown.some((n) => n.on) ? " on" : ""}`}
              aria-expanded={menuOpen}
              aria-controls="nav-account-menu"
              onClick={() => {
                setMenuOpen((v) => !v);
                setUserMenuOpen(false);
              }}
            >
              账号与审计
              <i className="nav-caret" aria-hidden="true">
                ▾
              </i>
            </button>
            {menuOpen ? (
              <div id="nav-account-menu" className="nav-menu-list">
                {accountShown.map((m) => (
                  <Link
                    key={m.to}
                    to={m.to}
                    className={cls(m.on)}
                    aria-current={m.on ? "page" : undefined}
                    onClick={() => setMenuOpen(false)}
                  >
                    {m.label}
                  </Link>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </nav>
      <div className="topbar-right">
        {!forced && <CreditsButton />}
        {!forced && (
          <a className="btn-guess" href={GUESS_URL} target="_blank" rel="noopener noreferrer">
            去竞猜站↗
          </a>
        )}
        {/* 显示时区三档与登出已收进右上角 ≡ 菜单（见 .user-menu-wrap） */}
        {loading ? null : user ? (
          <span className="userbox">
            {user.name}
            <span className="role-badge">{user.locked ? "观众" : ROLE_LABEL[user.role]}</span>
            {authMode === "oidc" ? (
              <a href={authHome ? `${authHome}/password` : "/password"}>改密码</a>
            ) : (
              <Link to="/password">改密码</Link>
            )}
          </span>
        ) : (
          <span className="userbox">
            {authMode === "oidc" ? (
              <>
                {/* OIDC 模式：登录/注册入口指向本站 RP 发起端点与认证中心注册页 */}
                <a href="/api/auth/login">登录</a>
                <a href={authHome ? `${authHome}/register` : "/register"}>注册</a>
              </>
            ) : (
              <>
                <Link to="/login">登录</Link>
                <Link to="/register">注册</Link>
              </>
            )}
          </span>
        )}
        {/* 右上角 ≡ 菜单：时区三档与登出并进同一弹层；未登录也渲染（时区对公开页生效），
            登出项只在已登录态出现。放在用户三态条件之后是这条约束的唯一实现方式 */}
        <div className="user-menu-wrap" ref={userMenuRef}>
          <button
            ref={userBtnRef}
            type="button"
            className="user-menu-btn"
            aria-label="菜单"
            aria-controls="user-menu-panel"
            aria-expanded={userMenuOpen}
            title={`菜单（显示时区：${tzLabel(tz)}）`}
            onClick={() => {
              setUserMenuOpen((v) => !v);
              setMenuOpen(false);
            }}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
              <path d="M4 7h16M4 12h16M4 17h16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
          {userMenuOpen ? (
            <div id="user-menu-panel" className="user-menu">
              {/* 窄屏时平铺导航折叠，导航项并入这同一个菜单；桌面端这一段被 CSS 隐藏，
                  避免出现两个 ≡ 或重复导航 */}
              {shownNav.length > 0 ? (
                <div className="user-menu-nav">
                  {shownNav.map((item) => (
                    <Link
                      key={item.to}
                      to={item.to}
                      className={cls(item.on)}
                      aria-current={item.on ? "page" : undefined}
                      onClick={() => setUserMenuOpen(false)}
                    >
                      {item.label}
                    </Link>
                  ))}
                </div>
              ) : null}
              {/* 顶栏不再挂时钟图标，当前时区档只在这里能一眼看到；时区三档为普通 aria-pressed 按钮组 */}
              <div role="group" aria-labelledby="user-menu-tz-label">
                <p id="user-menu-tz-label" className="user-menu-head">
                  显示时区：{tzLabel(tz)}
                </p>
                {TZ_OPTIONS.map(([value, text]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={tz === value}
                    onClick={() => {
                      setTzPref(value);
                      setUserMenuOpen(false);
                    }}
                  >
                    {tz === value ? <span aria-hidden="true">✓ </span> : null}
                    {text}
                  </button>
                ))}
              </div>
              {/* 登出保持客户端 logout() 两段式确认（「登出」→「再点一次确认退出」，5 秒自动还原）；
                  改密码链接留在用户区不收进来 */}
              {user ? (
                <>
                  <div className="user-menu-sep" role="separator" />
                  <button
                    type="button"
                    className={`menu-logout${confirming ? " confirming" : ""}`}
                    onClick={requestLogout}
                  >
                    {confirming ? "再点一次确认退出" : "登出"}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <span className="sr-only" role="status" aria-live="polite">{logoutNotice}</span>
    </header>
  );
}
