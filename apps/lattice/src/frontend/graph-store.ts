/**
 * ClientGraphStore: the complete vault graph on the client, held as typed edge columns
 * plus a lazily built incidence CSR, instead of a Graphology multigraph.
 *
 * It implements the subset of the Graphology API that app.ts calls on `fullGraph`, with
 * the same observable results as `new Graph({ multi: true })` filled by `addNode` in node
 * order and `addEdge(source, target)` in wire order (directed edges in a mixed graph):
 *
 * - `forEachNode` / `nodes` / `filterNodes`: node insertion order.
 * - `forEachEdge(node)`: in-edges, then out-edges (a self-loop once, from the in side).
 *   Each side is grouped by neighbor in JS object-key order: array-index-like ids
 *   ascending first, then other ids by first edge to that neighbor. Within a group,
 *   edges run newest first (Graphology prepends multi-edges to a linked list).
 * - `neighbors` / `forEachNeighbor`: in-neighbors in that order, then out-neighbors not
 *   already listed.
 * - `degree`: in + out degree, so a self-loop counts twice.
 *
 * Edge keys are edge indices (wire order). Node attribute objects are live: reads and
 * writes go to the same object, as with Graphology. Missing nodes throw, as Graphology
 * does; callers already guard with `hasNode`.
 */

export interface StoreEdgeAttrs {
  edgeType: string;
  weight: number;
}

export interface StoreEdges {
  count: number;
  src: Int32Array;
  dst: Int32Array;
  weight: Float64Array;
  type: Uint8Array;
}

type EdgeCallback<N> = (edge: number, attrs: StoreEdgeAttrs, source: string, target: string, sourceAttrs: N, targetAttrs: N) => void;

/** CSR over incident edges: node v's in-edges are `edges[offsets[v]..inEnd[v]]`, out-edges `..offsets[v+1]`. */
interface Incidence {
  offsets: Int32Array;
  inEnd: Int32Array;
  edges: Int32Array;
}

const EMPTY_EDGES: StoreEdges = {
  count: 0,
  src: new Int32Array(0),
  dst: new Int32Array(0),
  weight: new Float64Array(0),
  type: new Uint8Array(0),
};

/** Value of an id that JS orders as an array index (canonical integer below 2^32 - 1), else -1. */
function arrayIndexValue(id: string): number {
  if (id.length === 0 || id.length > 10 || !/^(?:0|[1-9][0-9]*)$/.test(id)) return -1;
  const value = Number(id);
  return value <= 4294967294 ? value : -1;
}

export class ClientGraphStore<N extends object> {
  private ids: string[] = [];
  private index = new Map<string, number>();
  private attrs: N[] = [];
  private edgeData: StoreEdges = EMPTY_EDGES;
  private typeNames: readonly string[] = [];
  private degrees = new Int32Array(0);
  private incidence: Incidence | null = null;

  /** Node count (Graphology `order`). */
  get order(): number {
    return this.ids.length;
  }

  /** Edge count (Graphology `size`). */
  get size(): number {
    return this.edgeData.count;
  }

  /** Typed edge columns in wire order (read-only; indices refer to node order). */
  get edges(): Readonly<StoreEdges> {
    return this.edgeData;
  }

  /** Edge type names indexed by the `type` column. */
  get edgeTypeNames(): readonly string[] {
    return this.typeNames;
  }

  clear(): void {
    this.ids = [];
    this.index = new Map();
    this.attrs = [];
    this.edgeData = EMPTY_EDGES;
    this.typeNames = [];
    this.degrees = new Int32Array(0);
    this.incidence = null;
  }

  /**
   * Replace the graph. `ids` must be unique; edge endpoints must be node indices and
   * every type code must name an entry of `typeNames`. Throws on any violation and
   * leaves the store empty.
   */
  load(ids: readonly string[], attrs: N[], edges: StoreEdges, typeNames: readonly string[]): void {
    this.clear();
    const n = ids.length;
    if (attrs.length !== n) throw new Error("ClientGraphStore: attrs length does not match ids");
    const index = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      if (index.has(ids[i]!)) throw new Error(`ClientGraphStore: duplicate node ${ids[i]}`);
      index.set(ids[i]!, i);
    }
    const { count, src, dst, weight, type } = edges;
    if (src.length < count || dst.length < count || weight.length < count || type.length < count) {
      throw new Error("ClientGraphStore: edge columns are shorter than the edge count");
    }
    const degrees = new Int32Array(n);
    for (let k = 0; k < count; k++) {
      const s = src[k]!;
      const t = dst[k]!;
      if (!(s >= 0 && s < n && t >= 0 && t < n && type[k]! < typeNames.length)) {
        throw new Error(`ClientGraphStore: edge ${k} is out of range`);
      }
      degrees[s]++;
      degrees[t]++;
    }
    this.ids = ids.slice();
    this.index = index;
    this.attrs = attrs;
    this.edgeData = { count, src, dst, weight, type };
    this.typeNames = typeNames.slice();
    this.degrees = degrees;
  }

  hasNode(id: string): boolean {
    return this.index.has(id);
  }

  /** Node index of `id` (its position in node order), or -1. */
  indexOf(id: string): number {
    return this.index.get(id) ?? -1;
  }

  idAt(index: number): string {
    return this.ids[index]!;
  }

  private require(id: string, method: string): number {
    const i = this.index.get(id);
    if (i === undefined) throw new Error(`ClientGraphStore.${method}: could not find the "${id}" node in the graph.`);
    return i;
  }

  getNodeAttributes(id: string): N {
    return this.attrs[this.require(id, "getNodeAttributes")]!;
  }

  getNodeAttribute<K extends keyof N>(id: string, key: K): N[K] {
    return this.attrs[this.require(id, "getNodeAttribute")]![key];
  }

  setNodeAttribute<K extends keyof N>(id: string, key: K, value: N[K]): this {
    this.attrs[this.require(id, "setNodeAttribute")]![key] = value;
    return this;
  }

  mergeNodeAttributes(id: string, partial: Partial<N>): this {
    Object.assign(this.attrs[this.require(id, "mergeNodeAttributes")]!, partial);
    return this;
  }

  forEachNode(callback: (id: string, attrs: N) => void): void {
    const { ids, attrs } = this;
    for (let i = 0; i < ids.length; i++) callback(ids[i]!, attrs[i]!);
  }

  nodes(): string[] {
    return this.ids.slice();
  }

  filterNodes(predicate: (id: string, attrs: N) => boolean): string[] {
    const out: string[] = [];
    const { ids, attrs } = this;
    for (let i = 0; i < ids.length; i++) if (predicate(ids[i]!, attrs[i]!)) out.push(ids[i]!);
    return out;
  }

  degree(id: string): number {
    return this.degrees[this.require(id, "degree")]!;
  }

  forEachEdge(id: string, callback: EdgeCallback<N>): void {
    const v = this.require(id, "forEachEdge");
    const { offsets, edges } = this.incidenceCsr();
    const { src, dst, weight, type } = this.edgeData;
    const { ids, attrs, typeNames } = this;
    for (let p = offsets[v]!, end = offsets[v + 1]!; p < end; p++) {
      const k = edges[p]!;
      const s = src[k]!;
      const t = dst[k]!;
      callback(k, { edgeType: typeNames[type[k]!]!, weight: weight[k]! }, ids[s]!, ids[t]!, attrs[s]!, attrs[t]!);
    }
  }

  forEachNeighbor(id: string, callback: (neighbor: string, attrs: N) => void): void {
    const v = this.require(id, "forEachNeighbor");
    for (const u of this.neighborIndices(v)) callback(this.ids[u]!, this.attrs[u]!);
  }

  neighbors(id: string): string[] {
    const v = this.require(id, "neighbors");
    return this.neighborIndices(v).map((u) => this.ids[u]!);
  }

  private neighborIndices(v: number): number[] {
    const { offsets, inEnd, edges } = this.incidenceCsr();
    const { src, dst } = this.edgeData;
    const out: number[] = [];
    const seen = new Set<number>();
    // Groups are contiguous, so a neighbor repeats only within its own run.
    for (let p = offsets[v]!; p < inEnd[v]!; p++) {
      const u = src[edges[p]!]!;
      if (!seen.has(u)) {
        seen.add(u);
        out.push(u);
      }
    }
    for (let p = inEnd[v]!; p < offsets[v + 1]!; p++) {
      const u = dst[edges[p]!]!;
      if (!seen.has(u)) {
        seen.add(u);
        out.push(u);
      }
    }
    return out;
  }

  /** Build (once) the incidence CSR in Graphology's per-node edge order. */
  private incidenceCsr(): Incidence {
    if (this.incidence) return this.incidence;
    const n = this.ids.length;
    const { count, src, dst } = this.edgeData;
    const inCount = new Int32Array(n);
    const outCount = new Int32Array(n);
    for (let k = 0; k < count; k++) {
      inCount[dst[k]!]++;
      if (src[k] !== dst[k]) outCount[src[k]!]++;
    }
    const offsets = new Int32Array(n + 1);
    const inEnd = new Int32Array(n);
    for (let v = 0; v < n; v++) {
      inEnd[v] = offsets[v]! + inCount[v]!;
      offsets[v + 1] = inEnd[v]! + outCount[v]!;
    }
    const edges = new Int32Array(offsets[n]!);
    const inCursor = offsets.slice(0, n);
    const outCursor = inEnd.slice();
    // Ascending edge order within each side; regrouped below.
    for (let k = 0; k < count; k++) {
      edges[inCursor[dst[k]!]++] = k;
      if (src[k] !== dst[k]) edges[outCursor[src[k]!]++] = k;
    }

    let arrayIndexIds: Float64Array | null = null;
    for (let i = 0; i < n; i++) {
      const value = arrayIndexValue(this.ids[i]!);
      if (value >= 0) {
        arrayIndexIds ??= new Float64Array(n).fill(-1);
        arrayIndexIds[i] = value;
      }
    }

    const groupOf = new Int32Array(n);
    const stamp = new Int32Array(n).fill(-1);
    let scratch = new Int32Array(16);
    let pass = 0;
    const regroup = (start: number, end: number, endpoint: Int32Array): void => {
      const len = end - start;
      if (len < 2) return;
      pass++;
      // Group ids in first-occurrence order of the neighbor.
      const groupNeighbor: number[] = [];
      const groupSize: number[] = [];
      for (let p = start; p < end; p++) {
        const u = endpoint[edges[p]!]!;
        if (stamp[u] !== pass) {
          stamp[u] = pass;
          groupOf[u] = groupNeighbor.length;
          groupNeighbor.push(u);
          groupSize.push(0);
        }
        groupSize[groupOf[u]!]!++;
      }
      if (groupNeighbor.length === len && !arrayIndexIds) return; // one edge per neighbor, already ordered
      // Group order: array-index ids ascending first, then first occurrence.
      const order = groupNeighbor.map((_, g) => g);
      if (arrayIndexIds) {
        const ai = arrayIndexIds;
        order.sort((a, b) => {
          const va = ai[groupNeighbor[a]!]!;
          const vb = ai[groupNeighbor[b]!]!;
          if (va >= 0 || vb >= 0) {
            if (va < 0) return 1;
            if (vb < 0) return -1;
            return va - vb;
          }
          return a - b;
        });
      }
      const groupEnd = new Int32Array(groupNeighbor.length);
      let cursor = 0;
      for (const g of order) {
        cursor += groupSize[g]!;
        groupEnd[g] = cursor;
      }
      if (scratch.length < len) scratch = new Int32Array(len);
      // Ascending input, filled from each group's end: newest edge first.
      for (let p = start; p < end; p++) {
        const k = edges[p]!;
        const g = groupOf[endpoint[k]!]!;
        scratch[--groupEnd[g]!] = k;
      }
      edges.set(scratch.subarray(0, len), start);
    };
    for (let v = 0; v < n; v++) {
      regroup(offsets[v]!, inEnd[v]!, src);
      regroup(inEnd[v]!, offsets[v + 1]!, dst);
    }
    this.incidence = { offsets, inEnd, edges };
    return this.incidence;
  }
}
