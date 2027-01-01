import { createHmac } from "node:crypto";
import type { Logger } from "./handlers/types.js";

export const SCA_VALIDITY_DAYS = 90;
export const DEFAULT_WARN_DAYS = [14, 7, 3, 1];
const DAY_MS = 24 * 60 * 60 * 1000;

export type ReauthStatus = "ok" | "warning" | "expired" | "needs_approval" | "not_connected" | "unknown";

export interface ReauthSnapshot {
  profile: string;
  approved_at: string | null;
  expires_at: string | null;
  days_left: number | null;
  status: ReauthStatus;
  last_sync: string | null;
}

export interface ReauthWebhookBody {
  profile: string;
  days_left: number | null;
  expires_at: string | null;
  approved_at: string | null;
  status: ReauthStatus | "expired";
}

export function parseWarnDays(raw: string | undefined): number[] {
  const items = (raw ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const unique = [...new Set(items.length ? items : DEFAULT_WARN_DAYS)];
  return unique.sort((a, b) => b - a);
}

export function expiryFromApproval(approvedAt: Date, validityDays = SCA_VALIDITY_DAYS): Date {
  return new Date(approvedAt.getTime() + validityDays * DAY_MS);
}

/** Whole days remaining until expiry; 0 on the expiry day; negative once past. */
export function daysLeft(expiresAt: Date, now = new Date()): number {
  return Math.ceil((expiresAt.getTime() - now.getTime()) / DAY_MS);
}

export function classifyReauth(opts: {
  connected: boolean;
  needsApproval: boolean;
  approvedAt: Date | undefined;
  now?: Date;
  validityDays?: number;
  warnDays?: number[];
}): { status: ReauthStatus; days_left: number | null; expires_at: string | null; approved_at: string | null } {
  const now = opts.now ?? new Date();
  const validity = opts.validityDays ?? SCA_VALIDITY_DAYS;
  if (!opts.connected && !opts.needsApproval) {
    return { status: "not_connected", days_left: null, expires_at: null, approved_at: opts.approvedAt?.toISOString() ?? null };
  }
  if (opts.needsApproval) {
    const approved = opts.approvedAt;
    const expires = approved ? expiryFromApproval(approved, validity) : undefined;
    return {
      status: "needs_approval",
      days_left: expires ? daysLeft(expires, now) : null,
      expires_at: expires?.toISOString() ?? null,
      approved_at: approved?.toISOString() ?? null,
    };
  }
  if (!opts.approvedAt) {
    return { status: "unknown", days_left: null, expires_at: null, approved_at: null };
  }
  const expires = expiryFromApproval(opts.approvedAt, validity);
  const left = daysLeft(expires, now);
  const warnAt = Math.max(...(opts.warnDays ?? DEFAULT_WARN_DAYS));
  const status: ReauthStatus = left <= 0 ? "expired" : left <= warnAt ? "warning" : "ok";
  return { status, days_left: left, expires_at: expires.toISOString(), approved_at: opts.approvedAt.toISOString() };
}

/**
 * Thresholds that should fire now: every configured day-count that `days_left` has reached
 * (or passed) and that has not already been sent for this approval cycle. `expired` is separate.
 */
export function dueThresholds(daysLeftValue: number | null, warnDays: number[], alreadySent: Iterable<string>): string[] {
  if (daysLeftValue === null || daysLeftValue <= 0) return [];
  const sent = new Set(alreadySent);
  return warnDays.filter((d) => daysLeftValue <= d && !sent.has(String(d))).map(String);
}

export function signWebhookBody(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

export async function postReauthWebhook(
  url: string,
  payload: ReauthWebhookBody,
  opts: { secret?: string; fetch?: typeof fetch } = {},
): Promise<void> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.secret) {
    headers["X-Reauth-Secret"] = opts.secret;
    headers["X-Reauth-Signature"] = `sha256=${signWebhookBody(opts.secret, body)}`;
  }
  const res = await (opts.fetch ?? fetch)(url, { method: "POST", headers, body });
  if (!res.ok) throw new Error(`Re-auth webhook returned ${res.status}`);
}

export interface ReauthStore {
  approvedAt(): string | undefined;
  awaitingApproval(): boolean;
  sentThresholds(): string[];
  cycleId(): string | undefined;
  recordApproval(at: string): Promise<void>;
  markAwaitingApproval(awaiting: boolean): Promise<void>;
  markThresholdSent(threshold: string, cycleId: string): Promise<void>;
}

export class ReauthScheduler {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly deps: {
      store: ReauthStore;
      profile: string;
      webhookUrl: string | undefined;
      webhookSecret: string | undefined;
      warnDays: number[];
      validityDays: number;
      log: Logger;
      intervalMs?: number;
      now?: () => Date;
      fetch?: typeof fetch;
    },
  ) {}

  snapshot(lastSync: string | null, flags: { connected: boolean; needsApproval: boolean }, now = this.deps.now?.() ?? new Date()): ReauthSnapshot {
    const approved = this.deps.store.approvedAt() ? new Date(this.deps.store.approvedAt()!) : undefined;
    const classified = classifyReauth({
      connected: flags.connected,
      needsApproval: flags.needsApproval,
      approvedAt: approved && !Number.isNaN(approved.getTime()) ? approved : undefined,
      now,
      validityDays: this.deps.validityDays,
      warnDays: this.deps.warnDays,
    });
    return { profile: this.deps.profile, last_sync: lastSync, ...classified };
  }

  start(): void {
    void this.runOnce();
    const ms = this.deps.intervalMs ?? 60 * 60_000;
    this.timer = setInterval(() => void this.runOnce(), ms);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  runOnce(): Promise<void> {
    this.running ??= this.tick().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Fire the expired webhook immediately (auth/SCA failure). Safe to call often: sent once per cycle. */
  async notifyExpired(now = this.deps.now?.() ?? new Date()): Promise<void> {
    await this.fire("expired", now, "expired");
  }

  private async tick(): Promise<void> {
    try {
      const approvedRaw = this.deps.store.approvedAt();
      if (!approvedRaw) return;
      const approved = new Date(approvedRaw);
      if (Number.isNaN(approved.getTime())) return;
      const now = this.deps.now?.() ?? new Date();
      const expires = expiryFromApproval(approved, this.deps.validityDays);
      const left = daysLeft(expires, now);
      if (left <= 0) {
        await this.fire("expired", now, "expired");
        return;
      }
      for (const threshold of dueThresholds(left, this.deps.warnDays, this.currentSent(approvedRaw))) {
        await this.fire(threshold, now, "warning");
      }
    } catch (err) {
      this.deps.log.error("reauth check failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private currentSent(cycleId: string): string[] {
    return this.deps.store.cycleId() === cycleId ? this.deps.store.sentThresholds() : [];
  }

  private async fire(threshold: string, now: Date, status: ReauthWebhookBody["status"]): Promise<void> {
    const approvedRaw = this.deps.store.approvedAt() ?? null;
    const cycle = approvedRaw ?? "none";
    if (this.currentSent(cycle).includes(threshold)) return;
    const approved = approvedRaw ? new Date(approvedRaw) : undefined;
    const expires = approved && !Number.isNaN(approved.getTime()) ? expiryFromApproval(approved, this.deps.validityDays) : undefined;
    const payload: ReauthWebhookBody = {
      profile: this.deps.profile,
      days_left: expires ? daysLeft(expires, now) : 0,
      expires_at: expires?.toISOString() ?? null,
      approved_at: approvedRaw,
      status,
    };
    if (this.deps.webhookUrl) {
      try {
        await postReauthWebhook(this.deps.webhookUrl, payload, { secret: this.deps.webhookSecret, fetch: this.deps.fetch });
        this.deps.log.info("reauth webhook sent", { profile: this.deps.profile, threshold, status });
      } catch (err) {
        this.deps.log.error("reauth webhook failed", { error: err instanceof Error ? err.message : String(err) });
        return;
      }
    } else {
      this.deps.log.warn("Monzo re-approval needed", { profile: this.deps.profile, threshold, days_left: payload.days_left, status });
    }
    await this.deps.store.markThresholdSent(threshold, cycle);
  }
}
