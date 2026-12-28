import { describe, test, expect, spyOn, beforeEach, afterEach } from "bun:test";
import {
  parseCapabilities,
  parsePricing,
  scrapeModelCapabilities,
  scrapePricing,
} from "./docs-scraper.ts";

// The tables from https://docs.sailresearch.com/models and /pricing, saved
// unchanged on 2026-12-27.
const fixture = (name: string) =>
  Bun.file(`${import.meta.dir}/__fixtures__/${name}`).text();
const modelsPage = await fixture("sail-models.html");
const pricingPage = await fixture("sail-pricing.html");

describe("parseCapabilities", () => {
  test("reads every model on the page", () => {
    const caps = (supportsImage: boolean) => ({
      supportsImage,
      reasoning: true,
    });
    expect(Object.fromEntries(parseCapabilities(modelsPage))).toEqual({
      "moonshotai/Kimi-K3.1-Pro": caps(true),
      "moonshotai/Kimi-K3": caps(true),
      "zai-org/GLM-5.3": caps(false),
      "zai-org/GLM-5.3-Flash": caps(true),
      "deepseek-ai/DeepSeek-V4.1-Flash-1214": caps(true),
      "deepseek-ai/DeepSeek-V4.1-Flash-1017": caps(true),
      "deepseek-ai/DeepSeek-V4-Flash-0731": caps(false),
      "google/gemma-4-31B-it": caps(true),
      "nvidia/Gemma-4-31B-IT-NVFP4": caps(true),
      "thinkingmachines/Inkling-2-Mini": caps(true),
      "Amazon-FMR/Ergo": caps(false),
      "Qwen/Qwen3.6-35B-A3B": caps(true),
    });
  });

  test("reads is-false on Reasoning as false", () => {
    const page = modelsPage.replace(
      'is-true" data-cap="Reasoning"',
      'is-false" data-cap="Reasoning"',
    );
    expect(parseCapabilities(page).get("moonshotai/Kimi-K3.1-Pro")).toEqual({
      supportsImage: true,
      reasoning: false,
    });
  });

  test("skips a model whose cell says neither true nor false", () => {
    const page = modelsPage.replace('is-true" data-cap="Image"', '"');
    const map = parseCapabilities(page);
    expect(map.has("moonshotai/Kimi-K3.1-Pro")).toBe(false);
    expect(map.size).toBe(11);
  });

  test("does not read a missing cell from the markup after the row", () => {
    const start = modelsPage.indexOf('<tr class="cap-row');
    const end = modelsPage.indexOf("</tr>", start);
    const row = modelsPage.slice(start, end).replace('data-cap="Image"', "");
    const next = '</tr><tr><td class="is-false" data-cap="Image"></td></tr>';
    expect(parseCapabilities(row + next).size).toBe(0);
  });
});

describe("parsePricing", () => {
  test("reads every model and window, and ignores the Sailbox table", () => {
    const map = parsePricing(pricingPage);
    expect(map.size).toBe(12);
    expect([...map.values()].flat()).toHaveLength(34);
    expect(map.get("zai-org/GLM-5.3")).toEqual([
      {
        completionWindow: "asap",
        inputPerMTok: 0.98,
        cachedInputPerMTok: 0.18,
        outputPerMTok: 3.08,
      },
      {
        completionWindow: "balanced",
        inputPerMTok: 0.5,
        cachedInputPerMTok: 0.12,
        outputPerMTok: 2.5,
      },
      {
        completionWindow: "flex",
        inputPerMTok: 0.4,
        cachedInputPerMTok: 0.08,
        outputPerMTok: 1.8,
      },
    ]);
    expect(map.get("Qwen/Qwen3.6-35B-A3B")).toEqual([
      {
        completionWindow: "flex",
        inputPerMTok: 0.05,
        cachedInputPerMTok: 0.02,
        outputPerMTok: 0.4,
      },
    ]);
    // A cached price of $0 is a price, not a missing one.
    expect(
      map
        .get("deepseek-ai/DeepSeek-V4.1-Flash-1214")!
        .find((p) => p.completionWindow === "flex")!.cachedInputPerMTok,
    ).toBe(0);
  });

  test("an omitted cached price is null", () => {
    const page = pricingPage.replace("cached $0.20, ", "");
    expect(
      parsePricing(page).get("moonshotai/Kimi-K3.1-Pro")![0]!
        .cachedInputPerMTok,
    ).toBeNull();
  });

  test.each([
    ["an unknown window", "Kimi K3.1 Pro Balanced", "Kimi K3.1 Pro Priority"],
    ["an unreadable price", "input $1.20, cached $0.15", "input TBD"],
    ["a zero price", "input $1.20", "input $0"],
  ])("skips the whole model when a row has %s", (_name, from, to) => {
    const map = parsePricing(pricingPage.replace(from, to));
    expect(map.has("moonshotai/Kimi-K3.1-Pro")).toBe(false);
    expect(map.size).toBe(11);
  });
});

describe("parsePricing with a changed grouping", () => {
  const row = (id: string, window: string) =>
    `<tr class="pricing-row" aria-label="M ${window} pricing: input $1, cached $1, output $2 per 1M tokens."><td><code>${id}</code></td></tr>`;

  test.each([
    [
      "one group per window",
      `<tbody>${row("a/b", "ASAP")}</tbody><tbody>${row("a/b", "Flex")}</tbody>`,
    ],
    [
      "two models in one group",
      `<tbody>${row("a/b", "ASAP")}${row("c/d", "Flex")}</tbody>`,
    ],
    [
      "a group without table rows",
      `<tbody class="pricing-rows"><code>a/b</code></tbody>`,
    ],
    ["a page cut off inside a group", `<tbody>${row("a/b", "ASAP")}`],
  ])("reads no prices from %s", (_name, page) => {
    expect(parsePricing(page).size).toBe(0);
  });
});

describe("scraping a page", () => {
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
  beforeEach(() => {
    fetchSpy = spyOn(globalThis, "fetch");
  });
  const respond = (body: string, status = 200) =>
    fetchSpy.mockImplementation(
      (async () => new Response(body, { status })) as any,
    );
  afterEach(() => fetchSpy.mockRestore());

  test.each([
    ["scrapePricing", scrapePricing, pricingPage],
    ["scrapeModelCapabilities", scrapeModelCapabilities, modelsPage],
  ])(
    "%s returns the models, or throws when there are none",
    async (_n, scrape, page) => {
      respond(page);
      expect((await scrape()).size).toBe(12);
      respond("<table></table>");
      await expect(scrape()).rejects.toThrow("format may have changed");
      respond("Not Found", 404);
      await expect(scrape()).rejects.toThrow("Failed to fetch");
    },
  );
});
