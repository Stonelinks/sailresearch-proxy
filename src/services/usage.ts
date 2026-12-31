import { log } from "../../shared/logger.ts";
import type { PrismaClient } from "../generated/prisma/client.ts";

export interface Tokens {
  input: number | null;
  cached: number | null;
  output: number | null;
}

export const emptyTokens = (): Tokens => ({
  input: null,
  cached: null,
  output: null,
});

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** Fold one response object or stream event into the running counts. */
export function mergeUsage(into: Tokens, payload: any): void {
  const usage =
    payload?.usage ?? payload?.response?.usage ?? payload?.message?.usage;
  if (!usage || typeof usage !== "object") return;

  const cacheRead = num(usage.cache_read_input_tokens);
  const cacheCreated = num(usage.cache_creation_input_tokens);
  let input = num(usage.prompt_tokens) ?? num(usage.input_tokens);
  if (input !== null && (cacheRead !== null || cacheCreated !== null)) {
    input += (cacheRead ?? 0) + (cacheCreated ?? 0);
  }
  const cached =
    cacheRead ??
    num(usage.prompt_tokens_details?.cached_tokens) ??
    num(usage.input_tokens_details?.cached_tokens);
  const output = num(usage.completion_tokens) ?? num(usage.output_tokens);

  // Stream events carry cumulative counts, some of them partial.
  if (input !== null) into.input = Math.max(into.input ?? 0, input);
  if (cached !== null) into.cached = Math.max(into.cached ?? 0, cached);
  if (output !== null) into.output = Math.max(into.output ?? 0, output);
}

const MAX_BUFFER = 32 * 1024 * 1024;

/** Reads token counts from response bytes without retaining response content. */
export class UsageReader {
  readonly tokens = emptyTokens();
  private decoder = new TextDecoder();
  private parts: string[] = [];
  private size = 0;
  private overflow = false;

  constructor(private sse: boolean) {}

  push(chunk: Uint8Array): void {
    this.add(this.decoder.decode(chunk, { stream: true }));
  }

  private add(text: string): void {
    if (this.sse) {
      const nl = text.lastIndexOf("\n");
      if (nl >= 0) {
        const block = this.parts.join("") + text.slice(0, nl);
        const skip = this.overflow;
        this.clear();
        if (!skip) for (const line of block.split("\n")) this.line(line);
        text = text.slice(nl + 1);
      }
    }
    if (this.overflow || !text) return;
    this.size += text.length;
    if (this.size > MAX_BUFFER) {
      this.overflow = true;
      this.parts = [];
      return;
    }
    this.parts.push(text);
  }

  private clear() {
    this.parts = [];
    this.size = 0;
    this.overflow = false;
  }

  private line(line: string) {
    if (line.startsWith("data:") && line.includes('"usage"')) {
      this.json(line.slice(5));
    }
  }

  private json(text: string) {
    try {
      mergeUsage(this.tokens, JSON.parse(text));
    } catch {
      // Incomplete or non-JSON content has no usable token counts.
    }
  }

  end(): Tokens {
    this.add(this.decoder.decode());
    const rest = this.parts.join("");
    this.parts = [];
    if (rest && !this.overflow) this.sse ? this.line(rest) : this.json(rest);
    return this.tokens;
  }
}

export interface UsageRecorder {
  finish: (status: number, tokens?: Tokens) => void;
}

export function usageRecorder(
  db: PrismaClient,
  meta: {
    caller: string | null;
    route: string;
    model: string | null;
    window: string;
  },
  signal: AbortSignal,
): UsageRecorder {
  const started = Date.now();
  let done = false;
  const finish = (status: number, tokens: Tokens = emptyTokens()) => {
    if (done) return;
    done = true;
    void (async () => {
      try {
        await db.usageEvent.create({
          data: {
            ...meta,
            status,
            durationMs: Date.now() - started,
            inputTokens: tokens.input,
            cachedInputTokens: tokens.cached,
            outputTokens: tokens.output,
          },
        });
      } catch (err) {
        log.error("[usage] could not record a request:", err);
      }
    })();
  };
  signal.addEventListener("abort", () => finish(499), { once: true });
  return { finish };
}

/** Forward each chunk unchanged; cancellation propagates to Sail immediately. */
export function observeResponse(
  response: Response,
  recorder: UsageRecorder,
  clientSignal: AbortSignal,
  resultStatus?: () => number | undefined,
  resultTokens?: () => Tokens | undefined,
): Response {
  if (!response.body) {
    recorder.finish(response.status, resultTokens?.());
    return response;
  }
  const upstream = response.body.getReader();
  const reader = new UsageReader(
    response.headers.get("content-type")?.includes("text/event-stream") ??
      false,
  );
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await upstream.read();
        if (!done) {
          reader.push(value);
          controller.enqueue(value);
          return;
        }
        recorder.finish(
          clientSignal.aborted ? 499 : (resultStatus?.() ?? response.status),
          resultTokens?.() ?? reader.end(),
        );
        controller.close();
      } catch (err) {
        recorder.finish(clientSignal.aborted ? 499 : 502, reader.end());
        controller.error(err);
      }
    },
    async cancel(reason) {
      recorder.finish(499, reader.end());
      await upstream.cancel(reason).catch(() => {});
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
