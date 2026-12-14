/**
 * components.ts — Weakly connected components via BFS.
 *
 * O(N + M) time and space over the shared undirected CSR (`csr.ts`).
 * Component IDs are contiguous `0..count-1`, assigned in order of each
 * component's smallest node index.
 *
 * API:
 *   connectedComponents(nodeCount, graphOrEdges) →
 *     { components: Int32Array, count: number, sizes: Int32Array }
 */

import { toUndirectedCSR, type NumericEdge, type NumericGraph } from "./csr";

export interface CCResult {
  components: Int32Array;  // component ID per node (0-indexed, contiguous)
  count: number;           // number of components
  sizes: Int32Array;       // size of each component (indexed by component ID)
}

export function connectedComponents(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
): CCResult {
  if (nodeCount === 0) {
    return { components: new Int32Array(0), count: 0, sizes: new Int32Array(0) };
  }

  const { offsets, neighbors } = toUndirectedCSR(nodeCount, input);

  const comp = new Int32Array(nodeCount).fill(-1);
  const queue = new Int32Array(nodeCount);
  let compId = 0;

  for (let start = 0; start < nodeCount; start++) {
    if (comp[start]! >= 0) continue;
    let head = 0, tail = 0;
    queue[tail++] = start;
    comp[start] = compId;
    while (head < tail) {
      const n = queue[head++]!;
      for (let j = offsets[n]!; j < offsets[n + 1]!; j++) {
        const nb = neighbors[j]!;
        if (comp[nb]! < 0) {
          comp[nb] = compId;
          queue[tail++] = nb;
        }
      }
    }
    compId++;
  }

  const sizes = new Int32Array(compId);
  for (let i = 0; i < nodeCount; i++) sizes[comp[i]!]!++;

  return { components: comp, count: compId, sizes };
}
