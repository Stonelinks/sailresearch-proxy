import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "./config.ts";
import { runPiPrompt } from "./pi-session.ts";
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

function stream(message: object, finishReason: string): Response {
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "c1",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  return new Response(
    chunk(message, null) + chunk({}, finishReason) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

function toolCall(name: string, args: object): Response {
  return stream(
    {
      role: "assistant",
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

const webFetch = () =>
  toolCall("web_fetch", {
    url: "https://huggingface.co/x/y/raw/main/README.md",
  });

/** Reply with `text` once the session has made a web_fetch call. */
const fetchThen = (text: string) =>
  bodies.at(-1).messages.some((m: any) => m.role === "tool")
    ? sse(text)
    : webFetch();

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
  handle = webFetch;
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
        webFetch,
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
