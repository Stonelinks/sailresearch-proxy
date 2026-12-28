/**
 * The one tool a research session gets: a read-only GET of a text file on
 * huggingface.co. The model picks the URL and reads pages anyone can publish,
 * so the host is fixed rather than checking addresses: every other URL,
 * including this proxy, loopback, private and metadata addresses, is refused
 * before a request is made, and again on each redirect. TLS verification
 * covers a DNS answer that points somewhere else.
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { config } from "./config.ts";
import { log } from "../shared/logger.ts";

const ALLOWED_HOST = "huggingface.co";
const MAX_REDIRECTS = 3;
/** The longest model card seen is 65 KB, and some keep the sampling and
 *  reasoning notes at the end. */
const MAX_BYTES = 100_000;
/** Per session. A normal run needs three or four. */
const MAX_CALLS = 12;

/** Fetch one text file. Throws, with a message meant for the model, when the
 *  URL is not allowed or the response is not usable text. */
export async function fetchText(
  rawUrl: string,
  signal: AbortSignal,
): Promise<string> {
  let url = URL.parse(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url?.protocol !== "https:" || url.host !== ALLOWED_HOST) {
      throw new Error(
        `Refused: only https://${ALLOWED_HOST}/ URLs can be fetched`,
      );
    }
    const res = await fetch(url, { redirect: "manual", signal });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      url = URL.parse(location, url);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status} for ${url.href}`);
    }
    const type = res.headers.get("content-type") ?? "";
    if (!/^(text\/plain|application\/json)\b/i.test(type)) {
      await res.body?.cancel();
      throw new Error(
        `Refused: ${url.href} is "${type}", not plain text. Fetch raw files: https://${ALLOWED_HOST}/{org}/{model}/raw/main/README.md`,
      );
    }

    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for await (const chunk of res.body ?? []) {
      const part = chunk.subarray(0, MAX_BYTES - bytes);
      text += decoder.decode(part, { stream: true });
      bytes += part.length;
      // Leaving the loop cancels the rest of the download.
      if (part.length < chunk.length) {
        return `${text}\n[truncated at ${MAX_BYTES} bytes]`;
      }
    }
    return text;
  }
  throw new Error(`Too many redirects for ${rawUrl}`);
}

/** Build the tool for one session; the call limit is per tool instance. */
export function createWebFetchTool() {
  let calls = 0;
  return defineTool({
    name: "web_fetch",
    label: "web_fetch",
    description: `Read a public text file from https://${ALLOWED_HOST}/ and return its contents. Works for raw repository files (/{org}/{model}/raw/main/{path}) and the JSON API (/api/models/{org}/{model}). No other host, and no HTML pages.`,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full https:// URL" },
      },
      required: ["url"],
    } as const,
    async execute(_id, params, signal) {
      if (++calls > MAX_CALLS) {
        throw new Error(
          "Fetch limit reached. Answer now with what you have read.",
        );
      }
      const { url } = params as { url: string };
      // Quoted, so a newline in the URL cannot start a new log line.
      log.info(`[web-fetch] ${JSON.stringify(url.slice(0, 300))}`);
      const timeout = AbortSignal.timeout(config.research.scrapeTimeoutMs);
      const text = await fetchText(
        url,
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
