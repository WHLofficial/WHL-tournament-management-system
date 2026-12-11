import type { Role } from "../shared/types";

export type Bindings = {
  DB: D1Database;
  KV: KVNamespace;
  ASSETS: Fetcher;
  MEDIA: R2Bucket;
  /** 2026-12：DO 计算层 spike。HTTP 路由只转发，重计算在 DO 里跑（Free DO 默认 30s CPU）。 */
  COMPUTE: DurableObjectNamespace;
  /** Free-first：后台任务执行器（SQLite-backed DO alarm）。未配置时只入队、不消费。 */
  JOB_RUNNER?: DurableObjectNamespace;
  /** v1.0.0：认证中心库（whl-auth）只读绑定——team 目录/绑定关系派生读；写通道走 lib/authClient */
  AUTH_DB?: D1Database;
  /** v1.0.0：机器通道 HMAC 密钥（与 auth 服务端 BIND_SECRET 同值），发码/烧码/解绑验签用 */
  AUTH_BIND_SECRET?: string;
  /** v5.9.0：管理通道 HMAC 密钥（与 auth 服务端 ADMIN_SECRET 同值）。
   *  与 AUTH_BIND_SECRET 分开：绑定通道泄漏不波及管理台，管理台密钥也不下发给插件。 */
  AUTH_ADMIN_SECRET?: string;
  /** 可选：会话 cookie 的 Domain 属性（如 ".example.com"），供同主域子系统共享登录态；不配则 host-only */
  COOKIE_DOMAIN?: string;
  /** 统一认证中心（迁移步骤②，auth 项目 PRD P0-7）：配置即 OIDC 模式；不配 = 兼容模式（共享 KV 会话） */
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  /** 本地联调兜底：wrangler dev 对 custom_domain 路由会重写 request.url 的 origin，用环境变量盖回真实源 */
  OIDC_REDIRECT_ORIGIN?: string;
  /** v4.0.0：俱乐部平台基址（如 https://club.whleague.win）。名册同步从它的 /api/squads 拉一线队快照，
   *  球员元数据（属性/徽章/身高）从它的 /api/players/meta 拉（见 lib/clubMeta.ts）。
   *  不配 = 两处都整体跳过；wrangler.jsonc 的 vars 里现配着生产地址，dev 与生产共用这一份。 */
  CLUB_API_BASE?: string;
  /** v5.0.0：球队建档双向同步的 HMAC 密钥（与俱乐部平台 TEAM_SYNC_SECRET 同值）。
   *  出站（推建队给 club）不配 = 只记同步失败、不阻断本地建队；入站（收 club 的建队推送）
   *  不配 = 端点 503 拒绝，写端点必须 fail-closed */
  TEAM_SYNC_SECRET?: string;
  /** v5.13.1：报分后主动 purge 公开 API 缓存（docs/public-cache-purge.md）。
   *  zone id 走 vars；token 走 secret（Zone.Cache Purge）。缺一即 no-op，行为退回纯 TTL。 */
  CLOUDFLARE_ZONE_ID?: string;
  CLOUDFLARE_PURGE_TOKEN?: string;
  /** 伤病抽选随机源（spec §10）。全部可选：未配置 = 只走 crypto。
   *  ENABLED=1 且配了 key 才尝试 random.org；REQUIRED=1 时失败返回 503 不降级；
   *  TIMEOUT_MS 默认 2000（有效范围 500–5000）。key 只能走 secret/.dev.vars，不得入库/出日志。 */
  RANDOM_ORG_ENABLED?: string;
  RANDOM_ORG_API_KEY?: string;
  RANDOM_ORG_REQUIRED?: string;
  RANDOM_ORG_TIMEOUT_MS?: string;
  /** v5.22.0：伤停分片刹车。值为 "false" 时 cron 不跑 sweep 扫描，只入队 active 读模型兜底。 */
  INJURY_RECALC_ENABLED?: string;
};

export type SessionUser = {
  id: number;
  name: string;
  role: Role;
  locked: boolean;
  mustChangePassword: boolean;
  /** 统一认证步骤③（auth P0-10）：OIDC 模式 = userinfo 下发的权限点；兼容模式 = []（判定走旧角色） */
  permissions: string[];
};

export type AdminActor = {
  id: number;
  /** auth 签发的 access token（aud=tour）：auth 用它识别操作者、复核 MFA 与权限点 */
  token: string;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: { user: SessionUser | null; adminActor?: AdminActor };
};
