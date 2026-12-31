import { describe, expect, test } from "bun:test";
import { emptyTokens, mergeUsage, UsageReader } from "./usage.ts";

const samples = [
  {
    usage: {
      prompt_tokens: 11,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens: 3,
    },
  },
  {
    response: {
      usage: {
        input_tokens: 11,
        input_tokens_details: { cached_tokens: 4 },
        output_tokens: 3,
      },
    },
  },
  {
    message: {
      usage: {
        input_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
        output_tokens: 3,
      },
    },
  },
];

test("chat, responses, and messages usage normalize to the same totals", () => {
  for (const payload of samples) {
    const tokens = emptyTokens();
    mergeUsage(tokens, payload);
    expect(tokens).toEqual({
      input: 11,
      cached: payload === samples[2] ? 3 : 4,
      output: 3,
    });
  }
});

test("messages delta usage is cumulative and includes created cache tokens", () => {
  const tokens = emptyTokens();
  mergeUsage(tokens, {
    usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 1 },
  });
  mergeUsage(tokens, {
    usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 3 },
  });
  expect(tokens).toEqual({ input: 10, cached: 3, output: 3 });
});

describe("UsageReader", () => {
  test.each(samples)("reads an event split into single bytes", (payload) => {
    const reader = new UsageReader(true);
    for (const byte of new TextEncoder().encode(
      `data: ${JSON.stringify(payload)}\n\n`,
    )) {
      reader.push(Uint8Array.of(byte));
    }
    expect(reader.end()).toEqual({
      input: 11,
      cached: payload === samples[2] ? 3 : 4,
      output: 3,
    });
  });

  test("reads non-streaming usage", () => {
    const reader = new UsageReader(false);
    const data = new TextEncoder().encode(JSON.stringify(samples[0]));
    reader.push(data.subarray(0, 10));
    reader.push(data.subarray(10));
    expect(reader.end()).toEqual({ input: 11, cached: 4, output: 3 });
  });
});
