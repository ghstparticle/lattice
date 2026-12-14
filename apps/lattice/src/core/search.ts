import type { VaultNote } from "./types";

/**
 * Lowercased search fields for every note, built once per graph build so a query does
 * no per-note `toLowerCase` work. Field order and scoring match `keywordSearch` exactly.
 */
export interface SearchIndex {
  ids: string[];
  lowerTitles: string[];
  lowerIds: string[];
  /** Per note: lowercased `String(tag)` for each frontmatter tag, or null when `tags` is not an array. */
  lowerTags: Array<string[] | null>;
  /** Lowercased frontmatter `type` when it is a string, else null. */
  lowerTypes: Array<string | null>;
}

export function buildSearchIndex(notes: readonly VaultNote[]): SearchIndex {
  const count = notes.length;
  const index: SearchIndex = {
    ids: new Array(count),
    lowerTitles: new Array(count),
    lowerIds: new Array(count),
    lowerTags: new Array(count),
    lowerTypes: new Array(count),
  };
  for (let i = 0; i < count; i++) {
    const note = notes[i]!;
    const tags = note.frontmatter.tags;
    const type = note.frontmatter.type;
    index.ids[i] = note.id;
    index.lowerTitles[i] = note.title.toLowerCase();
    index.lowerIds[i] = note.id.toLowerCase();
    index.lowerTags[i] = Array.isArray(tags) ? tags.map((t) => String(t).toLowerCase()) : null;
    index.lowerTypes[i] = typeof type === "string" ? type.toLowerCase() : null;
  }
  return index;
}

/** Ranked note ids for `query`: title 10, tag 8, id/path 5, type 3; ties keep note order. */
export function searchIndex(index: SearchIndex, query: string): string[] {
  const q = query.toLowerCase();
  const results: Array<{ id: string; score: number }> = [];
  const count = index.ids.length;
  for (let i = 0; i < count; i++) {
    let score = 0;
    if (index.lowerTitles[i]!.includes(q)) score += 10;
    if (index.lowerIds[i]!.includes(q)) score += 5;
    const tags = index.lowerTags[i];
    if (tags !== null && tags !== undefined && tags.some((t) => t.includes(q))) score += 8;
    const type = index.lowerTypes[i];
    if (type !== null && type !== undefined && type.includes(q)) score += 3;
    if (score > 0) results.push({ id: index.ids[i]!, score });
  }
  results.sort((a, b) => b.score - a.score);
  return results.map((r) => r.id);
}

/** One-shot search over notes (builds a throwaway index). Prefer `searchIndex` for repeated queries. */
export function keywordSearch(notes: VaultNote[], query: string): string[] {
  return searchIndex(buildSearchIndex(notes), query);
}
