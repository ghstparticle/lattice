import { afterAll, beforeEach, expect, test } from "bun:test";
import Graph from "graphology";

// Flare reaches the DOM only through element properties and a few methods. A permissive
// stub stands in for every element, canvas and context; the graph store and the
// Sigma-bound graph are real.
function fake(): any {
  const props: Record<string | symbol, unknown> = {};
  return new Proxy(function () {}, {
    get(_target, key) {
      if (key in props) return props[key];
      if (key === "getBoundingClientRect") return () => ({ left: 0, top: 0, width: 0, height: 0 });
      if (key === "open") return false;
      if (key === Symbol.toPrimitive) return () => "";
      return (props[key] = fake());
    },
    set(_target, key, value) {
      props[key] = value;
      return true;
    },
    apply() {
      return fake();
    },
  });
}

let frames = 0;
/** Queued animation frames, so a test can flush them after a lifecycle call. */
const queued = new Map<number, FrameRequestCallback>();
function flushFrames(): void {
  const pending = [...queued.values()];
  queued.clear();
  for (const callback of pending) callback(0);
}
// Other test files share this process; put the real globals back afterwards.
const STUBBED = ["document", "window", "requestAnimationFrame", "cancelAnimationFrame"] as const;
const saved = STUBBED.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
afterAll(() => {
  STUBBED.forEach((key, k) => {
    if (saved[k]) Object.defineProperty(globalThis, key, saved[k]!);
    else delete (globalThis as Record<string, unknown>)[key];
  });
});
Object.assign(globalThis, {
  document: { getElementById: () => fake(), createElement: () => fake() },
  window: { addEventListener() {}, location: { search: "" }, innerWidth: 1280, innerHeight: 687, devicePixelRatio: 1, matchMedia: () => ({ matches: true }) },
  requestAnimationFrame: (callback: FrameRequestCallback) => {
    queued.set(++frames, callback);
    return frames;
  },
  cancelAnimationFrame: (id: number) => void queued.delete(id),
});

const { Flare } = await import("../src/frontend/flare");
const { ClientGraphStore } = await import("../src/frontend/graph-store");

// Two communities joined by wikilinks across them (the crossing), plus a note in
// community 0 that links within its own side only.
const ids = ["a0", "a1", "b0", "b1", "a2"];
const cluster = [0, 0, 1, 1, 0];
const links: Array<[number, number]> = [
  [0, 2],
  [2, 0],
  [1, 3],
  [0, 1],
  [4, 0],
];

function setup({ gpu = "", nodes = ids, clusters = cluster, edges = links } = {}) {
  (window as any).location.search = gpu;
  const store = new ClientGraphStore<any>();
  store.load(
    nodes,
    nodes.map((id, i) => ({ title: id, clusterId: clusters[i], pagerank: 1 / (i + 1), degree: 1, x: i, y: i % 2 })),
    {
      count: edges.length,
      src: Int32Array.from(edges, ([a]) => a),
      dst: Int32Array.from(edges, ([, b]) => b),
      weight: new Float64Array(edges.length).fill(1),
      type: new Uint8Array(edges.length),
    },
    ["wikilink"],
  );
  const handlers: Record<string, (event: any) => void> = {};
  const settings: Record<string, unknown> = {};
  const cameraCalls: string[] = [];
  const camera = {
    ratio: 1,
    setState: () => void cameraCalls.push("setState"),
    animate: () => void cameraCalls.push("animate"),
    isAnimated: () => false,
    on() {},
  };
  const renderer: any = {
    getSetting: (key: string) => settings[key],
    setSetting: (key: string, value: unknown) => (settings[key] = value),
    setCustomBBox() {},
    on: (name: string, handler: (event: any) => void) => (handlers[name] = handler),
    getCamera: () => camera,
    refresh() {},
    resize() {},
    getContainer: () => fake(),
    graphToViewport: (p: { x: number; y: number }) => p,
    framedGraphToViewport: (p: { x: number; y: number }) => ({ x: p.x * 600, y: p.y * -600 }),
  };
  const history: string[] = [];
  const opened: string[] = [];
  const flare: InstanceType<typeof Flare<any, any>> = new Flare<any, any>({
    store,
    picker: { close() {}, choose() {} } as any,
    graph: new Graph(),
    renderer: () => renderer,
    vaultName: () => "vault",
    openNote: (id: string) => void opened.push(id),
    exploreNeighborhood() {},
    announce() {},
    committed: () => void history.push(flare.scope),
  });
  flare.prepare();
  void flare.loadLayout(null);
  flare.enter(null);
  return { flare, handlers, renderer, cameraCalls, opened, store };
}

beforeEach(() => {
  frames = 0;
  queued.clear();
  (window as any).devicePixelRatio = 1;
});

test("Back to an overview entry leaves the crossing even for a note both scopes contain", () => {
  const { flare } = setup();
  flare.compare();
  expect(flare.scope).toBe("pair");
  // a0 sits in the crossing and in the main group; the entry recorded the main group.
  flare.restore("a0", "all");
  expect(flare.scope).toBe("all");
  expect(flare.selectedId).toBe("a0");
  flare.restore("a0", "pair");
  expect(flare.scope).toBe("pair");
});

test("a hidden overview requests no frames from renders or resizes", () => {
  const { flare, handlers } = setup();
  flare.setVisible(false);
  frames = 0;
  handlers.afterRender!({});
  (flare as any).resize();
  flare.focusId("a1");
  expect(frames).toBe(0);
  flare.setVisible(true);
  expect(frames).toBeGreaterThan(0);
});

test("pinned ?gpu=2 caps renderer.pixelRatio on enter() and exit() removes the override", () => {
  (window as any).devicePixelRatio = 2;
  const { flare, renderer } = setup({ gpu: "?gpu=2" });
  expect(flare.budget.tier).toBe(2);
  expect(Object.getOwnPropertyDescriptor(renderer, "pixelRatio")).toBeDefined();
  expect(renderer.pixelRatio).toBe(1);
  flare.exit();
  expect(Object.getOwnPropertyDescriptor(renderer, "pixelRatio")).toBeUndefined();
});

test("exit() cancels pending placeCamera() animation frame so it cannot hijack the camera", () => {
  const { flare, cameraCalls } = setup();
  cameraCalls.length = 0;
  flare.exit();
  flushFrames();
  expect(cameraCalls).toEqual([]);
});

test("a camera move cancels the pending entrance pullback", () => {
  const { flare, cameraCalls } = setup();
  flare.focusId("a1");
  cameraCalls.length = 0;
  flushFrames();
  expect(cameraCalls).toEqual([]);
});

test("loadLayout() stops polling after bounded consecutive errors and on exit()", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((_fn: () => void, ms: number) => (delays.push(ms), delays.length)) as any;
  try {
    const { flare } = setup();
    const failing = () => Promise.reject(new Error("offline"));
    await flare.loadLayout(failing);
    expect((flare as any).layoutTimer).not.toBeNull();
    flare.exit();
    expect((flare as any).layoutTimer).toBeNull();

    const { flare: polled } = setup();
    delays.length = 0;
    for (let k = 0; k < 6; k++) await polled.loadLayout(failing);
    expect(delays).toEqual([2000, 4000, 8000, 16000]);
    expect((polled as any).layoutTimer).toBeNull();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("switchToGraph unhides container before flare.restore and calls renderer.refresh()", async () => {
  // app.ts boots the whole UI on import, so this checks the source order directly; the
  // browser-driven UI check covers the rendered result.
  const source = await Bun.file(new URL("../src/frontend/app.ts", import.meta.url)).text();
  const body = (name: string) => {
    const start = source.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    return source.slice(start, source.indexOf("\n}\n", start));
  };
  expect(source.includes("function restoreInitialUrl(")).toBe(false);
  const apply = body("applyUrlState");
  expect(apply.indexOf("showUrlView(")).toBeGreaterThan(-1);
  expect(apply.indexOf("showUrlView(")).toBeLessThan(apply.indexOf("flare.restore("));
  const toGraph = body("switchToGraph");
  expect(toGraph.indexOf("flare.setVisible(true)")).toBeLessThan(toGraph.indexOf("state.renderer?.resize()"));
  expect(toGraph).toMatch(/state\.renderer\?\.resize\(\);\s*state\.renderer\?\.refresh\(\);/);
});

test("prepare() splits the vault into the main group, smaller groups and unlinked notes", () => {
  // Main: m0-m1-m2 (3). Small: s0-s1 (2). Unlinked: u0, u1.
  const { flare } = setup({
    nodes: ["m0", "m1", "m2", "s0", "s1", "u0", "u1"],
    clusters: [0, 0, 0, 1, 1, 2, 2],
    edges: [[0, 1], [1, 2], [3, 4]],
  });
  const f = flare as any;
  expect(f.groups.map((g: number[]) => g.length)).toEqual([3, 2]);
  expect([...f.smaller].sort()).toEqual([3, 4]);
  expect([...f.unlinked].sort()).toEqual([5, 6]);
  expect([...f.comp]).toEqual([0, 0, 0, 1, 1, -1, -1]);
});

test("a vault with no wikilinks has no groups and focus() opens the note in the Reader", () => {
  const { flare, opened } = setup({ nodes: ["x", "y"], clusters: [-1, -1], edges: [] });
  const f = flare as any;
  expect(f.groups).toEqual([]);
  expect([...f.unlinked].sort()).toEqual([0, 1]);
  flare.focusId("y");
  expect(opened).toEqual(["y"]);
  expect(flare.selectedId).toBeNull();
});

test("loadLayout() keeps polling on 204, adopts a valid 200 buffer, and drops answers from an old generation", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const scheduled: Array<() => void> = [];
  globalThis.setTimeout = ((fn: () => void) => (scheduled.push(fn), scheduled.length)) as any;
  try {
    const { flare, store } = setup();
    const n = ids.length;
    const positions = Float32Array.from({ length: n * 2 }, (_, k) => k + 0.5);
    const answers = [new Response(null, { status: 204 }), new Response(positions.slice().buffer, { status: 200 })];
    await flare.loadLayout(() => Promise.resolve(answers.shift()!));
    expect(scheduled).toHaveLength(1);
    expect((flare as any).layoutFinal).toBe(false);
    await flare.loadLayout(() => Promise.resolve(answers.shift()!));
    expect((flare as any).layoutFinal).toBe(true);
    expect(store.getNodeAttribute("a1", "x")).toBe(2.5);
    expect(store.getNodeAttribute("a1", "y")).toBe(3.5);

    // A reply that lands after prepare() (a new graph) is ignored.
    let release!: (r: Response) => void;
    const late = flare.loadLayout(() => new Promise<Response>((r) => (release = r)));
    flare.prepare();
    release(new Response(new Float32Array(n * 2).fill(9).buffer, { status: 200 }));
    await late;
    expect(store.getNodeAttribute("a1", "x")).toBe(2.5);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a wrong-sized or non-finite layout buffer is rejected", async () => {
  const { flare, store } = setup();
  const before = store.getNodeAttribute("a1", "x");
  await flare.loadLayout(() => Promise.resolve(new Response(new Float32Array(3).buffer, { status: 200 })));
  const nan = new Float32Array(ids.length * 2).fill(Number.NaN);
  await flare.loadLayout(() => Promise.resolve(new Response(nan.buffer, { status: 200 })));
  expect(store.getNodeAttribute("a1", "x")).toBe(before);
});
