import type { Bindings } from "../env";

/**
 * 触发某赛事积分榜读模型的后台重建。
 *
 * 返回 null 表示当前环境没有 COMPUTE 绑定（本地单测/无 DO 部署），调用方直接跳过。
 * 调用方负责把 Promise 交给 waitUntil，并吞掉失败：读模型是派生数据，重建失败不能影响写路径。
 */
export function rebuildStandingsReadModel(
  env: Bindings,
  tournamentId: number
): Promise<Response> | null {
  if (!env.COMPUTE) return null;
  const id = env.COMPUTE.idFromName(`standings:${tournamentId}`);
  return env.COMPUTE.get(id).fetch(
    `https://compute.internal/rebuild?rebuild=standings&tid=${tournamentId}`
  );
}
