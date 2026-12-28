// P2-B：/feed 与 /home 改读 D1 读模型后，冷 miss 会返回 503 + Retry-After:10；
// 首页与快讯档案页必须用 withReadModelRetry 跨 JobRunnerDO 的 alarm 周期重试，
// 否则一次冷 miss 直接甩给用户。页面组件测试要拖进整个网络层，这里锁源码接线事实。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const home = readFileSync("src/pages/Home.tsx", "utf8");
const news = readFileSync("src/pages/NewsPage.tsx", "utf8");

describe("首页/快讯页接线 withReadModelRetry（P2-B）", () => {
  it("Home 的 /api/public/home?feed=0 与 /api/public/feed 请求都包在 withReadModelRetry 里", () => {
    expect(home).toContain('import { withReadModelRetry } from "../lib/retry"');
    // 泛型参数在调用与 URL 之间，允许中间任意字符（含换行），只要求同一表达式内。
    expect(home).toMatch(
      /withReadModelRetry\(\(\) =>[\s\S]{0,600}?"\/api\/public\/home\?feed=0&limit=16"/,
    );
    expect(home).toMatch(
      /withReadModelRetry\(\(\) =>[\s\S]{0,600}?"\/api\/public\/feed\?limit=16&withReactions=1"/,
    );
  });

  it("NewsPage 的 /api/public/feed 请求包在 withReadModelRetry 里，done 口径不变", () => {
    expect(news).toContain('import { withReadModelRetry } from "../lib/retry"');
    expect(news).toMatch(
      /withReadModelRetry\(\(\) =>[\s\S]{0,300}?`\/api\/public\/feed\?limit=\$\{PAGE\}\$\{q\}`/,
    );
    // 失败不置 done：用户还能再点「加载更多」重试。
    expect(news).toContain("if (d.items.length === 0) setDone(true);");
  });
});
