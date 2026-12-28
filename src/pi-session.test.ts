import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "./config.ts";
import * as docsScraper from "./docs-scraper.ts";
import { researchAndUpsertOne } from "./graphql/research-models-runner.ts";
import { runPiPrompt } from "./pi-session.ts";
import * as researchModels from "./research-models.ts";
import { runPiResearch } from "./research-models.ts";

// One fake upstream for the file: pi-session reads config when it first
// builds its model runtime, and keeps that runtime.
let handle: (model: string) => Response;
const seen: string[] = [];
const bodies: any[] = [];
const srv = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const body = (await req.json()) as { model: string };
    const { model } = body;
    seen.push(model);
    bodies.push(body);
    return handle(model);
  },
});
config.server.port = srv.port!;
config.research.models = ["first/model", "second/model"];

// Answer web_fetch locally; everything else goes to the fake upstream.
const realFetch = globalThis.fetch;
let page: () => Response;
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
  input: any,
  init: any,
) =>
  String(input?.url ?? input).startsWith("https://huggingface.co/")
    ? Promise.resolve(page())
    : realFetch(input, init)) as any);

beforeEach(() => {
  page = () =>
    new Response("card", { headers: { "content-type": "text/plain" } });
  seen.length = 0;
  bodies.length = 0;
});
afterAll(() => {
  fetchSpy.mockRestore();
  srv.stop(true);
});

const capacity = () =>
  Response.json(
    {
      error: {
        message:
          "This model is temporarily unavailable. Please retry with backoff.",
        type: "model_capacity_unavailable",
        code: "model_capacity_unavailable",
      },
    },
    { status: 503 },
  );

function sse(text: string): Response {
  return stream({ role: "assistant", content: text }, "stop");
}

function stream(
  message: object | object[],
  finishReason: string | null,
  end = "data: [DONE]\n\n",
): Response {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return new Response(
    [message]
      .flat()
      .map((m) => chunk(m, null))
      .join("") +
      chunk({}, finishReason) +
      end,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function toolCall(name: string, args: object, content?: string): Response {
  return stream(
    {
      role: "assistant",
      content,
      tool_calls: [
        {
          index: 0,
          id: `call_${bodies.length}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    "tool_calls",
  );
}

const webFetch = (content?: string) =>
  toolCall(
    "web_fetch",
    { url: "https://huggingface.co/x/y/raw/main/README.md" },
    content,
  );
const hasFetched = () =>
  bodies.at(-1).messages.some((m: any) => m.role === "tool");

/** Reply with `text` once the session has made a web_fetch call. */
const fetchThen = (text: string) => (hasFetched() ? sse(text) : webFetch());

test("runPiPrompt rejects with a pi SDK error instead of returning empty text", async () => {
  handle = () =>
    Response.json(
      { error: { message: "model exploded", type: "server_error" } },
      { status: 500 },
    );
  await expect(runPiPrompt("hi")).rejects.toThrow(/^pi SDK error: \S/);
  // Not a capacity error, so the second model is never tried.
  expect(seen).not.toContain("second/model");
}, 60_000);

test("runPiPrompt falls back to the next model when one is out of capacity", async () => {
  handle = (model) =>
    model === "first/model" ? capacity() : fetchThen('{"ok":1}');
  expect(await runPiPrompt("hi")).toBe('{"ok":1}');
  expect(seen.at(-1)).toBe("second/model");
}, 60_000);

test("runPiPrompt throws the capacity error when every model is out", async () => {
  handle = capacity;
  await expect(runPiPrompt("hi")).rejects.toThrow(/model_capacity_unavailable/);
  expect(new Set(seen)).toEqual(new Set(["first/model", "second/model"]));
}, 60_000);

const json = JSON.stringify({
  contextSize: 1000,
  samplingPresets: [],
  description: "d",
  source: "s",
});
const template = "{%- if tools %} {{ message }} {%- endif %}";

test("research falls through to the next model when a reply has no JSON", async () => {
  handle = (model) => fetchThen(model === "first/model" ? template : json);
  expect((await runPiResearch("x/y")).contextSize).toBe(1000);
  expect([...new Set(seen)]).toEqual(["first/model", "second/model"]);
}, 60_000);

test("research reports 'No JSON object found' when every model replies without JSON", async () => {
  handle = () => fetchThen("not json at all");
  await expect(runPiResearch("x/y")).rejects.toThrow(/No JSON object found/);
  expect([...new Set(seen)]).toEqual(["first/model", "second/model"]);
}, 60_000);

const blank = JSON.stringify({
  contextSize: null,
  samplingPresets: [],
  description: null,
  source: null,
  reasoning: null,
  thinkingLevelMap: null,
});

test.each([
  ["blank", blank],
  ["zero contextSize", '{"contextSize": 0}'],
  ["negative contextSize", '{"contextSize": -1}'],
  ["fractional contextSize", '{"contextSize": 0.5}'],
  ["non-numeric contextSize", '{"contextSize": "1000"}'],
  ["invalid JSON", "{contextSize: 1000}"],
])(
  "research falls through to the next model on a reply with %s",
  async (_name, reply) => {
    handle = (model) => fetchThen(model === "first/model" ? reply : json);
    expect((await runPiResearch("x/y")).contextSize).toBe(1000);
    expect([...new Set(seen)]).toEqual(["first/model", "second/model"]);
  },
  60_000,
);

test.each([blank, "Fetching {README, config}."])(
  "text next to a tool call is not part of the answer: %s",
  async (note) => {
    handle = () => (hasFetched() ? sse(json) : webFetch(note));
    expect(await runPiPrompt("hi")).toBe(json);
    expect((await runPiResearch("x/y")).contextSize).toBe(1000);
    expect([...new Set(seen)]).toEqual(["first/model"]);
  },
  60_000,
);

test("a final message without text is rejected, not replaced by earlier text", async () => {
  handle = (model) =>
    model === "second/model"
      ? fetchThen(json)
      : hasFetched()
        ? sse("")
        : webFetch('{"contextSize": 5}');
  expect((await runPiResearch("x/y")).contextSize).toBe(1000);
  expect([...new Set(seen)]).toEqual(["first/model", "second/model"]);
}, 60_000);

test("research fails when every model's final message has no text", async () => {
  handle = () => (hasFetched() ? sse("") : webFetch(json));
  await expect(runPiResearch("x/y")).rejects.toThrow(/No JSON object found/);
}, 60_000);

test("final text interrupted by reasoning is returned whole", async () => {
  handle = () =>
    hasFetched()
      ? stream(
          [
            { role: "assistant", content: json.slice(0, 10) },
            { reasoning_content: "hmm" },
            { content: json.slice(10) },
          ],
          "stop",
        )
      : webFetch();
  expect(await runPiPrompt("hi")).toBe(json);
}, 60_000);

test("text of an attempt that failed and was retried is dropped", async () => {
  let failed = false;
  handle = () => {
    if (!hasFetched()) return webFetch();
    if (failed) return sse(json);
    failed = true;
    return stream(
      { role: "assistant", content: '{"contextSize": 5}' },
      null,
      'data: {"error":{"message":"503 service unavailable"}}\n\n',
    );
  };
  expect(await runPiPrompt("hi")).toBe(json);
  expect(failed).toBe(true);
  expect(seen).toEqual(["first/model", "first/model", "first/model"]);
}, 60_000);

test("a usable reply from the first model is kept", async () => {
  handle = () => fetchThen(json);
  expect((await runPiResearch("x/y")).contextSize).toBe(1000);
  expect([...new Set(seen)]).toEqual(["first/model"]);
}, 60_000);

test("research fails and writes no row when every model's reply is blank", async () => {
  const failed = { presetName: "", thinkingLevel: null, ok: false };
  const probe = Promise.resolve(failed);
  const upsert = spyOn(researchModels, "upsertModelMeta").mockResolvedValue();
  const spies = [
    upsert,
    spyOn(docsScraper, "scrapePricing").mockResolvedValue(new Map()),
    spyOn(docsScraper, "scrapeModelCapabilities").mockResolvedValue(new Map()),
    spyOn(researchModels, "probeWindows").mockReturnValue({
      asap: probe,
      balanced: probe,
      flex: probe,
    }),
  ];
  try {
    handle = () => fetchThen(blank);
    await expect(researchAndUpsertOne("x/y")).rejects.toThrow(
      /no usable contextSize/,
    );
    expect([...new Set(seen)]).toEqual(["first/model", "second/model"]);
    expect(upsert).not.toHaveBeenCalled();
  } finally {
    for (const s of spies) s.mockRestore();
  }
}, 60_000);

test("JSON answered without a fetch fails over to the next model", async () => {
  handle = (model) => (model === "first/model" ? sse(json) : fetchThen(json));
  expect((await runPiResearch("x/y")).contextSize).toBe(1000);
  expect(seen).toEqual(["first/model", "second/model", "second/model"]);
}, 60_000);

test("research fails when every model answers without a fetch", async () => {
  handle = () => sse(json);
  await expect(runPiResearch("x/y")).rejects.toThrow(
    /answered without a successful web_fetch/,
  );
  expect(seen).toEqual(["first/model", "second/model"]);
}, 60_000);

test("a fetch that errors does not count as having read anything", async () => {
  page = () => new Response("missing", { status: 404 });
  handle = () => fetchThen(json);
  await expect(runPiResearch("x/y")).rejects.toThrow(
    /answered without a successful web_fetch/,
  );
}, 60_000);

test("a model that never stops calling the tool is aborted at call 16", async () => {
  handle = () => webFetch();
  await expect(runPiPrompt("hi")).rejects.toThrow(
    /aborted after 16 tool calls/,
  );
  const count = (m: string) => seen.filter((s) => s === m).length;
  expect([count("first/model"), count("second/model")]).toEqual([16, 16]);
}, 60_000);

test("the model is offered only web_fetch, and a bash call runs nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-"));
  const file = join(dir, "touched");
  try {
    handle = () =>
      [
        () => toolCall("bash", { command: `touch ${file}` }),
        () => webFetch(),
        () => sse(json),
      ][bodies.length - 1]!();
    expect(await runPiPrompt("hi")).toBe(json);
    expect(bodies[0].tools.map((t: any) => t.function.name)).toEqual([
      "web_fetch",
    ]);
    const reply = bodies[1].messages.find((m: any) => m.role === "tool");
    expect(JSON.stringify(reply.content)).toContain("Tool bash not found");
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
