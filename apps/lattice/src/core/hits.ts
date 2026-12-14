/**
 * hits.ts — HITS (Kleinberg's Hubs & Authorities).
 *
 * Power method with L2 normalization:
 *   a ← Aᵀ h,  normalize;   h ← A a,  normalize.
 * Converges when the max absolute change of BOTH normalized vectors between
 * consecutive iterations is below epsilon (comparing normalized to normalized,
 * so `iterations` reports real convergence instead of always hitting maxIter).
 *
 * Direction:
 * - `directed: true` treats each edge as source → target (e.g. wikilinks).
 *   Hubs are notes that link out to good authorities; authorities are notes
 *   that good hubs link to.
 * - `directed: false` (default for edge lists) symmetrizes the graph. On an
 *   undirected graph hubs and authorities both reduce to the principal
 *   eigenvector of A², so they carry little information beyond eigenvector
 *   centrality.
 * A prebuilt `NumericGraph` carries its own `directed` flag.
 *
 * API:
 *   hits(nodeCount, graphOrEdges, opts?) →
 *     { hubs: Float64Array, authorities: Float64Array, iterations: number }
 */

import {
  buildDirectedCSR,
  isNumericGraph,
  toUndirectedCSR,
  transposeCSR,
  assertNumericGraph,
  type NumericEdge,
  type NumericGraph,
} from "./csr";

export interface HITSOptions {
  epsilon?: number;    // default 1e-8
  maxIter?: number;    // default 100
  /** Edge-list input only: treat edges as directed. Default false. */
  directed?: boolean;
}

export interface HITSResult {
  hubs: Float64Array;
  authorities: Float64Array;
  /** Iterations actually performed (≤ maxIter). */
  iterations: number;
}

function normalizeL2(v: Float64Array): void {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i]! * v[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i]! /= norm;
}

export function hits(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
  opts?: HITSOptions,
): HITSResult {
  const epsilon = opts?.epsilon ?? 1e-8;
  const maxIter = opts?.maxIter ?? 100;

  if (nodeCount === 0) {
    return { hubs: new Float64Array(0), authorities: new Float64Array(0), iterations: 0 };
  }

  let out: NumericGraph;
  if (isNumericGraph(input)) {
    if (input.n !== nodeCount) throw new RangeError(`HITS: graph has n=${input.n}, expected ${nodeCount}`);
    assertNumericGraph(input);
    out = input;
  } else {
    out = opts?.directed ? buildDirectedCSR(nodeCount, input) : toUndirectedCSR(nodeCount, input);
  }
  const inc = out.directed ? transposeCSR(out) : out;

  let hubs = new Float64Array(nodeCount).fill(1 / Math.sqrt(nodeCount));
  let auth = new Float64Array(nodeCount);
  let nextHubs = new Float64Array(nodeCount);
  let nextAuth = new Float64Array(nodeCount);

  let iter = 0;
  while (iter < maxIter) {
    iter++;
    // Authority: sum of hub scores of nodes linking in.
    nextAuth.fill(0);
    for (let i = 0; i < nodeCount; i++) {
      let s = 0;
      for (let j = inc.offsets[i]!; j < inc.offsets[i + 1]!; j++) s += inc.weights[j]! * hubs[inc.neighbors[j]!]!;
      nextAuth[i] = s;
    }
    normalizeL2(nextAuth);

    // Hub: sum of (new) authority scores of nodes linked to.
    for (let i = 0; i < nodeCount; i++) {
      let s = 0;
      for (let j = out.offsets[i]!; j < out.offsets[i + 1]!; j++) s += out.weights[j]! * nextAuth[out.neighbors[j]!]!;
      nextHubs[i] = s;
    }
    normalizeL2(nextHubs);

    let maxDiff = 0;
    for (let i = 0; i < nodeCount; i++) {
      const dh = Math.abs(nextHubs[i]! - hubs[i]!);
      const da = Math.abs(nextAuth[i]! - auth[i]!);
      if (dh > maxDiff) maxDiff = dh;
      if (da > maxDiff) maxDiff = da;
    }

    [hubs, nextHubs] = [nextHubs, hubs];
    [auth, nextAuth] = [nextAuth, auth];

    if (maxDiff < epsilon) break;
  }

  return { hubs, authorities: auth, iterations: iter };
}
