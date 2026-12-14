/**
 * cache.ts — persistent warm-start cache for the built graph, its enrichments and the
 * compressed wire bytes.
 *
 * Location: `<root>/<sha256(realVaultRoot)[0:16]>/`. Precedence, highest first:
 *   1. `LATTICE_NO_CACHE=1` disables reads and writes;
 *   2. `LATTICE_CACHE_DIR` as the root;
 *   3. `$XDG_CACHE_HOME/lattice` when XDG_CACHE_HOME is an absolute path;
 *   4. `~/Library/Caches/lattice` on macOS, `~/.cache/lattice` elsewhere.
 * Blank values count as unset. Never inside the vault and never a shared temp directory.
 *
 * Snapshots hold vault metadata (titles, paths, tags, frontmatter, links), so they are
 * private to the user: the per-vault directory is 0700, files are created 0600 (never
 * world-readable, not even briefly), and a reader ignores any file or directory that is
 * a symlink, belongs to another user, or is readable by group or others.
 *
 * Validity key: `(CACHE_SCHEMA_VERSION, realVaultRoot, code hash, manifest hash)`, where
 * the manifest is the sorted list of `[relPath, size, mtimeMs]` for every vault `.md`
 * file the parser would read. The server hydrates from a snapshot whose schema and vault
 * root match, then recomputes the code and manifest hashes in the background and
 * rebuilds when either differs (stale-while-revalidate).
 *
 * File format ("snapshot container"): u32 magic "CGC1", u32 header length H, H bytes of
 * header JSON `{ schema, key, createdAt, sections: { name: [offset, length] } }`, then
 * each section 8-byte aligned so typed-array views need no copy. Files are written to a
 * temp name and renamed, so a reader never sees a partial file; any malformed, truncated
 * or mismatched file reads as a miss.
 *
 * This module does disk I/O (fs/os/path), so it is exempt from the pure-core boundary
 * rule, like parser.ts.
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, type Stats } from "fs";
import { open, stat } from "fs/promises";
import { homedir } from "os";
import { dirname, isAbsolute, join } from "path";
import { ContainedPathResolver, listVaultMarkdown } from "./parser";

/** Bump whenever the snapshot layout or any cached algorithm's output changes. */
export const CACHE_SCHEMA_VERSION = 1;
const MAGIC = 0x31434743; // "CGC1"
const ALIGN = 8;

export interface CacheKey {
  schema: number;
  realVaultRoot: string;
  /** Hash of the server and core source that produced the snapshot. */
  codeHash: string;
  /** Hash of the vault manifest the snapshot was built from. */
  manifestHash: string;
}

export interface SnapshotHeader {
  schema: number;
  key: CacheKey;
  createdAt: number;
  sections: Record<string, [offset: number, length: number]>;
}

export interface Snapshot {
  header: SnapshotHeader;
  /** Section bytes (a view into the file buffer), or null when absent. */
  section(name: string): Uint8Array | null;
  json<T>(name: string): T | null;
  f64(name: string): Float64Array | null;
  f32(name: string): Float32Array | null;
  i32(name: string): Int32Array | null;
}

/** Cache directory for this vault, or null when caching is disabled. */
export function cacheDirFor(realVaultRoot: string, env: Record<string, string | undefined> = process.env): string | null {
  if (env.LATTICE_NO_CACHE === "1") return null;
  const root = nonBlank(env.LATTICE_CACHE_DIR) ?? join(userCacheRoot(env), "lattice");
  const digest = new Bun.CryptoHasher("sha256").update(realVaultRoot).digest("hex").slice(0, 16);
  return join(root, digest);
}

/** The trimmed value, or null when unset or blank. */
function nonBlank(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** The user's own cache directory: XDG_CACHE_HOME, else the platform default under HOME. */
function userCacheRoot(env: Record<string, string | undefined>): string {
  // The XDG Base Directory spec says relative paths are invalid and must be ignored.
  const xdg = nonBlank(env.XDG_CACHE_HOME);
  if (xdg && isAbsolute(xdg)) return xdg;
  const home = nonBlank(env.HOME) ?? homedir();
  return process.platform === "darwin" ? join(home, "Library", "Caches") : join(home, ".cache");
}

/**
 * True when `info` is a real file or directory (not a symlink) owned by this user with no
 * group or other permission bits. Platforms without uids (Windows) skip the owner check.
 */
function isPrivate(info: Stats, kind: "file" | "dir"): boolean {
  if (info.isSymbolicLink() || !(kind === "file" ? info.isFile() : info.isDirectory())) return false;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && info.uid !== uid) return false;
  return (info.mode & 0o077) === 0;
}

/** True when `path` is a real directory (not a symlink) owned by this user. */
function isOwnDir(path: string): boolean {
  const info = lstatSync(path);
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return !info.isSymbolicLink() && info.isDirectory() && (uid === null || info.uid === uid);
}

/**
 * Create the per-vault cache directory (0700) or check an existing one. It and its parent
 * (the cache root) must be real directories owned by this user, so nobody else can swap
 * either for a symlink; loose permission bits on the per-vault directory are tightened.
 */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const path of [dirname(dir), dir]) {
    if (!isOwnDir(path)) throw new Error(`cache directory ${path} is not a directory owned by this user`);
  }
  if ((lstatSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

export function sameKey(a: CacheKey, b: CacheKey): boolean {
  return a.schema === b.schema && a.realVaultRoot === b.realVaultRoot &&
    a.codeHash === b.codeHash && a.manifestHash === b.manifestHash;
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/**
 * SHA-256 over the sorted `[relPath, size, mtimeMs]` list of every vault note. Any add,
 * delete, rename, size or mtime change produces a different hash. Paths go through the
 * same containment check as the parser, so a symlink that leaves the vault is recorded as
 * outside and never stat-ed.
 */
export async function computeManifestHash(realVaultRoot: string): Promise<{ hash: string; files: number }> {
  const paths = (await listVaultMarkdown(realVaultRoot)).sort();
  const resolver = new ContainedPathResolver(realVaultRoot);
  const entries = await Promise.all(paths.map(async (rel) => {
    try {
      const contained = await resolver.resolve(rel);
      if (!contained) return `${rel}\0outside`;
      const info = await stat(contained);
      return `${rel}\0${info.size}\0${info.mtimeMs}`;
    } catch {
      return `${rel}\0missing`;
    }
  }));
  const hasher = new Bun.CryptoHasher("sha256");
  for (const entry of entries) hasher.update(entry).update("\n");
  return { hash: hasher.digest("hex"), files: paths.length };
}

// ---------------------------------------------------------------------------
// Snapshot container
// ---------------------------------------------------------------------------

export type SectionValue = Uint8Array | Int32Array | Float32Array | Float64Array | string;

function sectionBytes(value: SectionValue): Uint8Array {
  if (typeof value === "string") return new TextEncoder().encode(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** Encode a snapshot container in memory. */
export function encodeSnapshot(key: CacheKey, sections: Record<string, SectionValue>, createdAt = Date.now()): Uint8Array {
  const bodies = Object.entries(sections).map(([name, value]) => [name, sectionBytes(value)] as const);
  // Header size depends on offsets, which depend on header size: fix the point by
  // reserving room (offsets are at most 16 digits each).
  const draft: SnapshotHeader = { schema: CACHE_SCHEMA_VERSION, key, createdAt, sections: {} };
  for (const [name, bytes] of bodies) draft.sections[name] = [1e15, bytes.length];
  // Everything is measured in UTF-8 bytes: the real header is never longer than the
  // draft, and the slack is filled with ASCII spaces (one byte each).
  const reserve = new TextEncoder().encode(JSON.stringify(draft)).length + 16;
  let offset = align(8 + reserve);
  const header: SnapshotHeader = { ...draft, sections: {} };
  for (const [name, bytes] of bodies) {
    header.sections[name] = [offset, bytes.length];
    offset = align(offset + bytes.length);
  }
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.length > reserve) throw new Error("snapshot header exceeds its reserved size");
  const headerBytes = new Uint8Array(reserve).fill(0x20);
  headerBytes.set(json);
  const out = new Uint8Array(offset);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, headerBytes.length, true);
  out.set(headerBytes, 8);
  for (const [name, bytes] of bodies) out.set(bytes, header.sections[name]![0]);
  return out;
}

function align(n: number): number {
  return Math.ceil(n / ALIGN) * ALIGN;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCacheKey(value: unknown): value is CacheKey {
  return isRecord(value) && Number.isInteger(value.schema) && typeof value.realVaultRoot === "string" &&
    typeof value.codeHash === "string" && typeof value.manifestHash === "string";
}

/** Runtime check of a decoded header: current schema, a complete key, integer section spans. */
function isSnapshotHeader(value: unknown): value is SnapshotHeader {
  if (!isRecord(value) || value.schema !== CACHE_SCHEMA_VERSION || !isCacheKey(value.key) ||
    value.key.schema !== CACHE_SCHEMA_VERSION || typeof value.createdAt !== "number" ||
    !Number.isFinite(value.createdAt) || !isRecord(value.sections)) return false;
  return Object.values(value.sections).every((entry) => Array.isArray(entry) && entry.length === 2 &&
    Number.isInteger(entry[0]) && Number.isInteger(entry[1]));
}

/** Parse a snapshot container; null when it is not a well-formed, current-schema snapshot. */
export function decodeSnapshot(bytes: Uint8Array): Snapshot | null {
  try {
    if (bytes.byteLength < 8 || bytes.byteOffset % ALIGN !== 0) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, true) !== MAGIC) return null;
    const headerLength = view.getUint32(4, true);
    if (8 + headerLength > bytes.byteLength) return null;
    const header: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
    if (!isSnapshotHeader(header)) return null;
    for (const [offset, length] of Object.values(header.sections)) {
      if (offset < 8 + headerLength ||
        offset % ALIGN !== 0 || length < 0 || offset + length > bytes.byteLength) return null;
    }
    const section = (name: string): Uint8Array | null => {
      const entry = header.sections[name];
      return entry ? bytes.subarray(entry[0], entry[0] + entry[1]) : null;
    };
    const typed = <T>(name: string, Ctor: { new(buffer: ArrayBufferLike, offset: number, length: number): T; BYTES_PER_ELEMENT: number }): T | null => {
      const raw = section(name);
      if (!raw || raw.byteLength % Ctor.BYTES_PER_ELEMENT !== 0) return null;
      return new Ctor(raw.buffer, raw.byteOffset, raw.byteLength / Ctor.BYTES_PER_ELEMENT);
    };
    return {
      header,
      section,
      json: <T>(name: string): T | null => {
        const raw = section(name);
        return raw ? (JSON.parse(new TextDecoder().decode(raw)) as T) : null;
      },
      f64: (name) => typed(name, Float64Array),
      f32: (name) => typed(name, Float32Array),
      i32: (name) => typed(name, Int32Array),
    };
  } catch {
    return null;
  }
}

/**
 * Read and decode a snapshot file; any error (missing, truncated, corrupt) is a miss, and
 * so is a file or directory that is not private to this user.
 */
export function readSnapshotFile(path: string): Snapshot | null {
  try {
    if (!isPrivate(lstatSync(dirname(path)), "dir") || !isPrivate(lstatSync(path), "file")) return null;
    // mmap: no copy, pages load on first touch. Files are only ever replaced by rename,
    // never rewritten in place, so a mapping stays valid.
    const bytes = typeof Bun.mmap === "function" ? Bun.mmap(path) : new Uint8Array(readFileSync(path));
    return decodeSnapshot(bytes);
  } catch {
    return null;
  }
}

let tmpCounter = 0;

/**
 * Atomically write a snapshot file: create a unique temp name exclusively with mode 0600
 * (so its bytes are never readable by anyone else, and an existing file or symlink at
 * that name fails the write), then rename over `path`. Concurrent writers each rename a
 * complete file; the last rename wins. Errors are returned, never thrown.
 */
export async function writeSnapshotFile(path: string, key: CacheKey, sections: Record<string, SectionValue>): Promise<Error | null> {
  const tmp = `${path}.${process.pid}.${++tmpCounter}.tmp`;
  let created = false;
  try {
    ensurePrivateDir(dirname(path));
    const bytes = encodeSnapshot(key, sections);
    const handle = await open(tmp, "wx", 0o600);
    created = true;
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    chmodSync(tmp, 0o600); // the umask can only have removed bits; make it exact
    renameSync(tmp, path);
    return null;
  } catch (error) {
    if (created) try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** File names inside a vault's cache directory. */
export const CACHE_FILES = {
  graph: "graph.snapshot",
  extended: "extended.snapshot",
  layout: "layout.snapshot",
} as const;
