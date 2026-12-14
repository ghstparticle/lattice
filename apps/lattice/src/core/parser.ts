import { realpathSync } from "fs";
import { lstat, open } from "fs/promises";
import { join, sep } from "path";
import { extractWikilinks, stripFrontmatter } from "../shared/wire";
import type { VaultNote } from "./types";

/** Largest prefix of a note that is ever read (startup parse and /api/note). */
export const MAX_NOTE_BYTES = 2 * 1024 * 1024;
/** A NUL byte in this many leading bytes marks a file as binary. */
const BINARY_SNIFF_BYTES = 8 * 1024;

export interface NotePrefix {
  bytes: Uint8Array<ArrayBuffer>;
  truncated: boolean;
  mtimeMs: number;
}

/** Read at most `MAX_NOTE_BYTES` from a path already checked by `resolveContainedPath`. */
export async function readNotePrefix(containedPath: string, maxBytes = MAX_NOTE_BYTES): Promise<NotePrefix> {
  const handle = await open(containedPath, "r");
  try {
    const info = await handle.stat();
    // A FIFO, device or directory swapped in after the containment check is not a note.
    if (!info.isFile()) throw new Error("not a regular file");
    const length = Math.min(info.size, maxBytes);
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(bytes, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const truncated = info.size > offset;
    const read = offset === length ? bytes : bytes.subarray(0, offset);
    return {
      bytes: truncated ? trimToUtf8Boundary(read) : read,
      truncated,
      mtimeMs: info.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

/** Drop a trailing UTF-8 sequence that a byte cap cut in half. */
export function trimToUtf8Boundary(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  let i = bytes.length - 1;
  let continuation = 0;
  while (i >= 0 && continuation < 3 && (bytes[i]! & 0xc0) === 0x80) { i--; continuation++; }
  if (i < 0) return bytes;
  const lead = bytes[i]!;
  const need = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : 0;
  return need > continuation ? bytes.subarray(0, i) : bytes;
}

export function looksBinary(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return true;
  return false;
}

/**
 * Resolve a vault-relative path and confirm its realpath stays strictly inside
 * the real vault root. Returns null for symlinks escaping the vault or missing files.
 */
export function resolveContainedPath(realVaultRoot: string, relPath: string): string | null {
  const rootPrefix = realVaultRoot.endsWith(sep) ? realVaultRoot : `${realVaultRoot}${sep}`;
  try {
    const realTarget = realpathSync(join(realVaultRoot, relPath));
    if (realTarget === realVaultRoot || !realTarget.startsWith(rootPrefix)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function coerceTitle(value: unknown, fallback: string): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || fallback;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function parseTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "string" || typeof value === "number") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * JavaScript `\s`: the exact set `String.prototype.split(/\s+/)` splits on.
 * ASCII whitespace plus U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F,
 * U+3000 and U+FEFF.
 */
function isJsWhitespace(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 ||
    c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}

/**
 * Exactly `text.split(/\s+/).length` without allocating the token array: one plus the
 * number of maximal whitespace runs. Leading or trailing whitespace therefore counts an
 * empty token, as `split` does; that is the established contract (tests/parser.test.ts).
 */
export function countWords(text: string): number {
  let runs = 0;
  let inRun = false;
  for (let i = 0; i < text.length; i++) {
    if (isJsWhitespace(text.charCodeAt(i))) {
      if (!inRun) { runs++; inRun = true; }
    } else {
      inRun = false;
    }
  }
  return runs + 1;
}

/**
 * Syntax Bun.YAML resolves differently from the reference `yaml` package: tags (`!`),
 * anchors and aliases (`&`, `*`; Bun shares aliased nodes by reference with no alias
 * limit, so an alias bomb would expand when serialized, where `yaml` throws), merge keys
 * (`<<`), directives (`%`), flow mappings, explicit keys and values (`?`, `:` as a token
 * of their own) and document markers.
 */
const DIVERGENT_SYNTAX = /(?:^|[\s[{,:?-])[!&*%]|<<|\{|(?:^|[\s[,])[?:](?=\s|$)|^[ \t]*(?:-[ \t]+)*(?:[?:]|\.\.\.|---)/m;
/** A block-mapping key at the start of a line (after indentation and list dashes). */
const KEY_LINE = /^[ \t]*(?:-[ \t]+)*("(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'|[^\s#'"][^\n]*?)[ \t]*:(?=[ \t\r]|$)/gm;
const NULL_KEY = /^(?:~|null|Null|NULL)?$/;

/**
 * True when Bun.YAML is known to give the same result as `yaml` for `source`: none of
 * the divergent syntax above, and no key repeated anywhere (`yaml` rejects duplicate
 * keys, Bun keeps the last; any repeat is sent to `yaml`, even in different mappings),
 * no null keys (`~:` is "" in `yaml`, "null" in Bun) and no escaped quoted keys.
 * Conservative: a false result only costs speed.
 */
export function bunYamlIsExact(source: string): boolean {
  if (DIVERGENT_SYNTAX.test(source)) return false;
  const seen = new Set<string>();
  for (const match of source.matchAll(KEY_LINE)) {
    let key = match[1]!;
    if (key.startsWith('"')) {
      if (key.includes("\\")) return false;
      key = key.slice(1, -1);
    } else if (key.startsWith("'")) {
      key = key.slice(1, -1).replaceAll("''", "'");
    } else if (NULL_KEY.test(key)) {
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

let referenceYaml: ((source: string) => unknown) | null = null;

/** The `yaml` package's parse, loaded on first use (importing it costs ~7 ms at startup). */
function parseReferenceYaml(source: string): unknown {
  referenceYaml ??= (require("yaml") as typeof import("yaml")).parse;
  return referenceYaml(source);
}

/**
 * Parse YAML frontmatter with exactly the semantics of the `yaml` package (the parser
 * every oracle was written against): Bun's native parser when `bunYamlIsExact`, and
 * `yaml` otherwise or when Bun rejects the input. Throws on invalid YAML.
 */
export function parseFrontmatterYaml(source: string): unknown {
  if (!bunYamlIsExact(source)) return parseReferenceYaml(source);
  try {
    return Bun.YAML.parse(source);
  } catch {
    return parseReferenceYaml(source);
  }
}

/** Vaults at least this large are parsed by a pool of Bun Workers. */
export const PARALLEL_PARSE_MIN_FILES = 1000;
const MAX_PARSE_WORKERS = 16;

/** List vault-relative `.md` paths, skipping any path with a dot-prefixed segment. */
export async function listVaultMarkdown(realVaultRoot: string): Promise<string[]> {
  const glob = new Bun.Glob("**/*.md");
  const paths: string[] = [];
  for await (const file of glob.scan({ cwd: realVaultRoot, absolute: false, onlyFiles: true })) {
    // Skip dotfiles and .obsidian
    if (file.split("/").some(part => part.startsWith("."))) continue;
    paths.push(file);
  }
  return paths;
}

/**
 * Containment check for many files at once. Same guarantee as `resolveContainedPath`
 * (the returned path is the file's realpath and lies strictly inside the real root), but
 * `realpathSync` runs once per directory instead of once per file: a file that `lstat`
 * reports as a regular file (not a symlink) has realpath `realpath(dir)/basename`.
 * Symlinked files still take the full per-file realpath.
 */
export class ContainedPathResolver {
  private readonly rootPrefix: string;
  private readonly dirCache = new Map<string, string | null>();

  constructor(private readonly realVaultRoot: string) {
    this.rootPrefix = realVaultRoot.endsWith(sep) ? realVaultRoot : `${realVaultRoot}${sep}`;
  }

  private realDir(relDir: string): string | null {
    const cached = this.dirCache.get(relDir);
    if (cached !== undefined) return cached;
    let real: string | null = null;
    try {
      const r = relDir ? realpathSync(join(this.realVaultRoot, relDir)) : this.realVaultRoot;
      real = r === this.realVaultRoot || r.startsWith(this.rootPrefix) ? r : null;
    } catch {
      real = null;
    }
    this.dirCache.set(relDir, real);
    return real;
  }

  async resolve(relPath: string): Promise<string | null> {
    const slash = relPath.lastIndexOf("/");
    const relDir = slash >= 0 ? relPath.slice(0, slash) : "";
    const realDir = this.realDir(relDir);
    if (realDir === null) return null;
    let info;
    try {
      info = await lstat(join(this.realVaultRoot, relPath));
    } catch {
      return null;
    }
    if (info.isSymbolicLink()) return resolveContainedPath(this.realVaultRoot, relPath);
    if (!info.isFile()) return null;
    const target = `${realDir}${sep}${slash >= 0 ? relPath.slice(slash + 1) : relPath}`;
    return target.startsWith(this.rootPrefix) ? target : null;
  }
}

/** Parse one note's text. Pure: everything it needs is in the arguments. */
export function parseNoteText(relPath: string, text: string, mtime: number): VaultNote {
  const id = relPath.replace(/\.md$/, "");
  const folder = id.includes("/") ? id.substring(0, id.lastIndexOf("/")) : "";
  const filename = id.includes("/") ? id.substring(id.lastIndexOf("/") + 1) : id;

  let fm: Record<string, unknown> = {};
  let body = text;
  try {
    // Only exact YAML delimiters are accepted; language suffixes stay plain text.
    const split = stripFrontmatter(text);
    if (split.frontmatter !== null) {
      const data: unknown = parseFrontmatterYaml(split.frontmatter);
      if (data !== null && (typeof data !== "object" || Array.isArray(data))) {
        throw new Error("Frontmatter must be a YAML mapping");
      }
      fm = (data as Record<string, unknown> | null) ?? {};
      body = split.body;
    }
  } catch {
    // Malformed frontmatter — treat entire file as body
  }

  // Wikilinks outside code, canonicalized and deduped by target.
  const wikilinks = extractWikilinks(body);

  // Timestamps: `created` falls back to mtime for display, but only explicit
  // frontmatter dates may drive temporal edges (see graph-builder.ts).
  const explicitDate = parseTimestamp(fm.created) ?? parseTimestamp(fm.date);
  const created = explicitDate ?? mtime;

  return {
    id,
    title: coerceTitle(fm.title, filename),
    path: relPath,
    folder,
    frontmatter: fm,
    wikilinks,
    wordCount: countWords(body),
    created,
    hasExplicitDate: explicitDate !== null,
    modified: mtime,
  };
}

/**
 * Read and parse the given vault-relative paths on this thread. Files that escape the
 * vault, vanish, or look binary are skipped. Output order follows `relPaths`.
 */
export async function parseFiles(realVaultRoot: string, relPaths: readonly string[]): Promise<VaultNote[]> {
  const resolver = new ContainedPathResolver(realVaultRoot);
  const decoder = new TextDecoder();
  const notes: VaultNote[] = [];
  const BATCH = 1000;
  for (let i = 0; i < relPaths.length; i += BATCH) {
    const batch = relPaths.slice(i, i + BATCH);
    const results = await Promise.all(
      batch.map(async (relPath) => {
        const containedPath = await resolver.resolve(relPath);
        if (!containedPath) return null;
        try {
          const prefix = await readNotePrefix(containedPath);
          if (looksBinary(prefix.bytes)) return null;
          return { relPath, text: decoder.decode(prefix.bytes), mtime: prefix.mtimeMs };
        } catch {
          return null;
        }
      })
    );
    for (const entry of results) {
      if (entry) notes.push(parseNoteText(entry.relPath, entry.text, entry.mtime));
    }
  }
  return notes;
}

const byNoteId = (a: VaultNote, b: VaultNote): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface ParseVaultOptions {
  /** Worker count; 0 or 1 parses on this thread. Default: all cores, capped at 16. */
  workers?: number;
}

/**
 * Parse every note in the vault. Output is sorted by id, so it is identical whether the
 * files were parsed on this thread or sharded across workers.
 */
export async function parseVault(vaultPath: string, opts: ParseVaultOptions = {}): Promise<VaultNote[]> {
  const realVaultRoot = realpathSync(vaultPath);
  const paths = await listVaultMarkdown(realVaultRoot);
  const workerCount = Math.min(
    opts.workers ?? Math.min(availableParallelism(), MAX_PARSE_WORKERS),
    Math.ceil(paths.length / 250),
  );
  let notes: VaultNote[] | null = null;
  if (paths.length >= PARALLEL_PARSE_MIN_FILES && workerCount > 1) {
    notes = await parseFilesInWorkers(realVaultRoot, paths, workerCount).catch(() => null);
  }
  notes ??= await parseFiles(realVaultRoot, paths);
  // Deterministic order regardless of filesystem scan order or sharding.
  notes.sort(byNoteId);
  return notes;
}

function availableParallelism(): number {
  return typeof navigator !== "undefined" && navigator.hardwareConcurrency > 0 ? navigator.hardwareConcurrency : 1;
}

/** Shard `paths` across `count` workers (contiguous blocks) and concatenate their notes. */
async function parseFilesInWorkers(realVaultRoot: string, paths: readonly string[], count: number): Promise<VaultNote[]> {
  const chunk = Math.ceil(paths.length / count);
  const jobs: Array<Promise<VaultNote[]>> = [];
  for (let w = 0; w < count; w++) {
    const slice = paths.slice(w * chunk, (w + 1) * chunk);
    if (slice.length === 0) break;
    jobs.push(new Promise<VaultNote[]>((resolveJob, rejectJob) => {
      const worker = new Worker(new URL("./parse-worker.ts", import.meta.url).href);
      worker.onmessage = (event: MessageEvent<{ notes?: VaultNote[]; error?: string }>) => {
        worker.terminate();
        if (event.data.notes) resolveJob(event.data.notes);
        else rejectJob(new Error(event.data.error ?? "parse worker failed"));
      };
      worker.onerror = (event) => {
        worker.terminate();
        rejectJob(new Error(event.message));
      };
      worker.postMessage({ realVaultRoot, paths: slice });
    }));
  }
  const parts = await Promise.all(jobs);
  return parts.flat();
}
