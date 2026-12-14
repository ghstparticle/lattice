import { describe, expect, test } from "bun:test";
import { ClientGraphStore } from "../src/frontend/graph-store";
import { VaultIndex } from "../src/frontend/vault-index";
import { Views, type PageName } from "../src/frontend/views";

function makeStore(ids: string[], cluster: number[], links: Array<[number, number]>, typeOf: (k: number) => number = () => 0): ClientGraphStore<any> {
  const store = new ClientGraphStore<any>();
  store.load(
    ids,
    // PageRank falls with store order, so rank = store order + 1.
    ids.map((id, i) => ({ title: id.split("/").pop(), folder: id.includes("/") ? id.split("/")[0] : "", clusterId: cluster[i], pagerank: 1 / (i + 1) })),
    {
      count: links.length,
      src: Int32Array.from(links, ([a]) => a),
      dst: Int32Array.from(links, ([, b]) => b),
      weight: new Float64Array(links.length).fill(1),
      type: Uint8Array.from(links, (_, k) => typeOf(k)),
    },
    ["wikilink", "tag"],
  );
  return store;
}

function index(ids: string[], cluster: number[], links: Array<[number, number]>, typeOf: (k: number) => number = () => 0): VaultIndex {
  return new VaultIndex(makeStore(ids, cluster, links, typeOf));
}

/** A Views instance over `store` with just enough window and root to run without a DOM. */
function headlessViews(host: { store: ClientGraphStore<any>; selection?: string | null }): Views {
  (globalThis as any).window ??= { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} };
  (globalThis as any).cancelAnimationFrame ??= () => {};
  const root = { hidden: true, addEventListener() {}, replaceChildren() {} } as unknown as HTMLElement;
  return new Views({
    get store() { return host.store; },
    picker: { open: false, close() {}, choose() {} } as any,
    crossing: () => null,
    graphSelection: () => host.selection ?? null,
    obsidianUrl: () => "",
    fetchNote: async () => new Response(""),
    resolveWikilink: () => null,
    extended: () => null,
    requestExtended() {},
    navigate() {},
    committed() {},
    announce() {},
  } as any, root);
}

describe("Views state survives graph reloads and rejects bad URLs", () => {
  test("every page's URL parameters round-trip through restore() and params()", () => {
    const host = { store: makeStore(["a", "b", "c", "d"], [0, 0, 1, 1], [[0, 2], [1, 3], [2, 3]]) };
    const views = headlessViews(host);
    const cases: Array<[PageName, string]> = [
      ["bridges", "pair=0,1&note=c"],
      ["reader", "note=b&origin=datalab"],
      ["path", "from=a&to=d&route=3"],
      ["datalab", "folder=/&row=c"],
    ];
    for (const [page, query] of cases) {
      views.restore(page, new URLSearchParams(query));
      views.page = page;
      expect(new URLSearchParams(views.params()).toString()).toBe(new URLSearchParams(query).toString());
    }
  });

  test("unknown origins, bad route ranks and missing notes fall back instead of throwing", () => {
    const host = { store: makeStore(["a", "b"], [0, 0], [[0, 1]]) };
    const views = headlessViews(host);
    views.restore("reader", new URLSearchParams("note=zzz&origin=evil"));
    views.page = "reader";
    expect(views.params()).toEqual({ origin: "graph" });
    views.restore("path", new URLSearchParams("from=a&to=b&route=1e9"));
    views.page = "path";
    expect(views.params()).toEqual({ from: "a", to: "b" });
  });

  test("reset() keeps every selection on the same note when a new note shifts indices", () => {
    const host = { store: makeStore(["n/beta", "n/delta", "n/gamma"], [0, 0, 1], [[0, 2], [1, 2]]) };
    const views = headlessViews(host);
    views.restore("reader", new URLSearchParams("note=n/beta&origin=graph"));
    views.restore("path", new URLSearchParams("from=n/delta&to=n/gamma"));
    views.restore("datalab", new URLSearchParams("row=n/gamma"));
    // The vault gains n/alpha, which sorts first and shifts every index by one.
    host.store = makeStore(["n/alpha", "n/beta", "n/delta", "n/gamma"], [0, 0, 0, 1], [[1, 3], [2, 3]]);
    views.reset();
    views.page = "reader";
    expect(views.params().note).toBe("n/beta");
    views.page = "path";
    expect([views.params().from, views.params().to]).toEqual(["n/delta", "n/gamma"]);
    views.page = "datalab";
    expect(views.params().row).toBe("n/gamma");
  });

  test("a deleted note's selection clears on reset() instead of pointing at a neighbor", () => {
    const host = { store: makeStore(["a", "b", "c"], [0, 0, 0], [[0, 1]]) };
    const views = headlessViews(host);
    views.restore("reader", new URLSearchParams("note=c"));
    host.store = makeStore(["a", "b"], [0, 0], [[0, 1]]);
    views.reset();
    views.page = "reader";
    expect(views.params().note).toBeUndefined();
  });

  test("?pair= is two distinct integer communities with links between them; anything else is ignored", () => {
    // Communities 0 and 1 are linked; 2 has no links to either.
    const host = { store: makeStore(["a", "b", "c", "d"], [0, 0, 1, 2], [[0, 2], [1, 0]]) };
    const views = headlessViews(host);
    views.page = "bridges";
    for (const bad of ["pair=,1", "pair=0,", "pair=0,2", "pair=1,1", "pair=0.5,1", "pair=0,1,2", "pair=x,1"]) {
      views.restore("bridges", new URLSearchParams(bad));
      expect(views.params().pair).toBeUndefined();
    }
    views.restore("bridges", new URLSearchParams("pair=0,1"));
    expect(views.params().pair).toBe("0,1");
  });

  test("farTarget on an empty vault is -1, not a crash", () => {
    expect(index([], [], []).farTarget(0)).toBe(-1);
  });
});

describe("VaultIndex", () => {
  test("adjacency is distinct, sorted and free of self-links; other edge types are ignored", () => {
    const v = index(["a", "b", "c"], [0, 0, 0], [[0, 2], [0, 1], [0, 2], [1, 1], [2, 0], [1, 0]], (k) => (k === 5 ? 1 : 0));
    expect([...v.out(0)]).toEqual([1, 2]);
    expect([...v.in(0)]).toEqual([2]);
    expect([...v.out(1)]).toEqual([]);
    expect(v.links(0, 2)).toBe(true);
    expect(v.links(2, 1)).toBe(false);
    expect(v.neighbors(0)).toEqual([1, 2]);
    expect([...v.peerCount]).toEqual([2, 1, 1]);
  });

  test("bridges count directed links, distinct pairs and peers per side", () => {
    // The Flare crossing fixture: communities 0 and 1, one reciprocal pair.
    const v = index(["a0", "a1", "b0", "b1", "a2"], [0, 0, 1, 1, 0], [[0, 2], [2, 0], [1, 3], [0, 1], [4, 0]]);
    const bridges = v.bridges(0, 1);
    expect(bridges.directed).toEqual([2, 1]);
    expect(bridges.pairs).toBe(2);
    expect(bridges.rows[0].map((row) => [row.i, row.peers])).toEqual([[0, [2]], [1, [3]]]);
    expect(bridges.rows[1].map((row) => row.i)).toEqual([2, 3]);
    expect(v.crossings(0)).toEqual([[1, 3]]);
    expect(v.lead.get(1)).toBe(2);
  });

  test("the neighbor strip keeps the home share and up to two others of at least 3.5%", () => {
    // Note 0 (community 0) links to 30 notes: 20 home, 6 in community 1, 3 in 2, 1 in 3.
    const ids = Array.from({ length: 31 }, (_, i) => `n${i}`);
    const cluster = [0, ...Array.from({ length: 30 }, (_, k) => (k < 20 ? 0 : k < 26 ? 1 : k < 29 ? 2 : 3))];
    const v = index(ids, cluster, Array.from({ length: 30 }, (_, k) => [0, k + 1] as [number, number]));
    const strip = v.strip(0);
    expect(strip.count).toBe(30);
    expect(strip.home).toBe(20);
    expect(strip.sizes).toEqual([20, 6, 3]);
    expect(strip.clusters).toEqual([0, 1, 2]);
  });

  test("shortest routes are counted exactly and decoded by rank without listing them", () => {
    // Origin → {Alpha, Beta} → {Gamma, Delta} → Destination: four routes.
    const ids = ["Origin", "Alpha", "Beta", "Gamma", "Delta", "Destination"];
    const links: Array<[number, number]> = [[0, 1], [0, 2], [1, 3], [1, 4], [2, 3], [2, 4], [3, 5], [4, 5]];
    const v = index(ids, [0, 0, 0, 1, 1, 1], links);
    const routes = v.shortest(0, 5);
    expect(routes.count).toBe(4n);
    const all = [0n, 1n, 2n, 3n].map((k) => routes.at(k).map((i) => ids[i]));
    expect(new Set(all.map((route) => route.join(">"))).size).toBe(4);
    expect(all[0]).toEqual(["Origin", "Alpha", "Gamma", "Destination"]);
    expect(all.every((route) => route[0] === "Origin" && route[3] === "Destination")).toBe(true);
    expect(routes.at(4n)).toEqual([]);
    // Links are directed: nothing leads back.
    expect(v.shortest(5, 0).count).toBe(0n);
    expect(v.shortest(5, 0).at(0n)).toEqual([]);
    expect(v.farTarget(0)).toBe(5);
  });

  test("route counts stay exact past 2^53", () => {
    // 60 layers of two parallel notes: 2^60 shortest routes.
    const layers = 60;
    const ids = ["start", ...Array.from({ length: layers * 2 }, (_, k) => `m${k}`), "end"];
    const links: Array<[number, number]> = [];
    const at = (layer: number, side: number) => 1 + layer * 2 + side;
    links.push([0, at(0, 0)], [0, at(0, 1)]);
    for (let l = 0; l + 1 < layers; l++) for (const a of [0, 1]) for (const b of [0, 1]) links.push([at(l, a), at(l + 1, b)]);
    links.push([at(layers - 1, 0), ids.length - 1], [at(layers - 1, 1), ids.length - 1]);
    const v = index(ids, ids.map(() => 0), links);
    const routes = v.shortest(0, ids.length - 1);
    expect(routes.count).toBe(2n ** 60n);
    expect(routes.at(2n ** 60n - 1n)).toHaveLength(layers + 2);
  });
});

describe("Data and Graph helpers", async () => {
  // views.ts and flare.ts touch window only inside functions they call at runtime.
  const { rowWindow, csvCell } = await import("../src/frontend/views");
  const { FrameBudget, GPU_TIERS } = await import("../src/frontend/flare");

  test("the row window covers the viewport plus overscan and clamps at both ends", () => {
    expect(rowWindow(0, 400, 40, 30000)).toEqual([0, 18]);
    expect(rowWindow(40 * 1000, 400, 40, 30000)).toEqual([992, 1018]);
    expect(rowWindow(40 * 30000, 400, 40, 30000)).toEqual([29992, 30000]);
    expect(rowWindow(0, 400, 40, 3)).toEqual([0, 3]);
    expect(rowWindow(0, 400, 40, 0)).toEqual([0, 0]);
  });

  test("CSV cells quote and neutralize formula prefixes", () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("=SUM(A1)")).toBe(`"'=SUM(A1)"`);
    expect(csvCell("  +1")).toBe(`"'  +1"`);
    expect(csvCell("-3")).toBe(`"'-3"`);
    expect(csvCell(0.000123)).toBe('"0.000123"');
    expect(csvCell(null)).toBe('""');
  });

  test("GPU tiers step down on slow moving frames and return after sustained headroom", () => {
    expect(GPU_TIERS.map((tier) => tier.size)).toEqual([1100, 768, 512]);
    expect(GPU_TIERS[1].passes).toHaveLength(2);
    expect(GPU_TIERS[2].passes).toHaveLength(1);
    const budget = new FrameBudget();
    const feed = (ms: number, frames: number) => {
      let changes = 0;
      for (let k = 0; k < frames; k++) if (budget.record(ms)) changes++;
      return changes;
    };
    feed(16.7, 100);
    expect(budget.tier).toBe(0);
    feed(25, 7);
    expect(budget.tier).toBe(0);
    feed(25, 1);
    expect(budget.tier).toBe(1);
    feed(50, 8);
    expect(budget.tier).toBe(2);
    feed(16.7, 179);
    expect(budget.tier).toBe(2);
    feed(16.7, 1);
    expect(budget.tier).toBe(1);
    // The next restore needs twice the headroom.
    feed(16.7, 359);
    expect(budget.tier).toBe(1);
    feed(16.7, 1);
    expect(budget.tier).toBe(0);
    // A pinned tier never moves.
    const pinned = new FrameBudget(2);
    expect(pinned.record(5)).toBe(false);
    for (let k = 0; k < 400; k++) pinned.record(5);
    expect(pinned.tier).toBe(2);
  });
});
