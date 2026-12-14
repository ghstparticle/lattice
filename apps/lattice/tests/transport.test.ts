import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "fs/promises";
import { connect } from "net";
import { networkInterfaces, tmpdir } from "os";
import { basename, join } from "path";
import {
  computeSourceHash,
  expandTilde,
  FONT_FILES,
  isAllowedApiRequest,
  isAllowedHost,
  isBundleFresh,
  MAX_SSE_CONNECTIONS,
  parsePort,
  SECURITY_HEADERS,
} from "../serve";
import { MAX_NOTE_BYTES } from "../src/core/parser";
import {
  ALL_ROUTES,
  decodeEdgesBin,
  EDGE_TYPES,
  FAST_ROUTES,
  isApiEnrichmentsResponse,
  isApiExtendedEnrichmentResponse,
  isApiFrontmatterResponse,
  isApiGraphColumnarResponse,
  isApiGraphResponse,
  isApiMetaResponse,
  isApiNoteMetaResponse,
  isApiSearchResponse,
  ROUTES,
  type ApiGraphResponse,
} from "../src/shared/wire";

const APP_ROOT = join(import.meta.dir, "..");
const PORT = 43000 + Math.floor(Math.random() * 1000);
/** a, b, c, swap, big (binary.md is skipped). */
const NODE_COUNT = 5;

let vault: string;
let cacheDir: string;
let externalDir: string;
let externalSecretPath: string;
let server: Subprocess;

async function waitForReady(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await Bun.sleep(100);
  }
  throw new Error(`server did not become ready at ${url}`);
}

/**
 * Send a raw HTTP request over loopback TCP so we can test forged or missing
 * Host headers that the Fetch API normalizes away.
 */
function rawHttpRequest(rawRequest: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const socket = connect({ host: "127.0.0.1", port: PORT }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      const response = Buffer.concat(chunks).toString("utf8");
      const [head, ...rest] = response.split("\r\n\r\n");
      const lines = (head ?? "").split("\r\n");
      const statusMatch = lines[0]?.match(/^HTTP\/\d\.\d\s+(\d+)/);
      const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : 0;
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
      }
      resolvePromise({ status, headers, body: rest.join("\r\n\r\n") });
    });
  });
}

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), "lattice-transport-"));
  // Isolated snapshot cache: the test never reads or writes the user's default cache.
  cacheDir = await mkdtemp(join(tmpdir(), "lattice-transport-cache-"));
  externalDir = await mkdtemp(join(tmpdir(), "lattice-external-"));
  externalSecretPath = join(externalDir, "secret.md");
  await writeFile(externalSecretPath, "TOP SECRET OUTSIDE VAULT\n");

  await writeFile(
    join(vault, "a.md"),
    "---\ntitle: Alpha\ntype: concept\ntags: [graph, security]\n---\n# A\n\nLinks to [[b]].\n",
  );
  await writeFile(join(vault, "b.md"), "# B\n\nLinks to [[c]].\n");
  await writeFile(join(vault, "c.md"), "# C\n");
  await writeFile(join(vault, "swap.md"), "# Swappable\n");
  // Larger than the 2 MiB read cap: served truncated, still parsed.
  await writeFile(join(vault, "big.md"), `# Big\n${"x".repeat(MAX_NOTE_BYTES + 1024)}`);
  // NUL byte in the first 8 KiB: skipped by the parser, never a node.
  await writeFile(join(vault, "binary.md"), Buffer.from([0x23, 0x20, 0x00, 0x01, 0x02]));

  server = Bun.spawn(["bun", join(APP_ROOT, "serve.ts"), vault], {
    env: { ...process.env, PORT: String(PORT), LATTICE_CACHE_DIR: cacheDir, LATTICE_NO_CACHE: "" },
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitForReady(`http://127.0.0.1:${PORT}/api/graph`);
});

afterAll(async () => {
  server?.kill();
  await server?.exited;
  await rm(vault, { recursive: true, force: true });
  await rm(cacheDir, { recursive: true, force: true });
  await rm(externalDir, { recursive: true, force: true });
});

test("serve.ts binds Bun.serve to 127.0.0.1 explicitly", async () => {
  const source = await readFile(join(APP_ROOT, "serve.ts"), "utf8");
  expect(source).toContain('const HOSTNAME = "127.0.0.1";');
  expect(source).toMatch(/Bun\.serve\(\{\s*hostname: HOSTNAME,/);
});

test("server answers on loopback 127.0.0.1 and localhost with security headers", async () => {
  for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`]) {
    const res = await fetch(`http://${host}/api/graph`);
    expect(res.status).toBe(200);
    for (const [header, expected] of Object.entries(SECURITY_HEADERS)) {
      expect(res.headers.get(header)).toBe(expected);
    }
  }
});

test("server accepts case-insensitive localhost Host header", async () => {
  const res = await rawHttpRequest(
    `GET /api/meta HTTP/1.1\r\nHost: LOCALHOST:${PORT}\r\nConnection: close\r\n\r\n`,
  );
  expect(res.status).toBe(200);
  expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
});

test("server rejects forged or missing Host header with 403 (DNS rebinding defense)", async () => {
  const forged = await rawHttpRequest(
    `GET /api/graph HTTP/1.1\r\nHost: evil.example:${PORT}\r\nConnection: close\r\n\r\n`,
  );
  expect(forged.status).toBe(403);
  expect(forged.headers["cross-origin-resource-policy"]).toBe("same-origin");

  const wrongPort = await rawHttpRequest(
    `GET /api/graph HTTP/1.1\r\nHost: 127.0.0.1:${PORT + 1}\r\nConnection: close\r\n\r\n`,
  );
  expect(wrongPort.status).toBe(403);

  const missingHost = await rawHttpRequest(
    `GET /api/graph HTTP/1.0\r\nConnection: close\r\n\r\n`,
  );
  expect(missingHost.status).toBe(403);

  expect(isAllowedHost(null, PORT)).toBe(false);
  expect(isAllowedHost(`evil.example:${PORT}`, PORT)).toBe(false);
  expect(isAllowedHost(`127.0.0.1:${PORT}`, PORT)).toBe(true);
  expect(isAllowedHost(`LOCALHOST:${PORT}`, PORT)).toBe(true);
});

test("server rejects cross-origin Origin and Sec-Fetch-Site headers on /api/*", async () => {
  const badOrigin = await fetch(`http://127.0.0.1:${PORT}/api/graph`, {
    headers: { Origin: "https://evil.example" },
  });
  expect(badOrigin.status).toBe(403);
  expect(badOrigin.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");

  const nullOrigin = await fetch(`http://127.0.0.1:${PORT}/api/graph`, {
    headers: { Origin: "null" },
  });
  expect(nullOrigin.status).toBe(403);

  const crossSite = await fetch(`http://127.0.0.1:${PORT}/api/meta`, {
    headers: { "Sec-Fetch-Site": "cross-site" },
  });
  expect(crossSite.status).toBe(403);

  const sameSite = await fetch(`http://127.0.0.1:${PORT}/api/meta`, {
    headers: { "Sec-Fetch-Site": "same-site" },
  });
  expect(sameSite.status).toBe(403);

  const validLoopbackOrigin = await fetch(`http://127.0.0.1:${PORT}/api/meta`, {
    headers: { Origin: `http://127.0.0.1:${PORT}`, "Sec-Fetch-Site": "same-origin" },
  });
  expect(validLoopbackOrigin.status).toBe(200);

  const validLocalhostOrigin = await fetch(`http://localhost:${PORT}/api/meta`, {
    headers: { Origin: `http://localhost:${PORT}`, "Sec-Fetch-Site": "none" },
  });
  expect(validLocalhostOrigin.status).toBe(200);

  expect(isAllowedApiRequest(new Headers({ Origin: "https://evil.example" }), PORT)).toBe(false);
  expect(isAllowedApiRequest(new Headers({ "Sec-Fetch-Site": "cross-site" }), PORT)).toBe(false);
  expect(isAllowedApiRequest(new Headers({ Origin: `http://localhost:${PORT}`, "Sec-Fetch-Site": "same-origin" }), PORT)).toBe(true);
});

test("server is unreachable on non-loopback IPv4 interfaces", async () => {
  const lanAddrs = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i!.address);
  for (const addr of lanAddrs) {
    let reached = false;
    try {
      await fetch(`http://${addr}:${PORT}/api/graph`, { signal: AbortSignal.timeout(2_000) });
      reached = true;
    } catch {
      // connection refused / timed out: expected
    }
    expect({ addr, reached }).toEqual({ addr, reached: false });
  }
});

test("index.html loads no third-party font CDN and contains no inline scripts", async () => {
  const html = await readFile(join(APP_ROOT, "src", "frontend", "index.html"), "utf8");
  expect(html).not.toContain("fonts.googleapis.com");
  expect(html).not.toContain("fonts.gstatic.com");
  expect(html).not.toMatch(/<(link|script)[^>]+(href|src)="https?:\/\//);
  // Every <script> tag must reference an external src attribute (no inline scripts under script-src 'self').
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
  expect(scripts.length).toBeGreaterThan(0);
  for (const [, attrs] of scripts) {
    expect(attrs).toMatch(/\bsrc="/);
  }
});

test("fonts are served same-origin as font/woff2 from an explicit allowlist", async () => {
  const css = await readFile(join(APP_ROOT, "src", "frontend", "style.css"), "utf8");
  const urls = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((match) => match[1]!);
  expect(urls.length).toBeGreaterThan(0);
  for (const fontUrl of urls) {
    expect(fontUrl).toMatch(/^\/fonts\/[a-z0-9-]+\.woff2$/);
    expect(FONT_FILES.get(fontUrl)).toBeDefined();
    const res = await fetch(`http://127.0.0.1:${PORT}${fontUrl}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("font/woff2");
    expect(res.headers.get("content-security-policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]!);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("wOF2");
  }
  for (const path of ["/fonts/", "/fonts/missing.woff2", "/fonts/..%2Fstyle.css", "/src/frontend/fonts/recursive.woff2"]) {
    expect((await fetch(`http://127.0.0.1:${PORT}${path}`)).status).toBe(404);
  }
  const forged = await rawHttpRequest(`GET /fonts/recursive.woff2 HTTP/1.1\r\nHost: evil.example:${PORT}\r\nConnection: close\r\n\r\n`);
  expect(forged.status).toBe(403);
});

test("/api/enrichment/extended returns valid centrality metrics", async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/enrichment/extended`);
  expect(res.status).toBe(200);
  const data = (await res.json()) as {
    betweenness: number[];
    closeness: number[];
    eigenvector: number[];
    hubs: number[];
    authorities: number[];
    diameter: number;
    radius: number;
    avgPathLength: number;
  };
  expect(data.betweenness).toHaveLength(NODE_COUNT);
  expect(data.eigenvector).toHaveLength(NODE_COUNT);
  expect(data.hubs).toHaveLength(NODE_COUNT);
  expect(data.authorities).toHaveLength(NODE_COUNT);
  expect(data.closeness).toHaveLength(NODE_COUNT);
  expect(typeof data.diameter).toBe("number");
  expect(typeof data.radius).toBe("number");
  expect(typeof data.avgPathLength).toBe("number");
});

test("/api/meta exposes real vaultName and /api/graph forwards frontmatter type", async () => {
  const metaRes = await fetch(`http://127.0.0.1:${PORT}/api/meta`);
  expect(metaRes.status).toBe(200);
  const meta = (await metaRes.json()) as { vaultName: string; nodeCount: number };
  expect(meta.vaultName).toBe(basename(vault));
  expect(meta.nodeCount).toBe(NODE_COUNT);

  const graphRes = await fetch(`http://127.0.0.1:${PORT}/api/graph`);
  expect(graphRes.status).toBe(200);
  const graph = (await graphRes.json()) as { nodes: Array<{ id: string; nodeType: string | null; type: string | null }> };
  const alpha = graph.nodes.find((n) => n.id === "a");
  expect(alpha?.nodeType).toBe("concept");
  expect(alpha?.type).toBe("concept");
});

test("/api/events keeps SSE stream open without immediately closing", async () => {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${PORT}/api/events`, { signal: controller.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(new TextDecoder().decode(first.value)).toContain(": connected");

  // Confirm the stream stays open instead of closing immediately.
  const secondResult = await Promise.race([
    reader.read().then((chunk) => (chunk.done ? "closed" : "data")),
    Bun.sleep(150).then(() => "open"),
  ]);
  expect(secondResult).toBe("open");
  controller.abort();
  await reader.cancel().catch(() => {});
});

test("/api/note rejects a post-startup symlink swap pointing outside the vault", async () => {
  const swapFile = join(vault, "swap.md");
  const before = await fetch(`http://127.0.0.1:${PORT}/api/note?path=swap`);
  expect(before.status).toBe(200);
  expect(await before.text()).toContain("Swappable");

  await unlink(swapFile);
  await symlink(externalSecretPath, swapFile);

  const after = await fetch(`http://127.0.0.1:${PORT}/api/note?path=swap`);
  expect(after.status).toBe(403);
  expect(await after.text()).not.toContain("TOP SECRET");
});

test("expandTilde expands leading ~/ using os.homedir()", () => {
  expect(expandTilde("~/notes")).not.toContain("~");
  expect(expandTilde("~/notes").endsWith("notes")).toBe(true);
  expect(expandTilde("/tmp/vault")).toBe("/tmp/vault");
});

test("every JSON route conforms to the shared wire contract", async () => {
  const get = async (path: string) => (await fetch(`http://127.0.0.1:${PORT}${path}`)).json();
  expect(isApiGraphResponse(await get(ROUTES.graph))).toBe(true);
  expect(isApiMetaResponse(await get(ROUTES.meta))).toBe(true);
  expect(isApiSearchResponse(await get(`${ROUTES.search}?q=alpha`))).toBe(true);
  expect(isApiSearchResponse(await get(ROUTES.search))).toBe(true);
  expect(isApiEnrichmentsResponse(await get(ROUTES.enrichments))).toBe(true);
  expect(isApiExtendedEnrichmentResponse(await get(ROUTES.extendedEnrichment))).toBe(true);
});

test("columnar + binary edges + frontmatter carry exactly the /api/graph content", async () => {
  const base = `http://127.0.0.1:${PORT}`;
  const graph = await (await fetch(`${base}${ROUTES.graph}`)).json() as ApiGraphResponse;
  const meta = await (await fetch(`${base}${ROUTES.meta}`)).json() as { wireFormats?: string[] };
  expect(meta.wireFormats).toContain("columnar-v1");

  const columnar = await (await fetch(`${base}${FAST_ROUTES.graphColumnar}`)).json();
  expect(isApiGraphColumnarResponse(columnar)).toBe(true);
  if (!isApiGraphColumnarResponse(columnar)) return;
  expect(columnar.ids).toEqual(graph.nodes.map((node) => node.id));
  expect(columnar.titles).toEqual(graph.nodes.map((node) => node.title));
  expect(columnar.nodeTypes).toEqual(graph.nodes.map((node) => node.nodeType));
  expect(columnar.tags).toEqual(graph.nodes.map((node) => node.tags));
  expect(columnar.pageranks).toEqual(graph.nodes.map((node) => node.pagerank));
  expect(columnar.x).toEqual(graph.nodes.map((node) => node.x));
  expect("frontmatter" in columnar).toBe(false);

  const edges = decodeEdgesBin(await (await fetch(`${base}${FAST_ROUTES.edgesBin}`)).arrayBuffer());
  expect(edges).not.toBeNull();
  const decoded = Array.from({ length: edges!.count }, (_, k) => ({
    source: columnar.ids[edges!.src[k]!],
    target: columnar.ids[edges!.dst[k]!],
    type: EDGE_TYPES[edges!.type[k]!],
    weight: edges!.weight[k],
  }));
  expect(decoded).toEqual(graph.edges.map(({ source, target, type, weight }) => ({ source, target, type, weight })));
  expect(columnar.edgeCount).toBe(graph.edges.length);
  const degrees = new Map<string, number>();
  for (const edge of graph.edges) {
    degrees.set(edge.source, (degrees.get(edge.source) ?? 0) + 1);
    degrees.set(edge.target, (degrees.get(edge.target) ?? 0) + 1);
  }
  expect(columnar.degrees).toEqual(columnar.ids.map((id) => degrees.get(id) ?? 0));

  const bulk = await (await fetch(`${base}${FAST_ROUTES.frontmatter}`)).json();
  expect(isApiFrontmatterResponse(bulk)).toBe(true);
  expect((bulk as { frontmatters: unknown[] }).frontmatters).toEqual(graph.nodes.map((node) => node.frontmatter));

  const one = await (await fetch(`${base}${FAST_ROUTES.noteMeta}?path=a`)).json();
  expect(isApiNoteMetaResponse(one)).toBe(true);
  expect(one).toEqual({ id: "a", frontmatter: graph.nodes.find((node) => node.id === "a")!.frontmatter });
  expect((await fetch(`${base}${FAST_ROUTES.noteMeta}?path=missing`)).status).toBe(404);
  expect((await fetch(`${base}${FAST_ROUTES.noteMeta}`)).status).toBe(400);

  const layout = await fetch(`${base}${FAST_ROUTES.layout}`);
  expect([200, 204]).toContain(layout.status);
  if (layout.status === 200) expect((await layout.arrayBuffer()).byteLength).toBe(columnar.nodeCount * 8);
});

test("graph payloads are zstd/gzip encoded on request, decode to identical bytes, and vary on Accept-Encoding", async () => {
  for (const path of [ROUTES.graph, FAST_ROUTES.graphColumnar, FAST_ROUTES.edgesBin, FAST_ROUTES.frontmatter]) {
    const identity = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { "Accept-Encoding": "identity" }, decompress: false });
    expect(identity.headers.get("Content-Encoding")).toBeNull();
    const raw = new Uint8Array(await identity.arrayBuffer());
    for (const [encoding, decode] of [
      ["zstd", (b: Uint8Array<ArrayBuffer>) => Bun.zstdDecompressSync(b)],
      ["gzip", (b: Uint8Array<ArrayBuffer>) => Bun.gunzipSync(b)],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { "Accept-Encoding": encoding }, decompress: false });
      expect({ path, encoding, status: res.status, header: res.headers.get("Content-Encoding") }).toEqual({ path, encoding, status: 200, header: encoding });
      expect(res.headers.get("Vary")).toContain("Accept-Encoding");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(Buffer.from(decode(new Uint8Array(await res.arrayBuffer()))).equals(Buffer.from(raw))).toBe(true);
    }
  }
});

test("every new route keeps the /api perimeter: Sec-Fetch-Dest, cross-origin, method and Host guards", async () => {
  for (const route of Object.values(FAST_ROUTES)) {
    const path = route === FAST_ROUTES.noteMeta ? `${route}?path=a` : route;
    const url = `http://127.0.0.1:${PORT}${path}`;
    expect({ route, status: (await fetch(url, { headers: { "Sec-Fetch-Dest": "image" } })).status }).toEqual({ route, status: 403 });
    expect({ route, status: (await fetch(url, { headers: { Origin: "https://evil.example" } })).status }).toEqual({ route, status: 403 });
    expect({ route, status: (await fetch(url, { headers: { "Sec-Fetch-Site": "cross-site" } })).status }).toEqual({ route, status: 403 });
    expect({ route, status: (await fetch(url, { method: "POST" })).status }).toEqual({ route, status: 405 });
    const forged = await rawHttpRequest(`GET ${path} HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`);
    expect({ route, status: forged.status }).toEqual({ route, status: 403 });
  }
  for (const route of ALL_ROUTES) {
    if (route === ROUTES.events) continue;
    const path = route === FAST_ROUTES.noteMeta || route === ROUTES.note ? `${route}?path=a` : route;
    const res = await fetch(`http://127.0.0.1:${PORT}${path}`);
    expect({ route, ok: res.status === 200 || res.status === 204 }).toEqual({ route, ok: true });
    await res.arrayBuffer();
  }
});

test("/api/graph is byte-identical across requests and has no self-loops", async () => {
  const a = await (await fetch(`http://127.0.0.1:${PORT}/api/graph`)).text();
  const b = await (await fetch(`http://127.0.0.1:${PORT}/api/graph`)).text();
  expect(a).toBe(b);
  const graph = JSON.parse(a) as { edges: Array<{ source: string; target: string }> };
  expect(graph.edges.filter((e) => e.source === e.target)).toEqual([]);
});

test("Sec-Fetch-Dest other than empty is rejected on /api/* (no <img src=/api/...>)", async () => {
  for (const dest of ["image", "document", "script", "iframe"]) {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/events`, { headers: { "Sec-Fetch-Dest": dest } });
    expect({ dest, status: res.status }).toEqual({ dest, status: 403 });
  }
  const ok = await fetch(`http://127.0.0.1:${PORT}/api/meta`, {
    headers: { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Site": "same-origin" },
  });
  expect(ok.status).toBe(200);
  expect(isAllowedApiRequest(new Headers({ "Sec-Fetch-Dest": "image" }), PORT)).toBe(false);
  expect(isAllowedApiRequest(new Headers({ "Sec-Fetch-Dest": "EMPTY" }), PORT)).toBe(true);
});

test("only GET and HEAD are accepted (405 with Allow header otherwise)", async () => {
  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    for (const path of ["/api/graph", "/"]) {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { method });
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 405 });
      expect(res.headers.get("allow")).toBe("GET, HEAD");
      expect(res.headers.get("content-security-policy")).toBe(SECURITY_HEADERS["Content-Security-Policy"]!);
    }
  }
  const head = await fetch(`http://127.0.0.1:${PORT}/api/meta`, { method: "HEAD" });
  expect(head.status).toBe(200);
});

test("CSP no longer allows data: images", () => {
  expect(SECURITY_HEADERS["Content-Security-Policy"]).toContain("img-src 'self';");
  expect(SECURITY_HEADERS["Content-Security-Policy"]).not.toContain("data:");
});

test("/api/note caps reads at 2 MiB with X-Truncated and never serves binary files", async () => {
  const big = await fetch(`http://127.0.0.1:${PORT}/api/note?path=big`);
  expect(big.status).toBe(200);
  expect(big.headers.get("x-truncated")).toBe("1");
  const body = await big.arrayBuffer();
  expect(body.byteLength).toBe(MAX_NOTE_BYTES);

  const small = await fetch(`http://127.0.0.1:${PORT}/api/note?path=a`);
  expect(small.headers.get("x-truncated")).toBeNull();
  expect(await small.text()).toContain("title: Alpha");

  const binary = await fetch(`http://127.0.0.1:${PORT}/api/note?path=binary`);
  expect(binary.status).toBe(404);

  // A note that turns binary after startup is refused at read time.
  await writeFile(join(vault, "c.md"), Buffer.from([0x23, 0x00, 0x43]));
  const turnedBinary = await fetch(`http://127.0.0.1:${PORT}/api/note?path=c`);
  expect(turnedBinary.status).toBe(415);
});

test("parsePort accepts 0 and 1024-65535 and rejects everything else", () => {
  expect(parsePort(undefined)).toBe(4321);
  expect(parsePort("")).toBe(4321);
  expect(parsePort("0")).toBe(0);
  expect(parsePort("1024")).toBe(1024);
  expect(parsePort(" 65535 ")).toBe(65535);
  for (const bad of ["abc", "80", "443", "1023", "65536", "-1", "4321.5", "1e4", "0x10"]) {
    expect(() => parsePort(bad)).toThrow(/Invalid PORT/);
  }
});

test("invalid PORT fails fast before the vault is parsed", async () => {
  const proc = Bun.spawn(["bun", join(APP_ROOT, "serve.ts"), vault], {
    env: { ...process.env, PORT: "abc", LATTICE_NO_CACHE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  expect(exitCode).not.toBe(0);
  expect(output).toContain("Invalid PORT");
  expect(output).not.toContain("Parsing vault");
});

test("PORT=0 binds a free port and allows requests addressed to it", async () => {
  const proc = Bun.spawn(["bun", join(APP_ROOT, "serve.ts"), vault], {
    env: { ...process.env, PORT: "0", LATTICE_NO_CACHE: "1" },
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const reader = proc.stdout.getReader();
    let text = "";
    let port = 0;
    const deadline = Date.now() + 15_000;
    while (!port && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
      const match = /listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
      if (match) port = Number(match[1]);
    }
    reader.releaseLock();
    expect(port).toBeGreaterThan(0);
    await waitForReady(`http://127.0.0.1:${port}/api/meta`);
    const res = await fetch(`http://localhost:${port}/api/meta`);
    expect(res.status).toBe(200);
  } finally {
    proc.kill();
    await proc.exited;
  }
});

test("frontend bundle is rebuilt when its sources change (content-hash stamp)", async () => {
  const root = await mkdtemp(join(tmpdir(), "lattice-bundle-"));
  try {
    const src = join(root, "src");
    const dist = join(root, "dist");
    await mkdir(src);
    await mkdir(dist);
    await writeFile(join(src, "app.ts"), "export const v = 1;\n");
    const hash1 = await computeSourceHash([src]);
    expect(await isBundleFresh(dist, hash1)).toBe(false); // nothing built yet

    await writeFile(join(dist, "app.js"), "built");
    await writeFile(join(dist, "fa3-worker.js"), "built");
    expect(await isBundleFresh(dist, hash1)).toBe(false); // built but never stamped
    await writeFile(join(dist, ".source-hash"), `${hash1}\n`);
    expect(await isBundleFresh(dist, hash1)).toBe(true);

    await writeFile(join(src, "app.ts"), "export const v = 2;\n"); // source edited after build
    const hash2 = await computeSourceHash([src]);
    expect(hash2).not.toBe(hash1);
    expect(await isBundleFresh(dist, hash2)).toBe(false);
    expect(await computeSourceHash([src])).toBe(hash2); // stable
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the running server stamped public/dist with the current source hash", async () => {
  const stamp = await readFile(join(APP_ROOT, "public", "dist", ".source-hash"), "utf8");
  expect(stamp.trim()).toMatch(/^[0-9a-f]{64}$/);
});

test(`/api/events is capped at ${MAX_SSE_CONNECTIONS} concurrent streams (429 beyond) and frees slots on close`, async () => {
  const controllers: AbortController[] = [];
  const open = async () => {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${PORT}/api/events`, { signal: controller.signal });
    if (res.status === 200) {
      controllers.push(controller);
      await res.body!.getReader().read(); // ": connected"
    }
    return res.status;
  };
  try {
    for (let i = 0; i < MAX_SSE_CONNECTIONS; i++) expect(await open()).toBe(200);
    const over = await fetch(`http://127.0.0.1:${PORT}/api/events`);
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("5");

    controllers.pop()!.abort();
    let status = 0;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      status = await open();
      if (status === 200) break;
      await Bun.sleep(50);
    }
    expect(status).toBe(200);
  } finally {
    for (const c of controllers) c.abort();
  }
});

test("/favicon.ico answers 204 so the browser's automatic request never fails", async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/favicon.ico`);
  expect(res.status).toBe(204);
  expect(res.headers.get("Content-Security-Policy")).toBeTruthy();
});

test("SECURITY.md and README.md match the served CSP and the scan's symlink rule", async () => {
  const repo = join(APP_ROOT, "..", "..");
  const csp = SECURITY_HEADERS["Content-Security-Policy"]!;
  const security = await Bun.file(join(repo, "SECURITY.md")).text();
  const readme = await Bun.file(join(repo, "README.md")).text();
  expect(security).toContain(csp);
  // The symlink claim must match parser.test.ts ("the vault scan does not follow symlinks").
  expect(security).toContain("does not follow symbolic links, whether they point inside or outside the vault");
  for (const doc of [security, readme]) {
    expect(doc).not.toContain("img-src 'self' " + "data:");
    expect(doc).not.toContain("local system stack");
  }
});
