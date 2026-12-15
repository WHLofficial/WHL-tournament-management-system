import { useCallback, useEffect } from "react";
import { useSearchParams } from "react-router";

/**
 * 把当前 tab 落进 URL 查询参数（`?tab=`），让它成为唯一真源：
 * - 读取：参数合法就用它，缺失/非法回退 fallback；
 * - 补齐：ready 后 URL 与判定结果不一致（缺省或非法值）时用 replace 静默纠正，不新增历史；
 * - 切换：setTab 默认 push（可后退回上一个 tab），replace 显式覆盖；drop 用来顺手清掉
 *   只属于旧 tab 的附属参数（如 segment/tname）；点到当前 tab 是 no-op，不产生重复历史。
 * 只读写查询参数，不碰 path/hash。
 */
export function useTabParam<T extends string>({
  tabs,
  fallback,
  param = "tab",
  ready = true,
}: {
  tabs: readonly T[];
  fallback: T;
  param?: string;
  ready?: boolean;
}): {
  tab: T;
  setTab: (next: T, opts?: { replace?: boolean; drop?: readonly string[] }) => void;
} {
  const [searchParams, setSearchParams] = useSearchParams();
  const raw = searchParams.get(param);
  const tab = raw && tabs.includes(raw as T) ? (raw as T) : fallback;

  useEffect(() => {
    if (!ready || raw === tab) return;
    const next = new URLSearchParams(searchParams);
    next.set(param, tab);
    setSearchParams(next, { replace: true });
    // tabs 与 raw 都不进依赖：两者都只是 searchParams+param 的派生值（纯函数），
    // 判定结果变化必然经由 tab/searchParams 体现，放进来只会让调用方的新数组字面量反复触发。
  }, [ready, param, tab, searchParams, setSearchParams]);

  const setTab = useCallback(
    (next: T, opts?: { replace?: boolean; drop?: readonly string[] }) => {
      if (next === tab) return;
      const params = new URLSearchParams(searchParams);
      params.set(param, next);
      for (const key of opts?.drop ?? []) params.delete(key);
      setSearchParams(params, opts?.replace ? { replace: true } : undefined);
    },
    [searchParams, setSearchParams, param, tab],
  );

  return { tab, setTab };
}
