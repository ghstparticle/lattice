/**
 * Flare: the Graph view's overview.
 *
 * Every note adds light to a field drawn beneath Sigma, so dense communities glow and
 * sparse ones recede. Sigma draws the notes and a few hundred hub links over that field
 * (screen-blended in CSS). A selected or hovered note brings its wikilink neighborhood
 * forward on an overlay canvas: outgoing links as arrows, backlinks as dots.
 *
 * Membership comes before light. The vault is split into weakly connected components of
 * resolved wikilinks: the largest ("Main group") is the default scope, the other linked
 * components ("Smaller groups") open one at a time, and notes with no wikilink either way
 * ("No wikilinks") are listed and open in the reader. ForceAtlas3 pushes those last two
 * to a ring at the rim; filtering before both Sigma and the light buffer removes the ring
 * without moving any note.
 *
 * Flare borrows the app's single Sigma renderer and its Sigma-bound graph (`state.graph`)
 * while active. It reads the vault through ClientGraphStore's typed edge columns and
 * incidence; it never builds a second whole-vault object graph. Positions are the
 * server's full-vault ForceAtlas3 layout (`/api/layout`), turned a quarter turn once and
 * then centered and scaled per shown component. The store keeps the original floats.
 */
import type Graph from "graphology";
import { communityColor, reducedMotion } from "./theme";
import type { Attributes } from "graphology-types";
import type Sigma from "sigma";
import type { ClientGraphStore } from "./graph-store";
import type { Picker } from "./picker";

export interface FlareNodeAttrs extends Attributes {
  title: string;
  clusterId: number | null;
  pagerank: number | null;
  degree: number;
  x: number;
  y: number;
}

export interface FlareHost<N extends FlareNodeAttrs, E extends Attributes> {
  store: ClientGraphStore<N>;
  picker: Picker;
  /** The Sigma-bound graph. Flare owns its contents while active. */
  graph: Graph<N, E>;
  renderer(): Sigma<N, E> | null;
  vaultName(): string;
  openNote(id: string): void;
  exploreNeighborhood(id: string): void;
  announce(message: string): void;
  /** A committed selection or scope change (never hover), for history. */
  committed(): void;
}

/** "all": the main group. "group": one smaller group. "pair": the busiest crossing. */
type Scope = "all" | "group" | "pair";
interface Point {
  x: number;
  y: number;
}
interface CameraTarget {
  x?: number;
  y?: number;
  ratio: number;
  angle?: number;
}

const PAIR_COLORS = ["#54edde", "#ff9956"] as const;
const HUB_EDGE = "#0f2544";
const GROUP_EDGE = "#4776ab";
const LINK = "#70ffe1";
const PEER = "#ffab65";
const FIELD = "#05071a";
const BEND = 0.16;
const FIT_RATIO = 0.99;
const GROUP_FIT_RATIO = 1.1;
const PAIR_RATIO = 0.33;
/** Overview links join a top-22 PageRank note to a note ranked 239 or higher. */
const HUB_RANK = 22;
const HUB_PARTNER_RANK = 240;
const FIELD_PX = 1100;
const MAX_OUT = 18;
const MAX_IN = 14;
const MAX_IN_PAIR = 10;
const MAX_LABELS = 13;
const LAYOUT_POLL_MS = 2000;
/** Failed layout fetches back off 2, 4, 8, 16 s; the fifth failure in a row stops polling. */
const LAYOUT_MAX_ERRORS = 5;
const MS = { select: 800, fit: 1200, pair: 1250, zoom: 320 } as const;

/**
 * Light-image detail per GPU tier. Tier 1 lowers the buffer to 768², scales blur radii
 * with it, drops the broadest pass and caps backing scale at 1.5. Tier 2 is a 512²
 * single-pass image at backing scale 1. Both pause the pulses while the camera moves.
 */
export const GPU_TIERS = [
  { size: 1100, passes: [[42, 0.45], [14, 0.45], [4, 0.55]], backing: 2 },
  { size: 768, passes: [[14 * (768 / 1100), 0.45], [4 * (768 / 1100), 0.55]], backing: 1.5 },
  { size: 512, passes: [[14 * (512 / 1100), 0.9]], backing: 1 },
] as const;

/**
 * Chooses the GPU tier from the intervals between frames drawn while the camera moves.
 * Frame budgets are 16.7 ms and 33 ms; a 20% allowance absorbs vsync jitter. Eight slow
 * frames in the last 30 step down; detail returns one tier after sustained headroom, and
 * the headroom needed doubles each time, so a borderline GPU does not flap.
 */
export class FrameBudget {
  tier = 0;
  private recent: number[] = [];
  private calm = 0;
  private calmNeeded = 180;

  constructor(readonly pinned: number | null = null) {
    if (pinned !== null) this.tier = pinned;
  }

  /** One moving frame's interval in ms; true when the tier changed. */
  record(ms: number): boolean {
    if (this.pinned !== null) return false;
    this.recent.push(ms);
    if (this.recent.length > 30) this.recent.shift();
    const over = (limit: number) => this.recent.filter((value) => value > limit).length;
    let next = this.tier;
    if (over(40) >= 8) next = 2;
    else if (over(20) >= 8) next = Math.max(this.tier, 1);
    this.calm = ms <= 20 ? this.calm + 1 : 0;
    if (next === this.tier && this.tier > 0 && this.calm >= this.calmNeeded) {
      next = this.tier - 1;
      this.calmNeeded = Math.min(this.calmNeeded * 2, 1440);
    }
    if (next === this.tier) return false;
    this.tier = next;
    this.recent = [];
    this.calm = 0;
    return true;
  }
}

function gpuOverride(): number | null {
  const value = new URLSearchParams(window.location.search).get("gpu");
  return value === "0" || value === "1" || value === "2" ? Number(value) : null;
}

/** Flare's own Sigma settings; the app's are restored on exit. */
const SIGMA_SETTINGS = {
  nodeReducer: null,
  edgeReducer: null,
  renderLabels: false,
  renderEdgeLabels: false,
  hideEdgesOnMove: false,
  enableEdgeEvents: false,
  stagePadding: 0,
  minCameraRatio: 0.035,
  maxCameraRatio: 2.3,
  zoomToSizeRatioFunction: (ratio: number) => Math.pow(ratio, 0.24),
  defaultDrawNodeHover: () => {},
} as const;
type SettingKey = keyof typeof SIGMA_SETTINGS;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const num = (value: number) => value.toLocaleString("en-US");

export class Flare<N extends FlareNodeAttrs, E extends Attributes> {
  active = false;
  /** False while another view covers the graph; nothing draws until it is shown again. */
  visible = true;
  scope: Scope = "all";
  selected = -1;

  private host: FlareHost<N, E>;
  private ready = false;
  private n = 0;
  private rank = new Int32Array(0);
  private byRank = new Int32Array(0);
  private strength = new Float32Array(0);
  /** Wikilink component per note, largest first; -1 for a note with no wikilink. */
  private comp = new Int32Array(0);
  /** Members of each component in PageRank order. */
  private groups: number[][] = [];
  /** Directed wikilinks inside each component. */
  private groupLinks: number[] = [];
  /** Incident wikilinks per note (both directions, duplicates counted). */
  private wikiDegree = new Int32Array(0);
  private smaller: number[] = [];
  private unlinked: number[] = [];
  private hubEdges: Array<[number, number]> = [];
  private pair: {
    clusters: [number, number];
    names: [string, string];
    notes: number[];
    links: Array<[number, number]>;
    leaders: [number, number];
  } | null = null;
  /** The layout turned a quarter turn, before per-component framing. */
  private rx = new Float32Array(0);
  private ry = new Float32Array(0);
  /** View positions for the shown component, in [-1, 1]. */
  private px = new Float32Array(0);
  private py = new Float32Array(0);
  /** The component the view positions and light are framed on. */
  private frame = -1;
  private fields = new Map<number, HTMLCanvasElement>();
  private layoutFinal = false;
  private layoutTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutErrors = 0;
  /** The layout source to resume polling from when the overview is re-entered. */
  private layoutSource: (() => Promise<Response>) | null = null;
  /** The entrance pullback's animation frame; any later camera move cancels it. */
  private entranceFrame = 0;
  private generation = 0;

  private hover = -1;
  private dirty = true;
  private fxStart = 0;
  private frameRequest = 0;
  private labels: Array<{ i: number; button: HTMLButtonElement; w: number; h: number }> = [];
  private saved: Partial<Record<SettingKey, unknown>> = {};
  /** Renderers whose Sigma events are already bound; a new renderer gets its own handlers. */
  private boundRenderers = new WeakSet<Sigma<N, E>>();
  /** `?gpu=0|1|2` pins a tier for testing; otherwise frame times choose it. */
  readonly budget = new FrameBudget(gpuOverride());
  private lastFrame = 0;
  private lastMove = 0;

  private el = {
    art: $("graph-art"),
    fieldCanvas: $<HTMLCanvasElement>("flare-field"),
    links: $<HTMLCanvasElement>("flare-links"),
    labels: $("flare-labels"),
    title: $("flare-title"),
    detail: $("flare-detail"),
    related: $("flare-related"),
    status: $("flare-status"),
    main: $<HTMLButtonElement>("flare-main"),
    small: $<HTMLButtonElement>("flare-small"),
    loose: $<HTMLButtonElement>("flare-loose"),
    crossing: $<HTMLButtonElement>("flare-crossing"),
    read: $<HTMLButtonElement>("flare-read"),
    explore: $<HTMLButtonElement>("flare-explore"),
    fitGroup: $<HTMLButtonElement>("flare-fit"),
    zoomIn: $<HTMLButtonElement>("flare-zoom-in"),
    zoomOut: $<HTMLButtonElement>("flare-zoom-out"),
  };

  constructor(host: FlareHost<N, E>) {
    this.host = host;
    const { el } = this;
    el.main.addEventListener("click", () => this.showAll(true));
    el.small.addEventListener("click", () =>
      this.choose(`${num(this.groups.length - 1)} smaller groups`, this.smaller, (i) => `${num(this.groups[this.comp[i]!]!.length)} notes · ${host.store.idAt(i)}`, (i) => this.focus(i)),
    );
    el.loose.addEventListener("click", () =>
      this.choose("Notes without wikilinks", this.unlinked, (i) => {
        const degree = host.store.getNodeAttribute(host.store.idAt(i), "degree") ?? 0;
        return `${degree ? `${num(degree)} other links` : "Isolated"} · ${host.store.idAt(i)}`;
      }, (i) => host.openNote(host.store.idAt(i))),
    );
    el.crossing.addEventListener("click", () => this.compare());
    el.read.addEventListener("click", () => {
      if (this.selected >= 0) host.openNote(host.store.idAt(this.selected));
    });
    el.explore.addEventListener("click", () => {
      if (this.selected >= 0) host.exploreNeighborhood(host.store.idAt(this.selected));
    });
    el.fitGroup.addEventListener("click", () => this.move(this.fitCamera(this.groups[this.frame] ?? []), MS.select));
    el.zoomIn.addEventListener("click", () => this.zoom(1 / 1.32));
    el.zoomOut.addEventListener("click", () => this.zoom(1.32));
    el.art.dataset.gpuTier = String(this.budget.tier);
    window.addEventListener("resize", () => this.resize());
  }

  /** Index the vault once per graph generation. Positions come from `setPositions`. */
  prepare(): void {
    const { store } = this.host;
    const n = (this.n = store.order);
    this.generation++;
    this.stopLayoutPolling();
    this.ready = false;
    this.layoutFinal = false;
    this.selected = this.hover = -1;
    this.frame = -1;
    this.fields.clear();
    const pagerank = new Float64Array(n);
    for (let i = 0; i < n; i++) pagerank[i] = store.getNodeAttribute(store.idAt(i), "pagerank") ?? 0;
    this.byRank = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => pagerank[b]! - pagerank[a]! || a - b);
    this.rank = new Int32Array(n);
    this.byRank.forEach((i, k) => (this.rank[i] = k + 1));
    const top = n > 0 ? pagerank[this.byRank[0]!]! : 0;
    this.strength = Float32Array.from(pagerank, (pr) => (top > 0 ? Math.pow(pr / top, 0.47) : 0));

    // One pass over the wikilink columns: adjacency counts, hub links, crossing counts.
    const { src, dst, type, count } = store.edges;
    const wikilink = store.edgeTypeNames.indexOf("wikilink");
    const cluster = Int32Array.from({ length: n }, (_, i) => store.getNodeAttribute(store.idAt(i), "clusterId") ?? -1);
    const degree = new Int32Array(n);
    const pairCounts = new Map<number, number>();
    const hubs = new Set<number>();
    this.hubEdges = [];
    for (let k = 0; k < count; k++) {
      if (type[k] !== wikilink) continue;
      const a = src[k]!;
      const b = dst[k]!;
      degree[a]!++;
      degree[b]!++;
      const ra = this.rank[a]!;
      const rb = this.rank[b]!;
      if (a !== b && ((ra <= HUB_RANK && rb < HUB_PARTNER_RANK) || (rb <= HUB_RANK && ra < HUB_PARTNER_RANK))) {
        const key = Math.min(a, b) * n + Math.max(a, b);
        if (!hubs.has(key)) {
          hubs.add(key);
          this.hubEdges.push([a, b]);
        }
      }
      const ca = cluster[a]!;
      const cb = cluster[b]!;
      if (ca >= 0 && cb >= 0 && ca !== cb) {
        const key = Math.min(ca, cb) * (n + 1) + Math.max(ca, cb);
        pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      }
    }
    this.wikiDegree = degree;
    this.partition(degree);
    this.pair = this.findPair(pairCounts, cluster);
    this.el.crossing.hidden = !this.pair;
    if (this.pair) this.el.crossing.textContent = `${this.pair.names[0]} × ${this.pair.names[1]}`;
    this.el.main.querySelector("span")!.textContent = num(this.groups[0]?.length ?? 0);
    this.el.small.querySelector("span")!.textContent = num(this.smaller.length);
    this.el.loose.querySelector("span")!.textContent = num(this.unlinked.length);
    this.el.main.disabled = !this.groups.length;
    this.el.small.disabled = !this.smaller.length;
    this.el.loose.disabled = !this.unlinked.length;
  }

  /**
   * Weakly connected components over resolved wikilinks, both directions, in
   * O(notes + wikilinks). Notes with no wikilink are listed apart. Components are ordered
   * by size; ties keep the order of their highest-PageRank member (then id).
   */
  private partition(degree: Int32Array): void {
    const { src, dst, type, count } = this.host.store.edges;
    const wikilink = this.host.store.edgeTypeNames.indexOf("wikilink");
    const n = this.n;
    // Undirected CSR adjacency over wikilinks.
    const start = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) start[i + 1] = start[i]! + degree[i]!;
    const fill = start.slice(0, n);
    const adjacent = new Int32Array(start[n]!);
    for (let k = 0; k < count; k++) {
      if (type[k] !== wikilink) continue;
      const a = src[k]!;
      const b = dst[k]!;
      adjacent[fill[a]!++] = b;
      adjacent[fill[b]!++] = a;
    }
    const found = new Int32Array(n).fill(-1);
    const sizes: number[] = [];
    const queue = new Int32Array(n);
    this.unlinked = [];
    for (const seed of this.byRank) {
      if (found[seed] !== -1) continue;
      if (!degree[seed]) {
        this.unlinked.push(seed);
        continue;
      }
      const id = sizes.length;
      let head = 0;
      let tail = 0;
      queue[tail++] = seed;
      found[seed] = id;
      while (head < tail) {
        const i = queue[head++]!;
        for (let e = start[i]!; e < start[i + 1]!; e++) {
          const j = adjacent[e]!;
          if (found[j] === -1) {
            found[j] = id;
            queue[tail++] = j;
          }
        }
      }
      sizes.push(tail);
    }
    // Largest first; the sort is stable, so ties keep discovery (PageRank) order.
    const order = sizes.map((_, id) => id).sort((a, b) => sizes[b]! - sizes[a]!);
    const renumber = new Int32Array(sizes.length);
    order.forEach((id, k) => (renumber[id] = k));
    this.comp = found.map((id) => (id < 0 ? -1 : renumber[id]!));
    this.groups = order.map(() => []);
    for (const i of this.byRank) if (this.comp[i]! >= 0) this.groups[this.comp[i]!]!.push(i);
    this.groupLinks = order.map(() => 0);
    for (let k = 0; k < count; k++) if (type[k] === wikilink) this.groupLinks[this.comp[src[k]!]!]!++;
    this.smaller = this.groups.slice(1).flat();
  }

  /**
   * The busiest pair of distinct Louvain communities by resolved wikilinks across them
   * (ties: the lower community ids). Each side's handle is its highest-PageRank note. The
   * leader on each side has the most distinct opposite-side peers (ties: rank).
   */
  private findPair(counts: Map<number, number>, cluster: Int32Array): Flare<N, E>["pair"] {
    let best = -1;
    let bestCount = 0;
    for (const [key, value] of counts) {
      if (value > bestCount || (value === bestCount && key < best)) {
        best = key;
        bestCount = value;
      }
    }
    if (best < 0) return null;
    const n = this.n;
    const clusters: [number, number] = [Math.floor(best / (n + 1)), best % (n + 1)];
    const { src, dst, type, count } = this.host.store.edges;
    const wikilink = this.host.store.edgeTypeNames.indexOf("wikilink");
    const peers = new Map<number, Set<number>>();
    const links: Array<[number, number]> = [];
    for (let k = 0; k < count; k++) {
      if (type[k] !== wikilink) continue;
      const a = src[k]!;
      const b = dst[k]!;
      const ca = cluster[a]!;
      const cb = cluster[b]!;
      if (ca === cb || !clusters.includes(ca) || !clusters.includes(cb)) continue;
      links.push([a, b]);
      if (!peers.has(a)) peers.set(a, new Set());
      if (!peers.has(b)) peers.set(b, new Set());
      peers.get(a)!.add(b);
      peers.get(b)!.add(a);
    }
    const notes = [...peers.keys()];
    const lead = (c: number) => {
      let pick = -1;
      for (const i of notes) {
        if (cluster[i] !== c) continue;
        const d = peers.get(i)!.size - (pick < 0 ? -1 : peers.get(pick)!.size);
        if (d > 0 || (d === 0 && this.rank[i]! < this.rank[pick]!)) pick = i;
      }
      return pick;
    };
    const handle = (c: number) => {
      for (const i of this.byRank) if (cluster[i] === c) return this.title(i);
      return `Community ${c}`;
    };
    let leaders: [number, number] = [lead(clusters[0]), lead(clusters[1])];
    // Select the busier leader; it goes second so the comparison reads "other × selected".
    if (peers.get(leaders[0])!.size > peers.get(leaders[1])!.size) {
      leaders = [leaders[1], leaders[0]];
      clusters.reverse();
    }
    const names: [string, string] = [handle(clusters[0]), handle(clusters[1])];
    if (names[0] === names[1]) names[1] = `${names[1]} (${clusters[1]})`;
    return { clusters, names, notes, links, leaders };
  }

  /**
   * Take the server's cached full-vault layout. While its FA3 worker runs (204) draw the
   * provisional positions the graph arrived with and poll. Any other answer, or a server
   * without the route (`fetchLayout` null), keeps the provisional positions.
   */
  async loadLayout(fetchLayout: (() => Promise<Response>) | null): Promise<void> {
    const generation = this.generation;
    this.stopLayoutPolling();
    this.layoutSource = fetchLayout;
    let positions: Float32Array | null = null;
    let pending = false;
    let failed = false;
    try {
      const response = fetchLayout ? await fetchLayout() : null;
      pending = response?.status === 204;
      if (response?.status === 200) {
        const buffer = await response.arrayBuffer();
        const candidate = new Float32Array(buffer);
        if (buffer.byteLength === this.n * 8 && candidate.every(Number.isFinite)) positions = candidate;
      }
    } catch {
      failed = true;
    }
    if (generation !== this.generation) return;
    this.layoutErrors = failed ? this.layoutErrors + 1 : 0;
    if (failed && this.layoutErrors >= LAYOUT_MAX_ERRORS) this.host.announce("The vault layout could not be loaded; showing provisional positions.");
    pending ||= failed && this.layoutErrors < LAYOUT_MAX_ERRORS;
    if (positions) {
      const { store } = this.host;
      for (let i = 0; i < this.n; i++) store.mergeNodeAttributes(store.idAt(i), { x: positions[2 * i]!, y: positions[2 * i + 1]! } as Partial<N>);
    }
    this.layoutFinal = !pending;
    if (pending) {
      const delay = failed ? LAYOUT_POLL_MS * 2 ** (this.layoutErrors - 1) : LAYOUT_POLL_MS;
      this.layoutTimer = setTimeout(() => void this.loadLayout(fetchLayout), delay);
    }
    if (positions || !this.ready) this.setPositions();
  }

  private stopLayoutPolling(): void {
    if (this.layoutTimer) clearTimeout(this.layoutTimer);
    this.layoutTimer = null;
  }

  private cancelEntrance(): void {
    cancelAnimationFrame(this.entranceFrame);
    this.entranceFrame = 0;
  }

  /** Turn the layout a quarter turn, (-y, x), once. Framing happens per component. */
  private setPositions(): void {
    const { store } = this.host;
    const n = this.n;
    this.rx = new Float32Array(n);
    this.ry = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const attrs = store.getNodeAttributes(store.idAt(i));
      this.rx[i] = -attrs.y;
      this.ry[i] = attrs.x;
    }
    this.fields.clear();
    const shown = this.frame;
    this.frame = -1;
    this.setFrame(Math.max(0, shown));
    const first = !this.ready;
    this.ready = true;
    if (this.active) {
      this.populate();
      this.update();
      // Later layouts keep the reader's camera.
      if (first) this.placeCamera();
    }
  }

  /** Center component c's bounding box and scale both axes by 0.53 × its longer extent. */
  private setFrame(c: number): void {
    if (c === this.frame) return;
    this.frame = c;
    const members = this.groups[c] ?? [];
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const i of members) {
      x0 = Math.min(x0, this.rx[i]!);
      x1 = Math.max(x1, this.rx[i]!);
      y0 = Math.min(y0, this.ry[i]!);
      y1 = Math.max(y1, this.ry[i]!);
    }
    const span = Math.max(x1 - x0, y1 - y0) * 0.53 || 1;
    const cx = members.length ? (x0 + x1) / 2 : 0;
    const cy = members.length ? (y0 + y1) / 2 : 0;
    this.px = Float32Array.from(this.rx, (x) => (x - cx) / span);
    this.py = Float32Array.from(this.ry, (y) => (y - cy) / span);
  }

  /** The light image for the framed component, built from its members only. */
  private field(): HTMLCanvasElement | null {
    const c = this.frame;
    const members = this.groups[c];
    if (!members) return null;
    let image = this.fields.get(c);
    if (!image) {
      // Keep the main group's image and the latest smaller group's.
      for (const key of this.fields.keys()) if (key !== 0) this.fields.delete(key);
      image = this.paintLight(members);
      this.fields.set(c, image);
    }
    return image;
  }

  /** Accumulate each note's color at three blur radii into one light image. */
  private paintLight(members: number[]): HTMLCanvasElement {
    const { size, passes } = GPU_TIERS[this.budget.tier]!;
    const scale = size / FIELD_PX;
    const surface = () => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = size;
      return canvas.getContext("2d")!;
    };
    const source = surface();
    const light = surface();
    const half = size / 2;
    source.globalCompositeOperation = "lighter";
    for (const i of members) {
      const s = this.strength[i]!;
      source.globalAlpha = 0.115 + 0.31 * s;
      source.fillStyle = this.color(i);
      source.beginPath();
      source.arc(half * (this.px[i]! + 1), half * (1 - this.py[i]!), (2.3 + 10 * s) * scale, 0, Math.PI * 2);
      source.fill();
    }
    light.globalCompositeOperation = "lighter";
    for (const [blur, gain] of passes) {
      light.filter = `blur(${blur}px)`;
      light.globalAlpha = gain;
      light.drawImage(source.canvas, 0, 0);
    }
    return light.canvas;
  }

  private color(i: number): string {
    return communityColor(this.host.store.getNodeAttribute(this.host.store.idAt(i), "clusterId") ?? 0);
  }

  private title(i: number): string {
    return this.host.store.getNodeAttribute(this.host.store.idAt(i), "title");
  }

  /** Take over the renderer and show the overview. `noteId` restores a selection. */
  enter(noteId: string | null, scope: "all" | "pair" = "all"): void {
    const renderer = this.host.renderer();
    if (!renderer) return;
    if (!this.active) {
      this.active = true;
      for (const key of Object.keys(SIGMA_SETTINGS) as SettingKey[]) {
        this.saved[key] = renderer.getSetting(key as never);
        renderer.setSetting(key as never, SIGMA_SETTINGS[key] as never);
      }
      renderer.setCustomBBox({ x: [-1, 1], y: [-1, 1] });
      this.bindHandlers(renderer);
      // A pinned ?gpu= tier caps the backing store from the first frame.
      if (this.budget.tier > 0) capBacking(renderer, GPU_TIERS[this.budget.tier]!.backing);
      this.resize();
      // Exit stopped a pending layout poll; pick it back up.
      if (!this.layoutFinal && this.layoutSource && this.layoutErrors < LAYOUT_MAX_ERRORS) void this.loadLayout(this.layoutSource);
    }
    const index = noteId ? this.host.store.indexOf(noteId) : -1;
    const home = index >= 0 ? this.comp[index]! : -1;
    this.selected = home >= 0 ? index : -1;
    this.scope = scope === "pair" && this.pair ? "pair" : home > 0 ? "group" : "all";
    this.hover = -1;
    this.setFrame(this.scope === "group" ? home : 0);
    this.populate();
    this.update();
    if (this.ready) this.placeCamera();
    this.start();
  }

  /** The entrance camera: the selection, the crossing, or a single pullback to the main group. */
  private placeCamera(): void {
    const camera = this.host.renderer()?.getCamera();
    if (!camera) return;
    this.cancelEntrance();
    if (this.selected >= 0) camera.setState(this.selectionCamera(this.selected, this.scope === "group"));
    else if (this.scope === "pair") camera.setState(this.pairCamera());
    else {
      // Open close enough to see single notes, then pull back once to the main group.
      camera.setState(this.cameraFor({ x: 0, y: 0 }, 0.55));
      this.entranceFrame = requestAnimationFrame(() => {
        this.entranceFrame = 0;
        this.move(this.cameraFor({ x: 0, y: 0 }, FIT_RATIO, 0.118), MS.fit);
      });
    }
  }

  /** Hand the renderer back. The Sigma graph is cleared so no view coordinates leak. */
  exit(): void {
    if (!this.active) return;
    this.active = false;
    cancelAnimationFrame(this.frameRequest);
    this.frameRequest = 0;
    this.cancelEntrance();
    this.stopLayoutPolling();
    const renderer = this.host.renderer();
    if (renderer) {
      renderer.setCustomBBox(null);
      capBacking(renderer, null);
      for (const key of Object.keys(this.saved) as SettingKey[]) renderer.setSetting(key as never, this.saved[key] as never);
    }
    this.saved = {};
    this.host.graph.clear();
    this.host.picker.close();
    this.labels = [];
    this.el.labels.replaceChildren();
    for (const canvas of [this.el.fieldCanvas, this.el.links]) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  }

  /** Pause drawing while another view covers the graph. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!this.active) return;
    if (visible) {
      this.resize();
    } else {
      cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
      this.cancelEntrance();
    }
  }

  get selectedId(): string | null {
    return this.selected >= 0 ? this.host.store.idAt(this.selected) : null;
  }

  /** The busiest crossing for Bridges and Path: other side first, then the selected side. */
  get crossing(): { clusters: [number, number]; leaders: [number, number] } | null {
    return this.pair ? { clusters: [...this.pair.clusters], leaders: [...this.pair.leaders] } : null;
  }

  private bindHandlers(renderer: Sigma<N, E>): void {
    if (this.boundRenderers.has(renderer)) return;
    this.boundRenderers.add(renderer);
    const index = (node: string) => this.host.store.indexOf(node);
    renderer.on("enterNode", ({ node }) => this.active && this.preview(index(node)));
    renderer.on("leaveNode", () => this.active && this.preview(-1));
    renderer.on("clickNode", ({ node }) => this.active && this.focus(index(node)));
    renderer.on("clickStage", () => this.active && this.showAll(true));
    renderer.on("doubleClickNode", ({ node, event }) => {
      if (!this.active) return;
      event.preventSigmaDefault();
      this.host.exploreNeighborhood(node);
    });
    renderer.getCamera().on("updated", () => (this.lastMove = performance.now()));
    // Sigma re-renders on camera moves and refreshes; the overlays follow it.
    renderer.on("afterRender", () => {
      if (!this.active) return;
      this.dirty = true;
      this.start();
    });
  }

  /**
   * Fill Sigma with the shown notes only. The light image is built from the framed
   * component: a smaller group lights alone, and the crossing keeps the main group's
   * light behind it, dimmed to 34% by paintField, so the pair reads against the vault.
   */
  private populate(): void {
    const { graph, store } = this.host;
    graph.clear();
    if (!this.ready) return;
    const pair = this.scope === "pair" ? this.pair : null;
    const members = pair ? pair.notes : (this.groups[this.frame] ?? []);
    for (const i of members) {
      const s = this.strength[i]!;
      const id = store.idAt(i);
      graph.addNode(id, {
        ...store.getNodeAttributes(id),
        x: this.px[i]!,
        y: this.py[i]!,
        size: pair ? 1.4 + 17 * s : (0.64 + 6 * s) * (this.wikiDegree[i] === 1 ? 0.84 : 1),
        color: pair ? PAIR_COLORS[store.getNodeAttribute(id, "clusterId") === pair.clusters[0] ? 0 : 1] : this.color(i),
        zIndex: s,
        fixed: false,
      });
    }
    // Main group: hub links. Smaller group: every link. Pair: links of the other leader;
    // the selected leader's links are the arrows on the overlay.
    let edges: Array<[number, number]>;
    let color = HUB_EDGE;
    if (pair) {
      const [other, lead] = pair.leaders;
      edges = pair.links.filter(([a, b]) => (a === other || b === other) && a !== lead && b !== lead);
    } else if (this.scope === "group") {
      color = GROUP_EDGE;
      edges = [];
      const { src, dst, type, count } = store.edges;
      const wikilink = store.edgeTypeNames.indexOf("wikilink");
      for (let k = 0; k < count; k++) if (type[k] === wikilink && this.comp[src[k]!] === this.frame) edges.push([src[k]!, dst[k]!]);
    } else {
      edges = this.hubEdges.filter(([a]) => this.comp[a] === this.frame);
    }
    for (const [a, b] of edges) {
      const s = store.idAt(a);
      const t = store.idAt(b);
      if (a !== b && !graph.hasEdge(s, t) && !graph.hasEdge(t, s)) graph.addEdge(s, t, { edgeType: "wikilink", edgeTypes: ["wikilink"], label: "Links", weight: 1, color, size: 1 } as unknown as E);
    }
    const links = pair ? pair.links.length : (this.groupLinks[this.frame] ?? 0);
    const status = members.length
      ? `${num(members.length)} notes · ${num(links)} wikilinks · ${num(graph.size)} base connections`
      : "No wikilinks in this vault";
    this.el.status.textContent = this.layoutFinal ? status : `${status} · arranging`;
    this.el.fitGroup.hidden = this.scope !== "group";
    this.host.renderer()?.refresh();
  }

  /** Wikilink neighbors of note i in one direction, from the store's incidence. */
  private linked(i: number, direction: "out" | "in"): number[] {
    const { store } = this.host;
    const id = store.idAt(i);
    const result = new Set<number>();
    const pair = this.scope === "pair" ? this.pair : null;
    const home = store.getNodeAttribute(id, "clusterId");
    store.forEachEdge(id, (_edge, attrs, source, target) => {
      if (attrs.edgeType !== "wikilink") return;
      if (direction === "out" ? source !== id : target !== id) return;
      const other = direction === "out" ? target : source;
      if (other === id) return;
      if (pair) {
        const c = store.getNodeAttribute(other, "clusterId");
        if (c === home || (c !== pair.clusters[0] && c !== pair.clusters[1])) return;
      }
      result.add(store.indexOf(other));
    });
    return [...result].sort((a, b) => this.rank[a]! - this.rank[b]!);
  }

  private point(i: number): Point {
    return { x: this.px[i]!, y: this.py[i]! };
  }

  /** Sigma camera state centered on a view point, nudged right to clear the margin. */
  private cameraFor(p: Point, ratio: number, offset = 0.085): CameraTarget {
    return { x: (p.x + 1) / 2 - ratio * offset, y: (p.y + 1) / 2, ratio, angle: 0 };
  }

  /**
   * Center a selection. Entering a smaller group fits the group inside the plot. When a
   * few distant leaves would shrink the rest to a point, it fits the chosen note and its
   * nearest 90% of members instead; Fit entire group shows the rest.
   */
  private selectionCamera(i: number, entering: boolean): CameraTarget {
    const p = this.point(i);
    if (this.scope === "pair") return this.cameraFor(p, Math.min(this.host.renderer()?.getCamera().ratio ?? PAIR_RATIO, PAIR_RATIO), 0.11);
    if (this.scope === "all") return this.cameraFor(p, 0.55, 0.11);
    if (!entering) return this.cameraFor(p, 0.29, 0.11);
    const members = this.groups[this.frame]!;
    const whole = this.fitCamera(members);
    const near = members
      .map((j) => [j, Math.hypot(this.px[j]! - p.x, this.py[j]! - p.y)] as const)
      .sort((a, b) => a[1] - b[1])
      .slice(0, Math.max(1, Math.ceil(0.9 * members.length)))
      .map(([j]) => j);
    const local = this.fitCamera([i, ...near]);
    return whole.ratio <= local.ratio * 2 ? whole : local;
  }

  /** The plot area in viewport pixels: right of the margin, between header and footer. */
  private plotRect() {
    const left = this.el.art.getBoundingClientRect().left + 300;
    return { left, top: 78, right: window.innerWidth - 34, bottom: window.innerHeight - 60 };
  }

  /** A camera that fits these notes' marks and labels inside the plot area. */
  private fitCamera(notes: number[]): CameraTarget {
    const renderer = this.host.renderer();
    let x0 = Infinity;
    let x1 = -Infinity;
    let y0 = Infinity;
    let y1 = -Infinity;
    for (const i of notes) {
      x0 = Math.min(x0, (this.px[i]! + 1) / 2);
      x1 = Math.max(x1, (this.px[i]! + 1) / 2);
      y0 = Math.min(y0, (this.py[i]! + 1) / 2);
      y1 = Math.max(y1, (this.py[i]! + 1) / 2);
    }
    if (!renderer || !notes.length) return { x: 0.5, y: 0.5, ratio: GROUP_FIT_RATIO, angle: 0 };
    // Pixels per framed-graph unit at ratio 1, measured from Sigma rather than assumed.
    const base = { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
    const o = renderer.framedGraphToViewport({ x: 0.5, y: 0.5 }, { cameraState: base });
    const kx = (renderer.framedGraphToViewport({ x: 0.6, y: 0.5 }, { cameraState: base }).x - o.x) / 0.1;
    const ky = (renderer.framedGraphToViewport({ x: 0.5, y: 0.6 }, { cameraState: base }).y - o.y) / 0.1;
    // Room for the selection mark and a label beside it.
    const pad = { x: 150, y: 36 };
    const area = this.plotRect();
    const w = Math.max(80, area.right - area.left - 2 * pad.x);
    const h = Math.max(80, area.bottom - area.top - 2 * pad.y);
    const ratio = Math.min(SIGMA_SETTINGS.maxCameraRatio, Math.max(SIGMA_SETTINGS.minCameraRatio, ((x1 - x0) * Math.abs(kx)) / w, ((y1 - y0) * Math.abs(ky)) / h));
    const ax = (area.left + area.right) / 2;
    const ay = (area.top + area.bottom) / 2;
    return { x: (x0 + x1) / 2 - ((ax - o.x) * ratio) / kx, y: (y0 + y1) / 2 - ((ay - o.y) * ratio) / ky, ratio, angle: 0 };
  }

  private pairCamera(): CameraTarget {
    const [a, b] = this.pair!.leaders;
    return this.cameraFor({ x: (this.px[a]! + this.px[b]!) / 2, y: (this.py[a]! + this.py[b]!) / 2 + 0.04 }, PAIR_RATIO, 0.14);
  }

  private move(target: CameraTarget, ms: number): void {
    const camera = this.host.renderer()?.getCamera();
    if (!camera) return;
    this.cancelEntrance();
    if (reducedMotion()) camera.setState(target);
    else void camera.animate(target, { duration: ms, easing: "quadraticInOut" });
  }

  private zoom(factor: number): void {
    const camera = this.host.renderer()?.getCamera();
    if (camera) this.move({ ratio: Math.min(2.3, Math.max(0.035, camera.ratio * factor)) }, MS.zoom);
  }

  /** The main group, unselected, fitted. */
  showAll(commit = false): void {
    if (!this.active) return;
    const rescope = this.scope !== "all" || this.frame !== 0;
    this.selected = this.hover = -1;
    this.scope = "all";
    if (rescope) {
      this.setFrame(0);
      this.populate();
    }
    this.update();
    this.move(this.cameraFor({ x: 0, y: 0 }, FIT_RATIO, 0.118), MS.fit);
    if (commit) this.host.committed();
  }

  /** Select a note, switching to its group. A note with no wikilink opens in the reader. */
  focus(i: number): void {
    if (!this.active || i < 0) return;
    const { store } = this.host;
    const home = this.comp[i]!;
    if (home < 0) {
      this.host.openNote(store.idAt(i));
      return;
    }
    const stays = this.scope === "pair" ? this.host.graph.hasNode(store.idAt(i)) : home === this.frame;
    if (!stays) {
      this.scope = home === 0 ? "all" : "group";
      this.setFrame(home);
      this.populate();
    }
    this.hover = -1;
    this.selected = i;
    this.update();
    this.move(this.selectionCamera(i, !stays), MS.select);
    const out = this.linked(i, "out").length;
    const back = this.linked(i, "in").length;
    this.host.announce(`${this.title(i)}: ${out} outgoing, ${back} backlinks.`);
    this.host.committed();
  }

  /**
   * Replay a history entry's scope and selection. The entry's scope is applied before the
   * note, so a note that both the crossing and the main group contain lands in the scope
   * the entry recorded.
   */
  restore(noteId: string | null, scope: "all" | "pair"): void {
    if (!this.active) return;
    if (scope === "pair" && this.pair) this.compare();
    else if (this.scope === "pair") {
      this.scope = "all";
      this.setFrame(0);
      this.populate();
    }
    const index = noteId ? this.host.store.indexOf(noteId) : -1;
    if (index >= 0) this.focus(index);
    else if (scope !== "pair") this.showAll();
  }

  /** Select a note by id, as search and history do. */
  focusId(id: string): void {
    this.focus(this.host.store.indexOf(id));
  }

  /** Narrow the main group's coordinates to the busiest crossing. */
  compare(): void {
    if (!this.active || !this.pair) return;
    this.scope = "pair";
    this.setFrame(0);
    this.populate();
    this.hover = -1;
    this.selected = this.pair.leaders[1];
    this.update();
    this.move(this.pairCamera(), MS.pair);
    this.host.committed();
  }

  private preview(i: number): void {
    const camera = this.host.renderer()?.getCamera();
    if (i === this.hover || camera?.isAnimated()) return;
    this.hover = i;
    this.fxStart = performance.now();
    this.dirty = true;
    this.host.renderer()?.getContainer().style.setProperty("cursor", i >= 0 ? "pointer" : "grab");
    const shown = i >= 0 ? i : this.selected;
    this.el.title.textContent = shown >= 0 ? this.title(shown) : this.host.vaultName();
    this.el.detail.textContent = this.stats(shown);
    this.start();
  }

  private stats(i: number): string {
    if (i < 0) return `${num(this.n)} notes`;
    return `${num(this.linked(i, "out").length)} outgoing · ${num(this.linked(i, "in").length)} backlinks`;
  }

  private noteButton(i: number): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.note = this.host.store.idAt(i);
    button.textContent = this.title(i);
    button.title = this.title(i);
    button.addEventListener("mouseenter", () => this.preview(i));
    button.addEventListener("mouseleave", () => this.preview(-1));
    button.addEventListener("focus", () => this.preview(i));
    button.addEventListener("blur", () => this.preview(-1));
    button.addEventListener("click", () => this.focus(i));
    return button;
  }

  /** Jump targets: the selection's outgoing links (else its peers), or PageRank leaders and the crossing. */
  private jumps(): number[] {
    const i = this.selected;
    if (i >= 0) {
      const out = this.linked(i, "out");
      return (out.length ? out : this.linked(i, "in")).slice(0, 5);
    }
    const lead = this.scope === "group" ? this.groups[this.frame]!.slice(0, 5) : [...this.byRank.subarray(0, 3)];
    const crossing = this.pair && this.scope !== "group" ? [this.pair.leaders[1], this.pair.leaders[0]] : [];
    return [...new Set([...lead, ...crossing])];
  }

  /** Rebuild the margin, the entrances and the landmark labels. */
  private update(): void {
    const { el } = this;
    const pair = this.scope === "pair" ? this.pair : null;
    el.main.classList.toggle("current-scope", this.scope !== "group");
    el.small.classList.toggle("current-scope", this.scope === "group");
    el.main.setAttribute("aria-pressed", String(this.scope !== "group"));
    el.small.setAttribute("aria-pressed", String(this.scope === "group"));
    el.crossing.setAttribute("aria-pressed", String(!!pair));
    el.title.textContent = this.selected >= 0 ? this.title(this.selected) : this.host.vaultName();
    el.detail.textContent = this.stats(this.selected);
    el.read.hidden = el.explore.hidden = this.selected < 0;
    el.crossing.hidden = !this.pair || (this.selected >= 0 && !pair);
    const jumps = this.jumps();
    el.related.replaceChildren(...jumps.map((i) => this.noteButton(i)));

    const graph = this.host.graph;
    const leaders = this.scope === "group" ? this.groups[this.frame]!.slice(0, 25) : [...this.byRank.subarray(0, 25)];
    const candidates = [
      this.selected,
      ...(this.pair ? [this.pair.leaders[1], this.pair.leaders[0]] : []),
      ...(pair ? this.linked(pair.leaders[1], "out") : jumps),
      ...leaders,
    ];
    const seen = new Set<number>();
    const limit = pair ? 9 : MAX_LABELS;
    const picked = candidates.filter((i) => {
      if (i < 0 || seen.has(i) || seen.size >= limit || !graph.hasNode(this.host.store.idAt(i))) return false;
      const title = this.title(i);
      if (i !== this.selected && (title.startsWith("_") || title.length >= 22)) return false;
      seen.add(i);
      return true;
    });
    this.labels = picked.map((i) => {
      const button = this.noteButton(i);
      const title = this.title(i);
      if (title.length > 28) button.textContent = `${title.slice(0, 27)}…`;
      const rank = this.rank[i]!;
      if (i === this.selected || (this.selected < 0 && rank < 4)) button.className = "primary";
      button.style.fontSize = `${i === this.selected ? 18 : rank < 5 ? 17 : 14}px`;
      return { i, button, w: 0, h: 0 };
    });
    el.labels.replaceChildren(...this.labels.map((label) => label.button));
    this.dirty = true;
    this.fxStart = performance.now();
    this.start();
  }

  /** An opaque, searchable list of notes from the shared picker. */
  private choose(title: string, rows: number[], detail: (i: number) => string, select: (i: number) => void): void {
    const { store } = this.host;
    this.host.picker.choose(title, rows, {
      label: (i) => this.title(i),
      detail,
      search: (i) => `${this.title(i)} ${store.idAt(i)}`,
      select,
    });
  }

  private resize(): void {
    if (!this.active || !this.visible) return;
    const ratio = Math.min(window.devicePixelRatio || 1, GPU_TIERS[this.budget.tier]!.backing);
    for (const canvas of [this.el.fieldCanvas, this.el.links]) {
      canvas.width = Math.round(window.innerWidth * ratio);
      canvas.height = Math.round(window.innerHeight * ratio);
      canvas.getContext("2d")!.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    this.dirty = true;
    this.start();
  }

  private project(i: number): Point {
    const renderer = this.host.renderer()!;
    return renderer.graphToViewport(this.point(i));
  }

  private positionLabels(): void {
    const taken: Array<[number, number, number, number]> = [];
    const margin = this.el.art.getBoundingClientRect().left + 300;
    for (const label of this.labels) {
      // Measure once the layer is displayed; a hidden layer reports zero.
      if (!label.w) {
        label.w = label.button.offsetWidth;
        label.h = label.button.offsetHeight;
      }
      const { i, button, w, h } = label;
      const p = this.project(i);
      const r = i === this.selected ? 20 : 10;
      const choices: Array<[number, number]> = [
        [p.x + r, p.y - h / 2],
        [p.x - r - w, p.y - h / 2],
        [p.x - w / 2, p.y - r - h],
        [p.x - w / 2, p.y + r],
      ];
      let placed = false;
      for (const [x, y] of choices) {
        if (x < margin || x + w > window.innerWidth - 24 || y < 78 || y + h > window.innerHeight - 60) continue;
        if (taken.some(([a, c, e, f]) => x < e + 7 && x + w > a - 7 && y < f + 5 && y + h > c - 5)) continue;
        taken.push([x, y, x + w, y + h]);
        button.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
        placed = true;
        break;
      }
      button.style.visibility = placed ? "visible" : "hidden";
    }
  }

  private paintField(): void {
    const ctx = this.el.fieldCanvas.getContext("2d")!;
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    const image = this.ready ? this.field() : null;
    if (!image) return;
    const renderer = this.host.renderer()!;
    const a = renderer.graphToViewport({ x: -1, y: 1 });
    const b = renderer.graphToViewport({ x: 1, y: -1 });
    ctx.globalAlpha = this.scope === "pair" ? 0.34 : this.selected >= 0 ? 0.65 : 1;
    ctx.drawImage(image, a.x, a.y, b.x - a.x, b.y - a.y);
    ctx.globalAlpha = 1;
  }

  private moving(time: number): boolean {
    return time - this.lastMove < 120 || this.host.renderer()?.getCamera().isAnimated() === true;
  }

  /** Rebuild the light image and backing stores at the new tier's detail. */
  private applyTier(): void {
    const tier = this.budget.tier;
    this.el.art.dataset.gpuTier = String(tier);
    this.fields.clear();
    capBacking(this.host.renderer(), tier > 0 ? GPU_TIERS[tier]!.backing : null);
    this.resize();
  }

  private start(): void {
    if (this.active && this.visible && !this.frameRequest) this.frameRequest = requestAnimationFrame((time) => this.animate(time));
  }

  private animate(time: number): void {
    this.frameRequest = 0;
    if (!this.active || !this.host.renderer()) return;
    const moving = this.moving(time);
    if (moving && this.lastFrame && time - this.lastFrame < 250 && this.budget.record(time - this.lastFrame)) this.applyTier();
    this.lastFrame = time;
    const target = this.hover >= 0 ? this.hover : this.selected;
    const reduced = reducedMotion();
    if (this.dirty) {
      this.paintField();
      this.positionLabels();
    }
    if (!this.dirty && (target < 0 || reduced)) return;
    this.dirty = false;
    const ink = this.el.links.getContext("2d")!;
    ink.clearRect(0, 0, window.innerWidth, window.innerHeight);
    // Lower tiers hold the pulses still while the camera moves.
    const still = reduced || (moving && this.budget.tier > 0);
    if (target >= 0 && this.host.graph.hasNode(this.host.store.idAt(target))) this.drawNeighborhood(ink, target, time, still);
    if (target >= 0 && !reduced) this.start();
  }

  private drawNeighborhood(ink: CanvasRenderingContext2D, center: number, time: number, reduced: boolean): void {
    const incoming = this.linked(center, "in").slice(0, this.scope === "pair" ? MAX_IN_PAIR : MAX_IN);
    const outgoing = this.linked(center, "out").slice(0, MAX_OUT);
    const origin = this.project(center);
    const phase = (k: number) => (reduced ? 0.65 : ((time - this.fxStart) / 1700 + k * 0.211) % 1);
    ink.save();
    ink.globalAlpha = 0.65;
    incoming.forEach((i, k) => {
      const end = this.project(i);
      stroke(ink, end, origin, PEER, phase(k), false);
      disc(ink, end.x, end.y, 3, PEER);
    });
    ink.globalAlpha = 1;
    ink.shadowColor = LINK;
    ink.shadowBlur = 10;
    outgoing.forEach((i, k) => {
      const end = this.project(i);
      stroke(ink, origin, end, LINK, phase(k), true);
      disc(ink, end.x, end.y, 3, LINK);
    });
    ink.restore();
    disc(ink, origin.x, origin.y, 12, LINK);
    disc(ink, origin.x, origin.y, 6, FIELD);
  }
}

/**
 * Cap Sigma's backing scale. Sigma re-reads devicePixelRatio on every resize, so the cap is
 * an accessor on the renderer instance; `null` removes it.
 */
function capBacking(renderer: { resize(force?: boolean): unknown; refresh(): unknown } | null, cap: number | null): void {
  if (!renderer) return;
  const target = renderer as unknown as { pixelRatio: number };
  if (cap === null) {
    if (!Object.hasOwn(target, "pixelRatio")) return;
    delete (target as { pixelRatio?: number }).pixelRatio;
  }
  else Object.defineProperty(target, "pixelRatio", { configurable: true, get: () => Math.min(window.devicePixelRatio || 1, cap), set: () => {} });
  renderer.resize(true);
  renderer.refresh();
}

function disc(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
}

/** A bent link with a moving marker at t: an arrowhead when loud, a dot otherwise. */
function stroke(ink: CanvasRenderingContext2D, a: Point, b: Point, color: string, t: number, loud: boolean): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const m = { x: a.x + dx * 0.5 - dy * BEND, y: a.y + dy * 0.5 - dx * BEND };
  ink.beginPath();
  ink.moveTo(a.x, a.y);
  ink.quadraticCurveTo(m.x, m.y, b.x, b.y);
  ink.strokeStyle = color;
  ink.lineWidth = loud ? 2 : 1;
  ink.stroke();
  const v = 1 - t;
  const x = v * v * a.x + 2 * v * t * m.x + t * t * b.x;
  const y = v * v * a.y + 2 * v * t * m.y + t * t * b.y;
  if (!loud) {
    disc(ink, x, y, 2, color);
    return;
  }
  ink.save();
  ink.translate(x, y);
  ink.rotate(Math.atan2(v * (m.y - a.y) + t * (b.y - m.y), v * (m.x - a.x) + t * (b.x - m.x)));
  ink.fillStyle = color;
  ink.beginPath();
  ink.moveTo(6, 0);
  ink.lineTo(-4, -4);
  ink.lineTo(-4, 4);
  ink.closePath();
  ink.fill();
  ink.restore();
}
