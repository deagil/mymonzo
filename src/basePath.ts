/** URL prefix this instance is served under, e.g. `/dylan`. Empty when served at the root. */
export function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "/") return "";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const path = withSlash.replace(/\/+$/, "");
  if (path.includes("..") || path.includes("//") || !/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(path)) {
    throw new Error(`BASE_PATH must be a simple URL path such as /dylan (got ${JSON.stringify(raw)}).`);
  }
  return path;
}

/** Join the base path with an app path (`/api/session` → `/dylan/api/session`). */
export function withBasePath(basePath: string, path: string): string {
  if (!basePath) return path.startsWith("/") ? path : `/${path}`;
  if (path === "/") return `${basePath}/`;
  return `${basePath}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * If `pathname` is under `basePath`, return the remainder (always starting with `/`).
 * `/dylan` itself becomes `/`. Returns undefined when the request is outside the prefix.
 */
export function stripBasePath(basePath: string, pathname: string): string | undefined {
  if (!basePath) return pathname || "/";
  if (pathname === basePath) return "/";
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length) || "/";
  return undefined;
}
