import { expect, test } from "bun:test";
import { crossSiteBlocked } from "./cross-site.ts";

function request(
  path: string,
  headers: Record<string, string>,
  method = "POST",
) {
  return new Request(`http://proxy.local${path}`, {
    method,
    headers: { host: "proxy.local", ...headers },
  });
}

test.each([
  ["/v1/chat/completions", "cross-site", true],
  ["/flex/v1/responses", "same-site", true],
  ["/graphql", "cross-site", true],
  ["/v1/messages", "same-origin", false],
  ["/v1/messages", "none", false],
  ["/v1/models", "cross-site", false],
])("%s with Sec-Fetch-Site %s blocked=%s", (path, site, expected) => {
  const method = path === "/v1/models" ? "GET" : "POST";
  expect(
    crossSiteBlocked(request(path, { "sec-fetch-site": site }, method)),
  ).toBe(expected);
});

test("websocket upgrades from another site are rejected", () => {
  expect(
    crossSiteBlocked(
      request(
        "/graphql",
        {
          upgrade: "websocket",
          "sec-fetch-site": "cross-site",
        },
        "GET",
      ),
    ),
  ).toBe(true);
});

test.each([
  ["http://other.local", true],
  ["null", true],
  ["http://proxy.local", false],
])("Origin %s blocked=%s", (origin, expected) => {
  expect(crossSiteBlocked(request("/v1/responses", { origin }))).toBe(expected);
});

test("clients without browser headers are allowed", () => {
  expect(crossSiteBlocked(request("/graphql", {}))).toBe(false);
});
