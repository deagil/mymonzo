import type { Logger } from "../handlers/types.js";
import type { MonzoClient } from "../monzo/client.js";
import type { Account, Transaction } from "../monzo/types.js";
import type { TransactionRepository, UpsertOutcome } from "./repository.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 100;
/** Monzo only serves the last 90 days once a login is older than 5 minutes; stay just inside it. */
const HISTORY_LIMIT_DAYS = 89;
/**
 * Monzo rejects a single `/transactions` call that spans more than about a year, and if `since` is
 * omitted it defaults to one month before `before`. Full history therefore walks explicit windows.
 */
export const HISTORY_WINDOW_DAYS = 180;
/** Used when an account has no `created` timestamp. Monzo launched in 2015. */
export const HISTORY_FALLBACK_START = "2015-01-01T00:00:00.000Z";

export interface SyncOptions {
  /** Fetch from this RFC 3339 timestamp. Default: chosen by `defaultSince`. */
  since?: string;
  /** Fetch the whole history (only works in the first 5 minutes after `login`). */
  full?: boolean;
  /** Resume a full import from this timestamp (exclusive-ish start of the next window). */
  resumeSince?: string;
  /** How far back each incremental sync re-reads, to pick up settlements and edits. */
  reconcileDays?: number;
  now?: Date;
  /** The account object, if the caller already has it (saves an API call). */
  account?: Account;
  /** Called after each completed full-history window so a restart can resume. */
  onWindowComplete?: (accountId: string, nextSince: string) => Promise<void>;
}

export interface SyncResult {
  accountId: string;
  since: string | undefined;
  fetched: number;
  inserted: number;
  updated: number;
  /** Set for a full import: true only when paging walked from the account start through to now. */
  complete?: boolean;
  earliest?: string | null;
}

export interface SyncRunSummary {
  full: boolean;
  complete: boolean;
  results: SyncResult[];
  errors: { accountId: string; error: string }[];
}

export interface HistoryWindow {
  since: string;
  before: string;
}

/**
 * Where an incremental sync should start: the full 89 day window when the database has nothing for
 * the account, otherwise `reconcileDays` back (or from the newest stored transaction if that is older,
 * e.g. after downtime), never further back than Monzo allows.
 */
export function defaultSince(latestStored: Date | undefined, reconcileDays: number, now = new Date()): string {
  const floor = now.getTime() - HISTORY_LIMIT_DAYS * DAY_MS;
  if (!latestStored) return new Date(floor).toISOString();
  const window = now.getTime() - reconcileDays * DAY_MS;
  const sinceLatest = latestStored.getTime() - DAY_MS;
  return new Date(Math.max(floor, Math.min(window, sinceLatest))).toISOString();
}

/** Start of a full import: a second before the account opened, or the Monzo fallback date. */
export function historyStart(account: Pick<Account, "created"> | undefined, resumeSince?: string): Date {
  if (resumeSince) {
    const resume = new Date(resumeSince);
    if (!Number.isNaN(resume.getTime())) return resume;
  }
  const created = account?.created ? new Date(account.created) : new Date(HISTORY_FALLBACK_START);
  const start = Number.isNaN(created.getTime()) ? new Date(HISTORY_FALLBACK_START) : created;
  return new Date(start.getTime() - 1000);
}

/** Time windows that stay inside Monzo's ~1 year per-call cap. The last `before` is just after `now`. */
export function historyWindows(from: Date, to: Date, windowDays = HISTORY_WINDOW_DAYS): HistoryWindow[] {
  const windows: HistoryWindow[] = [];
  const end = to.getTime() + 60_000;
  let cursor = from.getTime();
  const step = windowDays * DAY_MS;
  while (cursor < end) {
    const next = Math.min(cursor + step, end);
    windows.push({ since: new Date(cursor).toISOString(), before: new Date(next).toISOString() });
    cursor = next;
  }
  return windows;
}

/** True when Monzo ignored `since`/`before` and returned transactions from outside the requested window. */
export function pageOutsideWindow(page: Transaction[], window: HistoryWindow): boolean {
  const since = Date.parse(window.since);
  const before = Date.parse(window.before);
  return page.some((tx) => {
    const created = Date.parse(tx.created);
    return Number.isFinite(created) && (created < since || created >= before);
  });
}

async function fetchWindow(
  monzo: MonzoClient,
  repo: TransactionRepository,
  accountId: string,
  window: HistoryWindow,
  counts: Record<UpsertOutcome, number>,
): Promise<{ fetched: number; complete: boolean; earliest: string | null }> {
  let fetched = 0;
  let cursor: string = window.since;
  let earliest: string | null = null;
  for (;;) {
    const page = await monzo.listTransactions(accountId, {
      since: cursor,
      before: window.before,
      limit: PAGE_SIZE,
      expandMerchant: true,
    });
    if (pageOutsideWindow(page, window)) {
      return { fetched, complete: false, earliest };
    }
    for (const tx of page) {
      counts[await repo.upsertTransaction(tx, "sync")]++;
      if (!earliest || tx.created < earliest) earliest = tx.created;
    }
    fetched += page.length;
    const last = page.at(-1);
    if (page.length < PAGE_SIZE || !last || last.id === cursor) {
      return { fetched, complete: true, earliest };
    }
    cursor = last.id;
  }
}

/** Pull an account's transactions, pots and balance from the API into Postgres. */
export async function syncAccount(
  monzo: MonzoClient,
  repo: TransactionRepository,
  accountId: string,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const account = opts.account ?? (await monzo.listAccounts()).find((a) => a.id === accountId);
  if (account) await repo.upsertAccount(account);

  const counts: Record<UpsertOutcome, number> = { inserted: 0, updated: 0, unchanged: 0 };
  let fetched = 0;
  let complete: boolean | undefined;
  let earliest: string | null | undefined;
  let since: string | undefined;

  if (opts.full) {
    const now = opts.now ?? new Date();
    const windows = historyWindows(historyStart(account, opts.resumeSince), now);
    complete = windows.length > 0;
    earliest = null;
    since = windows[0]?.since;
    for (const window of windows) {
      const page = await fetchWindow(monzo, repo, accountId, window, counts);
      fetched += page.fetched;
      if (page.earliest && (!earliest || page.earliest < earliest)) earliest = page.earliest;
      if (!page.complete) {
        complete = false;
        break;
      }
      await opts.onWindowComplete?.(accountId, window.before);
    }
  } else {
    since = opts.since ?? defaultSince(await repo.latestTransactionCreated(accountId), opts.reconcileDays ?? 14, opts.now);
    let cursor = since;
    // Monzo returns transactions oldest first; page by passing the last id seen as `since`.
    for (;;) {
      const page = await monzo.listTransactions(accountId, { since: cursor, limit: PAGE_SIZE, expandMerchant: true });
      for (const tx of page) counts[await repo.upsertTransaction(tx, "sync")]++;
      fetched += page.length;
      const last = page.at(-1);
      if (page.length < PAGE_SIZE || !last || last.id === cursor) break;
      cursor = last.id;
    }
  }

  await repo.upsertPots(accountId, await monzo.listPots(accountId));
  await repo.recordBalance(accountId, await monzo.getBalance(accountId));
  await repo.recordSync(accountId, { since, count: fetched });
  return {
    accountId,
    since,
    fetched,
    inserted: counts.inserted,
    updated: counts.updated,
    complete,
    earliest,
  };
}

/**
 * Re-syncs on an interval. Webhooks deliver new transactions instantly, but Monzo sends no event when
 * a transaction settles or its notes change, so this keeps those up to date and fills any gaps.
 */
export class SyncScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<SyncRunSummary> | undefined;
  private lastResult: SyncRunSummary | undefined;
  private queuedFull = false;

  constructor(
    private readonly deps: {
      monzo: MonzoClient;
      repo: TransactionRepository;
      /** The accounts to sync (personal, joint...). */
      accounts: () => Promise<Account[]>;
      log: Logger;
      intervalMs: number;
      reconcileDays: number;
      /** Called when a sync fails, e.g. to notice that Monzo needs re-approval. */
      onError?: (err: unknown) => void;
      resumeSince?: (accountId: string) => string | undefined;
      onWindowComplete?: (accountId: string, nextSince: string) => Promise<void>;
    },
  ) {}

  start(): void {
    void this.runOnce();
    if (this.deps.intervalMs > 0) {
      this.timer = setInterval(() => void this.runOnce(), this.deps.intervalMs);
      this.timer.unref();
    }
  }

  /**
   * Run a sync now, unless one is already running (then wait for that one). Never throws.
   * `full` fetches all history, which Monzo only allows within 5 minutes of logging in.
   * A full request is not swallowed by an in-flight incremental sync: it runs afterwards.
   */
  runOnce(opts: { full?: boolean } = {}): Promise<SyncRunSummary> {
    if (this.running) {
      if (opts.full) this.queuedFull = true;
      return this.running.then((summary) => {
        if (opts.full && !summary.full) return this.runOnce({ full: true });
        if (this.queuedFull && !summary.full) {
          this.queuedFull = false;
          return this.runOnce({ full: true });
        }
        return summary;
      });
    }
    this.running = this.execute(opts).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  private async execute(opts: { full?: boolean }): Promise<SyncRunSummary> {
    const results: SyncResult[] = [];
    const errors: { accountId: string; error: string }[] = [];
    try {
      const accounts = await this.deps.accounts();
      // One account failing (e.g. a joint account awaiting approval) must not stop the others.
      for (const account of accounts) {
        try {
          const r = await syncAccount(this.deps.monzo, this.deps.repo, account.id, {
            reconcileDays: this.deps.reconcileDays,
            full: opts.full,
            resumeSince: opts.full ? this.deps.resumeSince?.(account.id) : undefined,
            onWindowComplete: opts.full ? this.deps.onWindowComplete : undefined,
            account,
          });
          results.push(r);
          this.deps.log.info("database sync complete", { ...r });
          if (opts.full && r.complete === false) {
            errors.push({ accountId: account.id, error: "Full history import did not reach the start of the account." });
          }
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          errors.push({ accountId: account.id, error });
          this.deps.log.error("database sync failed", { account: account.id, error });
          await this.deps.repo.recordSync(account.id, { error }).catch(() => {});
          this.deps.onError?.(err);
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      errors.push({ accountId: "*", error });
      this.deps.log.error("database sync failed", { error });
      this.deps.onError?.(err);
    }
    const summary: SyncRunSummary = {
      full: Boolean(opts.full),
      complete: Boolean(opts.full) && errors.length === 0 && results.length > 0 && results.every((r) => r.complete === true),
      results,
      errors,
    };
    this.lastResult = summary;
    return summary;
  }
}
