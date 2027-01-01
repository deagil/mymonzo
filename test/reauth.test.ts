import { describe, expect, it } from "vitest";
import { silentLogger } from "../src/logger.js";
import {
  classifyReauth,
  daysLeft,
  dueThresholds,
  expiryFromApproval,
  parseWarnDays,
  ReauthScheduler,
  signWebhookBody,
  type ReauthStore,
} from "../src/reauth.js";

class MemoryReauthStore implements ReauthStore {
  approved: string | undefined;
  awaiting = false;
  sent: { cycle: string; thresholds: string[] } | undefined;
  approvedAt() {
    return this.approved;
  }
  awaitingApproval() {
    return this.awaiting;
  }
  sentThresholds() {
    return this.sent?.thresholds ?? [];
  }
  cycleId() {
    return this.sent?.cycle;
  }
  async recordApproval(at: string) {
    this.approved = at;
    this.awaiting = false;
    this.sent = { cycle: at, thresholds: [] };
  }
  async markAwaitingApproval(awaiting: boolean) {
    this.awaiting = awaiting;
  }
  async markThresholdSent(threshold: string, cycleId: string) {
    const prev = this.sent?.cycle === cycleId ? this.sent.thresholds : [];
    this.sent = { cycle: cycleId, thresholds: prev.includes(threshold) ? prev : [...prev, threshold] };
  }
}

describe("reauth helpers", () => {
  it("parses warn days and defaults to 14,7,3,1", () => {
    expect(parseWarnDays(undefined)).toEqual([14, 7, 3, 1]);
    expect(parseWarnDays("7, 1, 7")).toEqual([7, 1]);
  });

  it("computes 90-day expiry and days left", () => {
    const approved = new Date("2026-01-01T00:00:00Z");
    const expires = expiryFromApproval(approved);
    expect(expires.toISOString()).toBe("2026-04-01T00:00:00.000Z");
    expect(daysLeft(expires, new Date("2026-03-18T00:00:00Z"))).toBe(14);
    expect(daysLeft(expires, new Date("2026-04-01T00:00:00Z"))).toBe(0);
    expect(daysLeft(expires, new Date("2026-04-02T00:00:00Z"))).toBe(-1);
  });

  it("classifies warning and expired windows", () => {
    const approvedAt = new Date("2026-01-01T00:00:00Z");
    expect(classifyReauth({ connected: true, needsApproval: false, approvedAt, now: new Date("2026-02-01T00:00:00Z") }).status).toBe("ok");
    expect(classifyReauth({ connected: true, needsApproval: false, approvedAt, now: new Date("2026-03-20T00:00:00Z") })).toMatchObject({
      status: "warning",
      days_left: 12,
    });
    expect(classifyReauth({ connected: true, needsApproval: false, approvedAt, now: new Date("2026-04-02T00:00:00Z") }).status).toBe("expired");
  });

  it("returns due thresholds once each", () => {
    expect(dueThresholds(14, [14, 7, 3, 1], [])).toEqual(["14"]);
    expect(dueThresholds(7, [14, 7, 3, 1], ["14"])).toEqual(["7"]);
    expect(dueThresholds(10, [14, 7, 3, 1], ["14"])).toEqual([]);
    expect(dueThresholds(0, [14, 7, 3, 1], [])).toEqual([]);
  });
});

describe("ReauthScheduler", () => {
  it("fires each threshold once per approval cycle, including after a restart", async () => {
    const store = new MemoryReauthStore();
    await store.recordApproval("2026-01-01T00:00:00.000Z");
    const posts: unknown[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const make = (now: string) =>
      new ReauthScheduler({
        store,
        profile: "dylan",
        webhookUrl: "https://hooks.example/reauth",
        webhookSecret: "s3cret",
        warnDays: [14, 7, 3, 1],
        validityDays: 90,
        log: silentLogger,
        now: () => new Date(now),
        fetch: fetchImpl,
      });

    await make("2026-03-18T00:00:00Z").runOnce();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ profile: "dylan", status: "warning", days_left: 14 });

    await make("2026-03-18T12:00:00Z").runOnce();
    expect(posts).toHaveLength(1);

    await make("2026-03-25T00:00:00Z").runOnce();
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ days_left: 7 });

    await make("2026-04-02T00:00:00Z").runOnce();
    expect(posts).toHaveLength(3);
    expect(posts[2]).toMatchObject({ status: "expired" });

    await make("2026-04-03T00:00:00Z").runOnce();
    expect(posts).toHaveLength(3);
  });

  it("sends expired immediately and only once", async () => {
    const store = new MemoryReauthStore();
    await store.recordApproval("2026-01-01T00:00:00.000Z");
    const posts: unknown[] = [];
    const scheduler = new ReauthScheduler({
      store,
      profile: "partner",
      webhookUrl: "https://hooks.example/reauth",
      webhookSecret: undefined,
      warnDays: [14, 7, 3, 1],
      validityDays: 90,
      log: silentLogger,
      now: () => new Date("2026-02-01T00:00:00Z"),
      fetch: (async (_url, init) => {
        posts.push({ body: JSON.parse(String(init?.body)), headers: init?.headers });
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });
    await scheduler.notifyExpired();
    await scheduler.notifyExpired();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ body: { profile: "partner", status: "expired" } });
  });

  it("signs the webhook body when a secret is set", () => {
    expect(signWebhookBody("secret", '{"a":1}')).toMatch(/^[0-9a-f]{64}$/);
  });

  it("starts a new cycle after a fresh approval so thresholds can fire again", async () => {
    const store = new MemoryReauthStore();
    await store.recordApproval("2026-01-01T00:00:00.000Z");
    const posts: string[] = [];
    const scheduler = (now: string) =>
      new ReauthScheduler({
        store,
        profile: "dylan",
        webhookUrl: "https://hooks.example/reauth",
        webhookSecret: undefined,
        warnDays: [14],
        validityDays: 90,
        log: silentLogger,
        now: () => new Date(now),
        fetch: (async (_url, init) => {
          posts.push(String(init?.body));
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
      });
    await scheduler("2026-03-18T00:00:00Z").runOnce();
    expect(posts).toHaveLength(1);
    await store.recordApproval("2026-04-02T00:00:00.000Z");
    await scheduler("2026-06-17T00:00:00Z").runOnce();
    expect(posts).toHaveLength(2);
  });
});
