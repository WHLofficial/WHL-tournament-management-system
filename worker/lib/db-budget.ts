// D1 查询预算（finish design §8.1）：一个 phase 最多 28 条查询。
// 口径与 D1 计费一致：prepare(...).first/all/run/raw 各算 1 条，batch 整批算 1 条，exec 算 1 条。
// 预算在查询真正执行前扣减：第 29 条直接抛错，业务代码不会把超预算的写落库。

export class DbQueryBudgetExceeded extends Error {
  readonly used: number;
  readonly limit: number;

  constructor(used: number, limit: number) {
    super(`DB query budget exceeded: ${used} > ${limit}`);
    this.name = "DbQueryBudgetExceeded";
    this.used = used;
    this.limit = limit;
  }
}

export interface BudgetedD1 {
  db: D1Database;
  used(): number;
  assert(): void;
}

type StatementExecMethod = "first" | "all" | "run" | "raw";

const EXEC_METHODS: readonly StatementExecMethod[] = ["first", "all", "run", "raw"];

const isExecMethod = (prop: PropertyKey): prop is StatementExecMethod =>
  typeof prop === "string" && (EXEC_METHODS as readonly string[]).includes(prop);

export function budgetedD1(db: D1Database, limit: number): BudgetedD1 {
  let used = 0;

  // 超限时返回错误而不是同步抛出：D1 的查询方法都返回 Promise，
  // 预算错误也应通过同一个 Promise 链冒泡，调用方 .catch() 才能接住。
  const spend = (): DbQueryBudgetExceeded | null => {
    used += 1;
    return used > limit ? new DbQueryBudgetExceeded(used, limit) : null;
  };

  // 预算代理 → 原始语句。batch 必须把原始语句交给底层，否则 batch 内每条会被重复计数，
  // 且运行时的 D1 batch 只认识自己的语句对象。
  const rawByStatement = new WeakMap<object, D1PreparedStatement>();

  const wrapStatement = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, prop) {
        if (prop === "bind") {
          // bind 只延长链、不执行，因此不计数。
          return (...values: unknown[]) => wrapStatement(target.bind(...values));
        }
        const value: unknown = Reflect.get(target, prop, target);
        if (isExecMethod(prop)) {
          if (typeof value !== "function") return value;
          const exec = value as (...args: unknown[]) => Promise<unknown>;
          return (...args: unknown[]) => {
            const exceeded = spend();
            if (exceeded) return Promise.reject(exceeded);
            return exec.apply(target, args);
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    rawByStatement.set(wrapped, statement);
    return wrapped;
  };

  const wrappedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => wrapStatement(target.prepare(query));
      }
      if (prop === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const exceeded = spend();
          if (exceeded) return Promise.reject(exceeded);
          return target.batch(statements.map((statement) => rawByStatement.get(statement) ?? statement));
        };
      }
      if (prop === "exec") {
        return (query: string) => {
          const exceeded = spend();
          if (exceeded) return Promise.reject(exceeded);
          return target.exec(query);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    db: wrappedDb,
    used: () => used,
    assert: () => {
      if (used > limit) throw new DbQueryBudgetExceeded(used, limit);
    },
  };
}
