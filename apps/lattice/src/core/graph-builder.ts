/**
 * graph-builder.ts — derive typed edges from parsed vault notes.
 *
 * Guarantees (covered by tests/reference-oracles.test.ts):
 * - No self-loops of any type.
 * - At most one edge per (type, pair): ordered pair for wikilinks, unordered
 *   pair for tag / folder / temporal (stored with source < target).
 * - Edge IDs are content-derived (`wl:a|b`, `tag:a|b`, …) and the output order is
 *   independent of the input note order.
 * - Temporal edges come only from explicit frontmatter `created`/`date` values,
 *   never from file mtime (a fresh clone would otherwise give every folder a
 *   second clique).
 */

import { EDGE_PREFIX, EDGE_TYPES, WikilinkResolver } from "../shared/wire";
import type { EdgeType, GraphEdge, VaultNote } from "./types";

const MAX_NOTES_PER_FOLDER = 50;
const MAX_NOTES_PER_TAG = 50;
const TEMPORAL_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Edge type codes: positions in EDGE_TYPES (shared with the binary wire format).
const WIKILINK = 0, TAG = 1, FOLDER = 2, TEMPORAL = 3;

/**
 * Typed-array edge list. Edge `k` joins note indices `src[k]` → `dst[k]` (positions in
 * the id-sorted note array), with `EDGE_TYPES[type[k]]` and `weight[k]`. Order and
 * content are exactly those of `buildEdges` (type, then source id, then target id).
 */
export interface NumericEdgeList {
  count: number;
  src: Int32Array;
  dst: Int32Array;
  weight: Float64Array;
  type: Uint8Array;
}

function makeEdge(type: EdgeType, source: string, target: string, weight: number): GraphEdge {
  return { id: `${EDGE_PREFIX[type]}:${source}|${target}`, source, target, type, weight };
}

function isSortedById(notes: readonly VaultNote[]): boolean {
  for (let i = 1; i < notes.length; i++) if (!(notes[i - 1]!.id < notes[i]!.id)) return false;
  return true;
}

export function buildEdges(inputNotes: readonly VaultNote[]): GraphEdge[] {
  const notes = [...inputNotes].sort((a, b) => byId(a.id, b.id));
  const list = buildNumericGraphEdges(notes);
  const edges: GraphEdge[] = new Array(list.count);
  for (let k = 0; k < list.count; k++) {
    edges[k] = makeEdge(EDGE_TYPES[list.type[k]!]!, notes[list.src[k]!]!.id, notes[list.dst[k]!]!.id, list.weight[k]!);
  }
  return edges;
}

/**
 * Integer-indexed edge construction. `notes` must be sorted by id with unique ids
 * (parseVault's output order), so index order equals id order and every canonical
 * orientation (`source < target`) and sort key can be computed on integers.
 * Pair keys are `u * n + v` numbers, not template strings.
 */
export function buildNumericGraphEdges(notes: readonly VaultNote[]): NumericEdgeList {
  if (!isSortedById(notes)) throw new RangeError("buildNumericGraphEdges: notes must be sorted by unique id");
  const n = notes.length;
  const resolver = new WikilinkResolver(notes.map((note, i) => [note.id, i] as const));

  // 1. Wikilinks — directed, weight 1.0, deduped by resolved target.
  const wlKeys: number[] = [];
  for (let i = 0; i < n; i++) {
    const links = notes[i]!.wikilinks;
    if (links.length === 0) continue;
    const linked = new Set<number>();
    for (const target of links) {
      // Exact path first, then a unique basename; ambiguous basenames are skipped.
      const resolved = resolver.resolve(target);
      if (resolved === null || resolved === i || linked.has(resolved)) continue;
      linked.add(resolved);
      wlKeys.push(i * n + resolved);
    }
  }

  // 2. Tag edges — undirected, IDF-weighted, cap at 50 notes/tag. A pair sharing
  //    several tags gets one edge carrying the largest (rarest-tag) weight.
  const tagNotes = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const tags = notes[i]!.frontmatter.tags;
    if (!Array.isArray(tags)) continue;
    for (const tag of new Set(tags)) {
      if (typeof tag !== "string") continue;
      const list = tagNotes.get(tag);
      if (list) list.push(i);
      else tagNotes.set(tag, [i]);
    }
  }
  const totalNotes = n || 1;
  const tagPairs = new Map<number, number>();
  for (const members of tagNotes.values()) {
    if (members.length < 2 || members.length > MAX_NOTES_PER_TAG) continue;
    const weight = Math.max(0.1, Math.min(1.0,
      Math.log(totalNotes / members.length) / Math.log(totalNotes),
    ));
    // Members are ascending note indices, so members[i] < members[j] is the canonical orientation.
    for (let i = 0; i < members.length; i++) {
      const base = members[i]! * n;
      for (let j = i + 1; j < members.length; j++) {
        const key = base + members[j]!;
        const prev = tagPairs.get(key);
        if (prev === undefined || weight > prev) tagPairs.set(key, weight);
      }
    }
  }

  // 3. Folder edges — undirected clique per folder, skip large folders.
  const folderNotes = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const folder = notes[i]!.folder;
    if (!folder) continue;
    const list = folderNotes.get(folder);
    if (list) list.push(i);
    else folderNotes.set(folder, [i]);
  }
  const folderWeight = new Float64Array(n);
  let folderEdgeCount = 0;
  for (const members of folderNotes.values()) {
    if (members.length < 2 || members.length > MAX_NOTES_PER_FOLDER) continue;
    const weight = Math.max(0.05, Math.min(0.5, 1.0 / Math.sqrt(members.length)));
    for (const m of members) folderWeight[m] = weight;
    folderEdgeCount += (members.length * (members.length - 1)) / 2;
  }
  const folderKeys = new Float64Array(folderEdgeCount);
  let f = 0;
  for (const members of folderNotes.values()) {
    if (members.length < 2 || members.length > MAX_NOTES_PER_FOLDER) continue;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) folderKeys[f++] = members[i]! * n + members[j]!;
    }
  }

  // 4. Temporal edges — same folder, explicit frontmatter dates within 24h.
  const temporalPairs = new Map<number, number>();
  for (const members of folderNotes.values()) {
    if (members.length < 2 || members.length > MAX_NOTES_PER_FOLDER) continue;
    const dated = members
      .filter((m) => notes[m]!.hasExplicitDate && Number.isFinite(notes[m]!.created))
      .sort((a, b) => notes[a]!.created - notes[b]!.created || a - b);
    for (let i = 0; i < dated.length; i++) {
      for (let j = i + 1; j < dated.length; j++) {
        const diff = notes[dated[j]!]!.created - notes[dated[i]!]!.created;
        if (diff > TEMPORAL_WINDOW_MS) break;
        const a = dated[i]!, b = dated[j]!;
        temporalPairs.set(a < b ? a * n + b : b * n + a, Math.max(0.1, 1.0 - diff / TEMPORAL_WINDOW_MS));
      }
    }
  }

  // Emit in (type, source id, target id) order: per type, sort the integer pair keys.
  const wl = Float64Array.from(wlKeys).sort();
  const tg = Float64Array.from(tagPairs.keys()).sort();
  folderKeys.sort();
  const tp = Float64Array.from(temporalPairs.keys()).sort();
  const count = wl.length + tg.length + folderKeys.length + tp.length;
  const out: NumericEdgeList = {
    count,
    src: new Int32Array(count),
    dst: new Int32Array(count),
    weight: new Float64Array(count),
    type: new Uint8Array(count),
  };
  let k = 0;
  const emit = (keys: Float64Array, type: number, weightOf: (key: number, s: number) => number) => {
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const s = Math.floor(key / n);
      out.src[k] = s;
      out.dst[k] = key - s * n;
      out.weight[k] = weightOf(key, s);
      out.type[k++] = type;
    }
  };
  emit(wl, WIKILINK, () => 1.0);
  emit(tg, TAG, (key) => tagPairs.get(key)!);
  emit(folderKeys, FOLDER, (_key, s) => folderWeight[s]!);
  emit(tp, TEMPORAL, (key) => temporalPairs.get(key)!);
  return out;
}
