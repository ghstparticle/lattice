/**
 * wire.ts — the single contract between `serve.ts` and the browser.
 *
 * Pure module: no fs/os/path/bun imports, so the server, the frontend bundle and
 * tests can all import it. Holds:
 * - `ROUTES`: every HTTP route the server answers under /api.
 * - Response DTOs per JSON route, plus zero-dependency runtime validators.
 * - `parseWikilink` / `extractWikilinks` / `mapMarkdownOutsideCode`: the one
 *   wikilink grammar shared by the vault parser (graph edges) and the note
 *   renderer (clickable links), so a link that makes an edge is also clickable.
 *
 * Transport (serve.ts):
 * - Perimeter, identical for every route in `ALL_ROUTES`: loopback bind, Host
 *   allowlist (DNS-rebinding defense), same-origin `Origin` / `Sec-Fetch-Site`,
 *   `Sec-Fetch-Dest: empty` only, GET/HEAD only (405 otherwise), security headers.
 * - Encoding: `/api/graph`, `/api/graph-columnar`, `/api/edges.bin`, `/api/frontmatter`
 *   and `/api/enrichment/extended` are sent zstd- or gzip-encoded when `Accept-Encoding`
 *   allows it (zstd preferred; `q=0` honored), identity otherwise, always with
 *   `Vary: Accept-Encoding`. Encoded bytes are computed once per graph, off the main
 *   thread, and cached with the snapshot.
 * - Discovery: `/api/meta` lists `wireFormats` (`"columnar-v1"`). Clients use
 *   `FAST_ROUTES` only when advertised and fall back to `/api/graph` otherwise (or on
 *   any 404 or malformed payload), so older servers see no probe requests.
 * - Extended enrichment: on vaults of 2,000+ notes the first request answers with a
 *   pivot-sampled estimate (`approximate: true`) while exact Brandes runs in a worker
 *   pool; later requests (and the `extended-ready` event) deliver exact values.
 *   `?exact=1` waits for exact. Both are deterministic.
 */

import type { EdgeType } from "../core/types";

export const ROUTES = {
  graph: "/api/graph",
  meta: "/api/meta",
  search: "/api/search",
  note: "/api/note",
  enrichments: "/api/enrichments",
  extendedEnrichment: "/api/enrichment/extended",
  events: "/api/events",
} as const;

/**
 * Fast-path routes used by the Lattice UI (columnar nodes + binary edges, lazy
 * frontmatter, cached layout). Same perimeter guards as `ROUTES`; `ROUTES` keeps the
 * original JSON contract for external callers.
 *
 * - `graphColumnar` → `ApiGraphColumnarResponse` (JSON; zstd/gzip when accepted).
 * - `edgesBin`      → binary edge columns, see `encodeEdgesBin` / `decodeEdgesBin`.
 * - `noteMeta`      → `ApiNoteMetaResponse` for `?path=<note id>`.
 * - `frontmatter`   → `ApiFrontmatterResponse`: every note's frontmatter by node index.
 * - `layout`        → binary Float32 `[x0, y0, x1, y1, …]` by node index (200), or 204
 *                     while the full-graph layout is still being computed.
 */
export const FAST_ROUTES = {
  graphColumnar: "/api/graph-columnar",
  edgesBin: "/api/edges.bin",
  noteMeta: "/api/note-meta",
  frontmatter: "/api/frontmatter",
  layout: "/api/layout",
} as const;

/** Every API route the server answers. */
export const ALL_ROUTES = [...Object.values(ROUTES), ...Object.values(FAST_ROUTES)] as const;

/** Index order is the binary `type` code in `/api/edges.bin`. */
export const EDGE_TYPES: readonly EdgeType[] = ["wikilink", "tag", "folder", "temporal"];

/** Edge id prefix per type: an edge's id is `${EDGE_PREFIX[type]}:${source}|${target}`. */
export const EDGE_PREFIX: Readonly<Record<EdgeType, string>> = {
  wikilink: "wl",
  tag: "tag",
  folder: "folder",
  temporal: "temporal",
};

// ---------------------------------------------------------------------------
// ForceAtlas3 layout worker protocol (browser and server share one worker)
// ---------------------------------------------------------------------------

/**
 * Layout init. Every array is transferred (zero-copy): positions `[x0, y0, …]`, sizes,
 * fixed flags (0/1), edges `[sourceIndex, targetIndex, weight, …]`. `headless` (server
 * use) posts positions only once, when settled.
 */
export interface FA3InitMessage {
  type: "init-typed";
  positions: Float32Array;
  sizes: Float32Array;
  fixed: Uint8Array;
  edges: Float64Array;
  headless?: boolean;
}

export interface FA3SyncMessage {
  type: "sync";
  updates: Array<{ index: number; x?: number; y?: number; fixed?: boolean }>;
}

export interface FA3ReheatMessage {
  type: "reheat";
}

/** Messages the layout worker accepts. */
export type FA3WorkerIncoming = FA3InitMessage | FA3SyncMessage | FA3ReheatMessage;

/** The layout worker's only message: interleaved positions after a tick. */
export interface FA3WorkerOutgoing {
  type: "positions";
  positions: Float32Array;
  settled: boolean;
  energy: number;
  capped?: boolean;
  iterations?: number;
}

// ---------------------------------------------------------------------------
// Note text helpers shared by the parser and the browser
// ---------------------------------------------------------------------------

/**
 * Split YAML frontmatter from a note. Only exact delimiters count: an optional BOM, then
 * `---` alone on the first line, closed by `---` alone on a later line or at end of file.
 * `frontmatter` is the raw YAML between them (null when the note has none); `body` is the
 * rest. The parser and every view that renders note text use this one splitter.
 */
export function stripFrontmatter(text: string): { frontmatter: string | null; body: string } {
  const opening = /^(?:\uFEFF)?---\r?\n/.exec(text);
  if (!opening) return { frontmatter: null, body: text };
  const rest = text.slice(opening[0].length);
  const closing = /^---(?:\r?\n|$)/m.exec(rest);
  if (!closing) return { frontmatter: null, body: text };
  return { frontmatter: rest.slice(0, closing.index), body: rest.slice(closing.index + closing[0].length) };
}

/**
 * Resolve canonical wikilink targets (see `parseWikilink`) to notes the way the graph
 * builder makes wikilink edges: the exact note id first, then a basename shared by
 * exactly one note. Ambiguous basenames do not resolve. Graph edges, the Inspector and
 * Reader all use this, so a link always leads where its edge points.
 */
export class WikilinkResolver<T> {
  private readonly byId = new Map<string, T>();
  /** Basename → the one note with it, or null when several notes share it. */
  private readonly byBasename = new Map<string, T | null>();

  constructor(entries: Iterable<readonly [id: string, value: T]>) {
    for (const [id, value] of entries) {
      this.byId.set(id, value);
      const basename = id.slice(id.lastIndexOf("/") + 1);
      this.byBasename.set(basename, this.byBasename.has(basename) ? null : value);
    }
  }

  resolve(target: string): T | null {
    return this.byId.get(target) ?? this.byBasename.get(target) ?? null;
  }
}

/** Escape text for HTML element content and double- or single-quoted attributes. */
export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface ApiNode {
  id: string;
  title: string;
  folder: string;
  /** Same value as `nodeType`; kept for older clients. */
  type: string | null;
  nodeType: string | null;
  tags: string[];
  wordCount: number;
  created: number;
  modified: number;
  x: number;
  y: number;
  frontmatter: Record<string, unknown>;
  clusterId: number | null;
  componentId: number | null;
  pagerank: number | null;
  clusteringCoeff: number | null;
}

export interface ApiEdge {
  source: string;
  target: string;
  type: EdgeType;
  weight: number;
}

export interface ApiGraphResponse {
  nodes: ApiNode[];
  edges: ApiEdge[];
}

export interface ApiMetaResponse {
  vaultName: string;
  nodeCount: number;
  edgeCount: number;
  edgeTypes: EdgeType[];
  topTags: Array<{ tag: string; count: number }>;
  topFolders: Array<{ folder: string; count: number }>;
  lastReload: number;
  enrichmentVersion: number;
  lastEnrichmentAt: number;
  enrichmentCommunityCount: number;
  /**
   * Graph wire formats this server offers beyond `/api/graph`. `"columnar-v1"` means
   * `/api/graph-columnar` + `/api/edges.bin` (+ `/api/frontmatter`, `/api/note-meta`).
   * Clients use them only when advertised, so older servers see no probe requests.
   */
  wireFormats?: string[];
}

export interface ApiSearchResponse {
  results: string[];
  totalCount: number;
}

export interface ApiEnrichmentsResponse {
  version: number;
  communityCount: number;
  lastRunAt: number;
}

/**
 * Arrays are indexed by node position in `/api/graph` `nodes`.
 * `approximate: true` marks a pivot-sampled first answer (`sampledSources` pivots) on
 * large vaults; the exact result replaces it once computed (SSE `extended-ready`).
 * Absent or false means exact.
 */
export interface ApiExtendedEnrichmentResponse {
  betweenness: number[];
  closeness: number[];
  eigenvector: number[];
  hubs: number[];
  authorities: number[];
  diameter: number;
  radius: number;
  avgPathLength: number;
  approximate?: boolean;
  sampledSources?: number;
}

/** Full-vault health, computed by the server so the client skips a startup BFS. */
export interface ApiHealth {
  /** Notes with no edge of any type. */
  orphanCount: number;
  /** Connected components (all edge types) of at most 3 notes. */
  weakComponentCount: number;
  /** Notes whose modified (else created) time is more than `staleDays` before `computedAt`. */
  staleCount: number;
  staleDays: number;
  /** Gini coefficient of multigraph node degrees. */
  gini: number;
  computedAt: number;
}

/**
 * `/api/graph-columnar`: the `/api/graph` nodes as parallel arrays (index i is node i,
 * the same order as `/api/graph` and the extended-enrichment arrays), without
 * frontmatter (lazy: `noteMeta` / `frontmatter`). Edges come from `/api/edges.bin`;
 * `edgeCount` must match its header.
 */
export interface ApiGraphColumnarResponse {
  format: "columnar-v1";
  nodeCount: number;
  edgeCount: number;
  ids: string[];
  titles: string[];
  folders: string[];
  nodeTypes: Array<string | null>;
  tags: string[][];
  wordCounts: number[];
  created: number[];
  modified: number[];
  x: number[];
  y: number[];
  clusterIds: Array<number | null>;
  componentIds: Array<number | null>;
  pageranks: Array<number | null>;
  clusteringCoeffs: Array<number | null>;
  /** Multigraph degree: edges of any type touching the node (each counted once per endpoint). */
  degrees: number[];
  /** `EDGE_TYPES`, the code table for the binary edge `type` column. */
  edgeTypes: EdgeType[];
  health: ApiHealth;
}

export interface ApiNoteMetaResponse {
  id: string;
  frontmatter: Record<string, unknown>;
}

/** `frontmatters[i]` belongs to node i. */
export interface ApiFrontmatterResponse {
  frontmatters: Array<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Binary edge columns (/api/edges.bin)
// ---------------------------------------------------------------------------

/** "CGE1" little-endian. */
export const EDGES_BIN_MAGIC = 0x31454743;
export const EDGES_BIN_HEADER_BYTES = 16;

/**
 * Edge k joins node `src[k]` → `dst[k]` (indices into the columnar arrays) with
 * `EDGE_TYPES[type[k]]` and `weight[k]`, in `/api/graph` edge order.
 */
export interface EdgeColumns {
  count: number;
  src: Int32Array;
  dst: Int32Array;
  weight: Float64Array;
  type: Uint8Array;
}

/** Bytes per edge: Int32 src + Int32 dst + Float64 weight + Uint8 type. */
const EDGE_BIN_STRIDE = 17;

/**
 * Layout (little-endian): u32 magic, u32 version (1), u32 edgeCount, u32 reserved,
 * then Int32 src[m], Int32 dst[m], Float64 weight[m], Uint8 type[m]. Weights keep full
 * double precision (identical to /api/graph). Every column starts aligned to its
 * element size (the weight column at 16 + 8m), so the decoder returns zero-copy views.
 * The decoder checks framing only: callers must bounds-check src/dst against the node
 * count and type against EDGE_TYPES.
 */
export function encodeEdgesBin(count: number, src: ArrayLike<number>, dst: ArrayLike<number>, weight: ArrayLike<number>, type: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(EDGES_BIN_HEADER_BYTES + count * EDGE_BIN_STRIDE);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, EDGES_BIN_MAGIC, true);
  view.setUint32(4, 1, true);
  view.setUint32(8, count, true);
  const base = EDGES_BIN_HEADER_BYTES;
  new Int32Array(bytes.buffer, base, count).set(src);
  new Int32Array(bytes.buffer, base + count * 4, count).set(dst);
  new Float64Array(bytes.buffer, base + count * 8, count).set(weight);
  new Uint8Array(bytes.buffer, base + count * 16, count).set(type);
  return bytes;
}

/** Decode `/api/edges.bin`; returns null unless the buffer is exactly one well-formed payload. */
export function decodeEdgesBin(buffer: ArrayBuffer): EdgeColumns | null {
  if (buffer.byteLength < EDGES_BIN_HEADER_BYTES) return null;
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== EDGES_BIN_MAGIC || view.getUint32(4, true) !== 1) return null;
  const count = view.getUint32(8, true);
  if (buffer.byteLength !== EDGES_BIN_HEADER_BYTES + count * EDGE_BIN_STRIDE) return null;
  const base = EDGES_BIN_HEADER_BYTES;
  return {
    count,
    src: new Int32Array(buffer, base, count),
    dst: new Int32Array(buffer, base + count * 4, count),
    weight: new Float64Array(buffer, base + count * 8, count),
    type: new Uint8Array(buffer, base + count * 16, count),
  };
}

// ---------------------------------------------------------------------------
// Runtime validators (shape checks; no dependency)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNumOrNull = (v: unknown): boolean => v === null || isNum(v);
const isStrOrNull = (v: unknown): boolean => v === null || isStr(v);
const isNumArray = (v: unknown): v is number[] => Array.isArray(v) && v.every(isNum);
const isEdgeType = (v: unknown): v is EdgeType => (EDGE_TYPES as readonly unknown[]).includes(v);

export function isApiNode(v: unknown): v is ApiNode {
  return isObj(v) && isStr(v.id) && isStr(v.title) && isStr(v.folder) &&
    isStrOrNull(v.type) && isStrOrNull(v.nodeType) &&
    Array.isArray(v.tags) && v.tags.every(isStr) &&
    isNum(v.wordCount) && isNum(v.created) && isNum(v.modified) && isNum(v.x) && isNum(v.y) &&
    isObj(v.frontmatter) &&
    isNumOrNull(v.clusterId) && isNumOrNull(v.componentId) &&
    isNumOrNull(v.pagerank) && isNumOrNull(v.clusteringCoeff);
}

export function isApiEdge(v: unknown): v is ApiEdge {
  return isObj(v) && isStr(v.source) && isStr(v.target) && isEdgeType(v.type) && isNum(v.weight);
}

export function isApiGraphResponse(v: unknown): v is ApiGraphResponse {
  return isObj(v) && Array.isArray(v.nodes) && v.nodes.every(isApiNode) &&
    Array.isArray(v.edges) && v.edges.every(isApiEdge);
}

export function isApiMetaResponse(v: unknown): v is ApiMetaResponse {
  return isObj(v) && isStr(v.vaultName) && isNum(v.nodeCount) && isNum(v.edgeCount) &&
    Array.isArray(v.edgeTypes) && v.edgeTypes.every(isEdgeType) &&
    Array.isArray(v.topTags) && v.topTags.every((t) => isObj(t) && isStr(t.tag) && isNum(t.count)) &&
    Array.isArray(v.topFolders) && v.topFolders.every((f) => isObj(f) && isStr(f.folder) && isNum(f.count)) &&
    isNum(v.lastReload) && isNum(v.enrichmentVersion) && isNum(v.lastEnrichmentAt) &&
    isNum(v.enrichmentCommunityCount) &&
    (v.wireFormats === undefined || (Array.isArray(v.wireFormats) && v.wireFormats.every(isStr)));
}

export function isApiSearchResponse(v: unknown): v is ApiSearchResponse {
  return isObj(v) && Array.isArray(v.results) && v.results.every(isStr) && isNum(v.totalCount);
}

export function isApiEnrichmentsResponse(v: unknown): v is ApiEnrichmentsResponse {
  return isObj(v) && isNum(v.version) && isNum(v.communityCount) && isNum(v.lastRunAt);
}

export function isApiExtendedEnrichmentResponse(v: unknown): v is ApiExtendedEnrichmentResponse {
  return isObj(v) && isNumArray(v.betweenness) && isNumArray(v.closeness) &&
    isNumArray(v.eigenvector) && isNumArray(v.hubs) && isNumArray(v.authorities) &&
    isNum(v.diameter) && isNum(v.radius) && isNum(v.avgPathLength) &&
    (v.approximate === undefined || typeof v.approximate === "boolean") &&
    (v.sampledSources === undefined || isNum(v.sampledSources));
}

export function isApiHealth(v: unknown): v is ApiHealth {
  return isObj(v) && isNum(v.orphanCount) && isNum(v.weakComponentCount) && isNum(v.staleCount) &&
    isNum(v.staleDays) && isNum(v.gini) && isNum(v.computedAt);
}

const isArrayOf = (v: unknown, n: number, item: (x: unknown) => boolean): boolean =>
  Array.isArray(v) && v.length === n && v.every(item);

export function isApiGraphColumnarResponse(v: unknown): v is ApiGraphColumnarResponse {
  if (!isObj(v) || v.format !== "columnar-v1" || !isNum(v.nodeCount) || !isNum(v.edgeCount)) return false;
  const n = v.nodeCount;
  return isArrayOf(v.ids, n, isStr) && isArrayOf(v.titles, n, isStr) && isArrayOf(v.folders, n, isStr) &&
    isArrayOf(v.nodeTypes, n, isStrOrNull) &&
    isArrayOf(v.tags, n, (t) => Array.isArray(t) && t.every(isStr)) &&
    isArrayOf(v.wordCounts, n, isNum) && isArrayOf(v.created, n, isNum) && isArrayOf(v.modified, n, isNum) &&
    isArrayOf(v.x, n, isNum) && isArrayOf(v.y, n, isNum) &&
    isArrayOf(v.clusterIds, n, isNumOrNull) && isArrayOf(v.componentIds, n, isNumOrNull) &&
    isArrayOf(v.pageranks, n, isNumOrNull) && isArrayOf(v.clusteringCoeffs, n, isNumOrNull) &&
    isArrayOf(v.degrees, n, isNum) &&
    Array.isArray(v.edgeTypes) && v.edgeTypes.every(isEdgeType) && isApiHealth(v.health);
}

export function isApiNoteMetaResponse(v: unknown): v is ApiNoteMetaResponse {
  return isObj(v) && isStr(v.id) && isObj(v.frontmatter);
}

export function isApiFrontmatterResponse(v: unknown): v is ApiFrontmatterResponse {
  return isObj(v) && Array.isArray(v.frontmatters) && v.frontmatters.every(isObj);
}

// ---------------------------------------------------------------------------
// Wikilinks
// ---------------------------------------------------------------------------

export interface Wikilink {
  /** Note reference: no `#heading`, no `|alias`, no `.md` suffix, trimmed. */
  target: string;
  heading: string | null;
  alias: string | null;
  /** Text to show: alias if present, else the link as written (`a#b`). */
  label: string;
}

/** Matches `[[...]]` with no brackets or line breaks inside. Group 1 is the inner text. */
export const WIKILINK_RE = /\[\[([^[\]\r\n]+)\]\]/g;

/**
 * Parse one wikilink, given either the full `[[target#heading|alias]]` form or its
 * inner text. Returns null when there is no note target (e.g. `[[#heading]]`).
 * A trailing backslash before `|` (Obsidian's table escape, `[[a\|b]]`) is dropped.
 */
export function parseWikilink(raw: string): Wikilink | null {
  let inner = raw.trim();
  if (inner.startsWith("[[") && inner.endsWith("]]")) inner = inner.slice(2, -2);
  if (/[[\]\r\n]/.test(inner)) return null;

  const pipe = inner.indexOf("|");
  const linkPart = (pipe >= 0 ? inner.slice(0, pipe) : inner).replace(/\\$/, "").trim();
  const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
  const hash = linkPart.indexOf("#");
  const target = (hash >= 0 ? linkPart.slice(0, hash) : linkPart).trim().replace(/\.md$/i, "").trim();
  if (!target) return null;
  const heading = hash >= 0 ? linkPart.slice(hash + 1).trim() : "";
  return {
    target,
    heading: heading || null,
    alias: alias || null,
    label: alias || linkPart,
  };
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Apply `transform` to every stretch of Markdown that is not code, leaving fenced
 * code blocks (``` / ~~~) and inline code spans untouched. Inline code spans are
 * matched per paragraph (they never cross a blank line), with CommonMark's rule
 * that a run of N backticks closes only on a run of exactly N.
 */
export function mapMarkdownOutsideCode(markdown: string, transform: (text: string) => string): string {
  const lines = markdown.split(/(?<=\n)/);
  let out = "";
  let prose = "";
  let fence: { char: string; len: number } | null = null;
  const flush = () => {
    if (prose) out += mapProse(prose, transform);
    prose = "";
  };
  for (const line of lines) {
    if (fence) {
      out += line;
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?\n?$/.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) fence = null;
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open && !(open[1]![0] === "`" && line.slice(open[0].length).includes("`"))) {
      flush();
      fence = { char: open[1]![0]!, len: open[1]!.length };
      out += line;
      continue;
    }
    prose += line;
  }
  flush();
  return out;
}

function mapProse(text: string, transform: (text: string) => string): string {
  // Paragraph boundaries are kept as separators so a stray backtick cannot pair
  // with one in a later paragraph.
  return text.split(/(\n[ \t]*\n)/).map((part, i) => (i % 2 === 1 ? part : mapInline(part, transform))).join("");
}

function mapInline(text: string, transform: (text: string) => string): string {
  let out = "";
  let plainStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") { i++; continue; }
    let run = 1;
    while (text[i + run] === "`") run++;
    const closer = new RegExp(`(?<!\`)\`{${run}}(?!\`)`, "g");
    closer.lastIndex = i + run;
    const close = closer.exec(text);
    if (!close) { i += run; continue; } // unmatched run is literal text
    out += transform(text.slice(plainStart, i)) + text.slice(i, close.index + run);
    i = close.index + run;
    plainStart = i;
  }
  return out + transform(text.slice(plainStart));
}

/** Unique wikilink targets outside code, in first-seen order. */
export function extractWikilinks(markdown: string): string[] {
  const targets: string[] = [];
  const seen = new Set<string>();
  mapMarkdownOutsideCode(markdown, (text) => {
    for (const match of text.matchAll(WIKILINK_RE)) {
      const link = parseWikilink(match[1]!);
      if (link && !seen.has(link.target)) {
        seen.add(link.target);
        targets.push(link.target);
      }
    }
    return text;
  });
  return targets;
}
