// Shared by tests/parser.test.ts and the long scratch run: random frontmatter-shaped YAML.
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = ["title", "tags", "type", "created", "date", "status", "a", "b", "~", "null", "'q'", "\"d\"", "\"e\\x41\"", "''", "1", "true", "x y", "-k", "url", "__proto__", "constructor", "ü"];
const SCALARS = [
  "x", "Hello World!", "it's", "'single'", "\"double\"", "\"tab\\there\"", "\"\\u00e9\"", "\"\\x41\"", "2026-01-01", "2026-01-01T10:00:00Z", "2026-13-45",
  "yes", "no", "on", "off", "y", "~", "null", "Null", "true", "False", "0o17", "017", "0x1F", "1_000", ".inf", "-.Inf", ".nan", "1e3", "1.0", "+12", "-0",
  "12:30:00", "1:20", "9007199254740993", "", "!tag x", "!!str 1", "!!binary aGk=", "&anc v", "*anc", "<<", "@at", "`bt`", "%p", "a: b", "a #c", "'a #c'",
  "http://x.y/z?a=1#f", "[a, b]", "[]", "{}", "{a: 1}", "[a: 1]", "[a, [b, c]]", "***", "5*", "-", "--", "...", "?", "| ", "> ", "\"unterminated", "'unterminated", "[1, 2",
];

function scalar(r: () => number): string {
  return SCALARS[Math.floor(r() * SCALARS.length)]!;
}

function key(r: () => number): string {
  return KEYS[Math.floor(r() * KEYS.length)]!;
}

function block(r: () => number, indent: string, depth: number): string[] {
  const lines: string[] = [];
  const entries = 1 + Math.floor(r() * 4);
  for (let i = 0; i < entries; i++) {
    const k = key(r);
    const roll = r();
    if (roll < 0.55 || depth > 2) {
      lines.push(`${indent}${k}: ${scalar(r)}`);
    } else if (roll < 0.7) {
      lines.push(`${indent}${k}:`);
      const items = 1 + Math.floor(r() * 3);
      for (let j = 0; j < items; j++) lines.push(`${indent}  - ${scalar(r)}`);
    } else if (roll < 0.8) {
      lines.push(`${indent}${k}:`);
      lines.push(...block(r, `${indent}  `, depth + 1));
    } else if (roll < 0.88) {
      lines.push(`${indent}${k}:`);
      lines.push(`${indent}  - ${key(r)}: ${scalar(r)}`);
      lines.push(`${indent}    ${key(r)}: ${scalar(r)}`);
    } else if (roll < 0.94) {
      lines.push(`${indent}${k}: ${r() < 0.5 ? "|" : ">-"}`);
      lines.push(`${indent}  ${scalar(r)}`, `${indent}  ${key(r)}: ${scalar(r)}`);
    } else {
      lines.push(`${indent}${k}: ${scalar(r)}`, `${indent}  ${scalar(r)}`); // continuation / bad indent
    }
  }
  return lines;
}

export function randomFrontmatter(r: () => number): string {
  const lines = block(r, "", 0);
  if (r() < 0.05) lines.splice(Math.floor(r() * lines.length), 0, "# comment");
  if (r() < 0.03) lines.push("a: &x [1, 2]", "b: *x");
  if (r() < 0.03) lines.push("base: &b {k: 1}", "derived:", "  <<: *b");
  const text = lines.join("\n");
  return r() < 0.1 ? text.replaceAll("\n", "\r\n") : text;
}
