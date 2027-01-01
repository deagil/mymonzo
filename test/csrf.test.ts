import { describe, expect, it } from "vitest";
import { hostsMatch, publicOrigin, sameOriginRequest } from "../src/web/csrf.js";
import { parseAuthMode } from "../src/config.js";

function req(headers: Record<string, string>, encrypted = false) {
  return { headers, socket: encrypted ? { encrypted: true } : {} } as never;
}

describe("CSRF origin check", () => {
  it("matches hosts with and without default ports", () => {
    expect(hostsMatch("umbrel.local:38310", "umbrel.local:38310", "http", "http")).toBe(true);
    expect(hostsMatch("localhost", "localhost:80", "http", "http")).toBe(true);
    expect(hostsMatch("umbrel.local:38310", "umbrel.local", "http", "http")).toBe(true);
    expect(hostsMatch("umbrel.local:38310", "other.local:38310", "http", "http")).toBe(false);
    expect(hostsMatch("umbrel.local:38310", "umbrel.local:80", "http", "http")).toBe(false);
  });

  it("honours X-Forwarded-Host and Proto only when TRUST_PROXY is on", () => {
    const headers = {
      origin: "http://umbrel.local:38310",
      host: "mymonzo-dylan:3000",
      "x-forwarded-host": "umbrel.local:38310",
      "x-forwarded-proto": "http",
    };
    expect(sameOriginRequest(req(headers), true)).toBe(true);
    expect(sameOriginRequest(req(headers), false)).toBe(false);
  });

  it("accepts a forwarded host that dropped the public port", () => {
    expect(sameOriginRequest(req({
      origin: "http://umbrel.local:38310",
      host: "picker",
      "x-forwarded-host": "umbrel.local",
      "x-forwarded-proto": "http",
    }), true)).toBe(true);
  });

  it("refuses a different site and a scheme mismatch", () => {
    expect(sameOriginRequest(req({
      origin: "https://evil.example",
      host: "umbrel.local:38310",
    }), false)).toBe(false);
    expect(sameOriginRequest(req({
      origin: "https://umbrel.local:38310",
      host: "umbrel.local:38310",
      "x-forwarded-proto": "http",
    }), true)).toBe(false);
    expect(sameOriginRequest(req({ origin: "http://umbrel.local:38310", host: "umbrel.local:38310", "sec-fetch-site": "cross-site" }), false)).toBe(false);
  });

  it("builds the public origin from forwarded headers", () => {
    expect(publicOrigin(req({
      host: "mymonzo-dylan:3000",
      "x-forwarded-host": "umbrel.tail1dd167.ts.net:38310",
      "x-forwarded-proto": "http",
    }), true)).toBe("http://umbrel.tail1dd167.ts.net:38310");
  });
});

describe("AUTH_MODE", () => {
  it("defaults to password and accepts proxy aliases", () => {
    expect(parseAuthMode({})).toBe("password");
    expect(parseAuthMode({ AUTH_MODE: "proxy" })).toBe("proxy");
    expect(parseAuthMode({ DISABLE_WEB_AUTH: "1" })).toBe("proxy");
  });
});
