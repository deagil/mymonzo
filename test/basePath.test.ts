import { describe, expect, it } from "vitest";
import { normalizeBasePath, stripBasePath, withBasePath } from "../src/basePath.js";
import { loadConfig } from "../src/config.js";

describe("BASE_PATH", () => {
  it("normalizes prefixes", () => {
    expect(normalizeBasePath(undefined)).toBe("");
    expect(normalizeBasePath("/")).toBe("");
    expect(normalizeBasePath("dylan")).toBe("/dylan");
    expect(normalizeBasePath("/dylan/")).toBe("/dylan");
    expect(normalizeBasePath("/partner")).toBe("/partner");
  });

  it("rejects unsafe paths", () => {
    expect(() => normalizeBasePath("/../etc")).toThrow(/BASE_PATH/);
    expect(() => normalizeBasePath("/dylan/../x")).toThrow(/BASE_PATH/);
  });

  it("strips and joins prefixes", () => {
    expect(stripBasePath("/dylan", "/dylan")).toBe("/");
    expect(stripBasePath("/dylan", "/dylan/api/session")).toBe("/api/session");
    expect(stripBasePath("/dylan", "/partner")).toBeUndefined();
    expect(withBasePath("/dylan", "/oauth/callback")).toBe("/dylan/oauth/callback");
    expect(withBasePath("", "/mcp")).toBe("/mcp");
  });

  it("reads BASE_PATH, PROFILE_NAME and MCP_TOKEN from the environment", () => {
    const cfg = loadConfig({ BASE_PATH: "/dylan", PROFILE_NAME: "dylan", MCP_TOKEN: "tok", AUTH_MODE: "proxy" });
    expect(cfg.basePath).toBe("/dylan");
    expect(cfg.profileName).toBe("dylan");
    expect(cfg.agentApiToken).toBe("tok");
    expect(cfg.authMode).toBe("proxy");
  });
});
