import type { CompletionWindow } from "./types.ts";
import { normalizeCompletionWindow } from "./completion-window.ts";
import { SECOND, MINUTE, THIRTY_MINUTES, TWO_HOURS } from "../shared/time.ts";

function env(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

function intEnv(key: string, fallback: number): number {
  const v = process.env[key];
  return v ? parseInt(v, 10) : fallback;
}

function requireEnv(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required environment variable: ${key}`);
  return v;
}

/**
 * Read a completion-window env var. Legacy tier names (priority/standard)
 * are aliased to their replacement; anything else is a startup error.
 */
function windowEnv(key: string, fallback: CompletionWindow): CompletionWindow {
  const raw = process.env[key];
  if (!raw) return fallback;
  const w = normalizeCompletionWindow(raw);
  if (!w) {
    throw new Error(
      `Invalid ${key}="${raw}": expected one of asap, balanced, flex`,
    );
  }
  return w;
}

export const config = {
  sail: {
    apiKey: requireEnv("SAIL_API_KEY"),
    baseUrl: env("SAIL_BASE_URL", "https://api.sailresearch.com/v1"),
    // Tight bound for status checks and job-creation calls. These should
    // return in milliseconds; anything past 30s is a stuck socket.
    pollTimeoutMs: intEnv("SAIL_POLL_TIMEOUT_MS", 30 * SECOND),
    // Caps the asap-window smoke tests in research-models. The inference
    // passthrough has no proxy-side timeout.
    inferenceTimeoutMs: intEnv("SAIL_INFERENCE_TIMEOUT_MS", 5 * MINUTE),
  },
  server: {
    port: intEnv("PORT", 4000),
    host: env("HOST", "0.0.0.0"),
  },
  defaults: {
    completionWindow: windowEnv("DEFAULT_COMPLETION_WINDOW", "balanced"),
  },
  windowTimeouts: {
    balanced: intEnv("TIMEOUT_BALANCED_MS", THIRTY_MINUTES),
    flex: intEnv("TIMEOUT_FLEX_MS", TWO_HOURS),
  },
  research: {
    // Max models researched / smoke tested in parallel. Bounds the load
    // placed on the proxy (and Sail upstream) during batch research and
    // `generate-models-json --smoke-test`.
    maxConcurrent: intEnv("MAX_CONCURRENT_RESEARCH", 5),
    // Completion window used for pi research LLM calls and preset smoke
    // tests. asap is the passthrough path — pricier per token, but research
    // prompts are tiny and it turns 30-minute batch waits into
    // interactive-latency calls. The research models must support this window.
    window: windowEnv("RESEARCH_WINDOW", "asap"),
    // Models the pi research agent runs on, in preference order. The next
    // one is tried when Sail reports the current one out of capacity or its
    // session gives no usable answer.
    // Every model listed must support the research window.
    models: env("RESEARCH_MODELS", "zai-org/GLM-5.3,moonshotai/Kimi-K3.1-Pro")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean),
    // Slack added on top of a window's server-side timeout to form the
    // client-side smoke-test cap. The proxy applies no timeout of its own to
    // forwarded requests (only flex polling is bounded, by TIMEOUT_FLEX_MS),
    // so for asap and balanced this client-side cap is the only bound on a
    // smoke request. Flex jobs still get their full window to complete.
    smokeTimeoutSlackMs: intEnv("SMOKE_TEST_TIMEOUT_SLACK_MS", MINUTE),
    // Max preset smoke tests in flight at once within a single model.
    presetConcurrency: intEnv("RESEARCH_PRESET_CONCURRENCY", 3),
    // Cap on docs-scraper page fetches and on each web_fetch call in a
    // research session.
    scrapeTimeoutMs: intEnv("SCRAPE_TIMEOUT_MS", 30 * SECOND),
  },
  logging: {
    level: env("LOG_LEVEL", "info"),
    dir: env("LOG_DIR", "data/logs"),
  },
  proxyApiKey: env("PROXY_API_KEY", ""),
  trustTailscaleHeaders: ["1", "true"].includes(
    env("TRUST_TAILSCALE_HEADERS", "").toLowerCase(),
  ),
};

/**
 * Configured timeout for a window: TIMEOUT_FLEX_MS bounds flex polling in
 * the proxy and is also the base of the client-side flex smoke-test cap;
 * TIMEOUT_BALANCED_MS is read only for the balanced smoke-test cap (balanced
 * is not polled). asap is intentionally excluded — it goes through the
 * passthrough path and has no window timeout, so a 0 here was a footgun
 * (immediate expiry) for any caller that accidentally passed "asap". The
 * type system now catches that at the call site.
 */
export function getTimeoutMs(
  window: Exclude<CompletionWindow, "asap">,
): number {
  return config.windowTimeouts[window];
}
