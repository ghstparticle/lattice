/**
 * pagerank.ts — Power-iteration PageRank on the undirected weighted graph.
 *
 * Flat-array port of Gephi's PageRank.java. Two Float64Arrays for rank
 * ping-pong, the shared deduplicated undirected CSR (`csr.ts`), and
 * dangling-node handling. Merged parallel edges carry summed weight, so the
 * transition matrix equals the multigraph's.
 *
 * API:
 *   pagerank(nodeCount, graphOrEdges, opts?) → Float64Array  (rank per node, sums to ~1)
 */

import { toUndirectedCSR, type NumericEdge, type NumericGraph } from "./csr";

export interface PageRankOptions {
  damping?: number;    // default 0.85
  epsilon?: number;    // default 0.001 — convergence threshold
  maxIter?: number;    // default 100
}

export function pagerank(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
  opts?: PageRankOptions,
): Float64Array {
  const d = opts?.damping ?? 0.85;
  const epsilon = opts?.epsilon ?? 0.001;
  const maxIter = opts?.maxIter ?? 100;

  if (nodeCount === 0) return new Float64Array(0);

  const { offsets, neighbors, weights } = toUndirectedCSR(nodeCount, input);

  // Weighted degree for normalization
  const wDeg = new Float64Array(nodeCount);
  for (let n = 0; n < nodeCount; n++) {
    let s = 0;
    for (let j = offsets[n]; j < offsets[n + 1]; j++) s += weights[j];
    wDeg[n] = s;
  }

  // Identify dangling nodes (no outgoing edges)
  const isDangling = new Uint8Array(nodeCount);
  let danglingCount = 0;
  for (let n = 0; n < nodeCount; n++) {
    if (wDeg[n] === 0) { isDangling[n] = 1; danglingCount++; }
  }

  // Initialize ranks
  const invN = 1 / nodeCount;
  let rank = new Float64Array(nodeCount).fill(invN);
  let next = new Float64Array(nodeCount);

  const teleport = (1 - d) * invN;

  for (let iter = 0; iter < maxIter; iter++) {
    // Dangling node contribution: their rank leaks uniformly to all nodes
    let danglingSum = 0;
    for (let n = 0; n < nodeCount; n++) {
      if (isDangling[n]) danglingSum += rank[n];
    }
    const danglingContrib = d * danglingSum * invN;
    const base = teleport + danglingContrib;

    // Compute next rank
    next.fill(base);
    for (let n = 0; n < nodeCount; n++) {
      if (wDeg[n] === 0) continue;
      const contrib = d * rank[n] / wDeg[n];
      for (let j = offsets[n]; j < offsets[n + 1]; j++) {
        next[neighbors[j]] += contrib * weights[j];
      }
    }

    // Check convergence
    let converged = true;
    for (let n = 0; n < nodeCount; n++) {
      if (rank[n] > 0 && Math.abs(next[n] - rank[n]) / rank[n] >= epsilon) {
        converged = false;
        break;
      }
    }

    // Swap
    const tmp = rank;
    rank = next;
    next = tmp;

    if (converged) break;
  }

  return rank;
}
