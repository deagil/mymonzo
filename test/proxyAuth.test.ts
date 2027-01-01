import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { silentLogger } from "../src/logger.js";
import { InstanceSettings, MemorySettingsFile } from "../src/settings.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { ACCOUNTS, config, fakeFetch, route, tokens } from "./helpers.js";

describe("AUTH_MODE=proxy and forwarded CSRF", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(overrides: Parameters<typeof config>[0] = {}, tokenStore = new MemoryTokenStore()) {
    const f = fakeFetch([
      route("POST", "/oauth2/token", () => ({ body: { access_token: "new", refresh_token: "r", expires_in: 3600, token_type: "Bearer", user_id: "user_9", client_id: "oauth2client_abc" } })),
      route("GET", "/accounts", () => ({ body: { accounts: ACCOUNTS } })),
    ]);
    const cfg = config({
      webhookSecret: "hook",
      publicBaseUrl: undefined,
      trustProxy: true,
      authMode: "proxy",
      basePath: "/dylan",
      oauth: { clientId: "", clientSecret: "", redirectUri: "unused", apiBaseUrl: "https://api.test", authBaseUrl: "https://auth.test/", fetch: f.fetch },
      ...overrides,
    });
    const settings = await InstanceSettings.open(cfg, new MemorySettingsFile(), { generate: true });
    const app = await createApp({ config: cfg, settings, log: silentLogger, tokenStore, verifyWebhooks: false });
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    close = async () => {
      await new Promise<void>((r) => {
        app.server.closeAllConnections();
        app.server.close(() => r());
      });
      await app.close();
    };
    const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    return { origin, settings, tokenStore, cfg, f, app };
  }

  const proxyHeaders = (host: string) => ({
    Host: "mymonzo-dylan:3000",
    "X-Forwarded-Host": host,
    "X-Forwarded-Proto": "http",
    Origin: `http://${host}`,
  });

  it("skips setup and login, serves status, and still CSRF-protects POSTs", async () => {
    const { origin, settings } = await start();
    expect(settings.pendingSetupCode).toBeUndefined();
    const session = await (await fetch(`${origin}/dylan/api/session`)).json() as { setup_required: boolean; authenticated: boolean; auth_mode: string };
    expect(session).toMatchObject({ setup_required: false, authenticated: true, auth_mode: "proxy" });
    expect((await fetch(`${origin}/dylan/api/status`)).status).toBe(200);
    expect((await fetch(`${origin}/dylan/api/setup`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(409);

    const host = "umbrel.local:38310";
    const saved = await fetch(`${origin}/dylan/api/settings/monzo-client`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...proxyHeaders(host) },
      body: JSON.stringify({ client_id: "oauth2client_abc", client_secret: "mnzconf.s" }),
    });
    expect(saved.status).toBe(200);

    const tailnet = await fetch(`${origin}/dylan/api/settings/monzo-client`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...proxyHeaders("umbrel.tail1dd167.ts.net:38310") },
      body: JSON.stringify({ client_id: "oauth2client_abc", client_secret: "mnzconf.s" }),
    });
    expect(tailnet.status).toBe(200);

    const cross = await fetch(`${origin}/dylan/api/settings/monzo-client`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example", Host: "mymonzo-dylan:3000", "X-Forwarded-Host": host, "X-Forwarded-Proto": "http" },
      body: JSON.stringify({ client_id: "oauth2client_abc", client_secret: "mnzconf.s" }),
    });
    expect(cross.status).toBe(403);

    const status = await (await fetch(`${origin}/dylan/api/status`, { headers: proxyHeaders(host) })).json() as { oauth: { redirect_uri: string } };
    expect(status.oauth.redirect_uri).toBe(`http://${host}/dylan/oauth/callback`);
  });

  it("records OAuth time, waits for approval, then resets the 90-day clock", async () => {
    let approved = false;
    const f = fakeFetch([
      route("POST", "/oauth2/token", () => ({ body: { access_token: "new", refresh_token: "r", expires_in: 3600, token_type: "Bearer", user_id: "user_9", client_id: "oauth2client_abc" } })),
      route("GET", "/accounts", () => approved
        ? { body: { accounts: ACCOUNTS } }
        : { status: 403, body: { code: "forbidden.insufficient_permissions", message: "approve" } }),
    ]);
    const tokenStore = new MemoryTokenStore();
    const cfg = config({
      webhookSecret: "hook",
      publicBaseUrl: undefined,
      trustProxy: true,
      authMode: "proxy",
      oauth: { clientId: "oauth2client_abc", clientSecret: "s", redirectUri: "unused", apiBaseUrl: "https://api.test", authBaseUrl: "https://auth.test/", fetch: f.fetch },
    });
    const settings = await InstanceSettings.open(cfg, new MemorySettingsFile(), { generate: true });
    const app = await createApp({ config: cfg, settings, log: silentLogger, tokenStore, verifyWebhooks: false });
    await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
    close = async () => {
      await new Promise<void>((r) => {
        app.server.closeAllConnections();
        app.server.close(() => r());
      });
      await app.close();
    };
    const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

    const startRes = await fetch(`${origin}/oauth/start?next=setup`, { redirect: "manual" });
    expect(startRes.status).toBe(302);
    const location = new URL(startRes.headers.get("location")!);
    const stateCookie = startRes.headers.get("set-cookie")!.split(";")[0]!;
    const done = await fetch(`${origin}/oauth/callback?code=abc&state=${location.searchParams.get("state")}`, {
      headers: { cookie: stateCookie },
      redirect: "manual",
    });
    expect(done.headers.get("location")).toBe("/#/setup?connected=1");
    expect(settings.oauthAt()).toBeDefined();
    expect(settings.awaitingApproval()).toBe(true);
    expect(settings.approvedAt()).toBeUndefined();

    let status = await (await fetch(`${origin}/api/status`)).json() as { monzo: { state: string }; connect: { window_open: boolean; needs_full_history: boolean }; reauth: { status: string } };
    expect(status.monzo.state).toBe("needs_approval");
    expect(status.connect.window_open).toBe(true);
    expect(status.connect.needs_full_history).toBe(true);
    expect(status.reauth.status).toBe("needs_approval");

    approved = true;
    status = await (await fetch(`${origin}/api/status`)).json() as typeof status;
    expect(status.monzo.state).toBe("connected");
    expect(settings.awaitingApproval()).toBe(false);
    expect(settings.approvedAt()).toBeDefined();
    const after = await (await fetch(`${origin}/api/status`)).json() as { reauth: { status: string; days_left: number; approved_at: string } };
    expect(after.reauth.status).toBe("ok");
    expect(after.reauth.days_left).toBeGreaterThan(80);
    expect(after.reauth.approved_at).toBe(settings.approvedAt());
  });

  it("clears a previous full-history result on reconnect so a new import can run", async () => {
    const { settings } = await start({}, new MemoryTokenStore(tokens()));
    await settings.recordFullHistory("ok");
    expect(settings.fullHistoryStatus()).toBe("ok");
    expect(settings.fullHistoryVerified()).toBe(true);
    await settings.recordOauth(new Date().toISOString());
    expect(settings.fullHistoryStatus()).toBeUndefined();
    expect(settings.oauthAt()).toBeDefined();
  });
});
