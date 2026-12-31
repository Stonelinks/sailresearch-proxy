import { describe, expect, mock, test } from "bun:test";
import { makeChatCompletionsHandler } from "../routes/api-forward.ts";
import { observeResponse } from "./usage.ts";

function request(body: Record<string, unknown>, signal?: AbortSignal) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-completion-window": "asap",
    },
    body: JSON.stringify(body),
    signal,
  });
}

const prompt = "sensitive prompt and reply marker";
const sse = `data: {"choices":[{"delta":{"content":"${prompt}"}}]}\n\ndata: {"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n\n`;

function database() {
  const events: any[] = [];
  return {
    events,
    db: {
      usageEvent: {
        create: mock(async (args: any) => {
          events.push(args.data);
          return args;
        }),
      },
    } as any,
  };
}

describe("stream usage observation", () => {
  test("forwards identical bytes and stores no request or response text", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(sse, { headers: { "content-type": "text/event-stream" } }),
    ) as any;
    const { db, events } = database();
    const res = await makeChatCompletionsHandler(db)(
      request({ model: "m", messages: [{ role: "user", content: prompt }] }),
    );
    expect(await res.text()).toBe(sse);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain(prompt);
    expect(events[0]).toMatchObject({
      status: 200,
      inputTokens: 5,
      outputTokens: 1,
    });
  });

  test("reads at the client's pace and cancels the source without an abort signal", async () => {
    let pulls = 0;
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new TextEncoder().encode(": waiting\n\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const finish = mock((_status: number) => {});
    const res = observeResponse(
      new Response(source),
      { finish },
      new AbortController().signal,
    );
    const reader = res.body!.getReader();
    await reader.read();
    await Bun.sleep(5);
    expect(pulls).toBeLessThan(6);
    await reader.cancel();
    expect(cancelled).toBe(true);
    expect(finish.mock.calls[0]?.[0]).toBe(499);
  });

  test("a client cancellation reaches upstream and records 499 once", async () => {
    let cancelled = false;
    globalThis.fetch = mock(async (_url: any, init: RequestInit) => {
      init.signal?.addEventListener("abort", () => {
        cancelled = true;
      });
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode(": waiting\n\n"));
          },
        }),
        {
          headers: { "content-type": "text/event-stream" },
        },
      );
    }) as any;
    const controller = new AbortController();
    const { db, events } = database();
    const res = await makeChatCompletionsHandler(db)(
      request({ model: "m", messages: [] }, controller.signal),
    );
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.cancel();
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(cancelled).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe(499);
  });
});
