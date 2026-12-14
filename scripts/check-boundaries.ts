#!/usr/bin/env bun
/**
 * check-boundaries.ts — enforce import boundaries between Lattice app layers.
 *
 * Specifiers come from Bun.Transpiler (static imports, re-exports, require() and dynamic
 * import(); type-only imports are ignored) plus every `new Worker(new URL("…",
 * import.meta.url))`, so a module spawned as a worker counts as imported.
 *
 * Rules:
 * - src/core/** is pure: no Node built-in module (bare or node:), nothing from
 *   src/frontend/** and not serve.ts. parser.ts and cache.ts, the two disk modules, may
 *   use fs, fs/promises, os and path and nothing else from Node.
 * - src/frontend/** runs in the browser: no Node built-in, no bun / bun:*, no serve.ts.
 * - src/shared/** is imported by both sides: it must satisfy both rule sets.
 * - serve.ts never imports or spawns src/frontend/**; the browser bundle is built from it
 *   by path, not loaded into the server.
 *
 * Usage: bun scripts/check-boundaries.ts [appRoot]   (exit 1 on any violation)
 */
import { builtinModules } from "module";
import { dirname, join, relative, resolve } from "path";

export interface Violation {
  file: string;
  line: number;
  specifier: string;
  rule: string;
  fix: string;
}

const NODE_BUILTINS = new Set([...builtinModules, "process", "module"].flatMap((name) => [name, `node:${name}`]));
const NODE_FS = /^(?:node:)?(?:fs|fs\/promises|os|path|path\/posix|path\/win32)$/;
const BUN = /^bun(?::.*)?$/;
const DISK_MODULES = new Set(["parser.ts", "cache.ts"]);
const WORKER_URL = /new\s+Worker\(\s*new\s+URL\(\s*(["'`])([^"'`]+)\1\s*,\s*import\.meta\.url/g;

function isBuiltin(specifier: string): boolean {
  return NODE_BUILTINS.has(specifier) || NODE_BUILTINS.has(specifier.split("/")[0]!) || specifier.startsWith("node:");
}

interface Rule {
  name: string;
  fix: string;
  /** Files the rule scans, relative to the app root. */
  glob: string;
  banned: (specifier: string, resolved: string | null, file: string) => boolean;
}

function inside(resolved: string | null, dir: string): boolean {
  return resolved !== null && (resolved === dir || resolved.startsWith(`${dir}/`));
}

function rules(appRoot: string): Rule[] {
  const frontend = join(appRoot, "src", "frontend");
  const isServe = (r: string | null) => r !== null && r.replace(/\.ts$/, "") === join(appRoot, "serve");
  const pureCore = (s: string, r: string | null, file: string) =>
    (isBuiltin(s) && !(DISK_MODULES.has(file.split("/").pop()!) && file.includes("/src/core/") && NODE_FS.test(s))) ||
    inside(r, frontend) ||
    isServe(r);
  const browser = (s: string, r: string | null) => isBuiltin(s) || BUN.test(s) || isServe(r);
  return [
    {
      name: "core is pure",
      fix: "move disk or OS access into parser.ts/cache.ts (fs, os and path only) or serve.ts, and keep src/frontend out of core",
      glob: "src/core/**/*.ts",
      banned: pureCore,
    },
    {
      name: "frontend is browser-only",
      fix: "fetch the data from serve.ts over a ROUTES endpoint instead of importing Node, Bun or the server",
      glob: "src/frontend/**/*.ts",
      banned: browser,
    },
    {
      name: "shared is pure and browser-safe",
      fix: "keep src/shared free of Node, Bun, frontend and server imports; it is loaded on both sides",
      glob: "src/shared/**/*.ts",
      banned: (s, r, f) => pureCore(s, r, f) || browser(s, r),
    },
    {
      name: "serve.ts never loads frontend code",
      fix: "move server-side code (workers included) to src/core; the browser bundle is built from src/frontend by path",
      glob: "serve.ts",
      banned: (_s, r) => inside(r, frontend),
    },
  ];
}

/** Every module specifier in `source` with its 1-based line. */
export function specifiers(raw: string, transpiler = new Bun.Transpiler({ loader: "ts" })): Array<{ specifier: string; line: number }> {
  // The transpiler rejects a shebang; blank it so line numbers stay put.
  const source = raw.replace(/^#!.*/, (line) => " ".repeat(line.length));
  const lineOf = (index: number) => (index < 0 ? 0 : source.slice(0, index).split("\n").length);
  const found = transpiler.scanImports(source).map(({ path }) => {
    const at = Math.max(source.indexOf(`"${path}"`), source.indexOf(`'${path}'`));
    return { specifier: path, line: lineOf(at) };
  });
  for (const match of source.matchAll(WORKER_URL)) found.push({ specifier: match[2]!, line: lineOf(match.index!) });
  return found;
}

export async function checkBoundaries(appRoot: string): Promise<{ violations: Violation[]; scanned: number }> {
  const root = resolve(appRoot);
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const violations: Violation[] = [];
  let scanned = 0;
  for (const rule of rules(root)) {
    for await (const rel of new Bun.Glob(rule.glob).scan({ cwd: root, onlyFiles: true })) {
      const file = join(root, rel);
      scanned++;
      const source = await Bun.file(file).text();
      for (const { specifier, line } of specifiers(source, transpiler)) {
        const resolved = specifier.startsWith(".") ? resolve(dirname(file), specifier) : null;
        if (rule.banned(specifier, resolved, file)) {
          violations.push({ file: relative(root, file), line, specifier, rule: rule.name, fix: rule.fix });
        }
      }
    }
  }
  return { violations, scanned };
}

if (import.meta.main) {
  const appRoot = process.argv[2] ?? join(import.meta.dir, "..", "apps", "lattice");
  const { violations, scanned } = await checkBoundaries(appRoot);
  if (scanned === 0) {
    console.error(`check-boundaries: no source files found under ${appRoot}`);
    process.exit(1);
  }
  for (const v of violations) console.error(`${v.file}:${v.line}: imports "${v.specifier}" (${v.rule}). Fix: ${v.fix}.`);
  if (violations.length > 0) {
    console.error(`check-boundaries: ${violations.length} violation(s) in ${scanned} files`);
    process.exit(1);
  }
  console.log(`check-boundaries: ${scanned} files OK`);
}
