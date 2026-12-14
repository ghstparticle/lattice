# Lattice

Large Obsidian vaults accumulate structure faster than a file tree can show it. Reference notes sit under thousands of daily files, links between topics stay invisible across folders, and whole groups of notes drift out of view. Lattice reads a local folder of Markdown notes and turns it into a graph you can read: which notes hold the vault together, which communities they form, where those communities touch, and how to get from one note to another.

A local Bun server reads your `.md` files, builds typed edges, and computes PageRank, Louvain communities, connected components and clustering coefficients. The browser opens on an overview of the whole vault and offers four views on the same graph: Bridges, Reader, Path and Data.

Everything stays on your machine. The server listens on `127.0.0.1` only, checks `Host` and `Origin` on every request, and serves a strict Content Security Policy. There is no account, database or cloud sync, and viewing notes makes no third-party network request.

Lattice is MIT-licensed, needs Bun `1.4.4` or newer, and is pre-1.0. [SECURITY.md](SECURITY.md) covers the local security model and how to report a vulnerability.

## Quickstart

```sh
git clone https://github.com/ghstparticle/lattice.git && cd lattice && bun install --frozen-lockfile && bun run local ~/path/to/vault
```

The server prints its address, `http://127.0.0.1:4321` by default, and builds the frontend bundle if it is missing or stale. `PORT=0` asks the OS for a free port.

---

## The graph

Lattice builds edges from the structure already in your notes:

| Edge type | Source |
|-----------|--------|
| **Wikilinks** | `[[note]]` references, directed. A link resolves to an exact note path first, then to a unique note name. |
| **Tags** | Shared frontmatter `tags:` entries, IDF-weighted so rare tags count more; tags on more than 50 notes are skipped. |
| **Folder** | Notes in the same folder; folders with more than 50 notes are skipped. |
| **Temporal** | Notes in the same folder whose explicit frontmatter `created` or `date` values are within 24 hours. File modification times are never used, so a fresh clone does not invent edges. |

At startup it computes PageRank, Louvain communities, connected components and clustering coefficients. Betweenness, eigenvector and HITS run on demand on a worker pool when the Data view asks for them. On vaults of 2,000 notes or more the first answer is a sampled estimate, marked approximate, and the exact values replace it when they are ready.

## The views

**Overview.** The opening screen draws the vault's main connected group on a server-computed ForceAtlas3 layout, lit by PageRank. *Smaller groups* and *No wikilinks* list what sits outside it. The crossing button narrows the view to the pair of communities joined by the most wikilinks. Hovering a note shows its outgoing links and backlinks; clicking selects it; double-clicking opens its neighborhood.

**Neighborhood.** Seeding a note shows its 1 to 3 hop neighborhood with the inspector: sanitized Markdown, PageRank rank, degree, community, neighbors, bridges, hubs and an Obsidian deep link. ForceAtlas 3 is the default layout; Fruchterman-Reingold, Circular, Concentric, Grid, Random and Noverlap are available.

**Bridges** shows two communities side by side and the wikilinks that cross between them.

**Reader** shows a note's text with its links in the margin, in document order. Wikilinks open the linked note in place.

**Path** finds every shortest directed route between two notes and steps through them.

**Data** is a virtualized table of every note, sortable on any metric, filterable by title and folder, with CSV export that neutralizes spreadsheet formula prefixes.

Every view's state is in the URL, so Back and Forward walk your exploration and a link reopens the same view.

`?gpu=0`, `?gpu=1` or `?gpu=2` pins the overview's rendering tier (2 is the lightest); without it, Lattice picks a tier from measured frame times.

## Startup cache

The first start parses the vault and writes a snapshot. Later starts serve that snapshot within milliseconds and revalidate in the background: if the vault or the code changed, Lattice rebuilds, swaps the graph and tells open pages to reload it. The cache also keeps the full-vault layout and the exact extended metrics.

The cache lives in a per-user directory: `$LATTICE_CACHE_DIR`, else an absolute `$XDG_CACHE_HOME/lattice`, else `~/Library/Caches/lattice` on macOS or `~/.cache/lattice` elsewhere. Directories are created `0700` and files `0600`; a cache directory or file that is a symlink, owned by another user, or readable by others is ignored. `LATTICE_NO_CACHE=1` turns the cache off.

## ForceAtlas3

ForceAtlas3 is a `Float32Array` reimplementation of ForceAtlas2 with Barnes-Hut repulsion, per-node adaptive speed and optional LinLog mode. The server runs it once per vault in a worker and caches the result for the overview; the browser runs it in a Web Worker for neighborhoods. Source: [`apps/lattice/src/core/forceatlas3.ts`](apps/lattice/src/core/forceatlas3.ts) (813 lines, no runtime dependencies).

## Project structure

```
apps/lattice/
  serve.ts                   Local loopback HTTP server (`bun run local`)
  src/core/                  Parser, graph builder, metrics, ForceAtlas3, snapshot cache
  src/shared/                Wire types and validators shared by server and browser
  src/frontend/              Browser app: overview, views, Markdown sanitizer, fonts
  tests/                     Unit, HTTP transport and security tests
scripts/                     Import boundaries and invariant lint
```

## Development

```sh
bun install --frozen-lockfile
bun run verify               # boundaries, lint, typecheck, build, tests
bun run local ~/path/to/vault
```

`bun run verify` is the gate CI runs. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Security and network surface

See [SECURITY.md](SECURITY.md) for the full local security model and how to report a vulnerability.

- **Loopback only.** The server binds `127.0.0.1` and never listens on LAN interfaces. For remote access, put your own authenticated TLS proxy or SSH tunnel in front of it.
- **DNS rebinding and cross-origin defense.** Every request must name `127.0.0.1:<port>` or `localhost:<port>` in `Host`. API routes reject cross-origin `Origin` and `Sec-Fetch-Site` with `403`. Every response carries `Cross-Origin-Resource-Policy: same-origin`.
- **No third-party requests.** Every response sets `Content-Security-Policy` with `script-src 'self'` and `img-src 'self'`. The Recursive and Geist fonts are served from the app itself under the SIL Open Font License (texts in `apps/lattice/src/frontend/fonts/`). Remote images in notes are removed before rendering, and external links open in a new tab with `rel="noopener noreferrer"`.

## Limitations

- **No live file watcher.** Lattice notices vault changes when it starts (and revalidates a cached snapshot then). Restart `bun run local` after editing notes.
- **Frontmatter tags only.** Inline `#tags` in note bodies are not graph edges.
- **Large notes are cut.** Notes are read up to 2 MiB; the Reader and inspector say when a note was cut.
- **Desktop first.** The WebGL views, the inspector and the Data table are built for desktop screens and keyboard shortcuts (`Cmd+K`, `Cmd+Shift+D`, `Cmd+\`).

## License

MIT. See [LICENSE](LICENSE).
