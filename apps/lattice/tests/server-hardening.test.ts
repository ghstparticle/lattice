import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import * as serve from "../serve";
import { CACHE_FILES, computeManifestHash, writeSnapshotFile } from "../src/core/cache";
import { realpathSync } from "fs";

// Namespace import: an export missing from serve.ts fails only the test that needs it.
const { buildGraphState, SECURITY_HEADERS } = serve;
const safeFetch = (...args: Parameters<typeof serve.safeFetch>) => serve.safeFetch(...args);
const buildKeyed = (...args: Parameters<typeof serve.buildKeyed>) => serve.buildKeyed(...args);

test("an exception in the request handler still yields a 500 carrying every security header", async () => {
  const response = await safeFetch(new Request("http://127.0.0.1/"), async () => {
    throw new Error("boom");
  });
  expect(response.status).toBe(500);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(response.headers.get(name)).toBe(value);
});

test("GraphState.encoded recovers after a failed compression instead of caching the rejection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lattice-encoded-"));
  try {
    await writeFile(join(dir, "a.md"), "# A\n[[b]]\n");
    await writeFile(join(dir, "b.md"), "# B\n");
    const state = await buildGraphState(dir, () => {});
    const real = Bun.zstdCompress;
    (Bun as { zstdCompress: unknown }).zstdCompress = () => Promise.reject(new Error("transient"));
    try {
      await expect(state.encoded("columnar", "zstd")).rejects.toThrow("transient");
    } finally {
      (Bun as { zstdCompress: unknown }).zstdCompress = real;
    }
    const bytes = await state.encoded("columnar", "zstd");
    expect(bytes.length).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cold build stamps the cache key taken before parsing, so an edit during the build is detected on restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lattice-toctou-"));
  try {
    await writeFile(join(dir, "a.md"), "# A\n");
    const { key } = await buildKeyed(dir, async (path) => {
      const state = await buildGraphState(path, () => {});
      // The vault changes after the parser read it but before anything is persisted.
      await writeFile(join(dir, "a.md"), "# A edited after the parse\n");
      return state;
    });
    expect(key.manifestHash).not.toBe((await computeManifestHash(dir)).hash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadCachedGraph works on its own, outside startServer, from a given or env-derived cache dir", async () => {
  const vault = await mkdtemp(join(tmpdir(), "lattice-standalone-vault-"));
  const cacheRoot = await mkdtemp(join(tmpdir(), "lattice-standalone-cache-"));
  const savedDir = process.env.LATTICE_CACHE_DIR;
  const savedOff = process.env.LATTICE_NO_CACHE;
  try {
    await writeFile(join(vault, "a.md"), "# A\n[[b]]\n");
    await writeFile(join(vault, "b.md"), "# B\n");
    const realVault = realpathSync(vault);
    const { state, key } = await buildKeyed(vault, (path) => buildGraphState(path, () => {}));
    const dir = join(cacheRoot, "explicit");
    expect(await writeSnapshotFile(join(dir, CACHE_FILES.graph), key, serve.graphSnapshotSections(state))).toBeNull();

    const loaded = serve.loadCachedGraph(realVault, dir);
    expect(loaded?.n).toBe(state.n);
    expect(serve.loadCachedGraph(realpathSync(cacheRoot), dir)).toBeNull(); // snapshot of another vault

    // Without a dir it resolves the same cache dir startServer would.
    process.env.LATTICE_CACHE_DIR = cacheRoot;
    delete process.env.LATTICE_NO_CACHE;
    const envDir = (await import("../src/core/cache")).cacheDirFor(realVault)!;
    expect(await writeSnapshotFile(join(envDir, CACHE_FILES.graph), key, serve.graphSnapshotSections(state))).toBeNull();
    expect(serve.loadCachedGraph(realVault)?.n).toBe(state.n);
  } finally {
    if (savedDir === undefined) delete process.env.LATTICE_CACHE_DIR; else process.env.LATTICE_CACHE_DIR = savedDir;
    if (savedOff === undefined) delete process.env.LATTICE_NO_CACHE; else process.env.LATTICE_NO_CACHE = savedOff;
    await rm(vault, { recursive: true, force: true });
    await rm(cacheRoot, { recursive: true, force: true });
  }
});
