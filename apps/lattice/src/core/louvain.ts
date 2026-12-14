/**
 * louvain.ts — Louvain community detection (Blondel et al. 2008), local-move phase.
 *
 * Flat-array implementation over the shared deduplicated undirected CSR
 * (`csr.ts`). Parallel edges are merged with summed weights, which leaves
 * modularity unchanged versus the multigraph.
 *
 * Modularity uses the generalized (Reichardt–Bornholdt) form
 *   Q = Σ_c [ L_c / m − γ · (d_c / 2m)² ]
 * where L_c is the internal edge weight of community c, d_c its total degree,
 * m the total edge weight and γ the resolution. γ never scales L_c / m.
 *
 * Community IDs are contiguous `0..k-1`, ordered by descending community size,
 * ties broken by the smallest member node index. Output is deterministic for
 * `randomize: false` and for a fixed seed.
 *
 * API:
 *   louvain(nodeCount, graphOrEdges, opts?) →
 *     { communities: Int32Array, modularity: number, communityCount: number }
 */

import { toUndirectedCSR, type NumericEdge, type NumericGraph } from "./csr";

export interface LouvainOptions {
  resolution?: number;
  randomize?: boolean;
  seed?: number;
  /** Safety cap on local-move passes. Default 1000. */
  maxPasses?: number;
}

export interface LouvainResult {
  communities: Int32Array;
  modularity: number;
  communityCount: number;
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
}

export function louvain(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
  opts?: LouvainOptions,
): LouvainResult {
  const resolution = opts?.resolution ?? 1.0;
  const maxPasses = opts?.maxPasses ?? 1000;
  const rng = opts?.randomize ? makeRng(opts?.seed ?? 1) : null;

  if (nodeCount === 0) return { communities: new Int32Array(0), modularity: 0, communityCount: 0 };

  const csr = toUndirectedCSR(nodeCount, input);
  const N = nodeCount;

  // Total edge weight m (CSR stores each undirected edge twice).
  let twoMTotal = 0;
  for (let j = 0; j < csr.weights.length; j++) twoMTotal += csr.weights[j]!;
  const m = twoMTotal / 2;
  if (m === 0) {
    const c = new Int32Array(nodeCount); for (let i = 0; i < nodeCount; i++) c[i] = i;
    return { communities: c, modularity: 0, communityCount: nodeCount };
  }

  // community[i] = community of node i
  const community = new Int32Array(N);
  for (let i = 0; i < N; i++) community[i] = i;

  // Weighted degree of each node (sum of edge weights from CSR, which double-counts)
  const ki = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    let d = 0;
    for (let j = csr.offsets[n]; j < csr.offsets[n + 1]; j++) d += csr.weights[j];
    ki[n] = d;
  }

  // Σ_tot[c] = sum of ki for all nodes in community c
  const sigmaTot = new Float64Array(N);
  for (let n = 0; n < N; n++) sigmaTot[n] = ki[n];

  const order = new Int32Array(N);
  for (let i = 0; i < N; i++) order[i] = i;

  // Temp: weight from node n to each neighboring community
  const neighCommWeight = new Float64Array(N);
  const touchedComms: number[] = [];

  // Phase 1: local moves (multi-pass until convergence)
  {
    let changed = true;
    let passes = 0;
    while (changed && passes < maxPasses) {
      changed = false;
      passes++;
      if (rng) { for (let i = N - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; } }

      for (let idx = 0; idx < N; idx++) {
        const n = order[idx];
        const nComm = community[n];
        const nKi = ki[n];

        // Compute weight from n to each neighboring community
        touchedComms.length = 0;
        for (let j = csr.offsets[n]; j < csr.offsets[n + 1]; j++) {
          const c = community[csr.neighbors[j]];
          if (neighCommWeight[c] === 0) touchedComms.push(c);
          neighCommWeight[c] += csr.weights[j];
        }

        // Standard Louvain modularity gain for moving node i into community c:
        //   ΔQ = k_{i,in}(c) / (2m) - resolution · ki · Σ_tot(c) / (2m)²
        // where 2m = sum of all ki (CSR double-counts), ki = CSR degree of i.
        //
        // We compare against the cost of staying in nComm (after removing i):
        //   stay = k_{i,in}(nComm) / (2m) - resolution · ki · (Σ_tot(nComm) - ki) / (2m)²
        //
        // Removing common factor 1/(2m), we maximize:
        //   k_{i,in}(c) - resolution · ki · Σ_tot(c) / (2m)

        // ΔQ for moving i from its current community to c:
        //   = k_{i,in}(c)/m - resolution · ki · Σ_tot(c) / (2m²)
        //   - [k_{i,in}(nComm\i)/m - resolution · ki · (Σ_tot(nComm) - ki) / (2m²)]
        //
        // Multiply everything by m to avoid per-score division:
        //   score(c) = k_{i,in}(c) - resolution · ki · Σ_tot(c) / (2m)
        //   stay     = k_{i,in}(nComm) - resolution · ki · (Σ_tot(nComm) - ki) / (2m)
        //
        // neighCommWeight[c] = sum of CSR weights from n to nodes in c.
        // For undirected CSR, this equals k_{i,in}(c) (each edge from n's side once).
        // ki (nKi) = CSR degree = sum of both directions. Σ_tot = same convention.
        // 2m = Σ_all ki.

        const twoM = 2 * m;
        const kiOverTwoM = resolution * nKi / twoM;

        const stayScore = (neighCommWeight[nComm] || 0) - kiOverTwoM * (sigmaTot[nComm] - nKi);

        let bestComm = nComm;
        let bestScore = stayScore;

        for (const c of touchedComms) {
          if (c === nComm) continue;
          const score = neighCommWeight[c] - kiOverTwoM * sigmaTot[c];
          if (score > bestScore) {
            bestScore = score;
            bestComm = c;
          }
        }

        // Clean up
        for (const c of touchedComms) neighCommWeight[c] = 0;

        if (bestComm !== nComm) {
          community[n] = bestComm;
          sigmaTot[nComm] -= nKi;
          sigmaTot[bestComm] += nKi;
          changed = true;
        }
      }
    }
  }

  // Phase 2 (coarsening) deferred — local moves alone achieve Q ≈ 0.74
  // on the vault graph (NX = 0.78 with coarsening). Autoresearch target.

  const relabeled = relabelBySize(community);
  const communityCount = relabeled.count;
  return {
    communities: relabeled.communities,
    modularity: modularity(csr, relabeled.communities, resolution),
    communityCount,
  };
}

/**
 * Relabel arbitrary community IDs to contiguous 0..k-1 ordered by descending
 * size, ties broken by the smallest member node index.
 */
function relabelBySize(raw: Int32Array): { communities: Int32Array; count: number } {
  const n = raw.length;
  const size = new Map<number, number>();
  const firstMember = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const c = raw[i]!;
    size.set(c, (size.get(c) ?? 0) + 1);
    if (!firstMember.has(c)) firstMember.set(c, i);
  }
  const ranked = [...size.keys()].sort((a, b) =>
    (size.get(b)! - size.get(a)!) || (firstMember.get(a)! - firstMember.get(b)!));
  const newId = new Map<number, number>();
  ranked.forEach((c, idx) => newId.set(c, idx));
  const communities = new Int32Array(n);
  for (let i = 0; i < n; i++) communities[i] = newId.get(raw[i]!)!;
  return { communities, count: ranked.length };
}

/** Generalized modularity Q = Σ_c [ L_c/m − γ (d_c/2m)² ] for a partition with IDs in 0..n-1. */
export function modularity(
  csr: NumericGraph,
  communities: Int32Array,
  resolution = 1.0,
): number {
  const n = csr.n;
  let twoM = 0;
  for (let j = 0; j < csr.weights.length; j++) twoM += csr.weights[j]!;
  if (twoM === 0) return 0;
  const m = twoM / 2;
  const intW = new Float64Array(n);  // internal weight, each edge counted from both endpoints
  const totD = new Float64Array(n);  // total weighted degree per community
  for (let u = 0; u < n; u++) {
    const c = communities[u]!;
    for (let j = csr.offsets[u]!; j < csr.offsets[u + 1]!; j++) {
      const w = csr.weights[j]!;
      totD[c]! += w;
      if (communities[csr.neighbors[j]!] === c) intW[c]! += w;
    }
  }
  let Q = 0;
  for (let c = 0; c < n; c++) {
    if (totD[c] === 0) continue;
    const share = totD[c]! / twoM;
    Q += (intW[c]! / 2) / m - resolution * share * share;
  }
  return Q;
}
