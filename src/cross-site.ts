const protectedPath = (pathname: string) =>
  pathname === "/graphql" ||
  /^\/(?:asap|balanced|flex|priority|standard)?\/?v1\//.test(pathname);

/** Reject cross-site browser calls before any API routing or upgrades. */
export function crossSiteBlocked(req: Request): boolean {
  const url = new URL(req.url);
  const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (!protectedPath(url.pathname) && !upgrade) return false;

  const site = req.headers.get("sec-fetch-site")?.toLowerCase();
  if (site) {
    // Vite's dev proxy forwards the browser's same-origin/sec-fetch metadata.
    if (site === "same-origin" || site === "none") return false;
    if (site === "cross-site" || site === "same-site") {
      return upgrade || !["GET", "HEAD"].includes(req.method);
    }
  }

  const origin = req.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).host !== req.headers.get("host");
    } catch {
      return true;
    }
  }
  return false;
}
