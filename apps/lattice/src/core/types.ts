export interface VaultNote {
  id: string;           // relative path minus .md
  title: string;        // filename or frontmatter title
  path: string;         // full relative path
  folder: string;       // parent directory
  frontmatter: Record<string, unknown>;
  wikilinks: string[];  // wikilink targets as written (canonicalized by parseWikilink)
  wordCount: number;
  created: number;      // epoch ms: frontmatter created/date if valid, else file mtime
  /** True when `created` came from a valid frontmatter `created` or `date` value. */
  hasExplicitDate: boolean;
  modified: number;     // epoch ms (from file stat)
}

/** Closed set of edge types the graph builder emits. */
export type EdgeType = "wikilink" | "tag" | "folder" | "temporal";

export interface GraphEdge {
  id: string;           // deterministic, content-derived: `${prefix}:${source}|${target}`
  source: string;       // node ID
  target: string;       // node ID
  type: EdgeType;
  weight: number;
}
