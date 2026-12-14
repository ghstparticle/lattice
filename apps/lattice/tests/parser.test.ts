import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parse as parseReferenceYaml } from "yaml";
import {
  bunYamlIsExact,
  ContainedPathResolver,
  countWords,
  listVaultMarkdown,
  MAX_NOTE_BYTES,
  parseFrontmatterYaml,
  parseVault,
  resolveContainedPath,
  trimToUtf8Boundary,
} from "../src/core/parser";
import { randomFrontmatter, rng } from "./yaml-fuzz";

const vaults: string[] = [];
afterEach(async () => {
  await Promise.all(vaults.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function parseNote(text: string) {
  const vault = await mkdtemp(join(tmpdir(), "lattice-parser-"));
  vaults.push(vault);
  await writeFile(join(vault, "note.md"), text);
  const notes = await parseVault(vault);
  expect(notes).toHaveLength(1);
  return notes[0];
}

for (const newline of ["\n", "\r\n"]) {
  test(`YAML metadata and body parse with ${JSON.stringify(newline)}`, async () => {
    const note = await parseNote([
      "---", "title: Example", "tags: [one, two]", "created: 2026-01-02",
      "hidden: '[[Metadata link]]'", "---", "Hello [[Body link]]",
    ].join(newline));
    expect(note.title).toBe("Example");
    expect(note.frontmatter.tags).toEqual(["one", "two"]);
    expect(note.created).toBe(new Date("2026-01-02").getTime());
    expect(note.wikilinks).toEqual(["Body link"]);
    expect(note.wordCount).toBe(3);
  });
}

for (const suffix of ["js", "javascript", " javascript", "json", "yaml", "yml"]) {
  test(`language suffix ${JSON.stringify(suffix)} stays inert body text`, async () => {
    const sentinel = "__latticeParserSentinel";
    const globals = globalThis as unknown as Record<string, unknown>;
    globals[sentinel] = "unchanged";
    try {
      const note = await parseNote(`---${suffix}\n(globalThis.${sentinel} = "executed", { title: "Executed" })\n---\n[[Body link]]`);
      expect(globals[sentinel]).toBe("unchanged");
      expect(note.frontmatter).toEqual({});
      expect(note.title).toBe("note");
      expect(note.wikilinks).toEqual(["Body link"]);
    } finally {
      delete globals[sentinel];
    }
  });
}

for (const text of [
  "---\ntitle: [broken\n---\n[[Fallback]]",
  "---\ntitle: unclosed\n[[Fallback]]",
  "---\n- sequence\n---\n[[Fallback]]",
  "---\nscalar\n---\n[[Fallback]]",
  "Preface\n---javascript\n({title: 'ignored'})\n---\n[[Fallback]]",
]) {
  test(`invalid or absent frontmatter preserves body: ${JSON.stringify(text)}`, async () => {
    const note = await parseNote(text);
    expect(note.frontmatter).toEqual({});
    expect(note.title).toBe("note");
    expect(note.wikilinks).toEqual(["Fallback"]);
    expect(note.wordCount).toBe(text.split(/\s+/).length);
  });
}

test("empty YAML frontmatter is supported", async () => {
  const note = await parseNote("---\n---\n[[Body]]");
  expect(note.frontmatter).toEqual({});
  expect(note.wikilinks).toEqual(["Body"]);
  expect(note.wordCount).toBe(1);
});

test("BOM and closing delimiter at EOF are supported", async () => {
  const note = await parseNote("\uFEFF---\ntitle: Example\n---");
  expect(note.title).toBe("Example");
  expect(note.wikilinks).toEqual([]);
});

test("numeric frontmatter title coerces to string and object/null titles fall back to filename", async () => {
  const numericNote = await parseNote("---\ntitle: 2026\n---\nBody");
  expect(numericNote.title).toBe("2026");
  expect(typeof numericNote.title).toBe("string");

  const objectNote = await parseNote("---\ntitle:\n  nested: value\n---\nBody");
  expect(objectNote.title).toBe("note");

  const nullNote = await parseNote("---\ntitle: null\n---\nBody");
  expect(nullNote.title).toBe("note");
});

test("invalid created and date frontmatter values fall back to file mtime", async () => {
  const invalidCreated = await parseNote("---\ncreated: not-a-date\n---\nBody");
  expect(Number.isFinite(invalidCreated.created)).toBe(true);
  expect(invalidCreated.created).toBe(invalidCreated.modified);

  const fallbackToDate = await parseNote("---\ncreated: invalid\ndate: 2026-02-03\n---\nBody");
  expect(fallbackToDate.created).toBe(new Date("2026-02-03").getTime());

  const objectDate = await parseNote("---\ncreated:\n  year: 2026\ndate: [2026]\n---\nBody");
  expect(Number.isFinite(objectDate.created)).toBe(true);
  expect(objectDate.created).toBe(objectDate.modified);
});

test("symlink pointing outside the vault is rejected", async () => {
  const vault = await mkdtemp(join(tmpdir(), "lattice-symlink-vault-"));
  const outside = await mkdtemp(join(tmpdir(), "lattice-symlink-outside-"));
  vaults.push(vault, outside);

  const secretPath = join(outside, "outside.md");
  await writeFile(secretPath, "# Secret outside vault\n");
  await writeFile(join(vault, "inside.md"), "# Inside note\n");
  await symlink(secretPath, join(vault, "escaped.md"));

  const realVault = realpathSync(vault);
  expect(resolveContainedPath(realVault, "inside.md")).not.toBeNull();
  expect(resolveContainedPath(realVault, "escaped.md")).toBeNull();

  const notes = await parseVault(vault);
  expect(notes.map((n) => n.id)).toEqual(["inside"]);
});

test("wikilinks use the shared grammar: .md, headings and aliases canonicalized; code ignored", async () => {
  const note = await parseNote("[[a.md]] [[a#h|x]] [[b|y]] `[[code]]`\n\n```\n[[fence]]\n```\n[[c]]");
  expect(note.wikilinks).toEqual(["a", "b", "c"]);
});

test("hasExplicitDate is true only for a valid frontmatter created/date", async () => {
  expect((await parseNote("---\ncreated: 2026-01-02\n---\nBody")).hasExplicitDate).toBe(true);
  expect((await parseNote("---\ndate: 2026-01-02\n---\nBody")).hasExplicitDate).toBe(true);
  expect((await parseNote("---\ncreated: nope\n---\nBody")).hasExplicitDate).toBe(false);
  const mtimeOnly = await parseNote("Body");
  expect(mtimeOnly.hasExplicitDate).toBe(false);
  expect(mtimeOnly.created).toBe(mtimeOnly.modified);
});

test("notes come back sorted by id regardless of scan order", async () => {
  const vault = await mkdtemp(join(tmpdir(), "lattice-parser-order-"));
  vaults.push(vault);
  await mkdir(join(vault, "b"));
  for (const rel of ["z.md", "b/a.md", "a.md", "b/z.md", "m.md"]) await writeFile(join(vault, rel), "x");
  expect((await parseVault(vault)).map((n) => n.id)).toEqual(["a", "b/a", "b/z", "m", "z"]);
});

test("reads at most 2 MiB per note and skips files with NUL bytes", async () => {
  const vault = await mkdtemp(join(tmpdir(), "lattice-parser-cap-"));
  vaults.push(vault);
  const big = "word ".repeat(Math.ceil((MAX_NOTE_BYTES + 4096) / 5)) + "[[after-cap]]";
  await writeFile(join(vault, "big.md"), big);
  await writeFile(join(vault, "binary.md"), Buffer.concat([Buffer.from("# looks like markdown\n"), Buffer.from([0, 1, 2]), Buffer.from("[[x]]")]));
  const notes = await parseVault(vault);
  expect(notes.map((n) => n.id)).toEqual(["big"]);
  expect(notes[0]!.wikilinks).toEqual([]); // the link sits past the cap
  expect(notes[0]!.wordCount).toBeLessThanOrEqual(MAX_NOTE_BYTES / 5 + 1);
});

test("trimToUtf8Boundary drops only a multi-byte sequence cut by the cap", () => {
  const euro = new TextEncoder().encode("a€"); // 61 e2 82 ac
  expect(Array.from(trimToUtf8Boundary(euro))).toEqual(Array.from(euro));
  expect(Array.from(trimToUtf8Boundary(euro.slice(0, 3)))).toEqual([0x61]);
  expect(Array.from(trimToUtf8Boundary(euro.slice(0, 2)))).toEqual([0x61]);
  const emoji = new TextEncoder().encode("😀"); // 4 bytes
  expect(Array.from(trimToUtf8Boundary(emoji.slice(0, 3)))).toEqual([]);
  expect(Array.from(trimToUtf8Boundary(emoji))).toEqual(Array.from(emoji));
});

// ---------------------------------------------------------------------------
// Fast paths must be exact: word count, YAML, containment, sharded parsing
// ---------------------------------------------------------------------------

describe("countWords equals text.split(/\\s+/).length", () => {
  test("on 5000 random strings over every JS whitespace code point and look-alikes", () => {
    const whitespace = [..."\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"];
    // Not \s in JS: zero-width space, NEL, Mongolian vowel separator, word joiner.
    const lookalikes = [..."\u200b\u0085\u180e\u2060"];
    const other = [..."ab-_.,é漢", "😀", "\ud800", "\udc00"];
    const alphabet = [...whitespace, ...lookalikes, ...other];
    const r = rng(305);
    for (let i = 0; i < 5000; i++) {
      const length = Math.floor(r() * 40);
      let text = "";
      for (let j = 0; j < length; j++) text += alphabet[Math.floor(r() * alphabet.length)]!;
      expect({ text, words: countWords(text) }).toEqual({ text, words: text.split(/\s+/).length });
    }
    for (const text of ["", " ", "a", " a ", "a  b", "\n\n", "a\u00a0b"]) expect(countWords(text)).toBe(text.split(/\s+/).length);
  });
});

describe("frontmatter YAML has the reference (`yaml` package) semantics", () => {
  const outcome = (fn: () => unknown) => {
    try {
      return { ok: true, value: fn() };
    } catch {
      return { ok: false };
    }
  };

  test("3000 seeded random frontmatter documents parse identically", () => {
    let fast = 0;
    for (let seed = 1; seed <= 3000; seed++) {
      const text = randomFrontmatter(rng(seed));
      if (bunYamlIsExact(text)) fast++;
      expect({ seed, ...outcome(() => parseFrontmatterYaml(text)) }).toEqual({ seed, ...outcome(() => parseReferenceYaml(text)) });
    }
    expect(fast).toBeGreaterThan(300); // the fast path is exercised, not bypassed
  });

  test("inputs where Bun.YAML alone diverges go to the reference parser", () => {
    const divergent = [
      "a: 1\na: 2", // duplicate key: reference rejects (whole file becomes body)
      "list:\n  - k: 1\n    k: 2",
      "\"a\": 1\na: 2",
      "<<: {b: 1}\nc: 2", // merge key
      "x: !!binary aGVsbG8=",
      "x: !!set {a, b}",
      "x: !!omap [a: 1]",
      "x: !!timestamp 2026-01-01",
      "~: a", // null key
      "l:\n  - ?",
      "a: &x 1\nb: *x",
    ];
    for (const text of divergent) {
      expect({ text, exact: bunYamlIsExact(text) }).toEqual({ text, exact: false });
      expect({ text, ...outcome(() => parseFrontmatterYaml(text)) }).toEqual({ text, ...outcome(() => parseReferenceYaml(text)) });
    }
    // Bun.YAML rejects this; the reference parser accepts it, and so do we (fallback on throw).
    const complexKey = "a: [a, b]: c";
    expect(() => Bun.YAML.parse(complexKey)).toThrow();
    expect(outcome(() => parseFrontmatterYaml(complexKey))).toEqual({ ok: true, value: parseReferenceYaml(complexKey) });
    for (const text of ["title: Hello World!", "tags: [a, b]", "created: 2026-01-01", "rating: 5*", "url: http://x.y/z?a=1#f"]) {
      expect({ text, exact: bunYamlIsExact(text) }).toEqual({ text, exact: true });
    }
  });

  test("an alias bomb is rejected (no exponential expansion), as before", () => {
    const levels = ["a: &a [x, x, x, x, x, x, x, x, x]"];
    for (const name of "bcdefg") {
      const prev = String.fromCharCode(name.charCodeAt(0) - 1);
      levels.push(`${name}: &${name} [${Array(9).fill(`*${prev}`).join(", ")}]`);
    }
    levels.push(`h: [${Array(9).fill("*g").join(", ")}]`);
    const bomb = levels.join("\n");
    expect(() => parseFrontmatterYaml(bomb)).toThrow();
  });

  test("a duplicate-key note keeps the whole file as body, as before", async () => {
    const parsed = await parseNote("---\ntags: [a]\ntags: [b]\n---\nBody");
    expect(parsed.frontmatter).toEqual({});
    expect(parsed.wordCount).toBe("---\ntags: [a]\ntags: [b]\n---\nBody".split(/\s+/).length);
  });
});

describe("containment fast path agrees with resolveContainedPath", () => {
  test("files, symlinked files and symlinked directories inside and outside the vault", async () => {
    const vault = await mkdtemp(join(tmpdir(), "lattice-contain-vault-"));
    const outside = await mkdtemp(join(tmpdir(), "lattice-contain-outside-"));
    vaults.push(vault, outside);
    await mkdir(join(vault, "dir"));
    await writeFile(join(vault, "dir", "inner.md"), "# Inner\n");
    await writeFile(join(vault, "top.md"), "# Top\n");
    await writeFile(join(outside, "secret.md"), "# Secret\n");
    await symlink(join(vault, "top.md"), join(vault, "link-inside.md"));
    await symlink(join(outside, "secret.md"), join(vault, "link-outside.md"));
    await symlink(outside, join(vault, "escape-dir"));
    await symlink(join(vault, "dir"), join(vault, "alias-dir"));
    const realVault = realpathSync(vault);
    const resolver = new ContainedPathResolver(realVault);
    const cases = [
      "top.md", "dir/inner.md", "link-inside.md", "link-outside.md", "escape-dir/secret.md", "alias-dir/inner.md",
      "missing.md", "dir/missing.md", "dir",
    ];
    for (const rel of cases) {
      const fast = await resolver.resolve(rel);
      const reference = resolveContainedPath(realVault, rel);
      expect({ rel, fast: fast !== null }).toEqual({ rel, fast: reference !== null && !rel.endsWith("dir") });
      if (fast !== null) expect(realpathSync(fast)).toBe(reference!);
    }
    expect(await resolver.resolve("escape-dir/secret.md")).toBeNull();
    expect(await resolver.resolve("link-outside.md")).toBeNull();
    const ids = (await parseVault(vault)).map((note) => note.id);
    expect(ids).not.toContain("link-outside");
    expect(ids.some((id) => id.startsWith("escape-dir"))).toBe(false);
  });
});

test("the vault scan does not follow symlinks, inside or outside the vault", async () => {
  const vault = await mkdtemp(join(tmpdir(), "lattice-scan-vault-"));
  const outside = await mkdtemp(join(tmpdir(), "lattice-scan-outside-"));
  vaults.push(vault, outside);
  await mkdir(join(vault, "dir"));
  await writeFile(join(vault, "dir", "inner.md"), "# Inner\n");
  await writeFile(join(vault, "top.md"), "# Top\n");
  await writeFile(join(outside, "secret.md"), "# Secret\n");
  await symlink(join(vault, "top.md"), join(vault, "link-inside.md"));
  await symlink(join(vault, "dir"), join(vault, "alias-dir"));
  await symlink(join(outside, "secret.md"), join(vault, "link-outside.md"));
  await symlink(outside, join(vault, "escape-dir"));
  expect((await listVaultMarkdown(realpathSync(vault))).sort()).toEqual(["dir/inner.md", "top.md"]);
  expect((await parseVault(vault)).map((note) => note.id).sort()).toEqual(["dir/inner", "top"]);
});

test("sharded (worker) parsing is identical to single-threaded parsing", async () => {
  const vault = await mkdtemp(join(tmpdir(), "lattice-shard-"));
  vaults.push(vault);
  const r = rng(7);
  for (let i = 0; i < 1100; i++) {
    const folder = ["", "a", "a/b", "c"][i % 4]!;
    if (folder) await mkdir(join(vault, folder), { recursive: true });
    const links = `[[n${Math.floor(r() * 1100)}]] [[n${Math.floor(r() * 1100)}|alias]]`;
    const fm = i % 5 === 0 ? "" : `---\ntitle: Note ${i}\ntags: [t${i % 7}, t${i % 3}]\ncreated: 2026-01-${String(1 + (i % 28)).padStart(2, "0")}\n---\n`;
    await writeFile(join(vault, folder, `n${i}.md`), `${fm}# N${i}\n\nBody ${i} ${links}\n`);
  }
  const single = await parseVault(vault, { workers: 1 });
  const sharded = await parseVault(vault, { workers: 3 });
  const defaultWorkers = await parseVault(vault);
  expect(single.length).toBe(1100);
  expect(sharded).toEqual(single);
  expect(defaultWorkers).toEqual(single);
});
