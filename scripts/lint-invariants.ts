#!/usr/bin/env bun
/**
 * lint-invariants.ts — enforce the convention-only security and architecture rules that
 * typecheck and check-boundaries cannot see.
 *
 * The repo's TypeScript (7, the native compiler) ships no JS AST API, so each file is
 * first masked: comments become spaces (line breaks kept), which leaves code and string
 * contents at their original line and column. Rules then match the masked text. Template
 * literals are walked with brace matching, so `${…}` interpolations are found exactly.
 *
 * Rules (each message names the fix):
 * - no-direct-bun-yaml: Bun.YAML.parse only inside src/core/parser.ts.
 * - no-external-frontend-url: no http(s):// or protocol-relative URL in src/frontend
 *   .ts/.html/.css.
 * - no-raw-api-string: frontend code names endpoints through ROUTES / FAST_ROUTES.
 * - no-unvalidated-json-cast: no `.json() as T` in frontend code; use fetchValidated.
 * - no-unsafe-innerhtml: every value assigned to innerHTML/outerHTML or passed to
 *   insertAdjacentHTML is built only from literals and calls to escaping or markup helpers.
 *   The value is followed through `+`, `||`/`??`, ternaries, `[…].join("")`,
 *   `.map(…).join("")` and same-file variables (declarations, `=` and `+=`); anything it
 *   cannot follow (an unknown call, a parameter) counts as unsafe. Existing sites are
 *   held by a per-file ratchet (scripts/lint-invariants.baseline.json) that must match
 *   exactly: more sites fail, and fewer fail until the baseline is lowered.
 * - no-as-any-src: no `as any` in src/.
 *
 * Usage: bun scripts/lint-invariants.ts [appRoot] [--update-baseline] [--baseline <file>]
 */
import { join, relative, resolve } from "path";

export interface LintViolation {
  rule: string;
  file: string;
  line: number;
  message: string;
}

/** Interpolations that are safe in HTML: escapers, number formatters and markup builders. */
export const SAFE_HTML_HELPERS = ["esc", "escapeHtml", "num", "cut", "svg", "path", "dot", "bloom", "pulse", "plural", "this.foot", "this.picker", "icon"];

const BASELINE = join(import.meta.dir, "lint-invariants.baseline.json");
/** Hosts that appear in code but are never fetched. */
const URL_ALLOW = [/^http:\/\/127\.0\.0\.1\//];

/**
 * Replace comments with spaces, keeping newlines. Strings, template literals and regex
 * literals are kept verbatim. `kind` picks the comment syntax.
 */
export function maskComments(source: string, kind: "ts" | "css" | "html"): string {
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  if (kind === "html") {
    for (const match of source.matchAll(/<!--[\s\S]*?-->/g)) blank(match.index!, match.index! + match[0].length);
    return out.join("");
  }
  let i = 0;
  let quote: string | null = null;
  const templateDepth: number[] = [];
  let braces = 0;
  while (i < source.length) {
    const c = source[i]!;
    const next = source[i + 1];
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (quote === "`" && c === "$" && next === "{") {
        templateDepth.push(braces);
        quote = null;
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (kind === "ts" && c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") braces++;
    else if (c === "}") {
      if (templateDepth.length && templateDepth[templateDepth.length - 1] === braces) {
        templateDepth.pop();
        quote = "`";
      } else braces--;
    }
    i++;
  }
  return out.join("");
}

/** Index just past the string literal opening at `start` (a quote); backslash escapes are honored. */
function skipString(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\") i += 2;
    else if (c === quote || c === "\n") return i + 1;
    else i++;
  }
  return text.length;
}

/** The `${…}` expressions of the template literal opening at `start` (a backtick). */
export function interpolations(text: string, start: number): { expressions: string[]; end: number } {
  const expressions: string[] = [];
  let i = start + 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === "`") return { expressions, end: i + 1 };
    if (c === "$" && text[i + 1] === "{") {
      const from = i + 2;
      let depth = 1;
      i = from;
      while (i < text.length && depth > 0) {
        const d = text[i]!;
        if (d === "`") {
          i = interpolations(text, i).end;
          continue;
        }
        if (d === '"' || d === "'") {
          i = skipString(text, i);
          continue;
        }
        if (d === "{") depth++;
        else if (d === "}") depth--;
        i++;
      }
      expressions.push(text.slice(from, i - 1).trim());
      continue;
    }
    i++;
  }
  return { expressions, end: text.length };
}

const LITERAL = String.raw`(?:"[^"<>]*"|'[^'<>]*'|-?\d+(?:\.\d+)?)`;
/** Expressions that can only yield a literal or a number: no markup can come from data. */
const INERT = [
  new RegExp(String.raw`^${LITERAL}$`),
  // cond ? "a" : "b"
  new RegExp(String.raw`^[^?"'${"`"}]+\?\s*${LITERAL}\s*:\s*${LITERAL}$`),
  // count.toLocaleString(), list.length, list.length + 1, list.indexOf(x), (a / b).toFixed(2)
  /^[\w.$]+\.(?:toLocaleString|toFixed)\([^()]*\)$/,
  /^[\w.$]+\.length(?:\s*[-+]\s*\d+)?$/,
  /^[\w.$]+\.(?:indexOf|lastIndexOf)\([^()]*\)$/,
  /^\([^`"']*\)\.toFixed\(\d*\)$/,
];
/** Calls that can only return a number. */
const NUMERIC_CALLS = ["Math.max", "Math.min", "Math.round", "Math.floor", "Math.ceil", "Math.abs"];

/** True when the whole expression is one call to a safe helper, or can only yield a literal or number. */
export function isSafeInterpolation(expression: string): boolean {
  if (INERT.some((pattern) => pattern.test(expression))) return true;
  for (const helper of [...SAFE_HTML_HELPERS, ...NUMERIC_CALLS]) {
    if (!expression.startsWith(`${helper}(`)) continue;
    let depth = 0;
    for (let k = helper.length; k < expression.length; k++) {
      if (expression[k] === "(") depth++;
      else if (expression[k] === ")" && --depth === 0) return k === expression.length - 1;
    }
  }
  return false;
}

/**
 * Call `visit` for each index of `text` outside strings, templates and brackets. Returning
 * true from `visit` stops the walk.
 */
function walkTopLevel(text: string, visit: (index: number) => boolean | void): void {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "`") { i = interpolations(text, i).end; continue; }
    if (c === '"' || c === "'") { i = skipString(text, i); continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && visit(i)) return;
    i++;
  }
}

/**
 * The expression starting at `start`: up to a top-level `;` or `,`, a closing bracket it did
 * not open, or a line end where neither side continues the expression.
 */
function expressionAt(text: string, start: number): { expression: string; end: number } {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "`") { i = interpolations(text, i).end; continue; }
    if (c === '"' || c === "'") { i = skipString(text, i); continue; }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && (c === ";" || c === ",")) break;
    else if (depth === 0 && c === "\n") {
      const before = text.slice(start, i).trimEnd();
      const after = text.slice(i + 1).trimStart();
      if (!/[-+*/?:=|&]$/.test(before) && !/^[-+*/?:.|&]/.test(after)) break;
    }
    i++;
  }
  return { expression: text.slice(start, i).trim(), end: i };
}

/** Split `text` at each top-level occurrence of `separator`. */
function splitTopLevel(text: string, separator: "+" | "||" | "??" | ","): string[] {
  const parts: string[] = [];
  let from = 0;
  walkTopLevel(text, (i) => {
    if (!text.startsWith(separator, i) || i < from) return;
    if (separator === "+" && (text[i + 1] === "+" || text[i + 1] === "=" || text[i - 1] === "+")) return;
    parts.push(text.slice(from, i));
    from = i + separator.length;
  });
  parts.push(text.slice(from));
  return parts.map((part) => part.trim());
}

/** `[whenTrue, whenFalse]` when `text` is a top-level ternary, else null. */
function ternaryBranches(text: string): [string, string] | null {
  let question = -1;
  let colon = -1;
  let nested = 0;
  walkTopLevel(text, (i) => {
    const c = text[i];
    if (c === "?" && text[i + 1] !== "." && text[i + 1] !== "?" && text[i - 1] !== "?") {
      if (question < 0) question = i;
      else nested++;
    } else if (c === ":" && question >= 0) {
      if (nested === 0) colon = i;
      else nested--;
    }
    return colon >= 0;
  });
  return question >= 0 && colon > question ? [text.slice(question + 1, colon), text.slice(colon + 1)] : null;
}

/** `text` without parentheses that wrap all of it. */
function unwrapParens(text: string): string {
  while (text.startsWith("(") && text.endsWith(")")) {
    let closesAtEnd = false;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")" && --depth === 0) { closesAtEnd = i === text.length - 1; break; }
    }
    if (!closesAtEnd) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with string contents and template text blanked (interpolations kept), same length. */
function codeOnly(text: string): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const walk = (from: number, to: number) => {
    let i = from;
    while (i < to) {
      const c = text[i]!;
      if (c === '"' || c === "'") {
        const end = skipString(text, i);
        blank(i + 1, end - 1);
        i = end;
      } else if (c === "`") {
        const end = interpolations(text, i).end;
        // Blank the literal text between interpolations; walk each interpolation as code.
        let k = i + 1;
        while (k < end - 1) {
          if (text[k] === "\\") { blank(k, k + 2); k += 2; continue; }
          if (text[k] === "$" && text[k + 1] === "{") {
            const close = expressionAt(text, k + 2).end;
            walk(k + 2, close);
            k = close + 1;
            continue;
          }
          blank(k, k + 1);
          k++;
        }
        i = end;
      } else i++;
    }
  };
  walk(0, text.length);
  return out.join("");
}

/** A function body and its parameter names: where a variable may be bound. */
interface Scope {
  body: string;
  params: string[];
}

/** Every identifier in a parameter list (destructured ones too; over-inclusion is the safe side). */
function paramNames(list: string): string[] {
  return splitTopLevel(list, ",").flatMap((param) => {
    const head = param.replace(/^\.\.\./, "").split(/[:=]/)[0]!.trim();
    return /^[{[]/.test(param.trim()) ? [...param.matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]) : head ? [head] : [];
  });
}

/** Index of the `}` closing the `{` at `open`. */
function closingBrace(text: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "`") { i = interpolations(text, i).end; continue; }
    if (c === '"' || c === "'") { i = skipString(text, i); continue; }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
    i++;
  }
  return text.length;
}

const CONTROL = new Set(["if", "for", "while", "switch", "catch", "with"]);

/** Functions enclosing `index`, innermost first, then the whole module. */
function enclosingScopes(text: string, index: number): Scope[] {
  const blocks: Array<{ open: number; params: string[] | null }> = [];
  const parens: number[] = [];
  let lastParen: { start: number; end: number } | null = null;
  let i = 0;
  while (i < index) {
    const c = text[i]!;
    if (c === "`") { i = interpolations(text, i).end; continue; }
    if (c === '"' || c === "'") { i = skipString(text, i); continue; }
    if (c === "(") parens.push(i);
    else if (c === ")") lastParen = { start: parens.pop() ?? i, end: i };
    else if (c === "{") {
      const head = text.slice(Math.max(0, i - 200), i).trimEnd();
      let params: string[] | null = null;
      if (head.endsWith("=>")) {
        const arrowHead = head.slice(0, -2).trimEnd();
        const afterParen = lastParen ? text.slice(lastParen.end + 1, i) : "";
        if (lastParen && /^\s*(?::[^=]+)?=>\s*$/.test(afterParen)) params = paramNames(text.slice(lastParen.start + 1, lastParen.end));
        else params = [/([A-Za-z_$][\w$]*)$/.exec(arrowHead)?.[1] ?? ""].filter(Boolean);
      } else if (lastParen && /^\s*(?::[^{};=]+)?\s*$/.test(text.slice(lastParen.end + 1, i))) {
        const keyword = /([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(Math.max(0, lastParen.start - 40), lastParen.start))?.[1];
        if (!keyword || !CONTROL.has(keyword)) params = paramNames(text.slice(lastParen.start + 1, lastParen.end));
      }
      blocks.push({ open: i, params });
    } else if (c === "}") blocks.pop();
    i++;
  }
  const scopes = blocks
    .filter((block) => block.params !== null)
    .reverse()
    .map((block) => ({ body: text.slice(block.open + 1, closingBrace(text, block.open)), params: block.params! }));
  return [...scopes, { body: text, params: [] }];
}

/**
 * The parts of an HTML-sink value that are not provably safe, as source snippets.
 * Variables resolve in the innermost enclosing scope that binds them: a parameter or a
 * `for … of/in` binding is unknown (unsafe); otherwise every `=`/`+=` to it in that scope
 * is followed. `seen` stops cycles between variables.
 */
function unsafeHtmlParts(value: string, scopes: Scope[], seen: Set<string>): string[] {
  const text = unwrapParens(value.trim());
  if (!text) return [];
  const branches = ternaryBranches(text);
  if (branches) return branches.flatMap((branch) => unsafeHtmlParts(branch, scopes, seen));
  for (const separator of ["||", "??", "+"] as const) {
    const parts = splitTopLevel(text, separator);
    if (parts.length > 1) return parts.flatMap((part) => unsafeHtmlParts(part, scopes, seen));
  }
  if ((text[0] === '"' || text[0] === "'") && skipString(text, 0) === text.length) return [];
  if (text[0] === "`" && interpolations(text, 0).end === text.length) {
    return interpolations(text, 0).expressions.flatMap((expression) => unsafeHtmlParts(expression, scopes, seen));
  }
  if (isSafeInterpolation(text)) return [];
  // A top-level comparison can only yield a boolean.
  let comparison = false;
  walkTopLevel(text, (i) => (comparison = /^(?:===|!==|<=|>=| < | > )/.test(text.slice(i, i + 3))));
  if (comparison) return [];
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    if (seen.has(text)) return [];
    seen.add(text);
    const name = escapeRegExp(text);
    // Declarations (`const x = …`, `let x: T = …`), reassignments and `+=` appends.
    const assignment = new RegExp(String.raw`(?<![\w$.])${name}(?:\s*:\s*[^=;\n]+)?\s*\+?=(?![=>])`, "g");
    const loopBinding = new RegExp(String.raw`\b(?:const|let|var)\s+${name}\s+(?:of|in)\b`);
    const destructured = new RegExp(String.raw`\b(?:const|let|var)\s*[[{][^=;]*(?<![\w$])${name}(?![\w$])[^=;]*[\]}]\s*=`);
    for (const scope of scopes) {
      const code = codeOnly(scope.body);
      if (scope.params.includes(text) || loopBinding.test(code) || destructured.test(code)) return [text];
      const sources = [...code.matchAll(assignment)].map((m) => expressionAt(scope.body, m.index! + m[0].length).expression);
      if (sources.length) return sources.flatMap((source) => unsafeHtmlParts(source, scopes, seen));
    }
    return [text];
  }
  const joined = /^([\s\S]*)\.join\(\s*(?:""|'')\s*\)$/.exec(text)?.[1]?.trim();
  if (joined?.startsWith("[") && joined.endsWith("]")) {
    return splitTopLevel(joined.slice(1, -1), ",").flatMap((item) => unsafeHtmlParts(item, scopes, seen));
  }
  const callback = joined === undefined ? undefined : /\.map\(([\s\S]*)\)$/.exec(joined)?.[1];
  const arrow = callback?.indexOf("=>") ?? -1;
  if (callback !== undefined && arrow >= 0) {
    const head = callback.slice(0, arrow).trim();
    const params = paramNames(head.startsWith("(") ? head.slice(1, head.lastIndexOf(")")) : head);
    const body = callback.slice(arrow + 2).trim();
    if (!body.startsWith("{")) return unsafeHtmlParts(body, [{ body: "", params }, ...scopes], seen);
    const inner = [{ body, params }, ...scopes];
    return [...body.matchAll(/\breturn\b/g)].flatMap((m) => unsafeHtmlParts(expressionAt(body, m.index! + 6).expression, inner, seen));
  }
  return [text];
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

export function lintSource(file: string, source: string): LintViolation[] {
  const kind = file.endsWith(".css") ? "css" : file.endsWith(".html") ? "html" : "ts";
  const text = maskComments(source, kind);
  const violations: LintViolation[] = [];
  const add = (rule: string, index: number, message: string) => violations.push({ rule, file, line: lineAt(text, index), message });
  const frontend = file.startsWith("src/frontend/");
  const ts = kind === "ts";

  if (ts && file !== "src/core/parser.ts") {
    for (const m of text.matchAll(/\bBun\.YAML\.parse\b/g)) {
      add("no-direct-bun-yaml", m.index!, "Use parseFrontmatterYaml() from src/core/parser.ts; direct Bun.YAML.parse allows alias bombs and diverges on duplicate keys.");
    }
  }
  if (frontend) {
    for (const m of text.matchAll(/\bhttps?:\/\/[^\s"'`)<>]+|(?<=["'`(=]\s*)\/\/[a-z0-9-]+\.[a-z]/gi)) {
      if (URL_ALLOW.some((allow) => allow.test(m[0]))) continue;
      add("no-external-frontend-url", m.index!, `Lattice makes zero third-party network requests; self-host the asset or remove "${m[0]}".`);
    }
  }
  if (frontend && ts) {
    for (const m of text.matchAll(/["'`]\/api\//g)) {
      add("no-raw-api-string", m.index!, "Name the endpoint with ROUTES or FAST_ROUTES from src/shared/wire.ts.");
    }
    for (const m of text.matchAll(/\.json\(\)\)?\s*as\s+(?!unknown\b)/g)) {
      add("no-unvalidated-json-cast", m.index!, "Parse with fetchValidated() and a src/shared/wire.ts validator instead of casting .json().");
    }
    for (const m of text.matchAll(/\.(?:innerHTML|outerHTML)\s*\+?=(?![=>])|\binsertAdjacentHTML\(/g)) {
      let start = m.index! + m[0].length;
      if (m[0].startsWith("insertAdjacentHTML")) start = expressionAt(text, start).end + 1; // skip the position
      for (const part of unsafeHtmlParts(expressionAt(text, start).expression, enclosingScopes(text, m.index!), new Set())) {
        const shown = part.replace(/\s+/g, " ");
        add("no-unsafe-innerhtml", m.index!, `Wrap \${${shown.length > 40 ? `${shown.slice(0, 40)}…` : shown}} in esc() (or another helper in SAFE_HTML_HELPERS), or build the node with textContent.`);
      }
    }
  }
  if (ts && file.startsWith("src/")) {
    for (const m of text.matchAll(/\bas\s+any\b/g)) {
      add("no-as-any-src", m.index!, "Type the value (declare global for window fields, unknown plus a guard for data) instead of `as any`.");
    }
  }
  return violations;
}

export async function lintTree(appRoot: string): Promise<{ violations: LintViolation[]; scanned: number }> {
  const root = resolve(appRoot);
  const violations: LintViolation[] = [];
  let scanned = 0;
  const globs = ["serve.ts", "src/**/*.ts", "src/frontend/**/*.html", "src/frontend/**/*.css"];
  const seen = new Set<string>();
  for (const glob of globs) {
    for await (const rel of new Bun.Glob(glob).scan({ cwd: root, onlyFiles: true })) {
      if (seen.has(rel)) continue;
      seen.add(rel);
      scanned++;
      violations.push(...lintSource(rel, await Bun.file(join(root, rel)).text()));
    }
  }
  return { violations, scanned };
}

type Baseline = Record<string, number>;

/**
 * Split violations into those the ratchet holds and those that fail. `stale` lists files
 * with fewer innerHTML sites than their baseline (including none): they fail too, until the
 * baseline is lowered, so it can only shrink.
 */
export function applyBaseline(violations: LintViolation[], baseline: Baseline): { failing: LintViolation[]; held: number; stale: string[] } {
  const counts = new Map<string, LintViolation[]>();
  const failing: LintViolation[] = [];
  for (const v of violations) {
    if (v.rule !== "no-unsafe-innerhtml") failing.push(v);
    else counts.set(v.file, [...(counts.get(v.file) ?? []), v]);
  }
  let held = 0;
  for (const [file, list] of counts) {
    if (list.length > (baseline[file] ?? 0)) failing.push(...list);
    else held += list.length;
  }
  const stale = Object.keys(baseline).filter((file) => (counts.get(file)?.length ?? 0) < baseline[file]!);
  return { failing, held, stale };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const update = args.includes("--update-baseline");
  const baselineArg = args.indexOf("--baseline");
  const baselinePath = baselineArg >= 0 ? resolve(args[baselineArg + 1]!) : BASELINE;
  const appRoot = args.find((arg, i) => !arg.startsWith("--") && i !== baselineArg + 1) ?? join(import.meta.dir, "..", "apps", "lattice");
  const { violations, scanned } = await lintTree(appRoot);
  if (scanned === 0) {
    console.error(`lint-invariants: no source files found under ${appRoot}`);
    process.exit(1);
  }
  if (update) {
    const baseline: Baseline = {};
    for (const v of violations) if (v.rule === "no-unsafe-innerhtml") baseline[v.file] = (baseline[v.file] ?? 0) + 1;
    await Bun.write(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`lint-invariants: baseline written (${relative(process.cwd(), baselinePath)})`);
  }
  const baseline: Baseline = (await Bun.file(baselinePath).exists()) ? await Bun.file(baselinePath).json() : {};
  const { failing, held, stale } = applyBaseline(violations, baseline);
  for (const v of failing) console.error(`${v.file}:${v.line}: ${v.rule}: ${v.message}`);
  for (const file of stale) {
    const now = violations.filter((v) => v.rule === "no-unsafe-innerhtml" && v.file === file).length;
    console.error(`${file}: no-unsafe-innerhtml: ${now} site(s) but the baseline allows ${baseline[file]}; lower it with --update-baseline so it cannot grow back.`);
  }
  if (failing.length > 0 || stale.length > 0) {
    console.error(`lint-invariants: ${failing.length} violation(s) and ${stale.length} stale baseline entr${stale.length === 1 ? "y" : "ies"} in ${scanned} files`);
    process.exit(1);
  }
  console.log(`lint-invariants: ${scanned} files OK${held ? ` (${held} innerHTML interpolations held by the baseline)` : ""}`);
}
