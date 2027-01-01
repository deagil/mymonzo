import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { withBasePath } from "../basePath.js";
import { webhookUrl, type AppConfig } from "../config.js";
import type { ReauthScheduler } from "../reauth.js";
import type { NotificationHub } from "../db/notifications.js";
import type { SyncScheduler } from "../db/sync.js";
import type { Logger } from "../handlers/types.js";
import type { MonzoClient } from "../monzo/client.js";
import { MonzoApiError, NotAuthenticatedError } from "../monzo/errors.js";
import { accountLabel, ensureWebhooks, resolveAccounts } from "../monzo/accounts.js";
import { buildAuthorizationUrl, exchangeAuthorizationCode, generateState } from "../monzo/oauth.js";
import type { SearchFilters } from "../mcp/tools.js";
import { importMonzoExport, resolveImportAccount } from "../import/importer.js";
import type { Pool } from "../db/pool.js";
import { MIN_PASSWORD_LENGTH, SettingsError, type InstanceSettings } from "../settings.js";
import { readBody, send, type RouteHandler } from "../server/webhookServer.js";
import type { TokenStore } from "../store/tokenStore.js";
import type { WebAuth } from "./auth.js";
import { parseCookies } from "./auth.js";
import { publicOrigin as requestPublicOrigin, sameOriginRequest } from "./csrf.js";
import { RANGES, type DashboardQueries, type RangeKey } from "./queries.js";

export const OAUTH_CALLBACK_PATH = "/oauth/callback";
const OAUTH_STATE_COOKIE = "mm_oauth_state";
/** Monzo only returns more than 90 days of history in this window after OAuth. */
export const FULL_HISTORY_WINDOW_MS = 5 * 60_000;

/** The browser app lives in web/ at the project root (same relative path from src/ and dist/). */
export const DEFAULT_STATIC_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

export interface WebDeps {
  config: AppConfig;
  /** Settings from the setup wizard. Without it, nothing can be changed from the browser. */
  settings?: InstanceSettings;
  auth: WebAuth;
  monzo: MonzoClient;
  tokenStore: TokenStore;
  log: Logger;
  /** Undefined without DATABASE_URL. */
  queries?: DashboardQueries;
  /** Read-write pool, for imports. */
  pool?: Pool;
  scheduler?: SyncScheduler;
  hub?: NotificationHub;
  staticDir?: string;
  /** Whether the MCP endpoint can be enabled (there is a database). */
  mcpAvailable?: boolean;
  reauth?: ReauthScheduler;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location, "Cache-Control": "no-store", ...headers });
  res.end();
}

function htmlMessage(res: ServerResponse, status: number, title: string, message: string, basePath = "") {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const css = withBasePath(basePath, "/styles.css");
  const home = `${withBasePath(basePath, "/")}#/settings`;
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
    `<title>${esc(title)}</title><link rel="stylesheet" href="${css}">` +
    `<main class="message-page"><h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="${home}">Back to settings</a></p></main>`;
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

function sameOrigin(req: IncomingMessage, trustProxy: boolean): boolean {
  return sameOriginRequest(req, trustProxy);
}

function fullHistoryWindowOpen(oauthAt: string | undefined, now = Date.now()): boolean {
  if (!oauthAt) return false;
  const started = Date.parse(oauthAt);
  return Number.isFinite(started) && now - started < FULL_HISTORY_WINDOW_MS && now >= started;
}

const num = (v: string | null) => (v === null || v === "" || Number.isNaN(Number(v)) ? undefined : Number(v));
const str = (v: string | null) => (v === null || v === "" ? undefined : v);

export function filtersFromQuery(params: URLSearchParams): SearchFilters {
  const direction = params.get("direction");
  const status = params.get("status");
  return {
    text: str(params.get("q"))?.slice(0, 200),
    category: str(params.get("category")),
    from: str(params.get("from")),
    to: str(params.get("to")),
    min_amount: num(params.get("min")),
    max_amount: num(params.get("max")),
    direction: direction === "in" || direction === "out" ? direction : undefined,
    status: status === "pending" || status === "settled" || status === "declined" ? status : undefined,
    include_pot_transfers: params.get("pots") !== "0",
    account_id: str(params.get("account")),
    limit: num(params.get("limit")),
    offset: num(params.get("offset")),
  };
}

export function createWebRoutes(deps: WebDeps): RouteHandler {
  const staticDir = resolve(deps.staticDir ?? DEFAULT_STATIC_DIR);
  const { config, auth, monzo, log } = deps;
  const basePath = config.basePath ?? "";
  const pathTo = (path: string) => withBasePath(basePath, path);

  async function lastSyncAt(): Promise<string | null> {
    if (!deps.queries) return null;
    const rows = await deps.queries.syncState();
    const times = rows.map((r: { last_sync_at?: Date | string | null }) => r.last_sync_at).filter(Boolean) as Array<Date | string>;
    if (!times.length) return null;
    return times.map((t) => (t instanceof Date ? t.toISOString() : String(t))).sort().at(-1) ?? null;
  }

  async function monzoStatus() {
    if (!config.oauth.clientId || !config.oauth.clientSecret) return { state: "no_client" as const };
    const tokens = await deps.tokenStore.load();
    if (!tokens) return { state: "not_connected" as const };
    try {
      const accounts = (await resolveAccounts(monzo, config)).map((a) => ({ id: a.id, type: a.type, name: accountLabel(a) }));
      if (deps.settings && (!deps.settings.approvedAt() || deps.settings.awaitingApproval())) {
        await deps.settings.recordApproval(new Date().toISOString());
      }
      return { state: "connected" as const, user_id: tokens.user_id, accounts };
    } catch (err) {
      if (err instanceof MonzoApiError && err.needsAppApproval) {
        // First-time approval after OAuth is expected. After a previous successful approval, the same
        // error means the 90-day window has ended (or the user revoked the client).
        if (deps.settings?.approvedAt() && !deps.settings.awaitingApproval()) await deps.reauth?.notifyExpired();
        return { state: "needs_approval" as const };
      }
      if (err instanceof NotAuthenticatedError || (err instanceof MonzoApiError && err.isUnauthorized)) {
        if (deps.settings?.approvedAt()) await deps.reauth?.notifyExpired();
        return { state: "expired" as const };
      }
      return { state: "error" as const, error: err instanceof Error ? err.message : String(err) };
    }
  }


  function expectedWebhookUrl(): string | null {
    try {
      return webhookUrl(config);
    } catch {
      return null;
    }
  }

  /**
   * Where Monzo should send the browser back after login: PUBLIC_BASE_URL if set, otherwise the
   * address this page was opened on (e.g. http://localhost:3000 when running locally).
   */
  function publicOrigin(req: IncomingMessage): string | null {
    return requestPublicOrigin(req, config.trustProxy, config.publicBaseUrl);
  }

  function proxyAuth(): boolean {
    return config.authMode === "proxy";
  }

  function connectStatus(tokensPresent: boolean) {
    const oauthAt = deps.settings?.oauthAt();
    const importedAt = deps.settings?.fullHistoryImportedAt();
    const history = deps.settings?.fullHistoryStatus() ?? null;
    const windowOpen = fullHistoryWindowOpen(oauthAt);
    return {
      oauth_at: oauthAt ?? null,
      window_open: windowOpen,
      window_ms: FULL_HISTORY_WINDOW_MS,
      full_history_status: history,
      full_history_imported_at: importedAt ?? null,
      verified: Boolean(deps.settings?.fullHistoryVerified()),
      needs_full_history: tokensPresent && !deps.settings?.fullHistoryVerified(),
    };
  }

  function redirectUri(req: IncomingMessage): string | null {
    const origin = publicOrigin(req);
    return origin ? `${origin}${pathTo(OAUTH_CALLBACK_PATH)}` : null;
  }

  const settingsLocked = () => ({
    monzo_client: deps.settings?.fromEnv.monzoClient ?? true,
    password: proxyAuth() || (deps.settings?.fromEnv.password ?? true),
    agent_token: deps.settings?.fromEnv.agentToken ?? true,
  });

  async function serveStatic(res: ServerResponse, pathname: string): Promise<boolean> {
    const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
    const file = resolve(staticDir, rel);
    if (!file.startsWith(staticDir + sep)) return false;
    const type = MIME[extname(file)];
    if (!type) return false;
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
    if (rel === "index.html" && basePath) {
      const html = body.toString("utf8")
        .replaceAll('href="/', `href="${basePath}/`)
        .replaceAll('src="/', `src="${basePath}/`);
      body = Buffer.from(html);
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": type,
      "Content-Length": body.length,
      "Cache-Control": type.startsWith("text/html") ? "no-cache" : "public, max-age=300",
    });
    res.end(body);
    return true;
  }

  const handle: RouteHandler = async (req, res, url) => {
    const { pathname } = url;
    const method = req.method ?? "GET";

    // ---- Session ---------------------------------------------------------
    if (pathname === "/api/session" && method === "GET") {
      const setupRequired = !proxyAuth() && (deps.settings?.needsPassword ?? false);
      const authenticated = proxyAuth() || (!setupRequired && auth.isAuthenticated(req));
      json(res, 200, {
        enabled: true,
        setup_required: setupRequired,
        authenticated,
        auth_mode: config.authMode,
        database: Boolean(deps.queries),
        // Logged in, but Monzo isn't connected yet: the browser offers the setup steps.
        monzo_ready: authenticated ? Boolean(config.oauth.clientId && config.oauth.clientSecret && (await deps.tokenStore.load())) : undefined,
      });
      return true;
    }
    // First run: claim the install with the code from the server logs, and choose a password.
    if (pathname === "/api/setup" && method === "POST") {
      const settings = deps.settings;
      if (proxyAuth() || !settings?.needsPassword) return json(res, 409, { error: "This server is already set up. Log in instead." }), true;
      if (!sameOrigin(req, config.trustProxy)) return json(res, 403, { error: "Cross-site request refused" }), true;
      const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
      const code = typeof body.code === "string" ? body.code : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (password.length < MIN_PASSWORD_LENGTH) return json(res, 400, { error: `Choose a password of at least ${MIN_PASSWORD_LENGTH} characters.` }), true;
      const outcome = await auth.attempt(req, () => settings.checkSetupCode(code));
      if (outcome === "locked") return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." }), true;
      if (outcome === "wrong") {
        await new Promise((r) => setTimeout(r, 500));
        return json(res, 401, { error: "That setup code is not right. Check the server logs for the current one." }), true;
      }
      await settings.setPassword(password);
      log.info("setup: web password chosen");
      json(res, 200, { ok: true }, { "Set-Cookie": auth.sessionCookie() });
      return true;
    }
    if (pathname === "/api/login" && method === "POST") {
      if (!proxyAuth() && deps.settings?.needsPassword) return json(res, 409, { error: "Finish setting up first.", setup_required: true }), true;
      if (!sameOrigin(req, config.trustProxy)) return json(res, 403, { error: "Cross-site request refused" }), true;
      const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
      const outcome = await auth.attemptLogin(req, typeof body.password === "string" ? body.password : "");
      if (outcome === "locked") return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." }), true;
      if (outcome === "wrong") {
        await new Promise((r) => setTimeout(r, 500));
        return json(res, 401, { error: "Wrong password." }), true;
      }
      json(res, 200, { ok: true }, { "Set-Cookie": auth.sessionCookie() });
      return true;
    }
    if (pathname === "/api/logout" && method === "POST") {
      if (!sameOrigin(req, config.trustProxy)) return json(res, 403, { error: "Cross-site request refused" }), true;
      if (proxyAuth()) return json(res, 200, { ok: true }), true;
      json(res, 200, { ok: true }, { "Set-Cookie": auth.clearCookie() });
      return true;
    }

    const isApi = pathname.startsWith("/api/");
    const isOAuth = pathname === "/oauth/start" || pathname === OAUTH_CALLBACK_PATH;
    if (!isApi && !isOAuth) {
      return method === "GET" || method === "HEAD" ? serveStatic(res, pathname) : false;
    }

    // ---- Everything below needs a session -------------------------------------
    if (!proxyAuth() && (deps.settings?.needsPassword || !auth.isAuthenticated(req))) {
      if (isOAuth) return redirect(res, pathTo("/")), true;
      return json(res, 401, { error: "Not logged in" }), true;
    }
    if (method !== "GET" && !sameOrigin(req, config.trustProxy)) return json(res, 403, { error: "Cross-site request refused" }), true;

    // ---- Monzo OAuth in the browser ---------------------------------------------
    if (pathname === "/oauth/start" && method === "GET") {
      if (!config.oauth.clientId || !config.oauth.clientSecret) {
        htmlMessage(res, 400, "Monzo client not set up", "Add your Monzo API client's ID and secret in setup first.", basePath);
        return true;
      }
      const redirectTo = redirectUri(req);
      if (!redirectTo) {
        htmlMessage(res, 400, "Unknown address", "Set PUBLIC_BASE_URL on the server to the address you open this page on.", basePath);
        return true;
      }
      // Where to land afterwards: the setup steps or the settings page.
      const next = url.searchParams.get("next") === "setup" ? "setup" : "settings";
      const state = generateState();
      redirect(res, buildAuthorizationUrl({ ...config.oauth, redirectUri: redirectTo }, state), {
        "Set-Cookie": auth.cookie(OAUTH_STATE_COOKIE, auth.signValue(`${state}:${next}`, 15 * 60_000), 15 * 60_000),
      });
      return true;
    }
    if (pathname === OAUTH_CALLBACK_PATH && method === "GET") {
      const [expectedState, next = "settings"] = (auth.verifyValue(parseCookies(req.headers.cookie)[OAUTH_STATE_COOKIE]) ?? "").split(":");
      const clear = { "Set-Cookie": auth.clearCookie(OAUTH_STATE_COOKIE) };
      if (!expectedState || url.searchParams.get("state") !== expectedState) {
        res.setHeader("Set-Cookie", clear["Set-Cookie"]);
        htmlMessage(res, 400, "Login failed", "The login link expired or did not match. Start again from settings.", basePath);
        return true;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        htmlMessage(res, 400, "Login failed", `Monzo returned: ${url.searchParams.get("error") ?? "no code"}`, basePath);
        return true;
      }
      try {
        const tokens = await exchangeAuthorizationCode({ ...config.oauth, redirectUri: redirectUri(req)! }, code);
        await deps.tokenStore.save(tokens);
        await deps.settings?.recordOauth(new Date().toISOString());
        await deps.settings?.markAwaitingApproval(true);
        log.info("connected Monzo account via web", { user_id: tokens.user_id });
      } catch (err) {
        log.error("oauth code exchange failed", { error: err instanceof Error ? err.message : String(err) });
        htmlMessage(res, 502, "Login failed", "Could not exchange the code with Monzo. Check the client secret, and the server logs.", basePath);
        return true;
      }
      redirect(res, `${pathTo("/")}#/${next === "setup" ? "setup" : "settings"}?connected=1`, clear);
      return true;
    }

    // ---- API ------------------------------------------------------------------
    if (pathname === "/api/status" && method === "GET") {
      const monzoState = await monzoStatus();
      const expectedHook = expectedWebhookUrl();
      const hookAccounts = monzoState.state === "connected"
        ? await Promise.all(monzoState.accounts.map(async (a) => {
          const hooks = await monzo.listWebhooks(a.id).catch(() => null);
          return { id: a.id, name: a.name, registered: Boolean(expectedHook && hooks?.some((w) => w.url === expectedHook)), error: hooks === null };
        }))
        : [];
      json(res, 200, {
        monzo: monzoState,
        webhook: {
          expected_url_set: Boolean(expectedHook),
          registered: hookAccounts.length > 0 && hookAccounts.every((a) => a.registered),
          accounts: hookAccounts,
        },
        oauth: {
          client_id: config.oauth.clientId || null,
          configured: Boolean(config.oauth.clientId && config.oauth.clientSecret),
          redirect_uri: redirectUri(req),
        },
        reauth: deps.reauth
          ? deps.reauth.snapshot(await lastSyncAt(), {
            connected: monzoState.state === "connected",
            needsApproval: monzoState.state === "needs_approval" || monzoState.state === "expired",
          })
          : null,
        locked: settingsLocked(),
        connect: connectStatus(Boolean(await deps.tokenStore.load())),
        database: Boolean(deps.queries),
        sync: deps.queries ? await deps.queries.syncState() : [],
        sync_interval_minutes: config.syncIntervalMinutes,
        agent: {
          available: Boolean(deps.mcpAvailable),
          mcp_enabled: Boolean(deps.mcpAvailable && (deps.settings?.agentEnabled ?? config.agentApiToken)),
          mcp_url: `${publicOrigin(req) ?? ""}${pathTo("/mcp")}`,
          tokens: deps.settings?.listAgentTokens() ?? [],
          /** Tokens can be made and revoked here (not when settings come only from the environment). */
          manageable: Boolean(deps.settings),
        },
      });
      return true;
    }
    if (pathname === "/api/webhook" && method === "POST") {
      const hookUrl = expectedWebhookUrl();
      if (!hookUrl) return json(res, 400, { error: "Set PUBLIC_BASE_URL and WEBHOOK_SECRET first." }), true;
      const accounts = await resolveAccounts(monzo, config);
      const results = await ensureWebhooks(monzo, accounts.map((a) => a.id), hookUrl);
      json(res, 200, { ok: true, results });
      return true;
    }

    // ---- Settings saved from the browser ----------------------------------------
    if (pathname === "/api/settings/monzo-client" && method === "POST") {
      if (!deps.settings) return json(res, 409, { error: "Settings can't be changed here." }), true;
      const body = await readJson(req);
      const changed = await deps.settings.setMonzoClient(String(body.client_id ?? ""), String(body.client_secret ?? ""));
      // Tokens belong to the client that issued them.
      if (changed) await deps.tokenStore.clear();
      log.info("setup: Monzo client saved", { client_id: config.oauth.clientId, changed });
      json(res, 200, { ok: true, client_id: config.oauth.clientId });
      return true;
    }
    if (pathname === "/api/settings/password" && method === "POST") {
      if (!deps.settings) return json(res, 409, { error: "Settings can't be changed here." }), true;
      const settings = deps.settings;
      const body = await readJson(req);
      const outcome = await auth.attempt(req, () => settings.checkPassword(String(body.current ?? "")));
      if (outcome === "locked") return json(res, 429, { error: "Too many attempts. Try again in 15 minutes." }), true;
      if (outcome === "wrong") return json(res, 403, { error: "Your current password is not right." }), true;
      await settings.setPassword(String(body.password ?? ""));
      log.info("web password changed");
      // The new password changes the session key: this browser gets a fresh session, others are logged out.
      json(res, 200, { ok: true }, { "Set-Cookie": auth.sessionCookie() });
      return true;
    }
    if (pathname === "/api/settings/agent-tokens" || pathname.startsWith("/api/settings/agent-tokens/")) {
      if (!deps.settings) return json(res, 409, { error: "Settings can't be changed here." }), true;
      if (!deps.mcpAvailable) return json(res, 503, { error: "Agent access needs the database." }), true;
      const settings = deps.settings;
      const id = pathname === "/api/settings/agent-tokens" ? undefined : decodeURIComponent(pathname.slice("/api/settings/agent-tokens/".length));
      if (!id && method === "GET") return json(res, 200, { tokens: settings.listAgentTokens() }), true;
      if (!id && method === "POST") {
        const body = await readJson(req);
        const { token, info } = await settings.createAgentToken(String(body.name ?? ""));
        log.info("agent token created", { id: info.id, name: info.name });
        return json(res, 200, { ok: true, token, ...info }), true;
      }
      if (!id && method === "DELETE") {
        await settings.revokeAllAgentTokens();
        log.info("agent tokens revoked", { all: true });
        return json(res, 200, { ok: true }), true;
      }
      if (id && method === "DELETE") {
        if (!(await settings.revokeAgentToken(id))) return json(res, 404, { error: "No such token." }), true;
        log.info("agent token revoked", { id });
        return json(res, 200, { ok: true }), true;
      }
      return json(res, 405, { error: "Method not allowed" }), true;
    }

    const queries = deps.queries;
    if (!queries) return json(res, 503, { error: "Set DATABASE_URL to enable the transactions database." }), true;

    if (pathname === "/api/sync" && method === "POST") {
      if (!deps.scheduler) return json(res, 503, { error: "Sync is not available." }), true;
      const body = await readJson(req);
      const full = body.full === true;
      if (full) await deps.settings?.markFullHistoryStarted();
      const summary = await deps.scheduler.runOnce({ full });
      const sync = await queries.syncState();
      if (full) {
        const windowOpen = fullHistoryWindowOpen(deps.settings?.oauthAt());
        if (summary.complete) await deps.settings?.recordFullHistory("ok");
        else if (!windowOpen) await deps.settings?.recordFullHistory("window_missed");
        else await deps.settings?.recordFullHistory("failed");
      }
      json(res, 200, { sync, connect: connectStatus(Boolean(await deps.tokenStore.load())) });
      return true;
    }
    if (pathname === "/api/import" && method === "POST") {
      if (!deps.pool) return json(res, 503, { error: "Imports need the database." }), true;
      const csv = await readBody(req, 64 * 1024 * 1024);
      const requested = url.searchParams.get("account") || undefined;
      if (requested && !/^acc_[A-Za-z0-9]+$/.test(requested)) return json(res, 400, { error: "Invalid account id" }), true;
      const target = await resolveImportAccount(deps.pool, requested, async () => (await resolveAccounts(monzo, config)).map((a) => a.id));
      const summary = await importMonzoExport(deps.pool, csv, target, { dryRun: url.searchParams.get("dry_run") === "1" });
      log.info("imported Monzo export", { ...summary, errors: summary.errors.length });
      json(res, 200, { ...summary, errors: summary.errors.slice(0, 50), error_count: summary.errors.length });
      return true;
    }
    if (pathname === "/api/dashboard" && method === "GET") {
      const r = url.searchParams.get("range") ?? "30d";
      const range = (r in RANGES ? r : "30d") as RangeKey;
      json(res, 200, await queries.dashboard(range, url.searchParams.get("account") || undefined));
      return true;
    }
    if (pathname === "/api/transactions" && method === "GET") {
      json(res, 200, await queries.transactions(filtersFromQuery(url.searchParams)));
      return true;
    }
    const txMatch = /^\/api\/transactions\/([A-Za-z0-9_]+)$/.exec(pathname);
    if (txMatch && method === "GET") {
      const tx = await queries.transaction(txMatch[1]!);
      json(res, tx ? 200 : 404, tx ?? { error: "Not found" });
      return true;
    }
    if (pathname === "/api/accounts" && method === "GET") {
      json(res, 200, { accounts: await queries.accounts() });
      return true;
    }
    if (pathname === "/api/categories" && method === "GET") {
      json(res, 200, { categories: await queries.categories() });
      return true;
    }
    if (pathname === "/api/events" && method === "GET") {
      if (!deps.hub) return json(res, 503, { error: "Live updates unavailable" }), true;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 5000\n\n");
      const unsubscribe = deps.hub.subscribe((payload) => res.write(`event: transaction\ndata: ${JSON.stringify(payload)}\n\n`));
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => {
        unsubscribe();
        clearInterval(ping);
      });
      return true;
    }

    send(res, 404, { error: "Not found" });
    return true;
  };

  return async (req, res, url) => {
    try {
      return await handle(req, res, url);
    } catch (err) {
      if (!url.pathname.startsWith("/api/") || res.headersSent) throw err;
      log.error("api request failed", { path: url.pathname, error: err instanceof Error ? err.message : String(err) });
      const status = err instanceof SettingsError ? err.status : err instanceof SyntaxError ? 400 : 500;
      json(res, status, { error: errorMessage(err) });
      return true;
    }
  };
}

/** Collects a typed error message for API callers. */
export function errorMessage(err: unknown): string {
  if (err instanceof SettingsError) return err.message;
  if (err instanceof MonzoApiError && err.needsAppApproval) return "Approve access in the Monzo app first.";
  return err instanceof Error ? err.message : String(err);
}
