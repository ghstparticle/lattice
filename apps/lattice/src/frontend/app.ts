import Graph from "graphology";
import { isTruncatedNote, renderNoteMarkdown, truncationNotice } from "./note-markdown";
import { ClientGraphStore, type StoreEdges } from "./graph-store";
import { Flare } from "./flare";
import { asRestore, commitUrl } from "./history";
import { Picker } from "./picker";
import { fetchValidated } from "./api-client";
import { Views, type Origin, type PageName } from "./views";
import { COMMUNITY_PALETTE, communityColor as themeCommunityColor, reducedMotion } from "./theme";
import {
  decodeEdgesBin,
  FAST_ROUTES,
  type ApiExtendedEnrichmentResponse,
  isApiEnrichmentsResponse,
  isApiExtendedEnrichmentResponse,
  isApiGraphResponse,
  isApiMetaResponse,
  isApiSearchResponse,
  ROUTES,
  type ApiMetaResponse as MetaData,
  type FA3InitMessage,
  type FA3WorkerIncoming,
  type FA3WorkerOutgoing,
  escapeHtml,
  WikilinkResolver,
  isApiFrontmatterResponse,
  isApiGraphColumnarResponse,
  isApiNoteMetaResponse,
} from "../shared/wire";
import Sigma from "sigma";
import type { Attributes } from "graphology-types";
import {
  EdgeLineProgram,
  type NodeHoverDrawingFunction,
  type NodeLabelDrawingFunction,
} from "sigma/rendering";

type InspectorTab = "note" | "neighbors" | "bridges" | "hubs";

type WorkerMessage = FA3WorkerIncoming;
type WorkerResultMessage = FA3WorkerOutgoing;

interface NodeAttrs extends Attributes {
  label: string;
  color: string;
  x: number;
  y: number;
  size: number;
  title: string;
  shortLabel: string;
  nodeType: string;
  folder: string;
  tags: string[];
  frontmatter: Record<string, unknown>;
  wordCount: number;
  created: number;
  modified: number;
  clusterId: number | null;
  componentId: number | null;
  pagerank: number | null;
  clusteringCoeff: number | null;
  nodeIndex?: number;
  degree: number;
  fixed: boolean;
  pinned: boolean;
}

interface EdgeAttrs extends Attributes {
  color: string;
  size: number;
  /** Primary edge type (drives color). On merged visible edges, the highest-priority active type. */
  edgeType: string;
  /** Every edge type between this pair. A vault edge has one; a merged visible edge may have several. */
  edgeTypes: string[];
  label: string;
  weight: number;
}

interface NeighborRow {
  id: string;
  title: string;
  folder: string;
  edgeTypes: string[];
  pagerank: number | null;
  pagerankRank: number | null;
}

interface NodeNeighbors {
  nodeId: string;
  rows: NeighborRow[];
}

/** Warm-paper categorical palette, ordered so adjacent ranks stay distinguishable for common color-vision deficiencies. */
// The Flare palette, shared with the overview so a community keeps its hue across views.
const TYPE_PALETTE_SIZE = 7;
const OTHER_TYPE_COLOR = "#7d8fab";
const OTHER_TYPE_KEY = "__other__";

const EDGE_LABELS: Record<string, string> = {
  wikilink: "Links",
  tag: "Shared tags",
  folder: "Same folder",
  temporal: "Time neighbors",
};

const EDGE_COLORS: Record<string, string> = {
  wikilink: "#70ffe1",
  tag: "#ac85ff",
  folder: "#5a6b8a",
  temporal: "#5a6b8a",
};

// Community rank by descending size (0 = largest), computed once per loadGraph().
// Colors and names key off rank, never the raw Louvain id, so they stay stable
// whether the server emits contiguous ids or surviving seed indices.
const communityRank = new Map<number, number>();
const communitySize = new Map<number, number>();
const communityNames = new Map<number, string>();
// Node type -> color for the most frequent types; everything else is "other".
const typeColorMap = new Map<string, string>();
const typeCounts = new Map<string, number>();

function communityColor(clusterId: number | null): string {
  return themeCommunityColor(clusterId == null ? null : communityRank.get(clusterId) ?? null);
}

function mapPageRankToSize(pr: number | null, maxPr: number): number {
  if (pr == null || maxPr <= 0) return 4;
  // Log-scale mapping: emphasize differences at the low end
  const normalized = Math.log1p(pr * 1000) / Math.log1p(maxPr * 1000);
  return 2 + normalized * 14;
}

const DEFAULT_NODE_COLOR = "#9fb3cf";
const DEFAULT_EDGE_COLOR = "rgba(172, 192, 219, 0.18)";
const BACKGROUND = "#05071a";
const LABEL_COLOR = "#f2fcff";
const LABEL_FONT = 'Recursive, ui-sans-serif, system-ui, sans-serif';
const SELECTION_RING = "#70ffe1";
const DEFAULT_EDGE_TYPES = ["wikilink", "tag"];
const MAX_LABEL_CHARS = 25;
const FORCED_LABEL_HUBS = 10;
// Base edge alpha on #05071a. 0.55 keeps wikilinks >= 3:1 (WCAG 1.4.11); tags need 0.65.
const EDGE_BASE_ALPHA = 0.55;
const EDGE_TAG_ALPHA = 0.65;
// Lower number wins when several types share a visible pair.
const EDGE_TYPE_PRIORITY = ["wikilink", "tag", "folder", "temporal"];

function edgeTypeRank(type: string): number {
  const index = EDGE_TYPE_PRIORITY.indexOf(type);
  return index >= 0 ? index : EDGE_TYPE_PRIORITY.length;
}

function sortEdgeTypes(types: Iterable<string>): string[] {
  return [...types].sort((a, b) => edgeTypeRank(a) - edgeTypeRank(b) || a.localeCompare(b));
}

/** Canonical key for an undirected pair, so A→B and B→A collapse to one visible edge. */
function undirectedPairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

// fullGraph: complete vault graph for neighbor lookups and data, as typed edge columns
// (ClientGraphStore) with Graphology multigraph semantics: parallel edges from the server
// (e.g. folder + temporal on one pair, or a wikilink in both directions) are all kept:
// fullGraph.size === wire edge count, and fullGraph.degree(node) === raw edge count,
// matching attrs.degree.
// state.graph: only the visible subgraph, bound to Sigma. This is the key perf trick —
// Sigma iterates ALL nodes/edges through reducers on every frame. At 112K edges, that freezes the tab.
// It holds one merged edge per visible undirected pair (see syncVisibleGraph).
const fullGraph = new ClientGraphStore<NodeAttrs>();

const state = {
  graph: new Graph<NodeAttrs, EdgeAttrs>(),
  renderer: null as Sigma<NodeAttrs, EdgeAttrs> | null,
  meta: null as MetaData | null,
  seedNode: null as string | null,
  seedNodes: new Set<string>(),
  visibleNodes: new Set<string>(),
  manuallyExpanded: new Set<string>(),
  activeEdgeTypes: new Set<string>(DEFAULT_EDGE_TYPES),
  disabledNodeTypes: new Set<string>(),
  hoveredNode: null as string | null,
  hoveredNeighbors: new Set<string>(),
  hoveredEdge: null as string | null,
  selectedNode: null as string | null,
  activeInspectorTab: "note" as InspectorTab,
  focusedInspectorNode: null as string | null,
  // null = not yet loaded (show loading state)
  // "" = loaded successfully, note body is empty (show empty-note state)
  // "..." = loaded, renders as markdown
  currentNoteMarkdown: null as string | null,
  currentNoteTruncated: false,
  currentNodeNeighbors: null as NodeNeighbors | null,
  draggingNode: null as string | null,
  depth: 1,
  searchResults: [] as string[],
  searchTotalCount: 0,
  searchIndex: -1,
  searchQuery: "",
  searchSuggesting: false,
  searchReturnFocus: null as HTMLElement | null,
  layoutWorker: null as Worker | null,
  layoutNodeOrder: [] as string[],
  layoutNodeIndex: new Map<string, number>(),
  layoutState: "idle" as "idle" | "running" | "settled",
  lastLayoutEnergy: 0,
  searchDebounce: 0 as number | ReturnType<typeof setTimeout>,
  colorMode: "type" as "type" | "community",
  sizeMode: "pagerank" as "degree" | "pagerank",
  enrichment: null as { version: number; communityCount: number; lastRunAt: number } | null,
  maxPageRank: 0,
  pagerankRanks: new Map<string, number>(),
  searchMode: "seed" as "seed" | "filter",
  filterQuery: "" as string,
  filterMatches: new Set<string>() as Set<string>,
  filterOverlayOpen: false,
  layoutAlgorithm: "fa3" as "fa3" | "circular" | "random" | "fruchterman" | "grid" | "concentric" | "noverlap",
  activeView: "graph" as "graph" | PageName,
  extendedEnrichment: null as ExtendedEnrichmentData | null,
  extendedEnrichmentLoading: false,
  extendedEnrichmentError: false,
  explorationTrail: [] as Array<{ nodeId: string; label: string; timestamp: number; depth: number }>,
  highlightedNodes: new Set<string>(),
  pinnedNodes: new Set<string>(),
  pivotTag: null as string | null,
  lastExpandedNode: null as string | null,
};

const elements = {
  app: document.getElementById("app") as HTMLDivElement,
  container: document.getElementById("sigma-container") as HTMLDivElement,
  emptyState: document.getElementById("empty-state") as HTMLDivElement,
  emptySearchButton: document.getElementById("empty-search-button") as HTMLButtonElement,
  topBar: document.getElementById("top-bar") as HTMLDivElement,
  leftSidebar: document.getElementById("left-sidebar") as HTMLElement,
  sidebarToggle: document.getElementById("sidebar-toggle") as HTMLButtonElement,
  seedFocusTitle: document.getElementById("seed-focus-title") as HTMLHeadingElement,
  seedDescription: document.getElementById("seed-description") as HTMLParagraphElement,
  seedSignalBadge: document.getElementById("seed-signal-badge") as HTMLDivElement,
  seedSignalText: document.getElementById("seed-signal-text") as HTMLSpanElement,
  seedMetrics: document.getElementById("seed-metrics") as HTMLDivElement,
  metricPagerank: document.getElementById("metric-pagerank") as HTMLSpanElement,
  metricPagerankDetail: document.getElementById("metric-pagerank-detail") as HTMLSpanElement,
  metricDegree: document.getElementById("metric-degree") as HTMLSpanElement,
  metricDegreeDetail: document.getElementById("metric-degree-detail") as HTMLSpanElement,
  metricCommunity: document.getElementById("metric-community") as HTMLSpanElement,
  metricCommunityDetail: document.getElementById("metric-community-detail") as HTMLSpanElement,
  metricBridge: document.getElementById("metric-bridge") as HTMLSpanElement,
  metricBridgeDetail: document.getElementById("metric-bridge-detail") as HTMLSpanElement,
  seedStory: document.getElementById("seed-story") as HTMLDivElement,
  storyWhy: document.getElementById("story-why") as HTMLSpanElement,
  storyNext: document.getElementById("story-next") as HTMLSpanElement,
  communitySection: document.getElementById("community-section") as HTMLElement,
  communityCountBadge: document.getElementById("community-count-badge") as HTMLSpanElement,
  communityListEl: document.getElementById("community-list") as HTMLDivElement,
  trailSection: document.getElementById("trail-section") as HTMLElement,
  trailCountBadge: document.getElementById("trail-count-badge") as HTMLSpanElement,
  trailList: document.getElementById("trail-list") as HTMLDivElement,
  readoutSection: document.getElementById("readout-section") as HTMLElement,
  readoutDensity: document.getElementById("readout-density") as HTMLElement,
  readoutAvgPath: document.getElementById("readout-avg-path") as HTMLElement,
  readoutComponents: document.getElementById("readout-components") as HTMLElement,
  readoutPeripheral: document.getElementById("readout-peripheral") as HTMLElement,
  readoutHighlights: document.getElementById("readout-highlights") as HTMLUListElement,
  clearSeed: document.getElementById("clear-seed") as HTMLButtonElement,
  bottomDock: document.getElementById("bottom-dock") as HTMLElement,
  dockLegendGrid: document.getElementById("dock-legend-grid") as HTMLDivElement,
  dockBlurb: document.getElementById("dock-blurb") as HTMLSpanElement,
  dockKpis: document.getElementById("dock-kpis") as HTMLDivElement,
  dockToggle: document.getElementById("dock-toggle") as HTMLButtonElement,
  dockPanel: document.getElementById("dock-panel") as HTMLDivElement,
  depthSlider: document.getElementById("depth-slider") as HTMLInputElement,
  depthValue: document.getElementById("depth-value") as HTMLSpanElement,
  searchModal: document.getElementById("search-modal") as HTMLDivElement,
  searchInput: document.getElementById("search-input") as HTMLInputElement,
  searchResults: document.getElementById("search-results") as HTMLDivElement,
  searchClose: document.getElementById("search-close") as HTMLButtonElement,
  detailPanel: document.getElementById("detail-panel") as HTMLDivElement,
  detailType: document.getElementById("detail-type") as HTMLDivElement,
  detailTitle: document.getElementById("detail-title") as HTMLHeadingElement,
  detailMeta: document.getElementById("detail-meta") as HTMLDivElement,
  detailBody: document.getElementById("detail-body") as HTMLDivElement,
  inspectorTabs: [...document.querySelectorAll<HTMLButtonElement>("[data-inspector-tab]")],
  detailLink: document.getElementById("detail-link") as HTMLAnchorElement,
  detailPin: document.getElementById("detail-pin") as HTMLButtonElement,
  detailClose: document.getElementById("detail-close") as HTMLButtonElement,
  statusSummary: document.getElementById("status-summary") as HTMLSpanElement,
  statusLayout: document.getElementById("status-layout") as HTMLSpanElement,
  statusEnrichment: document.getElementById("status-enrichment") as HTMLSpanElement,
  colorModeBtn: document.getElementById("color-mode-btn") as HTMLButtonElement,
  sizeModeBtn: document.getElementById("size-mode-btn") as HTMLButtonElement,
  metaNotes: document.getElementById("meta-notes") as HTMLSpanElement,
  metaEdges: document.getElementById("meta-edges") as HTMLSpanElement,
  metaCommunities: document.getElementById("meta-communities") as HTMLSpanElement,
  searchTrigger: document.getElementById("search-trigger") as HTMLButtonElement,
  canvasControls: document.getElementById("canvas-controls") as HTMLDivElement,
  filterOverlay: document.getElementById("filter-overlay") as HTMLDivElement,
  filterInput: document.getElementById("filter-input") as HTMLInputElement,
  filterHint: document.getElementById("filter-hint") as HTMLSpanElement,
  layoutSelect: document.getElementById("layout-select") as HTMLSelectElement,
  layoutTooltip: document.getElementById("layout-tooltip") as HTMLParagraphElement,
  viewTabs: document.getElementById("view-tabs") as HTMLDivElement,
  tabGraph: document.getElementById("tab-graph") as HTMLButtonElement,
  tabBridges: document.getElementById("tab-bridges") as HTMLButtonElement,
  tabPath: document.getElementById("tab-path") as HTMLButtonElement,
  tabDatalab: document.getElementById("tab-datalab") as HTMLButtonElement,
  latticeView: document.getElementById("lattice-view") as HTMLElement,
  emptyStatNodes: document.getElementById("empty-stat-nodes") as HTMLSpanElement | null,
  emptyStatEdges: document.getElementById("empty-stat-edges") as HTMLSpanElement | null,
  emptyStatCommunities: document.getElementById("empty-stat-communities") as HTMLSpanElement | null,
  emptyFullGraphButton: document.getElementById("empty-full-graph-button") as HTMLButtonElement | null,
  searchEmpty: document.getElementById("search-empty") as HTMLParagraphElement,
  searchFooter: document.getElementById("search-footer") as HTMLDivElement,
  detailScroll: document.getElementById("detail-scroll") as HTMLDivElement,
  dockNodeLegend: document.getElementById("dock-node-legend") as HTMLDivElement,
  depthGroup: document.getElementById("depth-group") as HTMLDivElement,
  srAnnouncer: document.getElementById("sr-announcer") as HTMLDivElement,
};

function typeColor(type: string): string {
  return typeColorMap.get(type) ?? OTHER_TYPE_COLOR;
}

// The Graph view's whole-vault overview. It borrows the renderer and state.graph while
// active; seeding a neighborhood hands both back.
const picker = new Picker();
const flare = new Flare<NodeAttrs, EdgeAttrs>({
  store: fullGraph,
  picker,
  graph: state.graph,
  renderer: () => state.renderer,
  vaultName: () => state.meta?.vaultName || "Vault",
  openNote: (id) => views.read(id, "graph"),
  exploreNeighborhood: (id) => seedNode(id),
  announce,
  committed: () => updateUrlState(),
});

// Bridges, Reader, Path and Data share one panel and the vault index behind it.
const views = new Views({
  store: fullGraph,
  picker,
  crossing: () => flare.crossing,
  graphSelection: () => (flare.active ? flare.selectedId : state.selectedNode ?? state.seedNode),
  obsidianUrl: (id) => buildObsidianUrl(id),
  fetchNote: (id) => fetch(`${ROUTES.note}?path=${encodeURIComponent(id)}`),
  resolveWikilink: (target) => resolveWikilinkTarget(target),
  extended: () => ({ data: state.extendedEnrichment, loading: state.extendedEnrichmentLoading, error: state.extendedEnrichmentError }),
  requestExtended: () => {
    if (state.extendedEnrichmentError) state.extendedEnrichmentError = false;
    fetchExtendedEnrichment();
    views.extendedChanged();
  },
  navigate: (page) => (page === "graph" ? switchToGraph() : showPage(page)),
  committed: () => updateUrlState(),
  announce,
}, elements.latticeView);

function isOtherType(type: string): boolean {
  return !typeColorMap.has(type);
}

function isFullGraphMode(): boolean {
  return state.seedNodes.size > 0 && state.seedNodes.size === fullGraph.order;
}

function announce(message: string): void {
  if (!elements.srAnnouncer) return;
  elements.srAnnouncer.textContent = "";
  // Re-set on the next frame so repeated identical messages are still announced.
  requestAnimationFrame(() => { elements.srAnnouncer.textContent = message; });
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : pluralForm}`;
}

function edgeColor(type: string): string {
  return EDGE_COLORS[type] ?? DEFAULT_EDGE_COLOR;
}

/**
 * Always returns `rgba(r, g, b, a)`. Sigma 3.0.2's color parser only reads #hex and
 * rgb()/rgba(); anything else (hsl, CSS Color 4 syntax) parses as black.
 */
function withAlpha(color: string, alpha: number): string {
  const rgbMatch = color.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgbMatch) return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  const hex = color.replace("#", "");
  const normalized = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex.slice(0, 6);
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  if ([r, g, b].some((channel) => Number.isNaN(channel))) return `rgba(179, 161, 134, ${alpha})`;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function mapDegreeToSize(degree: number): number {
  const normalized = Math.sqrt(Math.max(0, degree)) / Math.sqrt(60);
  return clamp(3 + normalized * 9, 3, 12);
}

function inferNodeType(node: {
  nodeType?: string | null;
  type?: string | null;
  folder?: string;
  id?: string;
  frontmatter?: Record<string, unknown>;
}): string {
  if (node.nodeType && node.nodeType !== "note") return node.nodeType;
  if (node.type && node.type !== "note") return node.type;

  const fmType = node.frontmatter?.type;
  if (typeof fmType === "string" && fmType.trim() && fmType.trim() !== "note") {
    return fmType.trim();
  }

  const topFolder = (node.folder ?? "").split("/")[0]?.trim().toLowerCase();
  if (topFolder) return topFolder;

  return "note";
}

function truncateLabel(label: string): string {
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…` : label;
}

function formatNodeLabel(title: string, nodeId = ""): string {
  const fallback = title || nodeId;
  const raw = fallback.split("/").pop() ?? fallback;
  const withoutExtension = raw.replace(/\.[^.]+$/, "");
  const withoutDatePrefix = withoutExtension.replace(/^\d{4}-\d{2}-\d{2}[-_]+/, "");
  const normalized = withoutDatePrefix.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return normalized || withoutExtension || raw || "Untitled";
}

function formatDate(value: number): string {
  return value ? new Date(value).toLocaleDateString() : "Unknown";
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: value >= 1000 ? 1 : 0,
  }).format(value);
}

function formatPercentile(rank: number, total: number): string {
  if (total <= 1) return "only note";
  const topPct = Math.max(1, Math.ceil((rank / total) * 100));
  return `top ${topPct}%`;
}

/** PageRank is ~1/N per note; ×10³ with 2 decimals keeps it readable and fixed-width. */
function formatPagerank(value: number | null): string {
  return value == null ? "—" : (value * 1000).toFixed(2);
}

/** Three significant figures; tiny non-zero values switch to exponent form instead of rounding to 0. */
function formatSig3(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 0.001) return value.toExponential(1);
  return value.toPrecision(3);
}

function formatFrontmatterValue(value: unknown): string {
  if (value == null) return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => formatFrontmatterValue(item)).join(", ");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function buildObsidianUrl(nodeId: string): string {
  const vault = state.meta?.vaultName || "vault";
  return `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(nodeId)}`;
}

function savePinnedNodes(): void {
  try {
    localStorage.setItem("lattice:pinned", JSON.stringify([...state.pinnedNodes]));
  } catch { /* localStorage may be blocked */ }
}

function loadPinnedNodes(): void {
  try {
    const raw = localStorage.getItem("lattice:pinned");
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      state.pinnedNodes = new Set(parsed.filter((value): value is string => typeof value === "string"));
    }
  } catch { /* ignore */ }
}

function applyPinnedStateToGraphs(): void {
  fullGraph.forEachNode((nodeId) => {
    fullGraph.setNodeAttribute(nodeId, "pinned", state.pinnedNodes.has(nodeId));
  });
  state.graph.forEachNode((nodeId) => {
    state.graph.setNodeAttribute(nodeId, "pinned", state.pinnedNodes.has(nodeId));
  });
}

function setMetricTooltips(): void {
  const titles: Array<[Element | null, string]> = [
    [elements.metaNotes, "Total notes in the vault. This frames the size of the space you are exploring."],
    [elements.metaEdges, "Total edges in the vault. Higher counts mean denser linking across notes."],
    [elements.metaCommunities, "Distinct visible communities. More communities usually means the current slice spans more conceptual neighborhoods."],
    [elements.layoutSelect, "Choose how nodes are arranged. The graph reflows immediately when this changes."],
    [elements.depthSlider, "Neighborhood depth from the seed note. Higher hops reveal more context but add cognitive load."],
  ];
  for (const [element, title] of titles) {
    element?.setAttribute("title", title);
  }
}

function rebuildPagerankRanks(): void {
  state.pagerankRanks.clear();
  const ranked: Array<{ node: string; pagerank: number }> = [];
  fullGraph.forEachNode((node, attrs) => {
    if (attrs.pagerank == null) return;
    ranked.push({ node, pagerank: attrs.pagerank });
  });
  ranked.sort((a, b) => b.pagerank - a.pagerank);
  ranked.forEach((entry, index) => {
    state.pagerankRanks.set(entry.node, index + 1);
  });
}

function formatBuildTimestamp(epochMs: number | undefined): string {
  if (!epochMs) return "";
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `build ${y}-${m}-${day} ${hh}:${mm}`;
}

function updateEmptyStateMetrics(): void {
  if (elements.emptyStatNodes) {
    elements.emptyStatNodes.textContent = state.meta ? formatCompactNumber(state.meta.nodeCount) : "—";
  }
  if (elements.emptyStatEdges) {
    elements.emptyStatEdges.textContent = state.meta ? formatCompactNumber(state.meta.edgeCount) : "—";
  }
  if (elements.emptyStatCommunities) {
    const count = state.meta?.enrichmentCommunityCount ?? state.enrichment?.communityCount;
    elements.emptyStatCommunities.textContent = count != null ? formatCompactNumber(count) : "—";
  }
  const examplesEl = document.getElementById("empty-examples");
  if (examplesEl) {
    const tags = (state.meta?.topTags ?? []).slice(0, 4);
    examplesEl.replaceChildren();
    // The row's height is reserved in CSS; toggling visibility (not display) avoids layout shift.
    examplesEl.classList.toggle("is-empty", tags.length === 0);
    if (tags.length > 0) {
      const label = document.createElement("span");
      label.className = "empty-examples-label";
      label.textContent = "Top tags";
      examplesEl.appendChild(label);
      for (const { tag } of tags) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "empty-example";
        button.textContent = tag;
        button.addEventListener("click", () => {
          openSearch();
          elements.searchInput.value = tag;
          void searchNotes(tag);
        });
        examplesEl.appendChild(button);
      }
    }
  }
}

function updateDepthLabel(): void {
  elements.depthValue.textContent = `${state.depth} hop${state.depth === 1 ? "" : "s"}`;
}

function setChromeVisible(isVisible: boolean): void {
  const overview = flare.active;
  elements.app.classList.toggle("flare-mode", overview);
  elements.emptyState.classList.toggle("hidden", isVisible || overview);
  // Canvas controls belong to the graph view only; the other pages hide them.
  elements.canvasControls.classList.toggle("hidden", !isVisible || state.activeView !== "graph");
  // Depth does nothing when every note is already visible.
  elements.depthGroup?.classList.toggle("hidden", isFullGraphMode());
  if (!isVisible) setFilterOverlayOpen(false);
  // Show/hide tab bar and add/remove .has-tabs class when graph is seeded
  elements.viewTabs.classList.toggle("hidden", !isVisible && !overview);
  elements.app.classList.toggle("has-tabs", isVisible);
  elements.app.classList.toggle("pre-seed", !isVisible);
  updateDockVisibility();
}

function setLayoutStatus(layoutState: typeof state.layoutState, energy = state.lastLayoutEnergy): void {
  state.layoutState = layoutState;
  state.lastLayoutEnergy = energy;
  const text =
    layoutState === "running"
      ? "Arranging layout…"
      : layoutState === "settled"
        ? "Layout settled"
        : "Layout idle";
  elements.statusLayout.textContent = text;
  elements.statusLayout.title = layoutState === "idle" ? "" : `Layout energy ${energy.toFixed(4)}`;
}

/**
 * Visible edge statistics, recomputed only when visibility or filters change (never per frame).
 * This is the ONE source for every visible-edge number in the UI: the status bar, the dock
 * blurb and the per-type legend counts all read it, so they cannot disagree.
 * - `byType`: vault edges of each type whose endpoints are both visible (all types, active or not)
 * - `active`: the sum of `byType` over active types; this is "N visible edges"
 * - `drawn`: merged undirected pairs actually bound to Sigma
 */
let visibleEdgeStats = { active: 0, drawn: 0, byType: new Map<string, number>() };

function countVisibleEdgesOfActiveTypes(): number {
  return visibleEdgeStats.active;
}

/**
 * Rebuild state.graph (the Sigma-bound graph) to contain only visible nodes
 * and edges between them. This is the key perf trick: Sigma iterates ALL
 * nodes/edges in its bound graph through the reducers on every frame, so
 * keeping that graph small (~50 nodes typical) instead of 8.5K is critical.
 *
 * Positions and pin state are PRESERVED for nodes that were already visible.
 * New nodes (e.g. after expand or depth increase) get a circle seed so the
 * layout worker can place them without scattering the existing layout.
 */
function syncVisibleGraph(): void {
  // Snapshot existing positions and pin state before clearing
  const preserved = new Map<string, { x: number; y: number; fixed: boolean; pinned: boolean }>();
  state.graph.forEachNode((id, attrs) => {
    preserved.set(id, { x: attrs.x, y: attrs.y, fixed: !!attrs.fixed, pinned: !!attrs.pinned });
  });

  state.graph.clear();

  const nodeIds = [...state.visibleNodes];
  const N = nodeIds.length;
  const RADIUS = 100;
  // Full graph: start from the server's positions (community-clustered, or a converged
  // layout) instead of one circle, so the layout has far less distance to travel.
  const keepServerPositions = isFullGraphMode();

  for (let i = 0; i < N; i++) {
    const nodeId = nodeIds[i];
    if (!fullGraph.hasNode(nodeId)) continue;
    const attrs = { ...fullGraph.getNodeAttributes(nodeId) };

    const prev = preserved.get(nodeId);
    if (prev) {
      // Node was already visible — keep its position and pin state intact
      attrs.x = prev.x;
      attrs.y = prev.y;
      attrs.fixed = prev.fixed;
      attrs.pinned = prev.pinned;
    } else if (nodeId === state.seedNode) {
      attrs.x = 0;
      attrs.y = 0;
      attrs.fixed = false;
      attrs.pinned = state.pinnedNodes.has(nodeId);
    } else if (keepServerPositions) {
      attrs.fixed = false;
      attrs.pinned = state.pinnedNodes.has(nodeId);
    } else {
      // New node — seed in a circle around origin
      const angle = (2 * Math.PI * i) / N;
      attrs.x = RADIUS * Math.cos(angle);
      attrs.y = RADIUS * Math.sin(angle);
      attrs.fixed = false;
      attrs.pinned = state.pinnedNodes.has(nodeId);
    }
    state.graph.addNode(nodeId, attrs);
  }

  // Walk every vault edge between visible nodes exactly once (by edge key, not by
  // comparing endpoint ids — that comparison silently dropped about half the edges).
  // Count each one, then merge parallel and reverse edges into one undirected Sigma
  // edge per pair that keeps every edge type present on that pair.
  const byType = new Map<string, number>();
  let activeCount = 0;
  const merged = new Map<string, { source: string; target: string; types: Set<string>; weight: number }>();
  const seenEdges = new Set<number>();
  for (const nodeId of nodeIds) {
    if (!fullGraph.hasNode(nodeId)) continue;
    fullGraph.forEachEdge(nodeId, (edge, attrs, source, target) => {
      if (seenEdges.has(edge)) return;
      seenEdges.add(edge);
      if (!state.visibleNodes.has(source) || !state.visibleNodes.has(target)) return;
      byType.set(attrs.edgeType, (byType.get(attrs.edgeType) ?? 0) + 1);
      if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
      activeCount++;
      if (source === target) return; // counted, but a self-loop has nothing to draw
      const key = undirectedPairKey(source, target);
      const entry = merged.get(key);
      if (entry) {
        entry.types.add(attrs.edgeType);
        entry.weight = Math.max(entry.weight, attrs.weight);
      } else {
        const [a, b] = source < target ? [source, target] : [target, source];
        merged.set(key, { source: a, target: b, types: new Set([attrs.edgeType]), weight: attrs.weight });
      }
    });
  }

  for (const [key, entry] of merged) {
    if (!state.graph.hasNode(entry.source) || !state.graph.hasNode(entry.target)) continue;
    const types = sortEdgeTypes(entry.types);
    const primary = types[0]!;
    state.graph.addEdgeWithKey(key, entry.source, entry.target, {
      edgeType: primary,
      edgeTypes: types,
      label: types.map((type) => EDGE_LABELS[type] ?? type).join(" · "),
      color: edgeColor(primary),
      weight: entry.weight,
      size: clamp(0.5 + entry.weight * 0.5 + (types.length - 1) * 0.25, 0.5, 3),
    });
  }

  visibleEdgeStats = { active: activeCount, drawn: state.graph.size, byType };
}

function updateStatusBar(): void {
  if (!state.seedNode) {
    const summary = `${state.meta?.nodeCount ?? 0} nodes loaded. Search to seed a local graph.`;
    elements.statusSummary.textContent = summary;
    updateEmptyStateMetrics();
    updateStatsPanel();
    elements.clearSeed.classList.add("hidden");
    elements.seedFocusTitle.textContent = "No seed selected";
    elements.seedDescription.textContent = "Search for a note to explore its neighborhood.";
    elements.seedSignalBadge.classList.add("hidden");
    elements.seedMetrics.classList.add("hidden");
    elements.seedStory.classList.add("hidden");
    elements.communitySection.classList.add("hidden");
    elements.readoutSection.classList.add("hidden");
    return;
  }
  const isFullGraph = isFullGraphMode();
  const seedCount = state.seedNodes.size;
  const seedSuffix = isFullGraph
    ? "Full graph"
    : seedCount > 1
      ? `${seedCount} seeds`
      : fullGraph.hasNode(state.seedNode) ? fullGraph.getNodeAttribute(state.seedNode, "title") : state.seedNode;
  const summary = `${plural(state.visibleNodes.size, "note")} · ${plural(countVisibleEdgesOfActiveTypes(), "visible edge")} · ${seedSuffix}`;
  elements.statusSummary.textContent = summary;
  updateEmptyStateMetrics();
  updateStatsPanel();
}

function updateStatsPanel(): void {
  const nc = state.meta?.nodeCount ?? fullGraph.order;
  const ec = state.meta?.edgeCount ?? fullGraph.size;
  elements.metaNotes.textContent = nc.toLocaleString();
  elements.metaEdges.textContent = ec.toLocaleString();
  if (state.meta) document.getElementById("topbar-meta")?.classList.remove("is-loading");

  // Vault-wide community count, the same number the landing card shows.
  const communityCount = communityRank.size || state.meta?.enrichmentCommunityCount || state.enrichment?.communityCount || 0;
  elements.metaCommunities.textContent = communityCount > 0 ? communityCount.toLocaleString() : "—";
}

function nodeMatchesFilterQuery(nodeId: string, attrs: NodeAttrs, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (attrs.title.toLowerCase().includes(q)) return true;
  if (nodeId.toLowerCase().includes(q)) return true;
  if (attrs.folder.toLowerCase().includes(q)) return true;
  if (attrs.tags.some((tag) => tag.toLowerCase().includes(q))) return true;
  return Object.entries(attrs.frontmatter ?? {}).some(([key, value]) => (
    key.toLowerCase().includes(q) || formatFrontmatterValue(value).toLowerCase().includes(q)
  ));
}

function nodePassesStaticFilters(nodeId: string): boolean {
  if (!fullGraph.hasNode(nodeId)) return false;
  const attrs = fullGraph.getNodeAttributes(nodeId);
  if (state.disabledNodeTypes.has(attrs.nodeType)) return false;
  if (isOtherType(attrs.nodeType) && state.disabledNodeTypes.has(OTHER_TYPE_KEY)) return false;
  return true;
}

/** Edges of active types from this node to visible nodes (raw vault edges, parallel edges counted). */
function visibleDegree(nodeId: string): number {
  if (!fullGraph.hasNode(nodeId) || !state.visibleNodes.has(nodeId)) return 0;
  let count = 0;
  fullGraph.forEachEdge(nodeId, (_edge, attrs, source, target) => {
    if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
    const other = source === nodeId ? target : source;
    if (state.visibleNodes.has(other)) count++;
  });
  return count;
}

function formatRelativeTime(timestamp: number): string {
  const deltaMs = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(deltaMs / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function getNeighborsForBridgeScore(nodeId: string): Set<string> {
  const neighbors = new Set<string>();
  fullGraph.forEachEdge(nodeId, (_edge, attrs, source, target) => {
    if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
    const other = source === nodeId ? target : source;
    if (fullGraph.hasNode(other)) neighbors.add(other);
  });
  return neighbors;
}

function computeSingleBridgeScore(nodeId: string): number {
  if (!fullGraph.hasNode(nodeId)) return 0;
  const neighbors = getNeighborsForBridgeScore(nodeId);
  if (neighbors.size === 0) return 0;

  let total = 0;
  let count = 0;
  for (const neighborId of neighbors) {
    const crossLinkedNeighbors = new Set<string>();
    fullGraph.forEachEdge(neighborId, (_edge, attrs, source, target) => {
      if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
      const other = source === neighborId ? target : source;
      if (other !== nodeId && neighbors.has(other)) crossLinkedNeighbors.add(other);
    });
    const totalNeighborDegree = fullGraph.degree(neighborId);
    const bridgeScore = totalNeighborDegree > 0
      ? (1 - crossLinkedNeighbors.size / Math.max(1, neighbors.size - 1)) * totalNeighborDegree
      : 0;
    total += bridgeScore;
    count++;
  }

  return count > 0 ? total / count : 0;
}

function computeBridgeScoresForVisibleNodes(): Map<string, number> {
  const scores = new Map<string, number>();
  state.graph.forEachNode((nodeId) => {
    scores.set(nodeId, computeSingleBridgeScore(nodeId));
  });
  return scores;
}

/**
 * Rank communities by size and name each one from its most distinctive tags, once per
 * load. Naming uses the whole vault (not the visible slice) so a community keeps the same
 * name in the sidebar, inspector, Data Lab and Community Pressure card.
 */
function rebuildCommunityIndex(): void {
  communityRank.clear();
  communitySize.clear();
  communityNames.clear();
  // Each community is named for its highest-PageRank note, as in Flare and the Lattice pages.
  const lead = new Map<number, { title: string; pagerank: number }>();
  fullGraph.forEachNode((_nodeId, attrs) => {
    if (attrs.clusterId == null) return;
    communitySize.set(attrs.clusterId, (communitySize.get(attrs.clusterId) ?? 0) + 1);
    const best = lead.get(attrs.clusterId);
    const pagerank = attrs.pagerank ?? 0;
    if (!best || pagerank > best.pagerank) lead.set(attrs.clusterId, { title: attrs.title, pagerank });
  });
  const ranked = [...communitySize.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  ranked.forEach(([clusterId], index) => communityRank.set(clusterId, index));
  for (const [clusterId] of ranked) {
    communityNames.set(clusterId, lead.get(clusterId)?.title ?? `Community ${(communityRank.get(clusterId) ?? 0) + 1}`);
  }
}

function getCommunityName(clusterId: number | null): string {
  if (clusterId == null) return "Unclustered";
  const name = communityNames.get(clusterId);
  if (name) return name;
  const rank = communityRank.get(clusterId);
  return rank != null ? `Community ${rank + 1}` : "Unclustered";
}

function renderTrail(): void {
  const recent = state.explorationTrail.slice(-6);
  elements.trailCountBadge.textContent = plural(recent.length, "stop");
  elements.trailList.innerHTML = recent.map((entry, index) => `
    <div class="trail-item" role="listitem">
      <button type="button" class="trail-button" data-trail-index="${state.explorationTrail.length - recent.length + index}" title="Return to ${escapeHtml(entry.label)}">
        <span class="trail-index">${index + 1}</span>
        <span class="trail-copy"><span class="trail-title">${escapeHtml(entry.label)}</span><span class="trail-meta">${escapeHtml(formatRelativeTime(entry.timestamp))}</span></span>
        <span class="trail-hop">${entry.depth === 0 ? "all" : `${entry.depth} hop${entry.depth === 1 ? "" : "s"}`}</span>
      </button>
    </div>
  `).join("");
  elements.trailSection.classList.toggle("hidden", recent.length === 0);
}

function updateTrail(nodeId: string, label: string, depth: number): void {
  const last = state.explorationTrail[state.explorationTrail.length - 1];
  if (last && last.nodeId === nodeId && last.depth === depth) {
    last.timestamp = Date.now();
  } else {
    state.explorationTrail.push({ nodeId, label, timestamp: Date.now(), depth });
    if (state.explorationTrail.length > 10) state.explorationTrail.shift();
  }
  renderTrail();
}

function revisitTrailEntry(index: number): void {
  const entry = state.explorationTrail[index];
  if (!entry) return;
  if (entry.nodeId === "__full__") {
    seedFullGraph();
  } else if (fullGraph.hasNode(entry.nodeId)) {
    if (entry.depth >= 1 && entry.depth <= 3) setDepth(entry.depth, false);
    seedNode(entry.nodeId);
  }
}

function updateCommunityPressure(): void {
  const clusters = new Map<number, { count: number; titles: string[] }>();
  state.graph.forEachNode((_nodeId, attrs) => {
    if (attrs.clusterId == null) return;
    const entry = clusters.get(attrs.clusterId) ?? { count: 0, titles: [] };
    entry.count++;
    if (entry.titles.length < 3) entry.titles.push(attrs.title);
    clusters.set(attrs.clusterId, entry);
  });

  const topClusters = [...clusters.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 4);

  elements.communityCountBadge.textContent = `Top ${topClusters.length}`;
  elements.communityListEl.innerHTML = topClusters.map(([clusterId, entry]) => {
    const pct = state.graph.order > 0 ? (entry.count / state.graph.order) * 100 : 0;
    const color = communityColor(clusterId);
    return `
      <div class="community-item" role="listitem">
        <div class="community-top"><div class="community-name"><span class="community-swatch" style="background:${escapeHtml(color)}" aria-hidden="true"></span>${escapeHtml(getCommunityName(clusterId))}</div><div class="community-count">${plural(entry.count, "note")}</div></div>
        <div class="community-sub">Key nodes: ${entry.titles.map((title) => `"${escapeHtml(title)}"`).join(", ")}</div>
        <div class="community-bar"><span style="width: ${pct}%; background:${escapeHtml(color)}"></span></div>
      </div>
    `;
  }).join("");
  elements.communitySection.classList.toggle("hidden", topClusters.length === 0);
}

function countComponents(graph: Graph<NodeAttrs, EdgeAttrs>): number {
  const visited = new Set<string>();
  let count = 0;
  graph.forEachNode((node) => {
    if (visited.has(node)) return;
    count++;
    const queue = [node];
    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      graph.forEachNeighbor(current, (neighbor) => {
        if (!visited.has(neighbor)) queue.push(neighbor);
      });
    }
  });
  return count;
}

function estimateAveragePathLength(graph: Graph<NodeAttrs, EdgeAttrs>): number {
  const nodes = graph.nodes().slice(0, Math.min(5, graph.order));
  if (nodes.length === 0) return 0;
  let total = 0;
  let count = 0;
  for (const source of nodes) {
    const visited = new Set<string>([source]);
    const queue: Array<{ node: string; distance: number }> = [{ node: source, distance: 0 }];
    while (queue.length) {
      const current = queue.shift()!;
      graph.forEachNeighbor(current.node, (neighbor) => {
        if (visited.has(neighbor)) return;
        visited.add(neighbor);
        const nextDistance = current.distance + 1;
        total += nextDistance;
        count++;
        queue.push({ node: neighbor, distance: nextDistance });
      });
    }
  }
  return count > 0 ? total / count : 0;
}

function updateStructuralReadout(): void {
  const order = state.graph.order;
  const possibleEdges = order > 1 ? (order * (order - 1)) / 2 : 0;
  const density = possibleEdges > 0 ? Math.min(1, state.graph.size / possibleEdges) : 0;
  const avgPath = estimateAveragePathLength(state.graph);
  const components = countComponents(state.graph);
  let peripheral = 0;
  state.graph.forEachNode((nodeId) => {
    if (state.graph.degree(nodeId) <= 1) peripheral++;
  });

  elements.readoutDensity.textContent = density.toFixed(2);
  elements.readoutAvgPath.textContent = avgPath > 0 ? avgPath.toFixed(2) : "—";
  elements.readoutComponents.textContent = components.toLocaleString();
  elements.readoutPeripheral.textContent = peripheral.toLocaleString();

  const bridgeScores = computeBridgeScoresForVisibleNodes();
  const strongestBridge = [...bridgeScores.entries()].sort((a, b) => b[1] - a[1])[0];
  const crowdedEdgeType = [...visibleEdgeStats.byType.entries()]
    .filter(([type, count]) => state.activeEdgeTypes.has(type) && count > 0)
    .sort((a, b) => b[1] - a[1])[0];

  let missingSynthesis = "No obvious synthesis gap.";
  const clusterTags = new Map<number, Set<string>>();
  state.graph.forEachNode((_nodeId, attrs) => {
    if (attrs.clusterId == null) return;
    const tags = clusterTags.get(attrs.clusterId) ?? new Set<string>();
    attrs.tags.forEach((tag) => tags.add(tag));
    clusterTags.set(attrs.clusterId, tags);
  });
  const clusterIds = [...clusterTags.keys()];
  outer: for (let i = 0; i < clusterIds.length; i++) {
    for (let j = i + 1; j < clusterIds.length; j++) {
      const a = clusterIds[i]!;
      const b = clusterIds[j]!;
      let connected = false;
      state.graph.forEachEdge((_edge, attrs, source, target) => {
        if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
        const sourceCluster = state.graph.getNodeAttribute(source, "clusterId");
        const targetCluster = state.graph.getNodeAttribute(target, "clusterId");
        if ((sourceCluster === a && targetCluster === b) || (sourceCluster === b && targetCluster === a)) connected = true;
      });
      if (connected) continue;
      const sharedTag = [...(clusterTags.get(a) ?? new Set<string>())].find((tag) => (clusterTags.get(b) ?? new Set<string>()).has(tag));
      if (sharedTag) {
        missingSynthesis = `${getCommunityName(a)} and ${getCommunityName(b)} both use ${sharedTag}.`;
        break outer;
      }
    }
  }

  elements.readoutHighlights.innerHTML = [
    strongestBridge && fullGraph.hasNode(strongestBridge[0])
      ? `<li><span>Strongest bridge</span><strong>${escapeHtml(fullGraph.getNodeAttribute(strongestBridge[0], "title"))}</strong></li>`
      : `<li><span>Strongest bridge</span><strong>—</strong></li>`,
    crowdedEdgeType
      ? `<li><span>Most crowded edge type</span><strong>${escapeHtml(EDGE_LABELS[crowdedEdgeType[0]] ?? crowdedEdgeType[0])}</strong></li>`
      : `<li><span>Most crowded edge type</span><strong>—</strong></li>`,
    `<li><span>Likely missing synthesis</span><strong>${escapeHtml(missingSynthesis)}</strong></li>`,
  ].join("");
  elements.readoutSection.classList.toggle("hidden", order === 0);
}

function updateSeedFocus(nodeId: string | null): void {
  const isFullGraph = isFullGraphMode();
  const isMultiSeed = state.seedNodes.size > 1 && !isFullGraph;
  elements.clearSeed.classList.toggle("hidden", !nodeId);

  if (!nodeId) {
    elements.seedFocusTitle.textContent = "No seed selected";
    elements.seedDescription.textContent = "Search for a note to explore its neighborhood.";
    elements.seedSignalBadge.classList.add("hidden");
    elements.seedMetrics.classList.add("hidden");
    elements.seedStory.classList.add("hidden");
    return;
  }

  if (isFullGraph) {
    elements.seedFocusTitle.textContent = "Full graph";
    elements.seedDescription.textContent = "The entire vault is visible. Use community pressure and the structural readout to orient.";
    elements.seedSignalBadge.classList.add("hidden");
    elements.seedMetrics.classList.add("hidden");
    elements.seedStory.classList.add("hidden");
    return;
  }

  if (isMultiSeed) {
    elements.seedFocusTitle.textContent = `Multi-seed: ${state.seedNodes.size} notes`;
    elements.seedDescription.textContent = "This view combines several anchors into one shared neighborhood.";
    elements.seedSignalBadge.classList.add("hidden");
    elements.seedMetrics.classList.add("hidden");
    elements.seedStory.classList.add("hidden");
    return;
  }

  if (!fullGraph.hasNode(nodeId)) return;
  const attrs = fullGraph.getNodeAttributes(nodeId);
  const degree = fullGraph.degree(nodeId);
  const degreeVisible = visibleDegree(nodeId);
  const rank = state.pagerankRanks.get(nodeId) ?? state.pagerankRanks.size;
  const bridgeScore = computeSingleBridgeScore(nodeId);
  const visibleBridgeScores = [...computeBridgeScoresForVisibleNodes().entries()].sort((a, b) => b[1] - a[1]);
  // Strict ">" so ties (e.g. a row of zeros) never claim to beat each other.
  const beaten = visibleBridgeScores.filter(([id, score]) => id !== nodeId && bridgeScore > score).length;
  const higherThan = visibleBridgeScores.length > 1 ? Math.round((beaten / (visibleBridgeScores.length - 1)) * 100) : 0;
  const strictlyAbove = visibleBridgeScores.filter(([id, score]) => id !== nodeId && score > bridgeScore).length;
  const neighbors = getNeighborsForBridgeScore(nodeId);
  const bridgeNeighborCount = [...neighbors].filter((neighborId) => computeSingleBridgeScore(neighborId) > 0).length;
  const communityName = getCommunityName(attrs.clusterId);
  const communityRankValue = attrs.clusterId != null ? communityRank.get(attrs.clusterId) : undefined;

  elements.seedFocusTitle.textContent = attrs.title;
  elements.seedDescription.textContent = "Structural signals are computed from the currently visible graph slice.";
  elements.metricPagerank.textContent = `#${rank}`;
  elements.metricPagerankDetail.textContent = `of ${plural(state.pagerankRanks.size, "note")}`;
  elements.metricDegree.textContent = degree.toLocaleString();
  elements.metricDegree.title = "Degree total: every vault edge touching this note";
  elements.metricDegreeDetail.textContent = `${degreeVisible.toLocaleString()} visible · ${plural(bridgeNeighborCount, "bridge")}`;
  elements.metricCommunity.textContent = communityName;
  elements.metricCommunity.style.setProperty("--community-color", communityColor(attrs.clusterId));
  elements.metricCommunity.classList.toggle("metric-community-name", attrs.clusterId != null);
  elements.metricCommunityDetail.textContent = attrs.clusterId != null && communitySize.has(attrs.clusterId)
    ? `${plural(communitySize.get(attrs.clusterId) ?? 0, "note")} · #${(communityRankValue ?? 0) + 1} by size`
    : "No community assigned";
  elements.metricBridge.textContent = bridgeScore > 0 ? bridgeScore.toFixed(2) : "—";
  elements.metricBridgeDetail.textContent = bridgeScore > 0
    ? `higher than ${higherThan}% of visible notes`
    : "neighbors already link to each other";

  const communitySpread = new Set<number>();
  neighbors.forEach((neighborId) => {
    const clusterId = fullGraph.getNodeAttribute(neighborId, "clusterId");
    if (clusterId != null) communitySpread.add(clusterId);
  });

  let why = "Explore this node's neighborhood to discover how it connects to the broader knowledge graph.";
  if (bridgeScore > 0.3 && communitySpread.size >= 2) {
    why = "This note carries cross-cluster traffic that could be split into more specific synthesis notes.";
  } else if (rank < 50 && degree < 10) {
    why = "High structural importance despite few direct connections — likely a synthesis node that curates rather than collects.";
  } else if (degree > 30 && bridgeScore < 0.1) {
    why = "Many connections but low bridging value — most neighbors already know each other.";
  }

  const topBridgeNeighbor = [...neighbors]
    .map((neighborId) => {
      const edgeTypes = new Set<string>();
      fullGraph.forEachEdge(nodeId, (_edge, edgeAttrs, source, target) => {
        const other = source === nodeId ? target : source;
        if (other === neighborId && state.activeEdgeTypes.has(edgeAttrs.edgeType)) edgeTypes.add(edgeAttrs.edgeType);
      });
      return { neighborId, score: computeSingleBridgeScore(neighborId), edgeType: [...edgeTypes][0] ?? "related" };
    })
    .sort((a, b) => b.score - a.score)[0];

  elements.storyWhy.textContent = why;
  elements.storyNext.textContent = topBridgeNeighbor && fullGraph.hasNode(topBridgeNeighbor.neighborId)
    ? `Check the link toward "${fullGraph.getNodeAttribute(topBridgeNeighbor.neighborId, "title")}" for ${EDGE_LABELS[topBridgeNeighbor.edgeType] ?? topBridgeNeighbor.edgeType} overlap.`
    : "Inspect neighboring bridges to see where this neighborhood opens into adjacent clusters.";

  const topPct = visibleBridgeScores.length > 0 ? Math.max(1, Math.ceil(((strictlyAbove + 1) / visibleBridgeScores.length) * 100)) : 100;
  elements.seedSignalText.textContent = `Bridge top ${topPct}%`;
  elements.seedSignalBadge.classList.toggle("hidden", visibleBridgeScores.length === 0 || bridgeScore <= 0);
  elements.seedMetrics.classList.remove("hidden");
  elements.seedStory.classList.remove("hidden");
}

function pruneDisconnectedVisibleNodes(candidateNodes: Iterable<string>, allowIsolated: Set<string>): Set<string> {
  const visible = new Set<string>();
  for (const nodeId of candidateNodes) {
    // Seeds stay visible even when their type is toggled off; hiding the anchor makes no sense.
    if (nodePassesStaticFilters(nodeId) || (allowIsolated.has(nodeId) && fullGraph.hasNode(nodeId))) visible.add(nodeId);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const nodeId of [...visible]) {
      if (allowIsolated.has(nodeId)) continue;
      let hasVisibleEdge = false;
      fullGraph.forEachEdge(nodeId, (_edge, attrs, source, target) => {
        if (hasVisibleEdge) return;
        if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
        const other = source === nodeId ? target : source;
        if (!visible.has(other)) return;
        hasVisibleEdge = true;
      });
      if (!hasVisibleEdge) {
        visible.delete(nodeId);
        changed = true;
      }
    }
  }

  return visible;
}

/** One graph load, from either wire format, as node columns plus typed edges. */
interface GraphPayload {
  ids: string[];
  titles: string[];
  folders: string[];
  /** inferNodeType() per node. */
  nodeTypes: string[];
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
  /** Wire degree per node: every wire edge touching it (drives the initial size). */
  wireDegrees: ArrayLike<number>;
  /** Inline frontmatter (legacy format), or null when it loads on demand. */
  frontmatters: Array<Record<string, unknown>> | null;
  edges: StoreEdges;
  edgeTypeNames: string[];
  /** Wire edge count, including edges whose endpoints are missing (legacy only). */
  wireEdgeCount: number;
}

/**
 * Fast path: `/api/graph-columnar` + `/api/edges.bin`. Returns null (caller falls back
 * to `/api/graph`) on a 404, a network error or any payload that fails validation.
 */
async function fetchColumnarGraph(): Promise<GraphPayload | null> {
  try {
    const [columnarRes, edgesRes] = await Promise.all([
      fetch(FAST_ROUTES.graphColumnar),
      fetch(FAST_ROUTES.edgesBin),
    ]);
    // Validated below with isApiGraphColumnarResponse; a 503 here falls back to /api/graph.
    if (!columnarRes.ok || !edgesRes.ok) return null;
    const [columnar, buffer]: [unknown, ArrayBuffer] = await Promise.all([columnarRes.json(), edgesRes.arrayBuffer()]);
    if (!isApiGraphColumnarResponse(columnar)) return null;
    const edges = decodeEdgesBin(buffer);
    if (!edges || edges.count !== columnar.edgeCount) return null;
    return {
      ids: columnar.ids,
      titles: columnar.titles,
      folders: columnar.folders,
      nodeTypes: columnar.ids.map((id, i) => inferNodeType({ id, nodeType: columnar.nodeTypes[i], folder: columnar.folders[i] })),
      tags: columnar.tags,
      wordCounts: columnar.wordCounts,
      created: columnar.created,
      modified: columnar.modified,
      x: columnar.x,
      y: columnar.y,
      clusterIds: columnar.clusterIds,
      componentIds: columnar.componentIds,
      pageranks: columnar.pageranks,
      clusteringCoeffs: columnar.clusteringCoeffs,
      wireDegrees: columnar.degrees,
      frontmatters: null,
      edges,
      edgeTypeNames: columnar.edgeTypes,
      wireEdgeCount: edges.count,
    };
  } catch {
    return null;
  }
}

/** Legacy `/api/graph` (string-keyed nodes and edges, frontmatter inline). */
async function fetchLegacyGraph(): Promise<GraphPayload> {
  const graphRes = await fetchValidated(ROUTES.graph, isApiGraphResponse, { retry503: true });
  const nodes = graphRes.nodes;
  const index = new Map<string, number>();
  nodes.forEach((node, i) => index.set(node.id, i));
  const wireDegrees = new Map<string, number>();
  for (const edge of graphRes.edges) {
    wireDegrees.set(edge.source, (wireDegrees.get(edge.source) ?? 0) + 1);
    wireDegrees.set(edge.target, (wireDegrees.get(edge.target) ?? 0) + 1);
  }
  // Edges whose endpoints are not nodes are dropped, as before.
  const src: number[] = [];
  const dst: number[] = [];
  const weight: number[] = [];
  const type: number[] = [];
  const typeCode = new Map<string, number>();
  for (const edge of graphRes.edges) {
    const s = index.get(edge.source);
    const t = index.get(edge.target);
    if (s === undefined || t === undefined) continue;
    let code = typeCode.get(edge.type);
    if (code === undefined) {
      code = typeCode.size;
      if (code > 255) throw new Error("more than 256 edge types");
      typeCode.set(edge.type, code);
    }
    src.push(s);
    dst.push(t);
    weight.push(edge.weight);
    type.push(code);
  }
  return {
    ids: nodes.map((node) => node.id),
    titles: nodes.map((node) => node.title),
    folders: nodes.map((node) => node.folder),
    nodeTypes: nodes.map((node) => inferNodeType(node)),
    tags: nodes.map((node) => node.tags),
    wordCounts: nodes.map((node) => node.wordCount),
    created: nodes.map((node) => node.created),
    modified: nodes.map((node) => node.modified),
    x: nodes.map((node) => node.x),
    y: nodes.map((node) => node.y),
    clusterIds: nodes.map((node) => node.clusterId ?? null),
    componentIds: nodes.map((node) => node.componentId ?? null),
    pageranks: nodes.map((node) => node.pagerank ?? null),
    clusteringCoeffs: nodes.map((node) => node.clusteringCoeff ?? null),
    wireDegrees: nodes.map((node) => wireDegrees.get(node.id) ?? 0),
    frontmatters: nodes.map((node) => node.frontmatter ?? {}),
    edges: {
      count: src.length,
      src: Int32Array.from(src),
      dst: Int32Array.from(dst),
      weight: Float64Array.from(weight),
      type: Uint8Array.from(type),
    },
    edgeTypeNames: [...typeCode.keys()],
    wireEdgeCount: graphRes.edges.length,
  };
}

// Frontmatter is not part of the columnar payload. It loads on demand: one node via
// /api/note-meta (Inspector), or every node via /api/frontmatter (Data Lab filter,
// search match reasons). Loaded fields are merged into each node's existing
// `frontmatter` object, so visible-graph copies (shallow) see them too.
const frontmatterLoaded = new WeakSet<NodeAttrs>();
let allFrontmatterLoaded = true;
let frontmatterGeneration = 0;
let allFrontmatterPromise: Promise<boolean> | null = null;

function adoptFrontmatter(attrs: NodeAttrs, frontmatter: Record<string, unknown>): void {
  if (frontmatterLoaded.has(attrs)) return;
  Object.assign(attrs.frontmatter, frontmatter);
  frontmatterLoaded.add(attrs);
}

/** Resolve once every node's frontmatter is present (true), or it failed to load (false). */
function ensureAllFrontmatter(): Promise<boolean> {
  if (allFrontmatterLoaded) return Promise.resolve(true);
  if (allFrontmatterPromise) return allFrontmatterPromise;
  const generation = frontmatterGeneration;
  allFrontmatterPromise = fetch(FAST_ROUTES.frontmatter)
    .then((response): Promise<unknown> | null => (response.ok ? response.json() : null))
    .then((body) => {
      if (generation !== frontmatterGeneration) return false; // a newer graph replaced this one
      if (!isApiFrontmatterResponse(body) || body.frontmatters.length !== fullGraph.order) return false;
      body.frontmatters.forEach((frontmatter, i) => adoptFrontmatter(fullGraph.getNodeAttributes(fullGraph.idAt(i)), frontmatter));
      allFrontmatterLoaded = true;
      return true;
    })
    .catch(() => false)
    .finally(() => {
      if (generation === frontmatterGeneration) allFrontmatterPromise = null;
    });
  return allFrontmatterPromise;
}

/** Resolve once `nodeId`'s frontmatter is present (true), or it failed to load (false). */
async function ensureNodeFrontmatter(nodeId: string): Promise<boolean> {
  if (allFrontmatterLoaded || !fullGraph.hasNode(nodeId)) return true;
  const attrs = fullGraph.getNodeAttributes(nodeId);
  if (frontmatterLoaded.has(attrs)) return true;
  try {
    const response = await fetch(`${FAST_ROUTES.noteMeta}?path=${encodeURIComponent(nodeId)}`);
    const body: unknown = response.ok ? await response.json() : null;
    if (!isApiNoteMetaResponse(body) || body.id !== nodeId) return false;
    adoptFrontmatter(attrs, body.frontmatter);
    return true;
  } catch {
    return false;
  }
}

async function loadGraph(): Promise<void> {
  const metaRes = await fetchValidated(ROUTES.meta, isApiMetaResponse, { retry503: true });
  const payload = (metaRes.wireFormats?.includes("columnar-v1") ? await fetchColumnarGraph() : null) ?? await fetchLegacyGraph();

  state.meta = metaRes;
  const brandVault = document.getElementById("brand-vault");
  if (brandVault) brandVault.textContent = metaRes.vaultName ?? "";
  if (elements.statusEnrichment) {
    const buildLabel = formatBuildTimestamp(metaRes.lastReload);
    if (buildLabel) elements.statusEnrichment.textContent = buildLabel;
  }
  state.enrichment = {
    version: metaRes.enrichmentVersion ?? 0,
    communityCount: metaRes.enrichmentCommunityCount ?? 0,
    lastRunAt: metaRes.lastEnrichmentAt ?? 0,
  };
  fullGraph.clear();
  state.graph.clear();
  frontmatterGeneration++;
  allFrontmatterPromise = null;
  allFrontmatterLoaded = payload.frontmatters !== null;

  // Color the most frequent note types from the categorical palette; the long tail is "other".
  const nodeTypes = payload.nodeTypes;
  typeCounts.clear();
  for (const type of nodeTypes) typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
  typeColorMap.clear();
  [...typeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TYPE_PALETTE_SIZE)
    .forEach(([type], index) => typeColorMap.set(type, COMMUNITY_PALETTE[index]!));

  const n = payload.ids.length;
  const nodeAttrs: NodeAttrs[] = new Array(n);
  for (let ni = 0; ni < n; ni++) {
    const id = payload.ids[ni]!;
    const degree = payload.wireDegrees[ni] ?? 0;
    const nodeType = nodeTypes[ni]!;
    const label = truncateLabel(formatNodeLabel(payload.titles[ni]!, id));
    nodeAttrs[ni] = {
      x: payload.x[ni]!,
      y: payload.y[ni]!,
      label,
      shortLabel: label,
      title: payload.titles[ni]!,
      nodeType,
      folder: payload.folders[ni]!,
      tags: payload.tags[ni]!,
      frontmatter: payload.frontmatters?.[ni] ?? {},
      wordCount: payload.wordCounts[ni]!,
      created: payload.created[ni]!,
      modified: payload.modified[ni]!,
      clusterId: payload.clusterIds[ni] ?? null,
      componentId: payload.componentIds[ni] ?? null,
      pagerank: payload.pageranks[ni] ?? null,
      clusteringCoeff: payload.clusteringCoeffs[ni] ?? null,
      nodeIndex: ni,
      degree,
      size: mapDegreeToSize(degree),
      color: typeColor(nodeType),
      fixed: false,
      pinned: state.pinnedNodes.has(id),
    };
  }
  // Every wire edge is kept (multigraph semantics); load() rejects out-of-range indices.
  fullGraph.load(payload.ids, nodeAttrs, payload.edges, payload.edgeTypeNames);

  state.maxPageRank = 0;
  for (const attrs of nodeAttrs) {
    if (attrs.pagerank != null && attrs.pagerank > state.maxPageRank) {
      state.maxPageRank = attrs.pagerank;
    }
  }
  rebuildPagerankRanks();

  // Apply initial size mode (pagerank by default — re-size after maxPageRank is known)
  // Guard: only override degree-based sizes when pagerank data actually exists
  if (state.sizeMode === "pagerank" && state.maxPageRank > 0) {
    for (const attrs of nodeAttrs) attrs.size = mapPageRankToSize(attrs.pagerank, state.maxPageRank);
  }

  // Degree is the multigraph degree, so attrs.degree, fullGraph.degree() and the inspector agree.
  for (let ni = 0; ni < n; ni++) nodeAttrs[ni]!.degree = fullGraph.degree(payload.ids[ni]!);
  rebuildCommunityIndex();
  wikilinkResolver = new WikilinkResolver(fullGraph.nodes().map((id) => [id, id] as const));
  flare.prepare();
  void flare.loadLayout(metaRes.wireFormats?.includes("columnar-v1") ? () => fetch(FAST_ROUTES.layout) : null);

  const urlState = parseUrlState();
  state.activeEdgeTypes = new Set(urlState.edges.length ? urlState.edges : DEFAULT_EDGE_TYPES);
  state.disabledNodeTypes = new Set(urlState.types);
  state.depth = urlState.depth;
  elements.depthSlider.value = String(state.depth);
  updateDepthLabel();
  updateEmptyStateMetrics();
  if (typeof window !== "undefined" && /^(localhost|127\.0\.0\.1|::1)$/.test(window.location.hostname)) {
    // Invariant I3: the client graph holds every wire edge.
    if (fullGraph.size !== payload.wireEdgeCount) {
      console.warn(`fullGraph holds ${fullGraph.size} of ${payload.wireEdgeCount} wire edges`);
    }
  }
}

/** Label with a 3px background-colored halo so text stays >= 4.5:1 over any node or edge color. */
const customNodeLabel: NodeLabelDrawingFunction<NodeAttrs, EdgeAttrs> = (context, data, settings) => {
  if (!data.label) return;
  const label = truncateLabel(data.label);
  const size = settings.labelSize;
  context.font = `${settings.labelWeight} ${size}px ${settings.labelFont}`;
  const x = data.x + data.size + 4;
  const y = data.y + size / 3;
  context.lineJoin = "round";
  context.lineWidth = 3;
  context.strokeStyle = BACKGROUND;
  context.strokeText(label, x, y);
  context.fillStyle = settings.labelColor.color ?? LABEL_COLOR;
  context.fillText(label, x, y);
};

const customNodeHover: NodeHoverDrawingFunction<NodeAttrs, EdgeAttrs> = (context, data) => {
  const size = data.size;
  // The reducer blanks `label` for nodes drawn on the hover layer (so Sigma does not also
  // paint a plain label underneath, the "ghost" label) and passes the text as hoverLabel.
  const label = truncateLabel(((data as Record<string, unknown>).hoverLabel as string | undefined) ?? data.label ?? "");
  const selected = Boolean((data as Record<string, unknown>).selected);
  const pinned = Boolean((data as Record<string, unknown>).pinned);
  const hovered = Boolean((data as Record<string, unknown>).hovered);
  const highlightedNode = Boolean((data as Record<string, unknown>).highlightedNode);
  const ringColor = ((data as Record<string, unknown>).ringColor as string | undefined) ?? data.color;

  if (selected) {
    context.beginPath();
    context.strokeStyle = SELECTION_RING;
    context.lineWidth = 2;
    context.arc(data.x, data.y, size + 6, 0, Math.PI * 2);
    context.stroke();
  }

  if (pinned) {
    context.save();
    context.beginPath();
    context.strokeStyle = withAlpha("#f3bf4d", 0.95);
    context.lineWidth = 2.5;
    context.arc(data.x, data.y, size + 3, 0, Math.PI * 2);
    context.stroke();
    context.beginPath();
    context.fillStyle = "#f3bf4d";
    context.arc(data.x + size * 0.68, data.y - size * 0.68, 3, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }

  if (hovered) {
    context.beginPath();
    context.strokeStyle = ringColor;
    context.lineWidth = 2;
    context.arc(data.x, data.y, size + 2, 0, Math.PI * 2);
    context.stroke();
  }

  if (highlightedNode) {
    context.beginPath();
    context.strokeStyle = withAlpha("#fbbf24", 0.95);
    context.lineWidth = 2;
    context.arc(data.x, data.y, size + 5, 0, Math.PI * 2);
    context.stroke();
  }

  if (label) {
    context.save();
    context.font = `600 12px ${LABEL_FONT}`;
    const labelWidth = context.measureText(label).width;
    const paddingX = 8;
    const labelX = data.x + size + 8;
    const labelY = data.y - 11;
    context.fillStyle = withAlpha(BACKGROUND, 0.92);
    context.beginPath();
    context.roundRect(labelX - 4, labelY, labelWidth + paddingX * 2, 22, 10);
    context.fill();
    context.strokeStyle = withAlpha("#ffffff", 0.14);
    context.stroke();
    context.fillStyle = LABEL_COLOR;
    context.fillText(label, labelX + paddingX - 4, labelY + 15);
    context.restore();
  }
};

function initRenderer(): void {
  const renderer = new Sigma<NodeAttrs, EdgeAttrs>(state.graph, elements.container, {
    hideEdgesOnMove: true,
    labelRenderedSizeThreshold: 6,
    labelDensity: 0.8,
    labelGridCellSize: 120,
    defaultEdgeType: "edges-fast",
    edgeProgramClasses: { "edges-fast": EdgeLineProgram },
    enableEdgeEvents: true,
    // Edge type is encoded by color (dock legend) and named in the hover tooltip;
    // rotated edge labels piled up unreadably on hover.
    renderEdgeLabels: false,
    // Data Lab hides the container (display: none); a scheduled render must not throw there.
    allowInvalidContainer: true,
    minCameraRatio: 0.02,
    maxCameraRatio: 10,
    defaultEdgeColor: DEFAULT_EDGE_COLOR,
    defaultNodeColor: DEFAULT_NODE_COLOR,
    labelColor: { color: LABEL_COLOR },
    labelFont: LABEL_FONT,
    labelSize: 12,
    labelWeight: "500",
    stagePadding: 40,
    defaultDrawNodeLabel: customNodeLabel,
    defaultDrawNodeHover: customNodeHover,
    zIndex: true,
  });

  renderer.setSetting("nodeReducer", (node, data) => {
    const attrs = state.graph.getNodeAttributes(node);
    const result: Record<string, unknown> = {
      ...data,
      label: attrs.shortLabel,
    };

    if (!state.visibleNodes.has(node)) {
      result.hidden = true;
      return result;
    }

    const isHovered = node === state.hoveredNode;
    const isNeighbor = state.hoveredNeighbors.has(node);
    const isSelected = node === state.selectedNode;
    const pinned = Boolean(attrs.pinned);
    const isHighlighted = state.highlightedNodes.has(node);
    const focusMode = Boolean(state.hoveredNode);

    let color = state.colorMode === "community" ? communityColor(attrs.clusterId) : typeColor(attrs.nodeType);
    let size = state.sizeMode === "pagerank" && state.maxPageRank > 0 ? mapPageRankToSize(attrs.pagerank, state.maxPageRank) : attrs.size;
    let label = attrs.shortLabel;
    let hidden = false;

    const isFilterMatch = state.searchMode === "filter" && state.filterQuery.length > 0 && state.filterMatches.has(node);
    const isFilterDim = state.searchMode === "filter" && state.filterQuery.length > 0 && !state.filterMatches.has(node);

    if (isFilterDim) {
      color = withAlpha(color, 0.1);
      label = "";
    } else if (focusMode && !isHovered && !isNeighbor) {
      color = withAlpha(color, 0.15);
      label = "";
    }

    if (isHovered) {
      size *= 1.3;
      label = attrs.shortLabel;
    } else if (isSelected) {
      label = attrs.shortLabel;
    }

    if (isHighlighted && !isSelected) {
      size = Math.min(14, size + 2);
      label = attrs.shortLabel;
    }

    // Seeds and the top PageRank hubs always get a label so the map has landmarks.
    const isSeedLandmark = state.seedNodes.has(node) && !isFullGraphMode();
    const hubRank = state.pagerankRanks.get(node);
    const isHubLandmark = hubRank != null && hubRank <= FORCED_LABEL_HUBS;
    const isLandmark = (isSeedLandmark || isHubLandmark) && label !== "";
    const onHoverLayer = isHovered || isSelected || pinned || isHighlighted;

    if (hidden) result.hidden = true;
    result.color = color;
    result.size = size;
    result.forceLabel = isHovered || isSelected || isFilterMatch || isHighlighted || isLandmark;
    result.zIndex = onHoverLayer ? 2 : 1;
    result.highlighted = onHoverLayer;
    result.hovered = isHovered;
    result.selected = isSelected;
    result.pinned = pinned;
    result.highlightedNode = isHighlighted;
    result.ringColor = isHighlighted ? "#fbbf24" : color;
    // Hover-layer nodes draw their own label pill; blank the plain label so it is not painted twice.
    result.hoverLabel = onHoverLayer ? (label || attrs.shortLabel) : undefined;
    result.label = onHoverLayer ? "" : label;
    return result;
  });

  renderer.setSetting("edgeReducer", (edge, data) => {
    const edgeType = state.graph.getEdgeAttribute(edge, "edgeType");
    const source = state.graph.source(edge);
    const target = state.graph.target(edge);
    const result: Record<string, unknown> = { ...data };

    if (!state.visibleNodes.has(source) || !state.visibleNodes.has(target)) {
      result.hidden = true;
      return result;
    }

    if (!state.activeEdgeTypes.has(edgeType)) {
      result.hidden = true;
      return result;
    }

    const isHovered = edge === state.hoveredEdge;
    const connectedToHovered = source === state.hoveredNode || target === state.hoveredNode;
    const baseAlpha = edgeType === "tag" || edgeType === "tag_cooccurrence" ? EDGE_TAG_ALPHA : EDGE_BASE_ALPHA;
    if (state.hoveredNode) {
      result.color = connectedToHovered ? withAlpha(edgeColor(edgeType), 1) : withAlpha(edgeColor(edgeType), 0.12);
      result.size = connectedToHovered ? 1.5 : 0.5;
    } else if (isHovered) {
      result.color = withAlpha(edgeColor(edgeType), 1);
      result.size = Math.max(1.5, state.graph.getEdgeAttribute(edge, "size"));
    } else {
      result.color = withAlpha(edgeColor(edgeType), baseAlpha);
      result.size = Math.max(0.7, state.graph.getEdgeAttribute(edge, "size"));
    }

    result.label = "";
    result.zIndex = isHovered ? 2 : 1;

    return result;
  });

  renderer.on("enterNode", ({ node }) => {
    if (flare.active) return;
    state.hoveredNode = node;
    // Neighbors come from state.graph (visible) since we only highlight what's on screen
    state.hoveredNeighbors = new Set(state.graph.hasNode(node) ? state.graph.neighbors(node) : []);
    refreshRenderer();
  });

  renderer.on("leaveNode", () => {
    if (flare.active) return;
    state.hoveredNode = null;
    state.hoveredNeighbors.clear();
    refreshRenderer();
  });

  renderer.on("enterEdge", ({ edge }) => {
    if (flare.active) return;
    state.hoveredEdge = edge;
    if (state.graph.hasEdge(edge)) {
      const attrs = state.graph.getEdgeAttributes(edge);
      const sourceTitle = state.graph.getNodeAttribute(state.graph.source(edge), "title");
      const targetTitle = state.graph.getNodeAttribute(state.graph.target(edge), "title");
      elements.container.title = `${attrs.label}: ${sourceTitle} ↔ ${targetTitle}`;
    }
    refreshRenderer();
  });

  renderer.on("leaveEdge", () => {
    if (flare.active) return;
    state.hoveredEdge = null;
    elements.container.removeAttribute("title");
    refreshRenderer();
  });

  renderer.on("clickNode", ({ node, event }) => {
    if (flare.active) return;
    event.preventSigmaDefault();
    const originalEvent = event.original as MouseEvent;
    if ((originalEvent.metaKey || originalEvent.ctrlKey) && state.seedNodes.size > 0) {
      // Cmd/Ctrl+click: add to existing seed set
      if (fullGraph.hasNode(node)) {
        state.seedNodes.add(node);
        recomputeVisibleNodes();
        fitVisibleNodes();
      }
      return;
    }
    state.selectedNode = node;
    showDetailPanel(node);
    refreshRenderer();
  });

  renderer.on("clickStage", () => {
    if (flare.active) return;
    if (!state.draggingNode) {
      state.selectedNode = null;
      hideDetailPanel();
      refreshRenderer();
    }
  });

  renderer.on("doubleClickNode", ({ node, event }) => {
    if (flare.active) return;
    event.preventSigmaDefault();
    expandNode(node);
  });

  renderer.on("rightClickNode", ({ node, event }) => {
    if (flare.active) return;
    event.preventSigmaDefault();
    if (state.graph.getNodeAttribute(node, "fixed")) {
      state.graph.setNodeAttribute(node, "fixed", false);
      if (fullGraph.hasNode(node)) fullGraph.setNodeAttribute(node, "fixed", false);
      syncDraggedNode(node);
      setLayoutStatus("running");
      sendWorkerMessage({ type: "reheat" });
      refreshRenderer();
      return;
    }
    collapseNode(node);
  });

  // A plain click must not pin the node or reheat the layout. Dragging starts only once
  // the pointer has moved more than DRAG_THRESHOLD_PX from where it went down.
  const DRAG_THRESHOLD_PX = 4;
  let pointerDown: { node: string; x: number; y: number } | null = null;
  let dragStarted = false;

  renderer.on("downNode", ({ node, event }) => {
    if (flare.active) return;
    event.preventSigmaDefault();
    pointerDown = { node, x: event.x, y: event.y };
    dragStarted = false;
    state.draggingNode = node;
  });

  renderer.getMouseCaptor().on("mousemovebody", (event) => {
    if (!state.draggingNode || !state.renderer) return;
    if (!dragStarted) {
      if (!pointerDown || Math.hypot(event.x - pointerDown.x, event.y - pointerDown.y) <= DRAG_THRESHOLD_PX) return;
      dragStarted = true;
      state.graph.setNodeAttribute(state.draggingNode, "fixed", true);
      if (fullGraph.hasNode(state.draggingNode)) fullGraph.setNodeAttribute(state.draggingNode, "fixed", true);
      if (state.layoutWorker) {
        setLayoutStatus("running");
        sendWorkerMessage({ type: "reheat" });
      }
    }
    const position = state.renderer.viewportToGraph({ x: event.x, y: event.y });
    state.graph.mergeNodeAttributes(state.draggingNode, {
      x: position.x,
      y: position.y,
      fixed: true,
    });
    if (fullGraph.hasNode(state.draggingNode)) {
      fullGraph.mergeNodeAttributes(state.draggingNode, {
        x: position.x,
        y: position.y,
        fixed: true,
      });
    }
    syncDraggedNode(state.draggingNode, position.x, position.y, true);
    refreshRenderer([state.draggingNode]);
  });

  renderer.getMouseCaptor().on("mouseup", () => {
    if (!state.draggingNode) return;
    const wasDrag = dragStarted;
    const node = state.draggingNode;
    pointerDown = null;
    dragStarted = false;
    // Defer clearing so the click handlers that fire after mouseup still see the drag.
    window.setTimeout(() => { if (state.draggingNode === node) state.draggingNode = null; }, 0);
    if (!wasDrag) return;
    syncDraggedNode(node);
    if (state.layoutWorker) {
      setLayoutStatus("running");
      sendWorkerMessage({ type: "reheat" });
    }
    refreshRenderer();
  });

  state.renderer = renderer;
}

function refreshRenderer(nodes?: string[], skipStatusUpdate = false): void {
  if (!state.renderer) return;
  if (nodes?.length) {
    state.renderer.refresh({ partialGraph: { nodes }, skipIndexation: true });
  } else {
    state.renderer.refresh({ skipIndexation: true });
  }
  if (!skipStatusUpdate) updateStatusBar();
}

function fitVisibleNodes(): void {
  if (!state.renderer || state.visibleNodes.size === 0) return;
  // Sigma normalizes graph coords to a [0,1] box internally — the camera operates
  // in that normalized space, NOT raw graph coords. (0.5, 0.5, ratio 1) fits the visible
  // nodes' centers; ratio 1.1 leaves room for labels of nodes on the outer edge.
  state.renderer
    .getCamera()
    .animate({ x: 0.5, y: 0.5, ratio: 1.1, angle: 0 }, { duration: reducedMotion() ? 0 : 300 });
}

function buildNeighborhood(seeds: string | string[], depth: number): Set<string> {
  const seedArray = Array.isArray(seeds) ? seeds : [seeds];
  const visible = new Set<string>(seedArray.filter((id) => fullGraph.hasNode(id)));
  const queue: Array<{ node: string; depth: number }> = seedArray
    .filter((id) => fullGraph.hasNode(id))
    .map((id) => ({ node: id, depth: 0 }));
  while (queue.length) {
    const current = queue.shift()!;
    if (current.depth >= depth) continue;
    fullGraph.forEachEdge(current.node, (_edge, attrs, source, target) => {
      if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
      const neighbor = source === current.node ? target : source;
      if (visible.has(neighbor)) return;
      visible.add(neighbor);
      queue.push({ node: neighbor, depth: current.depth + 1 });
    });
  }
  return visible;
}

function recomputeVisibleNodes(): void {
  if (!state.seedNode) {
    if (flare.active) return; // the overview owns the Sigma graph
    state.visibleNodes = new Set<string>();
    state.highlightedNodes.clear();
    state.pivotTag = null;
    state.lastExpandedNode = null;
    setChromeVisible(false);
    syncVisibleGraph();
    updateUrlState();
    renderEdgeLegend();
    updateStatusBar();
    stopLayoutWorker();
    refreshRenderer();
    return;
  }

  if (isFullGraphMode()) {
    state.visibleNodes = new Set(fullGraph.filterNodes((nodeId) => nodePassesStaticFilters(nodeId)));
    finishVisibleRecompute();
    return;
  }

  const seeds = state.seedNodes.size > 0 ? [...state.seedNodes] : [state.seedNode];
  const nextVisible = buildNeighborhood(seeds, state.depth);
  for (const expanded of state.manuallyExpanded) {
    if (!fullGraph.hasNode(expanded)) continue;
    nextVisible.add(expanded);
    for (const neighbor of fullGraph.neighbors(expanded)) nextVisible.add(neighbor);
  }
  for (const nodeId of state.highlightedNodes) {
    if (fullGraph.hasNode(nodeId)) nextVisible.add(nodeId);
  }

  const isolatedAllowed = new Set<string>(state.seedNodes.size > 0 ? [...state.seedNodes] : [state.seedNode]);
  for (const nodeId of state.highlightedNodes) isolatedAllowed.add(nodeId);
  state.visibleNodes = pruneDisconnectedVisibleNodes(nextVisible, isolatedAllowed);
  finishVisibleRecompute();
}

function finishVisibleRecompute(): void {
  setChromeVisible(true);
  syncVisibleGraph();
  updateUrlState();
  renderEdgeLegend();
  updateStatusBar();
  updateSeedFocus(state.seedNode);
  updateCommunityPressure();
  updateStructuralReadout();
  applySelectedLayout();
  refreshRenderer();
}

function seedFullGraph(): void {
  const allNodes = fullGraph.nodes();
  if (allNodes.length === 0) return;
  flare.exit();

  // For very large graphs (>500 nodes), warn the user
  if (allNodes.length > 500) {
    const confirmed = window.confirm(
      `The full graph has ${allNodes.length.toLocaleString()} nodes.\n\nRendering all of them may be slow. Continue?`,
    );
    if (!confirmed) return;
  }

  // Make ALL nodes visible (no seed-based BFS — just show everything that passes the type filter)
  state.seedNodes = new Set(allNodes);
  state.seedNode = allNodes[0];
  state.manuallyExpanded.clear();
  state.highlightedNodes.clear();
  state.pivotTag = null;
  state.lastExpandedNode = null;
  state.visibleNodes = new Set(allNodes.filter((nodeId) => nodePassesStaticFilters(nodeId)));
  setChromeVisible(true);
  syncVisibleGraph();
  updateUrlState();
  renderEdgeLegend();
  updateStatusBar();
  updateSeedFocus(state.seedNode);
  updateCommunityPressure();
  updateStructuralReadout();
  updateTrail("__full__", "Full graph", 0);
  applySelectedLayout();
  refreshRenderer();
  fitVisibleNodes();
  void warmStartFullGraphLayout();
  announce(`Full graph: ${plural(state.visibleNodes.size, "note")}, ${plural(countVisibleEdgesOfActiveTypes(), "visible edge")}, ${plural(communityRank.size, "community", "communities")}.`);
}

/**
 * If the server has a converged full-graph layout (`/api/layout`), restart the force
 * layout from it. A 204 means it is still being computed (and will be cached for the
 * next visit); the client layout then simply carries on.
 */
async function warmStartFullGraphLayout(): Promise<void> {
  if (!state.meta?.wireFormats?.includes("columnar-v1") || state.layoutAlgorithm !== "fa3") return;
  const order = fullGraph.order;
  let positions: Float32Array;
  try {
    const response = await fetch(FAST_ROUTES.layout);
    if (response.status !== 200) return;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== order * 8) return;
    positions = new Float32Array(buffer);
  } catch {
    return;
  }
  if (!isFullGraphMode() || fullGraph.order !== order || state.layoutAlgorithm !== "fa3") return;
  for (let i = 0; i < order; i++) {
    const x = positions[i * 2]!;
    const y = positions[i * 2 + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  }
  const moved: string[] = [];
  for (let i = 0; i < order; i++) {
    const nodeId = fullGraph.idAt(i);
    const x = positions[i * 2]!;
    const y = positions[i * 2 + 1]!;
    fullGraph.mergeNodeAttributes(nodeId, { x, y });
    if (state.graph.hasNode(nodeId) && !state.graph.getNodeAttribute(nodeId, "fixed")) {
      const attrs = state.graph.getNodeAttributes(nodeId);
      attrs.x = x;
      attrs.y = y;
      moved.push(nodeId);
    }
  }
  state.renderer?.refresh({ partialGraph: { nodes: moved }, skipIndexation: false, schedule: true });
  rebuildLayoutWorker();
  fitVisibleNodes();
}

function seedMultipleNodes(ids: string[]): void {
  const valid = ids.filter((id) => fullGraph.hasNode(id));
  if (valid.length === 0) return;
  flare.exit();
  state.seedNodes = new Set(valid);
  state.seedNode = valid[0];
  state.manuallyExpanded.clear();
  state.highlightedNodes.clear();
  state.pivotTag = null;
  state.lastExpandedNode = null;
  updateTrail("__multi__", `Multi-seed: ${valid.length} notes`, 0);
  recomputeVisibleNodes();
  fitVisibleNodes();
}

function seedNode(nodeId: string): void {
  if (!fullGraph.hasNode(nodeId)) return;
  flare.exit();
  state.seedNodes = new Set([nodeId]);
  state.seedNode = nodeId;
  state.manuallyExpanded.clear();
  state.highlightedNodes.clear();
  state.pivotTag = null;
  state.lastExpandedNode = null;
  state.selectedNode = nodeId;
  updateTrail(nodeId, fullGraph.getNodeAttribute(nodeId, "title"), state.depth);
  recomputeVisibleNodes();
  showDetailPanel(nodeId);
  fitVisibleNodes();
  announce(`Seeded ${fullGraph.getNodeAttribute(nodeId, "title")}: ${plural(state.visibleNodes.size, "note")}, ${plural(countVisibleEdgesOfActiveTypes(), "visible edge")}.`);
  // Re-fit once the worker converges — handled by worker onmessage now.
}

function expandNode(nodeId: string): void {
  if (!state.seedNode || !fullGraph.hasNode(nodeId)) return;
  const degree = fullGraph.degree(nodeId);
  if (degree > 100) {
    // Require explicit confirmation before flooding the view with 100+ nodes
    const title = fullGraph.getNodeAttribute(nodeId, "title");
    const confirmed = window.confirm(
      `"${title}" has ${degree} neighbors.\n\nAdding this many nodes may slow layout. Continue?`,
    );
    if (!confirmed) {
      elements.statusSummary.textContent = `Skipped expand — ${title} has ${degree} neighbors.`;
      return;
    }
  }
  state.manuallyExpanded.add(nodeId);
  state.lastExpandedNode = nodeId;
  const title = fullGraph.getNodeAttribute(nodeId, "title");
  recomputeVisibleNodes();
  fitVisibleNodes();
  elements.statusSummary.textContent = `Expanded ${title}`;
}

function collapseNode(nodeId: string): void {
  if (!state.seedNode) return;

  // If collapsing a seed node, remove it from seedNodes and rebuild
  if (state.seedNodes.has(nodeId)) {
    state.seedNodes.delete(nodeId);
    if (state.seedNodes.size === 0) {
      // All seeds removed — return to empty state
      state.seedNode = null;
      state.manuallyExpanded.clear();
      state.selectedNode = null;
      hideDetailPanel();
      recomputeVisibleNodes();
      return;
    }
    // Update primary seed to first remaining seed
    state.seedNode = [...state.seedNodes][0];
    state.manuallyExpanded.clear();
    if (state.selectedNode === nodeId) {
      state.selectedNode = null;
      hideDetailPanel();
    }
    recomputeVisibleNodes();
    return;
  }

  state.manuallyExpanded.delete(nodeId);
  state.visibleNodes.delete(nodeId);

  // Compute the baseline neighborhood ONCE outside the loop — the previous
  // implementation recomputed BFS for every candidate on every pass, which
  // degraded to O(N²·E) and froze the UI on dense graphs.
  const seeds = state.seedNodes.size > 0 ? [...state.seedNodes] : [state.seedNode];
  const baseline = buildNeighborhood(seeds, state.depth);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of [...state.visibleNodes]) {
      if (state.seedNodes.has(candidate)) continue;
      if (state.manuallyExpanded.has(candidate)) continue;
      if (baseline.has(candidate)) continue;
      const hasVisibleNeighbor = fullGraph.neighbors(candidate).some((neighbor) => state.visibleNodes.has(neighbor));
      if (!hasVisibleNeighbor) {
        state.visibleNodes.delete(candidate);
        changed = true;
      }
    }
  }

  if (state.selectedNode === nodeId) {
    state.selectedNode = null;
    hideDetailPanel();
  }

  syncVisibleGraph();
  updateUrlState();
  renderEdgeLegend();
  updateStatusBar();
  applySelectedLayout();
  refreshRenderer();
}

function syncDraggedNode(nodeId: string, x?: number, y?: number, fixed?: boolean): void {
  const index = state.layoutNodeIndex.get(nodeId);
  if (index === undefined) return;
  sendWorkerMessage({
    type: "sync",
    updates: [
      {
        index,
        x: x ?? state.graph.getNodeAttribute(nodeId, "x"),
        y: y ?? state.graph.getNodeAttribute(nodeId, "y"),
        fixed: fixed ?? state.graph.getNodeAttribute(nodeId, "fixed"),
      },
    ],
  });
}

function stopLayoutWorker(): void {
  if (state.layoutWorker) {
    state.layoutWorker.terminate();
    state.layoutWorker = null;
  }
  state.layoutNodeOrder = [];
  state.layoutNodeIndex.clear();
  setLayoutStatus("idle", 0);
}

function sendWorkerMessage(message: WorkerMessage): void {
  state.layoutWorker?.postMessage(message);
}

function rebuildLayoutWorker(): void {
  stopLayoutWorker();
  if (state.visibleNodes.size === 0) return;

  const visibleNodeOrder = [...state.visibleNodes];
  const visibleIndex = new Map<string, number>();
  visibleNodeOrder.forEach((node, index) => visibleIndex.set(node, index));

  const count = visibleNodeOrder.length;
  const positions = new Float32Array(count * 2);
  const sizes = new Float32Array(count);
  const fixed = new Uint8Array(count);
  for (let index = 0; index < count; index++) {
    const attrs = state.graph.getNodeAttributes(visibleNodeOrder[index]!);
    positions[index * 2] = attrs.x;
    positions[index * 2 + 1] = attrs.y;
    sizes[index] = attrs.size;
    fixed[index] = attrs.fixed ? 1 : 0;
  }

  const layoutEdges: number[] = [];
  const seenEdges = new Set<string>();
  for (const node of visibleNodeOrder) {
    state.graph.forEachEdge(node, (edge, attrs, source, target) => {
      if (seenEdges.has(edge)) return;
      seenEdges.add(edge);
      if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
      const sourceIndex = visibleIndex.get(source);
      const targetIndex = visibleIndex.get(target);
      if (sourceIndex === undefined || targetIndex === undefined) return;
      layoutEdges.push(sourceIndex, targetIndex, attrs.weight);
    });
  }

  const worker = new Worker("/dist/fa3-worker.js", { type: "module" });
  state.layoutWorker = worker;
  state.layoutNodeOrder = visibleNodeOrder;
  state.layoutNodeIndex = visibleIndex;
  setLayoutStatus("running");

  // Capture identity in closure — if a later rebuild swaps out state.layoutWorker,
  // stale messages from the old worker must be ignored. Without this guard,
  // the old worker's position indices (which reference the OLD visibleNodeOrder)
  // get applied to the NEW state.layoutNodeOrder, scattering positions.
  const myOrder = visibleNodeOrder;
  worker.onmessage = (rawEvent: MessageEvent<WorkerResultMessage>) => {
    if (state.layoutWorker !== worker) return; // stale — new worker has taken over
    const event = rawEvent.data;
    if (event.type !== "positions") return;
    const positions = event.positions;
    // Direct x/y writes on both graphs (reseeding/expanding reads fullGraph positions),
    // then one batched Sigma refresh: the same end state as a mergeNodeAttributes per
    // node, without an attribute event per node per tick.
    const moved: string[] = [];
    for (let index = 0; index < myOrder.length; index++) {
      const nodeId = myOrder[index]!;
      if (state.draggingNode === nodeId) continue;
      const x = positions[index * 2]!;
      const y = positions[index * 2 + 1]!;
      if (state.graph.hasNode(nodeId)) {
        const attrs = state.graph.getNodeAttributes(nodeId);
        attrs.x = x;
        attrs.y = y;
        moved.push(nodeId);
      }
      if (fullGraph.hasNode(nodeId)) fullGraph.mergeNodeAttributes(nodeId, { x, y });
    }
    setLayoutStatus(event.settled ? "settled" : "running", event.energy);
    state.renderer?.refresh({ partialGraph: { nodes: moved }, skipIndexation: false, schedule: true });
    // Final fit once the first converged message arrives — the setTimeout
    // fits in seedNode() are wishful; this is deterministic.
    if (event.settled && !event.capped) {
      fitVisibleNodes();
    }
  };

  const edges = Float64Array.from(layoutEdges);
  worker.postMessage(
    { type: "init-typed", positions, sizes, fixed, edges } satisfies FA3InitMessage,
    [positions.buffer, sizes.buffer, fixed.buffer, edges.buffer],
  );
}

function applyCircularLayout(): void {
  stopLayoutWorker();
  const nodeIds = [...state.visibleNodes];
  const N = nodeIds.length;
  if (N === 0) return;

  // Sort by clusterId ascending (nulls last), then degree descending
  nodeIds.sort((a, b) => {
    const ca = fullGraph.hasNode(a) ? fullGraph.getNodeAttribute(a, "clusterId") : null;
    const cb = fullGraph.hasNode(b) ? fullGraph.getNodeAttribute(b, "clusterId") : null;
    if (ca === null && cb === null) return 0;
    if (ca === null) return 1;
    if (cb === null) return -1;
    if (ca !== cb) return ca - cb;
    const da = state.graph.hasNode(a) ? state.graph.degree(a) : 0;
    const db = state.graph.hasNode(b) ? state.graph.degree(b) : 0;
    return db - da;
  });

  const R = Math.max(100, N * 3);
  for (let i = 0; i < N; i++) {
    const nodeId = nodeIds[i];
    const angle = (2 * Math.PI * i) / N;
    const x = R * Math.cos(angle);
    const y = R * Math.sin(angle);
    if (state.graph.hasNode(nodeId)) state.graph.mergeNodeAttributes(nodeId, { x, y });
    if (fullGraph.hasNode(nodeId)) fullGraph.mergeNodeAttributes(nodeId, { x, y });
  }

  refreshRenderer();
  fitVisibleNodes();
  setLayoutStatus("idle");
  elements.statusLayout.textContent = "Circular layout applied";
}

function applyRandomLayout(): void {
  stopLayoutWorker();
  const nodeIds = [...state.visibleNodes];
  for (const nodeId of nodeIds) {
    const x = (Math.random() - 0.5) * 400;
    const y = (Math.random() - 0.5) * 400;
    if (state.graph.hasNode(nodeId)) state.graph.mergeNodeAttributes(nodeId, { x, y });
    if (fullGraph.hasNode(nodeId)) fullGraph.mergeNodeAttributes(nodeId, { x, y });
  }

  refreshRenderer();
  fitVisibleNodes();
  setLayoutStatus("idle");
  elements.statusLayout.textContent = "Random layout applied";
}

function applyFruchtermanReingold(): void {
  stopLayoutWorker();
  const nodeIds = [...state.visibleNodes].filter((n) => state.graph.hasNode(n));
  const N = nodeIds.length;
  if (N === 0) return;

  const area = N * 100;
  const k = Math.sqrt(area / N);
  const iterations = 50;
  let temperature = N * 0.1;
  const cooling = temperature / (iterations + 1);

  // Initialize from current positions
  const pos = new Map<string, { x: number; y: number }>();
  for (const id of nodeIds) {
    pos.set(id, { x: state.graph.getNodeAttribute(id, "x"), y: state.graph.getNodeAttribute(id, "y") });
  }

  for (let iter = 0; iter < iterations; iter++) {
    // Repulsive forces between all pairs
    const disp = new Map<string, { dx: number; dy: number }>();
    for (const id of nodeIds) disp.set(id, { dx: 0, dy: 0 });

    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const pi = pos.get(nodeIds[i])!;
        const pj = pos.get(nodeIds[j])!;
        let dx = pi.x - pj.x;
        let dy = pi.y - pj.y;
        const dist = Math.max(0.01, Math.sqrt(dx * dx + dy * dy));
        const force = (k * k) / dist;
        dx = (dx / dist) * force;
        dy = (dy / dist) * force;
        disp.get(nodeIds[i])!.dx += dx;
        disp.get(nodeIds[i])!.dy += dy;
        disp.get(nodeIds[j])!.dx -= dx;
        disp.get(nodeIds[j])!.dy -= dy;
      }
    }

    // Attractive forces along edges
    state.graph.forEachEdge((_edge, _attrs, source, target) => {
      const ps = pos.get(source);
      const pt = pos.get(target);
      if (!ps || !pt) return;
      const dx = ps.x - pt.x;
      const dy = ps.y - pt.y;
      const dist = Math.max(0.01, Math.sqrt(dx * dx + dy * dy));
      const force = (dist * dist) / k;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      disp.get(source)!.dx -= fx;
      disp.get(source)!.dy -= fy;
      disp.get(target)!.dx += fx;
      disp.get(target)!.dy += fy;
    });

    // Apply displacements clamped by temperature
    for (const id of nodeIds) {
      const d = disp.get(id)!;
      const dist = Math.max(0.01, Math.sqrt(d.dx * d.dx + d.dy * d.dy));
      const p = pos.get(id)!;
      p.x += (d.dx / dist) * Math.min(dist, temperature);
      p.y += (d.dy / dist) * Math.min(dist, temperature);
    }
    temperature -= cooling;
  }

  for (const id of nodeIds) {
    const p = pos.get(id)!;
    state.graph.mergeNodeAttributes(id, { x: p.x, y: p.y });
    if (fullGraph.hasNode(id)) fullGraph.mergeNodeAttributes(id, { x: p.x, y: p.y });
  }

  refreshRenderer();
  fitVisibleNodes();
  setLayoutStatus("idle");
  elements.statusLayout.textContent = "Fruchterman-Reingold layout applied";
}

function applyGridLayout(): void {
  stopLayoutWorker();
  const nodeIds = [...state.visibleNodes].filter((n) => state.graph.hasNode(n));
  const N = nodeIds.length;
  if (N === 0) return;

  // Sort by type then degree descending
  nodeIds.sort((a, b) => {
    const ta = fullGraph.hasNode(a) ? fullGraph.getNodeAttribute(a, "nodeType") : "";
    const tb = fullGraph.hasNode(b) ? fullGraph.getNodeAttribute(b, "nodeType") : "";
    if (ta !== tb) return ta.localeCompare(tb);
    const da = state.graph.hasNode(a) ? state.graph.degree(a) : 0;
    const db = state.graph.hasNode(b) ? state.graph.degree(b) : 0;
    return db - da;
  });

  const cols = Math.ceil(Math.sqrt(N));
  const spacing = 30;
  for (let i = 0; i < N; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = col * spacing - (cols * spacing) / 2;
    const y = row * spacing - (Math.ceil(N / cols) * spacing) / 2;
    if (state.graph.hasNode(nodeIds[i])) state.graph.mergeNodeAttributes(nodeIds[i], { x, y });
    if (fullGraph.hasNode(nodeIds[i])) fullGraph.mergeNodeAttributes(nodeIds[i], { x, y });
  }

  refreshRenderer();
  fitVisibleNodes();
  setLayoutStatus("idle");
  elements.statusLayout.textContent = "Grid layout applied";
}

function applyConcentricLayout(): void {
  stopLayoutWorker();
  const nodeIds = [...state.visibleNodes].filter((n) => state.graph.hasNode(n));
  const N = nodeIds.length;
  if (N === 0) return;

  // Sort by degree descending — highest degree at center
  nodeIds.sort((a, b) => {
    const da = state.graph.hasNode(a) ? state.graph.degree(a) : 0;
    const db = state.graph.hasNode(b) ? state.graph.degree(b) : 0;
    return db - da;
  });

  // Place in concentric rings — ring 0 has 1 node, ring 1 has 6, ring 2 has 12, etc.
  let placed = 0;
  let ring = 0;
  const ringSpacing = 40;
  while (placed < N) {
    const nodesInRing = ring === 0 ? 1 : ring * 6;
    const r = ring * ringSpacing;
    for (let i = 0; i < nodesInRing && placed < N; i++) {
      const angle = (2 * Math.PI * i) / nodesInRing;
      const x = r * Math.cos(angle);
      const y = r * Math.sin(angle);
      if (state.graph.hasNode(nodeIds[placed])) state.graph.mergeNodeAttributes(nodeIds[placed], { x, y });
      if (fullGraph.hasNode(nodeIds[placed])) fullGraph.mergeNodeAttributes(nodeIds[placed], { x, y });
      placed++;
    }
    ring++;
  }

  refreshRenderer();
  fitVisibleNodes();
  setLayoutStatus("idle");
  elements.statusLayout.textContent = "Concentric layout applied";
}

function applyNoverlap(): void {
  stopLayoutWorker();
  // Post-processing: push apart overlapping nodes based on their rendered size
  const nodeIds = [...state.visibleNodes].filter((n) => state.graph.hasNode(n));
  const N = nodeIds.length;
  if (N < 2) return;

  const margin = 10;
  const maxIterations = 120;

  for (let iter = 0; iter < maxIterations; iter++) {
    let moved = false;
    for (let i = 0; i < N; i++) {
      for (let j = i + 1; j < N; j++) {
        const ai = nodeIds[i];
        const aj = nodeIds[j];
        if (state.graph.getNodeAttribute(ai, "fixed") && state.graph.getNodeAttribute(aj, "fixed")) continue;
        const xi = state.graph.getNodeAttribute(ai, "x");
        const yi = state.graph.getNodeAttribute(ai, "y");
        const si = (state.graph.getNodeAttribute(ai, "size") * 2.1) + margin;
        const xj = state.graph.getNodeAttribute(aj, "x");
        const yj = state.graph.getNodeAttribute(aj, "y");
        const sj = (state.graph.getNodeAttribute(aj, "size") * 2.1) + margin;

        const dx = xj - xi;
        const dy = yj - yi;
        const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
        const minDist = si + sj;

        if (dist < minDist) {
          const overlap = ((minDist - dist) / 2) + 0.5;
          const nx = (dx / dist) * overlap;
          const ny = (dy / dist) * overlap;
          const aiFixed = state.graph.getNodeAttribute(ai, "fixed");
          const ajFixed = state.graph.getNodeAttribute(aj, "fixed");
          const nextAi = aiFixed ? { x: xi, y: yi } : { x: xi - nx, y: yi - ny };
          const nextAj = ajFixed ? { x: xj, y: yj } : { x: xj + nx, y: yj + ny };
          state.graph.mergeNodeAttributes(ai, nextAi);
          state.graph.mergeNodeAttributes(aj, nextAj);
          if (fullGraph.hasNode(ai)) fullGraph.mergeNodeAttributes(ai, nextAi);
          if (fullGraph.hasNode(aj)) fullGraph.mergeNodeAttributes(aj, nextAj);
          moved = true;
        }
      }
    }
    if (!moved) break;
  }

  refreshRenderer();
  fitVisibleNodes();
  setLayoutStatus("idle");
  elements.statusLayout.textContent = "Noverlap layout applied";
}

function applySelectedLayout(): void {
  switch (state.layoutAlgorithm) {
    case "fa3": rebuildLayoutWorker(); break;
    case "circular": applyCircularLayout(); break;
    case "random": applyRandomLayout(); break;
    case "fruchterman": applyFruchtermanReingold(); break;
    case "grid": applyGridLayout(); break;
    case "concentric": applyConcentricLayout(); break;
    case "noverlap": applyNoverlap(); break;
  }
}

function updateDockVisibility(): void {
  const isVisible = !!state.seedNode && state.activeView === "graph";
  elements.bottomDock.classList.toggle("hidden", !isVisible);
}

function computeEdgeLegendCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const type of state.meta?.edgeTypes ?? []) counts.set(type, 0);
  for (const [type, count] of visibleEdgeStats.byType) counts.set(type, count);
  return counts;
}

function toggleEdgeType(type: string): void {
  if (state.activeEdgeTypes.has(type)) state.activeEdgeTypes.delete(type);
  else state.activeEdgeTypes.add(type);
  renderEdgeLegend();
  if (state.seedNode) recomputeVisibleNodes();
  else refreshRenderer();
}

function renderEdgeLegend(): void {
  if (!state.meta) return;
  const counts = computeEdgeLegendCounts();
  const activeTotal = countVisibleEdgesOfActiveTypes();

  const activeTypes = state.meta.edgeTypes.filter((type) => state.activeEdgeTypes.has(type));
  elements.dockBlurb.textContent = `${plural(activeTypes.length, "type")} · ${plural(activeTotal, "visible edge")}`;
  elements.dockLegendGrid.innerHTML = "";

  for (const type of state.meta.edgeTypes) {
    const isActive = state.activeEdgeTypes.has(type);
    const label = EDGE_LABELS[type] ?? type;
    const item = document.createElement("button");
    item.type = "button";
    item.className = `edge-legend-item ${isActive ? "active" : ""}`;
    item.dataset.edgeType = type;
    item.setAttribute("aria-pressed", String(isActive));
    item.style.setProperty("--edge-color", edgeColor(type));
    item.style.borderColor = withAlpha(edgeColor(type), isActive ? 0.54 : 0.18);
    item.title = `${label}: ${plural(counts.get(type) ?? 0, "edge")} between visible notes${isActive ? "" : " (hidden)"}`;
    item.innerHTML = [
      `<span class="edge-legend-swatch" aria-hidden="true"></span>`,
      `<span class="edge-legend-label">${escapeHtml(label)}</span>`,
      `<span class="edge-legend-count">${(counts.get(type) ?? 0).toLocaleString()}</span>`,
    ].join("");
    item.addEventListener("click", () => toggleEdgeType(type));
    elements.dockLegendGrid.appendChild(item);
  }
  const topThree = [...counts.entries()]
    .filter(([type, count]) => state.activeEdgeTypes.has(type) && count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  elements.dockKpis.innerHTML = topThree.map(([type, count]) => `
    <span class="dock-kpi" title="${escapeHtml(EDGE_LABELS[type] ?? type)}: ${count.toLocaleString()} visible">
      <span class="dock-kpi-swatch" style="background:${escapeHtml(edgeColor(type))}" aria-hidden="true"></span>
      <span>${escapeHtml(EDGE_LABELS[type] ?? type)}</span>
      <span>${count.toLocaleString()}</span>
    </span>
  `).join("");
  renderNodeLegend();
}

/** Node-type legend: one toggle per colored type plus "Other"; toggling hides that type. */
function renderNodeLegend(): void {
  const legend = elements.dockNodeLegend;
  if (!legend) return;
  const visibleByType = new Map<string, number>();
  for (const nodeId of state.visibleNodes) {
    if (!fullGraph.hasNode(nodeId)) continue;
    const type = fullGraph.getNodeAttribute(nodeId, "nodeType");
    const key = isOtherType(type) ? OTHER_TYPE_KEY : type;
    visibleByType.set(key, (visibleByType.get(key) ?? 0) + 1);
  }
  const entries: Array<{ key: string; label: string; color: string; total: number }> = [...typeColorMap.entries()].map(([type, color]) => ({
    key: type,
    label: type,
    color,
    total: typeCounts.get(type) ?? 0,
  }));
  const otherTotal = [...typeCounts.entries()].filter(([type]) => isOtherType(type)).reduce((sum, [, count]) => sum + count, 0);
  if (otherTotal > 0) entries.push({ key: OTHER_TYPE_KEY, label: "other", color: OTHER_TYPE_COLOR, total: otherTotal });

  legend.replaceChildren();
  const communityMode = state.colorMode === "community";
  for (const entry of entries) {
    const isActive = !state.disabledNodeTypes.has(entry.key);
    const item = document.createElement("button");
    item.type = "button";
    item.className = `node-legend-item ${isActive ? "active" : ""}`;
    item.dataset.nodeType = entry.key;
    item.setAttribute("aria-pressed", String(isActive));
    item.style.setProperty("--node-color", entry.color);
    const visible = visibleByType.get(entry.key) ?? 0;
    item.title = `${entry.label}: ${visible.toLocaleString()} visible of ${plural(entry.total, "note")}${isActive ? "" : " (hidden)"}${communityMode ? ". Nodes are colored by community right now." : ""}`;
    item.innerHTML = [
      `<span class="node-legend-swatch" aria-hidden="true"></span>`,
      `<span class="node-legend-label">${escapeHtml(entry.label)}</span>`,
      `<span class="node-legend-count">${visible.toLocaleString()}</span>`,
    ].join("");
    item.addEventListener("click", () => toggleNodeType(entry.key));
    legend.appendChild(item);
  }
}

function toggleNodeType(key: string): void {
  if (state.disabledNodeTypes.has(key)) state.disabledNodeTypes.delete(key);
  else state.disabledNodeTypes.add(key);
  if (state.seedNode) recomputeVisibleNodes();
  else renderNodeLegend();
}

let searchAbortController: AbortController | null = null;

async function searchNotes(query: string): Promise<void> {
  if (!query.trim()) {
    renderSearchSuggestions();
    return;
  }
  // Cancel previous in-flight search so the newest query wins the race
  if (searchAbortController) searchAbortController.abort();
  const controller = new AbortController();
  searchAbortController = controller;
  // Keep the previous results visible (dimmed) while the next query is in flight.
  elements.searchResults.classList.add("is-pending");
  try {
    const data = await fetchValidated(`${ROUTES.search}?q=${encodeURIComponent(query.trim())}`, isApiSearchResponse, { signal: controller.signal });
    if (searchAbortController !== controller) return;
    state.searchSuggesting = false;
    state.searchQuery = query.trim();
    state.searchResults = data.results;
    state.searchTotalCount = data.totalCount ?? data.results.length;
    state.searchIndex = state.searchResults.length ? 0 : -1;
    renderSearchResults();
  } catch (err) {
    if ((err as Error).name !== "AbortError") {
      state.searchSuggesting = false;
      state.searchQuery = query.trim();
      state.searchResults = [];
      state.searchIndex = -1;
      renderSearchResults();
    }
  } finally {
    if (searchAbortController === controller) {
      searchAbortController = null;
      elements.searchResults.classList.remove("is-pending");
    }
  }
}

function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter((term) => term.length > 0))]
    .sort((a, b) => b.length - a.length);
}

/** Escape text and wrap every case-insensitive occurrence of a query term in <mark>. */
function highlightMatches(text: string, terms: string[]): string {
  if (terms.length === 0) return escapeHtml(text);
  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      ranges.push([at, at + term.length]);
      from = at + term.length;
    }
  }
  if (ranges.length === 0) return escapeHtml(text);
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let html = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    html += escapeHtml(text.slice(cursor, start)) + `<mark>${escapeHtml(text.slice(start, end))}</mark>`;
    cursor = end;
  }
  return html + escapeHtml(text.slice(cursor));
}

/** Why a result matched when the title alone does not explain it. */
function searchMatchReason(nodeId: string, terms: string[]): string {
  if (!fullGraph.hasNode(nodeId) || terms.length === 0) return "";
  const attrs = fullGraph.getNodeAttributes(nodeId);
  const hit = (value: string) => terms.some((term) => value.toLowerCase().includes(term));
  if (hit(attrs.title)) return "";
  const tag = attrs.tags.find(hit);
  if (tag) return `tag: ${highlightMatches(tag, terms)}`;
  if (hit(attrs.nodeType)) return `type: ${highlightMatches(attrs.nodeType, terms)}`;
  if (attrs.folder && hit(attrs.folder)) return `folder: ${highlightMatches(attrs.folder, terms)}`;
  if (hit(nodeId)) return `path: ${highlightMatches(nodeId, terms)}`;
  const field = Object.entries(attrs.frontmatter ?? {}).find(([key, value]) => hit(key) || hit(formatFrontmatterValue(value)));
  if (field) return `${escapeHtml(field[0])}: ${highlightMatches(formatFrontmatterValue(field[1]).slice(0, 60), terms)}`;
  return "";
}

function renderSearchOption(id: string, index: number, terms: string[], detail = ""): string {
  const attrs = fullGraph.hasNode(id) ? fullGraph.getNodeAttributes(id) : null;
  const title = attrs?.title ?? id;
  const folder = attrs?.folder || "vault root";
  const reason = searchMatchReason(id, terms);
  const type = attrs?.nodeType ?? "";
  const color = type ? typeColor(type) : DEFAULT_NODE_COLOR;
  const isSelected = index === state.searchIndex;
  return `
    <button type="button" role="option" id="search-option-${index}" class="search-result ${isSelected ? "selected" : ""}" aria-selected="${isSelected}" tabindex="-1" data-id="${escapeHtml(id)}" data-index="${index}">
      <span class="search-result-main">
        <span class="search-result-title">${highlightMatches(title, terms)}</span>
        <span class="search-result-path">${escapeHtml(folder)}${reason ? ` <span class="search-result-reason">· ${reason}</span>` : ""}${detail ? ` <span class="search-result-reason">· ${escapeHtml(detail)}</span>` : ""}</span>
      </span>
      ${type ? `<span class="search-result-type" style="--type-color:${escapeHtml(color)}">${escapeHtml(type)}</span>` : ""}
    </button>
  `;
}

function renderSearchResults(): void {
  // Match reasons can cite frontmatter, which loads on demand: re-render once it is here.
  if (!allFrontmatterLoaded && state.searchResults.length > 0) {
    const query = state.searchQuery;
    const results = state.searchResults;
    void ensureAllFrontmatter().then((loaded) => {
      if (loaded && state.searchQuery === query && state.searchResults === results) renderSearchResults();
    });
  }
  const terms = searchTerms(state.searchQuery);
  const hasQuery = state.searchQuery.length > 0;
  elements.searchResults.innerHTML = state.searchResults.map((id, index) => renderSearchOption(id, index, terms)).join("");
  const noResults = hasQuery && state.searchResults.length === 0;
  elements.searchResults.classList.toggle("hidden", state.searchResults.length === 0);
  elements.searchEmpty.classList.toggle("hidden", !noResults);
  if (noResults) {
    elements.searchEmpty.textContent = `No notes match "${state.searchQuery}". Try a tag, folder or type name.`;
  }
  renderSearchFooter();
  updateSearchSelection(false);
}

/** Empty query: offer the top PageRank hubs and the recent trail instead of a bare input. */
function renderSearchSuggestions(): void {
  if (searchAbortController) searchAbortController.abort();
  elements.searchResults.classList.remove("is-pending");
  state.searchSuggesting = true;
  state.searchQuery = "";
  const hubs = [...state.pagerankRanks.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, 5)
    .map(([id]) => id)
    .filter((id) => fullGraph.hasNode(id));
  const recent: string[] = [];
  for (const entry of [...state.explorationTrail].reverse()) {
    if (recent.length >= 5) break;
    if (!fullGraph.hasNode(entry.nodeId) || recent.includes(entry.nodeId) || hubs.includes(entry.nodeId)) continue;
    recent.push(entry.nodeId);
  }
  state.searchResults = [...recent, ...hubs];
  state.searchTotalCount = state.searchResults.length;
  state.searchIndex = state.searchResults.length ? 0 : -1;
  const group = (label: string, id: string, ids: string[], offset: number, detail: (nodeId: string) => string) => ids.length === 0 ? "" : `
    <div class="search-group" role="group" aria-labelledby="${id}">
      <div class="search-group-label" id="${id}">${label}</div>
      ${ids.map((nodeId, index) => renderSearchOption(nodeId, offset + index, [], detail(nodeId))).join("")}
    </div>
  `;
  elements.searchResults.innerHTML =
    group("Recent", "search-group-recent", recent, 0, () => "visited this session") +
    group("Top hubs by PageRank", "search-group-hubs", hubs, recent.length, (nodeId) => `#${state.pagerankRanks.get(nodeId) ?? "—"} PageRank`);
  elements.searchResults.classList.toggle("hidden", state.searchResults.length === 0);
  elements.searchEmpty.classList.add("hidden");
  renderSearchFooter();
  updateSearchSelection(false);
}

function renderSearchFooter(): void {
  const footer = elements.searchFooter;
  footer.replaceChildren();
  const hint = document.createElement("span");
  hint.className = "search-hint";
  hint.innerHTML = "<kbd>↑</kbd><kbd>↓</kbd> navigate <kbd>↵</kbd> seed <kbd>⇧</kbd>+click add to seeds <kbd>esc</kbd> close";
  footer.appendChild(hint);
  // "Seed all N results" — only for a real query with several hits
  if (!state.searchSuggesting && state.searchResults.length > 1) {
    const seedAllBtn = document.createElement("button");
    seedAllBtn.type = "button";
    seedAllBtn.className = "search-seed-all";
    seedAllBtn.textContent = state.searchTotalCount > state.searchResults.length
      ? `Seed top ${state.searchResults.length} of ${state.searchTotalCount}`
      : `Seed all ${state.searchResults.length}`;
    const allIds = [...state.searchResults];
    seedAllBtn.addEventListener("click", () => {
      closeSearch();
      seedMultipleNodes(allIds);
    });
    footer.appendChild(seedAllBtn);
  }
}

function updateSearchSelection(scroll = true): void {
  let selectedEl: HTMLElement | null = null;
  elements.searchResults.querySelectorAll<HTMLElement>("[role='option']").forEach((option) => {
    const isSelected = Number(option.dataset.index) === state.searchIndex;
    option.classList.toggle("selected", isSelected);
    option.setAttribute("aria-selected", String(isSelected));
    if (isSelected) selectedEl = option;
  });
  if (selectedEl) {
    elements.searchInput.setAttribute("aria-activedescendant", (selectedEl as HTMLElement).id);
    if (scroll) (selectedEl as HTMLElement).scrollIntoView({ block: "nearest" });
  } else {
    elements.searchInput.removeAttribute("aria-activedescendant");
  }
  elements.searchInput.setAttribute("aria-expanded", String(state.searchResults.length > 0));
}

function chooseSearchResult(id: string, addToSeeds: boolean): void {
  closeSearch();
  if (state.activeView !== "graph" && !addToSeeds) {
    views.read(id);
    return;
  }
  if (flare.active && !addToSeeds) {
    if (state.activeView !== "graph") switchToGraph();
    flare.focusId(id);
    return;
  }
  if (addToSeeds && state.seedNodes.size > 0 && !isFullGraphMode()) {
    if (fullGraph.hasNode(id)) {
      state.seedNodes.add(id);
      recomputeVisibleNodes();
      fitVisibleNodes();
    }
    return;
  }
  seedNode(id);
}

function openSearch(): void {
  if (elements.searchModal.classList.contains("hidden")) {
    state.searchReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  elements.searchInput.value = "";
  renderSearchSuggestions();
  elements.searchModal.classList.remove("hidden");
  elements.searchModal.setAttribute("aria-hidden", "false");
  queueMicrotask(() => elements.searchInput.focus());
}

function closeSearch(): void {
  const wasOpen = !elements.searchModal.classList.contains("hidden");
  if (searchAbortController) searchAbortController.abort();
  elements.searchModal.classList.add("hidden");
  elements.searchModal.setAttribute("aria-hidden", "true");
  elements.searchInput.value = "";
  state.searchResults = [];
  state.searchIndex = -1;
  state.searchQuery = "";
  elements.searchResults.innerHTML = "";
  elements.searchInput.removeAttribute("aria-activedescendant");
  elements.searchInput.setAttribute("aria-expanded", "false");
  // Return focus to whatever opened the dialog, if it is still on screen.
  const returnTo = state.searchReturnFocus;
  state.searchReturnFocus = null;
  if (wasOpen && returnTo && returnTo.isConnected && returnTo.offsetParent !== null) returnTo.focus();
}

// Abort controller for in-flight note fetch — prevents stale fetch responses
// from clobbering the panel after the user clicks a different node or closes it.
let detailFetchController: AbortController | null = null;

function setInspectorTab(tab: InspectorTab): void {
  state.activeInspectorTab = tab;
  elements.inspectorTabs.forEach((button) => {
    const isActive = button.dataset.inspectorTab === tab;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-selected", String(isActive));
    // Roving tabindex (APG tabs pattern): only the selected tab is in the Tab order.
    button.tabIndex = isActive ? 0 : -1;
    if (isActive) elements.detailScroll.setAttribute("aria-labelledby", button.id);
  });
  elements.detailScroll.scrollTop = 0;
  // Show detail-meta and detail-actions only on the Note tab;
  // other tabs render their own content into detail-body
  const isNoteTab = tab === "note";
  elements.detailMeta.style.display = isNoteTab ? "" : "none";
  const actionsEl = document.getElementById("detail-actions");
  if (actionsEl) actionsEl.style.display = isNoteTab ? "" : "none";
  renderInspectorTab();
}

function renderInspectorTab(): void {
  switch (state.activeInspectorTab) {
    case "neighbors":
      renderNeighborsTab();
      return;
    case "bridges":
      renderBridgesTab();
      return;
    case "hubs":
      renderHubsTab();
      return;
    case "note":
    default:
      renderNoteTab();
  }
}

/** Resolves wikilinks exactly as the server makes wikilink edges; rebuilt per graph load. */
let wikilinkResolver = new WikilinkResolver<string>([]);

function resolveWikilinkTarget(target: string): string | null {
  return wikilinkResolver.resolve(target.trim());
}

function wikilinkHandler(anchor: HTMLAnchorElement): void {
  anchor.classList.add("note-wikilink");
  anchor.addEventListener("click", (event) => {
    event.preventDefault();
    const href = anchor.getAttribute("href") ?? "";
    const target = href.replace(/^\[\[/, "").replace(/\]\]$/, "");
    const nodeId = resolveWikilinkTarget(target);
    if (nodeId) seedNode(nodeId);
  });
}

function renderNoteTab(): void {
  const md = state.currentNoteMarkdown;
  if (md === null) {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">Loading note…</div>`;
    return;
  }
  if (md === "") {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">This note is empty.</div>`;
    return;
  }
  const doc = renderNoteMarkdown(md);
  if (state.currentNoteTruncated) doc.prepend(truncationNotice());
  elements.detailBody.replaceChildren(doc);
  elements.detailBody.querySelectorAll<HTMLAnchorElement>("a[href^='[[']").forEach(wikilinkHandler);
}

/** One row per neighbor, carrying every edge type that links the pair. */
function buildNodeNeighbors(nodeId: string): NodeNeighbors {
  const byNeighbor = new Map<string, NeighborRow>();
  const edgeTypesByNeighbor = new Map<string, Set<string>>();
  fullGraph.forEachEdge(nodeId, (_edge, attrs, source, target) => {
    const neighborId = source === nodeId ? target : source;
    if (neighborId === nodeId || !fullGraph.hasNode(neighborId)) return;
    const types = edgeTypesByNeighbor.get(neighborId) ?? new Set<string>();
    types.add(attrs.edgeType);
    edgeTypesByNeighbor.set(neighborId, types);
    if (byNeighbor.has(neighborId)) return;
    const neighborAttrs = fullGraph.getNodeAttributes(neighborId);
    byNeighbor.set(neighborId, {
      id: neighborId,
      title: neighborAttrs.title,
      folder: neighborAttrs.folder,
      edgeTypes: [],
      pagerank: neighborAttrs.pagerank,
      pagerankRank: state.pagerankRanks.get(neighborId) ?? null,
    });
  });
  const rows = [...byNeighbor.values()].map((row) => ({ ...row, edgeTypes: sortEdgeTypes(edgeTypesByNeighbor.get(row.id) ?? []) }));
  rows.sort((a, b) => {
    const aRank = a.pagerankRank ?? Number.POSITIVE_INFINITY;
    const bRank = b.pagerankRank ?? Number.POSITIVE_INFINITY;
    return aRank - bRank || a.title.localeCompare(b.title);
  });
  return { nodeId, rows };
}

/** Log-scaled so the #30 note still shows a readable bar next to #1 (linear made them 3px slivers). */
function pagerankPercent(pagerank: number | null): number {
  if (pagerank == null || state.maxPageRank <= 0) return 0;
  const scaled = Math.log1p(pagerank * 1000) / Math.log1p(state.maxPageRank * 1000);
  return clamp(scaled * 100, 4, 100);
}

function renderPagerankBar(pagerank: number | null): string {
  const width = pagerankPercent(pagerank);
  const value = formatPagerank(pagerank);
  return `
    <span class="pagerank-bar" aria-hidden="true">
      <span class="pagerank-bar-fill" style="width:${width.toFixed(2)}%"></span>
    </span>
    <span class="pagerank-value mono" title="PageRank ×10³ (log-scaled bar)">${escapeHtml(value)}</span>
  `;
}

function renderEdgeTypeChips(types: string[]): string {
  return types.map((type) => (
    `<span class="edge-type-chip" style="--edge-color:${escapeHtml(edgeColor(type))}">${escapeHtml(EDGE_LABELS[type] ?? type)}</span>`
  )).join("");
}

function renderNodeRow(row: NeighborRow | { id: string; title: string; folder: string; pagerank: number | null; pagerankRank: number | null }): string {
  const attrs = fullGraph.getNodeAttributes(row.id);
  const folder = row.folder || attrs.folder;
  const chips = "edgeTypes" in row && row.edgeTypes.length > 0 ? `<span class="edge-type-chips">${renderEdgeTypeChips(row.edgeTypes)}</span>` : "";
  const rank = row.pagerankRank != null ? `#${row.pagerankRank}` : "—";
  return `
    <button type="button" class="detail-data-row" data-node-jump="${escapeHtml(row.id)}">
      <span class="detail-row-main">
        <span class="detail-row-title">${escapeHtml(row.title)}</span>
        <span class="detail-row-subtitle">${escapeHtml(folder || "vault root")}</span>
        ${chips}
      </span>
      <span class="detail-row-rank mono">${escapeHtml(rank)}</span>
      <span class="detail-row-pagerank">${renderPagerankBar(row.pagerank)}</span>
    </button>
  `;
}

function bindDetailNodeRows(): void {
  elements.detailBody.querySelectorAll<HTMLButtonElement>("[data-node-jump]").forEach((button) => {
    button.addEventListener("click", () => {
      const nodeId = button.dataset.nodeJump;
      if (nodeId) seedNode(nodeId);
    });
  });
}

function renderNeighborsTab(): void {
  const neighbors = state.currentNodeNeighbors;
  if (!neighbors || neighbors.rows.length === 0) {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">No neighbors found for this note.</div>`;
    return;
  }

  elements.detailBody.innerHTML = `
    <section class="detail-section detail-data-section">
      <div class="detail-section-title">${plural(neighbors.rows.length, "neighbor")} · by PageRank</div>
      <div class="detail-data-list">
        ${neighbors.rows.map(renderNodeRow).join("")}
      </div>
    </section>
  `;
  bindDetailNodeRows();
}

function renderBridgesTab(): void {
  const nodeId = state.focusedInspectorNode;
  if (!nodeId || !fullGraph.hasNode(nodeId)) {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">Select a node to see bridge analysis.</div>`;
    return;
  }

  // Find bridge nodes: nodes that connect otherwise-disconnected clusters
  // in the selected node's neighborhood. A bridge node is one whose removal
  // would increase the number of connected components among visible nodes.
  const neighbors = new Set<string>();
  fullGraph.forEachEdge(nodeId, (_edge, attrs, source, target) => {
    if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
    const other = source === nodeId ? target : source;
    if (fullGraph.hasNode(other)) neighbors.add(other);
  });

  if (neighbors.size === 0) {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">No neighbors with active edge types. Enable more edge types in the dock below.</div>`;
    return;
  }

  // Compute betweenness-like bridge score: for each neighbor, count how many
  // other neighbors it connects to (via the selected node's local neighborhood)
  const bridgeScores: Array<{ id: string; title: string; folder: string; pagerank: number | null; pagerankRank: number | null; bridgeScore: number; edgeTypes: string[] }> = [];

  for (const neighborId of neighbors) {
    const neighborAttrs = fullGraph.getNodeAttributes(neighborId);
    // How many of the OTHER neighbors does this neighbor also connect to?
    // Use a Set to count unique neighbor nodes (not edges — parallel edges between
    // the same pair would inflate the count and produce negative bridge scores)
    const crossLinkedNeighbors = new Set<string>();
    const edgeTypes = new Set<string>();
    fullGraph.forEachEdge(neighborId, (_edge, attrs, source, target) => {
      if (!state.activeEdgeTypes.has(attrs.edgeType)) return;
      const other = source === neighborId ? target : source;
      if (other !== nodeId && neighbors.has(other)) {
        crossLinkedNeighbors.add(other);
        edgeTypes.add(attrs.edgeType);
      }
    });
    // Bridge score: neighbors with fewer cross-links are more bridge-like
    // (they connect to parts of the graph that aren't otherwise connected)
    const totalNeighborDegree = fullGraph.degree(neighborId);
    const bridgeScore = totalNeighborDegree > 0 ? (1 - crossLinkedNeighbors.size / Math.max(1, neighbors.size - 1)) * totalNeighborDegree : 0;
    bridgeScores.push({
      id: neighborId,
      title: neighborAttrs.title,
      folder: neighborAttrs.folder,
      pagerank: neighborAttrs.pagerank,
      pagerankRank: state.pagerankRanks.get(neighborId) ?? null,
      bridgeScore,
      edgeTypes: [...edgeTypes],
    });
  }

  // Sort by bridge score descending, show top 20
  bridgeScores.sort((a, b) => b.bridgeScore - a.bridgeScore);
  const topBridges = bridgeScores.slice(0, 20);

  if (topBridges.length === 0) {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">No bridge nodes found in this neighborhood.</div>`;
    return;
  }

  const selectedTitle = fullGraph.getNodeAttribute(nodeId, "title");
  const allZero = topBridges.every((b) => b.bridgeScore <= 0);
  const explanation = allZero
    ? "Every neighbor already links to the other neighbors, so none of them bridges a gap (all bridge scores are 0). Listed by PageRank instead."
    : "Neighbors that link to few of the other neighbors, so they open this neighborhood onto other parts of the vault. Sorted by bridge score (higher bridges more).";
  if (allZero) {
    topBridges.sort((a, b) => (a.pagerankRank ?? Number.POSITIVE_INFINITY) - (b.pagerankRank ?? Number.POSITIVE_INFINITY));
  }
  elements.detailBody.innerHTML = `
    <section class="detail-section detail-data-section">
      <div class="detail-section-title">Bridges from "${escapeHtml(truncateLabel(selectedTitle))}"</div>
      <p class="detail-empty-state detail-explainer">${escapeHtml(explanation)}</p>
      <div class="detail-data-list">
        ${topBridges.map((b) => `
          <button type="button" class="detail-data-row ${allZero ? "" : "has-score"}" data-node-jump="${escapeHtml(b.id)}">
            <span class="detail-row-main">
              <span class="detail-row-title">${escapeHtml(b.title)}</span>
              <span class="detail-row-subtitle">${escapeHtml(b.folder || "vault root")}</span>
              ${b.edgeTypes.length > 0 ? `<span class="edge-type-chips">${renderEdgeTypeChips(sortEdgeTypes(b.edgeTypes))}</span>` : ""}
            </span>
            ${allZero ? "" : `<span class="detail-row-score mono" title="Bridge score">${b.bridgeScore.toFixed(1)}</span>`}
            <span class="detail-row-rank mono">${b.pagerankRank != null ? `#${b.pagerankRank}` : "—"}</span>
            <span class="detail-row-pagerank">${renderPagerankBar(b.pagerank)}</span>
          </button>
        `).join("")}
      </div>
    </section>
  `;
  bindDetailNodeRows();
}

function renderHubsTab(): void {
  const nodeId = state.focusedInspectorNode;

  // Section 1: Local hubs — top PageRank nodes in the visible neighborhood
  const localHubs: Array<{ id: string; title: string; folder: string; pagerank: number | null; pagerankRank: number | null }> = [];
  const visibleSet = state.visibleNodes.size > 0 ? state.visibleNodes : new Set(fullGraph.nodes());

  for (const nid of visibleSet) {
    if (!fullGraph.hasNode(nid)) continue;
    const attrs = fullGraph.getNodeAttributes(nid);
    if (attrs.pagerank == null) continue;
    localHubs.push({
      id: nid,
      title: attrs.title,
      folder: attrs.folder,
      pagerank: attrs.pagerank,
      pagerankRank: state.pagerankRanks.get(nid) ?? null,
    });
  }
  localHubs.sort((a, b) => (b.pagerank ?? 0) - (a.pagerank ?? 0));
  const topLocal = localHubs.slice(0, 15);

  // Section 2: Global hubs — top across entire graph (for context)
  const globalHubs: Array<{ id: string; title: string; folder: string; pagerank: number | null; pagerankRank: number | null }> = [];
  fullGraph.forEachNode((nid, attrs) => {
    if (attrs.pagerank == null) return;
    globalHubs.push({
      id: nid,
      title: attrs.title,
      folder: attrs.folder,
      pagerank: attrs.pagerank,
      pagerankRank: state.pagerankRanks.get(nid) ?? null,
    });
  });
  globalHubs.sort((a, b) => (b.pagerank ?? 0) - (a.pagerank ?? 0));
  const topGlobal = globalHubs.slice(0, 10);

  if (topLocal.length === 0 && topGlobal.length === 0) {
    elements.detailBody.innerHTML = `<div class="detail-empty-state">No PageRank enrichment available yet. Run the enrichment pipeline to compute centrality scores.</div>`;
    return;
  }

  const selectedTitle = nodeId && fullGraph.hasNode(nodeId) ? fullGraph.getNodeAttribute(nodeId, "title") : "";
  const localSection = topLocal.length > 0 ? `
    <section class="detail-section detail-data-section">
      <div class="detail-section-title">${state.visibleNodes.size > 0 ? "Neighborhood Hubs" : "All Hubs by PageRank"}</div>
      ${selectedTitle ? `<p class="detail-empty-state detail-explainer">Most central notes in the visible graph around "${escapeHtml(truncateLabel(selectedTitle))}".</p>` : ""}
      <div class="detail-data-list">
        ${topLocal.map(renderNodeRow).join("")}
      </div>
    </section>
  ` : "";

  const globalSection = topGlobal.length > 0 && state.visibleNodes.size > 0 ? `
    <section class="detail-section detail-data-section">
      <div class="detail-section-title">Global Top Hubs</div>
      <p class="detail-empty-state detail-explainer">Highest PageRank across the entire vault for comparison.</p>
      <div class="detail-data-list">
        ${topGlobal.map(renderNodeRow).join("")}
      </div>
    </section>
  ` : "";

  elements.detailBody.innerHTML = localSection + globalSection;
  bindDetailNodeRows();
}

/** Inspector frontmatter rows (sorted by key, `tags` shown separately). */
function frontmatterListMarkup(attrs: NodeAttrs, pending: boolean, failed = false): string {
  const row = (key: string, value: string) =>
    `<div class="detail-list-item"><span class="detail-list-key">${escapeHtml(key)}</span><span class="detail-list-value">${escapeHtml(value)}</span></div>`;
  if (pending) return row("frontmatter", "Loading fields…");
  if (failed) return row("frontmatter", "Could not load YAML fields.");
  const entries = Object.entries(attrs.frontmatter ?? {}).filter(([key]) => key !== "tags");
  return entries.length > 0
    ? entries
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => row(key, formatFrontmatterValue(value)))
      .join("")
    : row("frontmatter", "No YAML fields available.");
}

async function showDetailPanel(nodeId: string): Promise<void> {
  if (!fullGraph.hasNode(nodeId)) return;
  state.focusedInspectorNode = nodeId;
  state.activeInspectorTab = "note";
  state.currentNoteMarkdown = null;
  state.currentNoteTruncated = false;
  state.currentNodeNeighbors = buildNodeNeighbors(nodeId);
  const attrs = fullGraph.getNodeAttributes(nodeId);
  elements.detailType.textContent = attrs.nodeType;
  elements.detailTitle.textContent = attrs.title;
  const pagerankRank = state.pagerankRanks.get(nodeId);
  const pagerankMeta = attrs.pagerank != null && pagerankRank != null
    ? `#${pagerankRank} of ${state.pagerankRanks.size} · ${formatPercentile(pagerankRank, state.pagerankRanks.size)}`
    : "—";
  const edgeTypeCounts = new Map<string, number>();
  fullGraph.forEachEdge(nodeId, (_edge, edgeAttrs) => {
    edgeTypeCounts.set(edgeAttrs.edgeType, (edgeTypeCounts.get(edgeAttrs.edgeType) ?? 0) + 1);
  });
  const edgeTypeMarkup = edgeTypeCounts.size > 0
    ? [...edgeTypeCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([type, count]) => {
        const color = edgeColor(type);
        return `<span class="detail-chip" style="color:${escapeHtml(color)}"><span class="detail-chip-swatch"></span><span class="detail-chip-text">${escapeHtml(EDGE_LABELS[type] ?? type)} · ${count}</span></span>`;
      })
      .join("")
    : `<span class="detail-list-value">No visible edge types.</span>`;
  const tagMarkup = attrs.tags.length > 0
    ? attrs.tags.map((tag) => `<button type="button" class="detail-chip" data-tag-pivot="${escapeHtml(tag)}">${escapeHtml(tag)}</button>`).join("")
    : `<span class="detail-list-value">No tags</span>`;
  const frontmatterPending = !allFrontmatterLoaded && !frontmatterLoaded.has(attrs);
  const frontmatterMarkup = frontmatterListMarkup(attrs, frontmatterPending);
  const clusterMarkup = attrs.clusterId != null
    ? `<span class="detail-chip" style="color:${escapeHtml(communityColor(attrs.clusterId))}"><span class="detail-chip-swatch"></span><span class="detail-chip-text">${escapeHtml(getCommunityName(attrs.clusterId))}</span></span>`
    : `<span class="detail-list-value">Unclustered</span>`;
  const degreeVisible = visibleDegree(nodeId);
  elements.detailMeta.innerHTML = `
    <section class="detail-section">
      <div class="detail-section-title">Overview</div>
      <div class="detail-grid">
        <div class="detail-card">
          <span class="detail-card-label">Folder</span>
          <span class="detail-card-value mono">${escapeHtml(attrs.folder || "vault root")}</span>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">Words</span>
          <span class="detail-card-value mono">${attrs.wordCount.toLocaleString()}</span>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">PageRank ×10³</span>
          <span class="detail-card-value mono">${escapeHtml(formatPagerank(attrs.pagerank))}</span>
          <span class="detail-list-value">${escapeHtml(pagerankMeta)}</span>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">Modified</span>
          <span class="detail-card-value">${escapeHtml(formatDate(attrs.modified))}</span>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">Created</span>
          <span class="detail-card-value">${escapeHtml(formatDate(attrs.created))}</span>
        </div>
      </div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title">Graph Signals</div>
      <div class="detail-grid">
        <div class="detail-card detail-card-wide">
          <span class="detail-card-label">Community</span>
          <div class="detail-chip-row">${clusterMarkup}</div>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">Degree total · visible</span>
          <span class="detail-card-value mono">${attrs.degree.toLocaleString()} · ${degreeVisible.toLocaleString()}</span>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">Component</span>
          <span class="detail-card-value mono">${attrs.componentId ?? "—"}</span>
        </div>
        <div class="detail-card">
          <span class="detail-card-label">Clustering</span>
          <span class="detail-card-value mono">${escapeHtml(formatSig3(attrs.clusteringCoeff))}</span>
        </div>
      </div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title">Connected Edge Types</div>
      <div class="detail-chip-row">${edgeTypeMarkup}</div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title">Tags</div>
      <div class="detail-chip-row">${tagMarkup}</div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title">Frontmatter</div>
      <div class="detail-list" id="detail-frontmatter-list">${frontmatterMarkup}</div>
    </section>
  `;
  if (frontmatterPending) {
    void ensureNodeFrontmatter(nodeId).then((loaded) => {
      if (state.focusedInspectorNode !== nodeId) return;
      const list = document.getElementById("detail-frontmatter-list");
      if (list) list.innerHTML = frontmatterListMarkup(attrs, false, !loaded);
    });
  }
  elements.detailLink.href = buildObsidianUrl(nodeId);
  elements.detailLink.textContent = "Open in Obsidian";
  elements.detailPin.textContent = state.pinnedNodes.has(nodeId) ? "Unpin this note" : "Pin this note";
  elements.detailPin.classList.toggle("active", state.pinnedNodes.has(nodeId));
  elements.detailType.style.setProperty("--type-color", typeColor(attrs.nodeType));
  elements.detailPanel.classList.remove("hidden");
  elements.detailPanel.setAttribute("aria-hidden", "false");
  elements.app.classList.add("inspector-open");
  setInspectorTab("note");

  // Cancel any previous in-flight fetch so its response can't race this one
  if (detailFetchController) detailFetchController.abort();
  const controller = new AbortController();
  detailFetchController = controller;

  try {
    const response = await fetch(
      `${ROUTES.note}?path=${encodeURIComponent(nodeId)}`,
      { signal: controller.signal },
    );
    // Bail if a newer request has taken over, or the panel closed
    if (detailFetchController !== controller) return;
    state.currentNoteMarkdown = response.ok ? await response.text() : `Failed to load note (${response.status}).`;
    state.currentNoteTruncated = response.ok && isTruncatedNote(response);
    renderInspectorTab();
  } catch (err) {
    if ((err as Error).name === "AbortError") return;
    if (detailFetchController === controller) {
      state.currentNoteMarkdown = "Failed to load note.";
      renderInspectorTab();
    }
  } finally {
    if (detailFetchController === controller) detailFetchController = null;
  }
}

function hideDetailPanel(): void {
  elements.detailPanel.classList.add("hidden");
  elements.detailPanel.setAttribute("aria-hidden", "true");
  elements.app.classList.remove("inspector-open");
  state.focusedInspectorNode = null;
  state.activeInspectorTab = "note";
  state.currentNoteMarkdown = null;
  state.currentNodeNeighbors = null;
  setInspectorTab("note");
  // Abort any pending fetch so it can't write into the now-closed panel
  if (detailFetchController) {
    detailFetchController.abort();
    detailFetchController = null;
  }
}

function togglePinnedNode(nodeId: string): void {
  if (state.pinnedNodes.has(nodeId)) state.pinnedNodes.delete(nodeId);
  else state.pinnedNodes.add(nodeId);
  savePinnedNodes();
  applyPinnedStateToGraphs();
  if (state.selectedNode === nodeId) {
    elements.detailPin.textContent = state.pinnedNodes.has(nodeId) ? "Unpin this note" : "Pin this note";
    elements.detailPin.classList.toggle("active", state.pinnedNodes.has(nodeId));
  }
  refreshRenderer();
}

function resetGraphView(): void {
  state.seedNode = null;
  state.seedNodes.clear();
  state.manuallyExpanded.clear();
  state.highlightedNodes.clear();
  state.pivotTag = null;
  state.lastExpandedNode = null;
  state.selectedNode = null;
  closeFilterBar();
  hideDetailPanel();
  enterFlareOverview();
}

/** The Graph view's landing: every note, lit by community, from the full-vault layout. */
/** Drop every seed, expansion and selection; the graph shows nothing until reseeded. */
function clearExploration(): void {
  stopLayoutWorker();
  state.seedNode = null;
  state.seedNodes.clear();
  state.manuallyExpanded.clear();
  state.highlightedNodes.clear();
  state.pivotTag = null;
  state.lastExpandedNode = null;
  state.selectedNode = null;
  state.visibleNodes = new Set<string>();
  closeFilterBar();
  hideDetailPanel();
}

function enterFlareOverview(noteId: string | null = null, scope: "all" | "pair" = "all"): void {
  if (fullGraph.order === 0 || !state.renderer) {
    recomputeVisibleNodes();
    return;
  }
  clearExploration();
  flare.enter(noteId && fullGraph.hasNode(noteId) ? noteId : null, scope);
  setChromeVisible(false);
  updateStatusBar();
  updateUrlState();
}

function pivotGraphByTag(tag: string, anchorNodeId: string): void {
  const normalized = tag.trim();
  if (!normalized || !state.seedNode) return;
  const matches = new Set<string>();
  fullGraph.forEachNode((nodeId, attrs) => {
    if (attrs.tags.includes(normalized)) matches.add(nodeId);
  });
  matches.add(anchorNodeId);
  state.highlightedNodes = matches;
  state.pivotTag = normalized;
  recomputeVisibleNodes();
  if (state.graph.hasNode(anchorNodeId)) {
    state.graph.mergeNodeAttributes(anchorNodeId, { x: 0, y: 0 });
    fullGraph.mergeNodeAttributes(anchorNodeId, { x: 0, y: 0 });
  }
  fitVisibleNodes();
  refreshRenderer();
}

// ─── Filter bar ─────────────────────────────────────────────────────────────

function setFilterOverlayOpen(open: boolean): void {
  state.filterOverlayOpen = open;
  elements.filterOverlay.classList.toggle("hidden", !open);
  elements.filterOverlay.setAttribute("aria-hidden", open ? "false" : "true");
}

function openFilterBar(): void {
  state.searchMode = "filter";
  setFilterOverlayOpen(true);
  elements.filterInput.value = state.filterQuery;
  elements.filterInput.focus();
}

function closeFilterBar(): void {
  state.searchMode = "seed";
  state.filterQuery = "";
  state.filterMatches.clear();
  elements.filterHint.classList.add("hidden");
  elements.filterInput.value = "";
  setFilterOverlayOpen(false);
  refreshRenderer();
}

function applyFilter(query: string): void {
  state.filterQuery = query;
  state.filterMatches.clear();
  state.searchMode = query.length > 0 ? "filter" : "seed";

  if (query.length > 0) {
    const q = query.toLowerCase();
    state.graph.forEachNode((node) => {
      const attrs = state.graph.getNodeAttributes(node);
      if (nodeMatchesFilterQuery(node, attrs, q)) {
        state.filterMatches.add(node);
      }
    });
    // Frontmatter loads on demand: re-run once it is here so YAML fields match too.
    if (!allFrontmatterLoaded) {
      void ensureAllFrontmatter().then((loaded) => {
        if (loaded && state.filterQuery === query) applyFilter(query);
      });
    }

    if (state.filterMatches.size === 0) {
      elements.filterHint.textContent = "No visible matches — Cmd+Shift+K to search all notes";
      elements.filterHint.classList.remove("hidden");
    } else {
      elements.filterHint.classList.add("hidden");
    }
  } else {
    elements.filterHint.classList.add("hidden");
  }

  refreshRenderer();
}

const MAX_SEED_LENGTH = 8192;

const PAGES: readonly PageName[] = ["bridges", "reader", "path", "datalab"];
/** Parameters a page writes; cleared whenever the view changes. */
const PAGE_KEYS = ["pair", "origin", "from", "to", "route", "folder", "row"];

function parseUrlState(): { seeds: string[]; depth: number; edges: string[]; types: string[]; view: "graph" | PageName; note: string | null; scope: "all" | "pair" } {
  const url = new URL(window.location.href);
  const seedParam = url.searchParams.get("seed");
  const seeds = seedParam && seedParam.length <= MAX_SEED_LENGTH
    ? seedParam.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const depth = clamp(Number.parseInt(url.searchParams.get("depth") ?? "1", 10) || 1, 1, 3);
  const edges = (url.searchParams.get("edges") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const types = (url.searchParams.get("hide") ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const note = url.searchParams.get("note");
  return {
    seeds,
    depth,
    edges,
    types,
    view: PAGES.find((page) => page === url.searchParams.get("view")) ?? "graph",
    note: note && note.length <= MAX_SEED_LENGTH ? note : null,
    scope: url.searchParams.get("scope") === "pair" ? "pair" : "all",
  };
}

/**
 * Mirror view state into the URL. A change of seed or view pushes a history entry so the
 * browser Back/Forward buttons walk the exploration; depth, edge and type toggles replace
 * the current entry.
 */
function updateUrlState(): void {
  const before = new URL(window.location.href);
  const url = new URL(window.location.href);
  if (state.seedNodes.size > 0 && state.seedNodes.size === fullGraph.order) {
    // Full graph mode — use sentinel instead of serializing every node ID
    // (which would exceed MAX_SEED_LENGTH and silently drop on page reload)
    url.searchParams.set("seed", "__all__");
  } else if (state.seedNodes.size > 0) {
    // Primary seed first, then the rest
    const seedList = state.seedNode
      ? [state.seedNode, ...[...state.seedNodes].filter((id) => id !== state.seedNode)]
      : [...state.seedNodes];
    url.searchParams.set("seed", seedList.join(","));
  } else if (state.seedNode) {
    url.searchParams.set("seed", state.seedNode);
  } else {
    url.searchParams.delete("seed");
  }
  // The overview's committed selection and scope, or the open page's; hover never touches history.
  const page = state.activeView === "graph" ? null : views.params();
  for (const key of PAGE_KEYS) url.searchParams.delete(key);
  const note = page ? page.note : flare.active ? flare.selectedId : null;
  if (note) url.searchParams.set("note", note);
  else url.searchParams.delete("note");
  if (!page && flare.active && flare.scope === "pair") url.searchParams.set("scope", "pair");
  else url.searchParams.delete("scope");
  for (const [key, value] of Object.entries(page ?? {})) if (key !== "note") url.searchParams.set(key, value);
  url.searchParams.set("depth", String(state.depth));
  url.searchParams.set("edges", [...state.activeEdgeTypes].join(","));
  if (state.disabledNodeTypes.size) url.searchParams.set("hide", [...state.disabledNodeTypes].join(","));
  else url.searchParams.delete("hide");
  if (state.activeView !== "graph") url.searchParams.set("view", state.activeView);
  else url.searchParams.delete("view");
  commitUrl(window.history, before, url);
}

/**
 * Apply the URL's seed, filters, view and overview selection as a restore: nothing is
 * pushed, so a page load lands as one history entry and Back/Forward never add one. The
 * page load (`initial`) keeps the filters `loadGraph` already read from the URL.
 */
function applyUrlState({ initial = false } = {}): void {
  asRestore(() => {
    const params = new URL(window.location.href).searchParams;
    const urlState = parseUrlState();
    if (!initial) {
      closeSearch();
      state.activeEdgeTypes = new Set(urlState.edges.length ? urlState.edges : DEFAULT_EDGE_TYPES);
      state.disabledNodeTypes = new Set(urlState.types);
      setDepth(urlState.depth, false);
    }
    // The graph has to be on screen before anything fits a camera to it.
    if (urlState.view === "graph") showUrlView("graph", params);
    const validSeeds = urlState.seeds.filter((id) => fullGraph.hasNode(id));
    if (urlState.seeds.length === 1 && urlState.seeds[0] === "__all__") {
      if (!isFullGraphMode()) seedFullGraph();
      else recomputeVisibleNodes();
    } else if (validSeeds.length === 1) {
      seedNode(validSeeds[0]!);
    } else if (validSeeds.length > 1) {
      seedMultipleNodes(validSeeds);
    } else {
      if (urlState.seeds.length > 0) {
        elements.statusSummary.textContent = `Seed ${urlState.seeds[0]} was not found.`;
        announce(`Seed ${urlState.seeds[0]} was not found.`);
      }
      const note = urlState.view === "graph" ? urlState.note : null;
      if (!flare.active) enterFlareOverview(note, urlState.scope);
      else if (urlState.view === "graph") flare.restore(note, urlState.scope);
    }
    if (urlState.view !== "graph") showUrlView(urlState.view, params);
    // Switching views wrote the URL mid-restore; settle it on the restored state (a replace).
    else updateUrlState();
  });
}

// ─── Data Laboratory ────────────────────────────────────────────────────────

type ExtendedEnrichmentData = ApiExtendedEnrichmentResponse;

const EXACT_EXTENDED_POLL_MS = 3000;
let extendedGeneration = 0;
let exactExtendedTimer: ReturnType<typeof setTimeout> | null = null;

/** Forget extended metrics (their arrays are indexed by the old node order). */
function resetExtendedEnrichment(): void {
  extendedGeneration++;
  if (exactExtendedTimer) clearTimeout(exactExtendedTimer);
  exactExtendedTimer = null;
  state.extendedEnrichment = null;
  state.extendedEnrichmentLoading = false;
  state.extendedEnrichmentError = false;
}

function fetchExtendedEnrichment(): void {
  if (state.extendedEnrichment || state.extendedEnrichmentLoading) return;
  state.extendedEnrichmentLoading = true;
  state.extendedEnrichmentError = false;
  const generation = extendedGeneration;
  requestExtendedEnrichment()
    .then((data) => {
      if (generation !== extendedGeneration) return;
      state.extendedEnrichment = data;
      state.extendedEnrichmentLoading = false;
      if (data.approximate) scheduleExactExtendedCheck(EXACT_EXTENDED_POLL_MS);
      views.extendedChanged();
    })
    .catch(() => {
      if (generation !== extendedGeneration) return;
      state.extendedEnrichmentLoading = false;
      state.extendedEnrichmentError = true;
      views.extendedChanged();
    });
}

async function requestExtendedEnrichment(): Promise<ExtendedEnrichmentData> {
  return fetchValidated(ROUTES.extendedEnrichment, isApiExtendedEnrichmentResponse);
}

/**
 * While the table shows a sampled estimate, re-ask the server until it answers with
 * exact values. The `extended-ready` event triggers this immediately; the timer covers
 * a dropped event stream.
 */
function scheduleExactExtendedCheck(delayMs: number): void {
  if (exactExtendedTimer) clearTimeout(exactExtendedTimer);
  const generation = extendedGeneration;
  exactExtendedTimer = setTimeout(() => {
    exactExtendedTimer = null;
    if (generation !== extendedGeneration || !state.extendedEnrichment?.approximate) return;
    requestExtendedEnrichment()
      .then((data) => {
        if (generation !== extendedGeneration) return;
        if (data.approximate) {
          scheduleExactExtendedCheck(EXACT_EXTENDED_POLL_MS);
          return;
        }
        state.extendedEnrichment = data;
        views.extendedChanged();
      })
      .catch(() => {
        if (generation === extendedGeneration) scheduleExactExtendedCheck(EXACT_EXTENDED_POLL_MS);
      });
  }, delayMs);
}

const VIEW_TABS: Array<["graph" | Origin, () => HTMLButtonElement]> = [
  ["graph", () => elements.tabGraph],
  ["bridges", () => elements.tabBridges],
  ["path", () => elements.tabPath],
  ["datalab", () => elements.tabDatalab],
];

/** Underline the active view; Reader keeps the tab it was opened from. */
function setActiveViewTab(view: "graph" | PageName): void {
  const current = view === "reader" ? views.origin : view;
  for (const [name, tab] of VIEW_TABS) {
    const active = name === current;
    tab().classList.toggle("active", active);
    tab().setAttribute("aria-selected", String(active));
    tab().tabIndex = active ? 0 : -1;
  }
}

/**
 * Apply a history entry's view after its graph state is restored. `params` is the entry
 * as it arrived; restoring the graph may already have rewritten the live URL.
 */
function showUrlView(view: "graph" | PageName, params: URLSearchParams): void {
  if (view === "graph") {
    if (state.activeView !== "graph") switchToGraph();
    return;
  }
  views.restore(view, params);
  showPage(view);
}

function switchToGraph(): void {
  state.activeView = "graph";
  views.hide();
  elements.container.classList.remove("hidden");
  elements.leftSidebar.classList.remove("view-hidden");
  elements.app.classList.remove("view-page");
  setActiveViewTab("graph");
  elements.canvasControls.classList.toggle("hidden", !state.seedNode);
  updateDockVisibility();
  updateUrlState();
  // The overview draws only while Graph is the active view.
  flare.setVisible(true);

  if (flare.active) {
    state.renderer?.resize();
    state.renderer?.refresh();
    if (state.selectedNode) flare.focusId(state.selectedNode);
    state.selectedNode = null;
    return;
  }

  // A live reload under a page may have removed every seed; land on the overview.
  if (state.seedNodes.size === 0 && !state.seedNode) {
    state.renderer?.resize();
    enterFlareOverview();
    return;
  }

  // Rebuild layout worker if FA3 algorithm selected and graph is seeded
  if (state.layoutAlgorithm === "fa3" && state.seedNodes.size > 0) {
    rebuildLayoutWorker();
  }

  // The container was display:none; give Sigma its real size back before drawing.
  state.renderer?.resize();

  // If there's a selected node, center camera on it and show detail panel
  if (state.selectedNode && state.renderer && state.graph.hasNode(state.selectedNode)) {
    // Use animatedReset first to get a sane camera state, then animate to node
    state.renderer.getCamera().animate({ x: 0.5, y: 0.5, ratio: 1 }, { duration: 0 });
    // Small delay to let sigma finish rendering after unhide
    window.setTimeout(() => {
      if (!state.renderer || !state.selectedNode) return;
      const nodePos = state.renderer.getNodeDisplayData(state.selectedNode);
      if (nodePos) {
        const cam = state.renderer.getCamera();
        cam.animate({ x: nodePos.x, y: nodePos.y, ratio: cam.ratio }, { duration: reducedMotion() ? 0 : 300 });
      }
      if (state.selectedNode) showDetailPanel(state.selectedNode);
    }, 50);
  }

  refreshRenderer();
}

/** Cover the graph with Bridges, Reader, Path or Data; the graph stops drawing meanwhile. */
function showPage(page: PageName): void {
  state.activeView = page;
  elements.container.classList.add("hidden");
  elements.leftSidebar.classList.add("view-hidden");
  elements.app.classList.add("view-page");
  setActiveViewTab(page);
  // The Depth/Layout card is a graph control; it must never float over a page.
  elements.canvasControls.classList.add("hidden");
  updateDockVisibility();
  hideDetailPanel();
  if (state.searchMode === "filter" || state.filterQuery.length > 0) closeFilterBar();
  stopLayoutWorker();
  flare.setVisible(false);
  views.show(page);
  updateUrlState();
}

// ─── Left sidebar toggle ────────────────────────────────────────────────────

let sidebarResizeDebounce = 0 as number | ReturnType<typeof setTimeout>;

function setSidebarCollapsed(collapsed: boolean): void {
  elements.leftSidebar.classList.toggle("collapsed", collapsed);
  elements.app.classList.toggle("sidebar-collapsed", collapsed);
  elements.sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
  elements.sidebarToggle.setAttribute("aria-label", collapsed ? "Show sidebar" : "Hide sidebar");
  elements.sidebarToggle.title = `${collapsed ? "Show" : "Hide"} sidebar (Cmd+\\)`;
}

function toggleSidebar(): void {
  const collapsed = !elements.leftSidebar.classList.contains("collapsed");
  setSidebarCollapsed(collapsed);
  try {
    localStorage.setItem("lattice:sidebar", collapsed ? "collapsed" : "open");
  } catch { /* localStorage may be blocked */ }
}

/**
 * Sigma's resize() resets each canvas's width, which clears it, and does not draw again,
 * so every container resize must be followed by refresh(). Without it the canvas stays
 * blank after the inspector or sidebar opens or closes.
 */
function resizeRenderer(): void {
  if (!state.renderer || state.activeView !== "graph") return;
  state.renderer.resize();
  state.renderer.refresh();
}

function initSidebar(): void {
  // Restore persisted collapse state; narrow screens start collapsed (the sidebar overlays the canvas there).
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("lattice:sidebar");
  } catch { /* localStorage may be blocked */ }
  const narrow = window.matchMedia?.("(max-width: 900px)").matches === true;
  setSidebarCollapsed(saved === "collapsed" || (saved == null && narrow));

  elements.sidebarToggle.addEventListener("click", toggleSidebar);

  // When sigma-container resizes (sidebar or inspector open/close, window resize), resize
  // AND redraw the renderer. The panels animate left/right for 140ms, so also redraw once
  // the transition ends in case the observer fired mid-transition.
  const ro = new ResizeObserver(() => {
    resizeRenderer();
    if (sidebarResizeDebounce) clearTimeout(sidebarResizeDebounce);
    sidebarResizeDebounce = window.setTimeout(resizeRenderer, 160);
  });
  ro.observe(elements.container);
  elements.container.addEventListener("transitionend", (event) => {
    if (event.target === elements.container) resizeRenderer();
  });
}

function setDepth(depth: number, recompute = true): void {
  state.depth = clamp(depth, 1, 3);
  elements.depthSlider.value = String(state.depth);
  updateDepthLabel();
  if (!recompute) return;
  if (state.seedNode && !isFullGraphMode()) {
    recomputeVisibleNodes();
    fitVisibleNodes();
  } else {
    updateUrlState();
  }
}

function initUi(): void {
  // From a seeded neighborhood, return to the overview.
  document.getElementById("scope-all")?.addEventListener("click", () => {
    if (!flare.active) resetGraphView();
  });
  elements.emptySearchButton.addEventListener("click", openSearch);
  elements.emptyFullGraphButton?.addEventListener("click", seedFullGraph);
  elements.searchClose.addEventListener("click", closeSearch);
  elements.clearSeed.addEventListener("click", () => {
    resetGraphView();
  });
  elements.dockToggle.addEventListener("click", () => {
    const expanded = elements.app.classList.toggle("dock-expanded");
    elements.dockToggle.setAttribute("aria-expanded", String(expanded));
    const label = elements.dockToggle.querySelector("span");
    if (label) label.textContent = expanded ? "Collapse legend" : "Expand legend";
  });
  elements.detailClose.addEventListener("click", () => {
    state.selectedNode = null;
    hideDetailPanel();
    refreshRenderer();
  });
  elements.detailPin.addEventListener("click", () => {
    if (state.selectedNode) togglePinnedNode(state.selectedNode);
  });
  elements.inspectorTabs.forEach((button) => {
    button.addEventListener("click", () => {
      const tab = button.dataset.inspectorTab as InspectorTab | undefined;
      if (tab) setInspectorTab(tab);
    });
  });
  elements.detailMeta.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const pivot = target.closest("[data-tag-pivot]") as HTMLElement | null;
    if (pivot && state.selectedNode) {
      pivotGraphByTag(pivot.dataset.tagPivot ?? "", state.selectedNode);
    }
  });

  elements.colorModeBtn?.addEventListener("click", () => {
    if (!state.enrichment?.version) return;
    state.colorMode = state.colorMode === "type" ? "community" : "type";
    elements.colorModeBtn.textContent = state.colorMode === "community" ? "Color: Community" : "Color: Type";
    elements.colorModeBtn.setAttribute("aria-pressed", String(state.colorMode === "community"));
    elements.app.classList.toggle("color-community", state.colorMode === "community");
    renderNodeLegend();
    refreshRenderer();
  });

  elements.sizeModeBtn?.addEventListener("click", () => {
    if (!state.enrichment?.version) return;
    state.sizeMode = state.sizeMode === "degree" ? "pagerank" : "degree";
    elements.sizeModeBtn.textContent = state.sizeMode === "pagerank" ? "Size: PageRank" : "Size: Degree";
    refreshRenderer();
  });

  elements.trailList.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-trail-index]");
    if (button) revisitTrailEntry(Number(button.dataset.trailIndex));
  });

  // Inspector tabs: APG keyboard pattern (arrows, Home, End move and activate).
  elements.inspectorTabs.forEach((button, index) => {
    button.addEventListener("keydown", (event) => {
      const count = elements.inspectorTabs.length;
      let next = -1;
      if (event.key === "ArrowRight") next = (index + 1) % count;
      else if (event.key === "ArrowLeft") next = (index - 1 + count) % count;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = count - 1;
      if (next < 0) return;
      event.preventDefault();
      const target = elements.inspectorTabs[next]!;
      const tab = target.dataset.inspectorTab as InspectorTab | undefined;
      if (tab) setInspectorTab(tab);
      target.focus();
    });
  });

  // Layout algorithm select
  const layoutDescriptions: Record<string, string> = {
    fa3: "Force-directed layout — nodes repel, edges attract. Best for organic structure discovery. Iterative: runs until energy settles.",
    fruchterman: "Classic spring-electric model. Edges act as springs, nodes repel. Often better than FA for small graphs. One-shot: 50 iterations.",
    circular: "Arranges nodes in a circle grouped by community, then by degree within each group.",
    concentric: "Concentric rings by degree — highest-connected nodes at the center, peripherals on outer rings.",
    grid: "Rows and columns sorted by type then degree. Good for seeing all nodes at once.",
    random: "Scatter nodes randomly. Useful as a reset before re-running another layout.",
    noverlap: "Post-processing pass — pushes overlapping nodes apart without changing the overall structure. Run after any other layout.",
  };
  elements.layoutSelect?.addEventListener("change", () => {
    const prev = state.layoutAlgorithm;
    state.layoutAlgorithm = elements.layoutSelect.value as typeof state.layoutAlgorithm;
    if (prev === "fa3" && state.layoutState === "running" && state.layoutAlgorithm !== "fa3") {
      stopLayoutWorker();
    }
    if (elements.layoutTooltip) {
      elements.layoutTooltip.textContent = layoutDescriptions[state.layoutAlgorithm] ?? "";
    }
    elements.layoutSelect.title = layoutDescriptions[state.layoutAlgorithm] ?? "";
    if (state.seedNode) applySelectedLayout();
  });

  // Search trigger in control bar
  elements.searchTrigger?.addEventListener("click", () => openSearch());

  // Filter bar
  elements.filterInput.addEventListener("input", () => {
    applyFilter(elements.filterInput.value);
  });
  elements.filterInput.addEventListener("blur", () => {
    if (!state.filterQuery) setFilterOverlayOpen(false);
  });

  elements.depthSlider.addEventListener("input", () => {
    setDepth(Number.parseInt(elements.depthSlider.value, 10));
  });

  elements.searchModal.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.dataset.closeSearch === "true") closeSearch();
  });

  elements.searchInput.addEventListener("input", () => {
    if (state.searchDebounce) clearTimeout(state.searchDebounce);
    state.searchDebounce = window.setTimeout(() => {
      searchNotes(elements.searchInput.value).catch(() => {
        state.searchResults = [];
        renderSearchResults();
      });
    }, 120);
  });

  elements.searchResults.addEventListener("click", (event) => {
    const option = (event.target as HTMLElement).closest<HTMLElement>("[role='option'][data-id]");
    if (option?.dataset.id) chooseSearchResult(option.dataset.id, event.shiftKey);
  });

  elements.searchInput.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!state.searchResults.length) return;
      state.searchIndex = (state.searchIndex + 1) % state.searchResults.length;
      updateSearchSelection();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!state.searchResults.length) return;
      state.searchIndex = (state.searchIndex - 1 + state.searchResults.length) % state.searchResults.length;
      updateSearchSelection();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = state.searchResults[state.searchIndex];
      if (!target) return;
      chooseSearchResult(target, event.shiftKey);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    }
  });

  document.addEventListener("keydown", (event) => {
    const active = document.activeElement;
    const isTyping = active instanceof HTMLInputElement || active instanceof HTMLSelectElement || active instanceof HTMLTextAreaElement;
    const searchOpen = !elements.searchModal.classList.contains("hidden");
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openSearch();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      if (state.seedNodes.size > 0) {
        event.preventDefault();
        openFilterBar();
      }
      return;
    }

    // Cmd+Shift+D — toggle Data
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "d") {
      event.preventDefault();
      if (state.activeView === "datalab") switchToGraph();
      else showPage("datalab");
      return;
    }

    // Cmd+\ — toggle left sidebar
    if ((event.metaKey || event.ctrlKey) && event.key === "\\") {
      event.preventDefault();
      toggleSidebar();
      return;
    }

    // L — layout run/stop/apply. A plain key (not Cmd+L) so the browser keeps its address-bar shortcut.
    if (!isTyping && !searchOpen && !event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "l" && state.seedNode && state.activeView === "graph") {
      event.preventDefault();
      if (state.layoutAlgorithm === "fa3") {
        if (state.layoutState === "running") { stopLayoutWorker(); } else { rebuildLayoutWorker(); }
      } else {
        applySelectedLayout();
      }
      return;
    }

    if (event.key === "Escape") {
      // An open dialog (Flare's group lists) closes itself first.
      if (document.querySelector("dialog[open]")) return;
      if (state.searchMode === "filter" || document.activeElement === elements.filterInput) {
        event.preventDefault();
        if (state.filterQuery) {
          applyFilter("");
          elements.filterInput.value = "";
        } else {
          closeFilterBar();
        }
        return;
      }
      if (!elements.searchModal.classList.contains("hidden")) {
        closeSearch();
        return;
      }
      if (flare.active && elements.detailPanel.classList.contains("hidden") && state.activeView === "graph") {
        flare.showAll(true);
        return;
      }
      state.selectedNode = null;
      hideDetailPanel();
      refreshRenderer();
      return;
    }

    // 1 / 2 / 3 — neighborhood depth. Plain keys so Cmd+1 still switches browser tabs.
    if (!isTyping && !searchOpen && !event.metaKey && !event.ctrlKey && !event.altKey && ["1", "2", "3"].includes(event.key) && state.seedNode && state.activeView === "graph") {
      event.preventDefault();
      setDepth(Number(event.key));
    }
  });

  window.addEventListener("popstate", () => {
    if (fullGraph.order > 0) applyUrlState();
  });

  // View tabs (role="tablist" in the top bar): click or arrow keys.
  for (const [name, tab] of VIEW_TABS) {
    tab().addEventListener("click", () => {
      if (name === "graph") {
        if (state.activeView !== "graph") switchToGraph();
      } else if (state.activeView !== name) showPage(name);
    });
  }
  elements.viewTabs.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const current = VIEW_TABS.findIndex(([, tab]) => tab().classList.contains("active"));
    const [name, tab] = VIEW_TABS[(current + (event.key === "ArrowRight" ? 1 : VIEW_TABS.length - 1)) % VIEW_TABS.length]!;
    if (name === "graph") switchToGraph();
    else showPage(name);
    tab().focus();
  });
}

let reloadGeneration = 0;

/**
 * The vault changed on disk: reload the graph, then re-apply the current URL to it as a
 * restore (no history entry). A newer reload supersedes this one. Seeds that survive
 * stay seeded, including the full-graph sentinel and multi-seed sets; the open page
 * stays open and keeps its selections by note id.
 */
async function reloadGraph(): Promise<void> {
  const generation = ++reloadGeneration;
  try {
    await loadGraph();
  } catch {
    if (generation === reloadGeneration) announce("The vault changed, but the new graph could not be loaded.");
    return;
  }
  if (generation !== reloadGeneration) return;
  resetExtendedEnrichment();
  renderEdgeLegend();
  asRestore(() => reapplyUrlAfterReload());
  views.reset();
}

function reapplyUrlAfterReload(): void {
  const urlState = parseUrlState();
  const onPage = state.activeView !== "graph";
  state.depth = urlState.depth;
  elements.depthSlider.value = String(state.depth);
  updateDepthLabel();
  const validSeeds = urlState.seeds.filter((id) => fullGraph.hasNode(id));
  if (urlState.seeds.length === 1 && urlState.seeds[0] === "__all__") seedFullGraph();
  else if (validSeeds.length === 1) seedNode(validSeeds[0]!);
  else if (validSeeds.length > 1) seedMultipleNodes(validSeeds);
  else {
    if (urlState.seeds.length) announce(`Seed ${urlState.seeds[0]} no longer exists.`);
    if (onPage) {
      // The overview is entered when the reader returns to Graph, not under the page.
      flare.exit();
      clearExploration();
    } else {
      flare.exit();
      enterFlareOverview(urlState.note, urlState.scope);
    }
  }
  if (onPage) {
    // Seeding drew into the hidden graph; keep the page in front.
    stopLayoutWorker();
    hideDetailPanel();
    flare.setVisible(false);
  }
}

function initSse(): void {
  const source = new EventSource(ROUTES.events);
  source.addEventListener("extended-ready", () => {
    if (state.extendedEnrichment?.approximate) scheduleExactExtendedCheck(0);
  });
  source.addEventListener("graph-updated", () => void reloadGraph());
}


async function main(): Promise<void> {
  updateDepthLabel();
  setChromeVisible(false);
  loadPinnedNodes();
  initSidebar();
  initUi();
  await loadGraph();
  if (communityRank.size > 0) {
    elements.colorModeBtn.title = `Color nodes by note type or by community (${plural(communityRank.size, "community", "communities")}, largest first)`;
  }

  // Fetch enrichment status for mode toggles
  try {
    state.enrichment = await fetchValidated(ROUTES.enrichments, isApiEnrichmentsResponse);
    updateEmptyStateMetrics();
  } catch { /* enrichment status is optional */ }

  applyPinnedStateToGraphs();
  initRenderer();
  renderEdgeLegend();
  setMetricTooltips();
  updateStatusBar();
  initSse();

  // Land on the URL we were given as one history entry, whatever it names.
  applyUrlState({ initial: true });
}

main().catch((error) => {
  console.error(error);
  elements.statusSummary.textContent = "Frontend failed to initialize.";
});

// Expose for debugging — only when running on localhost (dev/local vaults).
// In any deployed/power-mode context, do not leak internals to window.
if (typeof window !== "undefined" && /^(localhost|127\.0\.0\.1|::1)$/.test(window.location.hostname)) {
  window.__lattice = { state, fullGraph, views };
}

declare global {
  interface Window {
    /** Debug handle, set only on localhost. */
    __lattice?: { state: typeof state; fullGraph: typeof fullGraph; views: typeof views };
  }
}
