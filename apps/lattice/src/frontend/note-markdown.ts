import DOMPurify from "dompurify";
import { marked } from "marked";
import { WIKILINK_RE, escapeHtml, mapMarkdownOutsideCode, parseWikilink, stripFrontmatter } from "../shared/wire";


/**
 * Rewrite `[[target#heading|alias]]` into `<a href="[[target]]">alias</a>` using the
 * shared wikilink grammar. Code spans and fenced blocks are left literal.
 */
export function prepareWikilinks(markdown: string): string {
  return mapMarkdownOutsideCode(markdown, (text) =>
    text.replace(WIKILINK_RE, (match, inner: string) => {
      const link = parseWikilink(inner);
      if (!link) return match;
      return `<a href="[[${escapeHtml(link.target)}]]">${escapeHtml(link.label)}</a>`;
    }));
}

/**
 * Note text → HTML before sanitization. Frontmatter is dropped here, so the Reader and
 * the Inspector both render the body only. Exported for tests; never insert this unsanitized.
 */
export function renderNoteHtmlUnsafe(noteText: string): string {
  return marked.parse(prepareWikilinks(stripFrontmatter(noteText).body), {
    breaks: true, gfm: true, async: false,
  }) as string;
}

export function isAllowedUrl(
  value: string,
  image: boolean,
  baseUri: string = typeof document !== "undefined" ? document.baseURI : "http://127.0.0.1/",
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // These anchors are intercepted by wikilinkHandler, never used for navigation.
  if (!image && /^\[\[[^\]\r\n]+\]\]$/.test(trimmed)) return true;
  try {
    // Validate the browser-parsed URL after DOMPurify has decoded HTML entities.
    const baseOrigin = new URL(baseUri).origin;
    const parsed = new URL(trimmed, baseUri);
    if (image) {
      // Block remote http(s) and protocol-relative image URLs so viewing untrusted
      // notes never initiates third-party network requests. Only same-origin
      // local/relative assets are permitted.
      if (/^(?:https?:)?\/\//i.test(trimmed)) return false;
      if (baseOrigin === "null") return false;
      // Never let a note make the browser call the local API: an <img> pointing at
      // /api/events holds a connection open forever, and six of them exhaust
      // Chrome's per-host pool and hang the app.
      if (/^\/api(?:\/|$)/i.test(parsed.pathname)) return false;
      return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === baseOrigin;
    }
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

/** The only boundary for rendering untrusted vault note text (frontmatter dropped) into the live DOM. */
export function renderNoteMarkdown(noteText: string): DocumentFragment {
  const html = renderNoteHtmlUnsafe(noteText);
  const sanitized = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      "a", "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
      "strong", "em", "del", "blockquote", "ul", "ol", "li", "pre", "code",
      "table", "thead", "tbody", "tr", "th", "td", "img",
    ],
    ALLOWED_ATTR: ["href", "src", "alt", "title", "start", "align"],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  const fragment = sanitized ?? document.createDocumentFragment();
  hardenNoteFragment(fragment);
  return fragment;
}

/**
 * Post-sanitize pass over the rendered note. Only removes or sets attributes;
 * never reparses sanitized HTML.
 * - Tightens DOMPurify's defaults (which permit data: images) to an explicit
 *   protocol allowlist and blocks external and /api/ image URLs.
 * - Opens external http(s) links in a new tab with rel="noopener noreferrer".
 * - Makes every <pre> keyboard-focusable so horizontally scrollable code blocks
 *   pass axe `scrollable-region-focusable`.
 */
export function hardenNoteFragment(fragment: Pick<ParentNode, "querySelectorAll">): void {
  fragment.querySelectorAll("[href], [src]").forEach((element) => {
    for (const attribute of ["href", "src"]) {
      const value = element.getAttribute(attribute);
      if (value !== null && !isAllowedUrl(value, attribute === "src")) {
        element.removeAttribute(attribute);
      }
    }
    // External pages open in a new tab, so a click never navigates Lattice away, and
    // they get no window.opener or Referer.
    if (/^\s*https?:/i.test(element.getAttribute("href") ?? "")) {
      element.setAttribute("target", "_blank");
      element.setAttribute("rel", "noopener noreferrer");
    }
  });
  fragment.querySelectorAll("pre").forEach((pre) => pre.setAttribute("tabindex", "0"));
}

/** True when the server cut the note at its 2 MiB read limit (`X-Truncated: 1`). */
export function isTruncatedNote(response: Pick<Response, "headers">): boolean {
  return response.headers.get("X-Truncated") === "1";
}

/** The notice shown above a note the server cut at its read limit. */
export function truncationNotice(): HTMLParagraphElement {
  return Object.assign(document.createElement("p"), {
    className: "note-truncated",
    textContent: "Showing the first 2 MiB of this note.",
  });
}
