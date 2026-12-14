import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { CACHE_FILES, cacheDirFor } from "../src/core/cache";
import { FAST_ROUTES, ROUTES, isApiExtendedEnrichmentResponse } from "../src/shared/wire";

// Real serve.ts over loopback on a vault above PROGRESSIVE_MIN_NODES (2000), so the
// extended route answers with a sampled estimate first, and the layout route has a real
// ForceAtlas3 run to wait on and persist.
const APP_ROOT = join(import.meta.dir, "..");
const NOTES = 2100;

let vault = "";
let cacheDir = "";
const procs: Array<ReturnType<typeof Bun.spawn>> = [];

/** Deterministic: a ring plus three chords per note, in 30 loosely joined clusters. */
async function writeVault(dir: string): Promise<void> {
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  await Promise.all(
    Array.from({ length: NOTES }, (_, i) => {
      const cluster = i % 30;
      const links = [(i + 1) % NOTES];
      for (let k = 0; k < 3; k++) links.push((cluster + 30 * Math.floor(rand() * (NOTES / 30))) % NOTES);
      if (rand() < 0.05) links.push(Math.floor(rand() * NOTES));
      return writeFile(join(dir, `n${i}.md`), `# Note ${i}\n\n${links.map((j) => `[[n${j}]]`).join(" ")}\n`);
    }),
  );
}

async function start(): Promise<{ base: string; proc: ReturnType<typeof Bun.spawn> }> {
  const proc = Bun.spawn(["bun", join(APP_ROOT, "serve.ts"), vault], {
    env: { ...process.env, PORT: "0", LATTICE_CACHE_DIR: cacheDir, LATTICE_NO_CACHE: "" },
    stdout: "pipe",
    stderr: "ignore",
  });
  procs.push(proc);
  const reader = proc.stdout.getReader();
  let text = "";
  let port = 0;
  const deadline = Date.now() + 20_000;
  while (!port && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
    port = Number(/listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(text)?.[1] ?? 0);
  }
  reader.releaseLock();
  if (!port) throw new Error(`server did not start:\n${text}`);
  const base = `http://127.0.0.1:${port}`;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}${ROUTES.meta}`).catch(() => null);
    if (res?.status === 200) return { base, proc };
    await Bun.sleep(50);
  }
  throw new Error("server never answered /api/meta");
}

async function stop(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  proc.kill();
  await proc.exited;
}

/** Resolves with the first `event` seen on the server's SSE stream. */
function nextEvent(base: string, event: string, signal: AbortSignal): Promise<string> {
  return fetch(`${base}${ROUTES.events}`, { signal }).then(async (res) => {
    const reader = res.body!.getReader();
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("event stream closed");
      text += new TextDecoder().decode(value);
      if (text.includes(`event: ${event}`)) return event;
    }
  });
}

beforeAll(async () => {
  vault = await mkdtemp(join(tmpdir(), "lattice-progressive-"));
  cacheDir = await mkdtemp(join(tmpdir(), "lattice-progressive-cache-"));
  await writeVault(vault);
});

afterAll(async () => {
  await Promise.all(procs.map((proc) => stop(proc)));
  await rm(vault, { recursive: true, force: true });
  await rm(cacheDir, { recursive: true, force: true });
});

test("extended enrichment answers with a sampled estimate first, then announces and serves exact values", async () => {
  const { base, proc } = await start();
  const stream = new AbortController();
  try {
    const ready = nextEvent(base, "extended-ready", stream.signal);
    const first = await (await fetch(`${base}${ROUTES.extendedEnrichment}`)).json();
    expect(isApiExtendedEnrichmentResponse(first)).toBe(true);
    expect(first.approximate).toBe(true);
    expect(first.sampledSources).toBeGreaterThan(0);
    expect(await ready).toBe("extended-ready");
    const exact = await (await fetch(`${base}${ROUTES.extendedEnrichment}`)).json();
    expect(isApiExtendedEnrichmentResponse(exact)).toBe(true);
    expect(exact.approximate).toBeFalsy();
    // ?exact=1 on a warm state is the same exact answer.
    const again = await (await fetch(`${base}${ROUTES.extendedEnrichment}?exact=1`)).json();
    expect(again).toEqual(exact);
  } finally {
    stream.abort();
    await stop(proc);
  }
}, 30_000);

test("?exact=1 waits for exact values even on a cold progressive vault", async () => {
  // A fresh cache, so nothing exact is cached yet.
  await rm(cacheDir, { recursive: true, force: true });
  cacheDir = await mkdtemp(join(tmpdir(), "lattice-progressive-cache-"));
  const { base, proc } = await start();
  try {
    const exact = await (await fetch(`${base}${ROUTES.extendedEnrichment}?exact=1`)).json();
    expect(isApiExtendedEnrichmentResponse(exact)).toBe(true);
    expect(exact.approximate).toBeFalsy();
  } finally {
    await stop(proc);
  }
}, 30_000);

test("layout answers 204 while FA3 runs, then n*8 bytes, persisted and hydrated on a warm restart", async () => {
  const cold = await start();
  let bytes: ArrayBuffer | null = null;
  try {
    const first = await fetch(`${cold.base}${FAST_ROUTES.layout}`);
    expect(first.status).toBe(204);
    expect(first.headers.get("Retry-After")).toBe("2");
    const deadline = Date.now() + 25_000;
    while (!bytes && Date.now() < deadline) {
      const res = await fetch(`${cold.base}${FAST_ROUTES.layout}`);
      if (res.status === 200) bytes = await res.arrayBuffer();
      else await Bun.sleep(200);
    }
    expect(bytes?.byteLength).toBe(NOTES * 8);
    expect(new Float32Array(bytes!).every(Number.isFinite)).toBe(true);
    const vaultCache = cacheDirFor(await realpath(vault), { LATTICE_CACHE_DIR: cacheDir })!;
    const persisted = Bun.file(join(vaultCache, CACHE_FILES.layout));
    while (!(await persisted.exists()) && Date.now() < deadline) await Bun.sleep(50);
    expect(await persisted.exists()).toBe(true);
  } finally {
    await stop(cold.proc);
  }

  const warm = await start();
  try {
    const res = await fetch(`${warm.base}${FAST_ROUTES.layout}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(bytes!));
  } finally {
    await stop(warm.proc);
  }
}, 60_000);
