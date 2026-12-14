import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { checkBoundaries } from "../../../scripts/check-boundaries";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

test("the real app tree has no boundary violations", async () => {
  const { violations, scanned } = await checkBoundaries(join(import.meta.dir, ".."));
  expect(violations).toEqual([]);
  expect(scanned).toBeGreaterThan(10);
});

test("violations are reported for each layer; parser.ts and type-only imports are exempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "lattice-boundaries-"));
  dirs.push(root);
  const files: Record<string, string> = {
    "serve.ts": "export const x = 1;",
    "src/core/parser.ts": 'import { readFile } from "fs/promises"; export { readFile };',
    "src/core/bad-fs.ts": 'import { join } from "node:path"; export const p = join("a");',
    "src/core/bad-ui.ts": 'import { a } from "../frontend/app"; export { a };',
    "src/core/types-only.ts": 'import type { X } from "../frontend/app"; export type Y = X;',
    "src/frontend/app.ts": 'import { x } from "../../serve"; export const a = x; export type X = 1;',
    "src/frontend/bun.ts": 'import { file } from "bun"; export const f = file;',
    "src/shared/bad.ts": 'import { homedir } from "os"; export const h = homedir();',
    "src/shared/bad-ui.ts": 'import { a } from "../frontend/app"; export const b = a;',
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), text);
  }
  const { violations } = await checkBoundaries(root);
  expect(violations.map((v) => `${v.file} -> ${v.specifier}`).sort()).toEqual([
    "src/core/bad-fs.ts -> node:path",
    "src/core/bad-ui.ts -> ../frontend/app",
    "src/frontend/app.ts -> ../../serve",
    "src/frontend/bun.ts -> bun",
    "src/shared/bad-ui.ts -> ../frontend/app",
    "src/shared/bad.ts -> os",
  ]);
});

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lattice-boundaries-"));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), text);
  }
  return root;
}

test("disk modules may use fs/os/path only, and nothing may load frontend code from core or serve.ts", async () => {
  const root = await tree({
    "serve.ts": '#!/usr/bin/env bun\nconst w = new Worker(new URL("./src/frontend/x.ts", import.meta.url).href);\nexport { w };',
    "src/frontend/x.ts": "export const x = 1;",
    "src/core/parser.ts": 'import { readFile } from "fs/promises";\nimport { a } from "../frontend/x";\nimport { spawn } from "node:child_process";\nexport { readFile, a, spawn };',
    "src/core/cache.ts": 'import { createHash } from "crypto";\nexport { createHash };',
    "src/core/pure.ts": 'const net = require("net");\nexport { net };',
    "src/core/spawns.ts": 'export const w = new Worker(new URL("../frontend/x.ts", import.meta.url).href);',
  });
  const { violations } = await checkBoundaries(root);
  expect(violations.map((v) => `${v.file}:${v.line} -> ${v.specifier}`).sort()).toEqual([
    "serve.ts:2 -> ./src/frontend/x.ts",
    "src/core/cache.ts:1 -> crypto",
    "src/core/parser.ts:2 -> ../frontend/x",
    "src/core/parser.ts:3 -> node:child_process",
    "src/core/pure.ts:1 -> net",
    "src/core/spawns.ts:1 -> ../frontend/x.ts",
  ]);
  expect(violations.every((v) => v.fix.length > 20)).toBe(true);
});

test("lint-invariants: the real tree passes with the innerHTML baseline", async () => {
  const { lintTree, applyBaseline } = await import("../../../scripts/lint-invariants");
  const { violations, scanned } = await lintTree(join(import.meta.dir, ".."));
  const baseline = await Bun.file(join(import.meta.dir, "../../../scripts/lint-invariants.baseline.json")).json();
  expect(scanned).toBeGreaterThan(20);
  const result = applyBaseline(violations, baseline);
  expect(result.failing).toEqual([]);
  expect(result.stale).toEqual([]);
});

test("lint-invariants flags each rule with file, line and fix", async () => {
  const { lintSource, applyBaseline } = await import("../../../scripts/lint-invariants");
  const cases: Array<[string, string, string]> = [
    ["src/core/other.ts", "export const y = Bun.YAML.parse(text);", "no-direct-bun-yaml"],
    ["src/frontend/a.ts", 'const font = "https://cdn.example/font.woff2";', "no-external-frontend-url"],
    ["src/frontend/style.css", "@import url(//cdn.example/x.css);", "no-external-frontend-url"],
    ["src/frontend/index.html", '<img src="https://cdn.example/pixel.png">', "no-external-frontend-url"],
    ["src/frontend/b.ts", 'void fetch("/api/meta");', "no-raw-api-string"],
    ["src/frontend/c.ts", "const meta = (await r.json()) as Meta;", "no-unvalidated-json-cast"],
    ["src/frontend/d.ts", "el.innerHTML = `<b>${rawTitle}</b>`;", "no-unsafe-innerhtml"],
    ["src/core/e.ts", "const x = y as any;", "no-as-any-src"],
  ];
  for (const [file, source, rule] of cases) {
    const found = lintSource(file, `// header\n${source}\n`);
    expect(found.map((v) => `${v.rule}@${v.line}`)).toEqual([`${rule}@2`]);
    expect(found[0]!.message.length).toBeGreaterThan(30);
  }
  // Allowed forms stay quiet.
  const quiet = [
    ["src/core/parser.ts", "return Bun.YAML.parse(source);"],
    ["src/frontend/a.ts", '// see https://example.com\nconst base = "http://127.0.0.1/";'],
    ["src/frontend/b.ts", "void fetch(`${ROUTES.note}?path=x`); // \"/api/note\""],
    ["src/frontend/c.ts", "const meta = (await r.json()) as unknown;"],
    ["src/frontend/d.ts", 'el.innerHTML = `<b>${esc(title)}</b> ${n === 1 ? "note" : "notes"} ${num(n)} ${list.length}`;'],
  ];
  for (const [file, source] of quiet) expect(lintSource(file!, source!)).toEqual([]);
  // The ratchet holds a file at its count and fails it above.
  const site = lintSource("src/frontend/d.ts", "el.innerHTML = `${a}`;");
  expect(applyBaseline(site, { "src/frontend/d.ts": 1 }).failing).toEqual([]);
  expect(applyBaseline([...site, ...site], { "src/frontend/d.ts": 1 }).failing).toHaveLength(2);
});

test("lint-invariants: the innerHTML ratchet fails in both directions", async () => {
  const { lintSource, applyBaseline } = await import("../../../scripts/lint-invariants");
  const one = lintSource("src/frontend/d.ts", "el.innerHTML = `${a}`;");
  expect(applyBaseline(one, { "src/frontend/d.ts": 1 })).toMatchObject({ failing: [], stale: [], held: 1 });
  // Fewer sites than the baseline, or a baselined file that became clean, is stale: it
  // fails until the baseline is lowered, so the baseline can only shrink.
  expect(applyBaseline(one, { "src/frontend/d.ts": 2 }).stale).toEqual(["src/frontend/d.ts"]);
  expect(applyBaseline([], { "src/frontend/d.ts": 1 }).stale).toEqual(["src/frontend/d.ts"]);
  expect(applyBaseline([...one, ...one], { "src/frontend/d.ts": 1 }).failing).toHaveLength(2);
});

test("lint-invariants: the ratchet CLI exits non-zero when a baselined file shrinks", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("fs/promises");
  const { tmpdir } = await import("os");
  const root = await mkdtemp(join(tmpdir(), "lint-ratchet-"));
  try {
    await mkdir(join(root, "src", "frontend"), { recursive: true });
    await writeFile(join(root, "src", "frontend", "views.ts"), "export const x = 1;\n");
    await writeFile(join(root, "baseline.json"), JSON.stringify({ "src/frontend/views.ts": 1 }));
    const run = Bun.spawnSync(["bun", join(import.meta.dir, "../../../scripts/lint-invariants.ts"), root, "--baseline", join(root, "baseline.json")]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr.toString()).toContain("src/frontend/views.ts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lint-invariants: innerHTML values built away from the sink are checked too", async () => {
  const { lintSource } = await import("../../../scripts/lint-invariants");
  const lines = (source: string) => lintSource("src/frontend/d.ts", source).filter((v) => v.rule === "no-unsafe-innerhtml").map((v) => v.line);
  // Unsafe: the raw value reaches the sink through a variable, `+=`, `+`, map/join or an unknown call.
  expect(lines("const html = `<b>${raw}</b>`;\nel.innerHTML = html;")).toEqual([2]);
  expect(lines("let html = \"\";\nhtml += `<i>${raw}</i>`;\nel.innerHTML = html;")).toEqual([3]);
  expect(lines('el.innerHTML = "<b>" + raw + "</b>";')).toEqual([1]);
  expect(lines("const html = `${raw}`;\nel.insertAdjacentHTML(\"beforeend\", html);")).toEqual([2]);
  expect(lines("el.innerHTML = rows.map((r) => `<td>${r.name}</td>`).join(\"\");")).toEqual([1]);
  expect(lines("el.innerHTML = renderRow(row);")).toEqual([1]);
  expect(lines("el.innerHTML = ok\n  ? `<b>${raw}</b>`\n  : \"\";")).toEqual([1]);
  // A name resolves where it is bound: an escaped variable of the same name elsewhere does
  // not vouch for a parameter, a loop binding or a callback argument.
  expect(lines("function a() { const title = esc(x); }\nfunction b(title) { el.innerHTML = title; }")).toEqual([2]);
  expect(lines("const t = esc(x);\nfor (const t of list) el.innerHTML = t;")).toEqual([2]);
  expect(lines("const r = esc(x);\nel.innerHTML = rows.map((r) => `<td>${r}</td>`).join(\"\");")).toEqual([2]);
  // Safe: every piece is a literal or goes through a helper.
  for (const source of [
    "const html = `<b>${esc(raw)}</b>`;\nel.innerHTML = html;",
    "let html = \"\";\nhtml += `<i>${esc(raw)}</i>`;\nel.innerHTML = html;",
    'el.innerHTML = "<b>" + esc(raw) + "</b>";',
    "el.innerHTML = ok ? `<b>${esc(a)}</b>` : \"\";",
    "el.innerHTML = rows.map((r) => `<td>${esc(r.name)}</td>`).join(\"\");",
    "el.innerHTML = rows.map((r) => {\n  const n = r.n;\n  return `<td>${num(n)}</td>`;\n}).join(\"\");",
    "el.innerHTML = [`<b>${esc(a)}</b>`, \"x\"].join(\"\");",
    'el.innerHTML = "";',
    "el.innerHTML = svg(1, 2, inner);",
  ]) expect({ source, lines: lines(source) }).toEqual({ source, lines: [] });
});

test("lint-invariants: an escaped quote inside ${…} does not end the string early", async () => {
  const { lintSource } = await import("../../../scripts/lint-invariants");
  const found = lintSource("src/frontend/d.ts", 'el.innerHTML = `${esc("a\\"}")} ${raw}`;');
  expect(found.map((v) => v.message.match(/\$\{(.*)\}/)?.[1])).toEqual(["raw"]);
});
