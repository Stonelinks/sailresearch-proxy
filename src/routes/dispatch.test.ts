import { describe, test, expect } from "bun:test";
import { rewriteForWindowPrefix } from "./dispatch.ts";
import { COMPLETION_WINDOWS } from "../completion-window.ts";

const windows = [...COMPLETION_WINDOWS];

describe("rewriteForWindowPrefix", () => {
  test("preserves identity headers while adding the window", () => {
    const req = new Request("http://localhost/flex/v1/chat/completions", {
      method: "POST",
      headers: { "Tailscale-User-Login": "person@example.com" },
      body: "{}",
    });
    const result = rewriteForWindowPrefix(req);
    expect(result!.req.headers.get("tailscale-user-login")).toBe(
      "person@example.com",
    );
    expect(result!.req.headers.get("x-completion-window")).toBe("flex");
  });

  test("returns null for non-prefixed /v1/ paths", () => {
    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
    });
    expect(rewriteForWindowPrefix(req)).toBeNull();
  });

  test("returns null for invalid window prefix", () => {
    const req = new Request("http://localhost/urgent/v1/chat/completions", {
      method: "POST",
    });
    expect(rewriteForWindowPrefix(req)).toBeNull();
  });

  test("returns null for /health (no /v1/ segment)", () => {
    const req = new Request("http://localhost/health");
    expect(rewriteForWindowPrefix(req)).toBeNull();
  });

  test("returns null for /api/dashboard/jobs", () => {
    const req = new Request("http://localhost/api/dashboard/jobs");
    expect(rewriteForWindowPrefix(req)).toBeNull();
  });

  test.each(windows)(
    "rewrites /%s/v1/chat/completions to /v1/chat/completions",
    (window) => {
      const req = new Request(
        `http://localhost/${window}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "test", messages: [] }),
        },
      );
      const result = rewriteForWindowPrefix(req);
      expect(result).not.toBeNull();
      expect(result!.prefix).toBe(window);
      expect(result!.pathname).toBe("/v1/chat/completions");
      expect(result!.req.headers.get("x-completion-window")).toBe(window);
      expect(result!.req.headers.get("x-completion-window")).toBe(window);
    },
  );

  test.each(windows)("rewrites /%s/v1/messages preserving body", (window) => {
    const req = new Request(`http://localhost/${window}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "test", messages: [] }),
    });
    const result = rewriteForWindowPrefix(req);
    expect(result).not.toBeNull();
    expect(result!.pathname).toBe("/v1/messages");
  });

  test.each(windows)("rewrites GET /%s/v1/models", (window) => {
    const req = new Request(`http://localhost/${window}/v1/models`, {
      method: "GET",
    });
    const result = rewriteForWindowPrefix(req);
    expect(result).not.toBeNull();
    expect(result!.pathname).toBe("/v1/models");
    expect(result!.req.method).toBe("GET");
  });

  test.each([
    ["priority", "balanced"],
    ["standard", "balanced"],
  ] as const)("aliases retired /%s prefix to %s", (legacy, current) => {
    const req = new Request(`http://localhost/${legacy}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "test", messages: [] }),
    });
    const result = rewriteForWindowPrefix(req);
    expect(result).not.toBeNull();
    expect(result!.prefix).toBe(current);
    expect(result!.pathname).toBe("/v1/chat/completions");
    expect(result!.req.headers.get("x-completion-window")).toBe(current);
    expect(new URL(result!.req.url).pathname).toBe("/v1/chat/completions");
  });

  test("injected x-completion-window overrides any existing value", () => {
    const req = new Request("http://localhost/flex/v1/models", {
      method: "GET",
      headers: { "X-Completion-Window": "asap" },
    });
    const result = rewriteForWindowPrefix(req);
    expect(result!.req.headers.get("x-completion-window")).toBe("flex");
  });
});
