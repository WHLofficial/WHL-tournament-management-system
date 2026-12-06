// vitest 跑在 Node 下，无法解析 workerd 内置模块 `cloudflare:workers`。
// 这里给测试一份最小 DurableObject 基类（worker/durable/compute.ts 只用到 extends），
// 通过 vite.config.ts 的 test.alias 注入；wrangler 构建与运行时仍用真实模块。
export class DurableObject<Env = unknown> {
  protected ctx: unknown;
  protected env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
