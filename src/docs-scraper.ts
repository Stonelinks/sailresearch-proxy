/**
 * Read model capabilities and prices from the tables on Sail's docs site, with
 * no LLM calls.
 *
 * Both scrapers read the HTML pages. The `.md` exports of the same pages leave
 * the capability cells empty, and neither Sail's OpenAPI spec nor its
 * `/v1/models` response carries capabilities or prices.
 *
 * A model whose rows cannot be read in full is left out of the result, and a
 * page that yields no models throws. Callers keep the stored values in both
 * cases, so a changed page format never erases good data.
 */
import { log } from "../shared/logger.ts";
import { type ModelPriceInput, type CompletionWindow } from "./types.ts";
import { config } from "./config.ts";
import { isValidCompletionWindow } from "./completion-window.ts";

export interface ModelCapabilities {
  supportsImage: boolean;
  reasoning: boolean;
}

async function fetchDocs(url: string): Promise<string> {
  log.info(`[docs-scraper] fetching ${url}`);
  const res = await fetch(url, {
    signal: AbortSignal.timeout(config.research.scrapeTimeoutMs),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: ${res.status} ${res.statusText}`);
  }
  return res.text();
}

/** The one model id in a table row or group, or undefined if there is not exactly one. */
function modelIdIn(html: string): string | undefined {
  const ids = [...html.matchAll(/<code>([^<]+)<\/code>/g)];
  return ids.length === 1 ? ids[0]![1]!.trim() : undefined;
}

/**
 * Parse the tables on the Models page. Each model is one row:
 *
 *   <tr class="cap-row">
 *     ... <code>org/model-id</code> ...
 *     <td class="cap-cell cap-cell-bool is-true" data-cap="Image">...</td>
 *     <td class="cap-cell cap-cell-bool is-false" data-cap="Reasoning"></td>
 *   </tr>
 *
 * Only an explicit is-true or is-false counts; a row missing either is skipped.
 */
export function parseCapabilities(
  html: string,
): Map<string, ModelCapabilities> {
  const map = new Map<string, ModelCapabilities>();

  for (const [row] of html.matchAll(/<tr class="cap-row[\s"][\s\S]*?<\/tr>/g)) {
    const modelId = modelIdIn(row);
    const image = row.match(/\bis-(true|false)\b[^>]*data-cap="Image"/)?.[1];
    const reasoning = row.match(
      /\bis-(true|false)\b[^>]*data-cap="Reasoning"/,
    )?.[1];
    if (!modelId || !image || !reasoning) {
      log.warn(
        `[docs-scraper] skipping unreadable capability row for ${modelId ?? "unknown model"}`,
      );
      continue;
    }
    map.set(modelId, {
      supportsImage: image === "true",
      reasoning: reasoning === "true",
    });
  }

  return map;
}

/** Fetch the Models page and return modelId → capabilities. */
export async function scrapeModelCapabilities(): Promise<
  Map<string, ModelCapabilities>
> {
  const url = "https://docs.sailresearch.com/models";
  const map = parseCapabilities(await fetchDocs(url));
  if (map.size === 0) {
    throw new Error(
      `No capabilities found on ${url}; its format may have changed`,
    );
  }
  log.info(`[docs-scraper] capabilities: ${map.size} models`);
  return map;
}

/**
 * Parse the inference tables on the Pricing page. Each model is one <tbody>
 * with a row per completion window, and each row's aria-label holds its prices:
 *
 *   <tbody class="pricing-model-group">
 *     <tr class="pricing-row ..." aria-label="GLM-5.3 Default (ASAP) pricing:
 *         input $0.98, cached $0.18, output $3.08 per 1M tokens.">
 *       ... <code>zai-org/GLM-5.3</code> ...
 *     </tr>
 *     <tr class="pricing-row ..." aria-label="GLM-5.3 Flex pricing: ...">
 *   </tbody>
 *
 * Every row must give a price for a distinct known window, or the whole model
 * is skipped: storing the rows that did parse would delete the other windows'
 * prices. A model with more than one <tbody> is skipped for the same reason.
 */
const PRICE_LABEL_RE =
  /aria-label="[^"]*?\b(Default \(ASAP\)|ASAP|Balanced|Flex) pricing: input \$([\d.]+), (?:cached \$([\d.]+), )?output \$([\d.]+) per 1M tokens/g;

export function parsePricing(html: string): Map<string, ModelPriceInput[]> {
  const map = new Map<string, ModelPriceInput[]>();
  const seen = new Set<string>();

  for (const [group] of html.matchAll(/<tbody[\s\S]*?<\/tbody>/g)) {
    if (!group.includes("pricing-row")) continue; // the Sailbox price table

    const modelId = modelIdIn(group);
    const byWindow = new Map<CompletionWindow, ModelPriceInput>();
    for (const [, label, input, cached, output] of group.matchAll(
      PRICE_LABEL_RE,
    )) {
      const window = label === "Default (ASAP)" ? "asap" : label!.toLowerCase();
      const price = {
        inputPerMTok: Number(input),
        cachedInputPerMTok: cached === undefined ? null : Number(cached),
        outputPerMTok: Number(output),
      };
      if (
        isValidCompletionWindow(window) &&
        price.inputPerMTok > 0 &&
        price.outputPerMTok > 0 &&
        !Number.isNaN(price.cachedInputPerMTok)
      ) {
        byWindow.set(window, { completionWindow: window, ...price });
      }
    }

    const rowCount = group.split("<tr").length - 1;
    const repeated = modelId !== undefined && seen.has(modelId);
    if (modelId) seen.add(modelId);
    if (!modelId || repeated || rowCount === 0 || byWindow.size !== rowCount) {
      log.warn(
        `[docs-scraper] skipping prices for ${modelId ?? "unknown model"}: ${repeated ? "listed more than once" : `read ${byWindow.size} of ${rowCount} rows`}`,
      );
      if (modelId) map.delete(modelId);
      continue;
    }
    map.set(modelId, [...byWindow.values()]);
  }

  return map;
}

/** Fetch the Pricing page and return modelId → price per completion window. */
export async function scrapePricing(): Promise<Map<string, ModelPriceInput[]>> {
  const url = "https://docs.sailresearch.com/pricing";
  const map = parsePricing(await fetchDocs(url));
  if (map.size === 0) {
    throw new Error(`No prices found on ${url}; its format may have changed`);
  }
  log.info(`[docs-scraper] pricing: ${map.size} models`);
  return map;
}
