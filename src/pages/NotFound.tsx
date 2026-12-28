import { Link } from "react-router";
import { Page } from "../components/ui";

export function NotFound() {
  return (
    <Page>
      <h1>页面不存在</h1>
      <p className="muted">链接可能已失效或写错了，请检查地址后重试。</p>
      <p>
        <Link to="/">← 回到首页</Link>
      </p>
    </Page>
  );
}
