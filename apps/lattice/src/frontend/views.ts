import type { ClientGraphStore } from "./graph-store";
import { escapeHtml } from "../shared/wire";
import { communityColor, reducedMotion } from "./theme";
import { isTruncatedNote, renderNoteMarkdown, truncationNotice } from "./note-markdown";
import type { Picker } from "./picker";
import { VaultIndex, type BridgeRow, type IndexNodeAttrs } from "./vault-index";

/**
 * Bridges, Reader, Path and Data: the four Lattice pages beside Graph. Each renders into
 * one panel from a VaultIndex built once per graph generation. Data virtualizes its rows,
 * so a 30k-note vault costs only the rows on screen.
 */

export type PageName = "bridges" | "reader" | "path" | "datalab";
export type Origin = "graph" | "bridges" | "path" | "datalab";

export interface ViewNodeAttrs extends IndexNodeAttrs {
  degree: number;
  clusteringCoeff: number | null;
  wordCount: number;
  modified: number;
  nodeIndex?: number;
}

export interface ExtendedMetrics {
  betweenness: number[];
  eigenvector: number[];
  hubs: number[];
  approximate?: boolean;
  sampledSources?: number;
}

export interface ViewsHost {
  store: ClientGraphStore<ViewNodeAttrs>;
  picker: Picker;
  /** The busiest community crossing, other side first, and each side's leader. */
  crossing(): { clusters: [number, number]; leaders: [number, number] } | null;
  graphSelection(): string | null;
  obsidianUrl(id: string): string;
  fetchNote(id: string): Promise<Response>;
  resolveWikilink(target: string): string | null;
  extended(): { data: ExtendedMetrics | null; loading: boolean; error: boolean };
  requestExtended(): void;
  /** Show a page or Graph; the host updates tabs and history. */
  navigate(page: PageName | "graph"): void;
  /** A committed selection changed; the host writes history. */
  committed(): void;
  announce(message: string): void;
}

const MINT = "#70ffe1";
const AMBER = "#ffab65";
const QUIET = "#659be1";
const ROUTE = "#486c9e";
const STOP = "#92b5ec";
const REMAINDER = "#829abd";
const FIELD = "#05071a";
const ROW_IDLE = "#9bbceb";
const SHOWN_ROWS = 8;
const MAX_DRAWN_ROUTES = 8;
const OVERSCAN = 8;

const num = (value: number | bigint) => value.toLocaleString("en-US");
const esc = escapeHtml;
const CHEVRON = `<svg class="lv-chevron" viewBox="0 0 12 8" aria-hidden="true"><path d="M1 1.5l5 5 5-5"/></svg>`;
const cut = (text: string) => `<span class="cut" title="${esc(text)}">${esc(text)}</span>`;
const path = (d: string, color: string, width: number, opacity = 1) =>
  `<path d="${d}" stroke="${color}" stroke-width="${width.toFixed(2)}" opacity="${opacity}" fill="none"/>`;
const dot = (x: number, y: number, r: number, color: string) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}"/>`;
/** Duplicate only the highlighted geometry into a blurred, screen-blended underlay. */
const bloom = (geometry: string) => `<g class="lv-bloom">${geometry}</g>${geometry}`;
const svg = (w: number, h: number, body: string) =>
  `<svg class="lv-art" aria-hidden="true" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${body}</svg>`;
const ORIGIN_LABEL: Record<Origin, string> = { graph: "Graph", bridges: "Bridges", path: "Path", datalab: "Data" };

/** One moving point per direction present; it shows direction, never volume. */
function pulse(d: string, color: string, reverse: boolean, delay: number, seconds = 1.7, r = 3.5): string {
  if (reducedMotion()) return "";
  return `<circle r="${r}" fill="#fff" stroke="${color}" stroke-width="2"><animateMotion path="${d}" dur="${seconds}s" begin="-${delay.toFixed(2)}s" keyPoints="${reverse ? "1;0" : "0;1"}" keyTimes="0;1" calcMode="linear" repeatCount="indefinite"/></circle>`;
}

/** Quote a CSV cell; a leading formula character is neutralized with an apostrophe. */
export function csvCell(value: unknown): string {
  const text = String(value ?? "").replace(/^(\s*[=+\-@\t\r])/, "'$1");
  return `"${text.replaceAll('"', '""')}"`;
}

/** First and last (exclusive) row to render for a scroll position, with overscan. */
export function rowWindow(scrollTop: number, viewport: number, rowHeight: number, total: number, overscan = OVERSCAN): [number, number] {
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const last = Math.min(total, Math.ceil((scrollTop + viewport) / rowHeight) + overscan);
  return [Math.min(first, last), last];
}

interface Column {
  key: string;
  label: string;
  /** Hidden until chosen in Columns. */
  optional?: boolean;
  extended?: "betweenness" | "eigenvector" | "hubs";
  digits?: number;
}

const COLUMNS: Column[] = [
  { key: "rank", label: "Rank" },
  { key: "title", label: "Note" },
  { key: "neighbors", label: "Neighbors by community" },
  { key: "back", label: "Backlinks" },
  { key: "out", label: "Outgoing" },
  { key: "degree", label: "Degree" },
  { key: "cc", label: "Clustering", digits: 4 },
  { key: "pr", label: "PageRank", digits: 6 },
  { key: "betweenness", label: "Betweenness", optional: true, extended: "betweenness", digits: 6 },
  { key: "eigenvector", label: "Eigenvector", optional: true, extended: "eigenvector", digits: 6 },
  { key: "hubs", label: "HITS hub", optional: true, extended: "hubs", digits: 6 },
  { key: "words", label: "Words", optional: true },
  { key: "modified", label: "Modified", optional: true },
];

export class Views {
  page: PageName | null = null;
  origin: Origin = "graph";
  private host: ViewsHost;
  private root: HTMLElement;
  private index: VaultIndex | null = null;
  private generation = 0;

  // Bridges
  private pair: [number, number] | null = null;
  private pinned = -1;
  // Reader
  private note = -1;
  // Path
  private from = -1;
  private to = -1;
  private routeIndex = 0n;
  // Data
  private folder: string | null = null;
  private filter = "";
  private sort = "pr";
  private desc = true;
  private shown = new Set(COLUMNS.filter((c) => !c.optional).map((c) => c.key));
  private picked = -1;
  private order: number[] = [];
  private painted: [number, number] = [-1, -1];
  private rowHeight = 40;
  private strips = new Map<number, ReturnType<VaultIndex["strip"]>>();
  private paintRequest = 0;
  private filterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: ViewsHost, root: HTMLElement) {
    this.host = host;
    this.root = root;
    window.matchMedia?.("(prefers-reduced-motion: reduce)").addEventListener?.("change", () => this.render());
    window.addEventListener("resize", () => {
      if (this.page === "datalab") this.paintRows(true);
    });
    root.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.page === "bridges" && !this.host.picker.open) this.drawBridge(this.pinned);
    });
  }

  /**
   * Adopt a new graph generation. Note indices shift when notes are added or removed, so
   * every selection is carried across by note id: a note that still exists stays
   * selected, a deleted one clears. Community ids are renumbered by the rebuild, so a
   * chosen pair is kept only while it still names two linked communities.
   */
  reset(): void {
    const old = this.index;
    const id = (i: number) => (old && i >= 0 && i < old.n ? old.id(i) : null);
    const keep = { pinned: id(this.pinned), note: id(this.note), from: id(this.from), to: id(this.to), picked: id(this.picked) };
    this.index = null;
    this.strips.clear();
    this.generation++;
    this.clearFilterTimer();
    const at = (noteId: string | null) => (noteId === null ? -1 : this.vault.indexOf(noteId));
    this.pinned = at(keep.pinned);
    this.note = at(keep.note);
    this.from = at(keep.from);
    this.to = at(keep.to);
    this.picked = at(keep.picked);
    if (this.pair && !this.linkedPair(this.pair[0], this.pair[1])) this.pair = null;
    if (this.page) this.render();
  }

  /** True for two distinct communities with at least one wikilink between them. */
  private linkedPair(a: number, b: number): boolean {
    const v = this.vault;
    return a !== b && v.members.has(a) && v.members.has(b) && v.bridges(a, b).pairs > 0;
  }

  /** The Graph selection's index, or -1 when nothing is selected or it was deleted. */
  private selectionIndex(): number {
    const selected = this.host.graphSelection();
    return selected ? this.vault.indexOf(selected) : -1;
  }

  /** The Graph selection when it still exists, else the top-ranked note. */
  private fallbackNote(): number {
    const selected = this.selectionIndex();
    return selected >= 0 ? selected : this.vault.byRank[0]!;
  }

  private clearFilterTimer(): void {
    if (this.filterTimer !== null) clearTimeout(this.filterTimer);
    this.filterTimer = null;
  }

  private get vault(): VaultIndex {
    if (!this.index) this.index = new VaultIndex(this.host.store);
    return this.index;
  }

  private valid(i: number): boolean {
    return i >= 0 && i < this.vault.n;
  }

  show(page: PageName): void {
    this.page = page;
    this.root.hidden = false;
    this.render();
  }

  hide(): void {
    this.page = null;
    this.clearFilterTimer();
    this.root.hidden = true;
    this.root.replaceChildren();
    cancelAnimationFrame(this.paintRequest);
    this.paintRequest = 0;
  }

  /** Open a note in Reader; the origin stays the page the reader came from. */
  read(id: string, origin?: Origin): void {
    const i = this.vault.indexOf(id);
    if (i < 0) return;
    if (origin) this.origin = origin;
    else if (this.page && this.page !== "reader") this.origin = this.page;
    this.note = i;
    this.host.navigate("reader");
  }

  /** URL parameters for the current page; `row` is the only non-navigation key. */
  params(): Record<string, string> {
    const v = this.vault;
    const id = (i: number) => (this.valid(i) ? v.id(i) : null);
    const out: Record<string, string | null> = {};
    if (this.page === "bridges" && this.pair) {
      out.pair = this.pair.join(",");
      out.note = id(this.pinned);
    } else if (this.page === "reader") {
      out.note = id(this.note);
      out.origin = this.origin;
    } else if (this.page === "path") {
      out.from = id(this.from);
      out.to = id(this.to);
      if (this.routeIndex > 0n) out.route = this.routeIndex.toString();
    } else if (this.page === "datalab") {
      if (this.folder !== null) out.folder = this.folder || "/";
      out.row = id(this.picked);
    }
    return Object.fromEntries(Object.entries(out).filter(([, value]) => value)) as Record<string, string>;
  }

  /** Adopt a history entry's parameters before the page renders. */
  restore(page: PageName, url: URLSearchParams): void {
    const v = this.vault;
    const at = (key: string) => {
      const value = url.get(key);
      return value ? v.indexOf(value) : -1;
    };
    if (page === "bridges") {
      const match = /^(\d+),(\d+)$/.exec(url.get("pair") ?? "");
      const pair = match ? [Number(match[1]), Number(match[2])] as const : null;
      this.pair = pair && this.linkedPair(pair[0], pair[1]) ? [pair[0], pair[1]] : null;
      this.pinned = at("note");
    } else if (page === "reader") {
      this.note = at("note");
      const origin = url.get("origin") as Origin | null;
      this.origin = origin && origin in ORIGIN_LABEL ? origin : "graph";
    } else if (page === "path") {
      this.from = at("from");
      this.to = at("to");
      try {
        this.routeIndex = BigInt(url.get("route") ?? "0");
      } catch {
        this.routeIndex = 0n;
      }
    } else {
      const folder = url.get("folder");
      this.folder = folder === null ? null : folder === "/" ? "" : folder;
      this.picked = at("row");
    }
  }

  render(): void {
    if (!this.page) return;
    this.clearFilterTimer();
    if (this.host.picker.open) this.host.picker.close();
    cancelAnimationFrame(this.paintRequest);
    this.paintRequest = 0;
    this.root.className = `lattice-view lv-${this.page}`;
    if (!this.vault.n) {
      this.root.innerHTML = `<p class="lv-empty">This vault has no notes yet.</p>`;
      return;
    }
    if (this.page === "bridges") this.renderBridges();
    else if (this.page === "reader") void this.renderReader();
    else if (this.page === "path") this.renderPath();
    else this.renderData();
  }

  private foot(left: string, right: string): string {
    return `<footer class="lv-foot"><span>${left}</span><span class="lv-foot-right">${right}</span></footer>`;
  }

  private handle(c: number): string {
    const lead = this.vault.lead.get(c);
    return lead === undefined ? `Community ${c}` : this.vault.title(lead);
  }

  /** A searchable note list; choosing a title opens Reader unless `select` says otherwise. */
  private chooseNotes(title: string, notes: number[], detail: (i: number) => string, select?: (i: number) => void): void {
    const v = this.vault;
    this.host.picker.choose(title, notes, {
      label: (i) => v.title(i),
      detail,
      search: (i) => `${v.title(i)} ${v.id(i)}`,
      select: select ?? ((i) => this.read(v.id(i))),
    });
  }

  // ─── Bridges ──────────────────────────────────────────────────────────────

  private bridgeRows: [BridgeRow[], BridgeRow[]] = [[], []];
  private slots = new Map<number, number>();
  /** The note the ribbons show; redrawing it again is a no-op. */
  private drawn = -1;

  private renderBridges(): void {
    const v = this.vault;
    if (!this.pair) {
      const crossing = this.host.crossing();
      if (crossing) {
        this.pair = [...crossing.clusters];
        if (!this.valid(this.pinned)) this.pinned = crossing.leaders[1];
      }
    }
    if (!this.pair) {
      this.root.innerHTML = `<p class="lv-empty">No two communities share a wikilink yet. Graph lists every linked group.</p>`;
      return;
    }
    const [left, right] = this.pair;
    const bridges = v.bridges(left, right);
    this.bridgeRows = bridges.rows;
    const onSide = (i: number) => bridges.rows.some((side) => side.some((row) => row.i === i));
    if (!onSide(this.pinned)) this.pinned = bridges.rows[1][0]?.i ?? bridges.rows[0][0]?.i ?? -1;
    this.drawn = -1;
    this.root.innerHTML = `<section class="lv-heading lv-bridges-head">
      <button type="button" class="lv-title" data-side="0" title="Choose another community">${cut(this.handle(left))}</button>
      <div class="lv-direction" aria-label="${num(bridges.directed[0])} wikilinks left to right, ${num(bridges.directed[1])} right to left"><b>${num(bridges.directed[0])} →</b> <span>${num(bridges.directed[1])} ←</span></div>
      <button type="button" class="lv-title" data-side="1" title="Choose another community">${cut(this.handle(right))}</button>
    </section>
    <section class="lv-crossing"><div class="lv-names" data-side="0"></div><div class="lv-ribbons"></div><div class="lv-names lv-right" data-side="1"></div></section>
    ${this.foot(`${num(bridges.directed[0] + bridges.directed[1])} wikilinks between ${num(bridges.pairs)} pairs`, `<button type="button" class="lv-peers"></button><button type="button" class="lv-cta"></button>`)}`;
    // The footer buttons persist across previews, so a click that blurs a row still lands.
    this.root.querySelector(".lv-foot-right .lv-cta")!.addEventListener("click", () => {
      if (this.drawn >= 0) this.read(v.id(this.drawn));
    });
    this.root.querySelector(".lv-foot-right .lv-peers")!.addEventListener("click", () => {
      const n = this.drawn;
      if (n < 0) return;
      const side = v.cluster[n] === this.pair![0] ? 0 : 1;
      const row = this.bridgeRows[side].find((r) => r.i === n);
      this.chooseNotes(`Links across the pair · ${v.title(n)}`, row?.peers ?? [], (j) =>
        [v.links(n, j) ? "Outgoing" : "", v.links(j, n) ? "Backlink" : "", v.id(j)].filter(Boolean).join(" · "),
      );
    });
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".lv-title")) {
      button.addEventListener("click", () => this.chooseCommunity(Number(button.dataset.side) as 0 | 1));
    }
    this.arrangeBridges();
  }

  private chooseCommunity(side: 0 | 1): void {
    const v = this.vault;
    const pair = this.pair!;
    const keep = pair[1 - side]!;
    const candidates = v.crossings(keep);
    this.host.picker.choose(`Communities linked with ${this.handle(keep)}`, candidates, {
      label: ([c]) => this.handle(c),
      detail: ([c, links]) => `${num(links)} wikilinks across · ${num(v.members.get(c)?.length ?? 0)} notes`,
      placeholder: "Filter communities",
      select: ([c]) => {
        this.pair = side === 0 ? [c, keep] : [keep, c];
        this.pinned = -1;
        this.render();
        this.host.committed();
      },
    });
  }

  private arrangeBridges(): void {
    const v = this.vault;
    this.slots.clear();
    this.drawn = -1;
    this.bridgeRows.forEach((side, s) => {
      const visible = side.slice(0, SHOWN_ROWS);
      const match = side.find((row) => row.i === this.pinned);
      if (match && !visible.includes(match)) visible[SHOWN_ROWS - 1] = match;
      const rest = side.filter((row) => !visible.includes(row));
      visible.forEach((row, j) => this.slots.set(row.i, j));
      const names = this.root.querySelector<HTMLElement>(`.lv-names[data-side="${s}"]`)!;
      names.innerHTML =
        `<div class="lv-paircap"><span>${num(side.length)} notes</span><span>Peers</span></div>` +
        visible.map((row) => `<button type="button" class="lv-pair" data-i="${row.i}">${cut(v.title(row.i))}<span>${num(row.peers.length)}</span></button>`).join("") +
        (rest.length ? `<button type="button" class="lv-more">${num(rest.length)} more ${rest.length === 1 ? "note" : "notes"} ＋</button>` : "");
      names.querySelector(".lv-more")?.addEventListener("click", () =>
        this.chooseNotes(`More from ${this.handle(this.pair![s]!)}`, rest.map((row) => row.i), (i) => `${num(rest.find((row) => row.i === i)!.peers.length)} peers · ${v.id(i)}`, (i) => {
          this.pinned = i;
          this.arrangeBridges();
          this.host.committed();
        }),
      );
    });
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".lv-pair")) {
      const i = Number(button.dataset.i);
      button.addEventListener("mouseenter", () => this.drawBridge(i));
      button.addEventListener("focus", () => this.drawBridge(i));
      button.addEventListener("mouseleave", () => this.drawBridge(this.pinned));
      button.addEventListener("blur", () => this.drawBridge(this.pinned));
      button.addEventListener("click", () => {
        if (this.pinned === i) return;
        this.pinned = i;
        this.drawBridge(i);
        for (const other of this.root.querySelectorAll<HTMLButtonElement>(".lv-pair")) other.setAttribute("aria-pressed", String(other === button));
        this.host.committed();
      });
      button.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        this.read(v.id(i));
      });
    }
    this.drawBridge(this.pinned);
  }

  private drawBridge(n: number): void {
    const v = this.vault;
    const ribbons = this.root.querySelector<HTMLElement>(".lv-ribbons");
    if (!ribbons || !this.pair || n < 0 || n === this.drawn) return;
    this.drawn = n;
    const side = v.cluster[n] === this.pair[0] ? 0 : 1;
    const opposite = this.pair[1 - side]!;
    const outs = new Set([...v.out(n)].filter((j) => v.cluster[j] === opposite));
    const ins = new Set([...v.in(n)].filter((j) => v.cluster[j] === opposite));
    const slot = (i: number) => this.slots.get(i) ?? SHOWN_ROWS;
    const y = (j: number, k: number) => (j === SHOWN_ROWS ? (k === SHOWN_ROWS ? 454 : 403 + k * 5.3) : 60 + j * 41);
    // Bundle the distinct pairs by displayed row on each side; hidden rows share one slot.
    const bundles = new Map<number, Array<[number, number]>>();
    for (const row of this.bridgeRows[0]) {
      for (const peer of row.peers) {
        const key = slot(row.i) * (SHOWN_ROWS + 1) + slot(peer);
        if (!bundles.has(key)) bundles.set(key, []);
        bundles.get(key)!.push([row.i, peer]);
      }
    }
    let quiet = "";
    let lit = "";
    let signals = "";
    let marks = "";
    for (const [key, pairs] of bundles) {
      const a = Math.floor(key / (SHOWN_ROWS + 1));
      const b = key % (SHOWN_ROWS + 1);
      const u = y(a, b);
      const w = y(b, a);
      const d = `M8 ${u} C270 ${u} 410 ${w} 672 ${w}`;
      const width = Math.sqrt(pairs.length) * 1.95;
      const mine = pairs.filter((pair) => pair.includes(n));
      if (!mine.length) {
        quiet += path(d, QUIET, width, a === SHOWN_ROWS || b === SHOWN_ROWS ? 0.22 : 0.36);
        continue;
      }
      const partner = (pair: [number, number]) => pair[1 - side]!;
      const outgoing = mine.filter((pair) => outs.has(partner(pair))).length;
      lit += path(d, outgoing >= pairs.length / 2 ? MINT : AMBER, Math.max(width, 2.4));
      if (outgoing) signals += pulse(d, MINT, side === 1, (a + b) * 0.19);
      if (mine.some((pair) => ins.has(partner(pair)))) signals += pulse(d, AMBER, side === 0, 0.4);
    }
    for (const [i, j] of this.slots) {
      const hot = i === n;
      const color = hot || outs.has(i) ? MINT : ins.has(i) ? AMBER : ROW_IDLE;
      marks += dot(v.cluster[i] === this.pair[0] ? 6 : 674, y(j, j), hot ? 8 : 4.5, color);
    }
    ribbons.innerHTML = svg(680, 484, quiet + bloom(lit + marks) + signals);
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".lv-pair")) {
      const i = Number(button.dataset.i);
      button.classList.toggle("active", i === n);
      button.classList.toggle("incoming", ins.has(i));
      button.classList.toggle("outgoing", outs.has(i));
      button.setAttribute("aria-pressed", String(i === this.pinned));
    }
    this.root.querySelector(".lv-foot-right .lv-peers")!.innerHTML = `<b>${num(outs.size)} outgoing</b> · <em>${num(ins.size)} ${ins.size === 1 ? "backlink" : "backlinks"}</em>`;
    this.root.querySelector(".lv-foot-right .lv-cta")!.textContent = `Read ${v.title(n)} →`;
  }

  // ─── Reader ───────────────────────────────────────────────────────────────

  private async renderReader(): Promise<void> {
    const v = this.vault;
    if (!this.valid(this.note)) this.note = this.fallbackNote();
    const i = this.note;
    const id = v.id(i);
    const attrs = this.host.store.getNodeAttributes(id);
    const version = ++this.generation;
    const incoming = [...v.in(i)];
    const outgoingAll = [...v.out(i)];
    this.root.innerHTML = `<nav class="lv-crumb" aria-label="Note location">
      <button type="button" class="lv-back">← ${ORIGIN_LABEL[this.origin]}</button><span>/</span>${cut(attrs.folder || "Vault root")}<span>/</span>${cut(attrs.title)}
      <button type="button" class="lv-findpath">Find path →</button><a class="lv-obsidian" href="${esc(this.host.obsidianUrl(id))}">Open in Obsidian ↗</a>
    </nav>
    <section class="lv-page">
      <article tabindex="0" aria-label="${esc(attrs.title)}"><h1>${esc(attrs.title)}</h1><div class="lv-copy">Loading note…</div></article>
      <aside aria-label="Links"><div class="lv-paircap"><span>${num(incoming.length)} ${incoming.length === 1 ? "backlink" : "backlinks"}</span><span>${num(outgoingAll.length)} outgoing ${outgoingAll.length === 1 ? "link" : "links"}</span></div><div class="lv-margin"></div><div class="lv-annotation"></div></aside>
    </section>
    ${this.foot(`${num(attrs.wordCount ?? 0)} words · ${esc(/\.md$/i.test(id) ? id : `${id}.md`)}`, `PageRank ${num(v.rank[i]!)} of ${num(v.n)} · ${num(v.peerCount[i]!)} wikilink ${v.peerCount[i] === 1 ? "neighbor" : "neighbors"}`)}`;
    this.root.querySelector(".lv-back")!.addEventListener("click", () => this.host.navigate(this.origin));
    this.root.querySelector(".lv-findpath")!.addEventListener("click", () => {
      this.from = i;
      if (this.to === i || !this.valid(this.to)) this.to = v.farTarget(i);
      this.routeIndex = 0n;
      this.host.navigate("path");
    });
    // The margin draws before the text arrives; document order refines it after.
    this.drawMargin(i, []);
    const copy = this.root.querySelector<HTMLElement>(".lv-copy")!;
    try {
      const response = await this.host.fetchNote(id);
      if (!response.ok) throw new Error(String(response.status));
      const text = await response.text();
      if (version !== this.generation) return;
      const doc = renderNoteMarkdown(text);
      const first = doc.firstElementChild;
      if (first?.tagName === "H1" && first.textContent?.trim() === attrs.title.trim()) first.remove();
      const inOrder = this.resolveLinks(doc, i);
      if (!doc.childNodes.length) doc.append(Object.assign(document.createElement("p"), { className: "lv-muted", textContent: "This note has no text." }));
      if (isTruncatedNote(response)) doc.prepend(truncationNotice());
      copy.replaceChildren(doc);
      this.drawMargin(i, inOrder);
    } catch {
      if (version !== this.generation) return;
      copy.innerHTML = `<p class="lv-muted">Could not open this note. Its path and links are kept.</p><button type="button" class="lv-cta lv-retry">Retry</button>`;
      copy.querySelector(".lv-retry")!.addEventListener("click", () => void this.renderReader());
    }
  }

  /**
   * Point each wikilink at its vault note: an outgoing neighbor first (so duplicate titles
   * resolve to the linked path), then the whole vault. Returns outgoing targets in order.
   */
  private resolveLinks(doc: DocumentFragment, i: number): number[] {
    const v = this.vault;
    const inOrder: number[] = [];
    for (const anchor of doc.querySelectorAll<HTMLAnchorElement>("a[href^='[[']")) {
      const target = (anchor.getAttribute("href") ?? "").slice(2, -2).trim();
      const id = this.host.resolveWikilink(target);
      if (!id) {
        const span = document.createElement("span");
        span.className = "lv-unresolved";
        span.title = `No note named ${target}`;
        span.append(...anchor.childNodes);
        anchor.replaceWith(span);
        continue;
      }
      const j = v.indexOf(id);
      if (v.links(i, j) && !inOrder.includes(j)) inOrder.push(j);
      anchor.href = "#";
      anchor.title = id;
      anchor.className = "lv-link";
      anchor.addEventListener("click", (event) => {
        event.preventDefault();
        this.read(id);
      });
    }
    return inOrder;
  }

  private drawMargin(i: number, inOrder: number[]): void {
    const v = this.vault;
    const margin = this.root.querySelector<HTMLElement>(".lv-margin");
    if (!margin) return;
    const incoming = v.groupByCommunity(v.in(i));
    const buckets: Array<[number | null, number[]]> = incoming.slice(0, 3);
    if (incoming.length > 3) buckets.push([null, incoming.slice(3).flatMap(([, list]) => list).sort(v.byRankOrder)]);
    const outgoing = [...new Set([...inOrder, ...[...v.out(i)].sort(v.byRankOrder)])];
    const targets = outgoing.slice(0, 6);
    const total = v.in(i).length;
    const y = (j: number, length: number) => (length === 1 ? 196 : 42 + (308 * j) / (length - 1));
    let bands = "";
    let branches = "";
    let signals = "";
    let labels = "";
    let pos = 170;
    buckets.forEach(([c, list], j) => {
      const cy = y(j, buckets.length);
      const w = Math.max(2.4, (68 * list.length) / total);
      const mid = pos + w / 2;
      pos += w + 4;
      const color = c === null ? REMAINDER : communityColor(c);
      const d = `M160 ${cy} C207 ${cy} 193 ${mid} 238 ${mid}`;
      bands += path(d, color, w, 0.83);
      signals += pulse(d, color, false, 0.39 * j, 1.9);
      labels += `<button type="button" class="lv-group" data-group="${j}" style="top:${(cy / 3.92).toFixed(2)}%">${cut(c === null ? "Other groups" : this.handle(c))}<span>${num(list.length)}</span></button>`;
    });
    targets.forEach((j, k) => {
      const cy = y(k, targets.length);
      const start = 196 + (k - (targets.length - 1) / 2) * 14;
      const d = `M248 ${start} C286 ${start} 277 ${cy} 318 ${cy}`;
      branches += `<g class="lv-branch">${path(d, MINT, 2.2)}${dot(318, cy, 4, MINT)}</g>`;
      signals += pulse(d, MINT, false, k * 0.26, 1.7, 2.4);
      labels += `<button type="button" class="lv-target cut" data-i="${j}" style="top:${(cy / 3.92).toFixed(2)}%" title="${esc(v.title(j))} · ${esc(v.id(j))}">${esc(v.title(j))}</button>`;
    });
    const stem = path("M243 156 V255", MINT, 10) + dot(243, 196, 12, MINT);
    margin.innerHTML = svg(550, 392, bloom(bands + branches + stem) + dot(243, 196, 6, FIELD) + signals) + labels;
    const annotation = this.root.querySelector<HTMLElement>(".lv-annotation")!;
    if (outgoing.length > targets.length) {
      annotation.innerHTML = `<button type="button" class="lv-cta">See all ${num(outgoing.length)} outgoing links →</button>`;
      annotation.querySelector("button")!.addEventListener("click", () => this.chooseNotes(`Outgoing links · ${v.title(i)}`, outgoing, (j) => v.id(j)));
    } else if (outgoing.length && outgoing.every((j) => v.cluster[j] === v.cluster[outgoing[0]!])) {
      annotation.innerHTML = `${outgoing.length === 1 ? "One link leads" : `All ${num(outgoing.length)} links lead`} to the <b>${esc(this.handle(v.cluster[outgoing[0]!]!))}</b> community.`;
    } else {
      annotation.textContent = outgoing.length ? "Follow a title to open the linked note." : "No outgoing wikilinks.";
    }
    const highlight = (selector: string, k: number | null) =>
      margin.querySelectorAll<SVGElement>(selector).forEach((el, n) => el.classList.toggle("lv-dim", k !== null && n !== k));
    margin.querySelectorAll<HTMLButtonElement>(".lv-group").forEach((button, j) => {
      const [c, list] = buckets[j]!;
      button.addEventListener("click", () => this.chooseNotes(`Backlinks · ${c === null ? "Other groups" : this.handle(c)}`, list, (k) => v.id(k)));
      for (const [type, k] of [["mouseenter", j], ["focus", j], ["mouseleave", null], ["blur", null]] as const) {
        button.addEventListener(type, () => highlight(":scope > svg > path", k));
      }
    });
    margin.querySelectorAll<HTMLButtonElement>(".lv-target").forEach((button, j) => {
      button.addEventListener("click", () => this.read(v.id(Number(button.dataset.i))));
      for (const [type, k] of [["mouseenter", j], ["focus", j], ["mouseleave", null], ["blur", null]] as const) {
        button.addEventListener(type, () => highlight(":scope > svg > .lv-branch", k));
      }
    });
  }

  // ─── Path ─────────────────────────────────────────────────────────────────

  private renderPath(): void {
    const v = this.vault;
    if (!this.valid(this.from)) {
      const selected = this.selectionIndex();
      this.from = selected >= 0 ? selected : (this.host.crossing()?.leaders[1] ?? v.byRank[0]!);
    }
    if (!this.valid(this.to) || this.to === this.from) this.to = v.farTarget(this.from);
    const routes = v.shortest(this.from, this.to);
    const count = routes.count;
    if (this.routeIndex < 0n || this.routeIndex >= count) this.routeIndex = 0n;
    const route = routes.at(this.routeIndex);
    const many = count > BigInt(MAX_DRAWN_ROUTES);
    const lines = many ? [route] : Array.from({ length: Number(count) }, (_, k) => routes.at(BigInt(k)));
    const head = `<section class="lv-heading lv-endpoints">
      <button type="button" class="lv-title lv-from" title="Choose the start note">${cut(v.title(this.from))}${CHEVRON}</button>
      <button type="button" class="lv-swap" aria-label="Swap endpoints and search again">⇄</button>
      <button type="button" class="lv-title lv-to" title="Choose the end note">${cut(v.title(this.to))}${CHEVRON}</button>
      <span class="lv-kind">Directed wikilinks</span>
      <button type="button" class="lv-copy-route"${count ? "" : " disabled"}>Copy path</button>
    </section>`;
    let track = `<p class="lv-none">No directed path from ${esc(v.title(this.from))} to ${esc(v.title(this.to))}. Swap the endpoints or choose another note.</p>`;
    let routeBar = "";
    if (count) {
      track = this.drawRoutes(lines, route);
      routeBar = `<section class="lv-route"><h2>${num(route.length - 1)} ${route.length === 2 ? "hop" : "hops"}</h2>
        <div class="lv-chain">${route.map((j) => `<button type="button" class="lv-stop" data-i="${j}" title="${esc(v.id(j))}">${esc(v.title(j))}</button>`).join("<span aria-hidden=\"true\">→</span>")}</div>
        <button type="button" class="lv-prev" aria-label="Previous route"${count < 2n ? " disabled" : ""}>←</button><b>${num(this.routeIndex + 1n)} of ${num(count)}</b><button type="button" class="lv-next" aria-label="Next route"${count < 2n ? " disabled" : ""}>→</button>
      </section>`;
    }
    const left = count === 0n ? "No directed path" : count === 1n ? "One shortest path" : `${num(count)} equally short paths`;
    const right = !count ? "Links are followed in their written direction." : many ? "Showing one route at a time" : "Follow a band from left to right. Each stop is a note.";
    this.root.innerHTML = `${head}<div class="lv-track">${track}</div>${routeBar}${this.foot(left, right)}`;
    const choose = (end: "from" | "to") =>
      this.chooseNotes(end === "from" ? "Start note" : "End note", [...v.byRank], (j) => v.id(j), (j) => {
        this[end] = j;
        this.routeIndex = 0n;
        this.render();
        this.host.committed();
      });
    this.root.querySelector(".lv-from")!.addEventListener("click", () => choose("from"));
    this.root.querySelector(".lv-to")!.addEventListener("click", () => choose("to"));
    this.root.querySelector(".lv-swap")!.addEventListener("click", () => {
      [this.from, this.to] = [this.to, this.from];
      this.routeIndex = 0n;
      this.render();
      this.host.committed();
      this.root.querySelector<HTMLElement>(".lv-swap")?.focus();
    });
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".lv-stop, .lv-station")) {
      button.addEventListener("click", () => this.read(v.id(Number(button.dataset.i))));
    }
    if (!count) return;
    for (const [selector, step] of [[".lv-prev", -1n], [".lv-next", 1n]] as const) {
      this.root.querySelector(selector)!.addEventListener("click", () => {
        this.routeIndex = (this.routeIndex + step + count) % count;
        this.render();
        this.host.committed();
        this.root.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
      });
    }
    const copyButton = this.root.querySelector<HTMLButtonElement>(".lv-copy-route")!;
    copyButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(route.map((j) => v.title(j)).join(" → "));
        copyButton.textContent = "Copied";
      } catch {
        copyButton.textContent = "Copy unavailable";
      }
    });
  }

  /** Bands for every drawn alternative; stops hold their place across routes. */
  private drawRoutes(lines: number[][], route: number[]): string {
    const v = this.vault;
    const stops = route.map((_, k) => [...new Set(lines.map((line) => line[k]!))]);
    const width = Math.max(1200, (stops.length - 1) * 318 + 240);
    const inner = Math.max(360, ...stops.map((column) => column.length * 98));
    // Room above and below the outer stops for their labels.
    const pad = 48;
    const height = inner + 2 * pad;
    const x = (k: number) => (stops.length === 1 ? width / 2 : 108 + ((width - 216) * k) / (stops.length - 1));
    const y = (n: number, k: number) => height / 2 + (stops[k]!.indexOf(n) - (stops[k]!.length - 1) / 2) * Math.min(188, inner / stops[k]!.length);
    const sharing = (n: number, k: number) =>
      lines
        .filter((line) => line[k] === n)
        .sort((a, b) => {
          const near = k === 0 ? 1 : k - 1;
          return stops[near] ? stops[near]!.indexOf(a[near]!) - stops[near]!.indexOf(b[near]!) : 0;
        });
    let faint = "";
    let lit = "";
    let signals = "";
    let marks = "";
    let labels = "";
    for (const line of lines) {
      let d = "";
      let last = 0;
      line.forEach((n, k) => {
        const same = sharing(n, k);
        const h = y(n, k) + (same.indexOf(line) - (same.length - 1) / 2) * 16;
        const half = (x(k) + x(k - 1)) / 2;
        d += k ? ` C${half} ${last} ${half} ${h} ${x(k)} ${h}` : `M${x(k)} ${h}`;
        last = h;
      });
      if (line.every((n, k) => n === route[k])) {
        lit = path(d, MINT, 7);
        if (line.length > 1) signals = pulse(d, MINT, false, 0, 2.1, 5);
      } else {
        // A field-colored underlay interrupts a lower band where another crosses it.
        faint += path(d, FIELD, 14) + path(d, ROUTE, 6);
      }
    }
    stops.forEach((column, k) =>
      column.forEach((n) => {
        const cx = x(k);
        const cy = y(n, k);
        const active = route[k] === n;
        const h = sharing(n, k).length * 16 + 10;
        marks += `<rect x="${cx - 6}" y="${cy - h / 2}" width="12" height="${h}" rx="6" stroke="${FIELD}" stroke-width="4" fill="${active ? MINT : STOP}"/>`;
        const top = cy + (cy <= height / 2 ? -h / 2 - 26 : h / 2 + 26);
        labels += `<button type="button" class="lv-station cut${active ? " active" : ""}" data-i="${n}" title="${esc(v.title(n))} · ${esc(v.id(n))}" style="left:${((100 * cx) / width).toFixed(2)}%;top:${((100 * top) / height).toFixed(2)}%">${esc(v.title(n))}</button>`;
      }),
    );
    // Wider than three hops scrolls sideways by hop; the height always fits the track.
    const size = width === 1200 ? "" : ` style="min-width:${Math.round(width / 1.2)}px"`;
    return `<div class="lv-routes"${size}>${svg(width, height, faint + bloom(lit + marks) + signals)}${labels}</div>`;
  }

  // ─── Data ─────────────────────────────────────────────────────────────────

  private columns(): Column[] {
    return COLUMNS.filter((c) => this.shown.has(c.key));
  }

  private value(i: number, key: string): number | null {
    const v = this.vault;
    const attrs = this.host.store.getNodeAttributes(v.id(i));
    switch (key) {
      case "rank": return v.rank[i]!;
      case "neighbors": return v.peerCount[i]!;
      case "back": return v.in(i).length;
      case "out": return v.out(i).length;
      case "degree": return attrs.degree ?? 0;
      case "cc": return attrs.clusteringCoeff ?? null;
      case "pr": return v.pagerank[i]!;
      case "words": return attrs.wordCount ?? null;
      case "modified": return attrs.modified || null;
    }
    const column = COLUMNS.find((c) => c.key === key);
    const data = this.host.extended().data;
    if (!column?.extended || !data) return null;
    return data[column.extended][attrs.nodeIndex ?? i] ?? null;
  }

  private comparator(): (a: number, b: number) => number {
    const v = this.vault;
    const sign = this.desc ? -1 : 1;
    if (this.sort === "title") {
      const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
      return (a, b) => sign * collator.compare(v.title(a), v.title(b)) || v.rank[a]! - v.rank[b]!;
    }
    // Unrounded values; missing values sort last in either direction.
    return (a, b) => {
      const x = this.value(a, this.sort);
      const y = this.value(b, this.sort);
      if (x === null || y === null) return (x === null ? 1 : 0) - (y === null ? 1 : 0) || v.rank[a]! - v.rank[b]!;
      return sign * (x - y) || v.rank[a]! - v.rank[b]!;
    };
  }

  private scopeNotes(): number[] {
    const v = this.vault;
    const query = this.filter.trim().toLowerCase();
    const notes: number[] = [];
    for (const i of v.byRank) {
      if (this.folder !== null && v.folder(i) !== this.folder) continue;
      if (query && !v.title(i).toLowerCase().includes(query) && !v.id(i).toLowerCase().includes(query)) continue;
      notes.push(i);
    }
    return notes;
  }

  private resort(): void {
    this.order = this.scopeNotes().sort(this.comparator());
    this.painted = [-1, -1];
  }

  private renderData(): void {
    const v = this.vault;
    if (this.columns().some((c) => c.extended)) this.host.requestExtended();
    this.resort();
    if (!this.order.includes(this.picked)) {
      const selected = this.host.graphSelection();
      const fromGraph = selected ? v.indexOf(selected) : -1;
      this.picked = this.order.includes(fromGraph) ? fromGraph : (this.order[0] ?? -1);
    }
    const columns = this.columns();
    const scopeLabel = this.folder === null ? "All notes" : this.folder || "Vault root";
    this.root.innerHTML = `<section class="lv-heading lv-controls">
      <button type="button" class="lv-title lv-folder" title="Choose a folder">${cut(scopeLabel)}${CHEVRON}</button>
      <span class="lv-count">${num(this.order.length)} ${this.order.length === 1 ? "note" : "notes"}</span>
      <button type="button" class="lv-resort" hidden>New values change the order · Resort</button>
      <input class="lv-filter" type="search" placeholder="Filter" aria-label="Filter by title or path" value="${esc(this.filter)}" autocomplete="off" spellcheck="false">
      <button type="button" class="lv-columns">Columns</button>
      <button type="button" class="lv-export">Export CSV</button>
    </section>
    <div class="lv-scroll" tabindex="-1">
      <table class="lv-table" aria-rowcount="${this.order.length + 1}" aria-label="${esc(scopeLabel)}: notes and wikilink metrics">
        <colgroup>${columns.map((c) => `<col class="lv-col-${c.key}">`).join("")}</colgroup>
        <thead><tr aria-rowindex="1">${columns.map((c) => this.header(c)).join("")}</tr></thead>
        <tbody></tbody>
      </table>
      <p class="lv-none"${this.order.length ? " hidden" : ""}>No notes match. <button type="button" class="lv-clear">Clear filters</button></p>
    </div>
    ${this.foot(this.extendedNote(), "")}`;
    const table = this.root.querySelector<HTMLTableElement>(".lv-table")!;
    const extra = columns.filter((c) => c.optional).length;
    table.style.minWidth = `${960 + extra * 120}px`;
    this.rowHeight = Math.round(Math.min(52, Math.max(32, (window.innerHeight - 245) / 12)));
    table.style.setProperty("--lv-row", `${this.rowHeight}px`);
    const scroll = this.root.querySelector<HTMLElement>(".lv-scroll")!;
    scroll.addEventListener("scroll", () => {
      if (!this.paintRequest) this.paintRequest = requestAnimationFrame(() => {
        this.paintRequest = 0;
        this.paintRows();
      });
    }, { passive: true });
    this.bindData();
    this.paintRows(true);
    this.revealPicked(false);
    this.describe(this.picked);
  }

  private header(c: Column): string {
    const sorted = this.sort === c.key;
    const ext = this.host.extended();
    const estimate = c.extended && ext.data?.approximate ? " ≈" : "";
    const title = c.extended
      ? ext.data?.approximate
        ? `Estimated from ${num(ext.data.sampledSources ?? 0)} sampled sources; exact values replace it when ready`
        : ext.data ? "Exact" : ext.error ? "Unavailable" : "Loading"
      : "";
    return `<th scope="col" class="lv-th-${c.key}" aria-sort="${sorted ? (this.desc ? "descending" : "ascending") : "none"}"${title ? ` title="${title}"` : ""}><button type="button" data-sort="${c.key}">${esc(c.label)}${estimate}${sorted ? (this.desc ? " ↓" : " ↑") : ""}</button></th>`;
  }

  private extendedNote(): string {
    if (!this.columns().some((c) => c.extended)) return "Ranks use the full vault.";
    const ext = this.host.extended();
    if (ext.error) return `Ranks use the full vault. Extended metrics are unavailable. <button type="button" class="lv-retry-ext">Retry</button>`;
    if (ext.loading && !ext.data) return "Ranks use the full vault. Computing extended metrics…";
    if (ext.data?.approximate) return "Ranks use the full vault. ≈ marks estimates; exact values follow.";
    return "Ranks use the full vault.";
  }

  private bindData(): void {
    const v = this.vault;
    const root = this.root;
    root.querySelector(".lv-folder")!.addEventListener("click", () => {
      const counts = new Map<string, number>();
      for (let i = 0; i < v.n; i++) counts.set(v.folder(i), (counts.get(v.folder(i)) ?? 0) + 1);
      const rows: Array<[string | null, number]> = [[null, v.n], ...[...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))];
      this.host.picker.choose("Folder", rows, {
        label: ([folder]) => (folder === null ? "All notes" : folder || "Vault root"),
        detail: ([, size]) => `${num(size)} ${size === 1 ? "note" : "notes"}`,
        placeholder: "Filter folders",
        select: ([folder]) => {
          this.folder = folder;
          this.filter = "";
          this.render();
          this.host.committed();
        },
      });
    });
    const filter = root.querySelector<HTMLInputElement>(".lv-filter")!;
    filter.addEventListener("input", () => {
      this.clearFilterTimer();
      this.filterTimer = setTimeout(() => {
        this.filterTimer = null;
        this.filter = filter.value;
        this.refreshRows();
      }, 140);
    });
    root.querySelector(".lv-clear")!.addEventListener("click", () => {
      this.filter = "";
      this.folder = null;
      this.render();
      this.host.committed(); // the folder leaves the URL too
    });
    root.querySelector(".lv-columns")!.addEventListener("click", () => {
      this.host.picker.choose("Visible columns", COLUMNS.filter((c) => c.key !== "rank" && c.key !== "title"), {
        label: (c) => `${c.label}${this.shown.has(c.key) ? " ✓" : ""}`,
        detail: (c) => (this.shown.has(c.key) ? "Shown" : c.extended ? "Hidden · computed on demand" : "Hidden"),
        placeholder: "Filter columns",
        select: (c) => {
          if (this.shown.has(c.key)) this.shown.delete(c.key);
          else this.shown.add(c.key);
          if (!this.shown.has(this.sort)) {
            this.sort = "pr";
            this.desc = true;
          }
          this.render();
        },
      });
    });
    root.querySelector(".lv-export")!.addEventListener("click", () => this.exportCsv());
    root.querySelector(".lv-resort")!.addEventListener("click", () => this.refreshRows());
    root.querySelector(".lv-retry-ext")?.addEventListener("click", () => this.host.requestExtended());
    root.querySelector("thead")!.addEventListener("click", (event) => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-sort]");
      if (!button) return;
      const key = button.dataset.sort!;
      this.desc = key === this.sort ? !this.desc : key !== "title" && key !== "rank";
      this.sort = key;
      this.render();
      root.querySelector<HTMLElement>(`button[data-sort="${key}"]`)?.focus();
    });
    const tbody = root.querySelector("tbody")!;
    const rowOf = (target: EventTarget | null) => (target as HTMLElement | null)?.closest<HTMLTableRowElement>("tr[data-i]");
    tbody.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const row = rowOf(target);
      if (!row) return;
      const i = Number(row.dataset.i);
      if (target.closest(".lv-note")) {
        event.preventDefault();
        this.read(v.id(i));
        return;
      }
      if (target.closest(".lv-bar")) this.chooseNeighbors(i);
      this.pick(i);
    });
    tbody.addEventListener("mouseover", (event) => {
      const row = rowOf(event.target);
      if (row) this.describe(Number(row.dataset.i));
    });
    tbody.addEventListener("mouseleave", () => this.describe(this.picked));
    tbody.addEventListener("keydown", (event) => {
      const row = rowOf(event.target);
      if (!row) return;
      const k = this.order.indexOf(Number(row.dataset.i));
      let next = -1;
      if (event.key === "ArrowDown") next = Math.min(this.order.length - 1, k + 1);
      else if (event.key === "ArrowUp") next = Math.max(0, k - 1);
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = this.order.length - 1;
      else if (event.key === "Enter" && !(event.target as HTMLElement).closest("a, button")) {
        event.preventDefault();
        this.read(v.id(Number(row.dataset.i)));
        return;
      } else return;
      event.preventDefault();
      this.pick(this.order[next]!);
      this.revealPicked(true);
    });
  }

  /** Filter changes rebuild the list but keep the selection and the header in place. */
  private refreshRows(): void {
    this.resort();
    const count = this.root.querySelector(".lv-count");
    if (count) count.textContent = `${num(this.order.length)} ${this.order.length === 1 ? "note" : "notes"}`;
    this.root.querySelector(".lv-table")?.setAttribute("aria-rowcount", String(this.order.length + 1));
    (this.root.querySelector(".lv-resort") as HTMLElement | null)?.toggleAttribute("hidden", true);
    this.root.querySelector(".lv-none")?.toggleAttribute("hidden", this.order.length > 0);
    this.paintRows(true);
    this.describe(this.order.includes(this.picked) ? this.picked : -1);
  }

  private pick(i: number): void {
    this.picked = i;
    for (const row of this.root.querySelectorAll<HTMLTableRowElement>("tbody tr[data-i]")) {
      const on = Number(row.dataset.i) === i;
      row.classList.toggle("selected", on);
      row.setAttribute("aria-selected", String(on));
      row.tabIndex = on ? 0 : -1;
    }
    this.describe(i);
    this.host.committed();
  }

  /** Scroll so the selected row sits below the fixed header; optionally focus it. */
  private revealPicked(focus: boolean): void {
    const scroll = this.root.querySelector<HTMLElement>(".lv-scroll");
    const k = this.order.indexOf(this.picked);
    if (!scroll || k < 0) return;
    const head = this.root.querySelector("thead")?.getBoundingClientRect().height ?? 43;
    const top = k * this.rowHeight;
    if (top < scroll.scrollTop) scroll.scrollTop = top;
    else if (top + this.rowHeight > scroll.scrollTop + scroll.clientHeight - head) scroll.scrollTop = top + this.rowHeight - scroll.clientHeight + head;
    this.paintRows();
    if (focus) this.root.querySelector<HTMLElement>(`tbody tr[data-i="${this.picked}"]`)?.focus({ preventScroll: true });
  }

  private describe(i: number): void {
    const right = this.root.querySelector<HTMLElement>(".lv-foot-right");
    if (!right) return;
    if (i < 0) {
      right.textContent = this.order.length ? "" : "No matching notes.";
      return;
    }
    const v = this.vault;
    const strip = this.strip(i);
    right.innerHTML = strip.count
      ? `<b>${esc(v.title(i))}</b> · ${num(strip.home)} of ${num(strip.count)} neighbors in ${esc(this.handle(v.cluster[i]!))}`
      : `<b>${esc(v.title(i))}</b> · No wikilinks`;
  }

  private strip(i: number): ReturnType<VaultIndex["strip"]> {
    let strip = this.strips.get(i);
    if (!strip) {
      if (this.strips.size > 4000) this.strips.clear();
      strip = this.vault.strip(i);
      this.strips.set(i, strip);
    }
    return strip;
  }

  private chooseNeighbors(i: number): void {
    const v = this.vault;
    const groups = v.groupByCommunity(v.neighbors(i));
    const total = v.peerCount[i]!;
    const size = new Map(groups.map(([c, list]) => [c, list.length]));
    this.chooseNotes(`Neighbors of ${v.title(i)}`, groups.flatMap(([, list]) => list), (j) => {
      const n = size.get(v.cluster[j]!)!;
      return `${this.handle(v.cluster[j]!)} · ${num(n)} (${((100 * n) / total).toFixed(1)}%) · ${v.id(j)}`;
    });
  }

  private cell(i: number, c: Column): string {
    const v = this.vault;
    if (c.key === "title") return `<td class="lv-td-title"><a class="lv-note cut" href="#" title="${esc(v.id(i))}">${esc(v.title(i))}</a></td>`;
    if (c.key === "neighbors") {
      const strip = this.strip(i);
      if (!strip.count) return `<td class="lv-td-neighbors lv-muted">No wikilinks</td>`;
      const parts = strip.sizes.map((size) => `<i style="width:${((100 * size) / strip.count).toFixed(2)}%"></i>`).join("");
      return `<td class="lv-td-neighbors"><button type="button" class="lv-bar" aria-label="${num(strip.home)} of ${num(strip.count)} neighbors in the home community; list them" title="${num(strip.home)} of ${num(strip.count)} in ${esc(this.handle(v.cluster[i]!))}">${parts}</button></td>`;
    }
    const value = this.value(i, c.key);
    if (value === null) {
      const ext = this.host.extended();
      const text = c.extended ? (ext.error ? "—" : ext.loading || !ext.data ? "…" : "—") : "—";
      const why = c.extended ? (ext.error ? "Unavailable" : ext.loading ? "Loading" : "No value") : "No value";
      return `<td class="lv-muted" title="${why}">${text}</td>`;
    }
    if (c.key === "modified") return `<td title="${new Date(value).toISOString()}">${new Date(value).toISOString().slice(0, 10)}</td>`;
    if (c.digits) {
      const estimate = c.extended && this.host.extended().data?.approximate ? "≈" : "";
      return `<td title="${value}">${estimate}${value.toFixed(c.digits)}</td>`;
    }
    return `<td>${num(value)}</td>`;
  }

  /** Render only the rows on screen; spacer rows keep the scroll height exact. */
  private paintRows(force = false): void {
    const scroll = this.root.querySelector<HTMLElement>(".lv-scroll");
    const tbody = this.root.querySelector("tbody");
    if (!scroll || !tbody) return;
    const head = this.root.querySelector("thead")?.getBoundingClientRect().height ?? 43;
    const [first, last] = rowWindow(Math.max(0, scroll.scrollTop - head), scroll.clientHeight, this.rowHeight, this.order.length);
    if (!force && first === this.painted[0] && last === this.painted[1]) return;
    this.painted = [first, last];
    const columns = this.columns();
    const focused = tbody.contains(document.activeElement) ? (document.activeElement as HTMLElement).closest("tr")?.dataset.i : undefined;
    const spacer = (rows: number) => (rows > 0 ? `<tr class="lv-spacer" aria-hidden="true"><td colspan="${columns.length}" style="height:${rows * this.rowHeight}px"></td></tr>` : "");
    let html = spacer(first);
    for (let k = first; k < last; k++) {
      const i = this.order[k]!;
      const on = i === this.picked;
      html += `<tr data-i="${i}" aria-rowindex="${k + 2}" aria-selected="${on}" tabindex="${on ? 0 : -1}"${on ? ' class="selected"' : ""}>${columns.map((c) => (c.key === "rank" ? `<td>${num(this.vault.rank[i]!)}</td>` : this.cell(i, c))).join("")}</tr>`;
    }
    html += spacer(this.order.length - last);
    tbody.innerHTML = html;
    if (focused !== undefined) tbody.querySelector<HTMLElement>(`tr[data-i="${focused}"]`)?.focus({ preventScroll: true });
  }

  /** New extended values: repaint in place, keep order and scroll, and offer a resort. */
  extendedChanged(): void {
    if (this.page !== "datalab") return;
    const thead = this.root.querySelector("thead tr");
    if (!thead) return;
    thead.innerHTML = this.columns().map((c) => this.header(c)).join("");
    const left = this.root.querySelector<HTMLElement>(".lv-foot > span:first-child");
    if (left) {
      left.innerHTML = this.extendedNote();
      left.querySelector(".lv-retry-ext")?.addEventListener("click", () => this.host.requestExtended());
    }
    const compare = this.comparator();
    const unsorted = this.order.some((i, k) => k > 0 && compare(this.order[k - 1]!, i) > 0);
    this.root.querySelector(".lv-resort")?.toggleAttribute("hidden", !unsorted);
    this.paintRows(true);
  }

  private exportCsv(): void {
    const columns = this.columns();
    const estimate = this.host.extended().data?.approximate;
    const header = columns.map((c) => (c.key === "neighbors" ? "Wikilink neighbors" : `${c.label}${c.extended && estimate ? " (estimate)" : ""}`));
    const rows = this.order.map((i) =>
      columns.map((c) => {
        if (c.key === "title") return this.vault.title(i);
        const value = this.value(i, c.key);
        if (value === null) return "";
        return c.key === "modified" ? new Date(value).toISOString().slice(0, 10) : value;
      }),
    );
    const csv = [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const scope = (this.folder === null ? "all-notes" : this.folder || "vault-root").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    link.download = `lattice-${scope}-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    this.host.announce(`Exported ${num(rows.length)} rows.`);
  }
}
