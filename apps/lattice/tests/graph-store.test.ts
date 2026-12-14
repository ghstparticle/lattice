import { describe, expect, test } from "bun:test";
import Graph from "graphology";
import { ClientGraphStore } from "../src/frontend/graph-store";

const TYPES = ["wikilink", "tag", "folder", "temporal"];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Case {
  ids: string[];
  src: number[];
  dst: number[];
  type: number[];
  weight: number[];
}

function randomCase(seed: number, n: number, m: number, numericIds: boolean): Case {
  const r = rng(seed);
  const ids = Array.from({ length: n }, (_, i) => {
    if (numericIds && r() < 0.4) return String(Math.floor(r() * 1000) + i * 1000); // array-index-like
    if (numericIds && r() < 0.1) return `0${i}`; // numeric-looking but not canonical
    return `folder${i % 3}/note-${i}`;
  });
  const src: number[] = [];
  const dst: number[] = [];
  const type: number[] = [];
  const weight: number[] = [];
  for (let k = 0; k < m; k++) {
    const s = Math.floor(r() * n);
    // Bias toward repeated pairs, reversed pairs and self-loops.
    const roll = r();
    const t = roll < 0.05 ? s : roll < 0.35 && k > 0 ? (r() < 0.5 ? dst[k - 1]! : src[k - 1]!) : Math.floor(r() * n);
    const repeat = roll >= 0.35 && roll < 0.5 && k > 0;
    src.push(repeat ? src[k - 1]! : s);
    dst.push(repeat ? dst[k - 1]! : t);
    type.push(Math.floor(r() * TYPES.length));
    weight.push(r() * 3);
  }
  return { ids, src, dst, type, weight };
}

function build(c: Case) {
  const g = new Graph<{ i: number }, { edgeType: string; weight: number }>({ multi: true });
  c.ids.forEach((id, i) => g.addNode(id, { i }));
  const edgeIndex = new Map<string, number>();
  for (let k = 0; k < c.src.length; k++) {
    const key = g.addEdge(c.ids[c.src[k]!]!, c.ids[c.dst[k]!]!, { edgeType: TYPES[c.type[k]!]!, weight: c.weight[k]! });
    edgeIndex.set(key, k);
  }
  const store = new ClientGraphStore<{ i: number }>();
  store.load(c.ids, c.ids.map((_, i) => ({ i })), {
    count: c.src.length,
    src: Int32Array.from(c.src),
    dst: Int32Array.from(c.dst),
    weight: Float64Array.from(c.weight),
    type: Uint8Array.from(c.type),
  }, TYPES);
  return { g, store, edgeIndex };
}

describe("ClientGraphStore matches a Graphology multigraph", () => {
  const cases: Array<[string, Case]> = [];
  for (let seed = 1; seed <= 12; seed++) {
    cases.push([`random seed ${seed}`, randomCase(seed, 5 + seed * 7, 40 + seed * 60, seed % 3 === 0)]);
  }
  cases.push(["empty", { ids: [], src: [], dst: [], type: [], weight: [] }]);
  cases.push(["isolated nodes", { ids: ["a", "b", "7"], src: [], dst: [], type: [], weight: [] }]);

  for (const [name, c] of cases) {
    test(name, () => {
      const { g, store, edgeIndex } = build(c);
      expect(store.order).toBe(g.order);
      expect(store.size).toBe(g.size);
      expect(store.nodes()).toEqual(g.nodes());
      const storeNodes: string[] = [];
      store.forEachNode((id, attrs) => storeNodes.push(`${id}:${attrs.i}`));
      const graphNodes: string[] = [];
      g.forEachNode((id, attrs) => graphNodes.push(`${id}:${attrs.i}`));
      expect(storeNodes).toEqual(graphNodes);
      expect(store.filterNodes((_, a) => a.i % 2 === 0)).toEqual(g.filterNodes((_, a) => a.i % 2 === 0));
      for (const id of c.ids) {
        expect(store.degree(id)).toBe(g.degree(id));
        expect(store.neighbors(id)).toEqual(g.neighbors(id));
        const sn: string[] = [];
        store.forEachNeighbor(id, (u) => sn.push(u));
        const gn: string[] = [];
        g.forEachNeighbor(id, (u) => gn.push(u));
        expect(sn).toEqual(gn);
        const se: unknown[] = [];
        store.forEachEdge(id, (edge, attrs, source, target) => se.push([edge, attrs.edgeType, attrs.weight, source, target]));
        const ge: unknown[] = [];
        g.forEachEdge(id, (edge, attrs, source, target) => ge.push([edgeIndex.get(edge), attrs.edgeType, attrs.weight, source, target]));
        expect(se).toEqual(ge);
      }
    });
  }

  test("attribute objects are live and shared", () => {
    const store = new ClientGraphStore<{ x: number; y: number }>();
    const attrs = [{ x: 0, y: 0 }, { x: 1, y: 1 }];
    store.load(["a", "b"], attrs, { count: 0, src: new Int32Array(), dst: new Int32Array(), weight: new Float64Array(), type: new Uint8Array() }, TYPES);
    store.mergeNodeAttributes("a", { x: 5 });
    store.setNodeAttribute("b", "y", 9);
    expect(attrs[0]).toEqual({ x: 5, y: 0 });
    expect(store.getNodeAttribute("b", "y")).toBe(9);
    expect(store.getNodeAttributes("a")).toBe(attrs[0]!);
  });

  test("rejects out-of-range edges and unknown type codes, and missing nodes throw", () => {
    const store = new ClientGraphStore<object>();
    const edges = (src: number, dst: number, type: number) => ({
      count: 1, src: Int32Array.of(src), dst: Int32Array.of(dst), weight: Float64Array.of(1), type: Uint8Array.of(type),
    });
    expect(() => store.load(["a"], [{}], edges(0, 1, 0), TYPES)).toThrow();
    expect(() => store.load(["a"], [{}], edges(-1, 0, 0), TYPES)).toThrow();
    expect(() => store.load(["a"], [{}], edges(0, 0, 4), TYPES)).toThrow();
    expect(() => store.load(["a", "a"], [{}, {}], edges(0, 1, 0), TYPES)).toThrow();
    expect(store.order).toBe(0);
    expect(() => store.degree("missing")).toThrow();
    expect(() => store.forEachEdge("missing", () => {})).toThrow();
  });
});
