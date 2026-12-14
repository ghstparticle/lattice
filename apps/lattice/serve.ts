#!/usr/bin/env bun
/**
 * Local-first server for Lattice.
 *
 * Does:  reads an Obsidian vault from disk, builds a knowledge graph in memory
 *        (edges, PageRank, Louvain communities, connected components, clustering
 *        coefficients), and serves the Lattice UI + JSON API on 127.0.0.1 only.
 *        A persistent snapshot (src/core/cache.ts) makes warm restarts serve within
 *        milliseconds; the vault is revalidated in the background and rebuilt on change.
 *        Extended enrichment (Brandes, eigenvector, HITS) runs on a Bun Worker pool, so
 *        the event loop never blocks.
 *
 * Usage:
 *   bun apps/lattice/serve.ts                          # default ~/vault
 *   bun apps/lattice/serve.ts ~/my-obsidian-vault       # custom vault path
 *   VAULT_PATH=~/my-vault bun apps/lattice/serve.ts    # env var
 *   PORT=3000 bun apps/lattice/serve.ts                # custom port
 *   LATTICE_CACHE_DIR=/path  LATTICE_NO_CACHE=1             # cache location / disable
 */

import { existsSync, realpathSync, renameSync, rmSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { basename, join, relative, resolve } from "path";
import { gzip as gzipCallback } from "zlib";
import { looksBinary, parseVault, readNotePrefix, resolveContainedPath } from "./src/core/parser";
import { buildNumericGraphEdges, type NumericEdgeList } from "./src/core/graph-builder";
import { buildSearchIndex, searchIndex, type SearchIndex } from "./src/core/search";
import { pagerank } from "./src/core/pagerank";
import { louvain } from "./src/core/louvain";
import { connectedComponents } from "./src/core/components";
import { clusteringCoefficient } from "./src/core/clustering";
import { betweenness, betweennessParallel, spectralOffThread, warmPool, type BetweennessResult } from "./src/core/betweenness";
import { eigenvectorCentrality } from "./src/core/eigenvector";
import { hits } from "./src/core/hits";
import { buildDirectedCSRFromArrays, buildUndirectedCSRFromArrays, type NumericGraph } from "./src/core/csr";
import {
  CACHE_FILES,
  CACHE_SCHEMA_VERSION,
  cacheDirFor,
  computeManifestHash,
  readSnapshotFile,
  sameKey,
  writeSnapshotFile,
  type CacheKey,
  type SectionValue,
  type Snapshot,
} from "./src/core/cache";
import type { GraphEdge, VaultNote } from "./src/core/types";
import {
  EDGE_PREFIX,
  EDGE_TYPES,
  type FA3WorkerIncoming,
  type FA3WorkerOutgoing,
  encodeEdgesBin,
  FAST_ROUTES,
  ROUTES,
  type ApiEnrichmentsResponse,
  type ApiExtendedEnrichmentResponse,
  type ApiFrontmatterResponse,
  type ApiGraphColumnarResponse,
  type ApiGraphResponse,
  type ApiHealth,
  type ApiMetaResponse,
  type ApiNode,
  type ApiNoteMetaResponse,
  type ApiSearchResponse,
} from "./src/shared/wire";
import securityHeaders from "./src/shared/security-headers.json";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export function expandTilde(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(homedir(), input.slice(2));
  }
  return input;
}

const RAW_VAULT_PATH = process.argv[2] ?? process.env.VAULT_PATH ?? join(homedir(), "vault");
const VAULT_PATH = resolve(expandTilde(RAW_VAULT_PATH));
const DEFAULT_PORT = 4321;
// Plain HTTP serving private vault contents: bind to IPv4 loopback only so the
// server is never reachable from LAN interfaces. Deliberately not configurable.
const HOSTNAME = "127.0.0.1";

// Static asset roots.
const PUBLIC_ROOT = join(import.meta.dir, "public");
const DIST_ROOT = join(PUBLIC_ROOT, "dist");
const SRC_ROOT = join(import.meta.dir, "src");
const FRONTEND_ROOT = join(SRC_ROOT, "frontend");
/** Everything the browser bundle is built from; a change to any of it forces a rebuild. */
const BUNDLE_INPUTS = [FRONTEND_ROOT, join(SRC_ROOT, "shared"), join(SRC_ROOT, "core"), join(import.meta.dir, "..", "..", "bun.lock")];
const BUNDLE_FILES = ["app.js", "fa3-worker.js"];
const SOURCE_HASH_FILE = ".source-hash";

const SSE_KEEPALIVE_MS = 25_000;
export const MAX_SSE_CONNECTIONS = 32;
/** Longest accepted /api/search query, in UTF-16 code units. */
export const MAX_SEARCH_QUERY = 1024;
const ALLOWED_METHODS = "GET, HEAD";

/** Single definition of the security headers, loaded from src/shared/security-headers.json. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = securityHeaders;

/**
 * Parse PORT strictly: unset → 4321; "0" → OS-assigned (the real port is read back
 * from the server); otherwise an integer in 1024..65535. Privileged ports are
 * refused because browsers omit :80/:443 from Host, which the Host allowlist
 * would then reject.
 */
export function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) throw new Error(`Invalid PORT ${JSON.stringify(raw)}: expected an integer`);
  const port = Number(trimmed);
  if (port !== 0 && (port < 1024 || port > 65535)) {
    throw new Error(`Invalid PORT ${port}: use 0 (any free port) or 1024-65535`);
  }
  return port;
}

export function isAllowedHost(hostHeader: string | null, port: number): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export function isAllowedApiRequest(headers: Headers, port: number): boolean {
  const origin = headers.get("origin");
  if (origin !== null) {
    const normalizedOrigin = origin.trim().toLowerCase();
    if (
      normalizedOrigin !== `http://127.0.0.1:${port}` &&
      normalizedOrigin !== `http://localhost:${port}`
    ) {
      return false;
    }
  }

  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite !== null) {
    const normalizedSite = fetchSite.trim().toLowerCase();
    if (normalizedSite !== "same-origin" && normalizedSite !== "none") {
      return false;
    }
  }

  // fetch() and EventSource send `Sec-Fetch-Dest: empty`. Anything else (an <img>,
  // <script>, iframe or navigation) is not the app talking to its API.
  const fetchDest = headers.get("sec-fetch-dest");
  if (fetchDest !== null && fetchDest.trim().toLowerCase() !== "empty") {
    return false;
  }

  return true;
}

function applySecurityHeaders(response: Response): Response {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    response.headers.set(key, value);
  }
  return response;
}

// ---------------------------------------------------------------------------
// Graph state (built on startup or hydrated from the snapshot cache)
// ---------------------------------------------------------------------------

/** FNV-1a 32-bit hash of a string. */
function hashString(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Mulberry32 PRNG: deterministic floats in [0, 1). */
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

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Deterministic community-clustered initial layout. Communities are ranked by size
 * (ties: smallest member index) and placed on a golden-angle spiral, each as a disk of
 * area proportional to its size; a node sits at a point of its community's disk chosen
 * by hashing its id. Depends only on ids and the community partition, never on scan
 * order, and starts ForceAtlas3 close to its equilibrium (communities already apart).
 */
export function clusteredPositions(ids: readonly string[], communities: ArrayLike<number>): { x: Float64Array; y: Float64Array } {
  const n = ids.length;
  const size = new Map<number, number>();
  const first = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const c = communities[i]!;
    size.set(c, (size.get(c) ?? 0) + 1);
    if (!first.has(c)) first.set(c, i);
  }
  const ranked = [...size.keys()].sort((a, b) => size.get(b)! - size.get(a)! || first.get(a)! - first.get(b)!);
  const UNIT = 6; // layout units per sqrt(node)
  const center = new Map<number, { cx: number; cy: number; r: number }>();
  let before = 0;
  ranked.forEach((c, rank) => {
    const s = size.get(c)!;
    const radius = UNIT * Math.sqrt(before + s / 2) * 1.15;
    const angle = rank * GOLDEN_ANGLE;
    center.set(c, { cx: radius * Math.cos(angle), cy: radius * Math.sin(angle), r: UNIT * Math.sqrt(s) * 0.5 });
    before += s;
  });
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const { cx, cy, r } = center.get(communities[i]!)!;
    const rng = mulberry32(hashString(ids[i]!));
    const rho = r * Math.sqrt(rng());
    const theta = 2 * Math.PI * rng();
    x[i] = cx + rho * Math.cos(theta);
    y[i] = cy + rho * Math.sin(theta);
  }
  return { x, y };
}

const byCountThenKey = <K extends string>(a: [K, number], b: [K, number]): number =>
  b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

const STALE_DAYS = 180;

/** Same formula the client used for its local health panel (app.ts computeGini). */
function computeGini(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  if (total === 0) return 0;
  let weighted = 0;
  for (let index = 0; index < sorted.length; index++) weighted += (index + 1) * sorted[index]!;
  return ((2 * weighted) / (sorted.length * total)) - ((sorted.length + 1) / sorted.length);
}

/**
 * Full-vault health, identical to what the client computed by BFS over its multigraph:
 * orphans have no edge, weak components have at most 3 notes, stale notes were not
 * modified (else created) for over 180 days, Gini is over multigraph degrees.
 */
export function computeHealth(notes: readonly VaultNote[], degrees: Int32Array, componentSizes: ArrayLike<number>, now = Date.now()): ApiHealth {
  let orphanCount = 0;
  let staleCount = 0;
  const degreeList: number[] = new Array(notes.length);
  for (let i = 0; i < notes.length; i++) {
    const degree = degrees[i]!;
    degreeList[i] = degree;
    if (degree === 0) orphanCount++;
    const note = notes[i]!;
    if (now - (note.modified || note.created || now) > STALE_DAYS * 24 * 60 * 60 * 1000) staleCount++;
  }
  let weakComponentCount = 0;
  for (let c = 0; c < componentSizes.length; c++) if (componentSizes[c]! <= 3) weakComponentCount++;
  return { orphanCount, weakComponentCount, staleCount, staleDays: STALE_DAYS, gini: computeGini(degreeList), computedAt: now };
}

/** Wire payload names served from memoized bytes. */
type WireName = "columnar" | "edges" | "frontmatter" | "graph" | "extended";
type Encoding = "zstd" | "gzip";

/** Everything a GraphState needs; notes may load lazily (snapshot hydration). */
interface GraphInit {
  realVaultRoot: string;
  meta: ApiMetaResponse;
  health: ApiHealth;
  edgeList: NumericEdgeList;
  pagerank: Float64Array;
  clusterIds: Int32Array;
  componentIds: Int32Array;
  clustering: Float64Array;
  degrees: Int32Array;
  x: Float64Array;
  y: Float64Array;
  notes: VaultNote[] | (() => VaultNote[]);
  /** Precomputed wire bytes (from a snapshot), keyed `${name}` or `${name}.${encoding}`. */
  wire?: Map<string, Uint8Array>;
  key?: CacheKey | null;
  /** Prebuilt CSRs (from a build or a snapshot); built lazily from `edgeList` when absent. */
  undirected?: NumericGraph;
  wikilinks?: NumericGraph | null;
}

/** NumericGraph over stored CSR arrays; degrees are derived from offsets. */
function csrFromArrays(n: number, directed: boolean, offsets: Int32Array, neighbors: Int32Array, weights: Float64Array): NumericGraph {
  const degrees = new Int32Array(n);
  for (let i = 0; i < n; i++) degrees[i] = offsets[i + 1]! - offsets[i]!;
  return { n, directed, offsets, neighbors, weights, degrees };
}

/** True when a CSR's offsets are monotone over [0, neighbors.length] and every neighbor is a node index. */
function csrInBounds(g: NumericGraph, n: number): boolean {
  const { offsets, neighbors, weights } = g;
  if (g.n !== n || offsets.length !== n + 1 || offsets[0] !== 0 || offsets[n] !== neighbors.length || weights.length !== neighbors.length) return false;
  for (let i = 0; i < n; i++) if (!(offsets[i + 1]! >= offsets[i]!)) return false;
  for (let k = 0; k < neighbors.length; k++) if (!(neighbors[k]! >= 0 && neighbors[k]! < n)) return false;
  return true;
}

const gzipAsync = (data: Uint8Array): Promise<Uint8Array> =>
  new Promise((resolveGzip, rejectGzip) => gzipCallback(data, { level: 6 }, (error, out) => (error ? rejectGzip(error) : resolveGzip(out))));

/**
 * The in-memory graph. Cheap columns (edges, enrichment, meta, health) are always
 * present; notes, ApiNode objects, CSRs, the search index and wire payloads are built on
 * first use and memoized. Compressed wire variants are produced off-thread.
 */
export class GraphState {
  readonly realVaultRoot: string;
  readonly n: number;
  readonly meta: ApiMetaResponse;
  readonly health: ApiHealth;
  readonly edgeList: NumericEdgeList;
  readonly pagerank: Float64Array;
  readonly clusterIds: Int32Array;
  readonly componentIds: Int32Array;
  readonly clustering: Float64Array;
  readonly degrees: Int32Array;
  readonly x: Float64Array;
  readonly y: Float64Array;
  /** Cache key this state matches (null until known). */
  key: CacheKey | null;
  /** Cached exact extended enrichment bytes awaiting a lazy parse (snapshot hydration). */
  private extendedRaw: Uint8Array | null = null;
  private extendedValue: ApiExtendedEnrichmentResponse | null = null;
  extendedApprox: ApiExtendedEnrichmentResponse | null = null;
  extendedInflight: Promise<ApiExtendedEnrichmentResponse> | null = null;
  /** Sampled first answer in flight; resolves null if sampling failed. */
  extendedApproxInflight: Promise<ApiExtendedEnrichmentResponse | null> | null = null;
  /** Converged full-graph layout (Float32 x/y interleaved), when computed or cached. */
  layout: Float32Array | null = null;

  private notesValue: VaultNote[] | null;
  private readonly loadNotes: (() => VaultNote[]) | null;
  private noteIndexValue: Map<string, VaultNote> | null = null;
  private nodesValue: ApiNode[] | null = null;
  private undirectedValue: NumericGraph | null = null;
  private wikilinksValue: NumericGraph | null | undefined = undefined;
  private searchValue: SearchIndex | null = null;
  private readonly wire: Map<string, Uint8Array>;
  private readonly wirePending = new Map<string, Promise<Uint8Array>>();

  constructor(init: GraphInit) {
    this.realVaultRoot = init.realVaultRoot;
    this.n = init.pagerank.length;
    this.meta = init.meta;
    this.health = init.health;
    this.edgeList = init.edgeList;
    this.pagerank = init.pagerank;
    this.clusterIds = init.clusterIds;
    this.componentIds = init.componentIds;
    this.clustering = init.clustering;
    this.degrees = init.degrees;
    this.x = init.x;
    this.y = init.y;
    this.notesValue = typeof init.notes === "function" ? null : init.notes;
    this.loadNotes = typeof init.notes === "function" ? init.notes : null;
    this.wire = init.wire ?? new Map();
    this.key = init.key ?? null;
    this.undirectedValue = init.undirected ?? null;
    this.wikilinksValue = init.wikilinks;
  }

  get notes(): VaultNote[] {
    this.notesValue ??= this.loadNotes!();
    return this.notesValue;
  }

  /** Exact extended enrichment, when computed or loaded from cache. */
  get extended(): ApiExtendedEnrichmentResponse | null {
    if (!this.extendedValue && this.extendedRaw) {
      this.extendedValue = JSON.parse(new TextDecoder().decode(this.extendedRaw)) as ApiExtendedEnrichmentResponse;
    }
    return this.extendedValue;
  }

  set extended(value: ApiExtendedEnrichmentResponse | null) {
    this.extendedValue = value;
    this.extendedRaw = null;
  }

  /** True when exact extended enrichment is available (computed, or cached and not yet parsed). */
  get hasExtended(): boolean {
    return this.extendedValue !== null || this.extendedRaw !== null;
  }

  /** Adopt cached exact extended bytes (raw JSON plus any compressed variants); parsed lazily. */
  adoptExtended(raw: Uint8Array, compressed: Partial<Record<Encoding, Uint8Array>>): void {
    this.extendedValue = null;
    this.extendedRaw = raw;
    this.setRaw("extended", raw);
    for (const [encoding, bytes] of Object.entries(compressed)) this.wire.set(`extended.${encoding}`, bytes);
  }

  /**
   * Bounds-check every index-bearing column (edge endpoints, types and stored CSRs).
   * loadCachedGraph runs it before a cached graph is ever served (one linear pass over
   * typed arrays) and treats a failure as a cache miss.
   */
  validate(): boolean {
    const { count, src, dst, type } = this.edgeList;
    const n = this.n;
    for (let k = 0; k < count; k++) {
      if (!(src[k]! >= 0 && src[k]! < n && dst[k]! >= 0 && dst[k]! < n && type[k]! < EDGE_TYPES.length)) return false;
    }
    if (this.undirectedValue && !csrInBounds(this.undirectedValue, n)) return false;
    if (this.wikilinksValue && !csrInBounds(this.wikilinksValue, n)) return false;
    return true;
  }

  get noteIndex(): Map<string, VaultNote> {
    this.noteIndexValue ??= new Map(this.notes.map((note) => [note.id, note]));
    return this.noteIndexValue;
  }

  get searchIndex(): SearchIndex {
    this.searchValue ??= buildSearchIndex(this.notes);
    return this.searchValue;
  }

  /** Deduplicated undirected CSR over all edge types, shared by every kernel. */
  get undirected(): NumericGraph {
    this.undirectedValue ??= buildUndirectedCSRFromArrays(this.n, this.edgeList);
    return this.undirectedValue;
  }

  /** Directed CSR over wikilinks only, or null when the vault has none. */
  get wikilinks(): NumericGraph | null {
    if (this.wikilinksValue === undefined) {
      const { type, count } = this.edgeList;
      let any = false;
      for (let k = 0; k < count && !any; k++) any = type[k] === 0;
      this.wikilinksValue = any ? buildDirectedCSRFromArrays(this.n, this.edgeList, undefined, (k) => type[k] === 0) : null;
    }
    return this.wikilinksValue;
  }

  get nodes(): ApiNode[] {
    this.nodesValue ??= this.notes.map((note, i) => {
      const nodeType = nodeTypeOf(note);
      return {
        id: note.id,
        title: note.title,
        folder: note.folder,
        type: nodeType,
        nodeType,
        tags: tagsOf(note),
        wordCount: note.wordCount,
        created: note.created,
        modified: note.modified,
        x: this.x[i]!,
        y: this.y[i]!,
        frontmatter: note.frontmatter,
        clusterId: this.clusterIds[i]!,
        componentId: this.componentIds[i]!,
        pagerank: this.pagerank[i]!,
        clusteringCoeff: this.clustering[i]!,
      };
    });
    return this.nodesValue;
  }

  /** Legacy string-keyed edges (`/api/graph`), built on demand and not retained. */
  edges(): GraphEdge[] {
    const { count, src, dst, type, weight } = this.edgeList;
    const notes = this.notes;
    const out: GraphEdge[] = new Array(count);
    for (let k = 0; k < count; k++) {
      const t = EDGE_TYPES[type[k]!]!;
      const source = notes[src[k]!]!.id;
      const target = notes[dst[k]!]!.id;
      out[k] = { id: `${EDGE_PREFIX[t]}:${source}|${target}`, source, target, type: t, weight: weight[k]! };
    }
    return out;
  }

  /** Uncompressed payload bytes. `graph` is not memoized (it can be 100+ MB). */
  raw(name: WireName): Uint8Array {
    const cached = this.wire.get(name);
    if (cached) return cached;
    const bytes = this.buildRaw(name);
    if (name !== "graph") this.wire.set(name, bytes);
    return bytes;
  }

  /** Compressed payload, memoized; compression runs off the event loop. */
  encoded(name: WireName, encoding: Encoding): Promise<Uint8Array> {
    const key = `${name}.${encoding}`;
    const cached = this.wire.get(key);
    if (cached) return Promise.resolve(cached);
    let pending = this.wirePending.get(key);
    if (!pending) {
      const raw = this.raw(name);
      pending = (encoding === "zstd" ? Bun.zstdCompress(raw, { level: 3 }) : gzipAsync(raw)).then((out) => {
        const bytes = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        this.wire.set(key, bytes);
        return bytes;
      }).finally(() => {
        // Settled either way: a failed compression is retried on the next request.
        this.wirePending.delete(key);
      });
      this.wirePending.set(key, pending);
    }
    return pending;
  }

  /** Set (or replace) a wire payload, dropping stale compressed variants. */
  setRaw(name: WireName, bytes: Uint8Array): void {
    this.wire.set(name, bytes);
    this.wire.delete(`${name}.zstd`);
    this.wire.delete(`${name}.gzip`);
  }

  /** Wire bytes worth persisting (raw + any compressed variants already made). */
  persistableWire(): Record<string, Uint8Array> {
    const out: Record<string, Uint8Array> = {};
    for (const name of ["columnar", "edges"] as const) {
      out[`wire.${name}`] = this.raw(name);
      for (const encoding of ["zstd", "gzip"] as const) {
        const bytes = this.wire.get(`${name}.${encoding}`);
        if (bytes) out[`wire.${name}.${encoding}`] = bytes;
      }
    }
    return out;
  }

  private buildRaw(name: WireName): Uint8Array {
    const encoder = new TextEncoder();
    switch (name) {
      case "columnar":
        return encoder.encode(JSON.stringify(this.columnar()));
      case "edges": {
        const { count, src, dst, weight, type } = this.edgeList;
        return encodeEdgesBin(count, src, dst, weight, type);
      }
      case "frontmatter":
        return encoder.encode(JSON.stringify({ frontmatters: this.notes.map((note) => note.frontmatter) } satisfies ApiFrontmatterResponse));
      case "graph":
        return encoder.encode(JSON.stringify(toApiGraph(this)));
      case "extended":
        if (!this.extended) throw new Error("extended enrichment not computed");
        return encoder.encode(JSON.stringify(this.extended));
    }
  }

  columnar(): ApiGraphColumnarResponse {
    const notes = this.notes;
    return {
      format: "columnar-v1",
      nodeCount: this.n,
      edgeCount: this.edgeList.count,
      ids: notes.map((note) => note.id),
      titles: notes.map((note) => note.title),
      folders: notes.map((note) => note.folder),
      nodeTypes: notes.map(nodeTypeOf),
      tags: notes.map(tagsOf),
      wordCounts: notes.map((note) => note.wordCount),
      created: notes.map((note) => note.created),
      modified: notes.map((note) => note.modified),
      x: Array.from(this.x),
      y: Array.from(this.y),
      clusterIds: Array.from(this.clusterIds),
      componentIds: Array.from(this.componentIds),
      pageranks: Array.from(this.pagerank),
      clusteringCoeffs: Array.from(this.clustering),
      degrees: Array.from(this.degrees),
      edgeTypes: [...EDGE_TYPES],
      health: this.health,
    };
  }
}


function nodeTypeOf(note: VaultNote): string | null {
  const rawType = note.frontmatter.type;
  return typeof rawType === "string" && rawType.trim() ? rawType.trim() : null;
}

function tagsOf(note: VaultNote): string[] {
  return Array.isArray(note.frontmatter.tags) ? note.frontmatter.tags.map(String) : [];
}

/** Parse a vault and compute every startup metric. Pure apart from reading the vault. */
export async function buildGraphState(
  vaultPath: string,
  log: (message: string) => void = () => {},
): Promise<GraphState> {
  const startMs = Date.now();
  const realVaultRoot = realpathSync(vaultPath);
  log(`Parsing vault: ${realVaultRoot}`);
  const notes = await parseVault(realVaultRoot);
  log(`  ${notes.length} notes parsed in ${Date.now() - startMs}ms`);

  const n = notes.length;
  const edgeList = buildNumericGraphEdges(notes);
  log(`  ${edgeList.count} edges built`);
  const undirected = buildUndirectedCSRFromArrays(n, edgeList);

  log("  Computing PageRank, Louvain, components, clustering...");
  const pr = pagerank(n, undirected);
  const lv = louvain(n, undirected);
  const cc = connectedComponents(n, undirected);
  const cl = clusteringCoefficient(n, undirected);
  log(`  ${lv.communityCount} communities (modularity ${lv.modularity.toFixed(3)})`);

  const degrees = new Int32Array(n);
  for (let k = 0; k < edgeList.count; k++) {
    degrees[edgeList.src[k]!]!++;
    degrees[edgeList.dst[k]!]!++;
  }
  const { x, y } = clusteredPositions(notes.map((note) => note.id), lv.communities);

  const tagCounts = new Map<string, number>();
  const folderCounts = new Map<string, number>();
  const edgeTypeSeen = new Set<number>();
  for (let k = 0; k < edgeList.count; k++) edgeTypeSeen.add(edgeList.type[k]!);
  for (const note of notes) {
    for (const t of tagsOf(note)) tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    if (note.folder) folderCounts.set(note.folder, (folderCounts.get(note.folder) ?? 0) + 1);
  }

  const now = Date.now();
  const meta: ApiMetaResponse = {
    vaultName: basename(realVaultRoot),
    nodeCount: n,
    edgeCount: edgeList.count,
    // First-seen order in the edge list, as before (edges are sorted by type).
    edgeTypes: [...edgeTypeSeen].map((code) => EDGE_TYPES[code]!),
    topTags: [...tagCounts.entries()].sort(byCountThenKey).slice(0, 20).map(([tag, count]) => ({ tag, count })),
    topFolders: [...folderCounts.entries()].sort(byCountThenKey).slice(0, 20)
      .map(([folder, count]) => ({ folder, count })),
    lastReload: now,
    enrichmentVersion: 1,
    lastEnrichmentAt: now,
    enrichmentCommunityCount: lv.communityCount,
    wireFormats: ["columnar-v1"],
  };

  const state = new GraphState({
    realVaultRoot,
    meta,
    health: computeHealth(notes, degrees, cc.sizes, now),
    edgeList,
    pagerank: pr,
    clusterIds: lv.communities,
    componentIds: cc.components,
    clustering: cl.coefficients,
    degrees,
    x,
    y,
    notes,
    undirected,
  });
  log(`  Graph ready: ${n} nodes, ${edgeList.count} edges in ${((Date.now() - startMs) / 1000).toFixed(1)}s`);
  return state;
}

export function toApiGraph(state: GraphState): ApiGraphResponse {
  return {
    nodes: state.nodes,
    edges: state.edges().map((e) => ({ source: e.source, target: e.target, type: e.type, weight: e.weight })),
  };
}

// ---------------------------------------------------------------------------
// Snapshot (de)serialization
// ---------------------------------------------------------------------------

/** Every section a graph snapshot holds; wire bytes ride along so a warm start serves them as-is. */
function csrSections(prefix: string, g: NumericGraph): Record<string, SectionValue> {
  return { [`${prefix}.offsets`]: g.offsets, [`${prefix}.neighbors`]: g.neighbors, [`${prefix}.weights`]: g.weights };
}

/** Stored CSR, or null when absent; `undefined` when its sections are present but malformed. */
function csrFromSnapshot(snapshot: Snapshot, prefix: string, n: number, directed: boolean): NumericGraph | null | undefined {
  if (!snapshot.section(`${prefix}.offsets`)) return null;
  const offsets = snapshot.i32(`${prefix}.offsets`);
  const neighbors = snapshot.i32(`${prefix}.neighbors`);
  const weights = snapshot.f64(`${prefix}.weights`);
  if (!offsets || !neighbors || !weights || offsets.length !== n + 1 || weights.length !== neighbors.length) return undefined;
  return csrFromArrays(n, directed, offsets, neighbors, weights);
}

export function graphSnapshotSections(state: GraphState, notesJson = JSON.stringify(state.notes)): Record<string, SectionValue> {
  const { edgeList } = state;
  return {
    meta: JSON.stringify(state.meta),
    health: JSON.stringify(state.health),
    notes: notesJson,
    "edges.src": edgeList.src,
    "edges.dst": edgeList.dst,
    "edges.weight": edgeList.weight,
    "edges.type": edgeList.type,
    pagerank: state.pagerank,
    clusterIds: state.clusterIds,
    componentIds: state.componentIds,
    clustering: state.clustering,
    degrees: state.degrees,
    x: state.x,
    y: state.y,
    ...csrSections("csr.undirected", state.undirected),
    ...(state.wikilinks ? csrSections("csr.wikilinks", state.wikilinks) : {}),
    ...state.persistableWire(),
  };
}

/**
 * Rebuild a GraphState from a snapshot without parsing the notes JSON: typed arrays are
 * zero-copy views, wire payloads are served as stored, and notes parse on first use.
 * Returns null when any required section is missing or inconsistent.
 */
export function hydrateGraphState(snapshot: Snapshot): GraphState | null {
  try {
    const meta = snapshot.json<ApiMetaResponse>("meta");
    const health = snapshot.json<ApiHealth>("health");
    const src = snapshot.i32("edges.src");
    const dst = snapshot.i32("edges.dst");
    const weight = snapshot.f64("edges.weight");
    const type = snapshot.section("edges.type");
    const pr = snapshot.f64("pagerank");
    const clusterIds = snapshot.i32("clusterIds");
    const componentIds = snapshot.i32("componentIds");
    const clustering = snapshot.f64("clustering");
    const degrees = snapshot.i32("degrees");
    const x = snapshot.f64("x");
    const y = snapshot.f64("y");
    if (!meta || !health || !src || !dst || !weight || !type || !pr || !clusterIds || !componentIds ||
      !clustering || !degrees || !x || !y || !snapshot.section("notes")) return null;
    const n = pr.length;
    const m = src.length;
    if (meta.nodeCount !== n || meta.edgeCount !== m || dst.length !== m || weight.length !== m || type.length !== m ||
      [clusterIds, componentIds, clustering, degrees, x, y].some((a) => a.length !== n)) return null;
    // Bounds of stored CSRs are checked by GraphState.validate() in loadCachedGraph.
    const undirected = csrFromSnapshot(snapshot, "csr.undirected", n, false);
    const wikilinks = csrFromSnapshot(snapshot, "csr.wikilinks", n, true);
    if (undirected === undefined || wikilinks === undefined) return null;
    const wire = new Map<string, Uint8Array>();
    for (const name of Object.keys(snapshot.header.sections)) {
      if (name.startsWith("wire.")) wire.set(name.slice(5), snapshot.section(name)!);
    }
    return new GraphState({
      realVaultRoot: snapshot.header.key.realVaultRoot,
      meta,
      health,
      edgeList: { count: m, src, dst, weight, type },
      pagerank: pr,
      clusterIds,
      componentIds,
      clustering,
      degrees,
      x,
      y,
      notes: () => {
        const notes = snapshot.json<VaultNote[]>("notes");
        if (!notes || notes.length !== n) throw new Error("graph snapshot notes are inconsistent");
        return notes;
      },
      wire,
      key: snapshot.header.key,
      ...(undirected ? { undirected } : {}),
      // A snapshot with an undirected CSR but no wikilinks CSR means the vault has no wikilinks.
      ...(undirected ? { wikilinks } : {}),
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Extended enrichment
// ---------------------------------------------------------------------------

function computeSpectral(n: number, undirected: NumericGraph, wikilinks: NumericGraph | null) {
  const ev = eigenvectorCentrality(n, undirected);
  const ht = hits(n, wikilinks ?? undirected);
  return { eigenvector: ev, hubs: ht.hubs, authorities: ht.authorities };
}

function extendedResponse(
  bt: BetweennessResult,
  spectral: { eigenvector: Float64Array; hubs: Float64Array; authorities: Float64Array },
): ApiExtendedEnrichmentResponse {
  return {
    betweenness: Array.from(bt.betweenness),
    closeness: Array.from(bt.closeness),
    eigenvector: Array.from(spectral.eigenvector),
    hubs: Array.from(spectral.hubs),
    authorities: Array.from(spectral.authorities),
    diameter: bt.diameter,
    radius: bt.radius,
    avgPathLength: bt.avgPathLength,
  };
}

/**
 * Betweenness/closeness and eigenvector run on the shared undirected CSR. HITS runs
 * on directed wikilinks (falling back to the undirected graph when there are none),
 * so hubs and authorities reflect link direction instead of repeating eigenvector.
 * Synchronous, single-threaded reference path; the server uses
 * `computeExtendedEnrichmentAsync`.
 */
export function computeExtendedEnrichment(state: GraphState): ApiExtendedEnrichmentResponse {
  const n = state.n;
  return extendedResponse(betweenness(n, state.undirected), computeSpectral(n, state.undirected, state.wikilinks));
}

/** Vaults at least this large get a pivot-sampled first answer while exact Brandes runs. */
export const PROGRESSIVE_MIN_NODES = 2000;

/**
 * Pivot count for the sampled first answer, sized to finish in roughly 200 ms: Brandes
 * cost per source is proportional to the arc count, so k shrinks as the graph grows.
 */
export function sampleSize(arcs: number): number {
  return Math.max(64, Math.min(512, Math.floor(8e8 / Math.max(1, arcs))));
}

/**
 * Off-thread extended enrichment: exact Brandes on the worker pool (same values as
 * `computeExtendedEnrichment` within 1e-12) or, with `sample`, a pivot-sampled estimate
 * marked `approximate`. Eigenvector and HITS run concurrently on one worker and are
 * always exact.
 */
export async function computeExtendedEnrichmentAsync(
  state: GraphState,
  opts: { sample?: boolean } = {},
): Promise<ApiExtendedEnrichmentResponse> {
  const n = state.n;
  const undirected = state.undirected;
  const k = opts.sample ? sampleSize(undirected.neighbors.length) : n;
  const [bt, spectral] = await Promise.all([
    betweennessParallel(n, undirected, k < n ? { sample: { k } } : {}),
    spectralOffThread(n, undirected, state.wikilinks, computeSpectral),
  ]);
  const response = extendedResponse(bt, spectral);
  if (bt.approximate) {
    response.approximate = true;
    response.sampledSources = bt.sources;
  }
  return response;
}

let graphState: GraphState | null = null;
let activePort = 0;
let activeSseConnections = 0;

// ---------------------------------------------------------------------------
// Frontend bundle: rebuild whenever its sources changed (stamped content hash)
// ---------------------------------------------------------------------------

/** SHA-256 over every file (path + bytes) under the given files/directories. */
export async function computeSourceHash(inputs: readonly string[]): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const input of inputs) {
    if (!existsSync(input)) continue;
    const files: string[] = [];
    if (await Bun.file(input).exists()) {
      files.push(input);
    } else {
      for await (const rel of new Bun.Glob("**/*").scan({ cwd: input, onlyFiles: true, dot: false })) {
        files.push(join(input, rel));
      }
    }
    files.sort();
    for (const file of files) {
      hasher.update(`${relative(import.meta.dir, file)}\0`);
      hasher.update(await Bun.file(file).bytes());
      hasher.update("\0");
    }
  }
  return hasher.digest("hex");
}

/** True when every bundle file exists and the stamp matches `sourceHash`. */
export async function isBundleFresh(distDir: string, sourceHash: string): Promise<boolean> {
  if (!BUNDLE_FILES.every((f) => existsSync(join(distDir, f)))) return false;
  const stamp = await readFile(join(distDir, SOURCE_HASH_FILE), "utf8").catch(() => "");
  return stamp.trim() === sourceHash;
}

async function ensureFrontendBundle(): Promise<void> {
  const sourceHash = await computeSourceHash(BUNDLE_INPUTS);
  if (await isBundleFresh(DIST_ROOT, sourceHash)) return;

  console.log("Building frontend bundle (sources changed or bundle missing)...");
  // Build beside dist and rename each file into place, so a reader never sees a
  // half-written bundle (requests for /dist/* also wait for bundleReady).
  const staging = join(DIST_ROOT, `.build-${process.pid}-${Date.now()}`);
  const result = await Bun.build({
    entrypoints: [
      join(FRONTEND_ROOT, "app.ts"),
      join(SRC_ROOT, "core", "fa3-worker.ts"),
    ],
    outdir: staging,
    // Entry points live in different folders; keep the outputs flat (dist/app.js, dist/fa3-worker.js).
    naming: "[name].[ext]",
    target: "browser",
    minify: true,
  });
  try {
    if (!result.success) {
      for (const log of result.logs) console.error(log);
      throw new Error("Frontend bundle build failed");
    }
    for (const file of BUNDLE_FILES) renameSync(join(staging, file), join(DIST_ROOT, file));
    await writeFile(join(DIST_ROOT, SOURCE_HASH_FILE), `${sourceHash}\n`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

let cachedIndexHtml = "";
/** Settles when public/dist holds a bundle built from the current sources. */
let bundleReady: Promise<void> = Promise.resolve();

/** Same-origin font routes (path → file in src/frontend/fonts). Licenses sit beside them. */
export const FONT_FILES: ReadonlyMap<string, string> = new Map([
  ["/fonts/recursive.woff2", "recursive.woff2"],
  ["/fonts/geist.woff2", "geist.woff2"],
]);

async function loadIndexHtml(): Promise<void> {
  cachedIndexHtml = await Bun.file(join(FRONTEND_ROOT, "index.html")).text();
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

async function handleRequest(req: Request): Promise<Response> {
  if (!isAllowedHost(req.headers.get("host"), activePort)) {
    return new Response("Forbidden", { status: 403 });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: ALLOWED_METHODS } });
  }

  const url = new URL(req.url);

  if (url.pathname.startsWith("/api/")) {
    if (!isAllowedApiRequest(req.headers, activePort)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!graphState) {
      return new Response("Graph is still loading", { status: 503, headers: { "Retry-After": "1" } });
    }
    return handleApi(req, url, graphState);
  }

  // --- Static assets ---

  if (url.pathname === "/" || url.pathname === "/index.html") {
    return new Response(cachedIndexHtml, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (url.pathname === "/style.css") {
    const file = Bun.file(join(FRONTEND_ROOT, "style.css"));
    return new Response(file, {
      headers: { "Content-Type": "text/css; charset=utf-8" },
    });
  }

  // Self-hosted fonts: an explicit allowlist, never a directory lookup.
  const font = FONT_FILES.get(url.pathname);
  if (font) {
    return new Response(Bun.file(join(FRONTEND_ROOT, "fonts", font)), {
      headers: { "Content-Type": "font/woff2" },
    });
  }

  if (url.pathname === "/dist/app.js") {
    await bundleReady;
    const file = Bun.file(join(PUBLIC_ROOT, "dist", "app.js"));
    return new Response(file, {
      headers: { "Content-Type": "application/javascript; charset=utf-8" },
    });
  }

  if (url.pathname === "/dist/fa3-worker.js") {
    await bundleReady;
    const file = Bun.file(join(PUBLIC_ROOT, "dist", "fa3-worker.js"));
    return new Response(file, {
      headers: { "Content-Type": "application/javascript; charset=utf-8" },
    });
  }

  // Browsers ask for /favicon.ico on every page load; Lattice has none, and a 404 would
  // show up as a failed request in the page.
  if (url.pathname === "/favicon.ico") {
    return new Response(null, { status: 204 });
  }

  // Source map requests — 204 no-content
  if (url.pathname.endsWith(".js.map")) {
    return new Response(null, { status: 204 });
  }

  return new Response("not found", { status: 404 });
}

/**
 * The server's fetch handler: every response, including the 500 for an unexpected
 * exception, carries the security headers.
 */
export async function safeFetch(req: Request, handler: (req: Request) => Promise<Response> = handleRequest): Promise<Response> {
  try {
    return applySecurityHeaders(await handler(req));
  } catch (error) {
    console.error("Request failed:", error);
    return applySecurityHeaders(new Response("Internal Server Error", { status: 500 }));
  }
}

/** Preferred response encoding allowed by `Accept-Encoding` (zstd, then gzip), or null. */
export function negotiateEncoding(acceptEncoding: string | null): Encoding | null {
  if (!acceptEncoding) return null;
  const allowed = new Set<string>();
  for (const part of acceptEncoding.toLowerCase().split(",")) {
    const [token, ...params] = part.trim().split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    if (q !== undefined && Number(q.slice(2)) === 0) continue;
    if (token) allowed.add(token.trim());
  }
  if (allowed.has("zstd")) return "zstd";
  if (allowed.has("gzip")) return "gzip";
  return null;
}

/** Serve a memoized payload, compressed when the client accepts it. */
async function sendWire(req: Request, state: GraphState, name: WireName, contentType: string): Promise<Response> {
  const encoding = negotiateEncoding(req.headers.get("accept-encoding"));
  const headers: Record<string, string> = { "Content-Type": contentType, Vary: "Accept-Encoding" };
  if (encoding) {
    headers["Content-Encoding"] = encoding;
    return new Response(asBody(await state.encoded(name, encoding)), { headers });
  }
  return new Response(asBody(state.raw(name)), { headers });
}

/** Response bodies here are never SharedArrayBuffer-backed; narrow the buffer type for BodyInit. */
function asBody(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes as Uint8Array<ArrayBuffer>;
}

const JSON_TYPE = "application/json; charset=utf-8";

async function handleApi(req: Request, url: URL, state: GraphState): Promise<Response> {
  switch (url.pathname) {
    case ROUTES.graph:
      // 100+ MB on large vaults: compress when accepted (memoized), else serialize per request.
      if (negotiateEncoding(req.headers.get("accept-encoding"))) return sendWire(req, state, "graph", JSON_TYPE);
      return Response.json(toApiGraph(state));

    case FAST_ROUTES.graphColumnar:
      return sendWire(req, state, "columnar", JSON_TYPE);

    case FAST_ROUTES.edgesBin:
      return sendWire(req, state, "edges", "application/octet-stream");

    case FAST_ROUTES.frontmatter:
      return sendWire(req, state, "frontmatter", JSON_TYPE);

    case FAST_ROUTES.noteMeta: {
      const id = url.searchParams.get("path") ?? "";
      if (!id) return new Response("missing ?path", { status: 400 });
      const note = state.noteIndex.get(id);
      if (!note) return new Response("not found", { status: 404 });
      return Response.json({ id: note.id, frontmatter: note.frontmatter } satisfies ApiNoteMetaResponse);
    }

    case FAST_ROUTES.layout:
      if (!state.layout) {
        startLayout(state);
        return new Response(null, { status: 204, headers: { "Retry-After": "2" } });
      }
      return new Response(asBody(new Uint8Array(state.layout.buffer, state.layout.byteOffset, state.layout.byteLength)), {
        headers: { "Content-Type": "application/octet-stream" },
      });

    case ROUTES.meta:
      return Response.json(state.meta);

    case ROUTES.search: {
      const q = url.searchParams.get("q") ?? "";
      if (q.length > MAX_SEARCH_QUERY) return new Response("Search query too long", { status: 400 });
      const results = q ? searchIndex(state.searchIndex, q) : [];
      return Response.json({ results, totalCount: results.length } satisfies ApiSearchResponse);
    }

    case ROUTES.note:
      return handleNote(url, state);

    case ROUTES.enrichments:
      return Response.json({
        version: state.meta.enrichmentVersion,
        communityCount: state.meta.enrichmentCommunityCount,
        lastRunAt: state.meta.lastEnrichmentAt,
      } satisfies ApiEnrichmentsResponse);

    case ROUTES.extendedEnrichment:
      return handleExtended(req, url, state);

    case ROUTES.events:
      return handleEvents(req);

    default:
      return new Response("not found", { status: 404 });
  }
}

/**
 * Exact extended enrichment, computed once per graph on the worker pool (one in-flight
 * promise shared by concurrent requests) and persisted to the cache. On vaults of at
 * least PROGRESSIVE_MIN_NODES notes, a request that arrives before the exact result is
 * ready gets the pivot-sampled estimate (`approximate: true`) instead of waiting;
 * `?exact=1` always waits for the exact result.
 */
async function handleExtended(req: Request, url: URL, state: GraphState): Promise<Response> {
  if (!state.hasExtended) {
    const wantsExact = url.searchParams.get("exact") === "1" || state.n < PROGRESSIVE_MIN_NODES;
    // Workers run jobs in order, so the sampled job is queued before the exact one:
    // otherwise it would wait behind the full Brandes run on every worker.
    if (!wantsExact && !state.extendedInflight) {
      // A failed sample is not an error for the client: it just waits for exact.
      state.extendedApproxInflight ??= computeExtendedEnrichmentAsync(state, { sample: true })
        .then((value) => (state.extendedApprox = value), () => null);
    }
    const exact = ensureExactExtended(state);
    if (wantsExact || !state.extendedApproxInflight) {
      await exact;
    } else {
      const approx = await Promise.race([exact, state.extendedApproxInflight]);
      if (!state.hasExtended && approx) return Response.json(approx);
      await exact;
    }
  }
  return sendWire(req, state, "extended", JSON_TYPE);
}

function ensureExactExtended(state: GraphState): Promise<ApiExtendedEnrichmentResponse> {
  state.extendedInflight ??= computeExtendedEnrichmentAsync(state).then((result) => {
    state.extended = result;
    state.setRaw("extended", new TextEncoder().encode(JSON.stringify(result)));
    if (graphState === state) {
      broadcast("extended-ready", "{}");
      void persistExtended(state);
    }
    return result;
  }, (error: unknown) => {
    state.extendedInflight = null;
    throw error;
  });
  return state.extendedInflight;
}

async function handleNote(url: URL, state: GraphState): Promise<Response> {
  const notePath = url.searchParams.get("path") ?? "";
  if (!notePath) return new Response("missing ?path", { status: 400 });
  const note = state.noteIndex.get(notePath);
  if (!note) return new Response("not found", { status: 404 });
  // Containment is re-checked on every request (not cached), so a symlink swapped after
  // startup cannot escape the vault.
  const containedPath = resolveContainedPath(state.realVaultRoot, note.path);
  if (!containedPath) return new Response("Forbidden", { status: 403 });
  try {
    const prefix = await readNotePrefix(containedPath);
    if (looksBinary(prefix.bytes)) return new Response("binary file", { status: 415 });
    const headers: Record<string, string> = { "Content-Type": "text/markdown; charset=utf-8" };
    if (prefix.truncated) headers["X-Truncated"] = "1";
    return new Response(prefix.bytes, { headers });
  } catch {
    return new Response("file read error", { status: 500 });
  }
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
};

/** Open /api/events streams, each with the cleanup that frees its connection slot. */
const sseClients = new Map<ReadableStreamDefaultController<Uint8Array>, () => void>();

/** Send a named event to every open /api/events stream. */
function broadcast(event: string, data: string): void {
  const chunk = new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`);
  for (const [controller, cleanup] of sseClients) {
    try {
      controller.enqueue(chunk);
    } catch {
      cleanup(); // a dead stream frees its slot now, not at the next keepalive
    }
  }
}

function handleEvents(req: Request): Response {
  if (req.method === "HEAD") return new Response(null, { headers: SSE_HEADERS });
  if (activeSseConnections >= MAX_SSE_CONNECTIONS) {
    return new Response("Too many event streams", { status: 429, headers: { "Retry-After": "5" } });
  }
  activeSseConnections++;

  const encoder = new TextEncoder();
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let released = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const cleanup = () => {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (streamController) sseClients.delete(streamController);
    if (!released) {
      released = true;
      activeSseConnections--;
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      sseClients.set(controller, cleanup);
      controller.enqueue(encoder.encode(": connected\n\n"));
      keepaliveTimer = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          cleanup();
        }
      }, SSE_KEEPALIVE_MS);
      req.signal.addEventListener(
        "abort",
        () => {
          cleanup();
          try {
            controller.close();
          } catch {
            // stream already closed
          }
        },
        { once: true },
      );
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

// ---------------------------------------------------------------------------
// Persistent cache wiring
// ---------------------------------------------------------------------------

const CORE_ROOT = join(SRC_ROOT, "core");
let cacheDir: string | null = null;
let codeHashPromise: Promise<string> | null = null;

/** Hash of the code whose output the cache stores; any edit invalidates snapshots. */
function codeHash(): Promise<string> {
  codeHashPromise ??= computeSourceHash([join(import.meta.dir, "serve.ts"), CORE_ROOT, join(SRC_ROOT, "shared")])
    .then((hash) => `${CACHE_SCHEMA_VERSION}:${hash}`);
  return codeHashPromise;
}

/**
 * JSON.stringify(notes) in slices, yielding to the event loop between them so a large
 * vault's snapshot write never stalls /api/meta or /api/search. Output is byte-identical
 * to JSON.stringify(notes).
 */
async function notesJsonYielding(notes: readonly VaultNote[], slice = 1000): Promise<string> {
  const parts: string[] = [];
  for (let i = 0; i < notes.length; i += slice) {
    const chunk = JSON.stringify(notes.slice(i, i + slice));
    parts.push(chunk.slice(1, -1));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return `[${parts.filter((part) => part.length > 0).join(",")}]`;
}

async function persistGraph(state: GraphState, key: CacheKey): Promise<void> {
  if (!cacheDir) return;
  // Compress the wire payloads first so warm starts serve them without recompressing.
  await Promise.all((["columnar", "edges"] as const).flatMap((name) => [state.encoded(name, "zstd"), state.encoded(name, "gzip")]));
  const error = await writeSnapshotFile(join(cacheDir, CACHE_FILES.graph), key, graphSnapshotSections(state, await notesJsonYielding(state.notes)));
  if (error) console.warn(`Cache write skipped: ${error.message}`);
}

async function persistExtended(state: GraphState): Promise<void> {
  if (!cacheDir || !state.key || !state.hasExtended) return;
  const raw = state.raw("extended");
  const [zstd, gzip] = await Promise.all([state.encoded("extended", "zstd"), state.encoded("extended", "gzip")]);
  await writeSnapshotFile(join(cacheDir, CACHE_FILES.extended), state.key, {
    "wire.extended": raw,
    "wire.extended.zstd": zstd,
    "wire.extended.gzip": gzip,
  });
}

async function persistLayout(state: GraphState): Promise<void> {
  if (!cacheDir || !state.key || !state.layout) return;
  await writeSnapshotFile(join(cacheDir, CACHE_FILES.layout), state.key, { layout: state.layout });
}

/** Attach cached extended enrichment and layout that were computed for this exact snapshot key. */
function attachCachedExtras(state: GraphState, dir: string): void {
  if (!state.key) return;
  const extended = readSnapshotFile(join(dir, CACHE_FILES.extended));
  if (extended && sameKey(extended.header.key, state.key)) {
    const raw = extended.section("wire.extended");
    const zstd = extended.section("wire.extended.zstd");
    const gzip = extended.section("wire.extended.gzip");
    if (raw) state.adoptExtended(raw, { ...(zstd ? { zstd } : {}), ...(gzip ? { gzip } : {}) });
  }
  const layout = readSnapshotFile(join(dir, CACHE_FILES.layout));
  const positions = layout && sameKey(layout.header.key, state.key) ? layout.f32("layout") : null;
  if (positions && positions.length === state.n * 2) state.layout = positions;
}

/**
 * Hydrate from the vault's graph snapshot if it was built for this vault and schema.
 * `dir` defaults to the cache dir the environment selects (see `cacheDirFor`), the same
 * one `startServer` uses; null means caching is off.
 */
export function loadCachedGraph(realVaultRoot: string, dir: string | null = cacheDirFor(realVaultRoot)): GraphState | null {
  if (!dir) return null;
  const snapshot = readSnapshotFile(join(dir, CACHE_FILES.graph));
  if (!snapshot || snapshot.header.key.realVaultRoot !== realVaultRoot || snapshot.header.key.schema !== CACHE_SCHEMA_VERSION) {
    return null;
  }
  const state = hydrateGraphState(snapshot);
  if (!state || !state.validate()) return null;
  attachCachedExtras(state, dir);
  return state;
}

/**
 * Build the graph stamped with a cache key computed BEFORE the build reads the vault.
 * A note edited mid-build then carries a newer mtime than the stamped manifest, so the
 * next start sees a mismatch and rebuilds. (Hashing after the build could stamp the
 * edited manifest onto graph data parsed before the edit, hiding the edit forever.)
 */
export async function buildKeyed(
  vaultPath: string,
  build: (vaultPath: string) => Promise<GraphState> = (path) => buildGraphState(path, console.log),
): Promise<{ state: GraphState; key: CacheKey }> {
  const key = await currentKey(realpathSync(vaultPath));
  const state = await build(vaultPath);
  state.key = key;
  return { state, key };
}

async function currentKey(realVaultRoot: string): Promise<CacheKey> {
  const [code, manifest] = await Promise.all([codeHash(), computeManifestHash(realVaultRoot)]);
  return { schema: CACHE_SCHEMA_VERSION, realVaultRoot, codeHash: code, manifestHash: manifest.hash };
}

/** Make `state` the served graph, tell open clients, and start background work for it. */
/** Delay before spawning the enrichment workers, so startup requests are served first. */
const POOL_WARM_DELAY_MS = 250;

function publish(state: GraphState, replacing: boolean): void {
  graphState = state;
  if (replacing) broadcast("graph-updated", "{}");
  // Spawn (and JIT-warm) the enrichment workers ahead of the first extended request,
  // unless exact extended enrichment is already cached for this graph.
  if (!state.hasExtended) setTimeout(() => {
    if (graphState === state && !state.hasExtended) warmPool();
  }, POOL_WARM_DELAY_MS).unref?.();
}

/**
 * Background revalidation after a warm start: recompute the cache key from the current
 * code and vault; when it differs, rebuild, swap the served graph, notify clients over
 * SSE and rewrite the cache.
 */
async function revalidate(state: GraphState, vaultPath: string): Promise<void> {
  const t0 = performance.now();
  const key = await currentKey(state.realVaultRoot);
  if (state.key && sameKey(state.key, key)) {
    console.log(`Cache revalidated in ${(performance.now() - t0).toFixed(0)}ms: vault unchanged`);
    return;
  }
  console.log("Vault or code changed since the cache was written; rebuilding...");
  // The key was taken before this build read the vault (see buildKeyed).
  const fresh = await buildGraphState(vaultPath, console.log);
  fresh.key = key;
  publish(fresh, true);
  await persistGraph(fresh, key);
}

// ---------------------------------------------------------------------------
// Full-graph layout (ForceAtlas3 off-thread, cached)
// ---------------------------------------------------------------------------

/** Default layout edge types, matching the client's default active types that exist in vaults. */
const LAYOUT_EDGE_CODES = new Set([0, 1]); // wikilink, tag

function startLayout(state: GraphState): void {
  if (state.layout || layoutRuns.has(state) || state.n === 0 || typeof Worker === "undefined") return;
  // One merged edge per unordered pair (max weight), as the client's visible graph has.
  const { count, src, dst, type, weight } = state.edgeList;
  const pairWeight = new Map<number, number>();
  for (let k = 0; k < count; k++) {
    if (!LAYOUT_EDGE_CODES.has(type[k]!)) continue;
    const a = src[k]!, b = dst[k]!;
    if (a === b) continue;
    const key = a < b ? a * state.n + b : b * state.n + a;
    const prev = pairWeight.get(key);
    if (prev === undefined || weight[k]! > prev) pairWeight.set(key, weight[k]!);
  }
  const keys = Float64Array.from(pairWeight.keys()).sort();
  const edges = new Float64Array(keys.length * 3);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const a = Math.floor(key / state.n);
    edges[i * 3] = a;
    edges[i * 3 + 1] = key - a * state.n;
    edges[i * 3 + 2] = pairWeight.get(key)!;
  }
  const positions = new Float32Array(state.n * 2);
  for (let i = 0; i < state.n; i++) {
    positions[i * 2] = state.x[i]!;
    positions[i * 2 + 1] = state.y[i]!;
  }
  const worker = new Worker(new URL("./src/core/fa3-worker.ts", import.meta.url).href);
  (worker as unknown as { unref?: () => void }).unref?.();
  layoutRuns.add(state);
  const t0 = performance.now();
  worker.onmessage = (event: MessageEvent<FA3WorkerOutgoing>) => {
    if (event.data.type !== "positions" || !event.data.settled) return;
    worker.terminate();
    state.layout = event.data.positions;
    console.log(`Full-graph layout settled in ${((performance.now() - t0) / 1000).toFixed(1)}s (${event.data.iterations ?? "?"} iterations)`);
    if (graphState === state) void persistLayout(state);
  };
  worker.onerror = () => {
    worker.terminate();
    layoutRuns.delete(state);
  };
  const sizes = new Float32Array(state.n).fill(1);
  const init: FA3WorkerIncoming = { type: "init-typed", positions, sizes, fixed: new Uint8Array(state.n), edges, headless: true };
  worker.postMessage(
    init,
    [positions.buffer, sizes.buffer, edges.buffer],
  );
}

const layoutRuns = new WeakSet<GraphState>();

async function startServer(): Promise<void> {
  const launchMs = performance.now();
  // Fail fast on configuration errors before any expensive work.
  const requestedPort = parsePort(process.env.PORT);
  if (!existsSync(VAULT_PATH)) throw new Error(`Vault not found: ${VAULT_PATH}`);
  const realVaultRoot = realpathSync(VAULT_PATH);
  cacheDir = cacheDirFor(realVaultRoot);

  // Warm path: hydrate the snapshot before anything else so /api/* is ready as soon as
  // the socket is bound; the bundle check and revalidation follow in the background.
  const cached = loadCachedGraph(realVaultRoot, cacheDir);
  if (cached) graphState = cached;

  // index.html is a source file, not a build output: load it before binding so the first
  // response to / is always the full page. Only /dist/* waits for the bundle.
  await loadIndexHtml();
  bundleReady = ensureFrontendBundle();
  if (!cached) await bundleReady;

  // Bind before building the graph so a port conflict surfaces immediately.
  // /api/* answers 503 until the graph is ready.
  const server = Bun.serve({
    hostname: HOSTNAME,
    port: requestedPort,
    idleTimeout: 120,
    fetch: (req) => safeFetch(req),
  });
  activePort = server.port ?? requestedPort;
  console.log(`\nLattice local server listening at http://${HOSTNAME}:${activePort}`);

  if (cached) {
    console.log(`Warm start from cache: ${cached.n} notes, ${cached.meta.edgeCount} edges ready in ${(performance.now() - launchMs).toFixed(1)}ms`);
    publish(cached, false);
    await bundleReady;
    void revalidate(cached, VAULT_PATH).catch((error: unknown) => console.error("Cache revalidation failed:", error));
  } else {
    const { state, key } = cacheDir
      ? await buildKeyed(VAULT_PATH)
      : { state: await buildGraphState(VAULT_PATH, console.log), key: null };
    publish(state, false);
    console.log(`Vault: ${state.realVaultRoot} (${state.n} notes, ${state.meta.edgeCount} edges)`);
    if (key) void persistGraph(state, key).catch((error: unknown) => console.warn("Cache write failed:", error));
  }
  console.log(`Ready at http://${HOSTNAME}:${activePort}`);
}

if (import.meta.main) {
  startServer().catch((err) => {
    console.error("Failed to start:", err);
    process.exit(1);
  });
}
