import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Subprocess } from "bun";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from "fs";
import { mkdtemp, readdir, rm, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  CACHE_FILES,
  CACHE_SCHEMA_VERSION,
  cacheDirFor,
  computeManifestHash,
  decodeSnapshot,
  encodeSnapshot,
  readSnapshotFile,
  sameKey,
  writeSnapshotFile,
  type CacheKey,
} from "../src/core/cache";
import * as parser from "../src/core/parser";

const APP_ROOT = join(import.meta.dir, "..");
const KEY: CacheKey = { schema: CACHE_SCHEMA_VERSION, realVaultRoot: "/v", codeHash: "c", manifestHash: "m" };

describe("snapshot container", () => {
  test("round-trips every section type as aligned, zero-copy views", () => {
    const bytes = encodeSnapshot(KEY, {
      json: JSON.stringify({ a: [1, "ü"] }),
      i32: Int32Array.of(-1, 0, 2 ** 31 - 1),
      f64: Float64Array.of(Math.PI, -0, 1e-300),
      f32: Float32Array.of(1.5, -2.25),
      raw: Uint8Array.of(1, 2, 3),
      empty: new Uint8Array(0),
    });
    const snap = decodeSnapshot(bytes)!;
    expect(snap).not.toBeNull();
    expect(sameKey(snap.header.key, KEY)).toBe(true);
    expect(snap.json("json")).toEqual({ a: [1, "ü"] });
    expect(Array.from(snap.i32("i32")!)).toEqual([-1, 0, 2 ** 31 - 1]);
    expect(Array.from(snap.f64("f64")!)).toEqual([Math.PI, -0, 1e-300]);
    expect(Array.from(snap.f32("f32")!)).toEqual([1.5, -2.25]);
    expect(Array.from(snap.section("raw")!)).toEqual([1, 2, 3]);
    expect(snap.section("empty")!.length).toBe(0);
    expect(snap.section("missing")).toBeNull();
    for (const [, [offset]] of Object.entries(snap.header.sections)) expect(offset % 8).toBe(0);
  });

  test("rejects bad magic, truncation, garbage headers and out-of-bounds sections", () => {
    const good = encodeSnapshot(KEY, { a: Float64Array.of(1, 2, 3) });
    expect(decodeSnapshot(good)).not.toBeNull();
    const badMagic = good.slice();
    badMagic[0] ^= 0xff;
    expect(decodeSnapshot(badMagic)).toBeNull();
    expect(decodeSnapshot(good.slice(0, good.length - 8))).toBeNull();
    expect(decodeSnapshot(good.slice(0, 6))).toBeNull();
    expect(decodeSnapshot(new Uint8Array(0))).toBeNull();
    const garbageHeader = good.slice();
    garbageHeader.fill(0x7b, 8, 20); // "{{{{" is not JSON
    expect(decodeSnapshot(garbageHeader)).toBeNull();
    const hugeHeader = good.slice();
    new DataView(hugeHeader.buffer).setUint32(4, 0xffffffff, true);
    expect(decodeSnapshot(hugeHeader)).toBeNull();
  });

  test("non-ASCII vault roots round-trip (header padding is measured in bytes)", () => {
    for (const root of ["/vault/日本語のノート/ObsidianVault", "/home/josé/Notes 📝", "/v/" + "ü".repeat(400)]) {
      const key: CacheKey = { ...KEY, realVaultRoot: root };
      const snap = decodeSnapshot(encodeSnapshot(key, { a: Float64Array.of(1, 2), b: "ö" }));
      expect(snap).not.toBeNull();
      expect(snap!.header.key.realVaultRoot).toBe(root);
      expect(Array.from(snap!.f64("a")!)).toEqual([1, 2]);
      expect(new TextDecoder().decode(snap!.section("b")!)).toBe("ö");
    }
  });

  test("a header with a missing or malformed key reads as a miss", () => {
    const headerOnly = (header: unknown): Uint8Array => {
      const json = new TextEncoder().encode(JSON.stringify(header));
      const out = new Uint8Array(Math.ceil((8 + json.length) / 8) * 8);
      const view = new DataView(out.buffer);
      view.setUint32(0, 0x31434743, true);
      view.setUint32(4, json.length, true);
      out.set(json, 8);
      return out;
    };
    const base = { schema: CACHE_SCHEMA_VERSION, createdAt: 0, sections: {} };
    expect(decodeSnapshot(headerOnly({ ...base, key: KEY }))).not.toBeNull();
    expect(decodeSnapshot(headerOnly(base))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: null }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: { ...KEY, realVaultRoot: 7 } }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: { ...KEY, codeHash: undefined } }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: { ...KEY, schema: "1" } }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: { ...KEY, schema: CACHE_SCHEMA_VERSION + 1 } }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: KEY, createdAt: "now" }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ schema: CACHE_SCHEMA_VERSION, key: KEY, sections: {} }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: KEY, sections: { a: [8, "x"] } }))).toBeNull();
    expect(decodeSnapshot(headerOnly({ ...base, key: KEY, sections: [] }))).toBeNull();
  });

  test("cacheDirFor precedence: LATTICE_NO_CACHE > LATTICE_CACHE_DIR > absolute XDG_CACHE_HOME > platform default", () => {
    // Every lower-precedence variable is set at once, so each rule wins on its own merit.
    const all = { LATTICE_CACHE_DIR: "/l", XDG_CACHE_HOME: "/xdg", HOME: "/h" };
    expect(cacheDirFor("/vault/a", { LATTICE_NO_CACHE: "1", ...all })).toBeNull();
    expect(cacheDirFor("/vault/a", { ...all, LATTICE_CACHE_DIR: " /l " })!).toMatch(/^\/l\/[0-9a-f]{16}$/);
    expect(cacheDirFor("/vault/a", { ...all, LATTICE_CACHE_DIR: " " })!).toMatch(/^\/xdg\/lattice\/[0-9a-f]{16}$/);
    const platform = process.platform === "darwin" ? /^\/h\/Library\/Caches\/lattice\/[0-9a-f]{16}$/ : /^\/h\/\.cache\/lattice\/[0-9a-f]{16}$/;
    expect(cacheDirFor("/vault/a", { XDG_CACHE_HOME: "relative/path", HOME: "/h" })!).toMatch(platform);
    expect(cacheDirFor("/vault/a", { HOME: "/h" })!).toMatch(platform);
    expect(cacheDirFor("/vault/a", { HOME: "/h" })!.startsWith(tmpdir())).toBe(false);
    expect(cacheDirFor("/vault/a", { LATTICE_CACHE_DIR: "/l" })).not.toBe(cacheDirFor("/vault/b", { LATTICE_CACHE_DIR: "/l" }));
  });

  test("each LATTICE_* variable already exported in the shell is honored", () => {
    const names = ["LATTICE_CACHE_DIR", "LATTICE_NO_CACHE"] as const;
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const preset = (values: Partial<Record<(typeof names)[number], string>>) => {
      for (const name of names) delete process.env[name];
      Object.assign(process.env, values);
    };
    try {
      // cacheDirFor() with no env argument reads process.env, as the server does.
      preset({ LATTICE_CACHE_DIR: "/l" });
      expect(cacheDirFor("/vault/a")!).toMatch(/^\/l\/[0-9a-f]{16}$/);
      preset({ LATTICE_NO_CACHE: "1", LATTICE_CACHE_DIR: "/l" });
      expect(cacheDirFor("/vault/a")).toBeNull();
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });
});

describe("snapshot files are private to the user", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "lattice-cache-perm-")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  test("written files are 0600 and a loose cache directory is tightened to 0700", async () => {
    const dir = join(root, "loose");
    mkdirSync(dir, { mode: 0o777 });
    chmodSync(dir, 0o777);
    const file = join(dir, "graph.snapshot");
    expect(await writeSnapshotFile(file, KEY, { a: Int32Array.of(1) })).toBeNull();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readSnapshotFile(file)).not.toBeNull();
  });

  test("a snapshot readable by others, a symlinked snapshot or a symlinked cache dir is a miss", async () => {
    const dir = join(root, "reads");
    const file = join(dir, "graph.snapshot");
    expect(await writeSnapshotFile(file, KEY, { a: Int32Array.of(1) })).toBeNull();
    chmodSync(file, 0o644);
    expect(readSnapshotFile(file)).toBeNull();
    chmodSync(file, 0o600);
    expect(readSnapshotFile(file)).not.toBeNull();

    const link = join(dir, "link.snapshot");
    symlinkSync(file, link);
    expect(readSnapshotFile(link)).toBeNull();

    const linkedDir = join(root, "linked-dir");
    symlinkSync(dir, linkedDir);
    expect(readSnapshotFile(join(linkedDir, "graph.snapshot"))).toBeNull();
    expect(await writeSnapshotFile(join(linkedDir, "graph.snapshot"), KEY, { a: Int32Array.of(2) })).not.toBeNull();

    // A symlinked cache root (the per-vault directory's parent) is refused as well.
    const linkedRoot = join(root, "linked-root");
    symlinkSync(root, linkedRoot);
    expect(await writeSnapshotFile(join(linkedRoot, "fresh", "graph.snapshot"), KEY, { a: Int32Array.of(3) })).not.toBeNull();
  });

  test("computeManifestHash never stats a listed path that became an escaping symlink", async () => {
    // The vault scan lists regular files only, so an escaping symlink can reach the hash
    // only if a listed file is swapped for one before it is stat-ed. Simulate that swap by
    // listing the symlink: the hash must record it as outside, not follow it.
    const vault = join(root, "manifest-vault");
    const outside = join(root, "outside");
    mkdirSync(vault);
    mkdirSync(outside);
    await writeFile(join(vault, "inside.md"), "# In\n");
    await writeFile(join(outside, "secret.md"), "short");
    symlinkSync(join(outside, "secret.md"), join(vault, "escape.md"));
    const listing = spyOn(parser, "listVaultMarkdown").mockImplementation(async () => ["inside.md", "escape.md"]);
    try {
      const before = await computeManifestHash(vault);
      expect(before.files).toBe(2);
      await writeFile(join(outside, "secret.md"), "a much longer body that changes the size");
      const later = new Date(Date.now() + 90_000);
      await utimes(join(outside, "secret.md"), later, later);
      expect((await computeManifestHash(vault)).hash).toBe(before.hash);
    } finally {
      listing.mockRestore();
    }
  });
});

describe("persistent cache through the server", () => {
  let vault: string;
  let cacheRoot: string;
  let port = 44000 + Math.floor(Math.random() * 1000);

  beforeAll(async () => {
    vault = await mkdtemp(join(tmpdir(), "lattice-cache-vault-"));
    cacheRoot = await mkdtemp(join(tmpdir(), "lattice-cache-root-"));
    await writeFile(join(vault, "a.md"), "---\ntype: concept\ntags: [x, y]\n---\n# A\n\nSee [[b]].\n");
    await writeFile(join(vault, "b.md"), "---\ntags: [x]\n---\n# B\n\nSee [[c]].\n");
    await writeFile(join(vault, "c.md"), "# C\n");
  });

  afterAll(async () => {
    await rm(vault, { recursive: true, force: true });
    await rm(cacheRoot, { recursive: true, force: true });
  });

  interface Run {
    proc: Subprocess<"ignore", "pipe", "pipe">;
    base: string;
    output: () => Promise<string>;
    stop: () => Promise<string>;
  }

  async function start(env: Record<string, string> = {}): Promise<Run> {
    const p = ++port;
    const proc = Bun.spawn(["bun", join(APP_ROOT, "serve.ts"), vault], {
      env: { ...process.env, PORT: String(p), LATTICE_CACHE_DIR: cacheRoot, LATTICE_NO_CACHE: "", ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const base = `http://127.0.0.1:${p}`;
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/meta`)).ok) break;
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) throw new Error("server did not start");
      await Bun.sleep(25);
    }
    let text = "";
    const reader = (async () => {
      for await (const chunk of proc.stdout) text += new TextDecoder().decode(chunk);
    })();
    return {
      proc,
      base,
      output: async () => text,
      stop: async () => {
        proc.kill();
        await proc.exited;
        await reader;
        return text;
      },
    };
  }

  const dir = () => cacheDirFor(realpathSync(vault), { LATTICE_CACHE_DIR: cacheRoot })!;

  async function snapshotDir(): Promise<string> {
    const entries = await readdir(cacheRoot);
    expect(entries.length).toBe(1);
    return join(cacheRoot, entries[0]!);
  }

  async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error("timed out");
      await Bun.sleep(25);
    }
  }

  const graphText = async (base: string) => (await fetch(`${base}/api/graph`)).text();

  test("cold build writes a private snapshot; restart is a warm hit serving identical bytes", async () => {
    const cold = await start();
    const coldGraph = await graphText(cold.base);
    await waitFor(async () => (await readdir(cacheRoot)).length === 1 && existsSync(join(await snapshotDir(), CACHE_FILES.graph)));
    const coldLog = await cold.stop();
    expect(coldLog).not.toContain("Warm start from cache");

    const snapDir = await snapshotDir();
    expect(snapDir).toBe(dir());
    expect(statSync(snapDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(snapDir, CACHE_FILES.graph)).mode & 0o777).toBe(0o600);

    const warm = await start();
    expect(await graphText(warm.base)).toBe(coldGraph);
    await waitFor(async () => (await warm.output()).includes("Cache revalidated"));
    const warmLog = await warm.stop();
    expect(warmLog).toContain("Warm start from cache: 3 notes");
    expect(warmLog).toContain("vault unchanged");
  });

  test("an mtime change is detected: the stale snapshot is served, then replaced and broadcast", async () => {
    await writeFile(join(vault, "c.md"), "# C\n\nNow links to [[a]].\n");
    const future = new Date(Date.now() + 60_000);
    await utimes(join(vault, "c.md"), future, future);

    const file = join(await snapshotDir(), CACHE_FILES.graph);
    const manifest = () => {
      const snap = existsSync(file) ? decodeSnapshot(new Uint8Array(readFileSync(file))) : null;
      return snap?.header.key.manifestHash ?? null;
    };
    const stale = manifest();
    const run = await start();
    // Revalidation rebuilds in the background and swaps the graph in.
    await waitFor(async () => (await graphText(run.base)).includes('"source":"c","target":"a"') ||
      (await graphText(run.base)).includes('"source":"a","target":"c"'));
    // The rebuilt snapshot is written after the swap; stopping sooner would lose it.
    await waitFor(() => manifest() !== null && manifest() !== stale);
    const log = await run.stop();
    expect(log).toContain("Warm start from cache");
    expect(log).toContain("rebuilding");

    // The rebuilt snapshot is the new warm hit.
    const again = await start();
    await waitFor(async () => (await again.output()).includes("Cache revalidated"));
    expect(await again.stop()).toContain("vault unchanged");
  });

  test("a corrupt snapshot is ignored (cold build) and rewritten", async () => {
    const snapDir = await snapshotDir();
    await writeFile(join(snapDir, CACHE_FILES.graph), Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) & 0xff));
    const run = await start();
    const graph = JSON.parse(await graphText(run.base)) as { nodes: unknown[] };
    expect(graph.nodes.length).toBe(3);
    await waitFor(() => decodeSnapshot(new Uint8Array(readFileSync(join(snapDir, CACHE_FILES.graph)))) !== null);
    const log = await run.stop();
    expect(log).not.toContain("Warm start from cache");

    // Valid container whose header has no key: a miss, not a startup crash.
    const json = new TextEncoder().encode(JSON.stringify({ schema: CACHE_SCHEMA_VERSION, createdAt: 0, sections: {} }));
    const keyless = new Uint8Array(Math.ceil((8 + json.length) / 8) * 8);
    new DataView(keyless.buffer).setUint32(0, 0x31434743, true);
    new DataView(keyless.buffer).setUint32(4, json.length, true);
    keyless.set(json, 8);
    const good = new Uint8Array(readFileSync(join(snapDir, CACHE_FILES.graph)));
    await writeFile(join(snapDir, CACHE_FILES.graph), keyless, { mode: 0o600 });
    const run1 = await start();
    expect((JSON.parse(await graphText(run1.base)) as { nodes: unknown[] }).nodes.length).toBe(3);
    expect(await run1.stop()).not.toContain("Warm start from cache");
    await writeFile(join(snapDir, CACHE_FILES.graph), good, { mode: 0o600 });

    // Truncated snapshot: same recovery.
    const bytes = new Uint8Array(readFileSync(join(snapDir, CACHE_FILES.graph)));
    await writeFile(join(snapDir, CACHE_FILES.graph), bytes.slice(0, Math.floor(bytes.length / 2)));
    const run2 = await start();
    expect((JSON.parse(await graphText(run2.base)) as { nodes: unknown[] }).nodes.length).toBe(3);
    expect(await run2.stop()).not.toContain("Warm start from cache");
    // run2's rewrite is asynchronous and may die with the process; leave a good snapshot.
    await writeFile(join(snapDir, CACHE_FILES.graph), good, { mode: 0o600 });
  });

  /** A decodable graph snapshot, not merely a file: earlier tests corrupt it on purpose. */
  async function ensureSnapshot(): Promise<void> {
    const file = join(dir(), CACHE_FILES.graph);
    const decodes = () => existsSync(file) && decodeSnapshot(new Uint8Array(readFileSync(file))) !== null;
    if (decodes()) return;
    const run = await start();
    await graphText(run.base);
    for (let k = 0; k < 100 && !decodes(); k++) await Bun.sleep(50);
    await run.stop();
    expect(decodes()).toBe(true);
  }

  test("warm start with a stale bundle stamp: the very first 200 for / is the full page and /dist/app.js is complete", async () => {
    // Make sure a snapshot exists, then force the warm server to rebuild the bundle.
    await ensureSnapshot();
    await rm(join(APP_ROOT, "public", "dist", ".source-hash"), { force: true });
    const p = ++port;
    const proc = Bun.spawn(["bun", join(APP_ROOT, "serve.ts"), vault], {
      env: { ...process.env, PORT: String(p), LATTICE_CACHE_DIR: cacheRoot, LATTICE_NO_CACHE: "" },
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    try {
      const base = `http://127.0.0.1:${p}`;
      const deadline = Date.now() + 20_000;
      let first: { status: number; body: string } | null = null;
      while (!first) {
        try {
          const response = await fetch(`${base}/`);
          first = { status: response.status, body: await response.text() };
        } catch {
          if (Date.now() > deadline) throw new Error("server did not start");
          await Bun.sleep(2);
        }
      }
      expect(first.status).toBe(200);
      expect(first.body).toContain("<!DOCTYPE html>");
      const js = await fetch(`${base}/dist/app.js`).then((r) => r.text());
      expect(js.length).toBeGreaterThan(1000);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  test("a snapshot with an out-of-bounds edge index is not served: the server cold-builds instead", async () => {
    await ensureSnapshot();
    const file = join(dir(), CACHE_FILES.graph);
    const snap = decodeSnapshot(new Uint8Array(readFileSync(file)))!;
    const sections: Record<string, Uint8Array> = {};
    for (const name of Object.keys(snap.header.sections)) sections[name] = snap.section(name)!.slice();
    new DataView(sections["edges.src"]!.buffer).setInt32(0, 99999, true);
    expect(await writeSnapshotFile(file, snap.header.key, sections)).toBeNull();
    const run = await start();
    const response = await fetch(`${run.base}/api/graph`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { nodes: unknown[] }).nodes.length).toBe(3);
    expect(await run.stop()).not.toContain("Warm start from cache");
  });

  test("LATTICE_NO_CACHE=1 neither reads nor writes the cache", async () => {
    await rm(cacheRoot, { recursive: true, force: true });
    const run = await start({ LATTICE_NO_CACHE: "1" });
    await graphText(run.base);
    await fetch(`${run.base}/api/graph-columnar`).then((r) => r.arrayBuffer());
    await Bun.sleep(300);
    const log = await run.stop();
    expect(log).not.toContain("Warm start from cache");
    expect(existsSync(cacheRoot)).toBe(false);
  });

  test("manifest hash changes with size or mtime and ignores non-markdown files", async () => {
    const h1 = await computeManifestHash(vault);
    await writeFile(join(vault, "image.png"), "not markdown");
    expect((await computeManifestHash(vault)).hash).toBe(h1.hash);
    const later = new Date(Date.now() + 120_000);
    await utimes(join(vault, "a.md"), later, later);
    expect((await computeManifestHash(vault)).hash).not.toBe(h1.hash);
    expect(h1.files).toBe(3);
  });
});
