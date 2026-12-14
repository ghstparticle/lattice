import type { Attributes } from "graphology-types";
import type { ClientGraphStore } from "./graph-store";

/**
 * Typed indexes over resolved wikilinks for Bridges, Reader, Path and Data. Built once per
 * graph generation from the live store's columns, never by copying its buffers or making a
 * second object graph. Notes are store indices throughout.
 */

export interface IndexNodeAttrs extends Attributes {
  title: string;
  folder: string;
  clusterId: number | null;
  pagerank: number | null;
}

/** A note with at least one wikilink across a pair of communities. */
export interface BridgeRow {
  i: number;
  /** Distinct opposite-side neighbors, either direction, in rank order. */
  peers: number[];
}

export interface Bridges {
  rows: [BridgeRow[], BridgeRow[]];
  /** Directed wikilinks left → right and right → left. */
  directed: [number, number];
  /** Distinct note pairs joined by a wikilink in either direction. */
  pairs: number;
}

export interface Routes {
  /** Exact number of shortest directed routes; 0n when none exists. */
  count: bigint;
  /** The route with this rank, from start to end; [] when out of range. */
  at(index: bigint): number[];
}

export interface NeighborStrip {
  count: number;
  home: number;
  /** Home share first, then up to two other communities holding at least 3.5% each. */
  sizes: number[];
  clusters: number[];
}

const MIN_SHARE = 0.035;

/** Distinct, sorted, self-loop-free CSR adjacency for one direction. */
function csr(n: number, from: Int32Array, to: Int32Array, keep: (k: number) => boolean, count: number): { start: Int32Array; adj: Int32Array } {
  const start = new Int32Array(n + 1);
  for (let k = 0; k < count; k++) if (keep(k) && from[k] !== to[k]) start[from[k]! + 1]!++;
  for (let i = 0; i < n; i++) start[i + 1]! += start[i]!;
  const fill = start.slice(0, n);
  const raw = new Int32Array(start[n]!);
  for (let k = 0; k < count; k++) if (keep(k) && from[k] !== to[k]) raw[fill[from[k]!]!++] = to[k]!;
  // Sort and de-duplicate each row in place, then compact.
  const out = new Int32Array(n + 1);
  let w = 0;
  for (let i = 0; i < n; i++) {
    const row = raw.subarray(start[i]!, start[i + 1]!).sort();
    out[i] = w;
    for (let e = 0; e < row.length; e++) if (e === 0 || row[e] !== row[e - 1]) raw[w++] = row[e]!;
  }
  out[n] = w;
  return { start: out, adj: raw.slice(0, w) };
}

export class VaultIndex {
  readonly n: number;
  readonly cluster: Int32Array;
  readonly pagerank: Float64Array;
  /** 1-based PageRank rank across the whole vault (ties: store order). */
  readonly rank: Int32Array;
  readonly byRank: Int32Array;
  /** Distinct wikilink neighbors in either direction. */
  readonly peerCount: Int32Array;
  /** Highest-PageRank note of each community: its short handle. */
  readonly lead = new Map<number, number>();
  /** Members of each community in rank order. */
  readonly members = new Map<number, number[]>();
  private outStart: Int32Array;
  private outAdj: Int32Array;
  private inStart: Int32Array;
  private inAdj: Int32Array;

  constructor(private store: ClientGraphStore<IndexNodeAttrs>) {
    const n = (this.n = store.order);
    this.cluster = new Int32Array(n);
    this.pagerank = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const attrs = store.getNodeAttributes(store.idAt(i));
      this.cluster[i] = attrs.clusterId ?? -1;
      this.pagerank[i] = attrs.pagerank ?? 0;
    }
    this.byRank = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => this.pagerank[b]! - this.pagerank[a]! || a - b);
    this.rank = new Int32Array(n);
    this.byRank.forEach((i, k) => (this.rank[i] = k + 1));
    for (const i of this.byRank) {
      const c = this.cluster[i]!;
      if (!this.lead.has(c)) {
        this.lead.set(c, i);
        this.members.set(c, []);
      }
      this.members.get(c)!.push(i);
    }
    const { src, dst, type, count } = store.edges;
    const wikilink = store.edgeTypeNames.indexOf("wikilink");
    const keep = (k: number) => type[k] === wikilink;
    ({ start: this.outStart, adj: this.outAdj } = csr(n, src, dst, keep, count));
    ({ start: this.inStart, adj: this.inAdj } = csr(n, dst, src, keep, count));
    this.peerCount = new Int32Array(n);
    for (let i = 0; i < n; i++) this.peerCount[i] = this.neighbors(i).length;
  }

  id(i: number): string {
    return this.store.idAt(i);
  }

  indexOf(id: string): number {
    return this.store.indexOf(id);
  }

  title(i: number): string {
    return this.store.getNodeAttribute(this.store.idAt(i), "title");
  }

  folder(i: number): string {
    return this.store.getNodeAttribute(this.store.idAt(i), "folder") ?? "";
  }

  /** Distinct notes this note links to. */
  out(i: number): Int32Array {
    return this.outAdj.subarray(this.outStart[i]!, this.outStart[i + 1]!);
  }

  /** Distinct notes linking here. */
  in(i: number): Int32Array {
    return this.inAdj.subarray(this.inStart[i]!, this.inStart[i + 1]!);
  }

  links(a: number, b: number): boolean {
    const row = this.out(a);
    let lo = 0;
    let hi = row.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (row[mid] === b) return true;
      if (row[mid]! < b) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }

  /** Distinct neighbors in either direction, in store order (merge of two sorted rows). */
  neighbors(i: number): number[] {
    const a = this.out(i);
    const b = this.in(i);
    const result: number[] = [];
    let x = 0;
    let y = 0;
    while (x < a.length || y < b.length) {
      const next = y >= b.length || (x < a.length && a[x]! < b[y]!) ? a[x++]! : b[y++]!;
      if (result[result.length - 1] !== next) result.push(next);
    }
    return result;
  }

  byRankOrder = (a: number, b: number): number => this.rank[a]! - this.rank[b]!;

  /** Notes grouped by community, largest group first (ties: the community lead's rank). */
  groupByCommunity(notes: Iterable<number>): Array<[number, number[]]> {
    const groups = new Map<number, number[]>();
    for (const i of notes) {
      const c = this.cluster[i]!;
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c)!.push(i);
    }
    for (const list of groups.values()) list.sort(this.byRankOrder);
    return [...groups].sort((a, b) => b[1].length - a[1].length || this.rank[this.lead.get(a[0])!]! - this.rank[this.lead.get(b[0])!]!);
  }

  /** The neighbor strip: the home community's share and up to two other large shares. */
  strip(i: number): NeighborStrip {
    // Counts only: the strip never needs the member lists, so nothing is sorted per note.
    const all = this.neighbors(i);
    const home = this.cluster[i]!;
    const counts = new Map<number, number>();
    for (const j of all) counts.set(this.cluster[j]!, (counts.get(this.cluster[j]!) ?? 0) + 1);
    const homeSize = counts.get(home) ?? 0;
    const others = [...counts]
      .filter(([c, size]) => c !== home && size / all.length >= MIN_SHARE)
      .sort((a, b) => b[1] - a[1] || this.rank[this.lead.get(a[0])!]! - this.rank[this.lead.get(b[0])!]!)
      .slice(0, 2);
    return {
      count: all.length,
      home: homeSize,
      sizes: [homeSize, ...others.map(([, size]) => size)],
      clusters: [home, ...others.map(([c]) => c)],
    };
  }

  /** Directed wikilinks between community c and every other community, busiest first. */
  crossings(c: number): Array<[number, number]> {
    const counts = new Map<number, number>();
    const add = (other: number) => {
      if (other !== c && other >= 0) counts.set(other, (counts.get(other) ?? 0) + 1);
    };
    for (const i of this.members.get(c) ?? []) {
      for (const j of this.out(i)) add(this.cluster[j]!);
      for (const j of this.in(i)) add(this.cluster[j]!);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  }

  /** Rows for each side of a crossing: peers first, then rank. */
  bridges(left: number, right: number): Bridges {
    const side = (own: number, other: number): BridgeRow[] =>
      (this.members.get(own) ?? [])
        .map((i) => ({ i, peers: this.neighbors(i).filter((j) => this.cluster[j] === other).sort(this.byRankOrder) }))
        .filter((row) => row.peers.length > 0)
        .sort((a, b) => b.peers.length - a.peers.length || this.rank[a.i]! - this.rank[b.i]!);
    const rows: [BridgeRow[], BridgeRow[]] = [side(left, right), side(right, left)];
    const across = (own: number, other: number) => {
      let total = 0;
      for (const i of this.members.get(own) ?? []) for (const j of this.out(i)) if (this.cluster[j] === other) total++;
      return total;
    };
    const pairs = rows[0].reduce((sum, row) => sum + row.peers.length, 0);
    return { rows, directed: [across(left, right), across(right, left)], pairs };
  }

  /**
   * Directed, unweighted breadth-first search with exact route counts over the
   * shortest-path predecessor graph. Decoding a route walks back from the end, choosing
   * among predecessors in rank order, so any rank decodes without listing the others.
   */
  shortest(start: number, end: number): Routes {
    const depth = new Map<number, number>([[start, 0]]);
    const parents = new Map<number, number[]>();
    const ways = new Map<number, bigint>([[start, 1n]]);
    const queue = [start];
    for (let head = 0; head < queue.length; head++) {
      const a = queue[head]!;
      const step = depth.get(a)! + 1;
      if (depth.has(end) && step > depth.get(end)!) break;
      for (const b of this.out(a)) {
        if (!depth.has(b)) {
          depth.set(b, step);
          parents.set(b, []);
          ways.set(b, 0n);
          queue.push(b);
        }
        if (depth.get(b) === step) {
          parents.get(b)!.push(a);
          ways.set(b, ways.get(b)! + ways.get(a)!);
        }
      }
    }
    for (const list of parents.values()) list.sort(this.byRankOrder);
    const count = start === end ? 1n : (ways.get(end) ?? 0n);
    return {
      count,
      at(index: bigint): number[] {
        if (index < 0n || index >= count) return [];
        const route = [end];
        while (route[0] !== start) {
          for (const p of parents.get(route[0]!)!) {
            const w = ways.get(p)!;
            if (index < w) {
              route.unshift(p);
              break;
            }
            index -= w;
          }
        }
        return route;
      },
    };
  }

  /**
   * A default destination for Path: the best-ranked note at least three directed hops
   * away (else two, else one), so the first route shows a real chain.
   */
  farTarget(start: number): number {
    if (this.n === 0 || start < 0 || start >= this.n) return -1;
    const depth = new Int32Array(this.n).fill(-1);
    depth[start] = 0;
    const queue = [start];
    for (let head = 0; head < queue.length && depth[queue[head]!]! < 3; head++) {
      const a = queue[head]!;
      for (const b of this.out(a)) {
        if (depth[b] === -1) {
          depth[b] = depth[a]! + 1;
          queue.push(b);
        }
      }
    }
    for (const want of [3, 2, 1]) for (const i of this.byRank) if (depth[i] === want) return i;
    return this.byRank[0] === start && this.n > 1 ? this.byRank[1]! : this.byRank[0]!;
  }
}
