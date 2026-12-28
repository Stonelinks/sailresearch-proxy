/**
 * researchAndUpsertOne's subscription events must not wait on the window
 * compatibility probes, whose flex request can take 2 h.
 */
import { describe, test, expect, spyOn, afterEach, beforeEach } from "bun:test";
import * as researchModels from "../research-models.ts";
import * as docsScraper from "../docs-scraper.ts";
import type { SmokeTestResult, WindowProbes } from "../research-models.ts";
import type { ModelResearchResult } from "../types.ts";
import { pubsub } from "./pubsub.ts";
import type { ModelResearchUpdatePayload } from "./research-tracker.ts";
import { researchAndUpsertOne } from "./research-models-runner.ts";

const ok: SmokeTestResult = { presetName: "", thinkingLevel: null, ok: true };
const never = new Promise<SmokeTestResult>(() => {});

const piResult: ModelResearchResult = {
  contextSize: 1000,
  samplingPresets: [],
  prices: [],
  description: null,
  source: null,
  supportsImage: false,
  reasoning: false,
  thinkingLevelMap: null,
};

// One subscriber for the whole file: an idle subscription can't be closed
// from outside (return() waits for its pending next), so tests share it.
const events: ModelResearchUpdatePayload[] = [];
void (async () => {
  for await (const e of pubsub.subscribe("modelResearchUpdated")) {
    events.push(e);
  }
})();

let spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  spies = [
    spyOn(docsScraper, "scrapePricing").mockResolvedValue(new Map()),
    spyOn(docsScraper, "scrapeModelCapabilities").mockResolvedValue(new Map()),
    spyOn(researchModels, "smokeTestPresets").mockResolvedValue([]),
  ];
  events.length = 0;
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
});

async function statusesWithin(ms: number) {
  await Bun.sleep(ms);
  return events.map((e) => e.status);
}

describe("researchAndUpsertOne", () => {
  test("publishes 'failed' as soon as pi research rejects, with the window probes still running, and writes no row", async () => {
    const upsert = spyOn(researchModels, "upsertModelMeta").mockResolvedValue();
    spies.push(
      upsert,
      spyOn(researchModels, "probeWindows").mockReturnValue({
        asap: never,
        balanced: never,
        flex: never,
      }),
      spyOn(researchModels, "runPiResearch").mockRejectedValue(
        new Error("pi SDK error: 503 model_capacity_unavailable"),
      ),
    );

    await expect(researchAndUpsertOne("m-fail")).rejects.toThrow("503");
    expect(await statusesWithin(10)).toEqual(["started", "failed"]);
    expect(events[1]!.error).toContain("model_capacity_unavailable");
    expect(upsert).not.toHaveBeenCalled();
  });

  test("publishes 'completed' once asap is confirmed, and saves the windows when the flex probe answers", async () => {
    let answerFlex!: (r: SmokeTestResult) => void;
    const probes: WindowProbes = {
      asap: Promise.resolve(ok),
      balanced: Promise.resolve({ ...ok, ok: false, error: "unsupported" }),
      flex: new Promise((r) => (answerFlex = r)),
    };
    const upsert = spyOn(researchModels, "upsertModelMeta").mockResolvedValue();
    const save = spyOn(
      researchModels,
      "saveSupportedWindows",
    ).mockResolvedValue();
    spies.push(
      upsert,
      save,
      spyOn(researchModels, "probeWindows").mockReturnValue(probes),
      spyOn(researchModels, "runPiResearch").mockResolvedValue({
        ...piResult,
      }),
    );

    await researchAndUpsertOne("m-ok");
    expect(await statusesWithin(10)).toEqual(["started", "completed"]);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();

    answerFlex(ok);
    await Bun.sleep(10);
    expect(save).toHaveBeenCalledWith("m-ok", new Set(["asap", "flex"]));
  });

  test.each([
    [503, "xhigh"],
    [400, null],
  ])(
    "after a %d for the xhigh test, stores xhigh as %p",
    async (status, xhigh) => {
      const upsert = spyOn(
        researchModels,
        "upsertModelMeta",
      ).mockResolvedValue();
      const base = { ...ok, presetName: "coding" };
      spies.push(
        upsert,
        spyOn(researchModels, "saveSupportedWindows").mockResolvedValue(),
        spyOn(researchModels, "smokeTestPresets").mockResolvedValue([
          base,
          { ...base, thinkingLevel: "xhigh", ok: false, status },
        ]),
        spyOn(researchModels, "probeWindows").mockReturnValue({
          asap: Promise.resolve(ok),
          balanced: Promise.resolve(ok),
          flex: Promise.resolve(ok),
        }),
        spyOn(researchModels, "runPiResearch").mockResolvedValue({
          ...piResult,
          thinkingLevelMap: { high: "high", xhigh: "xhigh" },
        }),
      );

      await researchAndUpsertOne("m-level");
      expect(upsert.mock.calls[0]![1].thinkingLevelMap).toEqual({
        high: "high",
        xhigh,
      });
    },
  );

  test.each([
    [400, ["default"]],
    [503, ["default", "coding"]],
  ])(
    "after a %d for one preset's basic test, stores presets %p",
    async (status, names) => {
      const upsert = spyOn(
        researchModels,
        "upsertModelMeta",
      ).mockResolvedValue();
      const presets = ["default", "coding"].map((name) => ({
        name,
        description: "",
        params: {},
      }));
      spies.push(
        upsert,
        spyOn(researchModels, "saveSupportedWindows").mockResolvedValue(),
        spyOn(researchModels, "smokeTestPresets").mockResolvedValue([
          { ...ok, presetName: "default" },
          { ...ok, presetName: "coding", ok: false, status },
        ]),
        spyOn(researchModels, "probeWindows").mockReturnValue({
          asap: Promise.resolve(ok),
          balanced: Promise.resolve(ok),
          flex: Promise.resolve(ok),
        }),
        spyOn(researchModels, "runPiResearch").mockResolvedValue({
          ...piResult,
          samplingPresets: presets,
        }),
      );

      await researchAndUpsertOne("m-preset");
      expect(
        upsert.mock.calls[0]![1].samplingPresets.map((p: any) => p.name),
      ).toEqual(names);
    },
  );

  test("saves the research, then reports 'failed' when a docs page could not be read", async () => {
    const upsert = spyOn(researchModels, "upsertModelMeta").mockResolvedValue();
    spies.push(
      upsert,
      spyOn(researchModels, "saveSupportedWindows").mockResolvedValue(),
      spyOn(docsScraper, "scrapePricing").mockRejectedValue(
        new Error("No prices found"),
      ),
      spyOn(docsScraper, "scrapeModelCapabilities").mockResolvedValue(
        new Map([["m-docs", { supportsImage: true, reasoning: true }]]),
      ),
      spyOn(researchModels, "probeWindows").mockReturnValue({
        asap: Promise.resolve(ok),
        balanced: Promise.resolve(ok),
        flex: Promise.resolve(ok),
      }),
      spyOn(researchModels, "runPiResearch").mockResolvedValue({
        ...piResult,
      }),
    );

    await expect(researchAndUpsertOne("m-docs")).rejects.toThrow(
      "research was saved, but the Sail docs could not be read, so their stored values were kept: No prices found",
    );
    expect(upsert.mock.calls[0]![2]).toEqual({
      supportsImage: true,
      reasoning: true,
      prices: undefined,
    });
    expect(await statusesWithin(10)).toEqual(["started", "failed"]);
  });
});
