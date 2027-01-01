#!/usr/bin/env node
/**
 * MCP server (stdio) that gives an agent read-only access to the transactions database.
 * stdout carries the protocol, so nothing else may be printed there.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, loadDotEnv } from "../config.js";
import { createPool } from "../db/pool.js";
import { silentLogger } from "../logger.js";
import { ReauthScheduler } from "../reauth.js";
import { InstanceSettings, SettingsFile } from "../settings.js";
import { createMcpServer } from "./server.js";
import { AgentTools } from "./tools.js";

loadDotEnv();
const config = loadConfig();
const url = process.env.AGENT_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (or AGENT_DATABASE_URL for a read-only role) in .env.");
  process.exit(1);
}

const pool = createPool(url, { readOnly: true, applicationName: "mymonzo-mcp" });
const settings = await InstanceSettings.open(config, new SettingsFile(config.settingsFile));
const reauth = new ReauthScheduler({
  store: settings,
  profile: config.profileName,
  webhookUrl: undefined,
  webhookSecret: undefined,
  warnDays: config.reauthWarnDays,
  validityDays: config.reauthValidityDays,
  log: silentLogger,
});
const server = createMcpServer(new AgentTools(pool), {
  connectionStatus: async () => {
    const { rows } = await pool.query<{ last_sync_at: Date | null }>("SELECT max(last_sync_at) AS last_sync_at FROM sync_state");
    const last = rows[0]?.last_sync_at;
    return reauth.snapshot(last ? last.toISOString() : null, {
      connected: Boolean(settings.approvedAt()) && !settings.awaitingApproval(),
      needsApproval: settings.awaitingApproval(),
    });
  },
});
await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await server.close().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
