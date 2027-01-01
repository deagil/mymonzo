import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { TransactionRepository } from "../src/db/repository.js";
import {
  historyStart,
  historyWindows,
  pageOutsideWindow,
  syncAccount,
  SyncScheduler,
} from "../src/db/sync.js";
import { silentLogger } from "../src/logger.js";
import { MonzoClient } from "../src/monzo/client.js";
import type { Account, Transaction } from "../src/monzo/types.js";
import { InstanceSettings, MemorySettingsFile } from "../src/settings.js";
import { MemoryTokenStore } from "../src/store/tokenStore.js";
import { ACCOUNTS, config, fakeFetch, route, tokens, transaction } from "./helpers.js";

const ACCOUNT: Account = { ...ACCOUNTS[2]!, id: "acc_1", created: "2018-06-01T00:00:00Z" };

function monthApart(count: number, start = Date.UTC(2018, 5, 2)): Transaction[] {
  return Array.from({ length: count }, (_, i) =>
    transaction({
      id: `tx_${String(i).padStart(4, "0")}`,
      created: new Date(start + i * 20 * 24 * 60 * 60 * 1000).toISOString(),
    }),
  );
}

/** Mimic Monzo's 2024 list defaults: no `since` means the last month, max 100 per page, ~1 year cap. */
function monzoApi(all: Transaction[], opts: { ignoreWindows?: boolean } = {}) {
  return fakeFetch([
    route("GET", "/accounts", () => ({ body: { accounts: [ACCOUNT] } })),
    route("GET", "/transactions", (c) => {
      const since = c.url.searchParams.get("since");
      const before = c.url.searchParams.get("before");
      const limit = Number(c.url.searchParams.get("limit") ?? 30);
      const now = Date.parse("2027-01-01T14:00:00Z");
      let rows = all;
      if (opts.ignoreWindows || !since) {
        const floor = now - 31 * 24 * 60 * 60 * 1000;
        rows = all.filter((tx) => Date.parse(tx.created) >= floor);
      } else if (since.startsWith("tx_")) {
        const idx = all.findIndex((t) => t.id === since);
        rows = all.slice(idx + 1);
        if (before) rows = rows.filter((tx) => tx.created < before);
      } else {
        rows = all.filter((tx) => tx.created > since && (!before || tx.created < before));
        if (before && Date.parse(before) - Date.parse(since) > 370 * 24 * 60 * 60 * 1000) {
          return { status: 400, body: { code: "bad_request", message: "range too large" } };
        }
      }
      return { body: { transactions: rows.slice(0, limit) } };
    }),
    route("GET", "/pots", () => ({ body: { pots: [] } })),
    route("GET", "/balance", () => ({ body: { balance: 1, total_balance: 1, currency: "GBP", spend_today: 0 } })),
  ]);
}

describe("full history windows", () => {
  it("starts just before the account opened and covers the range in sub-year windows", () => {
    const start = historyStart(ACCOUNT);
    expect(start.toISOString()).toBe("2018-05-31T23:59:59.000Z");
    const windows = historyWindows(start, new Date("2027-01-01T14:00:00Z"));
    expect(windows.length).toBeGreaterThan(10);
    expect(windows[0]!.since).toBe(start.toISOString());
    expect(Date.parse(windows.at(-1)!.before)).toBeGreaterThan(Date.parse("2027-01-01T14:00:00Z"));
    for (const window of windows) {
      expect(Date.parse(window.before) - Date.parse(window.since)).toBeLessThanOrEqual(180 * 24 * 60 * 60 * 1000 + 60_000);
    }
  });

  it("detects a page that ignored the requested window", () => {
    const window = { since: "2018-06-01T00:00:00.000Z", before: "2018-12-01T00:00:00.000Z" };
    expect(pageOutsideWindow([transaction({ created: "2018-07-01T00:00:00Z" })], window)).toBe(false);
    expect(pageOutsideWindow([transaction({ created: "2026-12-01T00:00:00Z" })], window)).toBe(true);
  });
});

describe("settings full-history verification", () => {
  it("does not treat a legacy ok flag as a verified full import", async () => {
    const settings = await InstanceSettings.open(config({ webhookSecret: "hook" }), new MemorySettingsFile({
      full_history_status: "ok",
      full_history_imported_at: "2027-01-01T14:04:00Z",
    }));
    expect(settings.fullHistoryStatus()).toBe("ok");
    expect(settings.fullHistoryVerified()).toBe(false);
    await settings.recordFullHistory("ok");
    expect(settings.fullHistoryVerified()).toBe(true);
    await settings.recordOauth("2027-01-01T15:00:00Z");
    expect(settings.fullHistoryVerified()).toBe(false);
    expect(settings.fullHistoryStatus()).toBeUndefined();
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("full history import", () => {
  let pool: Pool;
  let repo: TransactionRepository;

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await migrate(pool);
    repo = new TransactionRepository(pool);
  });
  afterAll(async () => {
    await pool?.end();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE transactions, merchants, accounts, pots, balance_snapshots, sync_state");
  });

  function client(all: Transaction[], ignoreWindows = false) {
    const f = monzoApi(all, { ignoreWindows });
    return {
      ...f,
      monzo: new MonzoClient({ tokenStore: new MemoryTokenStore(tokens()), baseUrl: "https://api.test", fetch: f.fetch }),
    };
  }

  it("imports years of history instead of Monzo's default last month", async () => {
    const all = monthApart(150);
    const { monzo, calls } = client(all);
    const r = await syncAccount(monzo, repo, "acc_1", { full: true, account: ACCOUNT, now: new Date("2027-01-01T14:00:00Z") });
    expect(r.complete).toBe(true);
    expect(r.fetched).toBe(150);
    expect(r.inserted).toBe(150);
    const { rows } = await pool.query("SELECT count(*)::int AS n, min(created) AS earliest FROM transactions");
    expect(rows[0].n).toBe(150);
    expect(new Date(rows[0].earliest).toISOString()).toBe(all[0]!.created);
    const txCalls = calls.filter((c) => c.url.pathname === "/transactions");
    expect(txCalls.every((c) => c.url.searchParams.get("since"))).toBe(true);
    expect(txCalls.some((c) => (c.url.searchParams.get("since") ?? "") < "2019-01-01")).toBe(true);
  });

  it("does not mark complete when the API ignores since/before and only returns last month", async () => {
    const all = [
      ...monthApart(20),
      transaction({ id: "tx_recent", created: "2026-12-15T12:00:00Z" }),
    ];
    const { monzo } = client(all, true);
    const r = await syncAccount(monzo, repo, "acc_1", { full: true, account: ACCOUNT, now: new Date("2027-01-01T14:00:00Z") });
    expect(r.complete).toBe(false);
    const { rows } = await pool.query("SELECT min(created) AS earliest FROM transactions");
    expect(rows[0].earliest).toBeNull();
  });

  it("resumes from a saved window cursor and dedupes rows already stored", async () => {
    const all = monthApart(40);
    await repo.upsertAccount(ACCOUNT);
    for (const tx of all) await repo.upsertTransaction(tx, "sync");
    const { monzo, calls } = client(all);
    const resumeSince = "2020-01-01T00:00:00.000Z";
    const r = await syncAccount(monzo, repo, "acc_1", {
      full: true,
      account: ACCOUNT,
      now: new Date("2027-01-01T14:00:00Z"),
      resumeSince,
    });
    expect(r.complete).toBe(true);
    expect(calls.filter((c) => c.url.pathname === "/transactions")[0]!.url.searchParams.get("since")).toBe(resumeSince);
    const again = await syncAccount(monzo, repo, "acc_1", { full: true, account: ACCOUNT, now: new Date("2027-01-01T14:00:00Z") });
    expect(again.inserted).toBe(0);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM transactions");
    expect(rows[0].n).toBe(40);
  });

  it("runs a queued full import after an in-flight incremental sync", async () => {
    const all = monthApart(12);
    const { monzo } = client(all);
    const scheduler = new SyncScheduler({
      monzo,
      repo,
      accounts: async () => [ACCOUNT],
      log: silentLogger,
      intervalMs: 0,
      reconcileDays: 14,
    });
    const incremental = scheduler.runOnce();
    const full = scheduler.runOnce({ full: true });
    const [first, second] = await Promise.all([incremental, full]);
    expect(first.full).toBe(false);
    expect(second.full).toBe(true);
    expect(second.complete).toBe(true);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM transactions");
    expect(rows[0].n).toBe(12);
  });
});
