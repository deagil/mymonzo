import type { IncomingMessage } from "node:http";

/** First value of a possibly comma-separated proxy header. */
export function firstHeader(value: string | string[] | undefined): string {
  return String(value ?? "").split(",")[0]!.trim();
}

function hostnameAndPort(host: string): { hostname: string; port: string } {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end === -1) return { hostname: host.toLowerCase(), port: "" };
    const hostname = host.slice(0, end + 1).toLowerCase();
    const port = host[end + 1] === ":" ? host.slice(end + 2) : "";
    return { hostname, port };
  }
  const colon = host.lastIndexOf(":");
  if (colon !== -1 && host.indexOf(":") === colon) {
    return { hostname: host.slice(0, colon).toLowerCase(), port: host.slice(colon + 1) };
  }
  return { hostname: host.toLowerCase(), port: "" };
}

function defaultPort(proto: string): string {
  return proto === "https" ? "443" : "80";
}

/**
 * Compare an Origin host to the host this request is for.
 * A missing port on either side is treated as the default for that side's scheme, so
 * `umbrel.local:38310` matches `umbrel.local:38310` and `localhost` matches `localhost:80` on HTTP.
 */
export function hostsMatch(originHost: string, requestHost: string, originProto: string, requestProto: string): boolean {
  const origin = hostnameAndPort(originHost);
  const request = hostnameAndPort(requestHost);
  if (origin.hostname !== request.hostname) return false;
  // Some proxies send X-Forwarded-Host / Host without the public port. Hostname match is then enough:
  // the browser still sets Origin, so a different site cannot pass this check.
  if (!request.port) return true;
  const originPort = origin.port || defaultPort(originProto);
  const requestPort = request.port || defaultPort(requestProto);
  return originPort === requestPort;
}

/** Public host of this request: X-Forwarded-Host when TRUST_PROXY is on, otherwise Host. */
export function requestHost(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = firstHeader(req.headers["x-forwarded-host"]);
    if (forwarded) return forwarded;
  }
  return firstHeader(req.headers.host);
}

/** Public scheme of this request: X-Forwarded-Proto when TRUST_PROXY is on, otherwise the socket. */
export function requestProto(req: IncomingMessage, trustProxy: boolean): "http" | "https" {
  if (trustProxy) {
    const forwarded = firstHeader(req.headers["x-forwarded-proto"]).toLowerCase();
    if (forwarded === "https" || forwarded === "http") return forwarded;
  }
  return "encrypted" in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted) ? "https" : "http";
}

const HOST_RE = /^[A-Za-z0-9.-]+(:\d+)?$|^\[[0-9A-Fa-f:.]+\](:\d+)?$/;

/** Origin the browser used, for OAuth redirect URLs and the MCP URL shown in Settings. */
export function publicOrigin(req: IncomingMessage, trustProxy: boolean, publicBaseUrl?: string): string | null {
  if (publicBaseUrl) return publicBaseUrl;
  const host = requestHost(req, trustProxy);
  if (!HOST_RE.test(host)) return null;
  return `${requestProto(req, trustProxy)}://${host}`;
}

/**
 * Reject cross-site state-changing requests (on top of SameSite=Lax cookies).
 * When TRUST_PROXY is set, Host / scheme come from X-Forwarded-Host and X-Forwarded-Proto.
 */
export function sameOriginRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(Array.isArray(origin) ? origin[0]! : origin);
    const proto = requestProto(req, trustProxy);
    if (url.protocol !== `${proto}:`) return false;
    const originProto = url.protocol === "https:" ? "https" : "http";
    return hostsMatch(url.host, requestHost(req, trustProxy), originProto, proto);
  } catch {
    return false;
  }
}
