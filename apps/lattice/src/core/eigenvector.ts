/**
 * eigenvector.ts — Eigenvector centrality via shifted power iteration.
 *
 * Iterates x ← (A + I) x with L2 normalization, the same shift NetworkX uses.
 * Plain power iteration on A oscillates with period 2 on bipartite graphs
 * (eigenvalues ±λ have equal magnitude), which collapsed a star to a uniform
 * vector at even iteration counts. Adding I maps the spectrum to λ + 1, so the
 * dominant eigenvalue is unique in magnitude and the iteration converges to the
 * same eigenvector as A's Perron vector.
 *
 * Runs on the shared deduplicated undirected CSR (`csr.ts`); merged parallel
 * edges carry their summed weight, so the weighted adjacency is unchanged.
 *
 * API:
 *   eigenvectorCentrality(nodeCount, graphOrEdges, opts?) → Float64Array (‖x‖₂ = 1)
 */

import { toUndirectedCSR, type NumericEdge, type NumericGraph } from "./csr";

export interface EVOptions {
  iterations?: number;   // default 100
  epsilon?: number;      // default 1e-6 — max absolute change between iterations
}

export function eigenvectorCentrality(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
  opts?: EVOptions,
): Float64Array {
  const maxIter = opts?.iterations ?? 100;
  const epsilon = opts?.epsilon ?? 1e-6;

  if (nodeCount === 0) return new Float64Array(0);

  const { offsets, neighbors, weights } = toUndirectedCSR(nodeCount, input);

  let vec = new Float64Array(nodeCount).fill(1 / Math.sqrt(nodeCount));
  let next = new Float64Array(nodeCount);

  for (let iter = 0; iter < maxIter; iter++) {
    // next = (A + I) · vec
    next.set(vec);
    for (let n = 0; n < nodeCount; n++) {
      const v = vec[n]!;
      for (let j = offsets[n]!; j < offsets[n + 1]!; j++) {
        next[neighbors[j]!]! += weights[j]! * v;
      }
    }

    let norm = 0;
    for (let n = 0; n < nodeCount; n++) norm += next[n]! * next[n]!;
    norm = Math.sqrt(norm);
    if (norm > 0) {
      const invNorm = 1 / norm;
      for (let n = 0; n < nodeCount; n++) next[n]! *= invNorm;
    }

    let maxDiff = 0;
    for (let n = 0; n < nodeCount; n++) {
      const diff = Math.abs(next[n]! - vec[n]!);
      if (diff > maxDiff) maxDiff = diff;
    }

    const tmp = vec;
    vec = next;
    next = tmp;

    if (maxDiff < epsilon) break;
  }

  return vec;
}
