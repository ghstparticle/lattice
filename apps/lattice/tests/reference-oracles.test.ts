/**
 * Reference oracles for the graph kernels.
 *
 * - Golden values computed with NetworkX 3.7 (pagerank α=0.85, normalized
 *   betweenness, clustering, eigenvector_centrality, modularity, hits) on
 *   P4, S5, K4, 2×K3, C6 and K2,4 (a symmetric 6-node graph whose four middle
 *   nodes must score equally).
 * - Naive brute-force references (all-pairs BFS betweenness, adjacency-matrix
 *   triangles, union-find components, double-sum modularity).
 * - Seeded property tests over random multigraphs that include self-loops and
 *   parallel edges, because the graph builder used to emit both.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, utimes, writeFile, mkdir } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  assertNumericGraph,
  buildDirectedCSR,
  buildUndirectedCSR,
  type NumericEdge,
  type NumericGraph,
} from "../src/core/csr";
import { betweenness } from "../src/core/betweenness";
import { clusteringCoefficient } from "../src/core/clustering";
import { connectedComponents } from "../src/core/components";
import { eigenvectorCentrality } from "../src/core/eigenvector";
import { hits } from "../src/core/hits";
import { louvain, modularity } from "../src/core/louvain";
import { pagerank } from "../src/core/pagerank";
import { buildEdges } from "../src/core/graph-builder";
import type { VaultNote } from "../src/core/types";
import { buildGraphState, computeExtendedEnrichment, toApiGraph } from "../serve";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

type Pair = [number, number];
const toEdges = (pairs: Pair[]): NumericEdge[] => pairs.map(([source, target]) => ({ source, target, weight: 1 }));

const GRAPHS: Record<string, { n: number; edges: NumericEdge[] }> = {
  P4: { n: 4, edges: toEdges([[0, 1], [1, 2], [2, 3]]) },
  S5: { n: 5, edges: toEdges([[0, 1], [0, 2], [0, 3], [0, 4]]) },
  K4: { n: 4, edges: toEdges([[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]]) },
  TWO_K3: { n: 6, edges: toEdges([[0, 1], [1, 2], [0, 2], [3, 4], [4, 5], [3, 5]]) },
  C6: { n: 6, edges: toEdges([[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 0]]) },
  K24: { n: 6, edges: toEdges([[0, 1], [0, 2], [0, 3], [0, 4], [5, 1], [5, 2], [5, 3], [5, 4]]) },
};

/** NetworkX 3.7 values (see file header). */
const GOLDEN: Record<string, { pagerank: number[]; betweenness: number[]; clustering: number[]; eigenvector: number[]; components: number }> = {
  P4: {
    pagerank: [0.17543859649122676, 0.32456140350877327, 0.32456140350877327, 0.17543859649122676],
    betweenness: [0, 0.6666666666666666, 0.6666666666666666, 0],
    clustering: [0, 0, 0, 0],
    eigenvector: [0.3717480344601854, 0.6015009550075452, 0.6015009550075451, 0.3717480344601854],
    components: 1,
  },
  S5: {
    pagerank: [0.475675675675665, 0.1310810810810838, 0.1310810810810838, 0.1310810810810838, 0.1310810810810838],
    betweenness: [1, 0, 0, 0, 0],
    clustering: [0, 0, 0, 0, 0],
    eigenvector: [0.707106781186551, 0.35355339059327207, 0.35355339059327207, 0.35355339059327207, 0.35355339059327207],
    components: 1,
  },
  K4: {
    pagerank: [0.25, 0.25, 0.25, 0.25],
    betweenness: [0, 0, 0, 0],
    clustering: [1, 1, 1, 1],
    eigenvector: [0.5, 0.5, 0.5, 0.5],
    components: 1,
  },
  TWO_K3: {
    pagerank: Array(6).fill(1 / 6),
    betweenness: Array(6).fill(0),
    clustering: Array(6).fill(1),
    eigenvector: Array(6).fill(0.408248290463863),
    components: 2,
  },
  C6: {
    pagerank: Array(6).fill(1 / 6),
    betweenness: Array(6).fill(0.2),
    clustering: Array(6).fill(0),
    eigenvector: Array(6).fill(0.408248290463863),
    components: 1,
  },
  K24: {
    pagerank: [0.24324324324324992, 0.12837837837837499, 0.12837837837837499, 0.12837837837837499, 0.12837837837837499, 0.24324324324324992],
    betweenness: [0.30000000000000004, 0.025, 0.025, 0.025, 0.025, 0.30000000000000004],
    clustering: Array(6).fill(0),
    eigenvector: [0.49999999999999717, 0.3535533905932758, 0.3535533905932758, 0.3535533905932758, 0.3535533905932758, 0.49999999999999717],
    components: 1,
  },
};

function expectClose(actual: ArrayLike<number>, expected: ArrayLike<number>, tol: number): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    const diff = Math.abs(actual[i]! - expected[i]!);
    if (!(diff <= tol)) throw new Error(`index ${i}: ${actual[i]} vs ${expected[i]} (diff ${diff} > ${tol})`);
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random multigraph: n ∈ [1, maxN], m ∈ [0, 3n], with self-loops and parallel edges. */
function randomGraph(seed: number, maxN = 30): { n: number; edges: NumericEdge[] } {
  const r = mulberry32(seed);
  const n = 1 + Math.floor(r() * maxN);
  const m = Math.floor(r() * 3 * n);
  const edges: NumericEdge[] = [];
  for (let k = 0; k < m; k++) {
    if (edges.length > 0 && r() < 0.15) {
      const dup = edges[Math.floor(r() * edges.length)]!;
      edges.push(r() < 0.5 ? { ...dup } : { source: dup.target, target: dup.source, weight: 0.1 + r() * 1.9 });
      continue;
    }
    edges.push({ source: Math.floor(r() * n), target: Math.floor(r() * n), weight: 0.1 + r() * 1.9 });
  }
  return { n, edges };
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const r = mulberry32(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Simple-graph adjacency sets (self-loops dropped, parallel edges merged). */
function simpleAdjacency(n: number, edges: readonly NumericEdge[]): Set<number>[] {
  const adj = Array.from({ length: n }, () => new Set<number>());
  for (const e of edges) {
    if (e.source === e.target) continue;
    adj[e.source]!.add(e.target);
    adj[e.target]!.add(e.source);
  }
  return adj;
}

/** Brute force: all-pairs BFS distances and path counts, then pair dependencies. */
function naiveBetweenness(n: number, edges: readonly NumericEdge[]): number[] {
  const adj = simpleAdjacency(n, edges);
  const dist: number[][] = [];
  const sigma: number[][] = [];
  for (let s = 0; s < n; s++) {
    const d = Array(n).fill(-1);
    const sg = Array(n).fill(0);
    d[s] = 0; sg[s] = 1;
    const queue = [s];
    for (let h = 0; h < queue.length; h++) {
      const v = queue[h]!;
      for (const w of adj[v]!) {
        if (d[w] < 0) { d[w] = d[v] + 1; queue.push(w); }
        if (d[w] === d[v] + 1) sg[w] += sg[v];
      }
    }
    dist.push(d); sigma.push(sg);
  }
  const bc = Array(n).fill(0);
  for (let s = 0; s < n; s++) {
    for (let t = s + 1; t < n; t++) {
      const dst = dist[s]![t]!;
      if (dst <= 0) continue;
      for (let v = 0; v < n; v++) {
        if (v === s || v === t) continue;
        const dsv = dist[s]![v]!, dvt = dist[v]![t]!;
        if (dsv > 0 && dvt > 0 && dsv + dvt === dst) bc[v] += (sigma[s]![v]! * sigma[v]![t]!) / sigma[s]![t]!;
      }
    }
  }
  if (n > 2) for (let v = 0; v < n; v++) bc[v] *= 2 / ((n - 1) * (n - 2));
  return bc;
}

function naiveClustering(n: number, edges: readonly NumericEdge[]): number[] {
  const adj = simpleAdjacency(n, edges);
  return adj.map((nbrs) => {
    const list = [...nbrs];
    if (list.length < 2) return 0;
    let links = 0;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) if (adj[list[i]!]!.has(list[j]!)) links++;
    }
    return (2 * links) / (list.length * (list.length - 1));
  });
}

function unionFind(n: number, edges: readonly NumericEdge[]): (i: number) => number {
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  for (const e of edges) {
    const a = find(e.source), b = find(e.target);
    if (a !== b) parent[a] = b;
  }
  return find;
}

/** Q = (1/2m) Σ_ij [A_ij − γ k_i k_j / 2m] δ(c_i, c_j), on the merged simple weighted graph. */
function naiveModularity(n: number, edges: readonly NumericEdge[], communities: ArrayLike<number>, gamma: number): number {
  const A = Array.from({ length: n }, () => Array(n).fill(0));
  for (const e of edges) {
    if (e.source === e.target) continue;
    const w = e.weight ?? 1;
    A[e.source]![e.target] += w;
    A[e.target]![e.source] += w;
  }
  const k = A.map((row) => row.reduce((s: number, v: number) => s + v, 0));
  const twoM = k.reduce((s, v) => s + v, 0);
  if (twoM === 0) return 0;
  let q = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (communities[i] === communities[j]) q += A[i]![j]! - (gamma * k[i]! * k[j]!) / twoM;
    }
  }
  return q / twoM;
}

function expectContiguousBySize(communities: Int32Array, count: number): void {
  const sizes = new Array(count).fill(0);
  const firstMember = new Array(count).fill(-1);
  communities.forEach((c, i) => {
    expect(c).toBeGreaterThanOrEqual(0);
    expect(c).toBeLessThan(count);
    sizes[c]++;
    if (firstMember[c] < 0) firstMember[c] = i;
  });
  for (let c = 0; c < count; c++) {
    expect(sizes[c]).toBeGreaterThan(0);
    if (c > 0) {
      expect(sizes[c]).toBeLessThanOrEqual(sizes[c - 1]);
      if (sizes[c] === sizes[c - 1]) expect(firstMember[c]).toBeGreaterThan(firstMember[c - 1]);
    }
  }
}

const sumTo1 = (v: ArrayLike<number>): number[] => {
  const s = Array.from(v).reduce((a, b) => a + b, 0);
  return Array.from(v, (x) => x / s);
};

// ---------------------------------------------------------------------------
// CSR
// ---------------------------------------------------------------------------

describe("csr", () => {
  test("undirected CSR drops self-loops, merges parallel edges by summing weights, sorts neighbors", () => {
    const g = buildUndirectedCSR(3, [
      { source: 2, target: 0, weight: 1 },
      { source: 0, target: 2, weight: 0.5 },
      { source: 1, target: 1, weight: 3 },
      { source: 0, target: 1 },
    ]);
    assertNumericGraph(g);
    expect(Array.from(g.offsets)).toEqual([0, 2, 3, 4]);
    expect(Array.from(g.neighbors)).toEqual([1, 2, 0, 0]);
    expect(Array.from(g.weights)).toEqual([1, 1.5, 1, 1.5]);
    expect(Array.from(g.degrees)).toEqual([2, 1, 1]);
  });

  test("directed CSR keeps direction and can keep duplicates and self-loops on request", () => {
    const edges = [{ source: 0, target: 1 }, { source: 0, target: 1 }, { source: 1, target: 1 }];
    const merged = buildDirectedCSR(2, edges);
    expect(Array.from(merged.neighbors)).toEqual([1]);
    expect(Array.from(merged.weights)).toEqual([2]);
    const raw = buildDirectedCSR(2, edges, { dedupe: false, dropSelfLoops: false });
    expect(Array.from(raw.offsets)).toEqual([0, 2, 3]);
    expect(Array.from(raw.neighbors)).toEqual([1, 1, 1]);
  });

  test("rejects out-of-range indices and non-positive or non-finite weights", () => {
    expect(() => buildUndirectedCSR(2, [{ source: 0, target: 2 }])).toThrow(RangeError);
    expect(() => buildUndirectedCSR(2, [{ source: -1, target: 0 }])).toThrow(RangeError);
    expect(() => buildUndirectedCSR(2, [{ source: 0.5, target: 1 }])).toThrow(RangeError);
    expect(() => buildUndirectedCSR(2, [{ source: 0, target: 1, weight: 0 }])).toThrow(RangeError);
    expect(() => buildUndirectedCSR(2, [{ source: 0, target: 1, weight: -1 }])).toThrow(RangeError);
    expect(() => buildUndirectedCSR(2, [{ source: 0, target: 1, weight: Number.NaN }])).toThrow(RangeError);
    expect(() => buildUndirectedCSR(2, [{ source: 0, target: 1, weight: Infinity }])).toThrow(RangeError);
  });

  test("assertNumericGraph rejects malformed CSR", () => {
    const good = buildUndirectedCSR(3, toEdges([[0, 1], [1, 2]]));
    const bad = (patch: Partial<NumericGraph>) => () => assertNumericGraph({ ...good, ...patch });
    expect(bad({ offsets: Int32Array.from([0, 2, 1, 4]) })).toThrow(RangeError);
    expect(bad({ neighbors: Int32Array.from([1, 0, 9, 1]) })).toThrow(RangeError);
    expect(bad({ weights: Float64Array.from([1, 1, Number.NaN, 1]) })).toThrow(RangeError);
    expect(bad({ degrees: Int32Array.from([1, 1, 1]) })).toThrow(RangeError);
    expect(bad({ n: 4 })).toThrow(RangeError);
  });

  test("CSR is identical for any edge order (200 seeded multigraphs)", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { n, edges } = randomGraph(seed);
      // Integer weights keep the summed merge exact regardless of addition order.
      const intEdges = edges.map((e, i) => ({ ...e, weight: 1 + (i % 3) }));
      const a = buildUndirectedCSR(n, intEdges);
      const b = buildUndirectedCSR(n, shuffled(intEdges, seed + 1000));
      assertNumericGraph(a);
      expect(Array.from(b.offsets)).toEqual(Array.from(a.offsets));
      expect(Array.from(b.neighbors)).toEqual(Array.from(a.neighbors));
      expect(Array.from(b.weights)).toEqual(Array.from(a.weights));
      for (let u = 0; u < n; u++) {
        for (let j = a.offsets[u]! + 1; j < a.offsets[u + 1]!; j++) {
          expect(a.neighbors[j]!).toBeGreaterThan(a.neighbors[j - 1]!);
        }
        for (let j = a.offsets[u]!; j < a.offsets[u + 1]!; j++) expect(a.neighbors[j]).not.toBe(u);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Golden vectors (NetworkX)
// ---------------------------------------------------------------------------

describe("NetworkX golden vectors", () => {
  for (const [name, { n, edges }] of Object.entries(GRAPHS)) {
    const golden = GOLDEN[name]!;
    test(`${name}: pagerank, betweenness, clustering, eigenvector, components`, () => {
      expectClose(pagerank(n, edges, { epsilon: 1e-13, maxIter: 10_000 }), golden.pagerank, 1e-9);
      expectClose(betweenness(n, edges).betweenness, golden.betweenness, 1e-12);
      expectClose(clusteringCoefficient(n, edges).coefficients, golden.clustering, 1e-12);
      expectClose(eigenvectorCentrality(n, edges, { iterations: 10_000, epsilon: 1e-14 }), golden.eigenvector, 1e-9);
      expect(connectedComponents(n, edges).count).toBe(golden.components);
    });
  }

  test("betweenness: K2,4 middle nodes are equal (regression: corrupted predecessor pool)", () => {
    const { betweenness: bc } = betweenness(6, GRAPHS.K24!.edges);
    expectClose([bc[1]!, bc[2]!, bc[3]!, bc[4]!], [0.025, 0.025, 0.025, 0.025], 1e-12);
  });

  test("modularity matches NetworkX for fixed partitions at γ = 1.0 and 0.5", () => {
    const k3 = buildUndirectedCSR(6, GRAPHS.TWO_K3!.edges);
    const k4 = buildUndirectedCSR(4, GRAPHS.K4!.edges);
    const cases: Array<[NumericGraph, number[], number, number]> = [
      [k3, [0, 0, 0, 1, 1, 1], 1.0, 0.5],
      [k3, [0, 0, 0, 1, 1, 1], 0.5, 0.75],
      [k4, [0, 0, 1, 1], 1.0, -0.16666666666666669],
      [k4, [0, 0, 1, 1], 0.5, 0.08333333333333331],
      [k4, [0, 0, 0, 0], 1.0, 0],
      [k4, [0, 0, 0, 0], 0.5, 0.5],
    ];
    for (const [g, partition, gamma, expected] of cases) {
      expect(Math.abs(modularity(g, Int32Array.from(partition), gamma) - expected)).toBeLessThan(1e-12);
    }
  });

  test("HITS on a directed graph matches NetworkX (after sum-normalization)", () => {
    const edges = toEdges([[0, 1], [0, 2], [0, 3], [4, 1], [4, 2], [3, 2]]);
    const result = hits(5, edges, { directed: true, epsilon: 1e-14, maxIter: 10_000 });
    expectClose(sumTo1(result.hubs), [0.4450418679126287, 0, 0, 0.1980622641951618, 0.3568958678922094], 1e-9);
    expectClose(sumTo1(result.authorities), [0, 0.3568958678922094, 0.445041867912629, 0.19806226419516157, 0], 1e-9);
  });
});

// ---------------------------------------------------------------------------
// Targeted regressions
// ---------------------------------------------------------------------------

describe("regressions", () => {
  test("betweenness: star center normalizes to 1.0", () => {
    expect(betweenness(5, GRAPHS.S5!.edges).betweenness[0]).toBeCloseTo(1, 12);
  });

  test("betweenness matches brute force on 50 seeded random multigraphs (max abs error < 1e-9)", () => {
    let worst = 0;
    for (let seed = 1; seed <= 50; seed++) {
      const { n, edges } = randomGraph(seed * 7919, 40);
      const got = betweenness(n, edges).betweenness;
      const want = naiveBetweenness(n, edges);
      for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(got[i]! - want[i]!));
    }
    expect(worst).toBeLessThan(1e-9);
  });

  test("clustering stays ≤ 1 on multigraphs with parallel edges and self-loops", () => {
    const edges: NumericEdge[] = [];
    for (const [a, b] of [[0, 1], [1, 2], [0, 2]] as Pair[]) {
      edges.push({ source: a, target: b }, { source: b, target: a }, { source: a, target: b, weight: 0.3 });
    }
    edges.push({ source: 0, target: 0 }, { source: 1, target: 1 });
    const result = clusteringCoefficient(3, edges);
    expect(Array.from(result.coefficients)).toEqual([1, 1, 1]);
    expect(Array.from(result.triangles)).toEqual([1, 1, 1]);
  });

  test("eigenvector: star center strictly dominates leaves at iteration 100 and 101", () => {
    for (const iterations of [100, 101]) {
      const v = eigenvectorCentrality(5, GRAPHS.S5!.edges, { iterations, epsilon: 0 });
      for (let leaf = 1; leaf < 5; leaf++) expect(v[0]!).toBeGreaterThan(v[leaf]! + 0.1);
      expectClose(v, GOLDEN.S5!.eigenvector, 1e-9);
    }
  });

  test("HITS converges early (< 100 iterations) on small graphs", () => {
    for (const name of ["P4", "S5", "K4", "C6", "K24"]) {
      const { n, edges } = GRAPHS[name]!;
      expect(hits(n, edges).iterations).toBeLessThan(100);
    }
    const directed = hits(5, toEdges([[0, 1], [0, 2], [0, 3], [4, 1], [4, 2], [3, 2]]), { directed: true });
    expect(directed.iterations).toBeLessThan(100);
  });

  test("HITS distinguishes hubs from authorities on directed input", () => {
    // 0 links out to 1..4; nobody links to 0.
    const result = hits(5, GRAPHS.S5!.edges, { directed: true });
    expect(result.hubs[0]).toBeCloseTo(1, 9);
    expect(result.authorities[0]).toBe(0);
    for (let leaf = 1; leaf < 5; leaf++) {
      expect(result.hubs[leaf]).toBe(0);
      expect(result.authorities[leaf]).toBeCloseTo(0.5, 9);
    }
    // A prebuilt directed CSR behaves the same as directed edge input.
    const viaCsr = hits(5, buildDirectedCSR(5, GRAPHS.S5!.edges));
    expectClose(viaCsr.hubs, result.hubs, 0);
    expectClose(viaCsr.authorities, result.authorities, 0);
  });

  test("louvain: two triangles split at γ = 1.0 with Q = 0.5 and IDs 0..1", () => {
    const result = louvain(6, GRAPHS.TWO_K3!.edges);
    expect(Array.from(result.communities)).toEqual([0, 0, 0, 1, 1, 1]);
    expect(result.communityCount).toBe(2);
    expect(result.modularity).toBeCloseTo(0.5, 12);
  });

  test("louvain: modularity at γ = 0.5 uses L_c/m − γ(d_c/2m)²", () => {
    const result = louvain(6, GRAPHS.TWO_K3!.edges, { resolution: 0.5 });
    expect(Math.abs(result.modularity - naiveModularity(6, GRAPHS.TWO_K3!.edges, result.communities, 0.5))).toBeLessThan(1e-12);
    expectContiguousBySize(result.communities, result.communityCount);
  });

  test("louvain: community IDs are contiguous, ordered by size then smallest member", () => {
    // Triangle {3,4,5} plus pair {0,1} plus isolated 2: sizes 3, 2, 1.
    const result = louvain(6, toEdges([[3, 4], [4, 5], [3, 5], [0, 1]]));
    expect(Array.from(result.communities)).toEqual([1, 1, 2, 0, 0, 0]);
    expect(result.communityCount).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Seeded property tests (200+ random multigraphs)
// ---------------------------------------------------------------------------

describe("properties over 220 seeded random multigraphs", () => {
  const SEEDS = Array.from({ length: 220 }, (_, i) => i + 1);

  test("pagerank: finite, non-negative, sums to 1", () => {
    for (const seed of SEEDS) {
      const { n, edges } = randomGraph(seed);
      const pr = pagerank(n, edges);
      let sum = 0;
      for (const v of pr) { expect(Number.isFinite(v) && v >= 0).toBe(true); sum += v; }
      expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
    }
  });

  test("clustering: in [0, 1] and equal to the naive simple-graph reference", () => {
    for (const seed of SEEDS) {
      const { n, edges } = randomGraph(seed);
      const got = clusteringCoefficient(n, edges).coefficients;
      for (const v of got) expect(v >= 0 && v <= 1).toBe(true);
      expectClose(got, naiveClustering(n, edges), 1e-12);
    }
  });

  test("betweenness: finite and non-negative; closeness finite", () => {
    for (const seed of SEEDS) {
      const { n, edges } = randomGraph(seed);
      const result = betweenness(n, edges);
      for (const v of result.betweenness) expect(Number.isFinite(v) && v >= 0).toBe(true);
      for (const v of result.closeness) expect(Number.isFinite(v) && v >= 0).toBe(true);
    }
  });

  test("components: equivalent to union-find, contiguous IDs, sizes sum to n", () => {
    for (const seed of SEEDS) {
      const { n, edges } = randomGraph(seed);
      const { components, count, sizes } = connectedComponents(n, edges);
      const find = unionFind(n, edges);
      expect(new Set(Array.from({ length: n }, (_, i) => find(i))).size).toBe(count);
      for (let i = 0; i < n; i++) {
        expect(components[i]!).toBeLessThan(count);
        for (let j = i + 1; j < n; j++) expect(components[i] === components[j]).toBe(find(i) === find(j));
      }
      expect(Array.from(sizes).reduce((a, b) => a + b, 0)).toBe(n);
    }
  });

  test("louvain: contiguous size-ordered IDs and modularity equal to reference at γ = 1.0 and 0.5", () => {
    for (const seed of SEEDS) {
      const { n, edges } = randomGraph(seed);
      for (const resolution of [1.0, 0.5]) {
        const result = louvain(n, edges, { resolution });
        expect(result.communities.length).toBe(n);
        expectContiguousBySize(result.communities, result.communityCount);
        expect(Math.abs(result.modularity - naiveModularity(n, edges, result.communities, resolution))).toBeLessThan(1e-9);
      }
    }
  });

  test("eigenvector and HITS: finite, non-negative, unit L2 norm", () => {
    for (const seed of SEEDS) {
      const { n, edges } = randomGraph(seed);
      const ev = eigenvectorCentrality(n, edges);
      const ht = hits(n, edges, { directed: seed % 2 === 0 });
      for (const vec of [ev, ht.hubs, ht.authorities]) {
        let norm = 0;
        for (const v of vec) { expect(Number.isFinite(v) && v >= -1e-15).toBe(true); norm += v * v; }
        if (norm > 0) expect(Math.abs(Math.sqrt(norm) - 1)).toBeLessThan(1e-9);
      }
      expect(Math.sqrt(ev.reduce((s, v) => s + v * v, 0))).toBeCloseTo(1, 9);
    }
  });
});

// ---------------------------------------------------------------------------
// graph-builder
// ---------------------------------------------------------------------------

function note(id: string, extra: Partial<VaultNote> = {}): VaultNote {
  return {
    id,
    title: id,
    path: `${id}.md`,
    folder: id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "",
    frontmatter: {},
    wikilinks: [],
    wordCount: 1,
    created: 0,
    hasExplicitDate: false,
    modified: 0,
    ...extra,
  };
}

function edgeKeyProblems(edges: ReturnType<typeof buildEdges>): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.source === e.target) problems.push(`self-loop ${e.id}`);
    const key = e.type === "wikilink" ? `${e.type}:${e.source}>${e.target}` : `${e.type}:${[e.source, e.target].sort().join("|")}`;
    if (seen.has(key)) problems.push(`duplicate ${key}`);
    seen.add(key);
    if (!(e.weight > 0 && e.weight <= 1)) problems.push(`weight ${e.weight} on ${e.id}`);
  }
  if (new Set(edges.map((e) => e.id)).size !== edges.length) problems.push("duplicate edge id");
  return problems;
}

describe("graph-builder", () => {
  test("duplicate tags never create a self-loop", () => {
    const edges = buildEdges([note("p/a", { frontmatter: { tags: ["x", "x"] } }), note("p/b", { frontmatter: { tags: ["x"] } })]);
    expect(edges.filter((e) => e.source === e.target)).toEqual([]);
    expect(edges.filter((e) => e.type === "tag")).toHaveLength(1);
  });

  test("wikilinks are deduped by resolved target and never self-link", () => {
    const edges = buildEdges([
      note("p/a", { wikilinks: ["b", "p/b", "a", "p/a"] }),
      note("p/b"),
    ]);
    const wl = edges.filter((e) => e.type === "wikilink");
    expect(wl).toEqual([{ id: "wl:p/a|p/b", source: "p/a", target: "p/b", type: "wikilink", weight: 1 }]);
  });

  test("temporal edges use explicit frontmatter dates only, never mtime", () => {
    const sameMtime = { modified: 1_000, created: 1_000 };
    const mtimeOnly = buildEdges([note("f/a", sameMtime), note("f/b", sameMtime), note("f/c", sameMtime)]);
    expect(mtimeOnly.filter((e) => e.type === "temporal")).toEqual([]);

    const dated = buildEdges([
      note("f/a", { created: 0, hasExplicitDate: true }),
      note("f/b", { created: 3_600_000, hasExplicitDate: true }),
      note("f/c", { created: 3_600_000, hasExplicitDate: false }),
      note("f/d", { created: 10 * 86_400_000, hasExplicitDate: true }),
    ]);
    const temporal = dated.filter((e) => e.type === "temporal");
    expect(temporal.map((e) => e.id)).toEqual(["temporal:f/a|f/b"]);
  });

  test("edge ids are content-derived", () => {
    const edges = buildEdges([note("f/b", { wikilinks: ["a"] }), note("f/a")]);
    expect(edges.map((e) => e.id)).toEqual(["wl:f/b|f/a", "folder:f/a|f/b"]);
  });

  test("200 seeded random vaults: no self-loops, no duplicate (type, pair), input-order invariant", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = mulberry32(seed);
      const folders = ["", "a", "b", "a/c"];
      const tags = ["t1", "t2", "t3", "t4"];
      const ids = new Set<string>();
      const count = 2 + Math.floor(r() * 25);
      while (ids.size < count) {
        const folder = folders[Math.floor(r() * folders.length)]!;
        const name = `n${Math.floor(r() * 40)}`;
        ids.add(folder ? `${folder}/${name}` : name);
      }
      const idList = [...ids];
      const notes = idList.map((id) => {
        const pick = () => idList[Math.floor(r() * idList.length)]!;
        const links = Array.from({ length: Math.floor(r() * 5) }, () => {
          const target = pick();
          const base = target.slice(target.lastIndexOf("/") + 1);
          return r() < 0.5 ? target : base;
        });
        links.push(id); // self-link must be ignored
        const noteTags = Array.from({ length: Math.floor(r() * 4) }, () => tags[Math.floor(r() * tags.length)]!);
        const explicit = r() < 0.5;
        return note(id, {
          wikilinks: links,
          frontmatter: { tags: noteTags },
          created: Math.floor(r() * 3) * 43_200_000,
          hasExplicitDate: explicit,
        });
      });
      const edges = buildEdges(notes);
      expect(edgeKeyProblems(edges)).toEqual([]);
      for (const e of edges) {
        expect(ids.has(e.source) && ids.has(e.target)).toBe(true);
        if (e.type === "temporal") {
          const a = notes.find((x) => x.id === e.source)!, b = notes.find((x) => x.id === e.target)!;
          expect(a.hasExplicitDate && b.hasExplicitDate && a.folder === b.folder).toBe(true);
        }
      }
      expect(buildEdges(shuffled(notes, seed + 99))).toEqual(edges);
    }
  });
});

// ---------------------------------------------------------------------------
// End-to-end determinism: parse + build twice
// ---------------------------------------------------------------------------

describe("determinism", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  });

  async function writeVault(files: Array<[string, string]>): Promise<string> {
    const vault = await mkdtemp(join(tmpdir(), "lattice-determinism-"));
    dirs.push(vault);
    const fixed = new Date("2026-01-01T00:00:00Z");
    for (const [rel, text] of files) {
      const path = join(vault, rel);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
      await utimes(path, fixed, fixed);
    }
    return vault;
  }

  test("two builds of the same vault (written in opposite orders) give identical graph and metrics", async () => {
    const files: Array<[string, string]> = [];
    for (let i = 0; i < 30; i++) {
      const folder = ["", "ideas", "ideas/deep", "log"][i % 4];
      const rel = `${folder ? `${folder}/` : ""}note-${i}.md`;
      const links = [`note-${(i * 7) % 30}`, `note-${(i + 1) % 30}`].map((t) => `[[${t}]]`).join(" ");
      const date = i % 3 === 0 ? `created: 2026-01-0${1 + (i % 5)}\n` : "";
      files.push([rel, `---\ntitle: Note ${i}\ntags: [t${i % 5}, t${i % 3}]\n${date}---\n# Note ${i}\n\n${links}\n`]);
    }
    const first = await writeVault(files);
    const second = await writeVault([...files].reverse());

    const a = await buildGraphState(first);
    const b = await buildGraphState(second);
    const again = await buildGraphState(first);
    expect(JSON.stringify(toApiGraph(a))).toBe(JSON.stringify(toApiGraph(b)));
    expect(JSON.stringify(toApiGraph(a))).toBe(JSON.stringify(toApiGraph(again)));
    expect(computeExtendedEnrichment(a)).toEqual(computeExtendedEnrichment(b));
    expect(a.nodes.map((n) => n.id)).toEqual([...a.nodes.map((n) => n.id)].sort());
    expect(new Set(a.nodes.map((n) => `${n.x},${n.y}`)).size).toBe(a.nodes.length);
  });
});
