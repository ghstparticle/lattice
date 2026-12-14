# Security Policy

## Local Security Model

Lattice is a single-user, local-only tool. It reads a private Obsidian Markdown vault from disk and shows it in a browser on the same machine.

### Network Perimeter & DNS Rebinding Protection

- **Loopback-only binding:** `apps/lattice/serve.ts` sets `hostname: "127.0.0.1"`, so the plain-HTTP server is never reachable from LAN interfaces. For remote access, put an authenticated TLS-terminating reverse proxy or SSH tunnel in front of it.
- **Host validation:** Every request must present a `Host` header matching `127.0.0.1:<port>` or `localhost:<port>` (case-insensitive hostname, exact port). A missing or forged `Host` gets `403 Forbidden`, which blocks DNS rebinding from external pages.
- **Cross-origin API guards:** Requests to `/api/*` reject any `Origin` other than `http://127.0.0.1:<port>` or `http://localhost:<port>`, any `Sec-Fetch-Site` other than `same-origin` or `none`, and any `Sec-Fetch-Dest` other than `empty`, with `403 Forbidden`. Only `GET` and `HEAD` are accepted.
- **Resource isolation:** All responses include `Cross-Origin-Resource-Policy: same-origin`.

### Content Security Policy & Zero Third-Party Requests

- **Strict CSP:** All responses, including error responses, emit:
  `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
- **Additional headers:** All responses emit `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.
- **Zero third-party UI requests:** No remote fonts, scripts or stylesheets are loaded; the Recursive and Geist fonts are served by the app from an explicit allowlist. In rendered notes (`apps/lattice/src/frontend/note-markdown.ts`), external `http://`, `https://` and protocol-relative image URLs are removed, so opening an untrusted note cannot trigger a third-party request or tracking pixel. Links (`https://`, `http://`, `mailto:`, relative paths and wikilinks) keep working; external ones open in a new tab with `rel="noopener noreferrer"`.

### Untrusted Vault Content Hardening

- **YAML data only:** Frontmatter is parsed as YAML data, never evaluated. Lattice uses Bun's YAML parser only for inputs where it is known to agree with the `yaml` package, and `yaml` otherwise.
- **Sanitized Markdown rendering:** Notes pass through `DOMPurify` with an explicit tag and attribute allowlist and URL scheme validation before they reach the DOM.
- **Symlink containment:** The vault scan indexes regular `.md` files only and does not follow symbolic links, whether they point inside or outside the vault. Each listed path is still resolved to its real path and dropped if it lands outside the real vault root, which covers a file swapped for a symlink after the scan. Note reads (`/api/note`) serve only indexed notes, resolve the real path again on every request, and refuse anything outside the real vault root or anything that is not a regular file.
- **Bounded reads:** `/api/note` reads at most 2 MiB of a note and marks a cut note with `X-Truncated: 1`; files with a NUL byte in their first 8 KiB are treated as binary and never indexed or served.
- **CSV export safety:** Data view CSV exports neutralize leading spreadsheet formula triggers (`=`, `+`, `-`, `@`, tab, carriage return) with a leading single quote.

### Snapshot Cache

Lattice keeps a snapshot of the parsed vault, its layout and its extended metrics so later starts are fast. The snapshot contains note titles, paths, frontmatter and links, so it is kept private:

- **Per-user location:** `$LATTICE_CACHE_DIR`, else an absolute `$XDG_CACHE_HOME/lattice`, else `~/Library/Caches/lattice` (macOS) or `~/.cache/lattice`. Never a shared temporary directory. `LATTICE_NO_CACHE=1` disables it.
- **Private modes:** Cache directories are created `0700` and files `0600`, written to a fresh temporary file and renamed into place.
- **Refused when tampered with:** A cache directory or file that is a symlink, owned by another user, or accessible to group or others is ignored and the vault is rebuilt from disk. A snapshot whose header, key or arrays fail validation is also ignored.

## Reporting a Vulnerability

Do not open a public issue, pull request or discussion for a security problem.

Report it through GitHub's [private vulnerability reporting](https://github.com/ghstparticle/lattice/security/advisories/new) for this repository. If private reporting is unavailable, email `security@ghstparticle.com`. Include the affected file or endpoint, a description, reproduction steps (a sample note or request helps), and your assessment of the impact. We aim to acknowledge reports within 72 hours, and we will coordinate a fix and a disclosure date with you.

## Supported Versions

Lattice is pre-1.0. Only the latest commit on `main` gets security fixes.

## Audit Status

Lattice has not been audited by a third party. It has strict TypeScript, import-boundary and invariant lint gates, HTTP transport and hardening tests, and a differential YAML fuzz. Use it at your own risk.
