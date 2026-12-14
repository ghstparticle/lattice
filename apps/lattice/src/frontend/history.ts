/**
 * Browser history for the app's URL state. A change to one of the navigation keys is a
 * step the reader can go Back to; anything else (depth, edge filters) replaces the
 * current entry, as do a Data row selection and a route rank. While the app is re-applying a URL it was given (a page load, Back or
 * Forward) nothing is pushed, so a direct link lands as exactly one entry.
 */
export const NAVIGATION_KEYS = ["seed", "view", "note", "scope", "pair", "from", "to", "folder"] as const;

let restoring = false;

/** Run `apply` as a restore of the current URL: its URL writes replace, never push. */
export function asRestore<T>(apply: () => T): T {
  const outer = restoring;
  restoring = true;
  try {
    return apply();
  } finally {
    restoring = outer;
  }
}

/** Write `next` to history relative to `current`. Returns what it did. */
export function commitUrl(
  history: Pick<History, "pushState" | "replaceState">,
  current: URL,
  next: URL,
): "push" | "replace" | "none" {
  if (next.href === current.href) return "none";
  const navigated = NAVIGATION_KEYS.some((key) => current.searchParams.get(key) !== next.searchParams.get(key));
  if (navigated && !restoring) {
    history.pushState({ lattice: true }, "", next);
    return "push";
  }
  history.replaceState({ lattice: true }, "", next);
  return "replace";
}
