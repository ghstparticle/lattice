/**
 * betweenness.ts — Brandes' betweenness centrality (unweighted, undirected).
 *
 * O(N * (N + M)) time, O(N + M) space. Also computes closeness, harmonic
 * closeness, and eccentricity as byproducts of the same BFS passes.
 *
 * Runs on the shared deduplicated undirected CSR (`csr.ts`), so parallel edges
 * never inflate shortest-path counts. Back-propagation does not store predecessor
 * lists: for each w it scans w's neighbors and treats v as a predecessor exactly
 * when `dist[v] === dist[w] - 1`. That is Brandes 2001 with zero extra memory.
 *
 * Normalization (default on) matches NetworkX / Brandes for undirected graphs:
 * raw pair dependencies are halved (each unordered pair is visited from both
 * ends), then scaled by 2 / ((n - 1)(n - 2)), so a star center scores 1.0.
 *
 * Three entry points share one kernel (`brandesLane`):
 *   betweenness(n, graph)            exact, this thread.
 *   betweennessParallel(n, graph)    exact, Bun Worker pool over a SharedArrayBuffer CSR.
 *                                    Sources are split into a fixed number of lanes
 *                                    (independent of core count) and lane partial sums are
 *                                    added in lane order, so the result is identical on
 *                                    every machine and within ~1e-15 of `betweenness`.
 *   betweennessParallel(n, graph, { sample: { k } })
 *                                    pivot-sampled estimate (k seeded sources, scaled by n/k);
 *                                    closeness from pivot distances. Marked approximate.
 */

import { toUndirectedCSR, type NumericEdge, type NumericGraph } from "./csr";

export interface BetweennessOptions {
  normalized?: boolean;  // default true
}

export interface BetweennessResult {
  betweenness: Float64Array;
  closeness: Float64Array;
  harmonic: Float64Array;
  eccentricity: Int32Array;
  diameter: number;
  radius: number;
  avgPathLength: number;
}

/** Per-lane path statistics: [diameter, radius (0 = none), totalPathLength, totalPaths]. */
export const LANE_STATS = 4;

/**
 * Inputs and outputs of one Brandes lane. `bet` receives raw (unhalved) dependency sums
 * for the lane's sources. Exact mode writes closeness / harmonic / eccentricity per
 * source; sample mode instead accumulates every node's distance to the pivots.
 */
export interface LaneBuffers {
  n: number;
  offsets: Int32Array;
  neighbors: Int32Array;
  bet: Float64Array;
  closeness: Float64Array;
  harmonic: Float64Array;
  eccentricity: Int32Array;
  /** Sample mode only: per node, sum of distances to reached pivots and count of them. */
  pivotDistSum: Float64Array | null;
  pivotReach: Float64Array | null;
  stats: Float64Array;
}

export interface LaneScratch {
  stack: Int32Array;
  dist: Int32Array;
  sigma: Float64Array;
  delta: Float64Array;
}

export function laneScratch(n: number): LaneScratch {
  const dist = new Int32Array(n).fill(-1);
  return { stack: new Int32Array(n), dist, sigma: new Float64Array(n), delta: new Float64Array(n) };
}

/**
 * Run Brandes from each source in `sources` (ascending), accumulating into `buf`.
 * Scratch arrays are reset only at the nodes each BFS touched.
 */
export function brandesLane(buf: LaneBuffers, sources: ArrayLike<number>, scratch: LaneScratch, statsOffset: number): void {
  const { offsets, neighbors, bet } = buf;
  const { stack, dist, sigma, delta } = scratch;
  let diameter = buf.stats[statsOffset]!;
  let radius = buf.stats[statsOffset + 1]! || Infinity;
  let totalPathLength = buf.stats[statsOffset + 2]!;
  let totalPaths = buf.stats[statsOffset + 3]!;

  for (let si = 0; si < sources.length; si++) {
    const s = sources[si]!;
    // BFS. The visit order doubles as the stack: popping it in reverse yields
    // nodes in non-increasing distance from s.
    dist[s] = 0;
    sigma[s] = 1;
    let head = 0, tail = 0;
    stack[tail++] = s;
    while (head < tail) {
      const v = stack[head++]!;
      const dv = dist[v]!;
      for (let j = offsets[v]!; j < offsets[v + 1]!; j++) {
        const w = neighbors[j]!;
        if (dist[w]! < 0) {
          dist[w] = dv + 1;
          stack[tail++] = w;
        }
        if (dist[w] === dv + 1) sigma[w]! += sigma[v]!;
      }
    }

    let ecc = 0;
    let closeSum = 0;
    let harmonicSum = 0;
    for (let k = 1; k < tail; k++) {
      const d = dist[stack[k]!]!;
      if (d > ecc) ecc = d;
      closeSum += d;
      harmonicSum += 1 / d;
    }
    const reachable = tail - 1;
    totalPathLength += closeSum;
    totalPaths += reachable;
    if (buf.pivotDistSum && buf.pivotReach) {
      for (let k = 1; k < tail; k++) {
        const v = stack[k]!;
        buf.pivotDistSum[v]! += dist[v]!;
        buf.pivotReach[v]! += 1;
      }
    } else {
      buf.eccentricity[s] = ecc;
      buf.closeness[s] = reachable > 0 ? reachable / closeSum : 0;
      buf.harmonic[s] = harmonicSum;
    }
    if (ecc > diameter) diameter = ecc;
    if (ecc > 0 && ecc < radius) radius = ecc;

    // Back-propagation over implicit predecessors.
    for (let k = tail - 1; k > 0; k--) {
      const w = stack[k]!;
      const dPred = dist[w]! - 1;
      const coeff = (1 + delta[w]!) / sigma[w]!;
      for (let j = offsets[w]!; j < offsets[w + 1]!; j++) {
        const v = neighbors[j]!;
        if (dist[v] === dPred) delta[v]! += sigma[v]! * coeff;
      }
      bet[w]! += delta[w]!;
    }

    // Reset only what this BFS touched.
    for (let k = 0; k < tail; k++) {
      const v = stack[k]!;
      dist[v] = -1;
      sigma[v] = 0;
      delta[v] = 0;
    }
  }

  buf.stats[statsOffset] = diameter;
  buf.stats[statsOffset + 1] = radius === Infinity ? 0 : radius;
  buf.stats[statsOffset + 2] = totalPathLength;
  buf.stats[statsOffset + 3] = totalPaths;
}

/** Halve (undirected double counting), then normalize to NetworkX scale in place. */
function finishBetweenness(bet: Float64Array, n: number, normalized: boolean, scale = 1): void {
  const norm = normalized && n > 2 ? 2 / ((n - 1) * (n - 2)) : 1;
  for (let i = 0; i < n; i++) bet[i] = ((bet[i]! * scale) / 2) * norm;
}

function emptyResult(): BetweennessResult {
  return {
    betweenness: new Float64Array(0), closeness: new Float64Array(0), harmonic: new Float64Array(0),
    eccentricity: new Int32Array(0), diameter: 0, radius: 0, avgPathLength: 0,
  };
}

export function betweenness(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
  opts?: BetweennessOptions,
): BetweennessResult {
  if (nodeCount === 0) return emptyResult();
  const { offsets, neighbors } = toUndirectedCSR(nodeCount, input);
  const buf: LaneBuffers = {
    n: nodeCount,
    offsets,
    neighbors,
    bet: new Float64Array(nodeCount),
    closeness: new Float64Array(nodeCount),
    harmonic: new Float64Array(nodeCount),
    eccentricity: new Int32Array(nodeCount),
    pivotDistSum: null,
    pivotReach: null,
    stats: new Float64Array(LANE_STATS),
  };
  const sources = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) sources[i] = i;
  brandesLane(buf, sources, laneScratch(nodeCount), 0);
  finishBetweenness(buf.bet, nodeCount, opts?.normalized ?? true);
  const [diameter, radius, totalPathLength, totalPaths] = buf.stats as unknown as [number, number, number, number];
  return {
    betweenness: buf.bet,
    closeness: buf.closeness,
    harmonic: buf.harmonic,
    eccentricity: buf.eccentricity,
    diameter,
    radius,
    avgPathLength: totalPaths > 0 ? totalPathLength / totalPaths : 0,
  };
}

// ---------------------------------------------------------------------------
// Parallel (Bun Worker pool over a SharedArrayBuffer CSR)
// ---------------------------------------------------------------------------

/** Below this node count `betweennessParallel` runs `betweenness` on this thread. */
export const PARALLEL_MIN_NODES = 256;
/** Fixed lane count: results depend on it, never on the number of workers. */
export const EXACT_LANES = 48;
const MAX_WORKERS = 16;

export interface ParallelOptions extends BetweennessOptions {
  /** Worker count. Default: available cores, capped at 16. */
  workers?: number;
  /** Pivot sampling: `k` seeded sources instead of all n. Result is approximate. */
  sample?: { k: number; seed?: number };
}

export interface ParallelResult extends BetweennessResult {
  approximate: boolean;
  /** Sources actually run (n when exact). */
  sources: number;
}

/** Message the worker receives for one Brandes job. */
export interface BrandesJob {
  kind: "brandes";
  buffers: LaneBuffers;
  /** Lane l runs `sources[j]` for every j ≡ l (mod lanes). */
  sources: Int32Array;
  lanes: number;
  /** Shared Int32Array(1) lane counter, claimed with Atomics.add. */
  counter: Int32Array;
  /** Per-lane partial betweenness live at `bet[l * n .. (l + 1) * n)`. */
}

/** Deterministic k-subset of 0..n-1 (seeded partial Fisher-Yates), sorted ascending. */
export function samplePivots(n: number, k: number, seed = 0x305): Int32Array {
  const all = new Int32Array(n);
  for (let i = 0; i < n; i++) all[i] = i;
  let state = seed >>> 0 || 1;
  const take = Math.min(k, n);
  for (let i = 0; i < take; i++) {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    const j = i + (state % (n - i));
    const t = all[i]!; all[i] = all[j]!; all[j] = t;
  }
  return all.slice(0, take).sort();
}

function shared<T extends Int32Array | Float64Array>(Ctor: { new(buffer: SharedArrayBuffer): T; BYTES_PER_ELEMENT: number }, length: number): T {
  return new Ctor(new SharedArrayBuffer(Math.max(1, length) * Ctor.BYTES_PER_ELEMENT));
}

/** Shared copy with the source's exact length (the buffer is padded to at least one element). */
function sharedCopy(source: Int32Array): Int32Array {
  const out = shared(Int32Array, source.length);
  out.set(source);
  return out.subarray(0, source.length);
}

function defaultWorkers(): number {
  const cores = typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : 1;
  return Math.min(cores, MAX_WORKERS);
}

/**
 * Persistent pool of enrichment workers. Workers are created once (or by `warmPool`),
 * JIT-warmed on a tiny graph, and reused, so a job pays no spawn or warm-up cost.
 * Each worker runs its messages in order, so replies resolve that worker's oldest job.
 * Workers are unref'd and never keep the process alive.
 */
/** Eigenvector centrality and HITS for one graph, written into shared output arrays. */
export interface SpectralJob {
  kind: "spectral";
  n: number;
  undirected: NumericGraph;
  /** Directed wikilink CSR for HITS; null runs HITS on `undirected`. */
  wikilinks: NumericGraph | null;
  eigenvector: Float64Array;
  hubs: Float64Array;
  authorities: Float64Array;
}

/** Every message the enrichment worker accepts. */
export type WorkerJob = BrandesJob | SpectralJob | { kind: "warm" };

interface QueuedJob {
  job: WorkerJob;
  resolve: () => void;
  reject: (e: Error) => void;
}

class EnrichmentPool {
  private readonly workers: Array<{ worker: Worker; queue: QueuedJob[] }> = [];

  constructor(private readonly size: number) {}

  private spawn(): (typeof this.workers)[number] {
    const worker = new Worker(new URL("./betweenness-worker.ts", import.meta.url).href);
    (worker as unknown as { unref?: () => void }).unref?.();
    const slot = { worker, queue: [] as QueuedJob[] };
    worker.onmessage = (event: MessageEvent<{ ok: boolean; error?: string }>) => {
      const job = slot.queue.shift();
      if (!job) return;
      if (event.data.ok) job.resolve();
      else job.reject(new Error(event.data.error ?? "enrichment worker failed"));
    };
    worker.onerror = (event) => {
      const index = this.workers.indexOf(slot);
      if (index >= 0) this.workers.splice(index, 1);
      for (const queued of slot.queue.splice(0)) {
        // Claim every remaining Brandes lane so sibling workers stop writing shared
        // buffers that the rejected job's caller is about to abandon.
        if (queued.job.kind === "brandes") Atomics.store(queued.job.counter, 0, queued.job.lanes);
        queued.reject(new Error(event.message || "enrichment worker crashed"));
      }
      worker.terminate();
    };
    const warm: WorkerJob = { kind: "warm" };
    worker.postMessage(warm);
    slot.queue.push({ job: warm, resolve: () => {}, reject: () => {} });
    return slot;
  }

  ensure(): void {
    while (this.workers.length < this.size) this.workers.push(this.spawn());
  }

  /** Post `job` to the `count` least-loaded workers; resolves when all of them reply. */
  run(job: WorkerJob, count: number): Promise<void> {
    this.ensure();
    const chosen = [...this.workers].sort((a, b) => a.queue.length - b.queue.length).slice(0, Math.max(1, count));
    return Promise.all(chosen.map((slot) => new Promise<void>((resolve, reject) => {
      slot.queue.push({ job, resolve, reject });
      slot.worker.postMessage(job);
    }))).then(() => undefined);
  }

  get workerCount(): number {
    return this.size;
  }
}

let pool: EnrichmentPool | null = null;

function getPool(): EnrichmentPool {
  pool ??= new EnrichmentPool(defaultWorkers());
  return pool;
}

/** Start and JIT-warm the enrichment workers ahead of the first request (non-blocking). */
export function warmPool(): void {
  if (typeof Worker !== "undefined") getPool().ensure();
}

/** Run `job` on `count` pool workers; resolves when every one of them reports done. */
export function runWorkers(job: WorkerJob, count: number): Promise<void> {
  return getPool().run(job, Math.min(count, getPool().workerCount));
}

/**
 * Exact (or, with `sample`, pivot-sampled) Brandes across a Bun Worker pool. The event
 * loop stays free while workers run. Falls back to `betweenness` on this thread for
 * small graphs or when workers are unavailable.
 */
export async function betweennessParallel(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
  opts: ParallelOptions = {},
): Promise<ParallelResult> {
  const normalized = opts.normalized ?? true;
  const sampleK = opts.sample ? Math.max(1, Math.min(nodeCount, Math.floor(opts.sample.k))) : nodeCount;
  const approximate = sampleK < nodeCount;
  if (nodeCount === 0) return { ...emptyResult(), approximate: false, sources: 0 };
  const graph = toUndirectedCSR(nodeCount, input);
  if ((nodeCount < PARALLEL_MIN_NODES && !approximate) || typeof Worker === "undefined") {
    return { ...betweenness(nodeCount, graph, { normalized }), approximate: false, sources: nodeCount };
  }

  const n = nodeCount;
  const lanes = Math.min(EXACT_LANES, sampleK);
  const sources = approximate ? samplePivots(n, sampleK, opts.sample?.seed) : Int32Array.from({ length: n }, (_, i) => i);
  const buffers: LaneBuffers = {
    n,
    offsets: sharedCopy(graph.offsets),
    neighbors: sharedCopy(graph.neighbors),
    bet: shared(Float64Array, lanes * n),
    closeness: shared(Float64Array, n),
    harmonic: shared(Float64Array, n),
    eccentricity: shared(Int32Array, n),
    pivotDistSum: approximate ? shared(Float64Array, lanes * n) : null,
    pivotReach: approximate ? shared(Float64Array, lanes * n) : null,
    stats: shared(Float64Array, lanes * LANE_STATS),
  };
  const job: BrandesJob = { kind: "brandes", buffers, sources, lanes, counter: shared(Int32Array, 1) };
  try {
    await runWorkers(job, Math.max(1, Math.min(opts.workers ?? defaultWorkers(), lanes)));
  } catch {
    if (approximate) throw new Error("sampled betweenness needs workers");
    return { ...betweenness(n, graph, { normalized }), approximate: false, sources: n };
  }

  // Reduce lanes in lane order (deterministic for any worker count).
  const bet = new Float64Array(n);
  for (let l = 0; l < lanes; l++) {
    const base = l * n;
    for (let i = 0; i < n; i++) bet[i]! += buffers.bet[base + i]!;
  }
  finishBetweenness(bet, n, normalized, approximate ? n / sampleK : 1);

  let diameter = 0, radius = Infinity, totalPathLength = 0, totalPaths = 0;
  for (let l = 0; l < lanes; l++) {
    const o = l * LANE_STATS;
    diameter = Math.max(diameter, buffers.stats[o]!);
    if (buffers.stats[o + 1]! > 0) radius = Math.min(radius, buffers.stats[o + 1]!);
    totalPathLength += buffers.stats[o + 2]!;
    totalPaths += buffers.stats[o + 3]!;
  }

  const closeness = new Float64Array(n);
  const harmonic = new Float64Array(n);
  const eccentricity = new Int32Array(n);
  if (approximate) {
    // Closeness from distances to the pivots that reach each node (undirected, so
    // dist(pivot, v) = dist(v, pivot)). Harmonic and eccentricity are not estimated.
    for (let i = 0; i < n; i++) {
      let sum = 0, reach = 0;
      for (let l = 0; l < lanes; l++) {
        sum += buffers.pivotDistSum![l * n + i]!;
        reach += buffers.pivotReach![l * n + i]!;
      }
      closeness[i] = sum > 0 ? reach / sum : 0;
    }
  } else {
    closeness.set(buffers.closeness);
    harmonic.set(buffers.harmonic);
    eccentricity.set(buffers.eccentricity);
  }
  return {
    betweenness: bet,
    closeness,
    harmonic,
    eccentricity,
    diameter,
    radius: radius === Infinity ? 0 : radius,
    avgPathLength: totalPaths > 0 ? totalPathLength / totalPaths : 0,
    approximate,
    sources: sources.length,
  };
}

function sharedGraph(g: NumericGraph): NumericGraph {
  const weights = shared(Float64Array, g.weights.length);
  weights.set(g.weights);
  return {
    n: g.n,
    directed: g.directed,
    offsets: sharedCopy(g.offsets),
    neighbors: sharedCopy(g.neighbors),
    weights: weights.subarray(0, g.weights.length),
    degrees: sharedCopy(g.degrees),
  };
}

export interface SpectralResult {
  eigenvector: Float64Array;
  hubs: Float64Array;
  authorities: Float64Array;
}

/**
 * Eigenvector centrality (on `undirected`) and HITS (on `wikilinks`, or `undirected` when
 * null) in one worker, so the caller's event loop is never blocked. Same kernels, same
 * results as calling them directly; falls back to this thread if workers fail.
 */
export async function spectralOffThread(
  n: number,
  undirected: NumericGraph,
  wikilinks: NumericGraph | null,
  compute: (n: number, undirected: NumericGraph, wikilinks: NumericGraph | null) => SpectralResult,
): Promise<SpectralResult> {
  if (n < PARALLEL_MIN_NODES || typeof Worker === "undefined") return compute(n, undirected, wikilinks);
  const out = { eigenvector: shared(Float64Array, n), hubs: shared(Float64Array, n), authorities: shared(Float64Array, n) };
  const job = { kind: "spectral" as const, n, undirected: sharedGraph(undirected), wikilinks: wikilinks ? sharedGraph(wikilinks) : null, ...out };
  try {
    await runWorkers(job, 1);
  } catch {
    return compute(n, undirected, wikilinks);
  }
  return {
    eigenvector: Float64Array.from(out.eigenvector.subarray(0, n)),
    hubs: Float64Array.from(out.hubs.subarray(0, n)),
    authorities: Float64Array.from(out.authorities.subarray(0, n)),
  };
}
