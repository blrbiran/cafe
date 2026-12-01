/**
 * #266: which web build a page runs vs which one the daemon serves. An open tab keeps the bundle it
 * loaded (its HTML is not re-fetched until a reload, and the JS is cached immutably), so after a
 * rebuild + daemon restart the page can be older than the server without any request failing.
 */

/** The module entry script an index.html loads (`/index-<hash>.js`), if any. */
export function entryScriptOf(html: string): string | undefined {
  return /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/.exec(html)?.[1];
}

const pathOf = (src: string) => {
  try {
    return new URL(src, "http://page.invalid").pathname;
  } catch {
    return src;
  }
};

/** True only when both builds are known and differ (no banner on a dev server or an old daemon). */
export function pageIsStale(loaded: string | undefined, served: string | undefined): boolean {
  if (!loaded || !served) return false;
  return pathOf(loaded) !== pathOf(served);
}

/** The entry script this page was started from (read once; the DOM keeps the original tag). */
export function loadedEntryScript(): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute("src") ?? undefined;
}
