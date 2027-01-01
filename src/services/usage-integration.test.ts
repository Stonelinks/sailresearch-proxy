import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  makeChatCompletionsHandler,
  makeResponsesHandler,
} from "../routes/api-forward.ts";

const realFetch = globalThis.fetch;
const { config } = await import("../config.ts");
const trusted = config.trustTailscaleHeaders;
afterEach(() => {
  globalThis.fetch = realFetch;
  config.trustTailscaleHeaders = trusted;
});

function request(signal?: AbortSignal) {
  return new Request("http://localhost/flex/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-completion-window": "flex",
      "tailscale-user-login": "Person@Example.com",
    },
    body: JSON.stringify({
      model: "test-model",
      messages: [{ role: "user", content: "private prompt" }],
      stream: true,
    }),
    signal,
  });
}

function responsesRequest() {
  return new Request("http://localhost/flex/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-completion-window": "flex",
    },
    body: JSON.stringify({ model: "test-model", input: "hi", stream: true }),
  });
}

const completed = {
  id: "job-1",
  model: "test-model",
  status: "completed",
  output: [],
  usage: { input_tokens: 8, output_tokens: 2 },
};

describe("inference usage recording", () => {
  test("flex usage is recorded without include_usage", async () => {
    config.trustTailscaleHeaders = true;
    globalThis.fetch = mock(async () => Response.json(completed)) as any;
    const events: any[] = [];
    const db = {
      usageEvent: {
        create: mock(async (args) => {
          events.push(args.data);
          return args;
        }),
      },
    } as any;
    const res = await makeChatCompletionsHandler(db)(request());
    expect(await res.text()).toContain("data: [DONE]");
    expect(events).toHaveLength(1);
    expect(events[0].outputTokens).toBe(2);
    expect(events[0].caller).toBe("person@example.com");
  });

  test("an in-band flex error is a failure", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({
        ...completed,
        status: "failed",
        error: { message: "failed" },
      }),
    ) as any;
    const events: any[] = [];
    const db = {
      usageEvent: {
        create: mock(async (args) => {
          events.push(args.data);
          return args;
        }),
      },
    } as any;
    const res = await makeChatCompletionsHandler(db)(request());
    await res.text();
    expect(events[0].status).toBe(502);
  });

  test("a streamed responses job is recorded once with its tokens", async () => {
    globalThis.fetch = mock(async () => Response.json(completed)) as any;
    const events: any[] = [];
    const db = {
      usageEvent: {
        create: mock(async (args) => {
          events.push(args.data);
          return args;
        }),
      },
    } as any;
    const res = await makeResponsesHandler(db)(responsesRequest());
    expect(await res.text()).toContain("response.completed");
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe(200);
    expect(events[0].inputTokens).toBe(8);
    expect(events[0].outputTokens).toBe(2);
  });

  test("an in-band flex error on a streamed responses job is a failure", async () => {
    globalThis.fetch = mock(async () =>
      Response.json({
        ...completed,
        status: "failed",
        error: { message: "failed" },
      }),
    ) as any;
    const events: any[] = [];
    const db = {
      usageEvent: {
        create: mock(async (args) => {
          events.push(args.data);
          return args;
        }),
      },
    } as any;
    const res = await makeResponsesHandler(db)(responsesRequest());
    await res.text();
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe(502);
  });

  test("a database failure does not affect the response", async () => {
    globalThis.fetch = mock(async () => Response.json(completed)) as any;
    const db = {
      usageEvent: {
        create: mock(async () => {
          throw new Error("database offline");
        }),
      },
    } as any;
    const res = await makeChatCompletionsHandler(db)(request());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("data: [DONE]");
  });
});
