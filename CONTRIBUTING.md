# Contributing to Lattice

Contributions are welcome. Small fixes (typos, docs, an obvious bug with a test) can go straight to a pull request. For anything larger, such as a new view, a behavior change, a new dependency or a refactor, open an issue first so we can agree on the approach.

## Prerequisites

- [Bun](https://bun.sh) `1.4.4` or newer (`bun install --frozen-lockfile`)

## Required verification gates

Every pull request must pass the same gates CI runs:

```sh
bun run check:boundaries   # import boundaries between core, shared and frontend
bun run lint               # invariant lint (safe innerHTML, no external URLs, validated API reads)
bun run typecheck          # strict tsc --noEmit
bun run build              # frontend bundle
bun run test               # unit, HTTP transport and security tests
```

`bun run verify` runs all five in sequence.

## Invariants to preserve

- **Local only:** the server binds `127.0.0.1`, validates `Host`, `Origin` and `Sec-Fetch-*`, and serves the CSP in `apps/lattice/src/shared/security-headers.json`. `SECURITY.md` must keep describing that CSP exactly; a test checks it.
- **No third-party requests:** no remote fonts, scripts, stylesheets or images. Rendered notes go through the DOMPurify allowlist in `apps/lattice/src/frontend/note-markdown.ts`.
- **Untrusted vault content:** frontmatter is data, never evaluated. Changes to the YAML fast path need the differential fuzz in `apps/lattice/tests/yaml-fuzz.ts` to stay green.
- **Tests for behavior:** every behavior change comes with a test, and a bug fix comes with a test that fails without it.

## Security issues

Do not open a public issue or pull request for a security vulnerability. Report it privately following [SECURITY.md](SECURITY.md).

## License

By submitting a contribution you agree that it is licensed under the [MIT License](LICENSE), and that you have the right to submit it.
