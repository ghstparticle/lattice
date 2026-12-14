/**
 * theme.ts — the community palette and motion preference shared by the Graph, Flare and
 * Lattice pages, so a community has one color everywhere.
 */

/** Community colors, indexed by community id (Louvain numbers communities by size). */
export const COMMUNITY_PALETTE = ["#38d6fb", "#58ffe2", "#ff7551", "#ac85ff", "#ffb555", "#64a2ff", "#59ebe8", "#f564a0"] as const;

/** Color for a community id; ids past the palette wrap around. Notes without one are gray. */
export function communityColor(clusterId: number | null | undefined): string {
  if (clusterId == null || clusterId < 0) return "#9fb3cf";
  return COMMUNITY_PALETTE[clusterId % COMMUNITY_PALETTE.length]!;
}

/** True when the user asked the system to reduce motion. */
export function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}
