/**
 * pipeline.ts — end-to-end performance bench on self-contained synthetic vaults.
 *
 * For each size it generates a deterministic vault (bench/gen-vault.ts), then measures:
 * - in-process stages: parse, edge build, full graph build, exact extended enrichment
 *   (and the sampled first answer when the code under test has one), FA3 ms/iteration;
 * - the server (spawned, loopback, private cache dir): cold and warm time-to-ready,
 *   graph wire bytes per format and encoding, client graph load (fetch + decode + build
 *   the client graph; legacy: Graphology multigraph + client-side health BFS), extended
 *   enrichment latency with /api/meta latency sampled concurrently, time to exact, RSS.
 *
 * `--app` points at any Lattice app checkout, so the same bench measures a baseline:
 *   bun apps/lattice/bench/pipeline.ts --app /path/to/old/apps/lattice --json before.json
 *   bun apps/lattice/bench/pipeline.ts --json after.json --compare before.json
 * Options: --sizes 3000,10000,25000  --keep (keep vaults)  --vault-root DIR
 * Times are medians where repeated; the machine's core count bounds every worker stage.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { rm } from "fs/promises";
import { availableParallelism, tmpdir } from "os";
import { join, resolve } from "path";
import { generateVault } from "./gen-vault";

type Row = Record<string, number | string | boolean | null>;

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const APP = resolve(option("app", join(import.meta.dir, "..")));
const SIZES = option("sizes", "3000,10000,25000").split(",").map(Number);
const VAULT_ROOT = option("vault-root", "");
const now = () => performance.now();
const round = (ms: number) => Math.round(ms * 10) / 10;

async function median(times: number, fn: () => Promise<number> | number): Promise<number> {
  const samples: number[] = [];
  for (let i = 0; i < times; i++) samples.push(await fn());
  samples.sort((a, b) => a - b);
  return round(samples[Math.floor(samples.length / 2)]!);
}

const mod = async (rel: string) => (existsSync(join(APP, rel)) ? import(join(APP, rel)) : null);

async function inProcess(vault: string, n: number): Promise<Row> {
  const parser = await mod("src/core/parser.ts");
  const builder = await mod("src/core/graph-builder.ts");
  const serve = await mod("serve.ts");
  const fa3 = await mod("src/core/forceatlas3.ts");
  const row: Row = {};
  await parser.parseVault(vault); // warm the page cache and JIT
  row.parseMs = await median(3, async () => { const t = now(); await parser.parseVault(vault); return now() - t; });
  const notes = await parser.parseVault(vault);
  row.edgesMs = await median(3, () => {
    const t = now();
    if (builder.buildNumericGraphEdges) builder.buildNumericGraphEdges(notes);
    else builder.buildEdges(notes);
    return now() - t;
  });
  row.buildMs = await median(2, async () => { const t = now(); await serve.buildGraphState(vault); return now() - t; });
  const state = await serve.buildGraphState(vault);
  if (serve.computeExtendedEnrichmentAsync) {
    if (n >= (serve.PROGRESSIVE_MIN_NODES ?? Infinity)) {
      await serve.computeExtendedEnrichmentAsync(state, { sample: true }); // spawn + warm the pool
      row.extendedSampledMs = await median(3, async () => { const t = now(); await serve.computeExtendedEnrichmentAsync(state, { sample: true }); return now() - t; });
    }
    const t = now();
    await serve.computeExtendedEnrichmentAsync(state);
    row.extendedExactMs = round(now() - t);
  } else {
    const t = now();
    serve.computeExtendedEnrichment(state);
    row.extendedExactMs = round(now() - t);
  }
  // FA3 on the full graph's default layout edges (wikilink + tag, merged per pair).
  const pairs = new Map<string, number>();
  const index = new Map<string, number>(notes.map((note: { id: string }, i: number) => [note.id, i]));
  for (const edge of builder.buildEdges(notes) as Array<{ source: string; target: string; type: string; weight: number }>) {
    if (edge.type !== "wikilink" && edge.type !== "tag") continue;
    const a = index.get(edge.source)!, b = index.get(edge.target)!;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    pairs.set(key, Math.max(pairs.get(key) ?? 0, edge.weight));
  }
  const nodes = notes.map((_: unknown, i: number) => ({ x: Math.cos(i) * 100, y: Math.sin(i) * 100, size: 1 }));
  const edges = [...pairs].map(([key, weight]) => { const [a, b] = key.split(",").map(Number); return { source: a!, target: b!, weight }; });
  const matrices = fa3.buildMatrices(nodes, edges);
  const settings = { ...fa3.DEFAULT_SETTINGS, ...fa3.inferSettings(n) };
  fa3.iterate(settings, matrices.nodes, matrices.edges, 0);
  const iterations = n > 12000 && !fa3.buildMatricesFromTyped ? 1 : 3;
  const t = now();
  for (let i = 1; i <= iterations; i++) fa3.iterate(settings, matrices.nodes, matrices.edges, i);
  row.fa3IterMs = round((now() - t) / iterations);
  return row;
}

interface Server { base: string; pid: number; stop: () => Promise<void> }

async function startServer(vault: string, cacheDir: string): Promise<{ server: Server; readyMs: number }> {
  const port = 46000 + Math.floor(Math.random() * 2000);
  const t = now();
  const proc = Bun.spawn(["bun", join(APP, "serve.ts"), vault], {
    env: { ...process.env, PORT: String(port), LATTICE_CACHE_DIR: cacheDir, LATTICE_NO_CACHE: "" },
    stdout: "ignore",
    stderr: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  for (;;) {
    try {
      if ((await fetch(`${base}/api/meta`)).ok) break;
    } catch {
      // not listening yet
    }
    if (now() - t > 120_000) throw new Error("server did not start");
    await Bun.sleep(1);
  }
  const readyMs = round(now() - t);
  return { readyMs, server: { base, pid: proc.pid, stop: async () => { proc.kill(); await proc.exited; } } };
}

async function bytesOf(url: string, encoding: string): Promise<number | null> {
  const res = await fetch(url, { headers: { "Accept-Encoding": encoding }, decompress: false });
  if (!res.ok) return null;
  return (await res.arrayBuffer()).byteLength;
}

/** Client graph load: fetch, decode and build the client's graph structures. */
async function clientLoad(base: string): Promise<number> {
  const t = now();
  const meta = await (await fetch(`${base}/api/meta`)).json() as { wireFormats?: string[] };
  if (meta.wireFormats?.includes("columnar-v1")) {
    const wire = await import(join(APP, "src/shared/wire.ts"));
    const { ClientGraphStore } = await import(join(APP, "src/frontend/graph-store.ts"));
    const [columnar, buffer] = await Promise.all([
      fetch(`${base}/api/graph-columnar`).then((r) => r.json()),
      fetch(`${base}/api/edges.bin`).then((r) => r.arrayBuffer()),
    ]);
    if (!wire.isApiGraphColumnarResponse(columnar)) throw new Error("bad columnar payload");
    const edges = wire.decodeEdgesBin(buffer);
    const c = columnar as { ids: string[]; titles: string[]; folders: string[]; tags: string[][]; x: number[]; y: number[]; pageranks: number[]; edgeTypes: string[] };
    const attrs = c.ids.map((id, i) => ({ id, title: c.titles[i], folder: c.folders[i], tags: c.tags[i], x: c.x[i], y: c.y[i], pagerank: c.pageranks[i], frontmatter: {}, degree: 0 }));
    const store = new ClientGraphStore();
    store.load(c.ids, attrs, edges, c.edgeTypes);
    for (let i = 0; i < attrs.length; i++) attrs[i]!.degree = store.degree(c.ids[i]!);
  } else {
    const Graph = (await import(join(APP, "../../node_modules/graphology/dist/graphology.mjs"))).default;
    const graph = await (await fetch(`${base}/api/graph`)).json() as { nodes: Array<Record<string, unknown> & { id: string }>; edges: Array<{ source: string; target: string; type: string; weight: number }> };
    const g = new Graph({ multi: true });
    for (const node of graph.nodes) g.addNode(node.id, { ...node });
    for (const edge of graph.edges) g.addEdge(edge.source, edge.target, { edgeType: edge.type, weight: edge.weight });
    g.forEachNode((id: string) => g.setNodeAttribute(id, "degree", g.degree(id)));
    // The legacy client computed health itself (BFS over every node).
    const visited = new Set<string>();
    g.forEachNode((id: string) => {
      if (visited.has(id)) return;
      const queue = [id];
      while (queue.length) {
        const current = queue.pop()!;
        if (visited.has(current)) continue;
        visited.add(current);
        g.forEachNeighbor(current, (neighbor: string) => { if (!visited.has(neighbor)) queue.push(neighbor); });
      }
    });
  }
  return round(now() - t);
}

function rssMb(pid: number): number {
  const out = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]).stdout.toString().trim();
  return round(Number(out) / 1024);
}

/** First /api/enrichment/extended answer, with /api/meta latency sampled until it lands. */
async function extendedWithMetaLatency(base: string): Promise<Row> {
  const t = now();
  let done = false;
  const first = fetch(`${base}/api/enrichment/extended`).then((r) => r.json() as Promise<{ approximate?: boolean }>)
    .then((body) => { done = true; return { ms: round(now() - t), approximate: body.approximate === true }; });
  const latencies: number[] = [];
  while (!done) {
    const s = now();
    await fetch(`${base}/api/meta`).then((r) => r.arrayBuffer());
    latencies.push(now() - s);
    await Bun.sleep(5);
  }
  const answer = await first;
  latencies.sort((a, b) => a - b);
  const pct = (p: number) => round(latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))] ?? 0);
  const row: Row = { extendedFirstMs: answer.ms, extendedFirstApprox: answer.approximate, metaP50Ms: pct(0.5), metaP99Ms: pct(0.99), metaMaxMs: round(latencies.at(-1) ?? 0), metaSamples: latencies.length };
  if (answer.approximate) {
    for (;;) {
      const body = await (await fetch(`${base}/api/enrichment/extended`)).json() as { approximate?: boolean };
      if (!body.approximate) break;
      await Bun.sleep(50);
    }
    row.extendedExactMs = round(now() - t);
  } else {
    row.extendedExactMs = answer.ms;
  }
  return row;
}

async function serverStages(vault: string): Promise<Row> {
  const cacheDir = mkdtempSync(join(tmpdir(), "lattice-bench-cache-"));
  try {
    const cold = await startServer(vault, cacheDir);
    const row: Row = { coldReadyMs: cold.readyMs };
    const { base } = cold.server;
    row.graphJsonBytes = await bytesOf(`${base}/api/graph`, "identity");
    row.graphJsonZstdBytes = await bytesOf(`${base}/api/graph`, "zstd");
    const columnar = await bytesOf(`${base}/api/graph-columnar`, "zstd");
    const edges = await bytesOf(`${base}/api/edges.bin`, "zstd");
    row.fastWireZstdBytes = columnar !== null && edges !== null ? columnar + edges : null;
    await clientLoad(base);
    row.clientLoadMs = await median(3, () => clientLoad(base));
    Object.assign(row, await extendedWithMetaLatency(base));
    row.rssMb = rssMb(cold.server.pid);
    await Bun.sleep(1500); // let snapshot writes land
    await cold.server.stop();
    const warmTimes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const warm = await startServer(vault, cacheDir);
      warmTimes.push(warm.readyMs);
      if (i === 4) {
        const t = now();
        const ext = await (await fetch(`${warm.server.base}/api/enrichment/extended`)).json() as { approximate?: boolean };
        row.warmExtendedMs = round(now() - t);
        row.warmExtendedApprox = ext.approximate === true;
      }
      await Bun.sleep(500);
      await warm.server.stop();
    }
    row.warmReadyMs = warmTimes.sort((a, b) => a - b)[2]!; // median of 5
    return row;
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
}

const results: Record<string, Row> = {};
const vaultRoot = VAULT_ROOT || mkdtempSync(join(tmpdir(), "lattice-bench-vaults-"));
console.error(`app=${APP} cores=${availableParallelism()} bun=${Bun.version}`);
for (const n of SIZES) {
  const vault = join(vaultRoot, `v${n}`);
  if (!existsSync(join(vault, ".bench-complete"))) {
    await generateVault(vault, n);
    writeFileSync(join(vault, ".bench-complete"), "");
  }
  console.error(`n=${n}: in-process stages`);
  const row: Row = { notes: n, ...(await inProcess(vault, n)) };
  console.error(`n=${n}: server stages`);
  Object.assign(row, await serverStages(vault));
  results[String(n)] = row;
  console.error(JSON.stringify(row));
}
if (!flag("keep") && !VAULT_ROOT) await rm(vaultRoot, { recursive: true, force: true });

const out = { app: APP, cores: availableParallelism(), bun: Bun.version, results };
const jsonPath = option("json", "");
if (jsonPath) writeFileSync(jsonPath, `${JSON.stringify(out, null, 2)}\n`);

const comparePath = option("compare", "");
if (comparePath) {
  const before = JSON.parse(readFileSync(comparePath, "utf8")).results as Record<string, Row>;
  const stages: Array<[string, string]> = [
    ["parseMs", "Parse vault (ms)"], ["edgesMs", "Edge build (ms)"], ["buildMs", "Full graph build (ms)"],
    ["coldReadyMs", "Cold start to /api/meta 200 (ms)"], ["warmReadyMs", "Warm restart to /api/meta 200 (ms)"],
    ["graphJsonBytes", "/api/graph JSON (bytes)"], ["fastWireZstdBytes", "Client graph wire (bytes)"],
    ["clientLoadMs", "Client graph load (ms)"], ["extendedFirstMs", "First extended answer (ms)"],
    ["extendedExactMs", "Exact extended (ms)"], ["warmExtendedMs", "Extended after warm restart (ms)"],
    ["metaMaxMs", "Max /api/meta latency during extended (ms)"], ["fa3IterMs", "FA3 full-graph iteration (ms)"], ["rssMb", "Server RSS (MB)"],
  ];
  const lines = ["| Stage | " + SIZES.map((n) => `${n.toLocaleString()} before → after (×)`).join(" | ") + " |", "|---|" + SIZES.map(() => "---").join("|") + "|"];
  for (const [key, label] of stages) {
    const cells = SIZES.map((n) => {
      let b = before[String(n)]?.[key];
      const a = results[String(n)]?.[key];
      // Baseline has no compact format or warm cache: compare with what it does serve.
      if ((b === undefined || b === null) && key === "fastWireZstdBytes") b = before[String(n)]?.graphJsonBytes;
      if ((b === undefined || b === null) && key === "warmReadyMs") b = before[String(n)]?.coldReadyMs;
      if (b === undefined && key === "warmExtendedMs") b = before[String(n)]?.extendedExactMs;
      if (typeof a !== "number" || typeof b !== "number") return "—";
      const ratio = a > 0 ? b / a : Infinity;
      return `${b.toLocaleString()} → ${a.toLocaleString()} (${ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1)}×)`;
    });
    lines.push(`| ${label} | ${cells.join(" | ")} |`);
  }
  console.log(lines.join("\n"));
} else {
  console.log(JSON.stringify(out, null, 2));
}
