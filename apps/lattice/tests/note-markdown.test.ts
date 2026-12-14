import { expect, test } from "bun:test";
import { hardenNoteFragment, isAllowedUrl, isTruncatedNote, prepareWikilinks, renderNoteHtmlUnsafe } from "../src/frontend/note-markdown";

const BASE = "http://127.0.0.1:4321/";

test("blocks external http, https, and protocol-relative image sources", () => {
  expect(isAllowedUrl("https://example.com/pixel.png", true, BASE)).toBe(false);
  expect(isAllowedUrl("http://example.com/pixel.png", true, BASE)).toBe(false);
  expect(isAllowedUrl("//example.com/pixel.png", true, BASE)).toBe(false);
  expect(isAllowedUrl("  HTTPS://example.com/pixel.png ", true, BASE)).toBe(false);
});

test("blocks active and data image schemes", () => {
  expect(isAllowedUrl("data:image/png;base64,AAAA", true, BASE)).toBe(false);
  expect(isAllowedUrl("data:image/svg+xml,<svg/>", true, BASE)).toBe(false);
  expect(isAllowedUrl("javascript:alert(1)", true, BASE)).toBe(false);
  expect(isAllowedUrl("file:///etc/passwd", true, BASE)).toBe(false);
});

test("allows local relative image assets", () => {
  expect(isAllowedUrl("/assets/diagram.png", true, BASE)).toBe(true);
  expect(isAllowedUrl("images/diagram.png", true, BASE)).toBe(true);
  expect(isAllowedUrl("./diagram.webp", true, BASE)).toBe(true);
});

test("allows safe clickable links and wikilinks while blocking active schemes", () => {
  expect(isAllowedUrl("https://example.com/docs", false, BASE)).toBe(true);
  expect(isAllowedUrl("http://example.com", false, BASE)).toBe(true);
  expect(isAllowedUrl("mailto:reader@example.com", false, BASE)).toBe(true);
  expect(isAllowedUrl("/docs", false, BASE)).toBe(true);
  expect(isAllowedUrl("#section", false, BASE)).toBe(true);
  expect(isAllowedUrl("[[guides/ritual]]", false, BASE)).toBe(true);

  expect(isAllowedUrl("javascript:alert(1)", false, BASE)).toBe(false);
  expect(isAllowedUrl("data:text/html,active", false, BASE)).toBe(false);
  expect(isAllowedUrl("vbscript:msgbox", false, BASE)).toBe(false);
  expect(isAllowedUrl("file:///etc/passwd", false, BASE)).toBe(false);
});

test("blocks same-origin /api/ image sources (connection-pool hang via /api/events)", () => {
  for (const src of [
    "/api/events", "/api/events?i=1", "/api/enrichment/extended", "/api/graph", "/api",
    "/API/events", "/assets/../api/events", "./api/events", "api/events", "\\api\\events",
    "http://127.0.0.1:4321/api/events",
  ]) {
    expect({ src, allowed: isAllowedUrl(src, true, BASE) }).toEqual({ src, allowed: false });
  }
  // Non-API local assets stay allowed.
  expect(isAllowedUrl("/assets/diagram.png", true, BASE)).toBe(true);
  expect(isAllowedUrl("/apix/diagram.png", true, BASE)).toBe(true);
});

test("wikilinks inside inline code and fenced code stay literal", () => {
  const md = [
    "Inline `[[x]]` and ``double [[y]] tick`` stay literal; [[z]] links.",
    "",
    "```",
    "[[fenced]]",
    "```",
    "",
    "~~~md",
    "[[tilde]]",
    "~~~",
    "",
    "Unmatched ` backtick then [[after]].",
  ].join("\n");
  const prepared = prepareWikilinks(md);
  expect(prepared).toContain("`[[x]]`");
  expect(prepared).toContain("``double [[y]] tick``");
  expect(prepared).toContain("\n[[fenced]]\n");
  expect(prepared).toContain("\n[[tilde]]\n");
  expect(prepared).toContain('<a href="[[z]]">z</a>');
  expect(prepared).toContain('<a href="[[after]]">after</a>');

  const html = renderNoteHtmlUnsafe(md);
  expect(html).toContain("<code>[[x]]</code>");
  expect(html).toContain("[[fenced]]");
  expect(html).not.toContain('href="[[x]]"');
  expect(html).not.toContain('href="[[fenced]]"');
  expect(html).not.toContain('href="[[tilde]]"');
});

test("wikilinks use the shared grammar: heading and .md dropped from href, alias as label, HTML escaped", () => {
  expect(prepareWikilinks("[[guides/ritual#Steps|the ritual]]")).toBe('<a href="[[guides/ritual]]">the ritual</a>');
  expect(prepareWikilinks("[[guides/ritual.md]]")).toBe('<a href="[[guides/ritual]]">guides/ritual.md</a>');
  expect(prepareWikilinks("[[a#h]]")).toBe('<a href="[[a]]">a#h</a>');
  expect(prepareWikilinks("[[#same-note-heading]]")).toBe("[[#same-note-heading]]");
  expect(prepareWikilinks('[[a|<img src=x onerror="1">]]')).toBe(
    '<a href="[[a]]">&lt;img src=x onerror=&quot;1&quot;&gt;</a>',
  );
});

/** Minimal stand-in for a DocumentFragment: enough for hardenNoteFragment. */
function fakeFragment(elements: Array<{ tag: string; attrs: Record<string, string> }>) {
  const nodes = elements.map(({ tag, attrs }) => ({
    tag,
    attrs: { ...attrs },
    getAttribute(name: string) { return this.attrs[name] ?? null; },
    setAttribute(name: string, value: string) { this.attrs[name] = value; },
    removeAttribute(name: string) { delete this.attrs[name]; },
  }));
  return {
    nodes,
    querySelectorAll(selector: string) {
      if (selector === "pre") return nodes.filter((n) => n.tag === "pre");
      if (selector === "[href], [src]") return nodes.filter((n) => "href" in n.attrs || "src" in n.attrs);
      throw new Error(`unexpected selector ${selector}`);
    },
  };
}

test("hardenNoteFragment adds tabindex=0 to every <pre> and strips unsafe URLs", () => {
  const fragment = fakeFragment([
    { tag: "pre", attrs: {} },
    { tag: "pre", attrs: { tabindex: "5" } },
    { tag: "img", attrs: { src: "/api/events" } },
    { tag: "img", attrs: { src: "/assets/diagram.png" } },
    { tag: "a", attrs: { href: "javascript:alert(1)" } },
    { tag: "a", attrs: { href: "[[guides/ritual]]" } },
  ]);
  hardenNoteFragment(fragment as unknown as ParentNode);
  expect(fragment.nodes.map((n) => [n.tag, n.attrs])).toEqual([
    ["pre", { tabindex: "0" }],
    ["pre", { tabindex: "0" }],
    ["img", {}],
    ["img", { src: "/assets/diagram.png" }],
    ["a", {}],
    ["a", { href: "[[guides/ritual]]" }],
  ]);
});

test("isTruncatedNote reads the server X-Truncated header", () => {
  expect(isTruncatedNote(new Response("x", { headers: { "X-Truncated": "1" } }))).toBe(true);
  expect(isTruncatedNote(new Response("x"))).toBe(false);
});

test("hardenNoteFragment opens external http(s) links in a new tab with noopener noreferrer", () => {
  const fragment = fakeFragment([
    { tag: "a", attrs: { href: "https://example.com/docs" } },
    { tag: "a", attrs: { href: " HTTP://example.com" } },
    { tag: "a", attrs: { href: "/docs" } },
    { tag: "a", attrs: { href: "mailto:reader@example.com" } },
    { tag: "a", attrs: { href: "[[guides/ritual]]" } },
  ]);
  hardenNoteFragment(fragment as unknown as ParentNode);
  const external = { target: "_blank", rel: "noopener noreferrer" };
  expect(fragment.nodes.map((n) => n.attrs)).toEqual([
    { href: "https://example.com/docs", ...external },
    { href: " HTTP://example.com", ...external },
    { href: "/docs" },
    { href: "mailto:reader@example.com" },
    { href: "[[guides/ritual]]" },
  ]);
});

test("rendering a note drops its frontmatter, for the Reader and the Inspector alike", () => {
  for (const text of ["---\nsecret: yaml\n---\n# Body\n", "﻿---\nsecret: yaml\n---\n# Body\n", "---\nsecret: yaml\n---"]) {
    const html = renderNoteHtmlUnsafe(text);
    expect(html).not.toContain("secret");
    expect(html).not.toContain("<hr");
  }
  expect(renderNoteHtmlUnsafe("---\nsecret: yaml\n---\n# Body\n")).toContain("<h1>Body</h1>");
  // A `---` rule later in the body is not frontmatter.
  expect(renderNoteHtmlUnsafe("# Body\n\n---\n\nafter\n")).toContain("<hr");
  // Only the first block is frontmatter; a second one is body text and stays.
  expect(renderNoteHtmlUnsafe("---\na: 1\n---\n---\nkept: yes\n---\n")).toContain("kept: yes");
});
