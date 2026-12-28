import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { log } from "../shared/logger.ts";
import { createWebFetchTool, fetchText } from "./web-fetch-tool.ts";

const signal = new AbortController().signal;
const README = "https://huggingface.co/org/model/raw/main/README.md";

let respond: (url: string) => Response;
let spy: ReturnType<typeof spyOn>;

beforeEach(() => {
  spy = spyOn(globalThis, "fetch").mockImplementation((async (url: any) =>
    respond(String(url))) as any);
  respond = () => text("ok");
});
afterEach(() => spy.mockRestore());

const text = (body: string) =>
  new Response(body, { headers: { "content-type": "text/plain" } });
const redirect = (location: string) =>
  new Response(null, { status: 307, headers: { location } });

test.each([
  "http://huggingface.co/x",
  "https://huggingface.co:444/",
  "https://huggingface.co.example.com/",
  "https://huggingface.co@127.0.0.1/",
  "http://127.0.0.1:4000/v1/models",
  "http://169.254.169.254/",
  "http://[::1]/",
  "blob:https://huggingface.co/x",
  "file:///etc/passwd",
  "nonsense",
])("refuses %s without a request", async (url) => {
  await expect(fetchText(url, signal)).rejects.toThrow(/^Refused: only/);
  expect(spy).not.toHaveBeenCalled();
});

test("refuses a redirect to another host", async () => {
  respond = () => redirect("http://127.0.0.1:4000/");
  await expect(fetchText(README, signal)).rejects.toThrow(/^Refused: only/);
  expect(spy).toHaveBeenCalledTimes(1);
});

test("follows a relative redirect on the same host", async () => {
  respond = (url) => (url === README ? redirect("/Org/Model") : text(url));
  expect(await fetchText(README, signal)).toBe(
    "https://huggingface.co/Org/Model",
  );
});

test("gives up on an endless redirect after four requests", async () => {
  respond = () => redirect("/again");
  await expect(fetchText(README, signal)).rejects.toThrow("Too many redirects");
  expect(spy).toHaveBeenCalledTimes(4);
});

test("refuses HTML and points at the raw file URL", async () => {
  respond = () =>
    new Response("<html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  await expect(fetchText(README, signal)).rejects.toThrow(
    "{org}/{model}/raw/main/README.md",
  );
});

test("reports an HTTP error", async () => {
  respond = () => new Response("missing", { status: 404 });
  await expect(fetchText(README, signal)).rejects.toThrow("HTTP 404");
});

test("cuts a long body and marks the cut", async () => {
  respond = () => text("a".repeat(100_001));
  expect(await fetchText(README, signal)).toBe(
    `${"a".repeat(100_000)}\n[truncated at 100000 bytes]`,
  );
});

test("logs the URL on one line", async () => {
  const info = spyOn(log, "info").mockImplementation((() => {}) as any);
  try {
    const url = "nonsense\n2026-01-01 00:00:00.000 [ERROR] forged";
    const run = createWebFetchTool().execute(
      "id",
      { url },
      signal,
      undefined,
      {} as any,
    );
    await expect(run).rejects.toThrow(/^Refused: only/);
    expect(info.mock.calls.map((c) => String(c[0]))).toEqual([
      `[web-fetch] ${JSON.stringify(url)}`,
    ]);
  } finally {
    info.mockRestore();
  }
});

test("refuses the 13th call of a session without a request", async () => {
  const tool = createWebFetchTool();
  const run = () =>
    tool.execute("id", { url: README }, signal, undefined, {} as any);
  for (let i = 0; i < 12; i++) await run();
  await expect(run()).rejects.toThrow("Fetch limit reached");
  expect(spy).toHaveBeenCalledTimes(12);
});
