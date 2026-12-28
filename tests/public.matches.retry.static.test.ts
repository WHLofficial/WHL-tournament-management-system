// 公开 /matches 读模型冷 miss 服务端返回 503 + Retry-After:10，JobRunnerDO 每 10s 采样一次。
// 公开赛事页（初始按轮 + live 轮询）与公开单场页（两回合 legs）必须用 withReadModelRetry 跨
// 重建周期重试，否则冷 key 直接闪错误 / 丢副注。页面组件测试要拖进整个网络层，这里锁源码接线事实。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const tournament = readFileSync("src/pages/PublicTournament.tsx", "utf8");
const detail = readFileSync("src/pages/PublicMatchDetail.tsx", "utf8");

describe("公开 /matches 接线 withReadModelRetry", () => {
  it("PublicTournament 初始按轮与 live 轮询两处 /matches 请求都包在 withReadModelRetry 里", () => {
    expect(tournament).toContain('import { withReadModelRetry } from "../lib/retry"');
    // 调用与 api 调用之间允许换行/空白（≤200 字符），但必须落在同一个 withReadModelRetry 回调里。
    const wrapped = tournament.match(
      /withReadModelRetry\(\(\)\s*=>[\s\S]{0,200}?api<\{ matches: MatchDTO\[\] \}>\(path\)/g,
    );
    expect(wrapped?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("PublicMatchDetail 两回合 legs 的 /matches 请求包在 withReadModelRetry 里", () => {
    expect(detail).toContain('import { withReadModelRetry } from "../lib/retry"');
    expect(detail).toMatch(
      /withReadModelRetry\(\(\)[\s\S]{0,200}?api<\{ matches: MatchDTO\[\] \}>\(\s*`\/api\/public\/tournaments\/\$\{tid\}\/matches\?stageId=/,
    );
  });
});
