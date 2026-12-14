/**
 * csr.ts — the one compressed-sparse-row (CSR) builder shared by every graph kernel.
 *
 * Every centrality / community / component kernel in `src/core/` consumes a
 * `NumericGraph` produced here, so the multigraph policy is decided exactly once:
 *
 * - Self-loops are dropped by default (`dropSelfLoops: true`).
 * - Parallel edges are merged by default (`dedupe: true`). For undirected graphs the
 *   unordered pair `{u, v}` is the key; for directed graphs the ordered pair `(u, v)`.
 *   Merged weights are **summed**. Summing keeps the weighted adjacency matrix of the
 *   simple graph identical to that of the multigraph, so weighted kernels (PageRank,
 *   Louvain, eigenvector) give the same answer either way, while topological kernels
 *   (clustering, betweenness, components) see a simple graph.
 * - Each node's neighbor list is sorted ascending, so the CSR is deterministic for a
 *   given edge multiset (independent of edge input order) and supports binary search
 *   and sorted-merge triangle counting.
 *
 * Construction is O(n + m): two stable counting sorts (by target, then by source).
 */

/** Index-based edge. `weight` defaults to 1 and must be finite and > 0. */
export interface NumericEdge {
  source: number;
  target: number;
  weight?: number;
}

export interface NumericGraph {
  /** Node count. */
  readonly n: number;
  /** True for `buildDirectedCSR` (out-adjacency); false for undirected. */
  readonly directed: boolean;
  /** Length n + 1; `neighbors[offsets[i]..offsets[i+1]]` are node i's neighbors. */
  readonly offsets: Int32Array;
  readonly neighbors: Int32Array;
  /** Parallel to `neighbors`. */
  readonly weights: Float64Array;
  /** `degrees[i] === offsets[i+1] - offsets[i]` (out-degree when directed). */
  readonly degrees: Int32Array;
}

export interface CSROptions {
  /** Merge parallel edges by summing weights. Default true. */
  dedupe?: boolean;
  /** Drop edges with source === target. Default true. */
  dropSelfLoops?: boolean;
}

/** True for a dense node index in `0..n-1`. */
export function isNodeIdx(value: number, n: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < n;
}

/** True for a finite edge weight strictly greater than zero. */
export function isPositiveWeight(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function isNumericGraph(value: unknown): value is NumericGraph {
  return typeof value === "object" && value !== null && "offsets" in value && "neighbors" in value;
}

/** Throws a RangeError unless `g` is a well-formed CSR. O(n + m). */
export function assertNumericGraph(g: NumericGraph): void {
  const { n, offsets, neighbors, weights, degrees } = g;
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`CSR: invalid node count ${n}`);
  if (offsets.length !== n + 1) throw new RangeError(`CSR: offsets length ${offsets.length} != n + 1`);
  if (degrees.length !== n) throw new RangeError(`CSR: degrees length ${degrees.length} != n`);
  if (offsets[0] !== 0) throw new RangeError("CSR: offsets[0] must be 0");
  for (let i = 0; i < n; i++) {
    const deg = offsets[i + 1]! - offsets[i]!;
    if (deg < 0) throw new RangeError(`CSR: offsets not monotonic at ${i}`);
    if (degrees[i] !== deg) throw new RangeError(`CSR: degrees[${i}] != offsets diff`);
  }
  if (offsets[n] !== neighbors.length || neighbors.length !== weights.length) {
    throw new RangeError("CSR: offsets[n], neighbors and weights lengths disagree");
  }
  for (let j = 0; j < neighbors.length; j++) {
    if (!isNodeIdx(neighbors[j]!, n)) throw new RangeError(`CSR: neighbor ${neighbors[j]} out of range`);
    if (!isPositiveWeight(weights[j]!)) throw new RangeError(`CSR: weight ${weights[j]} not finite > 0`);
  }
}

function validateEdge(e: NumericEdge, n: number): number {
  if (!isNodeIdx(e.source, n) || !isNodeIdx(e.target, n)) {
    throw new RangeError(`CSR: edge (${e.source}, ${e.target}) out of range for n=${n}`);
  }
  const w = e.weight ?? 1;
  if (!isPositiveWeight(w)) throw new RangeError(`CSR: edge weight ${w} must be finite and > 0`);
  return w;
}

/** Parallel-array edge input: edge k is `src[k] → dst[k]` with `weight[k]` (default 1). */
export interface EdgeArrays {
  count: number;
  src: ArrayLike<number>;
  dst: ArrayLike<number>;
  weight?: ArrayLike<number>;
}

/** Copy edge objects into arrays, rejecting non-integer indices before Int32 truncation. */
function edgesToArrays(edges: readonly NumericEdge[]): EdgeArrays {
  const count = edges.length;
  const src = new Int32Array(count);
  const dst = new Int32Array(count);
  const weight = new Float64Array(count);
  for (let k = 0; k < count; k++) {
    const e = edges[k]!;
    weight[k] = validateEdge(e, 0x7fffffff);
    src[k] = e.source;
    dst[k] = e.target;
  }
  return { count, src, dst, weight };
}

function buildCSR(
  nodeCount: number,
  input: EdgeArrays,
  directed: boolean,
  opts: CSROptions | undefined,
  filter?: (k: number) => boolean,
): NumericGraph {
  const dedupe = opts?.dedupe ?? true;
  const dropSelfLoops = opts?.dropSelfLoops ?? true;
  const n = nodeCount;
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`CSR: invalid node count ${n}`);
  const { count, src: es, dst: ed, weight: ew } = input;

  // 1. Materialize arcs (both directions when undirected; a self-loop is one arc).
  let arcCount = 0;
  for (let k = 0; k < count; k++) {
    if (filter && !filter(k)) continue;
    const s = es[k]!, t = ed[k]!;
    validateEdge({ source: s, target: t, weight: ew ? ew[k]! : 1 }, n);
    if (s === t) {
      if (!dropSelfLoops) arcCount++;
    } else {
      arcCount += directed ? 1 : 2;
    }
  }
  const src = new Int32Array(arcCount);
  const dst = new Int32Array(arcCount);
  const wt = new Float64Array(arcCount);
  let a = 0;
  for (let k = 0; k < count; k++) {
    if (filter && !filter(k)) continue;
    const s = es[k]!, t = ed[k]!;
    const w = ew ? ew[k]! : 1;
    if (s === t) {
      if (dropSelfLoops) continue;
      src[a] = s; dst[a] = t; wt[a++] = w;
      continue;
    }
    src[a] = s; dst[a] = t; wt[a++] = w;
    if (!directed) { src[a] = t; dst[a] = s; wt[a++] = w; }
  }

  // 2. Stable counting sort by dst, then by src => arcs ordered by (src, dst).
  const byDst = countingSort(dst, n, identityOrder(arcCount));
  const order = countingSort(src, n, byDst);

  // 3. Emit, merging consecutive equal (src, dst) arcs when deduping.
  const offsets = new Int32Array(n + 1);
  const neighbors = new Int32Array(arcCount);
  const weights = new Float64Array(arcCount);
  let out = 0;
  let prevS = -1, prevT = -1;
  for (let k = 0; k < arcCount; k++) {
    const arc = order[k]!;
    const s = src[arc]!, t = dst[arc]!;
    if (dedupe && s === prevS && t === prevT) {
      weights[out - 1]! += wt[arc]!;
      continue;
    }
    neighbors[out] = t;
    weights[out] = wt[arc]!;
    offsets[s + 1]!++;
    prevS = s;
    prevT = t;
    out++;
  }
  for (let i = 0; i < n; i++) offsets[i + 1]! += offsets[i]!;
  const degrees = new Int32Array(n);
  for (let i = 0; i < n; i++) degrees[i] = offsets[i + 1]! - offsets[i]!;

  return {
    n,
    directed,
    offsets,
    neighbors: out === arcCount ? neighbors : neighbors.slice(0, out),
    weights: out === arcCount ? weights : weights.slice(0, out),
    degrees,
  };
}

function identityOrder(len: number): Int32Array {
  const order = new Int32Array(len);
  for (let i = 0; i < len; i++) order[i] = i;
  return order;
}

/** Stable counting sort of `order` by `keys[order[i]]` in `0..n-1`. */
function countingSort(keys: Int32Array, n: number, order: Int32Array): Int32Array {
  const pos = new Int32Array(n + 1);
  for (let i = 0; i < order.length; i++) pos[keys[order[i]!]! + 1]!++;
  for (let i = 0; i < n; i++) pos[i + 1]! += pos[i]!;
  const sorted = new Int32Array(order.length);
  for (let i = 0; i < order.length; i++) {
    const arc = order[i]!;
    sorted[pos[keys[arc]!]!++] = arc;
  }
  return sorted;
}

/** Undirected CSR: every edge `{u, v}` is stored as arcs u→v and v→u. */
export function buildUndirectedCSR(
  nodeCount: number,
  edges: readonly NumericEdge[],
  opts?: CSROptions,
): NumericGraph {
  return buildCSR(nodeCount, edgesToArrays(edges), false, opts);
}

/** Directed CSR over out-arcs `source → target`. */
export function buildDirectedCSR(
  nodeCount: number,
  edges: readonly NumericEdge[],
  opts?: CSROptions,
): NumericGraph {
  return buildCSR(nodeCount, edgesToArrays(edges), true, opts);
}

/**
 * Same CSR as `buildUndirectedCSR` over parallel arrays, without materializing edge
 * objects. Optional `filter(k)` keeps only some edges (e.g. one edge type).
 */
export function buildUndirectedCSRFromArrays(
  nodeCount: number,
  edges: EdgeArrays,
  opts?: CSROptions,
  filter?: (k: number) => boolean,
): NumericGraph {
  return buildCSR(nodeCount, edges, false, opts, filter);
}

/** Directed counterpart of `buildUndirectedCSRFromArrays`. */
export function buildDirectedCSRFromArrays(
  nodeCount: number,
  edges: EdgeArrays,
  opts?: CSROptions,
  filter?: (k: number) => boolean,
): NumericGraph {
  return buildCSR(nodeCount, edges, true, opts, filter);
}

/** Reverse every arc of a directed CSR (out-adjacency → in-adjacency). */
export function transposeCSR(g: NumericGraph): NumericGraph {
  const edges: NumericEdge[] = [];
  for (let u = 0; u < g.n; u++) {
    for (let j = g.offsets[u]!; j < g.offsets[u + 1]!; j++) {
      edges.push({ source: g.neighbors[j]!, target: u, weight: g.weights[j]! });
    }
  }
  return buildDirectedCSR(g.n, edges, { dedupe: false, dropSelfLoops: false });
}

/**
 * Kernel entry helper: accept either a prebuilt undirected CSR (validated) or an edge
 * list (built with the default dedupe + drop-self-loop policy).
 */
export function toUndirectedCSR(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
): NumericGraph {
  if (isNumericGraph(input)) {
    if (input.n !== nodeCount) throw new RangeError(`CSR: graph has n=${input.n}, expected ${nodeCount}`);
    if (input.directed) throw new RangeError("CSR: expected an undirected graph");
    assertNumericGraph(input);
    return input;
  }
  return buildUndirectedCSR(nodeCount, input);
}
