import { describe, expect, test } from "bun:test";
import { parseNoteText } from "../src/core/parser";
import {
  escapeHtml,
  stripFrontmatter,
  WikilinkResolver,
  ALL_ROUTES,
  EDGES_BIN_HEADER_BYTES,
  FAST_ROUTES,
  ROUTES,
  decodeEdgesBin,
  encodeEdgesBin,
  extractWikilinks,
  isApiFrontmatterResponse,
  isApiGraphColumnarResponse,
  isApiNoteMetaResponse,
  isApiEdge,
  isApiExtendedEnrichmentResponse,
  isApiGraphResponse,
  isApiMetaResponse,
  mapMarkdownOutsideCode,
  parseWikilink,
} from "../src/shared/wire";

test("ROUTES lists every API path the frontend uses", () => {
  expect(Object.values(ROUTES).sort()).toEqual([
    "/api/enrichment/extended", "/api/enrichments", "/api/events", "/api/graph", "/api/meta", "/api/note", "/api/search",
  ]);
});

test("parseWikilink handles heading, alias, .md suffix, table escape and bare inner text", () => {
  expect(parseWikilink("[[target#heading|alias]]")).toEqual({ target: "target", heading: "heading", alias: "alias", label: "alias" });
  expect(parseWikilink("dir/Note.md")).toEqual({ target: "dir/Note", heading: null, alias: null, label: "dir/Note.md" });
  expect(parseWikilink("[[ a.MD # h ]]")).toEqual({ target: "a", heading: "h", alias: null, label: "a.MD # h" });
  expect(parseWikilink("[[a\\|shown]]")).toEqual({ target: "a", heading: null, alias: "shown", label: "shown" });
  expect(parseWikilink("[[#only-heading]]")).toBeNull();
  expect(parseWikilink("[[ ]]")).toBeNull();
  expect(parseWikilink("[[a\nb]]")).toBeNull();
  expect(parseWikilink("[[a[b]]")).toBeNull();
});

test("extractWikilinks dedupes by canonical target and skips code", () => {
  const md = "[[a]] [[a.md]] [[a#x|y]] [[b]] `[[code]]`\n\n```\n[[fence]]\n```\n[[foo [[c]]";
  expect(extractWikilinks(md)).toEqual(["a", "b", "c"]);
});

test("mapMarkdownOutsideCode leaves code untouched and keeps the text byte-identical otherwise", () => {
  const md = "x `y` x\n\n```js\nx\n```\nx ``a`b`` x\n    ```\n";
  expect(mapMarkdownOutsideCode(md, (t) => t)).toBe(md);
  expect(mapMarkdownOutsideCode(md, (t) => t.replaceAll("x", "X"))).toBe("X `y` X\n\n```js\nx\n```\nX ``a`b`` X\n    ```\n");
  // An unclosed fence runs to the end of the document.
  expect(mapMarkdownOutsideCode("a\n```\nx", (t) => t.toUpperCase())).toBe("A\n```\nx");
});

test("validators accept well-formed payloads and reject drift", () => {
  const node = {
    id: "a", title: "A", folder: "", type: null, nodeType: null, tags: [], wordCount: 1, created: 0, modified: 0,
    x: 0, y: 0, frontmatter: {}, clusterId: 0, componentId: 0, pagerank: 1, clusteringCoeff: 0,
  };
  const edge = { source: "a", target: "b", type: "wikilink", weight: 1 };
  expect(isApiGraphResponse({ nodes: [node], edges: [edge] })).toBe(true);
  expect(isApiGraphResponse({ nodes: [{ ...node, x: Number.NaN }], edges: [] })).toBe(false);
  expect(isApiGraphResponse({ nodes: [node] })).toBe(false);
  expect(isApiEdge({ ...edge, type: "related" })).toBe(false);
  expect(isApiMetaResponse({ vaultName: "v" })).toBe(false);
  expect(isApiExtendedEnrichmentResponse({
    betweenness: [0], closeness: [0], eigenvector: [1], hubs: [1], authorities: [1], diameter: 0, radius: 0, avgPathLength: 0,
  })).toBe(true);
  expect(isApiExtendedEnrichmentResponse({ betweenness: [null] })).toBe(false);
});

test("ALL_ROUTES is ROUTES plus the fast routes, with no duplicates", () => {
  expect([...ALL_ROUTES].sort()).toEqual([...Object.values(ROUTES), ...Object.values(FAST_ROUTES)].sort());
  expect(new Set(ALL_ROUTES).size).toBe(ALL_ROUTES.length);
  expect(Object.values(FAST_ROUTES).sort()).toEqual([
    "/api/edges.bin", "/api/frontmatter", "/api/graph-columnar", "/api/layout", "/api/note-meta",
  ]);
});

test("edges.bin round-trips exactly (Float64 weights) and rejects malformed buffers", () => {
  const src = [0, 1, 2, 2147483647];
  const dst = [1, 2, 0, 0];
  const weight = [1 / 3, 0.1, 1e-300, 2];
  const type = [0, 1, 2, 3];
  const bytes = encodeEdgesBin(4, src, dst, weight, type);
  expect(bytes.byteLength).toBe(EDGES_BIN_HEADER_BYTES + 4 * 17);
  const decoded = decodeEdgesBin(bytes.buffer)!;
  expect(decoded.count).toBe(4);
  expect(Array.from(decoded.src)).toEqual(src);
  expect(Array.from(decoded.dst)).toEqual(dst);
  expect(Array.from(decoded.weight)).toEqual(weight);
  expect(Array.from(decoded.type)).toEqual(type);
  expect(decodeEdgesBin(encodeEdgesBin(0, [], [], [], []).buffer)!.count).toBe(0);
  expect(decodeEdgesBin(bytes.buffer.slice(0, bytes.byteLength - 1))).toBeNull();
  const longer = new Uint8Array(bytes.byteLength + 1);
  longer.set(bytes);
  expect(decodeEdgesBin(longer.buffer)).toBeNull();
  const badMagic = bytes.slice();
  badMagic[0] ^= 1;
  expect(decodeEdgesBin(badMagic.buffer)).toBeNull();
  const badVersion = bytes.slice();
  new DataView(badVersion.buffer).setUint32(4, 2, true);
  expect(decodeEdgesBin(badVersion.buffer)).toBeNull();
  const hugeCount = bytes.slice();
  new DataView(hugeCount.buffer).setUint32(8, 0xffffffff, true);
  expect(decodeEdgesBin(hugeCount.buffer)).toBeNull();
  expect(decodeEdgesBin(new ArrayBuffer(3))).toBeNull();
});

test("columnar, note-meta and frontmatter validators accept well-formed payloads and reject drift", () => {
  const health = { orphanCount: 0, weakComponentCount: 1, staleCount: 0, staleDays: 180, gini: 0, computedAt: 0 };
  const columnar = {
    format: "columnar-v1", nodeCount: 2, edgeCount: 1, ids: ["a", "b"], titles: ["A", "B"], folders: ["", ""],
    nodeTypes: [null, "concept"], tags: [[], ["x"]], wordCounts: [1, 2], created: [0, 0], modified: [0, 0], x: [0, 1], y: [1, 0],
    clusterIds: [0, 0], componentIds: [0, 0], pageranks: [0.5, 0.5], clusteringCoeffs: [0, 0], degrees: [1, 1],
    edgeTypes: ["wikilink", "tag", "folder", "temporal"], health,
  };
  expect(isApiGraphColumnarResponse(columnar)).toBe(true);
  expect(isApiGraphColumnarResponse({ ...columnar, format: "columnar-v2" })).toBe(false);
  expect(isApiGraphColumnarResponse({ ...columnar, ids: ["a"] })).toBe(false);
  expect(isApiGraphColumnarResponse({ ...columnar, x: [0, Number.NaN] })).toBe(false);
  expect(isApiGraphColumnarResponse({ ...columnar, degrees: [1, "1"] })).toBe(false);
  expect(isApiGraphColumnarResponse({ ...columnar, health: { ...health, gini: "0" } })).toBe(false);
  expect(isApiNoteMetaResponse({ id: "a", frontmatter: { type: "x" } })).toBe(true);
  expect(isApiNoteMetaResponse({ id: "a", frontmatter: [] })).toBe(false);
  expect(isApiNoteMetaResponse({ id: 1, frontmatter: {} })).toBe(false);
  expect(isApiFrontmatterResponse({ frontmatters: [{}, { a: 1 }] })).toBe(true);
  expect(isApiFrontmatterResponse({ frontmatters: [null] })).toBe(false);
  expect(isApiMetaResponse({
    vaultName: "v", nodeCount: 0, edgeCount: 0, edgeTypes: [], topTags: [], topFolders: [], lastReload: 0,
    enrichmentVersion: 1, lastEnrichmentAt: 0, enrichmentCommunityCount: 0, wireFormats: ["columnar-v1"],
  })).toBe(true);
  expect(isApiExtendedEnrichmentResponse({
    betweenness: [0], closeness: [0], eigenvector: [1], hubs: [1], authorities: [1], diameter: 0, radius: 0, avgPathLength: 0,
    approximate: true, sampledSources: 64,
  })).toBe(true);
});

describe("stripFrontmatter (one splitter for the parser, Reader and Inspector)", () => {
  const cases: Array<[string, string | null, string]> = [
    ["---\ntitle: X\n---\nBody", "title: X\n", "Body"],
    ["﻿---\ntitle: X\n---\nBody", "title: X\n", "Body"],
    ["---\n---\nBody", "", "Body"],
    ["---\ntitle: X\n---", "title: X\n", ""],
    ["---\r\ntitle: X\r\n---\r\nBody", "title: X\r\n", "Body"],
    ["---yaml\nnot: fm\n---\nBody", null, "---yaml\nnot: fm\n---\nBody"],
    ["---\nunclosed: yes\nBody", null, "---\nunclosed: yes\nBody"],
    ["No frontmatter", null, "No frontmatter"],
  ];
  for (const [text, frontmatter, body] of cases) {
    test(JSON.stringify(text), () => {
      expect(stripFrontmatter(text)).toEqual({ frontmatter, body });
    });
  }

  test("the parser splits notes the same way", () => {
    for (const [text, frontmatter, body] of cases) {
      if (frontmatter === null) continue;
      const withLinks = `${text}${body === "" ? "" : " [[target]] one two"}`;
      const bodyOnly = `${body}${body === "" ? "" : " [[target]] one two"}`;
      const a = parseNoteText("n.md", withLinks, 0);
      const b = parseNoteText("n.md", bodyOnly, 0);
      expect([a.wordCount, a.wikilinks]).toEqual([b.wordCount, b.wikilinks]);
    }
  });

  test("escapeHtml escapes the five HTML metacharacters", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});

test("WikilinkResolver: exact id, then a unique basename; ambiguous basenames stay unresolved", () => {
  const r = new WikilinkResolver(["a/Note", "b/Note", "c/Solo", "Top"].map((id) => [id, id] as const));
  expect(r.resolve("a/Note")).toBe("a/Note");
  expect(r.resolve("Note")).toBeNull();
  expect(r.resolve("Solo")).toBe("c/Solo");
  expect(r.resolve("Top")).toBe("Top");
  expect(r.resolve("solo")).toBeNull();
  expect(r.resolve("Missing")).toBeNull();
});
