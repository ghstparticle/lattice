/**
 * clustering.ts — Local clustering coefficient (triangle counting).
 *
 * For each node: CC(v) = 2T(v) / (deg(v) * (deg(v) - 1))
 * where T(v) = number of triangles containing v and deg(v) counts distinct
 * neighbors. Runs on the shared deduplicated undirected CSR (`csr.ts`), so
 * parallel edges and self-loops can never push CC above 1.
 *
 * Triangles are counted by merging sorted neighbor lists (CSR lists are sorted):
 * for each edge (u, v) with u < v, common neighbors w > v close a triangle
 * u < v < w, found exactly once.
 *
 * API:
 *   clusteringCoefficient(nodeCount, graphOrEdges) →
 *     { coefficients: Float64Array, triangles: Int32Array, average: number }
 */

import { toUndirectedCSR, type NumericEdge, type NumericGraph } from "./csr";

export interface ClusteringResult {
  coefficients: Float64Array;  // CC per node [0, 1]
  triangles: Int32Array;       // triangle count per node
  average: number;             // average CC across all nodes
}

export function clusteringCoefficient(
  nodeCount: number,
  input: NumericGraph | readonly NumericEdge[],
): ClusteringResult {
  const cc = new Float64Array(nodeCount);
  const tri = new Int32Array(nodeCount);

  if (nodeCount === 0) {
    return { coefficients: cc, triangles: tri, average: 0 };
  }

  const { offsets, neighbors, degrees } = toUndirectedCSR(nodeCount, input);

  for (let u = 0; u < nodeCount; u++) {
    const eu = offsets[u + 1]!;
    for (let j = offsets[u]!; j < eu; j++) {
      const v = neighbors[j]!;
      if (v <= u) continue;
      let pu = j + 1; // sorted: entries after v in u's list are > v
      let pv = offsets[v]!;
      const ev = offsets[v + 1]!;
      while (pv < ev && neighbors[pv]! <= v) pv++;
      while (pu < eu && pv < ev) {
        const nu = neighbors[pu]!, nv = neighbors[pv]!;
        if (nu === nv) {
          tri[u]!++;
          tri[v]!++;
          tri[nu]!++;
          pu++;
          pv++;
        } else if (nu < nv) {
          pu++;
        } else {
          pv++;
        }
      }
    }
  }

  let sum = 0;
  for (let i = 0; i < nodeCount; i++) {
    const d = degrees[i]!;
    if (d >= 2) cc[i] = (2 * tri[i]!) / (d * (d - 1));
    sum += cc[i]!;
  }

  return { coefficients: cc, triangles: tri, average: sum / nodeCount };
}
