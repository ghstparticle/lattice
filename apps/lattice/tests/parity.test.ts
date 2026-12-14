/**
 * Every fast path against the reference it replaced: parallel Brandes vs the
 * single-threaded kernel, the async extended enrichment vs the synchronous one, typed
 * FA3 init vs object init, Barnes-Hut layout sanity, and the numeric graph builder vs
 * golden output of the string-keyed builder it replaced.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { buildGraphState, computeExtendedEnrichment, computeExtendedEnrichmentAsync, sampleSize } from "../serve";
import { betweenness, betweennessParallel, PARALLEL_MIN_NODES, samplePivots, spectralOffThread } from "../src/core/betweenness";
import { buildUndirectedCSR, type NumericEdge } from "../src/core/csr";
import { BARNES_HUT_MIN_ORDER, buildMatrices, buildMatricesFromTyped, DEFAULT_SETTINGS, inferSettings, iterate } from "../src/core/forceatlas3";
import { buildEdges, buildNumericGraphEdges } from "../src/core/graph-builder";
import { EDGE_TYPES } from "../src/shared/wire";
import type { VaultNote } from "../src/core/types";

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

/** Random multigraph with parallel edges, self-loops, isolated nodes and several components. */
function randomEdges(seed: number, n: number, m: number): Array<NumericEdge & { weight: number }> {
  const r = mulberry32(seed);
  const edges: Array<NumericEdge & { weight: number }> = [];
  const isolated = Math.floor(n * 0.05);
  const live = n - isolated;
  for (let k = 0; k < m; k++) {
    const block = Math.floor(r() * 3); // three loosely connected blocks
    const lo = Math.floor((block * live) / 3);
    const hi = Math.floor(((block + 1) * live) / 3);
    const s = lo + Math.floor(r() * (hi - lo));
    const t = r() < 0.02 ? s : r() < 0.97 ? lo + Math.floor(r() * (hi - lo)) : Math.floor(r() * live);
    edges.push({ source: s, target: t, weight: 0.25 + r() });
    if (r() < 0.05) edges.push({ source: t, target: s, weight: 1 });
  }
  return edges;
}

function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
  return max;
}

describe("parallel exact Brandes equals the single-threaded kernel", () => {
  const graphs = [
    [1, PARALLEL_MIN_NODES, 700],
    [2, 400, 1600],
    [3, 900, 2600],
    [4, 1500, 6000],
  ] as const;
  for (const [seed, n, m] of graphs) {
    test(`seed ${seed}: n=${n}, m=${m} — max abs error < 1e-12, identical for any worker count`, async () => {
      const csr = buildUndirectedCSR(n, randomEdges(seed, n, m));
      const reference = betweenness(n, csr);
      const parallel = await betweennessParallel(n, csr);
      expect(parallel.approximate).toBe(false);
      expect(parallel.sources).toBe(n);
      expect(maxAbsDiff(parallel.betweenness, reference.betweenness)).toBeLessThan(1e-12);
      expect(maxAbsDiff(parallel.closeness, reference.closeness)).toBeLessThan(1e-12);
      expect(maxAbsDiff(parallel.harmonic, reference.harmonic)).toBeLessThan(1e-12);
      expect(Array.from(parallel.eccentricity)).toEqual(Array.from(reference.eccentricity));
      expect(parallel.diameter).toBe(reference.diameter);
      expect(parallel.radius).toBe(reference.radius);
      expect(Math.abs(parallel.avgPathLength - reference.avgPathLength)).toBeLessThan(1e-12);
      // Fixed lanes reduced in lane order: bit-identical regardless of worker count.
      for (const workers of [1, 3]) {
        const other = await betweennessParallel(n, csr, { workers });
        expect(Array.from(other.betweenness)).toEqual(Array.from(parallel.betweenness));
        expect(Array.from(other.closeness)).toEqual(Array.from(parallel.closeness));
      }
    });
  }

  test("below the worker threshold the single-threaded kernel is used verbatim", async () => {
    const n = 40;
    const csr = buildUndirectedCSR(n, randomEdges(9, n, 120));
    const parallel = await betweennessParallel(n, csr);
    const reference = betweenness(n, csr);
    expect(Array.from(parallel.betweenness)).toEqual(Array.from(reference.betweenness));
  });
});

describe("pivot-sampled betweenness is flagged and deterministic", () => {
  test("k < n: approximate, k sources, finite, deterministic, close to exact on hubs", async () => {
    const n = 1200;
    const csr = buildUndirectedCSR(n, randomEdges(21, n, 5000));
    const a = await betweennessParallel(n, csr, { sample: { k: 256 } });
    const b = await betweennessParallel(n, csr, { sample: { k: 256 } });
    expect(a.approximate).toBe(true);
    expect(a.sources).toBe(256);
    expect(Array.from(a.betweenness)).toEqual(Array.from(b.betweenness));
    expect(Array.from(a.closeness)).toEqual(Array.from(b.closeness));
    for (const v of a.betweenness) expect(Number.isFinite(v) && v >= 0).toBe(true);
    for (const v of a.closeness) expect(Number.isFinite(v) && v >= 0).toBe(true);
    const exact = await betweennessParallel(n, csr);
    const top = (values: Float64Array) => [...values.keys()].sort((x, y) => values[y]! - values[x]! || x - y).slice(0, 20);
    const overlap = top(a.betweenness).filter((i) => top(exact.betweenness).includes(i)).length;
    expect(overlap).toBeGreaterThanOrEqual(14);
  });

  test("k ≥ n falls back to exact; pivots are a sorted, duplicate-free, seeded subset", async () => {
    const n = 300;
    const csr = buildUndirectedCSR(n, randomEdges(5, n, 900));
    const full = await betweennessParallel(n, csr, { sample: { k: n + 10 } });
    expect(full.approximate).toBe(false);
    expect(Array.from(full.betweenness)).toEqual(Array.from((await betweennessParallel(n, csr)).betweenness));
    const pivots = Array.from(samplePivots(1000, 100));
    expect(new Set(pivots).size).toBe(100);
    expect(pivots).toEqual([...pivots].sort((x, y) => x - y));
    expect(pivots.every((p) => p >= 0 && p < 1000)).toBe(true);
    expect(Array.from(samplePivots(1000, 100))).toEqual(pivots);
    expect(Array.from(samplePivots(1000, 100, 7))).not.toEqual(pivots);
  });

  test("sample size shrinks with the arc count and stays within [64, 512]", () => {
    expect(sampleSize(0)).toBe(512);
    expect(sampleSize(1e5)).toBe(512);
    expect(sampleSize(4e6)).toBe(200);
    expect(sampleSize(1e9)).toBe(64);
  });
});

describe("async extended enrichment (worker pool) equals the synchronous reference", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  });

  test("on a 400-note vault: exact, unflagged, max abs error < 1e-12", async () => {
    const vault = await mkdtemp(join(tmpdir(), "lattice-parity-"));
    dirs.push(vault);
    const r = mulberry32(11);
    for (let i = 0; i < 400; i++) {
      const folder = ["", "a", "b/c"][i % 3]!;
      const path = join(vault, folder, `n${i}.md`);
      await mkdir(dirname(path), { recursive: true });
      const links = Array.from({ length: 1 + Math.floor(r() * 4) }, () => `[[n${Math.floor(r() * 400)}]]`).join(" ");
      await writeFile(path, `---\ntags: [t${i % 9}]\n---\n# n${i}\n${links}\n`);
    }
    const state = await buildGraphState(vault);
    expect(state.n).toBe(400);
    const reference = computeExtendedEnrichment(state);
    const parallel = await computeExtendedEnrichmentAsync(state);
    expect(parallel.approximate).toBeUndefined();
    for (const key of ["betweenness", "closeness", "eigenvector", "hubs", "authorities"] as const) {
      expect({ key, err: maxAbsDiff(parallel[key], reference[key]) < 1e-12 }).toEqual({ key, err: true });
    }
    expect(parallel.diameter).toBe(reference.diameter);
    expect(parallel.radius).toBe(reference.radius);
    expect(Math.abs(parallel.avgPathLength - reference.avgPathLength)).toBeLessThan(1e-12);
    const sampled = await computeExtendedEnrichmentAsync(state, { sample: true });
    expect(sampled.approximate).toBe(state.n > sampleSize(state.undirected.neighbors.length) ? true : undefined);
  });
});

describe("ForceAtlas3", () => {
  test("typed-array init is bit-identical to object init", () => {
    const r = mulberry32(3);
    const n = 300;
    const nodes = Array.from({ length: n }, () => ({ x: (r() - 0.5) * 100, y: (r() - 0.5) * 100, size: 1 + r() * 5, fixed: r() < 0.05 }));
    const edges = randomEdges(4, n, 900).filter((e) => e.source !== e.target).map((e) => ({ source: e.source, target: e.target, weight: e.weight }));
    const reference = buildMatrices(nodes, edges);
    const positions = new Float32Array(n * 2);
    const sizes = new Float32Array(n);
    const fixed = new Uint8Array(n);
    nodes.forEach((node, i) => {
      positions[i * 2] = node.x;
      positions[i * 2 + 1] = node.y;
      sizes[i] = node.size;
      fixed[i] = node.fixed ? 1 : 0;
    });
    const flat = new Float64Array(edges.flatMap((e) => [e.source, e.target, e.weight]));
    const typed = buildMatricesFromTyped(positions, sizes, fixed, flat);
    expect(Array.from(typed.nodes)).toEqual(Array.from(reference.nodes));
    expect(Array.from(typed.edges)).toEqual(Array.from(reference.edges));
  });

  test("Barnes-Hut stays finite, is deterministic, and keeps exact repulsion's shape", () => {
    const n = 2400;
    const r = mulberry32(8);
    const positions = new Float32Array(n * 2).map(() => (r() - 0.5) * 400);
    const sizes = new Float32Array(n).fill(1);
    const fixed = new Uint8Array(n);
    const edges = new Float64Array(
      randomEdges(6, n, 6000).filter((e) => e.source !== e.target).flatMap((e) => [e.source, e.target, e.weight]),
    );
    const settings = { ...DEFAULT_SETTINGS, ...inferSettings(n) };
    expect(settings.barnesHutOptimize).toBe(false); // grid below BARNES_HUT_MIN_ORDER
    expect(inferSettings(BARNES_HUT_MIN_ORDER + 1).barnesHutOptimize).toBe(true);
    const runLayout = (bh: boolean) => {
      const m = buildMatricesFromTyped(positions.slice(), sizes, fixed, edges);
      for (let i = 0; i < 60; i++) iterate({ ...settings, barnesHutOptimize: bh }, m.nodes, m.edges, i);
      return m.nodes;
    };
    const a = runLayout(true);
    const b = runLayout(true);
    expect(a.every(Number.isFinite)).toBe(true);
    expect(Array.from(a)).toEqual(Array.from(b));
    // Same layout shape as exact O(n²) repulsion: pairwise distance correlation.
    const exact = runLayout(false);
    const xs: number[] = [];
    const ys: number[] = [];
    for (let s = 0; s < 3000; s++) {
      const i = Math.floor(r() * n) * 10;
      const j = Math.floor(r() * n) * 10;
      xs.push(Math.hypot(a[i]! - a[j]!, a[i + 1]! - a[j + 1]!));
      ys.push(Math.hypot(exact[i]! - exact[j]!, exact[i + 1]! - exact[j + 1]!));
    }
    const mean = (v: number[]) => v.reduce((x, y) => x + y, 0) / v.length;
    const mx = mean(xs);
    const my = mean(ys);
    let num = 0, dx = 0, dy = 0;
    for (let k = 0; k < xs.length; k++) {
      num += (xs[k]! - mx) * (ys[k]! - my);
      dx += (xs[k]! - mx) ** 2;
      dy += (ys[k]! - my) ** 2;
    }
    expect(num / Math.sqrt(dx * dy)).toBeGreaterThan(0.9);
  });
});

describe("numeric graph builder", () => {
  function note(id: string, extra: Partial<VaultNote>): VaultNote {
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

  function randomNotes(seed: number): VaultNote[] {
    const r = mulberry32(seed);
    const folders = ["", "a", "b", "a/c", "d"];
    const tags = ["t1", "t2", "t3", "t4", "t5", "T1", "t1/x"];
    const ids = new Set<string>();
    const count = 2 + Math.floor(r() * 60);
    while (ids.size < count) {
      const folder = folders[Math.floor(r() * folders.length)]!;
      const name = `n${Math.floor(r() * 90)}`;
      ids.add(folder ? `${folder}/${name}` : name);
    }
    const idList = [...ids].sort();
    return idList.map((id) => {
      const pick = () => idList[Math.floor(r() * idList.length)]!;
      const links = Array.from({ length: Math.floor(r() * 6) }, () => {
        const target = pick();
        return r() < 0.5 ? target : target.slice(target.lastIndexOf("/") + 1);
      });
      if (r() < 0.2) links.push("missing-note", id);
      const noteTags = Array.from({ length: Math.floor(r() * 5) }, () => tags[Math.floor(r() * tags.length)]!);
      return note(id, {
        wikilinks: links,
        frontmatter: r() < 0.1 ? { tags: "single-string-tag" } : { tags: noteTags },
        created: Math.floor(r() * 4) * 43_200_000,
        hasExplicitDate: r() < 0.6,
      });
    });
  }

  test("numeric edges carry exactly the string-keyed edges, in order", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const notes = randomNotes(seed);
      const edges = buildEdges(notes);
      const numeric = buildNumericGraphEdges(notes);
      expect(numeric.count).toBe(edges.length);
      const decoded = Array.from({ length: numeric.count }, (_, k) => ({
        source: notes[numeric.src[k]!]!.id,
        target: notes[numeric.dst[k]!]!.id,
        type: EDGE_TYPES[numeric.type[k]!],
        weight: numeric.weight[k],
      }));
      expect(decoded).toEqual(edges.map(({ source, target, type, weight }) => ({ source, target, type, weight })));
    }
  });

  test("output matches golden hashes of the pre-rewrite string-keyed builder", () => {
    // Produced by the graph-builder on origin/main (before the integer-indexed rewrite)
    // over these exact inputs: ids, types, weights and order must not change.
    const hasher = new Bun.CryptoHasher("sha256");
    let total = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const edges = buildEdges(randomNotes(seed));
      total += edges.length;
      hasher.update(JSON.stringify(edges));
    }
    expect({ total, hash: hasher.digest("hex") }).toEqual(GOLDEN_EDGES);
  });
});

const GOLDEN_EDGES = { total: 70436, hash: "69e177a91571dd81ec1f4b2fd6606a9bc51411b041d5ee69b78ce11e7a686e4b" };

test("spectralOffThread runs in the worker on an edgeless graph of n >= 256 (no main-thread fallback)", async () => {
  const n = PARALLEL_MIN_NODES;
  const result = await spectralOffThread(n, buildUndirectedCSR(n, []), null, () => {
    throw new Error("unexpected fallback to the main thread");
  });
  expect(result.eigenvector.length).toBe(n);
  for (const value of result.eigenvector) expect(value).toBeCloseTo(1 / Math.sqrt(n), 12);
});
