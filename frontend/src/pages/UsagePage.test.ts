import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mount, unmount } from "svelte";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: { body?: string }) => {
      const { query } = JSON.parse(String(init?.body ?? "{}"));
      expect(query).toContain("query Usage");
      return Response.json(
        { data: { usage: [] } },
        { headers: { "content-type": "application/json" } },
      );
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

test("UsagePage renders the period controls and empty state", async () => {
  const { default: UsagePage } = await import("./UsagePage.svelte");
  const component = mount(UsagePage, { target: document.body });
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("No usage in this period."),
  );
  expect(document.body.textContent).toContain("Last 7 days");
  expect(document.body.textContent).toContain("Last 30 days");
  expect(document.body.textContent).toContain(
    "prompts and replies are not stored",
  );
  unmount(component);
});
