import { afterEach, expect, test } from "bun:test";
import { callerFor } from "./identity.ts";
import { config } from "./config.ts";

const trusted = config.trustTailscaleHeaders;
afterEach(() => {
  config.trustTailscaleHeaders = trusted;
});

function request(headers: Record<string, string>) {
  return new Request("http://localhost/v1/models", { headers });
}

test("identity is off by default", () => {
  config.trustTailscaleHeaders = false;
  expect(
    callerFor(request({ "Tailscale-User-Login": "person@example.com" })),
  ).toBeNull();
});

test("trusted login is trimmed and lowercased", () => {
  config.trustTailscaleHeaders = true;
  expect(
    callerFor(request({ "Tailscale-User-Login": "  Person@Example.COM " })),
  ).toBe("person@example.com");
});

test("uses the last forwarded address when login is blank", () => {
  config.trustTailscaleHeaders = true;
  expect(
    callerFor(
      request({
        "Tailscale-User-Login": " ",
        "X-Forwarded-For": "192.0.2.1, 100.64.0.2 ",
      }),
    ),
  ).toBe("ip:100.64.0.2");
});

test("headerless loopback calls are internal", () => {
  config.trustTailscaleHeaders = true;
  expect(callerFor(request({}))).toBe("internal");
});
