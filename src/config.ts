import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { normalizeBasePath } from "./basePath.js";
import type { OAuthClientConfig } from "./monzo/oauth.js";
import { parseWarnDays, SCA_VALIDITY_DAYS } from "./reauth.js";

export interface AppConfig {
  /** Client ID and secret are empty until set (by environment variables or the setup wizard). */
  oauth: OAuthClientConfig;
  port: number;
  /** Public HTTPS base URL that Monzo can reach, e.g. an ngrok/cloudflared tunnel. */
  publicBaseUrl: string | undefined;
  /** Random secret embedded in the webhook path, since Monzo does not sign webhook requests. */
  webhookSecret: string | undefined;
  tokenFile: string;
  /** Settings saved by the setup wizard. Default: settings.json next to the token file. */
  settingsFile: string;
  /**
   * Restrict everything (sync, webhooks, handlers) to these accounts. Default: every open account
   * whose type is in `accountTypes`, so a personal and a joint account both work out of the box.
   */
  accountIds: string[] | undefined;
  /** Account types used when `accountIds` is not set. */
  accountTypes: string[];
  /** Spend at or above this many pence produces a feed item. 0 disables. */
  spendAlertThresholdPence: number;
  /** Image shown on feed items. */
  feedImageUrl: string;
  /** Postgres connection string. When set, transactions are stored in the database. */
  databaseUrl: string | undefined;
  /** How often `serve` re-syncs from the API (minutes). 0 disables the periodic sync. */
  syncIntervalMinutes: number;
  /** How many days back each periodic sync re-reads, to pick up settlements and edits. */
  syncReconcileDays: number;
  /** Password for the web interface. Unset disables it. */
  webPassword: string | undefined;
  /** Key for signing session cookies. Default: derived from WEB_PASSWORD and WEBHOOK_SECRET. */
  sessionSecret: string | undefined;
  /** Bearer token for the MCP endpoint at /mcp. Unset disables it. */
  agentApiToken: string | undefined;
  /** Database URL for agent queries (ideally a read-only role). Default: DATABASE_URL. */
  agentDatabaseUrl: string | undefined;
  /** Trust X-Forwarded-For (set when behind a reverse proxy such as Caddy). */
  trustProxy: boolean;
  /**
   * `proxy`: a reverse proxy (Umbrel app_proxy) already authenticated the browser, so the
   * dashboard skips its setup-code and password screens. MCP still requires a bearer token.
   * `password`: the usual setup-code + password login.
   */
  authMode: "password" | "proxy";
  /** URL prefix this instance is served under, e.g. `/dylan`. Empty at the root. */
  basePath: string;
  /** Name included in re-auth webhook payloads. Default: `default`. */
  profileName: string;
  /** Optional URL that receives Monzo re-approval reminders. */
  reauthWebhookUrl: string | undefined;
  /** Optional secret sent as `X-Reauth-Secret` and an HMAC signature. */
  reauthWebhookSecret: string | undefined;
  /** Days before the 90-day SCA window when reminders fire. */
  reauthWarnDays: number[];
  /** How long a Monzo in-app approval lasts. Monzo does not expose the real expiry. */
  reauthValidityDays: number;
}

/** Load `.env` from the working directory (if present) without overriding real env vars. */
export function loadDotEnv(path = ".env"): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

function list(value: string | undefined): string[] | undefined {
  const items = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

export function parseAuthMode(env: NodeJS.ProcessEnv): AppConfig["authMode"] {
  const mode = (env.AUTH_MODE ?? "").trim().toLowerCase();
  if (mode === "proxy") return "proxy";
  if (["1", "true", "yes"].includes((env.DISABLE_WEB_AUTH ?? "").toLowerCase())) return "proxy";
  return "password";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number(env.PORT ?? 3000);
  const tokenFile = resolve(env.TOKEN_FILE ?? ".data/tokens.json");
  return {
    oauth: {
      clientId: env.MONZO_CLIENT_ID ?? "",
      clientSecret: env.MONZO_CLIENT_SECRET ?? "",
      redirectUri: env.MONZO_REDIRECT_URI ?? "http://localhost:8765/oauth/callback",
    },
    port,
    publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/+$/, "") || undefined,
    webhookSecret: env.WEBHOOK_SECRET || undefined,
    tokenFile,
    settingsFile: resolve(env.SETTINGS_FILE ?? join(dirname(tokenFile), "settings.json")),
    accountIds: list(env.MONZO_ACCOUNT_IDS || env.MONZO_ACCOUNT_ID),
    accountTypes: list(env.MONZO_ACCOUNT_TYPES) ?? ["uk_retail", "uk_retail_joint"],
    spendAlertThresholdPence: Number(env.SPEND_ALERT_THRESHOLD_PENCE ?? 5000),
    feedImageUrl: env.FEED_IMAGE_URL ?? "https://www.gravatar.com/avatar/?d=identicon&s=128",
    databaseUrl: env.DATABASE_URL || undefined,
    syncIntervalMinutes: Number(env.SYNC_INTERVAL_MINUTES ?? 15),
    syncReconcileDays: Number(env.SYNC_RECONCILE_DAYS ?? 14),
    webPassword: env.WEB_PASSWORD || undefined,
    sessionSecret: env.SESSION_SECRET || undefined,
    agentApiToken: env.AGENT_API_TOKEN || env.MCP_TOKEN || undefined,
    agentDatabaseUrl: env.AGENT_DATABASE_URL || undefined,
    trustProxy: ["1", "true", "yes"].includes((env.TRUST_PROXY ?? "").toLowerCase()),
    authMode: parseAuthMode(env),
    basePath: normalizeBasePath(env.BASE_PATH),
    profileName: (env.PROFILE_NAME ?? "").trim() || "default",
    reauthWebhookUrl: env.REAUTH_WEBHOOK_URL || undefined,
    reauthWebhookSecret: env.REAUTH_WEBHOOK_SECRET || undefined,
    reauthWarnDays: parseWarnDays(env.REAUTH_WARN_DAYS),
    reauthValidityDays: Number(env.REAUTH_VALIDITY_DAYS ?? SCA_VALIDITY_DAYS) || SCA_VALIDITY_DAYS,
  };
}

export function webhookPath(secret: string): string {
  return `/webhooks/monzo/${encodeURIComponent(secret)}`;
}

export function webhookUrl(config: AppConfig): string {
  if (!config.publicBaseUrl) throw new Error("PUBLIC_BASE_URL must be set to register a webhook.");
  if (!config.webhookSecret) throw new Error("No webhook secret yet: start the server once (it creates one) or set WEBHOOK_SECRET.");
  const prefix = config.basePath ?? "";
  return `${config.publicBaseUrl}${prefix}${webhookPath(config.webhookSecret)}`;
}
