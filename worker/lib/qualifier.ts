// 资格赛分树纯函数：N 支参赛队按 Q 个晋级名额分成 Q 棵单败淘汰树。
// 不依赖 worker 全局、不碰 IO，前端展示与 worker 落位共用同一份推导结果。
// 分档规则见 spec §3.2：Q/N = 1/4 每树 4 队；1/4 < Q/N <= 1/2 均衡分树；
// Q/N < 1/4 每树至少 4 队，按「总轮空 -> 最大最小差」取最优。

export type QualifierBand = "low" | "quarter" | "high";

export type QualifierTree = {
  tree: number;
  size: number;
  rounds: number;
  byes: number;
  slotsRound1: number;
};

export type QualifierShape = {
  n: number;
  q: number;
  band: QualifierBand;
  trees: QualifierTree[];
  totalMatches: number;
  maxRounds: number;
};

export class QualifierError extends Error {}

function nextPowerOfTwo(size: number): number {
  return 2 ** Math.ceil(Math.log2(size));
}

function byesFor(size: number): number {
  return nextPowerOfTwo(size) - size;
}

// 少轮空档（4q < n）：q 棵树每棵至少 4 队，非增枚举所有分法，
// 按 [总轮空, 最大最小差, 分法字典序] 取最小，最后升序返回。
// 单树上限 g = n - 4*(q-1)：其余树各留 4 队；不能写成 ceil(n/q)，
// 否则 12 进 2 的 4+8 会被错误排除。
function lowBandSizes(n: number, q: number): number[] {
  const g = n - 4 * (q - 1);
  const current: number[] = [];
  let bestSizes: number[] = [];
  let bestByes = Number.POSITIVE_INFINITY;
  let bestSpread = Number.POSITIVE_INFINITY;
  let bestKey = "";

  const evaluate = () => {
    const byes = current.reduce((sum, size) => sum + byesFor(size), 0);
    const spread = current[0] - current[current.length - 1];
    const key = current.join(",");
    const better =
      byes < bestByes ||
      (byes === bestByes &&
        (spread < bestSpread || (spread === bestSpread && key < bestKey)));
    if (better) {
      bestByes = byes;
      bestSpread = spread;
      bestKey = key;
      bestSizes = [...current];
    }
  };

  const dfs = (remaining: number, slots: number, maxSize: number) => {
    if (slots === 0) {
      if (remaining === 0) evaluate();
      return;
    }
    // 当前树至少 4 队，且要给剩余 slots-1 棵树各留 4 队。
    const hi = Math.min(maxSize, remaining - 4 * (slots - 1));
    for (let size = hi; size >= 4; size--) {
      current.push(size);
      dfs(remaining - size, slots - 1, size);
      current.pop();
    }
  };

  dfs(n, q, g);
  return bestSizes.slice().sort((a, b) => a - b);
}

export function qualifierShape(n: number, q: number): QualifierShape {
  if (!Number.isInteger(n) || n < 2 || n > 32) {
    throw new QualifierError("参赛队数需在 2 到 32 之间");
  }
  const maxQ = Math.floor(n / 2);
  if (!Number.isInteger(q) || q < 1 || q > maxQ) {
    throw new QualifierError(
      `晋级名额需在 1 到 floor(N/2) 之间（N=${n} 时上限为 ${maxQ}）`
    );
  }

  const band: QualifierBand = 4 * q === n ? "quarter" : 4 * q < n ? "low" : "high";

  let sizes: number[];
  if (band === "quarter") {
    sizes = Array.from({ length: q }, () => 4);
  } else if (band === "high") {
    const base = Math.floor(n / q);
    const rem = n % q;
    sizes = [
      ...Array.from({ length: rem }, () => base + 1),
      ...Array.from({ length: q - rem }, () => base),
    ].sort((a, b) => a - b);
  } else {
    sizes = lowBandSizes(n, q);
  }

  const trees: QualifierTree[] = sizes.map((size, index) => {
    const rounds = Math.ceil(Math.log2(size));
    return {
      tree: index + 1,
      size,
      rounds,
      byes: byesFor(size),
      slotsRound1: 2 ** rounds / 2,
    };
  });

  return {
    n,
    q,
    band,
    trees,
    totalMatches: n - q,
    maxRounds: Math.max(...trees.map((tree) => tree.rounds)),
  };
}

// spec §5.1/§10 使用的名字：只要树，不要整份 shape。
export function qualifierTrees(n: number, q: number): QualifierTree[] {
  return qualifierShape(n, q).trees;
}
