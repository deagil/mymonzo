import type { AppConfig } from "./config.js";
import { NotificationHub } from "./db/notifications.js";
import { migrate } from "./db/migrations.js";
import { createPool, type Pool } from "./db/pool.js";
import { TransactionRepository } from "./db/repository.js";
import { SyncScheduler } from "./db/sync.js";
import { defaultTransactionHandlers } from "./handlers/builtin.js";
import { WebhookDispatcher } from "./handlers/dispatcher.js";
import { persistTransaction } from "./handlers/persist.js";
import type { EventHandler, Logger, TransactionHandler } from "./handlers/types.js";
import { AgentTools } from "./mcp/tools.js";
import { resolveAccounts } from "./monzo/accounts.js";
import { MonzoClient } from "./monzo/client.js";
import { MonzoApiError, NotAuthenticatedError } from "./monzo/errors.js";
import { createWebhookServer, verifyViaApi, type RouteHandler } from "./server/webhookServer.js";
import { InstanceSettings, MemorySettingsFile } from "./settings.js";
import { FileTokenStore, type TokenStore } from "./store/tokenStore.js";
import { ReauthScheduler } from "./reauth.js";
import { WebAuth } from "./web/auth.js";
import { createMcpRoute } from "./web/mcpHttp.js";
import { DashboardQueries } from "./web/queries.js";
import { createWebRoutes } from "./web/routes.js";

export interface AppOptions {
  config: AppConfig;
  /**
   * Settings from the setup wizard, already loaded into `config` (see InstanceSettings.open).
   * Default: none saved, so everything comes from `config` (tests).
   */
  settings?: InstanceSettings;
  log: Logger;
  tokenStore?: TokenStore;
  transactionHandlers?: TransactionHandler[];
  eventHandlers?: EventHandler[];
  /** Re-fetch each transaction from the API before handling (default true). */
  verifyWebhooks?: boolean;
  /** Postgres pool. Default: one is created from DATABASE_URL, if set. */
  pool?: Pool;
  /** Directory of the browser app. Default: web/ at the project root. */
  staticDir?: string;
}

export function createMonzoClient(config: AppConfig, tokenStore: TokenStore = new FileTokenStore(config.tokenFile)) {
  return new MonzoClient({ tokenStore, oauth: config.oauth });
}

export async function createApp(opts: AppOptions) {
  const { config, log } = opts;
  const settings = opts.settings ?? (await InstanceSettings.open(config, new MemorySettingsFile()));
  const tokenStore = opts.tokenStore ?? new FileTokenStore(config.tokenFile);
  const monzo = createMonzoClient(config, tokenStore);
  const pool = opts.pool ?? (config.databaseUrl ? createPool(config.databaseUrl, { max: 10 }) : undefined);
  if (pool) await migrate(pool);
  const repo = pool ? new TransactionRepository(pool) : undefined;

  // With a database, every verified transaction is stored (handlers run side by side).
  const txHandlers = [...(repo ? [persistTransaction(repo)] : []), ...(opts.transactionHandlers ?? defaultTransactionHandlers)];
  const dispatcher = new WebhookDispatcher({ monzo, config, log })
    .onTransaction(...txHandlers)
    .on(...(opts.eventHandlers ?? []));

  const hub = pool ? new NotificationHub(pool, log) : undefined;

  // Agents get their own read-only pool (ideally on a read-only role via AGENT_DATABASE_URL),
  // created on first use: the token can be turned on from the Settings page at any time.
  const agentUrl = config.agentDatabaseUrl ?? config.databaseUrl;
  let agentPool: Pool | undefined;
  let agentTools: AgentTools | undefined;
  const getAgentTools = () => {
    agentPool ??= createPool(agentUrl!, { readOnly: true, applicationName: "mymonzo-mcp" });
    return (agentTools ??= new AgentTools(agentPool));
  };

  const auth = new WebAuth({
    checkPassword: (password) => settings.checkPassword(password),
    secret: () => settings.sessionSecret(),
    secureCookies: config.publicBaseUrl?.startsWith("https://") ?? false,
    trustProxy: config.trustProxy,
    cookiePath: config.basePath || "/",
  });

  const queries = pool ? new DashboardQueries(pool) : undefined;
  const reauth = new ReauthScheduler({
    store: settings,
    profile: config.profileName,
    webhookUrl: config.reauthWebhookUrl,
    webhookSecret: config.reauthWebhookSecret,
    warnDays: config.reauthWarnDays,
    validityDays: config.reauthValidityDays,
    log,
  });

  const scheduler = repo
    ? new SyncScheduler({
        monzo,
        repo,
        log,
        accounts: () => resolveAccounts(monzo, config),
        intervalMs: config.syncIntervalMinutes * 60_000,
        reconcileDays: config.syncReconcileDays,
        resumeSince: (accountId) => settings.fullHistoryResume(accountId),
        onWindowComplete: (accountId, nextSince) => settings.saveFullHistoryResume(accountId, nextSince),
        onError: (err) => {
          if (!settings.approvedAt() || settings.awaitingApproval()) return;
          if (err instanceof MonzoApiError && (err.needsAppApproval || err.isUnauthorized)) void reauth.notifyExpired();
          else if (err instanceof NotAuthenticatedError) void reauth.notifyExpired();
        },
      })
    : undefined;

  const connectionStatus = async () => {
    const last = queries ? await queries.syncState() : [];
    const times = last.map((r: { last_sync_at?: Date | string | null }) => r.last_sync_at).filter(Boolean) as Array<Date | string>;
    const lastSync = times.length ? times.map((t) => (t instanceof Date ? t.toISOString() : String(t))).sort().at(-1) ?? null : null;
    const tokens = await tokenStore.load();
    let connected = false;
    let needsApproval = false;
    if (tokens && config.oauth.clientId) {
      try {
        await resolveAccounts(monzo, config);
        connected = true;
        if (!settings.approvedAt() || settings.awaitingApproval()) await settings.recordApproval(new Date().toISOString());
      } catch (err) {
        if (err instanceof MonzoApiError && err.needsAppApproval) needsApproval = true;
        else if (err instanceof NotAuthenticatedError || (err instanceof MonzoApiError && err.isUnauthorized)) needsApproval = true;
      }
    }
    return reauth.snapshot(lastSync, { connected, needsApproval });
  };

  const routes: RouteHandler[] = [];
  if (agentUrl) routes.push(createMcpRoute(getAgentTools, settings, { connectionStatus }));
  routes.push(
    createWebRoutes({
      config,
      settings,
      auth,
      monzo,
      tokenStore,
      log,
      queries,
      pool,
      scheduler,
      hub,
      staticDir: opts.staticDir,
      mcpAvailable: Boolean(agentUrl),
      reauth,
    }),
  );

  if (!config.webhookSecret) throw new Error("No webhook secret: set WEBHOOK_SECRET, or open the settings with { generate: true }.");
  const server = createWebhookServer({
    dispatcher,
    webhookSecret: config.webhookSecret,
    log,
    verify: opts.verifyWebhooks === false ? undefined : verifyViaApi(monzo),
    routes,
    basePath: config.basePath,
  });

  async function close() {
    await scheduler?.stop();
    await reauth.stop();
    await hub?.close();
    await agentPool?.end();
    await pool?.end();
  }

  return { monzo, dispatcher, server, pool, repo, scheduler, hub, auth, settings, tokenStore, reauth, close };
}
