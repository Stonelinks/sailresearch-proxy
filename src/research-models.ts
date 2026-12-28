/**
 * Research AI model metadata using the pi SDK and upsert into the database.
 *
 * Library exports used by the server (e.g. GraphQL `refetchModel` mutation
 * via `research-models-runner.ts`):
 *   - `parseAndValidatePiOutput` — validate raw JSON from pi SDK
 *   - `runPiResearch` — run pi SDK prompt for a single model
 *   - `upsertModelMeta` — write research results to the database
 */
import {
  isValidCompletionWindow,
  COMPLETION_WINDOWS,
} from "./completion-window.ts";
import {
  type ModelPriceInput,
  type ModelResearchResult,
  type SamplingParamValue,
  type SamplingPresetInput,
} from "./types.ts";
import type { CompletionWindow } from "./types.ts";
import type { PrismaClient } from "./generated/prisma/client.ts";
import { runPiPrompt } from "./pi-session.ts";
import { extractJson } from "../shared/extract-json.ts";
import { log } from "../shared/logger.ts";
import { config, getTimeoutMs } from "./config.ts";
import { mapSettledWithLimit } from "./concurrency.ts";

// ─── Validation ─────────────────────────────────────────────────────────────

function isSamplingParamValue(v: unknown): v is SamplingParamValue {
  return (
    typeof v === "number" || typeof v === "string" || typeof v === "boolean"
  );
}

function validateSamplingPreset(
  raw: unknown,
  index: number,
): SamplingPresetInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(
      `samplingPresets[${index}]: expected object, got ${typeof raw}`,
    );
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw new Error(
      `samplingPresets[${index}]: "name" must be a non-empty string`,
    );
  }
  if (typeof obj.description !== "string") {
    throw new Error(
      `samplingPresets[${index}]: "description" must be a string`,
    );
  }
  if (
    typeof obj.params !== "object" ||
    obj.params === null ||
    Array.isArray(obj.params)
  ) {
    throw new Error(`samplingPresets[${index}]: "params" must be an object`);
  }

  const params: Record<string, SamplingParamValue> = {};
  for (const [key, val] of Object.entries(
    obj.params as Record<string, unknown>,
  )) {
    if (!isSamplingParamValue(val)) {
      throw new Error(
        `samplingPresets[${index}].params.${key}: expected number|string|boolean, got ${typeof val}`,
      );
    }
    params[key] = val;
  }

  return { name: obj.name, description: obj.description, params };
}

function validatePriceEntry(raw: unknown, index: number): ModelPriceInput {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`prices[${index}]: expected object, got ${typeof raw}`);
  }
  const obj = raw as Record<string, unknown>;

  if (
    typeof obj.completionWindow !== "string" ||
    !isValidCompletionWindow(obj.completionWindow)
  ) {
    throw new Error(
      `prices[${index}]: "completionWindow" must be one of ${COMPLETION_WINDOWS.join("|")}, got ${JSON.stringify(obj.completionWindow)}`,
    );
  }
  if (typeof obj.inputPerMTok !== "number") {
    throw new Error(
      `prices[${index}]: "inputPerMTok" must be a number, got ${typeof obj.inputPerMTok}`,
    );
  }
  if (typeof obj.outputPerMTok !== "number") {
    throw new Error(
      `prices[${index}]: "outputPerMTok" must be a number, got ${typeof obj.outputPerMTok}`,
    );
  }
  if (
    obj.cachedInputPerMTok !== undefined &&
    obj.cachedInputPerMTok !== null &&
    typeof obj.cachedInputPerMTok !== "number"
  ) {
    throw new Error(
      `prices[${index}]: "cachedInputPerMTok" must be a number or null, got ${typeof obj.cachedInputPerMTok}`,
    );
  }

  return {
    completionWindow: obj.completionWindow,
    inputPerMTok: obj.inputPerMTok,
    cachedInputPerMTok:
      typeof obj.cachedInputPerMTok === "number"
        ? obj.cachedInputPerMTok
        : null,
    outputPerMTok: obj.outputPerMTok,
  };
}

const VALID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;

type ThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];

function validateThinkingLevelMap(
  raw: unknown,
  reasoning: boolean,
): Record<string, string | null> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;

  const map: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_THINKING_LEVELS.includes(key as ThinkingLevel)) continue;
    if (val === null) {
      map[key] = null;
    } else if (typeof val === "string") {
      // The research LLM sometimes invents provider-specific values
      // ("enabled"/"disabled"), but Sail's reasoning_effort only accepts
      // none|minimal|low|medium|high|xhigh|max. Keep only the supported/
      // unsupported signal from research and normalize the wire value.
      map[key] = key === "off" ? "none" : key;
    }
    // skip non-string non-null values
  }
  // Sail treats "max" as another name for "xhigh".
  if (typeof (raw as Record<string, unknown>).max === "string") {
    map.xhigh = "xhigh";
  }
  if (Object.keys(map).length === 0) return null;
  // A model whose thinking is only on or off has no named levels, so research
  // marks them all unsupported. pi needs one level to turn thinking on.
  if (reasoning && !highestThinkingLevel(map)) map.high = "high";
  return map;
}

/**
 * Parse and validate raw JSON string from the pi SDK response into a typed
 * ModelResearchResult. Throws with a descriptive message on validation failure.
 */
export function parseAndValidatePiOutput(raw: string): ModelResearchResult {
  const jsonStr = extractJson(raw);
  if (!jsonStr) {
    throw new Error(`No JSON object found in pi output: ${raw.slice(0, 200)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (e) {
    log.warn(
      `[research-models] extractJson returned invalid JSON (${(e as Error).message}): ${jsonStr.slice(0, 300)}`,
    );
    throw new Error(`Invalid JSON: ${(e as Error).message}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Expected a JSON object, got ${Array.isArray(parsed) ? "array" : typeof parsed}`,
    );
  }

  const obj = parsed as Record<string, unknown>;

  // contextSize
  if (
    obj.contextSize !== undefined &&
    obj.contextSize !== null &&
    typeof obj.contextSize !== "number"
  ) {
    throw new Error(
      `"contextSize" must be a number or null, got ${typeof obj.contextSize}`,
    );
  }
  const contextSize: number | null =
    typeof obj.contextSize === "number" ? obj.contextSize : null;

  // samplingPresets
  if (
    obj.samplingPresets !== undefined &&
    !Array.isArray(obj.samplingPresets)
  ) {
    throw new Error(
      `"samplingPresets" must be an array, got ${typeof obj.samplingPresets}`,
    );
  }
  const rawPresets: unknown[] = Array.isArray(obj.samplingPresets)
    ? obj.samplingPresets
    : [];
  const samplingPresets: SamplingPresetInput[] = rawPresets.map((p, i) =>
    validateSamplingPreset(p, i),
  );

  // prices
  if (obj.prices !== undefined && !Array.isArray(obj.prices)) {
    throw new Error(`"prices" must be an array, got ${typeof obj.prices}`);
  }
  const rawPrices: unknown[] = Array.isArray(obj.prices) ? obj.prices : [];
  const seenWindows = new Set<string>();
  const prices: ModelPriceInput[] = rawPrices.map((p, i) => {
    const entry = validatePriceEntry(p, i);
    if (seenWindows.has(entry.completionWindow)) {
      throw new Error(
        `prices[${i}]: duplicate completionWindow "${entry.completionWindow}"`,
      );
    }
    seenWindows.add(entry.completionWindow);
    return entry;
  });

  // description
  if (
    obj.description !== undefined &&
    obj.description !== null &&
    typeof obj.description !== "string"
  ) {
    throw new Error(
      `"description" must be a string or null, got ${typeof obj.description}`,
    );
  }
  const description: string | null =
    typeof obj.description === "string" ? obj.description : null;

  // source
  if (
    obj.source !== undefined &&
    obj.source !== null &&
    typeof obj.source !== "string"
  ) {
    throw new Error(
      `"source" must be a string or null, got ${typeof obj.source}`,
    );
  }
  const source: string | null =
    typeof obj.source === "string" ? obj.source : null;

  // reasoning
  if (
    obj.reasoning !== undefined &&
    obj.reasoning !== null &&
    typeof obj.reasoning !== "boolean"
  ) {
    throw new Error(
      `"reasoning" must be a boolean or null, got ${typeof obj.reasoning}`,
    );
  }
  const reasoning: boolean =
    typeof obj.reasoning === "boolean" ? obj.reasoning : false;

  // thinkingLevelMap
  const thinkingLevelMap = validateThinkingLevelMap(
    obj.thinkingLevelMap,
    reasoning,
  );

  return {
    contextSize,
    samplingPresets,
    prices,
    description,
    source,
    supportsImage:
      typeof obj.supportsImage === "boolean" ? obj.supportsImage : false,
    reasoning,
    thinkingLevelMap,
  };
}

// ─── Run research for a single model ────────────────────────────────────────

const PI_PROMPT_TEMPLATE = (modelId: string) =>
  `Research the AI model "${modelId}" and return ONLY a JSON object with these fields:
- contextSize: maximum context window size in tokens (integer or null if unknown)
- samplingPresets: array of recommended sampling parameter presets, each with {name, description, params}. params can include temperature, top_p, top_k, max_tokens, etc. Use an empty array if none found.
- description: a one-sentence description of the model
- source: the HuggingFace model card URL or other authoritative source
- reasoning: boolean — true if the model supports extended thinking / chain-of-thought reasoning, false otherwise
- thinkingLevelMap: if reasoning is true, an object mapping thinking levels to provider values. Keys: "off", "minimal", "low", "medium", "high", "xhigh". Values: a string to send to the provider, or null if the level is unsupported. If reasoning is false, omit this field or set to null.

Do NOT include pricing — that is scraped separately from the Sail docs.

Do not answer from memory. Your only tool is web_fetch, which reads text files from huggingface.co. Before answering, fetch:
- https://huggingface.co/${modelId}/raw/main/README.md — the model card: what the model is, recommended sampling parameters, reasoning levels
- https://huggingface.co/${modelId}/raw/main/config.json — the context size is max_position_embeddings, sometimes nested under text_config
- https://huggingface.co/${modelId}/raw/main/generation_config.json — default sampling parameters; a 404 is normal
If the model reasons and the card does not say which levels it accepts or whether reasoning can be turned off, also fetch https://huggingface.co/${modelId}/raw/main/chat_template.jinja. If the card names a base model and lacks some of these facts, fetch the same files for the base model. If the model's top reasoning level is called "max", put it under "xhigh". Use null, or an empty array for samplingPresets, for anything the files do not say.

Return ONLY the JSON object, no markdown fences, no commentary. Examples:

Non-reasoning model:
{"contextSize": 131072, "samplingPresets": [{"name": "default", "description": "General purpose", "params": {"temperature": 0.7, "top_p": 0.95}}], "description": "A large language model by ...", "source": "https://huggingface.co/org/model", "reasoning": false}

Reasoning model:
{"contextSize": 262144, "samplingPresets": [{"name": "default", "description": "General purpose", "params": {"temperature": 0.7, "top_p": 0.95}}], "description": "A reasoning model by ...", "source": "https://huggingface.co/org/model", "reasoning": true, "thinkingLevelMap": {"off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh"}}`;

/** Every served model publishes a context size, so a reply without one means the
 *  research failed. Storing it would replace good data with nulls. */
function parseUsableReply(raw: string): ModelResearchResult {
  const result = parseAndValidatePiOutput(raw);
  const size = result.contextSize ?? 0;
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error(`no usable contextSize (got ${result.contextSize})`);
  }
  return result;
}

function isUsableReply(raw: string): boolean {
  try {
    parseUsableReply(raw);
    return true;
  } catch {
    return false;
  }
}

/** Throws when no research model gave a usable reply. */
export async function runPiResearch(
  modelId: string,
): Promise<ModelResearchResult> {
  const prompt = PI_PROMPT_TEMPLATE(modelId);

  const stdout = await runPiPrompt(prompt, isUsableReply);

  log.debug(`[pi-research] raw output for ${modelId}: ${stdout.slice(0, 300)}`);

  try {
    return parseUsableReply(stdout);
  } catch (e) {
    log.warn(
      `[pi-research] unusable reply for ${modelId}: ${e instanceof Error ? e.message : e}; raw reply: ${stdout.slice(0, 500)}`,
    );
    throw e;
  }
}

// ─── Smoke test presets ────────────────────────────────────────────────────

export interface SmokeTestResult {
  presetName: string;
  thinkingLevel: string | null;
  ok: boolean;
  error?: string;
  /** True when the request hit the client-side timeout rather than failing. */
  timedOut?: boolean;
  /** HTTP status of an error answer. */
  status?: number;
}

/**
 * Client-side timeout for a smoke test against a given window: the window's
 * configured timeout plus slack. The proxy applies no timeout of its own to
 * forwarded requests; only flex polling is bounded (TIMEOUT_FLEX_MS), and it
 * answers with a timeout error when that expires. For asap and balanced this
 * client-side cap is the only bound on the request. Flex jobs get their full
 * window to complete.
 */
export function smokeTimeoutForWindow(window: CompletionWindow): number {
  const serverBound =
    window === "asap" ? config.sail.inferenceTimeoutMs : getTimeoutMs(window);
  return serverBound + config.research.smokeTimeoutSlackMs;
}

/**
 * Generate a unique arithmetic prompt. Each call produces a different
 * question like "What is 42 + 17? Reply with just the number.", so every
 * smoke request is distinct and no response cached upstream is reused.
 */
function uniqueSmokePrompt(): string {
  const a = Math.floor(Math.random() * 1000);
  const b = Math.floor(Math.random() * 1000);
  return `What is ${a} + ${b}? Reply with just the number.`;
}

/**
 * Infer the thinkingFormat compat value based on the model's org/family.
 * See pi docs: https://pi.dev/docs/latest/models#openai-compatibility
 */
export function inferThinkingFormat(modelId: string): string | undefined {
  if (modelId.startsWith("zai-org/")) return "zai";
  if (modelId.startsWith("deepseek-ai/")) return "deepseek";
  if (modelId.startsWith("Qwen/")) return "qwen";
  return undefined;
}

/** The fields pi sends to turn thinking on with the generated config. */
function thinkingParams(modelId: string, effort: string) {
  const format = inferThinkingFormat(modelId);
  return {
    reasoning_effort: effort,
    ...(format === "qwen" && { enable_thinking: true }),
    ...(format === "deepseek" && { thinking: { type: "enabled" } }),
    ...(format === "zai" && {
      thinking: { type: "enabled", clear_thinking: false },
    }),
  };
}

/**
 * Smoke test a single preset + optional thinking level by sending a unique
 * arithmetic prompt through the proxy's /v1/chat/completions endpoint.
 * Each call uses a different prompt (e.g. "What is 42 + 17? Reply with just
 * the number.") so no response cached upstream is reused.
 *
 * @param thinkingLevel  The value to send, i.e. what the thinkingLevelMap
 *                holds for a level, not the level's key.
 * @param baseUrl  Full URL for the chat completions endpoint.
 *                Defaults to `http://127.0.0.1:{port}/v1/chat/completions`.
 * @param timeoutMs  Client-side cap on the request, defaulting to the proxy
 *                default window's server bound plus slack. Pass
 *                `smokeTimeoutForWindow(window)` when targeting a specific
 *                window so slow-but-legitimate batch jobs (e.g. flex) get
 *                their full window while a wedged socket still can't hang
 *                research forever.
 */
export async function smokeTestPreset(
  modelId: string,
  params: Record<string, SamplingParamValue>,
  thinkingLevel: string | null = null,
  baseUrl: string = `http://127.0.0.1:${config.server.port}/v1/chat/completions`,
  timeoutMs: number = smokeTimeoutForWindow(config.defaults.completionWindow),
): Promise<SmokeTestResult> {
  const url = baseUrl;

  const body: Record<string, unknown> = {
    model: modelId,
    messages: [{ role: "user", content: uniqueSmokePrompt() }],
    ...params,
  };

  if (thinkingLevel) {
    Object.assign(body, thinkingParams(modelId, thinkingLevel));
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      // Bun's fetch gives up after about 5 minutes without data, which would
      // cut a slow flex smoke test short; the signal above is the only limit.
      timeout: false,
    });

    if (!res.ok) {
      let errorDetail: string;
      try {
        const errBody = (await res.json()) as any;
        errorDetail =
          errBody?.error?.message ??
          JSON.stringify(errBody)?.slice(0, 200) ??
          res.statusText;
      } catch {
        errorDetail = `${res.status} ${res.statusText}`;
      }
      return {
        presetName: "",
        thinkingLevel,
        ok: false,
        status: res.status,
        error: errorDetail,
      };
    }

    const data = (await res.json()) as any;
    const content =
      data?.choices?.[0]?.message?.content ?? data?.output?.[0]?.text ?? "";
    const trimmed = typeof content === "string" ? content.trim() : "";

    if (trimmed.length === 0) {
      return {
        presetName: "",
        thinkingLevel,
        ok: false,
        error: "empty response content",
      };
    }

    return {
      presetName: "",
      thinkingLevel,
      ok: true,
    };
  } catch (err) {
    const timedOut =
      err instanceof DOMException &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    const msg = err instanceof Error ? err.message : String(err);
    return {
      presetName: "",
      thinkingLevel,
      ok: false,
      timedOut,
      error: timedOut ? `timed out after ${timeoutMs}ms` : msg,
    };
  }
}

/**
 * Find the highest thinking level with a non-null value in a thinkingLevelMap.
 * Returns the level's key, or null if no valid level found.
 */
function highestThinkingLevel(
  thinkingLevelMap: Record<string, string | null>,
): string | null {
  // Check levels from highest to lowest
  for (const level of ["xhigh", "high", "medium", "low", "minimal"] as const) {
    const value = thinkingLevelMap[level];
    if (value !== undefined && value !== null) {
      return level;
    }
  }
  return null;
}

/**
 * Smoke test all presets for a model. For each preset, tests base params
 * and (for reasoning models) one thinking level. Returns results for each
 * combination, with presetName filled in and thinkingLevel set to the level's
 * key in the map.
 *
 * Test cases run through a bounded pool (`config.research.presetConcurrency`)
 * so a single model's presets don't flood Sail. Result order matches the
 * sequential version: base then thinking-level, per preset.
 *
 * @param baseUrl  Full URL for the chat completions endpoint.
 *                Defaults to `http://127.0.0.1:{port}/v1/chat/completions`.
 * @param timeoutMs  Client-side cap per request — pass
 *                `smokeTimeoutForWindow(window)` for the window `baseUrl`
 *                targets. Defaults to the proxy default window's cap.
 */
export async function smokeTestPresets(
  modelId: string,
  presets: SamplingPresetInput[],
  thinkingLevelMap: Record<string, string | null> | null,
  baseUrl: string = `http://127.0.0.1:${config.server.port}/v1/chat/completions`,
  timeoutMs?: number,
): Promise<SmokeTestResult[]> {
  // Pick the highest available thinking level to test with
  const testThinkingLevel = thinkingLevelMap
    ? highestThinkingLevel(thinkingLevelMap)
    : null;

  const cases: Array<{
    preset: SamplingPresetInput;
    thinkingLevel: string | null;
  }> = [];
  for (const preset of presets) {
    cases.push({ preset, thinkingLevel: null });
    if (testThinkingLevel) {
      cases.push({ preset, thinkingLevel: testThinkingLevel });
    }
  }

  const settled = await mapSettledWithLimit(
    cases,
    config.research.presetConcurrency,
    async ({ preset, thinkingLevel }) => {
      const result = await smokeTestPreset(
        modelId,
        preset.params,
        thinkingLevel && thinkingLevelMap![thinkingLevel],
        baseUrl,
        timeoutMs,
      );
      result.presetName = preset.name;
      result.thinkingLevel = thinkingLevel;
      return result;
    },
  );

  // smokeTestPreset never throws, so every result is fulfilled.
  return settled.map((s, i) =>
    s.status === "fulfilled"
      ? s.value
      : {
          presetName: cases[i]!.preset.name,
          thinkingLevel: cases[i]!.thinkingLevel,
          ok: false,
          error:
            s.reason instanceof Error ? s.reason.message : String(s.reason),
        },
  );
}

/**
 * Names of the presets whose basic test (no thinking level) got a 400, which
 * is how Sail rejects a preset's parameters. A timeout, capacity error or
 * empty reply says nothing about the parameters, so those presets stay.
 */
export function rejectedPresetNames(results: SmokeTestResult[]): Set<string> {
  return new Set(
    results
      .filter((r) => r.thinkingLevel === null && r.status === 400)
      .map((r) => r.presetName),
  );
}

/**
 * The thinking level that `smokeTestPresets` results show to be unsupported,
 * or null. That takes a 400 for a preset that works without the level, and no
 * preset that works with it. Timeouts, capacity errors and empty replies say
 * nothing about the level, and neither does a preset that fails on its own.
 */
export function rejectedThinkingLevel(
  results: SmokeTestResult[],
): string | null {
  const levelTests = results.filter((r) => r.thinkingLevel !== null);
  if (levelTests.some((r) => r.ok)) return null;
  const workingPresets = new Set(
    results
      .filter((r) => r.thinkingLevel === null && r.ok)
      .map((r) => r.presetName),
  );
  const rejected = levelTests.find(
    (r) => r.status === 400 && workingPresets.has(r.presetName),
  );
  return rejected?.thinkingLevel ?? null;
}

// ─── Window compatibility smoke test ──────────────────────────────────────────

/**
 * Build a chat completions URL for a specific completion window.
 * Input:  http://host:4000/v1  (or http://host:4000)
 *         window: "asap"
 * Output: http://host:4000/asap/v1/chat/completions
 *
 * Every window gets an explicit prefix so the test exercises exactly the
 * route pi would use; the bare /v1 route is only "the default window".
 */
export function chatCompletionsUrlForWindow(
  baseUrl: string,
  window: CompletionWindow,
): string {
  const stripped = baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
  return `${stripped}/${window}/v1/chat/completions`;
}

export interface WindowCompatResult {
  /** Windows that returned a successful response within the timeout. */
  supported: Set<CompletionWindow>;
  /**
   * Windows whose smoke request hit the client-side timeout — unconfirmed,
   * not proven broken. They are excluded from `supported` (and thus from
   * the DB) until a later re-research confirms them.
   */
  timedOut: Set<CompletionWindow>;
}

/** One in-flight smoke request per completion window; each never rejects. */
export type WindowProbes = Record<CompletionWindow, Promise<SmokeTestResult>>;

/** Start the window compatibility smoke requests, all in parallel. */
export function probeWindows(
  modelId: string,
  baseUrl: string = `http://127.0.0.1:${config.server.port}/v1`,
  timeoutMs?: number,
): WindowProbes {
  return Object.fromEntries(
    COMPLETION_WINDOWS.map((window) => [
      window,
      smokeTestPreset(
        modelId,
        {},
        null,
        chatCompletionsUrlForWindow(baseUrl, window),
        timeoutMs ?? smokeTimeoutForWindow(window),
      ),
    ]),
  ) as WindowProbes;
}

/**
 * Smoke test a model against every completion window by sending a simple
 * request to each window-prefixed chat completions endpoint. Returns the
 * set of windows where the model returned a successful response, plus the
 * set that timed out client-side (batched windows can legitimately take
 * longer than `timeoutMs` to schedule).
 *
 * Uses default (empty) params — this tests window compatibility, not preset
 * validity. Models not yet researched (no preset data) are still tested.
 *
 * All windows are tested in parallel and each gets its own server-side
 * bound plus slack (`smokeTimeoutForWindow`), so slow-but-legitimate batch
 * windows (flex: up to 2 h) run to completion while a wedged socket still
 * can't hang research. Wall time is bounded by the slowest window's cap.
 *
 * @param timeoutMs  Overrides the per-window cap for every window (tests).
 * @param probes     Already-started probes (from `probeWindows`) to collect
 *                   instead of starting new ones.
 */
export async function smokeTestWindowCompatibility(
  modelId: string,
  baseUrl: string = `http://127.0.0.1:${config.server.port}/v1`,
  timeoutMs?: number,
  probes: WindowProbes = probeWindows(modelId, baseUrl, timeoutMs),
): Promise<WindowCompatResult> {
  const supported = new Set<CompletionWindow>();
  const timedOut = new Set<CompletionWindow>();

  await Promise.all(
    COMPLETION_WINDOWS.map(async (window) => {
      const cap = timeoutMs ?? smokeTimeoutForWindow(window);
      const result = await probes[window];
      if (result.ok) {
        supported.add(window);
      } else if (result.timedOut) {
        timedOut.add(window);
        log.warn(
          `[window-compat] ${modelId} ? ${window}: unconfirmed — no response within ${cap}ms`,
        );
      } else {
        log.debug(
          `[window-compat] ${modelId} ✗ ${window}: ${result.error?.slice(0, 100)}`,
        );
      }
    }),
  );

  log.info(
    `[window-compat] ${modelId} supported: ${supported.size > 0 ? [...supported].join(",") : "(none)"}${timedOut.size > 0 ? ` unconfirmed: ${[...timedOut].join(",")}` : ""}`,
  );
  return { supported, timedOut };
}

/**
 * Pick the best completion window for smoke testing presets. Prefers fast
 * windows so preset validation doesn't wait on batch scheduling.
 * Order: asap > balanced > flex (COMPLETION_WINDOWS is fastest-first).
 * Falls back to `config.research.window` when compatibility is unknown.
 */
export function pickBestWindow(
  supported: Set<CompletionWindow> | null,
): CompletionWindow {
  if (supported === null || supported.size === 0) {
    return config.research.window;
  }
  for (const window of COMPLETION_WINDOWS) {
    if (supported.has(window)) return window;
  }
  return config.research.window;
}

/**
 * The window `pickBestWindow` would choose, known as soon as every faster
 * window's probe has answered: once asap (or balanced) is confirmed, a flex
 * probe that takes up to 2 h does not hold up the preset smoke tests.
 */
export async function firstConfirmedWindow(
  probes: WindowProbes,
): Promise<CompletionWindow> {
  for (const window of COMPLETION_WINDOWS) {
    if ((await probes[window]).ok) return window;
  }
  return config.research.window;
}

// ─── Upsert model metadata ─────────────────────────────────────────────────

/** What the Sail docs say about one model. Undefined means unknown. */
export interface DocsFacts {
  prices?: ModelPriceInput[];
  supportsImage?: boolean;
  reasoning?: boolean;
}

/**
 * Write one model's research. Prices and image support come only from `docs`,
 * which also overrides the researched `reasoning`. A field the docs leave
 * unknown keeps its stored value; on a new row, prices stay empty,
 * supportsImage takes the column default and reasoning takes the researched
 * value.
 */
export async function upsertModelMeta(
  modelId: string,
  result: ModelResearchResult,
  docs: DocsFacts,
  db?: PrismaClient,
): Promise<void> {
  const prisma = db ?? (await import("./db.ts")).prisma;
  await prisma.$transaction(async (tx) => {
    // Upsert ModelMeta
    const meta = await tx.modelMeta.upsert({
      where: { modelId },
      update: {
        contextSize: result.contextSize,
        description: result.description,
        source: result.source,
        supportsImage: docs.supportsImage,
        reasoning: docs.reasoning,
        thinkingLevelMap: result.thinkingLevelMap
          ? JSON.stringify(result.thinkingLevelMap)
          : null,
        researchedAt: new Date(),
      },
      create: {
        modelId,
        contextSize: result.contextSize,
        description: result.description,
        source: result.source,
        supportsImage: docs.supportsImage,
        reasoning: docs.reasoning ?? result.reasoning,
        thinkingLevelMap: result.thinkingLevelMap
          ? JSON.stringify(result.thinkingLevelMap)
          : null,
      },
    });

    // Delete old presets and re-create
    await tx.samplingPreset.deleteMany({ where: { modelMetaId: meta.id } });

    for (const preset of result.samplingPresets) {
      await tx.samplingPreset.create({
        data: {
          modelMetaId: meta.id,
          name: preset.name,
          description: preset.description,
          params: JSON.stringify(preset.params),
        },
      });
    }

    // Delete old prices and re-create, unless the docs gave none
    if (!docs.prices) return;
    await tx.modelPrice.deleteMany({ where: { modelMetaId: meta.id } });

    for (const price of docs.prices) {
      await tx.modelPrice.create({
        data: {
          modelMetaId: meta.id,
          completionWindow: price.completionWindow,
          inputPerMTok: price.inputPerMTok,
          cachedInputPerMTok: price.cachedInputPerMTok,
          outputPerMTok: price.outputPerMTok,
        },
      });
    }
  });
}

/**
 * Record the windows a model answered on. Kept apart from `upsertModelMeta`
 * because the compatibility probes (flex: up to 2 h) finish long after the
 * rest of a model's research. Only confirmed windows are stored; timed-out
 * ones stay unknown until a later run confirms them.
 */
export async function saveSupportedWindows(
  modelId: string,
  supported: Set<CompletionWindow>,
): Promise<void> {
  const { prisma } = await import("./db.ts");
  await prisma.modelMeta.update({
    where: { modelId },
    data: { supportedWindows: JSON.stringify([...supported]) },
  });
}
